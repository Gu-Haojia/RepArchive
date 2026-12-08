import http.client
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import quote
import zipfile

import archive_bundle as bundle
import archive_site as site
import export_replive as core
import webui
from test.test_archive_site import fixture


def second_account(root):
    """另一个账号的备份：同一位作者的房间编号不同，另有一位只有它订阅的作者。"""
    fixture(root)
    core.json_write(root / 'account_identity.json', {'user_id': 'account-b', 'display_name': 'B'})
    core.json_write(root / 'metadata/rooms.json', [
        {'chat_room_id': 'room-b', 'user_id': 'author', 'user_profile': {'display_name': '日本語 / 名前', 'avatar_url': 'https://example.com/avatar.jpg'}},
        {'chat_room_id': 'room-c', 'user_id': 'author-c', 'user_profile': {'display_name': '別の作者'}}])
    db = core.sqlite3.connect(root / 'archive.sqlite3')
    shared = json.loads(db.execute('SELECT json FROM messages').fetchone()[0])
    db.execute('DELETE FROM messages')
    rows = [('room-b', 'copy-of-m', {**shared, 'chat_message_id': 'copy-of-m'}),
            ('room-b', 'own-b', {'chat_message_id': 'own-b', 'time_jst': '2025-01-02T10:00:00+09:00', 'content': 'B からの質問', 'type': 1,
                                 'user_profile': {'user_id': 'account-b', 'display_name': 'B'}}),
            ('room-b', 'later', {'chat_message_id': 'later', 'time_jst': '2025-01-03T10:00:00+09:00', 'content': '新しいメッセージ', 'type': 1}),
            ('room-c', 'only-b', {'chat_message_id': 'only-b', 'time_jst': '2025-01-04T10:00:00+09:00', 'content': 'B だけの作者', 'type': 1})]
    for index, (room, identifier, value) in enumerate(rows, 1):
        db.execute('INSERT INTO messages VALUES (?,?,?,?)', (room, identifier, index, json.dumps(value)))
    db.commit(); db.close()


def tree(root):
    return {p.relative_to(root).as_posix(): p.stat().st_size for p in root.rglob('*') if p.is_file() and p.name not in ('.archive.lock', site.MARKER)}


class UnifiedTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.a, self.b, self.target = self.base / 'account-a', self.base / '日本語 #b', self.base / 'cache'
        fixture(self.a); site.generate(self.a)
        second_account(self.b); site.generate(self.b)
    def tearDown(self):
        self.temp.cleanup()
    def messages(self, user):
        room = next(r for r in bundle.read_assignment(self.target / '页面资源/archive-data.js')['rooms'] if r['user'] == user)
        return room, bundle.read_room(self.target / room['data'])

    def test_combines_rooms_by_author_shows_duplicates_once_and_references_backup_media(self):
        before = tree(self.a), tree(self.b)
        summary = bundle.unify(self.target, [self.a, self.b])
        self.assertEqual((tree(self.a), tree(self.b)), before)  # 备份原样保留
        self.assertEqual((summary['rooms'], summary['messages'], summary['duplicates']['messages']), (2, 4, 1))
        self.assertFalse(list(self.target.rglob('*.jpg')))  # 不复制媒体
        room, messages = self.messages('author')
        self.assertEqual([m['id'] for m in messages], ['m', 'own-b', 'later'])
        self.assertTrue(messages[1]['outgoing'])
        prefix = '../fs/' + self.a.as_posix().lstrip('/') + '/'
        self.assertTrue(messages[0]['image'].startswith(prefix))
        self.assertEqual((self.a / messages[0]['image'][len(prefix):]).read_bytes(), b'jpeg')
        self.assertIn(messages[0]['image'][len(prefix):], site.read_json(self.a / site.MARKER)['files'])
        record = bundle.unified_record(self.target)
        self.assertEqual(record['sources'], bundle.unified_sources([self.a, self.b]))
        # 再次生成沿用房间编号；只有一个可用备份时拒绝。
        bundle.unify(self.target, [self.b, self.a])
        self.assertEqual(self.messages('author')[0]['id'], room['id'])
        with self.assertRaises(ValueError):
            bundle.unify(self.base / 'other', [self.a, self.base / 'missing'])

    def test_same_message_prefers_outgoing_copy_and_fills_missing_attachment(self):
        db = core.sqlite3.connect(self.b / '_data/archive.sqlite3')
        value = json.loads(db.execute("SELECT json FROM messages WHERE id='copy-of-m'").fetchone()[0])
        db.execute("UPDATE messages SET id='m', json=? WHERE id='copy-of-m'", (json.dumps({**value, 'chat_message_id': 'm', 'image_url': ''}),))
        db.commit(); db.close()
        site.generate(self.b)
        bundle.unify(self.target, [self.a, self.b])
        first = self.messages('author')[1][0]
        self.assertEqual(first['id'], 'm')
        self.assertIn('/account-a/', first['image'])
        self.assertNotIn('imageSize', first)
        # 附件的尺寸跟着附件一起补上
        room = self.a / '页面资源/聊天/room.js'
        messages = bundle.read_room(room)
        messages[0]['imageSize'] = [3, 4]
        room.write_text('RepArchive.registerRoom("room",' + json.dumps(messages, ensure_ascii=False) + ');', encoding='utf-8')
        bundle.unify(self.target, [self.a, self.b])
        self.assertEqual(self.messages('author')[1][0]['imageSize'], [3, 4])


class PackageTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.root = self.base / 'backup'
        fixture(self.root); site.generate(self.root)
        (self.base / 'out').mkdir()
    def tearDown(self):
        self.temp.cleanup()

    def test_round_trip_restores_a_verifiable_backup_without_pages_or_sessions(self):
        result = bundle.pack(self.root, self.base / 'out')
        package = Path(result['file'])
        with zipfile.ZipFile(package) as archive:
            names = archive.namelist()
        self.assertIn('_data/archive.sqlite3', names)
        self.assertIn('_data/media/avatar.jpg', names)
        self.assertTrue(all(name == bundle.PACKAGE or name.startswith('_data/') for name in names))
        self.assertFalse(list((self.base / 'out').glob('*.part')))
        restored = self.base / 'restored'
        manifest = bundle.unpack(package, restored)
        self.assertEqual(manifest['summary']['messages'], 1)
        self.assertTrue(site.verify(restored)['ok'])
        self.assertTrue((restored / 'index.html').is_file())
        with self.assertRaises(ValueError):
            bundle.unpack(package, restored)  # 已有内容的位置不会被覆盖
        with self.assertRaises(ValueError):
            bundle.pack(self.root, self.root / '_data')

    def add_outgoing(self):
        """给夹具备份加上自己发出的消息：一条带只属于它的图片（登记在两个地址下），一条引用别人也在用的图片。"""
        data = self.root / '_data'
        (data / 'media/room').mkdir(parents=True)
        (data / 'media/room/mine.jpg').write_bytes(b'mine')
        digest = core.file_hash(data / 'media/room/mine.jpg')
        db = sqlite3.connect(data / 'archive.sqlite3')
        db.executemany('INSERT INTO assets VALUES (?,?,?,?)', [('https://example.com/mine.jpg?sign=old', 'media/room/mine.jpg', 4, digest),
                                                               ('https://example.com/mine.jpg?sign=new', 'media/room/mine.jpg', 4, digest)])
        for index, (message, image) in enumerate([('own-1', 'https://example.com/mine.jpg?sign=new'), ('own-2', 'https://example.com/avatar.jpg')], 2):
            value = {'chat_message_id': message, 'time_jst': f'2025-01-0{index}T10:00:00+09:00', 'content': 'OWN-WORDS ' + message, 'image_url': image, 'type': 2,
                     'user_profile': {'user_id': 'account', 'display_name': 'private-account-name'}}
            db.execute('INSERT INTO messages VALUES (?,?,?,?)', ('room', message, index * 86400, json.dumps(value)))
        db.commit(); db.close()
        for name in ('raw/chat/room/newer-00000.pb', 'chats/room/messages.jsonl', 'chats/room/index.html'):
            (data / name).parent.mkdir(parents=True, exist_ok=True)
            (data / name).write_text('OWN-WORDS copy')
        (data / 'raw/rooms.pb').write_bytes(b'rooms')
        core.json_write(data / 'media_manifest.json', [{'url': 'https://example.com/mine.jpg?sign=new', 'path': 'media/room/mine.jpg', 'size': 4, 'sha256': digest}])
        core.json_write(data / 'report.json', {'total_media_downloaded': 2, 'total_media_bytes': 8, 'media_url_count': 3, 'accessible_content_complete': True,
                                               'rooms': [{'room_id': 'room', 'message_count': 3, 'earliest_jst': 'x', 'latest_jst': '2025-01-03T10:00:00+09:00'}]})
        site.generate(self.root)

    def assert_no_outgoing(self, data):
        for path in data.rglob('*'):
            if path.is_file():
                self.assertNotIn(b'OWN-WORDS', path.read_bytes(), path)
                self.assertNotIn(b'mine.jpg', path.read_bytes(), path)
        self.assertFalse((data / 'media/room/mine.jpg').exists())
        self.assertTrue((data / 'media/avatar.jpg').is_file())  # 别的消息也在用的图片留下
        self.assertTrue((data / 'raw/rooms.pb').is_file())
        for name in bundle.OUTGOING_COPIES:
            self.assertFalse((data / name).exists(), name)
        report = json.loads((data / 'report.json').read_text(encoding='utf-8'))
        self.assertEqual((report['total_media_downloaded'], report['total_media_bytes'], report['media_url_count'], report['outgoing_messages_excluded']), (1, 4, 1, 2))
        self.assertEqual(report['rooms'][0]['message_count'], 1)
        self.assertTrue(report['rooms'][0]['latest_jst'].startswith('1970-01-01'))
        self.assertEqual([item['path'] for item in json.loads((data / 'media_manifest.json').read_text(encoding='utf-8'))], ['media/avatar.jpg'])

    def test_package_can_leave_out_the_messages_the_user_sent(self):
        self.add_outgoing()
        before = {path.relative_to(self.root).as_posix(): path.read_bytes() for path in (self.root / '_data').rglob('*') if path.is_file()}
        full = bundle.pack(self.root, self.base / 'out')
        self.assertEqual(full['outgoing_removed'], 0)
        result = bundle.pack(self.root, self.base / 'out', outgoing=False)
        self.assertEqual(result['outgoing_removed'], 2)
        # 备份本身不变
        self.assertEqual(before, {path.relative_to(self.root).as_posix(): path.read_bytes() for path in (self.root / '_data').rglob('*') if path.is_file()})
        with zipfile.ZipFile(result['file']) as archive:
            names, raw = archive.namelist(), b''.join(archive.read(name) for name in archive.namelist())
            package = json.loads(archive.read(bundle.PACKAGE))
        self.assertNotIn(b'OWN-WORDS', raw)
        self.assertNotIn('_data/media/room/mine.jpg', names)
        self.assertEqual((package['outgoing'], package['summary']['messages'], package['files']), (False, 1, len(names) - 1))
        with zipfile.ZipFile(full['file']) as archive:
            self.assertIn('_data/media/room/mine.jpg', archive.namelist())
            self.assertTrue(json.loads(archive.read(bundle.PACKAGE))['outgoing'])
        restored = self.base / 'without'
        manifest = bundle.unpack(result['file'], restored)
        self.assertEqual((manifest['summary']['messages'], manifest['summary']['missing'], manifest['outgoing_removed']), (1, 0, 0))
        self.assertTrue(site.verify(restored)['ok'])
        self.assert_no_outgoing(restored / '_data')
        self.assertNotIn('OWN-WORDS', (restored / '页面资源/聊天/room.js').read_text(encoding='utf-8'))

    def test_import_can_leave_out_the_messages_the_user_sent(self):
        self.add_outgoing()
        package = Path(bundle.pack(self.root, self.base / 'out')['file'])
        size = package.stat().st_size
        kept = bundle.unpack(package, self.base / 'kept')
        self.assertEqual((kept['summary']['messages'], kept['outgoing_removed']), (3, 0))
        self.assertIn('OWN-WORDS', (self.base / 'kept/页面资源/聊天/room.js').read_text(encoding='utf-8'))
        restored = self.base / 'without'
        manifest = bundle.unpack(package, restored, outgoing=False)
        self.assertEqual((manifest['summary']['messages'], manifest['summary']['missing'], manifest['outgoing_removed']), (1, 0, 2))
        self.assertEqual(package.stat().st_size, size)
        self.assertTrue(site.verify(restored)['ok'])
        self.assert_no_outgoing(restored / '_data')
        for path in restored.rglob('*'):
            if path.is_file():
                self.assertNotIn(b'OWN-WORDS', path.read_bytes(), path)
        # 没有账号身份就无法识别，直接拒绝而不是照常带上
        (self.root / '_data/account_identity.json').unlink()
        with self.assertRaises(ValueError):
            bundle.pack(self.root, self.base / 'out', outgoing=False)
        self.assertFalse(list((self.base / 'out').glob('*.part')) + list((self.base / 'out').glob('*.db')))
        anonymous = Path(bundle.pack(self.root, self.base / 'out')['file'])
        with self.assertRaises(ValueError):
            bundle.unpack(anonymous, self.base / 'anonymous', outgoing=False)
        self.assertFalse((self.base / 'anonymous').exists())

    def test_leaving_out_changes_nothing_when_the_user_sent_no_messages(self):
        result = bundle.pack(self.root, self.base / 'out', outgoing=False)
        self.assertEqual(result['outgoing_removed'], 0)
        with zipfile.ZipFile(result['file']) as archive:
            self.assertIn('_data/index.html', archive.namelist())
        self.assertEqual(bundle.unpack(result['file'], self.base / 'restored', outgoing=False)['outgoing_removed'], 0)
        self.assertTrue((self.base / 'restored/_data/index.html').is_file())

    def test_accepts_a_zipped_backup_folder_and_rejects_unsafe_or_foreign_archives(self):
        zipped = self.base / 'folder.zip'
        with zipfile.ZipFile(zipped, 'w') as archive:
            for path in (self.root / '_data').rglob('*'):
                if path.is_file():
                    archive.write(path, 'my backup/_data/' + path.relative_to(self.root / '_data').as_posix())
            archive.writestr('my backup/index.html', 'ignored')
        self.assertEqual(bundle.unpack(zipped, self.base / 'from-folder')['summary']['messages'], 1)
        unsafe = self.base / 'unsafe.zip'
        with zipfile.ZipFile(unsafe, 'w') as archive:
            archive.write(self.root / '_data/archive.sqlite3', '_data/archive.sqlite3')
            archive.writestr('_data/../../escaped.txt', 'bad')
        with self.assertRaises(ValueError):
            bundle.unpack(unsafe, self.base / 'unsafe')
        self.assertFalse((self.base / 'escaped.txt').exists())
        self.assertFalse((self.base / 'unsafe/_data').exists())
        foreign = self.base / 'foreign.zip'
        with zipfile.ZipFile(foreign, 'w') as archive:
            archive.writestr('readme.txt', 'nothing here')
        with self.assertRaises(ValueError):
            bundle.unpack(foreign, self.base / 'foreign')
        broken = self.base / 'broken.zip'
        with zipfile.ZipFile(broken, 'w') as archive:
            archive.writestr('_data/archive.sqlite3', 'not a database')
        with self.assertRaises(ValueError):
            bundle.unpack(broken, self.base / 'broken')
        self.assertFalse((self.base / 'broken/_data').exists())


class ControllerBundleTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.a, self.b = self.base / 'account-a', self.base / 'account-b'
        fixture(self.a); site.generate(self.a)
        second_account(self.b); site.generate(self.b)
        self.controller = webui.Controller(self.a, self.base / 'private')
        self.controller.register(self.b)
        self.server = webui.make_server(0, self.controller)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start()
    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(); self.temp.cleanup()
    def request(self, path, method='GET', data=None):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        connection.request(method, path, json.dumps(data or {}) if method == 'POST' else None, {'X-CSRF-Token': self.controller.csrf})
        response = connection.getresponse(); result = response.status, response.read(); connection.close(); return result
    def job(self, data):
        status, body = self.request('/api/jobs', 'POST', data)
        self.assertEqual(status, 200, body.decode())
        self.controller.worker.join(10)
        return self.controller.job

    def test_unified_view_builds_cache_on_open_refreshes_when_backups_change_and_can_be_cleared(self):
        cache, default = self.base / 'private/unified', self.controller.settings['output']
        status = json.loads(self.request('/api/status')[1])
        self.assertEqual((status['unified']['available'], status['unified']['cached']), (True, False))
        self.assertFalse(cache.exists())
        self.assertEqual(self.request('/unified/页面资源/archive-data.js'.replace('页面资源', quote('页面资源')))[0], 404)
        status_code, page = self.request('/unified/')  # 打开时自动生成
        self.assertEqual(status_code, 200)
        self.assertEqual(page, (core.ROOT / 'src/viewer/index.html').read_bytes())
        data = self.request('/unified/' + quote('页面资源/archive-data.js'))[1].decode()
        payload = json.loads(data[data.index('=') + 1:].rstrip(';'))
        self.assertEqual(sum(r['count'] for r in payload['rooms']), 4)
        self.assertEqual(len(self.controller.settings['libraries']), 2)  # 不新增备份条目
        self.assertEqual(self.controller.settings['output'], default)
        avatar = next(r['avatar'] for r in payload['rooms'] if r['avatar'])
        self.assertTrue(avatar.startswith('../fs/'))
        self.assertEqual(self.request('/' + quote(avatar[3:]))[0], 200)
        for hidden in (self.a / '_data/archive.sqlite3', self.base / 'private/settings.json', cache / bundle.UNIFIED):
            self.assertEqual(self.request('/fs/' + quote(hidden.as_posix().lstrip('/')))[0], 404)
        self.assertEqual(self.request('/unified/' + quote(bundle.UNIFIED))[0], 404)
        # 备份没有变化时直接使用缓存；重新生成页面后，下次打开会更新。
        stamp = (cache / bundle.UNIFIED).stat().st_mtime_ns
        self.request('/unified/index.html')
        self.assertEqual((cache / bundle.UNIFIED).stat().st_mtime_ns, stamp)
        db = core.sqlite3.connect(self.a / '_data/archive.sqlite3')
        db.execute('INSERT INTO messages VALUES (?,?,?,?)', ('room', 'new', 9, json.dumps({'chat_message_id': 'new', 'time_jst': '2025-02-01T09:00:00+09:00', 'content': '追加', 'type': 1})))
        db.commit(); db.close()
        self.assertEqual(self.job({'kind': 'generate', 'library': self.controller.settings['libraries'][0]['id']})['state'], 'complete')
        self.request('/unified/')
        self.assertEqual(json.loads(self.request('/api/status')[1])['unified']['summary']['messages'], 5)
        self.assertEqual(self.request('/api/unified/clear', 'POST')[0], 200)
        self.assertFalse(cache.exists())
        self.assertTrue(site.verify(self.a)['ok'])
        # 只剩一个备份时没有聚合页面。
        self.controller.remove_library(self.controller.settings['libraries'][1]['id'])
        self.assertEqual(self.request('/unified/')[0], 409)
        self.assertFalse(json.loads(self.request('/api/status')[1])['unified']['available'])

    def test_pack_and_unpack_jobs_round_trip_through_the_console(self):
        library = self.controller.settings['libraries'][0]['id']
        (self.base / 'out').mkdir()
        job = self.job({'kind': 'pack', 'library': library, 'output': str(self.base / 'out')})
        self.assertEqual(job['state'], 'complete', job['detail'])
        package = next((self.base / 'out').glob('*.reparchive.zip'))
        status, body = self.request('/api/folders?files=zip&path=' + quote(str(self.base / 'out')))
        self.assertEqual(json.loads(body)['files'], [package.name])
        self.assertNotIn('files', json.loads(self.request('/api/folders?path=' + quote(str(self.base / 'out')))[1]))
        job = self.job({'kind': 'unpack', 'package': str(package)})
        self.assertIn(job['state'], ('complete', 'partial'), job['detail'])
        restored = Path(job['output'])
        self.assertEqual(restored.parent, self.a.parent)
        self.assertIn(str(restored), [lib['path'] for lib in self.controller.settings['libraries']])
        self.assertTrue(site.verify(restored)['ok'])
        self.assertNotIn('自己发出', job['detail'])
        # 选择不带自己发出的消息：给这个备份加一条，再打包、导入
        db = sqlite3.connect(self.a / '_data/archive.sqlite3')
        own = {'chat_message_id': 'own', 'time_jst': '2025-01-02T10:00:00+09:00', 'content': 'OWN-WORDS', 'type': 1, 'user_profile': {'user_id': 'account'}}
        db.execute('INSERT INTO messages VALUES (?,?,?,?)', ('room', 'own', 86400, json.dumps(own)))
        db.commit(); db.close()
        (self.base / 'slim').mkdir()
        job = self.job({'kind': 'pack', 'library': library, 'output': str(self.base / 'slim'), 'outgoing': False})
        self.assertEqual(job['state'], 'complete', job['detail'])
        self.assertIn('未包含自己发出的 1 条消息', job['detail'])
        job = self.job({'kind': 'unpack', 'package': str(package), 'outgoing': False})
        self.assertIn('其中没有自己发出的消息', job['detail'])
        slim = next((self.base / 'slim').glob('*.reparchive.zip'))
        job = self.job({'kind': 'unpack', 'package': str(slim)})
        self.assertNotIn('OWN-WORDS', (Path(job['output']) / '页面资源/聊天/room.js').read_text(encoding='utf-8'))

    def test_folder_listing_marks_backups_and_offers_common_places(self):
        (self.base / 'Zeta').mkdir(); (self.base / 'alpha').mkdir(); (self.base / '.hidden').mkdir()
        listing = json.loads(self.request('/api/folders?path=' + quote(str(self.base)))[1])
        self.assertEqual(listing['directories'], ['account-a', 'account-b', 'alpha', 'private', 'Zeta'])  # 不区分大小写排序，隐藏文件夹不列出
        self.assertEqual(listing['backups'], ['account-a', 'account-b'])
        self.assertFalse(listing['backup'])
        inside = json.loads(self.request('/api/folders?path=' + quote(str(self.a)))[1])
        self.assertEqual((inside['backup'], inside['backups']), (True, []))  # 备份内部的数据文件夹不再标记
        places = {place['name']: place['path'] for place in listing['places']}
        self.assertEqual(places['默认保存位置'], str(self.base))
        self.assertEqual(places['主目录'], str(Path.home().resolve()))
        self.assertEqual(len(set(places.values())), len(listing['places']))
        self.assertTrue(all(Path(p).is_dir() for p in places.values()))

    def test_saved_accounts_switch_and_export_uses_the_backup_owner(self):
        controller = self.controller
        controller.store_token('token-of-a', SimpleNamespace(user_id='account', display_name='A'))
        controller.store_token('token-of-b', SimpleNamespace(user_id='account-b', display_name='B'))
        accounts = {a['user_id']: a for a in controller.status()['session']['accounts']}
        self.assertEqual({k: v['active'] for k, v in accounts.items()}, {'account': False, 'account-b': True})
        self.assertNotIn('token-of', json.dumps(controller.status()))
        # 当前是 B，更新 A 的备份时使用 A 保存的会话。
        token, owner = controller.export_session(self.a)
        self.assertEqual((token.read_text(), owner), ('token-of-a', 'account'))
        self.assertEqual(controller.export_session(self.b)[0], controller.token_path)
        self.assertEqual(controller.export_session(self.base / 'new-folder')[0], controller.token_path)
        controller.mark_session_invalid('account')
        self.assertFalse(controller.session_invalid)
        self.assertTrue(next(a for a in controller.saved_accounts() if a['user_id'] == 'account')['invalid'])
        self.assertEqual(self.request('/api/auth/switch', 'POST', {'user_id': 'account'})[0], 200)
        self.assertEqual(controller.token_path.read_text(), 'token-of-a')
        self.assertEqual(controller.account['display_name'], 'A')
        self.assertTrue(controller.session_invalid)
        self.assertEqual(self.request('/api/auth/switch', 'POST', {'user_id': '../x'})[0], 400)
        # 移除非当前账号只删除它的会话；退出登录保留其他账号。
        self.assertEqual(self.request('/api/auth/forget', 'POST', {'user_id': 'account-b'})[0], 200)
        self.assertEqual(controller.token_path.read_text(), 'token-of-a')
        controller.store_token('token-of-b', SimpleNamespace(user_id='account-b', display_name='B'))
        self.assertEqual(self.request('/api/auth/forget', 'POST')[0], 200)
        self.assertFalse(controller.token_path.exists())
        self.assertEqual([a['user_id'] for a in controller.saved_accounts()], ['account'])
        with self.assertRaises(ValueError):
            controller.store_token('token-of-c', SimpleNamespace(user_id='account-c', display_name='C')) or controller.export_session(self.b)


    def test_default_location_is_a_parent_folder_and_each_account_gets_its_own_folder(self):
        controller, user = self.controller, lambda uid, name, handle='': SimpleNamespace(user_id=uid, display_name=name, unique_id=handle)
        # 旧设置里默认保存位置指向某一个备份：改为它所在的文件夹，且只改一次。
        self.assertEqual((controller.settings['output'], controller.settings['layout']), (str(self.base), 2))
        self.assertEqual(webui.Controller(state_dir=self.base / 'private').settings['output'], str(self.base))
        self.assertEqual(controller.status()['export_default'], '')  # 没有登录
        # 已有备份的账号指向自己的备份；没有备份的新账号各自得到以账号 ID 命名的文件夹。
        controller.store_token('token-of-a', user('account', 'A', 'alice'))
        self.assertEqual(controller.export_default(), self.a)
        controller.store_token('token-of-b', user('account-b', 'B'))
        self.assertEqual(controller.status()['export_default'], str(self.b))
        controller.store_token('token-of-c', user('00000000-aaaa-0000-0000-00000000000c', 'C', 'carol_c'))
        self.assertEqual(controller.export_default(), self.base / 'carol_c')
        self.assertEqual(json.loads((self.base / 'private/session.json').read_text())['unique_id'], 'carol_c')
        controller.store_token('token-of-d', user('00000000-aaaa-0000-0000-00000000000d', 'D', '../逃'))
        self.assertEqual(controller.export_default(), self.base / '00000000-aaaa-0000-0000-00000000000d')
        # 文件夹名已被别的账号的备份或无关文件占用时换一个名字。
        controller.store_token('token-of-e', user('account-e', 'E', 'account-b'))
        self.assertEqual(controller.export_default(), self.base / 'account-b-2')
        (self.base / 'account-b-2').mkdir(); (self.base / 'account-b-2/notes.txt').write_text('x')
        self.assertEqual(controller.export_default(), self.base / 'account-b-3')
        # 导出用过的位置会记在这个账号名下；不会成为别的账号的默认位置，也不会改动默认保存位置。
        custom = self.base / 'elsewhere/my-e'
        with patch.object(site, 'export', lambda *args, **kwargs: None):
            self.job({'kind': 'export', 'output': str(custom)})
        self.assertEqual(controller.job['account'], 'E')
        self.assertEqual((controller.export_default(), controller.settings['output']), (custom, str(self.base)))
        controller.store_token('token-of-c', user('00000000-aaaa-0000-0000-00000000000c', 'C', 'carol_c'))
        self.assertEqual(controller.export_default(), self.base / 'carol_c')
        with patch.object(site, 'export', lambda *args, **kwargs: None):
            self.job({'kind': 'export'})  # 不填位置时用这个账号的默认位置
        self.assertEqual((controller.job['output'], controller.job['account']), (str(self.base / 'carol_c'), 'C'))
        # 默认保存位置本身不能当作某个账号的备份文件夹，也不能设成一个备份。
        status, body = self.request('/api/jobs', 'POST', {'kind': 'export', 'output': str(self.base)})
        self.assertEqual(status, 400); self.assertIn('默认保存位置本身', json.loads(body)['error'])
        status, body = self.request('/api/settings', 'POST', {'output': str(self.a)})
        self.assertEqual(status, 400); self.assertIn('上一级', json.loads(body)['error'])
        self.assertEqual(self.request('/api/settings', 'POST', {'output': str(self.base / 'other base')})[0], 200)
        self.assertEqual(controller.export_default(), self.base / 'carol_c')  # 用过的位置不随默认位置改变
        controller.store_token('token-of-f', user('account-f', 'F', 'frank'))
        self.assertEqual(controller.export_default(), self.base / 'other base/frank')
        self.assertEqual(controller.free_location('pkg'), self.base / 'other base/pkg')

    def test_job_records_name_the_account_the_backup_belongs_to(self):
        controller = self.controller
        controller.store_token('token-of-b', SimpleNamespace(user_id='account-b', display_name='B'))
        library = {lib['path']: lib['id'] for lib in controller.settings['libraries']}
        self.assertEqual(self.job({'kind': 'generate', 'library': library[str(self.b)]})['account'], 'B')
        (self.base / 'out').mkdir()
        job = self.job({'kind': 'pack', 'library': library[str(self.b)], 'output': str(self.base / 'out')})
        self.assertEqual(job['account'], 'B')
        job = self.job({'kind': 'unpack', 'package': str(next((self.base / 'out').glob('*.zip')))})
        self.assertEqual(job['account'], 'B')
        # 备份没有记下账号名时（旧备份）不显示
        self.assertNotIn('account', self.job({'kind': 'verify', 'library': library[str(self.a)]}))
        self.assertEqual([j.get('account') for j in json.loads(self.request('/api/status')[1])['history']], ['B', 'B', 'B', None])


if __name__ == '__main__': unittest.main()
