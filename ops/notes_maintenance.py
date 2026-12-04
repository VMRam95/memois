#!/usr/bin/env python3
"""Notes on tmf-internal: daily snapshot of the data folder and bounded cleanup.

Runs from /etc/cron.d/notes-maintenance as tmf. Snapshots use rsync --link-dest, so audio that did not change is
stored once. Keeps the last 14 days, the newest snapshot of each of the last 8 weeks and of the last 12 months.
A snapshot only counts once every recording on disk is in it with the same audio size.
Cleanup: interrupted uploads (*.part) and temp files (*.tmp) older than a day, release notices stuck in the inbox
for more than 7 days. It never deletes recordings or audio; orphan audio is only reported.
Status: <backups>/last.json and one JSON line per run in <backups>/maintenance.log. Restore: docs/MOBILE-PWA.md.
"""
import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

DATA = Path(os.environ.get('NOTES_DATA', '/home/tmf/apps/memois-deploy/data'))
ENV = Path(os.environ.get('NOTES_ENV', '/home/tmf/apps/memois-deploy/.env'))
DEST = Path(os.environ.get('NOTES_BACKUPS', '/home/tmf/backups/notes'))
FMT = '%Y%m%d-%H%M'


def keep(names, daily=14, weekly=8, monthly=12):
    """Snapshot names to keep: newest `daily`, plus the newest of each of the last weeks and months."""
    newest_first = sorted(names, reverse=True)
    weeks, months = {}, {}
    for n in newest_first:
        d = dt.datetime.strptime(n, FMT)
        weeks.setdefault(d.isocalendar()[:2], n)
        months.setdefault((d.year, d.month), n)
    return set(newest_first[:daily]) | set(list(weeks.values())[:weekly]) | set(list(months.values())[:monthly])


def snapshot(data, env, dest, now):
    snaps = dest / 'snapshots'
    snaps.mkdir(parents=True, exist_ok=True)
    os.chmod(dest, 0o700)
    done = sorted(p for p in snaps.iterdir() if p.is_dir() and not p.name.endswith('.part'))
    target = snaps / now.strftime(FMT)
    part = snaps / (target.name + '.part')
    shutil.rmtree(part, ignore_errors=True)
    part.mkdir()  # GNU rsync creates only the last level of the destination
    before = {p.name for p in (data / 'recordings').glob('*.json')}
    cmd = ['rsync', '-a', '--exclude', '*.part', '--exclude', '*.tmp']
    if done:
        cmd.append(f'--link-dest={done[-1] / "data"}')
    subprocess.run(cmd + [f'{data}/', f'{part / "data"}/'], check=True)
    if env.exists():
        shutil.copy2(env, part / 'env')
        os.chmod(part / 'env', 0o600)
    # Check: what was on disk before the copy (and is still there) must be in it, audio with the same size.
    got = {p.name for p in (part / 'data' / 'recordings').glob('*.json')}
    missing = [n for n in before - got if (data / 'recordings' / n).exists()]
    for a in (data / 'audio').iterdir():
        b = part / 'data' / 'audio' / a.name
        if a.suffix not in ('.part', '.tmp') and a.exists() and (not b.exists() or b.stat().st_size != a.stat().st_size):
            missing.append('audio/' + a.name)
    if missing:
        shutil.rmtree(part, ignore_errors=True)
        raise RuntimeError(f'snapshot incomplete: {missing[:5]}')
    if target.exists():
        shutil.rmtree(target)
    part.rename(target)
    return target, len(got)


def prune(dest):
    snaps = dest / 'snapshots'
    names = [p.name for p in snaps.iterdir() if p.is_dir() and not p.name.endswith('.part')]
    kept = keep(names)
    removed = sorted(set(names) - kept)
    for n in removed:
        shutil.rmtree(snaps / n)
    for p in snaps.glob('*.part'):  # a run that died halfway
        shutil.rmtree(p, ignore_errors=True)
    return removed


def clean(data, now_ts):
    removed = []
    for pattern, age in (('audio/*.part', 86400), ('**/*.tmp', 86400), ('inbox/*.json', 7 * 86400)):
        for p in data.glob(pattern):
            if now_ts - p.stat().st_mtime > age:
                p.unlink()
                removed.append(str(p.relative_to(data)))
    ids = {p.stem for p in (data / 'recordings').glob('*.json')}
    orphans = [a.name for a in (data / 'audio').iterdir() if a.suffix not in ('.part', '.tmp') and a.name not in ids]
    return removed, orphans


def main(now=None):
    now = now or dt.datetime.now()
    DEST.mkdir(parents=True, exist_ok=True)
    status = {'at': now.isoformat(timespec='seconds'), 'ok': False}
    try:
        need = sum(f.stat().st_size for f in DATA.rglob('*') if f.is_file())
        free = shutil.disk_usage(DEST).free
        if free < 2 * need:
            raise RuntimeError(f'not enough space: {free} free, {need} of data')
        target, recordings = snapshot(DATA, ENV, DEST, now)
        removed, orphans = clean(DATA, time.time())
        status.update(ok=True, snapshot=target.name, recordings=recordings, dataBytes=need,
                      pruned=prune(DEST), cleaned=removed, orphanAudio=orphans)
    except Exception as err:  # noqa: BLE001 - recorded in the status for whoever checks it
        status['error'] = str(err)
    (DEST / 'last.json').write_text(json.dumps(status, indent=1))
    with open(DEST / 'maintenance.log', 'a') as log:
        log.write(json.dumps(status) + '\n')
    return 0 if status['ok'] else 1


def metrics(out):
    """Textfile for node-exporter: the Grafana rule "[INTERNAL] Notes backup stale" alerts when it ages past 26 h."""
    snaps = [p for p in (DEST / 'snapshots').glob('*') if p.is_dir() and not p.name.endswith('.part')]
    lines = ['# HELP tmf_notes_backup_newest_snapshot_timestamp_seconds Unix time of the newest verified Notes snapshot.',
             '# TYPE tmf_notes_backup_newest_snapshot_timestamp_seconds gauge']
    if snaps:
        lines.append(f'tmf_notes_backup_newest_snapshot_timestamp_seconds {int(max(p.stat().st_mtime for p in snaps))}')
    tmp = Path(f'{out}.tmp')
    tmp.write_text('\n'.join(lines) + '\n')
    os.chmod(tmp, 0o644)
    tmp.rename(out)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--metrics']:
        sys.exit(metrics(Path(sys.argv[2])))
    sys.exit(main())
