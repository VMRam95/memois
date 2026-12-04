"""python3 -m unittest ops/test_notes_maintenance.py (stdlib only; needs rsync)."""
import datetime as dt
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import notes_maintenance as nm  # noqa: E402


class Retention(unittest.TestCase):
    def test_keeps_daily_weekly_monthly(self):
        start = dt.datetime(2026, 1, 1, 3, 10)
        names = [(start + dt.timedelta(days=i)).strftime(nm.FMT) for i in range(400)]
        kept = nm.keep(names)
        newest = sorted(names)[-14:]
        self.assertTrue(set(newest) <= kept)
        self.assertLessEqual(len(kept), 14 + 8 + 12)
        months = {n[:6] for n in kept}
        self.assertGreaterEqual(len(months), 12)  # one per month for a year
        self.assertIn(sorted(names)[-1], kept)


class Run(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='notes-maint-test-'))
        self.data = self.tmp / 'data'
        for d in ('recordings', 'audio', 'inbox'):
            (self.data / d).mkdir(parents=True)
        (self.data / 'recordings' / 'a.json').write_text('{"id":"a"}')
        (self.data / 'audio' / 'a').write_bytes(b'x' * 1000)
        (self.data / 'audio' / 'orphan').write_bytes(b'y')
        self.old = time.time() - 9 * 86400
        for rel in ('audio/b.part', 'tokens.json.12.tmp', 'inbox/1-old.json'):
            (self.data / rel).write_text('z')
            os.utime(self.data / rel, (self.old, self.old))
        (self.data / 'audio' / 'c.part').write_text('uploading now')
        self.env = self.tmp / '.env'
        self.env.write_text('SECRET=1')
        nm.DATA, nm.ENV, nm.DEST = self.data, self.env, self.tmp / 'backups'

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp)

    def test_snapshot_clean_and_hardlinks(self):
        self.assertEqual(nm.main(dt.datetime(2026, 12, 4, 3, 10)), 0)
        self.assertEqual(nm.main(dt.datetime(2026, 12, 5, 3, 10)), 0)
        snaps = nm.DEST / 'snapshots'
        a1, a2 = (snaps / n / 'data' / 'audio' / 'a' for n in ('20261204-0310', '20261205-0310'))
        self.assertEqual(a1.stat().st_ino, a2.stat().st_ino)  # unchanged audio stored once
        self.assertFalse((snaps / '20261204-0310' / 'data' / 'audio' / 'c.part').exists())
        self.assertEqual(oct((snaps / '20261205-0310' / 'env').stat().st_mode & 0o777), '0o600')
        last = json.loads((nm.DEST / 'last.json').read_text())
        self.assertTrue(last['ok'])
        self.assertEqual(last['recordings'], 1)
        self.assertEqual(last['orphanAudio'], ['orphan'])
        # old leftovers gone, fresh upload, recordings and audio kept
        self.assertFalse((self.data / 'audio' / 'b.part').exists())
        self.assertFalse((self.data / 'tokens.json.12.tmp').exists())
        self.assertFalse((self.data / 'inbox' / '1-old.json').exists())
        for rel in ('audio/c.part', 'audio/a', 'audio/orphan', 'recordings/a.json'):
            self.assertTrue((self.data / rel).exists(), rel)
        self.assertEqual(len((nm.DEST / 'maintenance.log').read_text().splitlines()), 2)
        prom = self.tmp / 'notes_backup.prom'
        nm.metrics(prom)
        value = int(prom.read_text().split('tmf_notes_backup_newest_snapshot_timestamp_seconds ')[-1])
        self.assertLess(abs(time.time() - value), 60)
        (snaps / '20261206-0310.part').mkdir()  # a half-done run never counts
        os.utime(snaps / '20261206-0310.part', (value + 3600, value + 3600))
        nm.metrics(prom)
        self.assertEqual(int(prom.read_text().split('_seconds ')[-1]), value)

    def test_failure_is_recorded(self):
        nm.DATA = self.tmp / 'missing'
        self.assertEqual(nm.main(), 1)
        self.assertFalse(json.loads((nm.DEST / 'last.json').read_text())['ok'])


if __name__ == '__main__':
    unittest.main()
