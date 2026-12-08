"""Project controller. Generated archives are served only as independent previews."""
import argparse
import html
import json
import mimetypes
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import string
import subprocess
import sys
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.parse import unquote, urlsplit, parse_qs

from export_replive import ROOT, JST, API, Cancelled, ext, json_write, safe_error, token_from_bytes
from phone_login import PhoneLogin
from sns_login import SNSLogin
from callback_bridge import CallbackBridge
import archive_site as site
import archive_bundle as bundle

try:
    import ssl as _ssl  # noqa: F401  缺少时所有 HTTPS 请求都会失败，界面需要提前说明。
    HTTPS_READY = True
except ImportError:
    HTTPS_READY = False

SESSION_INVALID = '登录会话已失效，请重新登录'


def readable_size(value):
    for unit, scale in (('GB', 2 ** 30), ('MB', 2 ** 20), ('KB', 2 ** 10)):
        if value >= scale:
            return f'{value / scale:.1f} {unit}'
    return f'{value} B'


def outgoing_note(included, result):
    if included:
        return ''
    count = result.get('outgoing_removed', 0)
    return f'；未包含自己发出的 {count} 条消息' if count else '；其中没有自己发出的消息'


def identity(root):
    """备份记录的账号身份；没有备份或没有记录时为空。"""
    return next((value for value in (site.read_json(data / 'account_identity.json', None) for data in (root / '_data', root)) if value), None) or {}


def account_folder(account):
    """账号的备份文件夹名：优先用字母组成的账号 ID，没有时用内部编号。"""
    handle = str(account.get('unique_id') or '')
    if re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9._-]{0,63}', handle) and not handle.endswith('.'):
        return site.clean_name(handle)
    return site.clean_name(account.get('user_id') or 'account')


def places(output):
    """选择窗口里的常用位置：个人文件夹、默认保存位置，以及外接磁盘。"""
    home = Path.home()
    items = [('主目录', home), ('桌面', home / 'Desktop'), ('文稿', home / 'Documents'), ('下载', home / 'Downloads'),
             ('默认保存位置', Path(output).expanduser())]
    if os.name == 'nt':
        items += [(letter + ':', Path(letter + ':\\')) for letter in string.ascii_uppercase]
    else:
        mounts = [Path('/Volumes')] if sys.platform == 'darwin' else [Path('/media') / home.name, Path('/run/media') / home.name, Path('/mnt')]
        for mount in mounts:
            try:
                # 系统自己挂载的卷不是存放备份的地方。
                items += [(p.name, p) for p in sorted(mount.iterdir()) if not p.name.startswith('.') and not p.is_symlink()
                          and p.name not in ('Recovery', 'Preboot', 'VM', 'Update', 'Hardware', 'xarts', 'iSCPreboot')]
            except OSError:
                pass
    result, seen = [], set()
    for name, path in items:
        try:
            if path.is_dir() and path.resolve() not in seen:
                seen.add(path.resolve())
                result.append({'name': name, 'path': str(path.resolve())})
        except OSError:
            pass
    return result


class Controller:
    def __init__(self, default_output=None, state_dir=None, phone=None, sns=None):
        self.state_dir = Path(state_dir or os.environ.get('REPLIVE_STATE_DIR', ROOT / '.private')).resolve()
        self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.state_dir, 0o700)
        self.lock = threading.RLock()
        self.unified_lock = threading.Lock()
        self.phone = phone or PhoneLogin()
        self.sns = sns or SNSLogin()
        self.bridge = CallbackBridge(self.state_dir)
        self.bridge.clear()
        self.csrf = secrets.token_urlsafe(32)
        self.cancel = threading.Event()
        self.worker = None
        self.auth_busy = False
        self.job = None
        self.history = site.read_json(self.state_dir / 'jobs.json', [])
        previous = site.read_json(self.state_dir / 'current-job.json', {})
        if previous and not previous.get('finished'):
            previous.update(state='cancelled', detail='上次任务已停止，可更新资源', finished=datetime.now(JST).isoformat())
            self.history.append(previous)
            json_write(self.state_dir / 'jobs.json', self.history[-15:])
            json_write(self.state_dir / 'current-job.json', previous)
        stored = site.read_json(self.state_dir / 'settings.json', None)
        discover_default = stored is None or 'libraries' not in stored
        self.settings = stored if stored is not None else {'output': str(default_output or ROOT / 'exports'), 'libraries': []}
        self.settings.setdefault('libraries', [])
        self.restore_locations()
        # 默认保存位置是存放各账号备份的上层文件夹。旧设置里它指向某一个备份，改为那个备份所在的文件夹。
        initial = Path(self.settings['output']).expanduser()
        if self.settings.get('layout') != 2:
            if self.has_backup(initial) or initial == ROOT / 'exports/account':
                self.settings['output'] = str(initial.parent)
            self.settings['layout'] = 2
        self.settings.setdefault('account_outputs', {})
        self.account = site.read_json(self.state_dir / 'session.json', None)
        self.remember_session()
        self.auth_detail = '已保存登录会话' if self.token_path.exists() else '尚未登录'
        if self.session_invalid:
            self.auth_detail = SESSION_INVALID
        # Discover existing backups in the default location once; removing them stays persistent.
        if discover_default:
            try:
                found = [initial] if self.has_backup(initial) else sorted(p for p in initial.iterdir() if p.is_dir() and not p.is_symlink() and self.has_backup(p))
            except OSError:
                found = []
            for root in found:
                self.register(root)
        self.persist_settings()

    @property
    def token_path(self):
        return self.state_dir / 'refresh_token.txt'

    @property
    def invalid_path(self):
        return self.state_dir / 'session-invalid'

    @property
    def session_invalid(self):
        return self.token_path.exists() and self.invalid_path.exists()

    def mark_session_invalid(self, user_id=None):
        """服务端拒绝了保存的会话。记录下来，重启后界面仍能提示重新登录。"""
        active = (self.account or {}).get('user_id')
        saved = self.session_dir(user_id or active) if user_id or active else None
        if saved is not None and saved.is_dir():
            (saved / 'session-invalid').touch(mode=0o600)
        if not user_id or user_id == active:
            self.invalid_path.touch(mode=0o600)
            self.auth_detail = SESSION_INVALID

    # 当前账号仍保存在 refresh_token.txt / session.json；sessions/ 里为每个登录过的
    # 账号各留一份，切换账号或更新其他账号的备份时不必重新登录。
    def session_dir(self, user_id):
        return self.state_dir / 'sessions' / (re.sub(r'[^A-Za-z0-9_-]', '_', str(user_id)) or '_')

    @staticmethod
    def write_secret(path, data):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
        os.chmod(path, 0o600)

    def remember_session(self):
        user_id = (self.account or {}).get('user_id')
        if not user_id or not self.token_path.is_file():
            return
        folder = self.session_dir(user_id)
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.write_secret(folder / 'refresh_token.txt', self.token_path.read_bytes())
        json_write(folder / 'session.json', self.account)
        if self.invalid_path.exists():
            (folder / 'session-invalid').touch(mode=0o600)
        else:
            (folder / 'session-invalid').unlink(missing_ok=True)

    def saved_accounts(self):
        active = (self.account or {}).get('user_id') if self.token_path.exists() else None
        result, folder = [], self.state_dir / 'sessions'
        for item in sorted(folder.iterdir()) if folder.is_dir() else []:
            account = site.read_json(item / 'session.json', None) if (item / 'refresh_token.txt').is_file() else None
            if account and account.get('user_id'):
                result.append({'user_id': account['user_id'], 'display_name': account.get('display_name', ''),
                               'active': account['user_id'] == active, 'invalid': (item / 'session-invalid').exists()})
        return result

    def export_session(self, root):
        """更新某个备份时使用它所属账号的会话，不要求先切换账号。返回 (会话文件, 账号 ID)。"""
        owner = identity(root)
        active = (self.account or {}).get('user_id') if self.token_path.is_file() else None
        user_id = owner.get('user_id')
        if user_id and user_id != active:
            saved = self.session_dir(user_id) / 'refresh_token.txt'
            if saved.is_file():
                return saved, user_id
            if active:
                raise ValueError(f'这个备份属于账号“{owner.get("display_name") or user_id}”，请先登录该账号再更新。')
        return self.token_path, active

    def persist_settings(self):
        json_write(self.state_dir / 'settings.json', self.settings)

    def restore_locations(self):
        """Keep project-owned locations usable after moving the whole checkout."""
        project = ROOT.resolve()
        output = Path(self.settings['output']).expanduser().resolve()
        recorded = self.settings.get('project_root')
        previous = Path(recorded).expanduser().resolve() if recorded else None
        # Older settings have no root marker. Recognize their built-in exports
        # location only when the old project vanished and its backup moved here.
        if previous is None and output.parent.name == 'exports':
            candidate = project / 'exports' / output.name
            if not output.parent.parent.exists() and self.has_backup(candidate):
                previous = output.parent.parent
        if previous is not None and previous != project:
            def relocated(value):
                try:
                    return project / Path(value).expanduser().resolve().relative_to(previous)
                except ValueError:
                    return None
            destination = relocated(output)
            if destination is not None:
                self.settings['output'] = str(destination)
            for library in self.settings['libraries']:
                destination = relocated(library['path'])
                if destination is not None and self.has_backup(destination):
                    library['path'] = str(destination)
        self.settings['project_root'] = str(project)

    @staticmethod
    def has_backup(root):
        return (root / 'archive.sqlite3').is_file() or (root / '_data/archive.sqlite3').is_file()

    def active(self):
        return self.worker is not None and self.worker.is_alive()

    def register(self, root):
        root = site.output_path(root)
        for library in self.settings['libraries']:
            if library['path'] == str(root):
                return library['id']
        ident = __import__('hashlib').sha256(str(root).encode()).hexdigest()[:20]
        if not any(x['id'] == ident for x in self.settings['libraries']):
            self.settings['libraries'].append({'id': ident, 'path': str(root)})
            self.persist_settings()
        return ident

    # ---- 聚合页面：把各备份已生成的页面数据合成一份缓存，放在状态目录里 ----
    @property
    def unified_dir(self):
        return self.state_dir / 'unified'

    def library_roots(self):
        with self.lock:
            return [Path(lib['path']).resolve() for lib in self.settings['libraries']]

    def unified_status(self):
        record = bundle.unified_record(self.unified_dir)
        size = sum((self.unified_dir / rel).stat().st_size for rel in record['files'] if (self.unified_dir / rel).is_file()) if record else 0
        return {'available': len(bundle.unified_sources(self.library_roots())) >= 2, 'cached': bool(record), 'bytes': size,
                'summary': record.get('summary', {}) if record else {}}

    def ensure_unified(self):
        """打开聚合页面前调用：缓存不存在，或者备份有增减、重新生成过页面时，重新合成。"""
        with self.unified_lock:
            roots = self.library_roots()
            record = bundle.unified_record(self.unified_dir)
            if not record or record.get('sources') != bundle.unified_sources(roots):
                self.unified_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                bundle.unify(self.unified_dir, roots)

    def clear_unified(self):
        # 只删除状态目录里的聚合页面缓存，备份本身不受影响。
        with self.unified_lock:
            shutil.rmtree(self.unified_dir, ignore_errors=True)

    def library(self, ident):
        for lib in self.settings['libraries']:
            if lib['id'] == ident:
                return lib
        raise ValueError('备份目录未登记。')

    def remove_library(self, ident):
        with self.lock:
            self.library(ident)
            if self.active() and self.job['library'] == ident:
                raise ValueError('该备份正在执行任务，请先停止任务。')
            self.settings['libraries'] = [lib for lib in self.settings['libraries'] if lib['id'] != ident]
            self.persist_settings()

    def status(self):
        with self.lock:
            sns_status = self.sns.status()
            if sns_status['state'] in ('complete', 'failed', 'expired', 'cancelled'):
                self.bridge.clear()
            libs = []
            for lib in self.settings['libraries']:
                root = Path(lib['path'])
                manifest = site.read_json(root / site.MARKER, {})
                report = site.read_json(root / '_data/report.json', site.read_json(root / 'report.json', {}))
                owner = identity(root)
                libs.append({**lib, 'name': root.name, 'generated': bool(manifest), 'summary': manifest.get('summary', {}),
                             'account': {'user_id': owner.get('user_id', ''), 'display_name': owner.get('display_name', '')} if owner else None,
                             'report': {'accessible_complete': report.get('accessible_content_complete', False), 'limitations': report.get('limitations', [])},
                             'verified': site.read_json(root / '校验报告.json', None)})
            suggested = self.export_default()
            return {'application': 'reparchive-controller', 'csrf': self.csrf, 'settings': self.settings, 'libraries': libs, 'export_default': str(suggested) if suggested else '',
                    'environment': {'https': HTTPS_READY}, 'unified': self.unified_status(),
                    'session': {'saved': self.token_path.exists(), 'invalid': self.session_invalid, 'account': self.account, 'accounts': self.saved_accounts(), 'detail': self.auth_detail, 'busy': self.auth_busy, 'sns': sns_status, 'bridge': self.bridge.status()},
                    'job': self.job, 'busy': self.active(), 'history': self.history[-15:]}

    def account_name(self, root=None, user_id=None):
        """任务记录里显示的账号名：备份所属的账号，或指定的账号。"""
        owner = identity(root) if root else {}
        user_id = owner.get('user_id') or user_id
        return owner.get('display_name') or next((a['display_name'] for a in self.saved_accounts() if a['user_id'] == user_id), '')

    def export_default(self):
        """导出时预填的保存位置：这个账号用过的位置或已有的备份，否则是默认保存位置里以账号命名的文件夹。
        不同账号因此不会指向同一个文件夹。没有登录时为空。"""
        if not self.token_path.exists():
            return None
        account, base = self.account or {}, Path(self.settings['output']).expanduser().resolve()
        if not account.get('user_id'):
            # 会话在、账号身份却没有记录（旧版本留下的会话）：导出时会核对文件夹里记录的账号。
            return base / 'account'
        user_id = account['user_id']
        usable = lambda root: identity(root).get('user_id') in (None, user_id)
        recorded = self.settings['account_outputs'].get(user_id)
        if recorded and usable(Path(recorded)):
            return Path(recorded)
        owned = [Path(lib['path']) for lib in self.settings['libraries'] if identity(Path(lib['path'])).get('user_id') == user_id]
        if owned:
            return next((root for root in owned if root.parent == base), owned[0])
        name = account_folder(account)
        for index in range(1, 100):
            candidate = base / (name if index == 1 else f'{name}-{index}')
            try:
                # 已被别的内容占用的文件夹不用：别的账号的备份，或与备份无关的文件。
                if not candidate.exists() or candidate.is_dir() and (identity(candidate).get('user_id') == user_id or all(p.name in bundle.JUNK for p in candidate.iterdir())):
                    return candidate
            except OSError:
                pass
        return base / name

    def set_default(self, value):
        base = Path(str(value)).expanduser().resolve()
        site.output_path(base / 'account')  # 项目自身的目录等位置不能存放备份
        if base.is_file():
            raise ValueError('默认保存位置必须是文件夹。')
        if self.has_backup(base):
            raise ValueError('这个文件夹本身是一个备份。默认保存位置请选择它的上一级文件夹，各账号的备份会分别保存在其中。')
        with self.lock:
            self.settings['output'] = str(base)
            self.persist_settings()

    def store_token(self, token, user):
        fd = os.open(self.token_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(token)
        os.chmod(self.token_path, 0o600)
        self.invalid_path.unlink(missing_ok=True)
        self.account = {'user_id': user.user_id, 'display_name': user.display_name}
        if getattr(user, 'unique_id', ''):
            self.account['unique_id'] = user.unique_id
        json_write(self.state_dir / 'session.json', self.account)
        self.remember_session()
        self.auth_detail = '已登录'

    def auth(self, kind, values, port=None):
        with self.lock:
            if self.active() or self.auth_busy:
                raise ValueError('任务或登录正在进行，请等待完成。')
            self.auth_busy = True
        try:
            if kind == 'sns-start':
                self.bridge.clear()
                result = self.sns.start(values.get('provider', ''))
                result['automatic_callback'] = False
                if port:
                    try:
                        result['automatic_callback'] = self.bridge.activate(port, self.csrf, result['attempt'])
                    except (OSError, ValueError, subprocess.SubprocessError):
                        self.bridge.clear()
                return result
            elif kind == 'sns-open':
                import webbrowser
                if not webbrowser.open(self.sns.login_url(values.get('attempt', ''))):
                    raise ValueError('系统浏览器未打开，请使用登录页面链接。')
            elif kind == 'sns-finish':
                result = self.sns.finish(values.get('attempt', ''), values.get('callback', ''))
                self.store_token(result.refresh_token, result.user)
                self.bridge.clear()
            elif kind == 'sns-cancel':
                self.sns.cancel()
                self.bridge.clear()
            elif kind == 'send':
                self.sns.cancel()
                self.phone.send_code(values.get('country', ''), values.get('phone', ''))
                self.auth_detail = '短信已发送，请填写验证码完成登录'
            elif kind == 'login':
                self.sns.cancel()
                result = self.phone.login(values.get('code', ''))
                self.store_token(result.refresh_token, result.user)
            elif kind in ('token', 'check'):
                self.sns.cancel()
                token = token_from_bytes(values.get('token', '').encode()) if kind == 'token' else token_from_bytes(self.token_path.read_bytes())
                try:
                    user = API(token).rpc('user.v1.UserService/GetUserPrivate', ext.GetUserPrivateRequest(), ext.GetUserPrivateResponse).user
                except HTTPError as exc:
                    if kind == 'check' and exc.code == 401:
                        self.mark_session_invalid()
                    raise
                if not user.user_id:
                    raise ValueError('会话未能确认账号身份。')
                self.store_token(token, user)
            elif kind == 'preflight':
                self.phone.preflight()
                self.auth_detail = '官方手机号登录接口可用（未发送短信）'
            elif kind == 'switch':
                self.sns.cancel()
                folder = self.session_dir(values.get('user_id', ''))
                account = site.read_json(folder / 'session.json', None) if (folder / 'refresh_token.txt').is_file() else None
                if not account or account.get('user_id') != values.get('user_id'):
                    raise ValueError('本机没有保存这个账号的会话。')
                self.write_secret(self.token_path, (folder / 'refresh_token.txt').read_bytes())
                self.account = account
                json_write(self.state_dir / 'session.json', account)
                if (folder / 'session-invalid').exists():
                    self.invalid_path.touch(mode=0o600)
                    self.auth_detail = SESSION_INVALID
                else:
                    self.invalid_path.unlink(missing_ok=True)
                    self.auth_detail = '已切换账号'
            elif kind == 'forget':
                self.sns.cancel()
                active = (self.account or {}).get('user_id')
                target = values.get('user_id') or active
                if target:
                    # 只删除这个账号在本机保存的会话文件。
                    shutil.rmtree(self.session_dir(target), ignore_errors=True)
                if target == active or not values.get('user_id'):
                    self.token_path.unlink(missing_ok=True)
                    self.invalid_path.unlink(missing_ok=True)
                    (self.state_dir / 'session.json').unlink(missing_ok=True)
                    self.account = None
                    self.auth_detail = '已清除本机保存的会话'
            else:
                raise ValueError('未知登录操作。')
        finally:
            if kind in ('send', 'login', 'token', 'check', 'switch', 'forget') or self.sns.status()['state'] in ('complete', 'failed', 'expired', 'cancelled'):
                self.bridge.clear()
            with self.lock:
                self.auth_busy = False

    def progress(self, **values):
        # Never forward raw report objects, signed URLs, credentials or OTPs.
        allowed = ('state', 'detail', 'media_done', 'media_total', 'room', 'direction', 'pages', 'account', 'summary')
        with self.lock:
            self.job.update({key: value for key, value in values.items() if key in allowed})
            json_write(self.state_dir / 'current-job.json', self.job)

    def clear_history(self):
        with self.lock:
            self.history = []
            json_write(self.state_dir / 'jobs.json', self.history)
            if not self.active():
                self.job = None
                (self.state_dir / 'current-job.json').unlink(missing_ok=True)

    def free_location(self, name):
        """默认保存位置里一个尚未使用的文件夹，用于导入备份包。"""
        parent = Path(self.settings['output']).expanduser().resolve()
        name = site.clean_name(name)
        for index in range(1, 1000):
            candidate = parent / (name if index == 1 else f'{name}-{index}')
            if not candidate.exists() or candidate.is_dir() and not any(candidate.iterdir()):
                return candidate
        raise ValueError('请手动选择保存位置。')

    def start(self, kind, output=None, library=None, options=None):
        options = options or {}
        with self.lock:
            if self.active() or self.auth_busy:
                raise ValueError('已有任务在运行。')
            if kind not in ('export', 'generate', 'verify', 'pack', 'unpack'):
                raise ValueError('未知任务。')
            # 备份包默认带上自己发出的消息；只有明确选择不带时才略过。
            extra, shown = {'outgoing': options.get('outgoing') is not False}, None
            if kind == 'unpack':
                extra['package'] = Path(str(options.get('package') or '')).expanduser().resolve()
                if not extra['package'].is_file():
                    raise ValueError('请选择备份包文件。')
                root, ident = site.output_path(output or self.free_location(extra['package'].name.split('.')[0] or 'reparchive-backup')), None
            else:
                target = self.library(library)['path'] if library else output or (self.export_default() if kind == 'export' else None)
                if not target:
                    raise ValueError('请先登录，或填写保存位置。')
                root = site.output_path(target)
                if kind == 'export':
                    if root == Path(self.settings['output']).expanduser().resolve():
                        raise ValueError('这是默认保存位置本身。请在其中为这个账号指定一个文件夹，各账号的备份分开保存。')
                    extra['token'], extra['account'] = self.export_session(root)
                    if not extra['token'].is_file():
                        raise ValueError('请先登录或导入会话。')
                    if extra['account']:
                        # 记住这个账号的保存位置，下次默认仍是这里。
                        self.settings['account_outputs'][extra['account']] = str(root)
                        self.persist_settings()
                # Migration happens inside the worker's exclusive archive lock.
                if kind != 'export' and not (root / '_data/archive.sqlite3').is_file() and not (root / 'archive.sqlite3').is_file():
                    raise ValueError('目录中没有备份数据库。')
                if kind == 'pack':
                    extra['destination'] = shown = Path(str(output or '')).expanduser().resolve()
                    if not output or not shown.is_dir():
                        raise ValueError('请选择保存备份包的文件夹。')
                    ident = library
                else:
                    ident = self.register(root)
            self.cancel = threading.Event()
            self.job = {'id': secrets.token_hex(8), 'kind': kind, 'library': ident, 'output': str(shown or root), 'state': 'starting', 'detail': '任务准备中', 'started': datetime.now(JST).isoformat()}
            if name := self.account_name(root, extra.get('account')):
                self.job['account'] = name
            self.worker = threading.Thread(target=self.run_job, args=(kind, root, extra), daemon=True)
            self.worker.start()
            return self.job['id']

    def run_job(self, kind, root, extra=None):
        extra = extra or {}
        try:
            if kind == 'export':
                token = token_from_bytes(extra.get('token', self.token_path).read_bytes())
                self.progress(state='authenticating', detail='正在验证会话并读取订阅')
                site.export(token, root, self.progress, self.cancel)
                report = site.read_json(root / '_data/report.json', {})
                self.progress(state='complete' if report.get('accessible_content_complete') else 'partial', detail='导出与独立页面生成完成' if report.get('accessible_content_complete') else '页面已生成，导出存在未完成项，请查看报告')
            elif kind == 'generate':
                result = site.generate(root, self.progress, self.cancel)
                missing = result['summary']['missing']
                self.progress(state='partial' if missing else 'complete', detail=f'页面已生成，{missing} 项附件缺失' if missing else '人物目录与独立页面已重新生成')
            elif kind == 'verify':
                result = site.verify(root, self.progress, self.cancel)
                self.progress(state='complete' if result['ok'] else 'partial', detail=f'校验完成：{result["media_files"]} 个媒体，{len(result["errors"])} 项异常')
            elif kind == 'pack':
                result = bundle.pack(root, extra['destination'], self.progress, self.cancel, extra['outgoing'])
                self.progress(state='complete', detail=f'备份包已保存：{Path(result["file"]).name}（{readable_size(result["bytes"])}）' + outgoing_note(extra['outgoing'], result))
            else:
                try:
                    result = bundle.unpack(extra['package'], root, self.progress, self.cancel, extra['outgoing'])
                finally:
                    # 数据已解压完成时，即使页面生成被中断也登记到备份库。
                    if self.has_backup(root):
                        with self.lock:
                            self.job['library'] = self.register(root)
                            if name := self.account_name(root):
                                self.job['account'] = name
                missing = result['summary']['missing']
                self.progress(state='partial' if missing else 'complete', detail=(f'备份包已导入，{missing} 项附件缺失' if missing else '备份包已导入并生成页面，建议再执行一次“校验资源”') + outgoing_note(extra['outgoing'], result))
        except Cancelled:
            self.progress(state='cancelled', detail='任务已停止，可更新资源')
        except Exception as exc:
            if kind == 'export' and isinstance(exc, HTTPError) and exc.code == 401:
                self.mark_session_invalid(extra.get('account'))
            self.progress(state='failed', detail=safe_error(exc))
        finally:
            with self.lock:
                self.job['finished'] = datetime.now(JST).isoformat()
                self.history.append(dict(self.job))
                self.history = self.history[-15:]
                json_write(self.state_dir / 'jobs.json', self.history)
                json_write(self.state_dir / 'current-job.json', self.job)


def make_server(port=8769, controller=None, bind='127.0.0.1'):
    controller = controller or Controller()
    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        def handle(self):
            try:
                super().handle()
            except (ConnectionResetError, BrokenPipeError):
                pass
        def log_message(self, *_):
            pass
        def local(self):
            return self.headers.get('Host') in (f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}')
        def send(self, code, data, content_type='application/json; charset=utf-8'):
            if not isinstance(data, bytes):
                data = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('X-Frame-Options', 'DENY')
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(data)
        def do_HEAD(self):
            self.do_GET()
        def do_GET(self):
            if not self.local():
                return self.send(403, {'error': 'Local host required'})
            parsed = urlsplit(self.path)
            path = unquote(parsed.path)
            try:
                if path == '/api/status':
                    return self.send(200, controller.status())
                if path == '/api/folders':
                    query = parse_qs(parsed.query)
                    folder = Path(query.get('path', [str(Path.home())])[0]).expanduser().resolve()
                    if query.get('fallback') == ['1']:
                        while not folder.is_dir() and folder != folder.parent:
                            folder = folder.parent
                    if not folder.is_dir():
                        raise ValueError('文件夹不存在。')
                    dirs = sorted((p.name for p in folder.iterdir() if p.is_dir() and not p.name.startswith('.') and not p.is_symlink()), key=str.casefold)
                    listing = {'path': str(folder), 'parent': str(folder.parent), 'directories': dirs,
                               'backup': controller.has_backup(folder), 'backups': [] if controller.has_backup(folder) else [name for name in dirs if controller.has_backup(folder / name)],
                               'places': places(controller.settings['output'])}
                    if query.get('files') == ['zip']:
                        listing['files'] = sorted((p.name for p in folder.iterdir() if p.is_file() and p.suffix.lower() == '.zip' and not p.name.startswith('.')), key=str.casefold)
                    return self.send(200, listing)
                if path in ('/', '/control.js', '/control.css', '/logo.svg'):
                    target = ROOT / 'src/web' / ('index.html' if path == '/' else path[1:])
                    return self.send(200, target.read_bytes(), mimetypes.guess_type(target.name)[0] + '; charset=utf-8')
                if path.startswith('/preview/'):
                    _, _, ident, rel = path.split('/', 3)
                    lib = controller.library(ident)
                    root = Path(lib['path']).resolve()
                    manifest = site.read_json(root / site.MARKER, {})
                    if rel not in manifest.get('files', []) and rel not in ('archive-site.json', '校验报告.json'):
                        return self.send(404, {'error': 'Not a generated file'})
                    target = (root / rel).resolve()
                    if root not in target.parents or not target.is_file():
                        return self.send(404, {'error': 'File not found'})
                    return self.file(target)
                if path.startswith('/unified/'):
                    rel = path[len('/unified/'):] or 'index.html'
                    viewer = {'index.html': 'index.html', '页面资源/viewer.js': 'viewer.js', '页面资源/viewer.css': 'viewer.css', '页面资源/logo.svg': 'logo.svg'}
                    if rel == 'index.html':
                        try:
                            controller.ensure_unified()
                        except ValueError as exc:
                            page = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>RepArchive</title><p style="font:16px/1.7 system-ui;margin:48px auto;max-width:520px;padding:0 20px">' + html.escape(str(exc)) + '</p>'
                            return self.send(409, page.encode(), 'text/html; charset=utf-8')
                    if rel in viewer:
                        return self.file(ROOT / 'src/viewer' / viewer[rel])
                    if rel in (bundle.unified_record(controller.unified_dir) or {}).get('files', []):
                        return self.file(controller.unified_dir / rel)
                    return self.send(404, {'error': 'Not found'})
                if path.startswith('/fs/'):
                    # 聚合页面按磁盘位置引用各备份里的媒体：
                    # 只限备份库里的备份，并且只限各自清单里的生成文件。
                    target = Path(os.path.normpath(path[4:] if os.name == 'nt' else path[3:]))
                    for root in controller.library_roots():
                        if root in target.parents:
                            rel = target.relative_to(root).as_posix()
                            actual = target.resolve()
                            if rel in site.read_json(root / site.MARKER, {}).get('files', []) and root in actual.parents and actual.is_file():
                                return self.file(actual)
                            break
                    return self.send(404, {'error': 'Not a generated file'})
                self.send(404, {'error': 'Not found'})
            except (ValueError, OSError, KeyError) as exc:
                self.send(400, {'error': safe_error(exc)})
        def file(self, target):
            info = target.stat()
            size = info.st_size
            begin, end, code = 0, size - 1, 200
            value = self.headers.get('Range')
            # 文件没变时让浏览器直接用它已有的副本：仍然每次核对（no-cache），但不必重新传输内容。
            etag = f'"{info.st_mtime_ns:x}-{size:x}"'
            if not value and etag in [item.strip().removeprefix('W/') for item in (self.headers.get('If-None-Match') or '').split(',')]:
                self.send_response(304)
                self.send_header('ETag', etag); self.send_header('Cache-Control', 'no-cache'); self.end_headers()
                return
            if value:
                match = re.fullmatch(r'bytes=(\d*)-(\d*)', value)
                if match and (match[1] or match[2]):
                    if match[1]:
                        begin = int(match[1]); end = min(int(match[2]) if match[2] else size - 1, size - 1)
                    else:
                        begin = max(0, size - int(match[2]))
                    code = 206
                if not match or not (match[1] or match[2]) or begin > end or begin >= size:
                    self.send_response(416); self.send_header('Content-Range', f'bytes */{size}');self.send_header('Content-Length', '0');self.end_headers();return
            self.send_response(code)
            self.send_header('Content-Type', 'text/vtt; charset=utf-8' if target.suffix == '.vtt' else mimetypes.guess_type(target.name)[0] or 'application/octet-stream')
            self.send_header('Content-Length', str(max(0, end - begin + 1)))
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('Cache-Control', 'no-cache')
            self.send_header('ETag', etag)
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('X-Frame-Options', 'DENY')
            if code == 206:
                self.send_header('Content-Range', f'bytes {begin}-{end}/{size}')
            self.end_headers()
            if self.command != 'HEAD':
                try:
                    with target.open('rb') as stream:
                        stream.seek(begin); remaining = end - begin + 1
                        while remaining > 0:
                            chunk = stream.read(min(1024 * 1024, remaining))
                            if not chunk: break
                            self.wfile.write(chunk); remaining -= len(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    pass
        def do_POST(self):
            if not self.local() or self.headers.get('Origin') not in (None, 'http://' + self.headers.get('Host', '')) or self.headers.get('X-CSRF-Token') != controller.csrf:
                return self.send(403, {'error': 'Local origin and CSRF token required'})
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if length < 0 or length > 32768:
                    return self.send(413, {'error': 'Input too large'})
                values = json.loads(self.rfile.read(length))
                if not isinstance(values, dict):
                    raise ValueError('请求必须为 JSON 对象。')
                if self.path.startswith('/api/auth/'):
                    result = controller.auth(self.path.rsplit('/', 1)[-1], values, self.server.server_port)
                    return self.send(200, {'ok': True, **(result or {})})
                elif self.path == '/api/settings':
                    controller.set_default(values['output'])
                elif self.path == '/api/libraries/import':
                    root = site.output_path(values['path'])
                    if not (root / 'archive.sqlite3').is_file() and not (root / '_data/archive.sqlite3').is_file():
                        raise ValueError('目录中没有 Replive 备份数据库。')
                    with controller.lock:
                        controller.register(root)
                elif self.path == '/api/libraries/remove':
                    controller.remove_library(values['library'])
                elif self.path == '/api/jobs':
                    controller.start(values.get('kind'), values.get('output'), values.get('library'), values)
                    with controller.lock:
                        return self.send(200, {'ok': True, 'job': dict(controller.job)})
                elif self.path == '/api/jobs/cancel':
                    controller.cancel.set()
                    if controller.active(): controller.progress(detail='正在停止，等待当前网络请求退出…')
                elif self.path == '/api/unified/clear':
                    controller.clear_unified()
                elif self.path == '/api/jobs/history/clear':
                    controller.clear_history()
                elif self.path == '/api/shutdown':
                    controller.cancel.set()
                    controller.sns.cancel()
                    controller.bridge.clear()
                    threading.Thread(target=self.server.shutdown, daemon=True).start()
                else:
                    return self.send(404, {'error': 'Not found'})
                self.send(200, {'ok': True})
            except (Exception,) as exc:
                self.send(400, {'error': safe_error(exc)})
    server = ThreadingHTTPServer((bind, port), Handler)
    server.controller = controller
    return server


def serve(port=8769, output=None, resume=False, bind=None):
    os.umask(0o077)
    controller = Controller(output)
    server = make_server(port, controller, bind or os.environ.get('REPLIVE_BIND', '127.0.0.1'))
    print(f'RepArchive 控制台：http://127.0.0.1:{server.server_port}/', flush=True)
    if resume:
        controller.start('export')
    shutting_down = threading.Event()
    def terminate(_signal, _frame):
        shutting_down.set()
        controller.cancel.set()
        threading.Thread(target=server.shutdown, daemon=True).start()
    previous_term = signal.signal(signal.SIGTERM, terminate)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        controller.cancel.set()
        controller.bridge.clear()
        server.server_close()
        if controller.worker:
            controller.worker.join(timeout=95 if shutting_down.is_set() else 5)
        signal.signal(signal.SIGTERM, previous_term)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8769)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    serve(args.port, args.output)
