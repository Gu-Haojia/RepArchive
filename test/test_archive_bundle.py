import http.client
import json
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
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


if __name__ == '__main__': unittest.main()
