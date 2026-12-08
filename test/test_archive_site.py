import csv
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import threading
import unittest

from archive_bundle import read_room
import archive_site as site
import export_replive as core


def fixture(root):
    root.mkdir(parents=True, exist_ok=True)
    exporter = core.Exporter(None, root)
    room = {'chat_room_id': 'room', 'user_id': 'author', 'user_profile': {'display_name': '日本語 / 名前', 'avatar_url': 'https://example.com/avatar.jpg'}}
    core.json_write(root / 'metadata/rooms.json', [room])
    core.json_write(root / 'metadata/ListMyOshis.json', [])
    core.json_write(root / 'account_identity.json', {'user_id': 'account'})
    core.json_write(root / 'report.json', {'total_media_downloaded': 1, 'total_media_bytes': 4, 'accessible_content_complete': True})
    (root / 'media').mkdir()
    path = root / 'media/avatar.jpg'
    path.write_bytes(b'jpeg')
    exporter.db.execute('INSERT INTO assets VALUES (?,?,?,?)', ('https://example.com/avatar.jpg', 'media/avatar.jpg', 4, core.file_hash(path)))
    value = {'chat_message_id': 'm', 'time_jst': '2025-01-01T13:00:00+09:00', 'content': '=1+2\n</script><script>malicious()</script>', 'image_url': 'https://example.com/avatar.jpg', 'type': 2}
    exporter.db.execute('INSERT INTO messages VALUES (?,?,?,?)', ('room', 'm', 1, json.dumps(value)))
    exporter.db.commit()
    exporter.db.close()
    (root / 'index.html').write_text('old index')
    return value


class ArchiveSiteTest(unittest.TestCase):
    def test_chat_sender_uses_message_profile_instead_of_room_owner(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'backup'
            fixture(root)
            db = core.sqlite3.connect(root / 'archive.sqlite3')
            db.execute('DELETE FROM messages')
            for index, (identifier, sender_id, sender_name, body) in enumerate([
                ('incoming', 'author', '日本語 / 名前', 'おすすめを教えて'),
                ('outgoing', 'account', 'private-account-name', 'おすすめはこちら'),
                ('another-sender', 'another-user', '別の送信者', '別のメッセージ'),
                ('legacy', '', '', 'プロフィールなし'),
                ('unknown', 'unknown-user', '', '名前なしの送信者'),
            ], 1):
                value = {'chat_message_id': identifier, 'user_id': 'author',
                         'type': 1, 'content': body,
                         'time_jst': f'2026-07-29T17:26:0{index}+09:00'}
                if sender_id:
                    value['user_profile'] = {'user_id': sender_id,
                                             'display_name': sender_name}
                db.execute('INSERT INTO messages VALUES (?,?,?,?)',
                           ('room', identifier, index, json.dumps(value)))
            db.commit();db.close()
            site.generate(root)
            path = next(root.glob('人物/*/聊天记录.jsonl'))
            messages = {m['id']: m for m in map(json.loads, path.read_text(encoding='utf-8').splitlines())}
            self.assertTrue(messages['outgoing']['outgoing'])
            self.assertEqual(messages['outgoing']['sender'], 'あなた')
            self.assertFalse(messages['incoming']['outgoing'])
            self.assertEqual(messages['incoming']['sender'], '日本語 / 名前')
            self.assertFalse(messages['another-sender']['outgoing'])
            self.assertEqual(messages['another-sender']['sender'], '別の送信者')
            self.assertEqual(messages['another-sender']['senderAvatar'], '')
            self.assertFalse(messages['legacy']['outgoing'])
            self.assertEqual(messages['legacy']['sender'], '日本語 / 名前')
            self.assertEqual(messages['unknown']['sender'], '送信者')
            self.assertEqual(messages['unknown']['senderAvatar'], '')
            self.assertNotIn('private-account-name', path.read_text(encoding='utf-8'))
            markdown = path.with_suffix('.md').read_text(encoding='utf-8')
            self.assertIn('17:26:02+09:00 · 我', markdown)
            with path.with_suffix('.csv').open(encoding='utf-8-sig', newline='') as stream:
                rows = {r['消息ID']: r for r in csv.DictReader(stream)}
            self.assertEqual(rows['outgoing']['发送方'], '我')
            self.assertEqual(rows['outgoing']['方向'], '发出')
            self.assertEqual(rows['incoming']['方向'], '收到')
            self.assertTrue(site.verify(root)['ok'])

    def test_migration_standalone_escaping_hardlinks_custom_directory_and_resume(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / '日本語 #? backup'
            fixture(root)
            (root / 'my-notes.txt').write_text('keep')
            manifest = site.generate(root)
            self.assertTrue((root / '_data/index.html').is_file())
            self.assertEqual((root / 'my-notes.txt').read_text(), 'keep')
            self.assertTrue((root / '_data/archive.sqlite3').is_file())
            javascript = (root / '页面资源/聊天/room.js').read_text()
            self.assertNotIn('</script>', javascript)
            self.assertNotIn('https://', javascript)
            self.assertNotIn('refresh_token', javascript)
            self.assertIn('\\u003c/script>', javascript)
            picture = next(root.glob('人物/*/图片/*/*.jpg'))
            self.assertTrue(os.path.samefile(picture, root / '_data/media/avatar.jpg'))
            csv = next(root.glob('人物/*/聊天记录.csv')).read_text(encoding='utf-8-sig')
            self.assertIn("'=1+2", csv)
            site.generate(root)
            self.assertTrue(site.verify(root)['ok'])
            self.assertEqual(manifest['summary']['messages'], 1)
            # Portable browsing package has no project/backend files.
            standalone = Path(temp) / 'portable'
            for rel in manifest['files']:
                dst = standalone / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / rel, dst)
            self.assertFalse((standalone / '_data').exists())
            self.assertTrue((standalone / 'index.html').is_file())
            self.assertNotIn('/api/', (standalone / '页面资源/viewer.js').read_text())

    def test_corrupt_media_and_missing_generated_file_fail_verification(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'backup';fixture(root);site.generate(root)
            (root / '_data/media/avatar.jpg').write_bytes(b'bad!')
            (root / '页面资源/viewer.js').unlink()
            result = site.verify(root)
            self.assertFalse(result['ok']);self.assertGreaterEqual(len(result['errors']), 2)

    def test_incomplete_migration_can_resume_without_loss(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'backup';fixture(root)
            plan = [name for name in site.LEGACY if (root / name).exists()]
            core.json_write(root / '.layout-migration.json', plan)
            (root / '_data').mkdir()
            (root / 'archive.sqlite3').rename(root / '_data/archive.sqlite3')
            site.generate(root)
            self.assertFalse((root / '.layout-migration.json').exists())
            self.assertTrue(site.verify(root)['ok'])

    def test_refuses_unrelated_directory_and_cancel_prevents_network(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'unrelated';root.mkdir();(root / 'notes').write_text('keep')
            with self.assertRaises(ValueError): site.prepare(root)
            cancel = threading.Event();cancel.set()
            with self.assertRaises(core.Cancelled): core.API('secret', cancel).rpc('irrelevant', None, None)
            self.assertEqual((root / 'notes').read_text(), 'keep')

    def test_exclusive_archive_lock_blocks_another_worker(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'backup';fixture(root)
            errors = []
            def concurrent():
                try:
                    site.generate(root)
                except ValueError as exc:
                    errors.append(str(exc))
            with site.archive_lock(root):
                thread = threading.Thread(target=concurrent);thread.start();thread.join(5)
                self.assertEqual(len(errors), 1)
            self.assertEqual(site.generate(root)['summary']['messages'], 1)

    def test_image_sizes_are_read_from_headers_and_written_for_the_pages(self):
        def jpeg(width, height, orientation=None, order='MM'):
            pack = lambda value, size: value.to_bytes(size, 'big' if order == 'MM' else 'little')
            exif = b''
            if orientation:
                tiff = order.encode() + pack(42, 2) + pack(8, 4) + pack(1, 2) + pack(0x0112, 2) + pack(3, 2) + pack(1, 4) + pack(orientation, 2) + b'\0\0' + pack(0, 4)
                body = b'Exif\0\0' + tiff
                exif = b'\xff\xe1' + (len(body) + 2).to_bytes(2, 'big') + body
            frame = b'\x08' + height.to_bytes(2, 'big') + width.to_bytes(2, 'big') + b'\x03' + b'\x01\x22\x00\x02\x11\x01\x03\x11\x01'
            return b'\xff\xd8' + b'\xff\xe0\x00\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0' + exif + b'\xff\xff\xc2' + (len(frame) + 2).to_bytes(2, 'big') + frame + b'\xff\xda\x00\x02\xff\xd9'
        samples = {
            'plain.jpg': (jpeg(4032, 3024), [4032, 3024]),
            'turned.jpg': (jpeg(4032, 3024, 6), [3024, 4032]),              # 显示时旋转 90 度
            'turned-little.jpg': (jpeg(4032, 3024, 8, 'II'), [3024, 4032]),
            'upside.jpg': (jpeg(4032, 3024, 3), [4032, 3024]),              # 旋转 180 度不改变宽高
            'a.png': (b'\x89PNG\r\n\x1a\n\0\0\0\rIHDR' + (640).to_bytes(4, 'big') + (480).to_bytes(4, 'big') + b'\x08\x02\0\0\0', [640, 480]),
            'a.gif': (b'GIF89a' + (320).to_bytes(2, 'little') + (200).to_bytes(2, 'little') + b'\0' * 8, [320, 200]),
            'x.webp': (b'RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0' + (799).to_bytes(3, 'little') + (599).to_bytes(3, 'little'), [800, 600]),
            'l.webp': (b'RIFF\0\0\0\0WEBPVP8L\0\0\0\0\x2f' + ((800 - 1) | (600 - 1) << 14).to_bytes(4, 'little') + b'\0' * 8, [800, 600]),
            'v.webp': (b'RIFF\0\0\0\0WEBPVP8 \0\0\0\0\0\0\0\x9d\x01\x2a' + (800).to_bytes(2, 'little') + (600).to_bytes(2, 'little') + b'\0' * 4, [800, 600]),
            'broken.jpg': (b'\xff\xd8\xff\xe0\x00', None),
            'text.jpg': (b'jpeg', None),
            'empty.jpg': (b'', None),
        }
        with tempfile.TemporaryDirectory() as temp:
            for name, (content, expected) in samples.items():
                path = Path(temp) / name
                path.write_bytes(content)
                self.assertEqual(site.image_size(path), expected, name)
            self.assertIsNone(site.image_size(Path(temp) / 'missing.jpg'))
            # 生成页面时写进消息数据；读不出尺寸的附件不带这个字段
            root = Path(temp) / 'backup'
            fixture(root)
            self.assertNotIn('imageSize', read_room(site.generate(root) and root / '页面资源/聊天/room.js')[0])
            picture = root / '_data/media/avatar.jpg'
            picture.write_bytes(samples['turned.jpg'][0])
            db = sqlite3.connect(root / '_data/archive.sqlite3')
            db.execute('UPDATE assets SET size=?, sha256=?', (picture.stat().st_size, core.file_hash(picture)))
            db.commit(); db.close()
            site.generate(root)
            message = read_room(root / '页面资源/聊天/room.js')[0]
            self.assertEqual((message['imageSize'], 'posterSize' in message), ([3024, 4032], False))
            self.assertTrue(site.verify(root)['ok'])

    def test_vtt_cues_support_direct_offline_captions(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'subtitles.vtt'
            path.write_text('WEBVTT\n\nNOTE ignored\n00:01.000 --> 00:02.000\nignore\n\ncue-id\n00:00:03.250 --> 00:00:05.000 align:start\n日本語\n二行目\n')
            self.assertEqual(site.subtitle_cues(path), [[3.25, 5.0, '日本語\n二行目']])

    def test_readable_copy_and_page_tampering_are_detected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'backup';fixture(root);site.generate(root)
            target = next(root.glob('人物/*/图片/*/*.jpg'))
            replacement = target.with_name('replacement')
            replacement.write_bytes(b'bad!');replacement.replace(target)
            self.assertEqual((root / '_data/media/avatar.jpg').read_bytes(), b'jpeg')
            result = site.verify(root)
            self.assertFalse(result['ok']);self.assertEqual(result['errors'][0]['file'], target.relative_to(root).as_posix())


if __name__ == '__main__': unittest.main()
