"""聚合页面与备份包。来源备份只读；写入的只有聚合页面的缓存目录、备份包文件或导入目录。"""
import json
import os
from collections import Counter
from datetime import datetime
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import stat
import zipfile

import archive_site as site
from export_replive import JST, check_cancel, json_write

UNIFIED = 'unified.json'
PACKAGE = 'reparchive-package.json'
DATABASE = 'archive.sqlite3'
JUNK = ('.DS_Store', 'Thumbs.db', '.archive.lock')
JUNK_SUFFIXES = ('.part', '.building', '-wal', '-shm', '-journal')
MEDIA_KEYS = ('image', 'video', 'poster', 'senderAvatar')
UNIFIED_NOTE = '聚合页面把多个备份的内容放在一起显示，重复的消息和回答只显示一份；内容以各备份为准。'


def safe_relative(value):
    path = PurePosixPath(str(value))
    if path.is_absolute() or not path.parts or any(part in ('', '.', '..') or ':' in part or '\\' in part for part in path.parts):
        return None
    return path


def wanted(name):
    return name not in JUNK and not name.endswith(JUNK_SUFFIXES)


def read_assignment(path):
    text = path.read_text(encoding='utf-8')
    return json.loads(text[text.index('=') + 1:].rstrip().rstrip(';'))


def read_room(path):
    """读取页面的房间数据：RepArchive.registerRoom(<房间编号>,<消息数组>);"""
    text = path.read_text(encoding='utf-8')
    decoder = json.JSONDecoder()
    _, end = decoder.raw_decode(text, text.index('(') + 1)
    return decoder.raw_decode(text, text.index(',', end) + 1)[0]


def unified_sources(roots):
    """可以放在一起看的备份：已生成页面的备份，连同页面的生成时间（用于判断缓存是否过期）。"""
    result = []
    for root in roots:
        marker = Path(root) / site.MARKER
        if marker.is_file() and (Path(root) / '页面资源/archive-data.js').is_file():
            result.append({'path': str(root), 'stamp': marker.stat().st_mtime_ns})
    return result


def unified_record(target):
    try:
        record = site.read_json(Path(target) / UNIFIED, None)
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) and record.get('version') == 1 else None


def unify(target, roots):
    """把多个备份已生成的页面数据合成一份聚合页面用的缓存，写入 target。

    只读取各备份的页面数据，不改动它们；缓存里只有合并后的文字，
    图片和视频以 ../fs/<备份里的文件位置> 的形式引用，由控制台直接从各备份提供。
    """
    target = Path(target)
    sources = unified_sources(roots)
    if len(sources) < 2:
        raise ValueError('至少需要两个已生成页面的备份才能打开聚合页面。')
    previous = unified_record(target) or {}
    loaded = []
    for source in sources:
        root = Path(source['path'])
        report = site.read_json(root / '导出报告.json', {}) or {}
        payload = read_assignment(root / '页面资源/archive-data.js')
        loaded.append({'root': root, 'payload': payload, 'report': report, 'checks': (site.read_json(root / site.MARKER, {}) or {}).get('checksums', {}),
                       'stamp': report.get('finished_at') or report.get('started_at') or payload.get('created', '')})
    # 从旧到新处理，同一条内容以最近一次导出的版本为准。
    loaded.sort(key=lambda item: item['stamp'])

    people, cards, answers, rooms, media = {}, {}, {}, {}, {}
    duplicates = {'messages': 0, 'answers': 0}
    details = []
    for source in loaded:
        root, payload, checks = source['root'], source['payload'], source['checks']
        prefix = '../fs/' + root.resolve().as_posix().lstrip('/') + '/'
        def fix(path):
            if not path:
                return ''
            check = checks.get(path) or {}
            media[check.get('sha256') or prefix + path] = check.get('size', 0)
            return prefix + path
        for person in payload.get('people', []):
            people.pop(person['id'], None)
            people[person['id']] = {**person, 'avatar': fix(person.get('avatar')), 'background': fix(person.get('background')), 'folder': ''}
        for card in payload.get('cards', []):
            cards[card['id']] = card
        for answer in payload.get('answers', []):
            item = {**answer, 'video': fix(answer.get('video')), 'poster': fix(answer.get('poster')), 'subtitles': fix(answer.get('subtitles'))}
            old = answers.get(item['id'])
            if old:
                duplicates['answers'] += 1
                if old['video'] and not item['video']:
                    continue
            answers[item['id']] = item
        count = 0
        for room in payload.get('rooms', []):
            # 同一位作者在不同账号下可能对应不同的房间编号：按作者合并为一个对话。
            entry = rooms.setdefault(room['user'], {'by_id': {}, 'by_signature': {}, 'avatar': '', 'days': None})
            entry.update(id=room['id'], name=room['name'], avatar=fix(room.get('avatar')) or entry['avatar'])
            if room.get('dayCount') is not None:
                entry['days'] = max(entry['days'] or 0, room['dayCount'])
            local = Counter()
            for message in read_room(root / room['data']):
                count += 1
                item = {**message, **{key: fix(message.get(key)) for key in MEDIA_KEYS}}
                # 编号不同但发送者、时间和正文都相同的，是另一个账号看到的同一条消息。
                # 按来源逐条配对，同一秒内确实重复发送的消息不会被合并掉。
                signature = (item.get('outgoing', False), item.get('sender', ''), item.get('date', ''), item.get('type', 0),
                             item.get('text', ''), item.get('question', ''), item.get('videoId', ''))
                local[signature] += 1
                matches = entry['by_signature'].setdefault(signature, [])
                if item['id'] in entry['by_id']:
                    key = item['id']
                elif local[signature] <= len(matches):
                    key = matches[local[signature] - 1]
                else:
                    matches.append(item['id'])
                    entry['by_id'][item['id']] = item
                    continue
                duplicates['messages'] += 1
                other = entry['by_id'][key]
                if key != item['id'] or other.get('outgoing') and not item.get('outgoing'):
                    # 编号不同的沿用已有的那条；编号相同时以较新的备份为准，但保留“自己发出”的那一份。
                    item, other = other, item
                elif key not in matches:
                    matches.append(key)
                # 一边缺少附件时，用另一边已下载的补上。
                entry['by_id'][key] = {**item, **{field: other[field] for field in MEDIA_KEYS if not item.get(field) and other.get(field)}}
        details.append({'name': root.name, 'messages': count, 'finished_at': source['report'].get('finished_at', '')})

    owned = set()
    def text(rel, value):
        site.write_text(target / rel, value)
        owned.add(Path(rel).as_posix())
    # 沿用上次选定的房间编号，页面里的收藏和链接才不会失效。
    chosen = previous.get('rooms', {})
    canonical, room_list = {}, []
    order = list(dict.fromkeys(room['user'] for source in reversed(loaded) for room in source['payload'].get('rooms', [])))
    for uid in order:  # 最近导出的备份的房间排在前面，顺序与它的页面一致
        entry = rooms[uid]
        rid = canonical[uid] = chosen.get(uid) or entry['id']
        messages = sorted(entry['by_id'].values(), key=lambda m: (m.get('date', ''), m['id']))
        data = '页面资源/聊天/' + site.clean_name(rid) + '.js'
        text(data, 'RepArchive.registerRoom(' + site.js_json(rid) + ',' + site.js_json(messages) + ');')
        room_list.append({'id': rid, 'user': uid, 'name': entry['name'], 'avatar': entry['avatar'], 'count': len(messages), 'dayCount': entry['days'],
                          'latest': messages[-1] if messages else None, 'first': messages[0]['date'] if messages else '', 'data': data})
    scopes = [source['payload'].get('scope', {}) for source in loaded]
    limitations = list(dict.fromkeys([x for scope in scopes for x in scope.get('limitations', [])] + [UNIFIED_NOTE]))
    complete = all(scope.get('accessibleComplete', False) for scope in scopes)
    created = datetime.now(JST).isoformat()
    answer_list = sorted(answers.values(), key=lambda a: a.get('date', ''), reverse=True)
    summary = {'backups': len(loaded), 'rooms': len(room_list), 'messages': sum(r['count'] for r in room_list), 'answers': len(answer_list),
               'mediaFiles': len(media), 'duplicates': duplicates}
    text('页面资源/archive-data.js', 'window.__REPARCHIVE__=' + site.js_json({
        'version': 1, 'created': created, 'rooms': room_list, 'people': list(people.values()), 'answers': answer_list, 'cards': list(cards.values()),
        'scope': {'accessibleComplete': complete, 'limitations': limitations, 'missing': sum(scope.get('missing', 0) for scope in scopes)},
        'unified': {'backups': [d['name'] for d in details], 'duplicates': duplicates}}) + ';')
    text('导出报告.json', json.dumps({'scope': '多个备份的聚合页面', 'unified': True, 'finished_at': created, 'backups': details, 'summary': summary,
                                  'accessible_content_complete': complete, 'limitations': limitations}, ensure_ascii=False, indent=2))
    # 清理上次留下、这次不再需要的房间数据文件（只动本工具写入过的文件）。
    for rel in previous.get('files', []):
        if rel not in owned and safe_relative(rel):
            (target / rel).unlink(missing_ok=True)
    json_write(target / UNIFIED, {'version': 1, 'created': created, 'sources': sources, 'rooms': canonical, 'summary': summary, 'files': sorted(owned)})
    return summary


def package_files(data):
    result = []
    for folder, directories, names in os.walk(data, followlinks=False):
        directories.sort()
        for name in sorted(names):
            path = Path(folder) / name
            if wanted(name) and not path.is_symlink() and path != data / DATABASE:
                result.append(path)
    return result


@site.locked
def pack(root, destination, progress=lambda **kw: None, cancel=None):
    """把一个备份的全部数据写成单个备份包，供另一台电脑导入。不含登录会话。"""
    root, data = site.prepare(root)
    if not (data / DATABASE).is_file():
        raise ValueError('此目录尚无备份数据，请先导出。')
    destination = Path(destination).expanduser().resolve()
    if not destination.is_dir():
        raise ValueError('保存备份包的文件夹不存在。')
    if destination == root or root in destination.parents:
        raise ValueError('请把备份包保存在备份文件夹之外。')
    progress(state='packing', detail='正在统计需要打包的文件')
    files = package_files(data)
    total = (data / DATABASE).stat().st_size + sum(path.stat().st_size for path in files)
    if shutil.disk_usage(destination).free < total + 64 * 2 ** 20:
        raise ValueError('保存位置的磁盘空间不足，无法写入备份包。')
    stem = site.clean_name(root.name) + datetime.now(JST).strftime('-%Y%m%d-%H%M')
    final = destination / (stem + '.reparchive.zip')
    for attempt in range(2, 100):
        if not final.exists():
            break
        final = destination / f'{stem}-{attempt}.reparchive.zip'
    partial, snapshot = final.with_name(final.name + '.part'), final.with_name(final.name + '.db')
    summary = (site.read_json(root / site.MARKER, {}) or {}).get('summary', {})
    try:
        # 用 SQLite 的备份接口取得一致的数据库副本。
        source, copy = sqlite3.connect((data / DATABASE).as_uri() + '?mode=ro', uri=True), sqlite3.connect(snapshot)
        try:
            source.backup(copy)
        finally:
            source.close()
            copy.close()
        with zipfile.ZipFile(partial, 'w', zipfile.ZIP_STORED, allowZip64=True, strict_timestamps=False) as archive:
            archive.writestr(PACKAGE, json.dumps({'format': 'reparchive-package', 'version': 1, 'created': datetime.now(JST).isoformat(),
                                                  'name': root.name, 'summary': summary,
                                                  'files': len(files) + 1, 'bytes': total}, ensure_ascii=False, indent=2))
            archive.write(snapshot, '_data/' + DATABASE)
            for index, path in enumerate(files):
                check_cancel(cancel)
                if index % 20 == 0:
                    progress(state='packing', detail='正在写入备份包', media_done=index, media_total=len(files))
                archive.write(path, '_data/' + path.relative_to(data).as_posix())
        partial.replace(final)
    finally:
        partial.unlink(missing_ok=True)
        snapshot.unlink(missing_ok=True)
    progress(media_done=len(files), media_total=len(files))
    return {'file': str(final), 'files': len(files) + 1, 'bytes': final.stat().st_size}


def unpack(package, target, progress=lambda **kw: None, cancel=None):
    """把备份包还原到一个新的文件夹并生成页面。只接受包内 _data 下的普通文件。"""
    package = Path(package).expanduser().resolve()
    if not package.is_file() or not zipfile.is_zipfile(package):
        raise ValueError('请选择 RepArchive 导出的备份包（.zip 文件）。')
    target = site.output_path(target)
    if target.exists() and (not target.is_dir() or any(p.name != '.archive.lock' for p in target.iterdir())):
        raise ValueError('导入位置已有内容，请选择一个新的文件夹。')
    marker = '_data/' + DATABASE
    try:
        with zipfile.ZipFile(package) as archive:
            infos = archive.infolist()
            # 也接受直接把整个备份文件夹压缩得到的 zip：数据位于某个上层文件夹里。
            prefixes = sorted((i.filename[:-len(marker)] for i in infos if i.filename == marker or i.filename.endswith('/' + marker)), key=len)
            if not prefixes:
                raise ValueError('这个压缩包里没有 RepArchive 备份数据。')
            base = prefixes[0] + '_data/'
            entries = []
            for info in infos:
                if info.is_dir() or not info.filename.startswith(base) or stat.S_ISLNK(info.external_attr >> 16):
                    continue
                relative = safe_relative(info.filename[len(base):])
                if relative is None:
                    raise ValueError('备份包里有不安全的文件路径，已停止导入。')
                if wanted(relative.name):
                    entries.append((info, relative))
            target.mkdir(parents=True, exist_ok=True)
            if shutil.disk_usage(target).free < sum(info.file_size for info, _ in entries) + 64 * 2 ** 20:
                raise ValueError('导入位置的磁盘空间不足。')
            with site.archive_lock(target):
                data = target / '_data'
                if data.exists():
                    raise ValueError('导入位置已有内容，请选择一个新的文件夹。')
                try:
                    for index, (info, relative) in enumerate(entries):
                        check_cancel(cancel)
                        if index % 20 == 0:
                            progress(state='unpacking', detail='正在解压备份包', media_done=index, media_total=len(entries))
                        destination = data.joinpath(*relative.parts)
                        destination.parent.mkdir(parents=True, exist_ok=True)
                        with archive.open(info) as stream, destination.open('wb') as output:
                            shutil.copyfileobj(stream, output, 1024 * 1024)
                    db = sqlite3.connect((data / DATABASE).as_uri() + '?mode=ro', uri=True)
                    try:
                        db.execute('SELECT count(*) FROM messages').fetchone()
                        db.execute('SELECT count(*) FROM assets').fetchone()
                    finally:
                        db.close()
                except BaseException:
                    # 这里只会删除本次导入刚写入的内容：导入位置事先确认过是空的。
                    shutil.rmtree(data, ignore_errors=True)
                    raise
                progress(media_done=len(entries), media_total=len(entries))
                return site.generate(target, progress, cancel)
    except (zipfile.BadZipFile, sqlite3.DatabaseError, EOFError):
        raise ValueError('备份包已损坏或不完整，无法导入。')
