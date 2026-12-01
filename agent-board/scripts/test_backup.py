"""Exercise the real backup CLI with a synthetic Docker function; never contact Docker."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

BASH = 'C:/Program Files/Git/bin/bash.exe' if os.name == 'nt' else shutil.which('bash')

class BackupTests(unittest.TestCase):
    def run_backup(self, mode, app=False, export=0, args='--container fixture-db-1', expect_dump=True, label=True, exporter_label=True):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'scripts').mkdir()
            shutil.copyfile(Path(__file__).with_name('backup.sh'), root / 'scripts/backup.sh')
            # A shell function always wins over the real executable. Unknown calls fail,
            # so a future script change cannot accidentally reach a production daemon.
            driver = root / 'driver.sh'
            driver.write_text(r'''#!/bin/bash
docker() {
  case "$*" in
    # What the exporter container is started with, and what this shell would hand it: the docker CLI
    # forwards `-e NAME` from its own environment, so the environment is part of the call.
    run\ *--export-blobs*) printf 'ARGS %s\n' "$*" >> "$CALLS"; env | grep -E '^(Board|ConnectionStrings)__' | sed 's/^/ENV /' >> "$CALLS"
      head -c 2048 /dev/zero; return "$EXPORT" ;;
    *--export-blobs*) printf 'ARGS %s\n' "$*" >> "$CALLS"; head -c 2048 /dev/zero; return "$EXPORT" ;;
    image\ inspect*) [ "$EXPORTER_LABEL" = yes ] && echo 1; return 0 ;;
    inspect*Config.Env*) printf '%s\n' 'ConnectionStrings__Board=Host=db;Password=synthetic-db-pw' 'Board__ApiToken=synthetic-board-token' \
        'Board__Blobs__Endpoint=http://blobs:9000' 'Board__Blobs__SecretKey=synthetic-s3-secret' 'Logging__LogLevel__Microsoft.AspNetCore=Warning' ;;
    inspect*Labels*) [ "$LABEL" = yes ] && echo 1; return 0 ;;
    *pg_isready*) return 0 ;;
    *pg_dump*) head -c 5000 /dev/zero ;;
    *psql*)
      case "$CASE" in
        failed) return 1 ;;
        malformed) printf 'not-a-number\n' ;;
        empty) return 0 ;;
        positive) printf '1\n' ;;
        *) printf '0\n' ;;
      esac ;;
    inspect*) [ "$APP" = yes ] && return 0 || return 1 ;;
    ps*) return 0 ;;
    *) echo 'Unexpected synthetic Docker call' >&2; return 99 ;;
  esac
}
export -f docker
cd "$(dirname "$0")/scripts"
bash ./backup.sh $ARGS
''', encoding='utf-8', newline='\n')
            result = subprocess.run([BASH, '--noprofile', '--norc', driver.as_posix()],
                env={**os.environ, 'CASE': mode, 'APP': 'yes' if app else 'no', 'EXPORT': str(export), 'ARGS': args,
                     'LABEL': 'yes' if label else 'no', 'EXPORTER_LABEL': 'yes' if exporter_label else 'no',
                     'CALLS': (root / 'calls.txt').as_posix()},
                capture_output=True, text=True, timeout=20)
            dumps = list((root / 'backups').glob('*.dump'))
            if expect_dump:
                self.assertEqual(len(dumps), 1, result.stdout + result.stderr)
                self.assertEqual(dumps[0].stat().st_size, 5000)
            result.archives = [a.stat().st_size for a in (root / 'backups').glob('*.blobs.tar')] if (root / 'backups').exists() else []
            result.calls = (root / 'calls.txt').read_text(encoding='utf-8') if (root / 'calls.txt').exists() else ''
            return result

    def test_unknown_attachment_requirements_fail_and_preserve_database_dump(self):
        for mode in ('failed', 'malformed', 'empty'):
            with self.subTest(mode=mode):
                result = self.run_backup(mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('completeness unverified', result.stderr)
                self.assertNotIn('dump is complete', result.stdout)
                print(f'Verified: {mode} attachment count fails without losing the database dump.')

    def test_known_attachments_require_the_object_store(self):
        result = self.run_backup('positive')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('bytes were not captured', result.stderr)
        print('Verified: known attachments cannot produce a successful database-only backup.')

    def test_verified_zero_attachments_can_complete_without_object_store(self):
        result = self.run_backup('zero')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('dump is complete', result.stdout)
        print('Verified: a verified zero count still permits a database-only backup.')

    # #528: the bytes come from the board's own --export-blobs on its app container, not from a copy of
    # whichever store's data directory. What must hold: a clean export is a complete backup; an export
    # that found objects missing keeps the archive but FAILS the run; any other failure keeps nothing.
    def test_the_app_exports_the_attachment_archive_and_a_clean_export_completes_the_backup(self):
        result = self.run_backup('positive', app=True, export=0)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.archives, [2048])
        self.assertIn('1 live attachment(s)', result.stdout)
        print('Verified: the attachment archive is exported by the board and a clean export completes the backup.')

    def test_an_export_that_found_objects_missing_keeps_the_archive_and_fails_the_backup(self):
        result = self.run_backup('positive', app=True, export=3)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.archives, [2048], 'the best copy there is, kept')
        self.assertIn('NOT a complete backup', result.stderr)
        print('Verified: an export reporting missing objects keeps both files and fails the run.')

    def test_a_failed_export_keeps_no_archive(self):
        result = self.run_backup('positive', app=True, export=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.archives, [], 'a failed export is not a backup of anything')
        print('Verified: a failed export leaves no partial archive behind.')

    def test_the_retired_blobs_option_is_refused_not_ignored(self):
        result = self.run_backup('positive', args='--container fixture-db-1 --blobs fixture-blobs-1', expect_dump=False)
        self.assertEqual(result.returncode, 2)
        self.assertIn('--blobs is gone', result.stderr)
        print('Verified: a runbook still passing --blobs is told what replaced it instead of silently getting something else.')

    # Review ^1344: an app from before #528 has no --export-blobs, so the backup taken BEFORE the cutover
    # cannot be exported by it. What must hold: such an app is never asked (it would start a second board
    # instead of refusing); a newer exporter image does the export with only the settings it needs and no
    # secret on any command line; and an exporter that cannot export is refused before anything is written.
    def test_an_app_without_export_blobs_is_never_asked_and_the_backup_says_what_to_use(self):
        result = self.run_backup('positive', app=True, label=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.calls, '', 'the old app was asked to run --export-blobs')
        self.assertEqual(result.archives, [])
        self.assertIn('predates --export-blobs', result.stderr)
        self.assertIn('--exporter-image', result.stderr)
        print('Verified: an app without the export label is not asked to export, and the failure names --exporter-image.')

    def test_an_exporter_image_exports_through_the_apps_network_with_only_the_settings_it_reads(self):
        result = self.run_backup('positive', app=True, label=False,
            args='--container fixture-db-1 --exporter-image agentboard-app:528')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.archives, [2048])
        args = [l for l in result.calls.splitlines() if l.startswith('ARGS ')]
        self.assertEqual(len(args), 1, result.calls)
        self.assertIn('run --rm -i --network container:fixture-app-1', args[0])
        self.assertIn('-e ConnectionStrings__Board', args[0])
        self.assertIn('-e Board__Blobs__Endpoint -e Board__Blobs__SecretKey', args[0])
        self.assertTrue(args[0].endswith('agentboard-app:528 --export-blobs'), args[0])
        for secret in ('synthetic-db-pw', 'synthetic-s3-secret', 'synthetic-board-token', 'ApiToken'):
            self.assertNotIn(secret, args[0], 'a secret or the board token is on the command line')
        env = [l for l in result.calls.splitlines() if l.startswith('ENV ')]
        self.assertIn('ENV Board__Blobs__SecretKey=synthetic-s3-secret', env)
        self.assertFalse(any('ApiToken' in l for l in env), 'the board token was put in the exporter\'s reach')
        print('Verified: the exporter joins the app network, gets the connection string and blob settings by name only, and never the board token.')

    def test_an_exporter_image_that_cannot_export_is_refused_before_anything_is_written(self):
        result = self.run_backup('positive', app=True, exporter_label=False,
            args='--container fixture-db-1 --exporter-image agentboard-app:old', expect_dump=False)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.calls, '')
        self.assertIn('does not have --export-blobs', result.stderr)
        print('Verified: an exporter image without --export-blobs is refused before the dump or any export.')

if __name__ == '__main__':
    unittest.main(verbosity=2)
