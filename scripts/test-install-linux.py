#!/usr/bin/env python3
"""Exercise Linux installation with verified local assets and no real user data."""
import hashlib
import io
import os
import errno
import pty
import select
import signal
import shutil
import termios
from pathlib import Path
import subprocess
import tarfile
import tempfile
import time
import unittest

INSTALLER = Path(__file__).resolve().with_name("install.sh")


class LinuxInstaller(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="rustcode-install-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.home = self.root / "home with spaces"
        self.home.mkdir()
        self.assets = self.root / "assets"
        self.assets.mkdir()
        self.commands = self.root / "commands"
        self.commands.mkdir()
        self.command("uname", 'case "$1" in -s) echo Linux;; -m) echo x86_64;; esac')
        self.command("ldconfig", 'echo "libwebkit2gtk-4.1.so.0 (libc6,x86-64) => /usr/lib/libwebkit2gtk-4.1.so.0"')
        self.command("ldd", 'echo "libc.so.6 => /usr/lib/libc.so.6"')
        self.command("update-desktop-database", "exit 0")
        # Never the real user manager: every call is recorded instead.
        self.systemctl_log = self.root / "systemctl.log"
        self.command("systemctl", 'echo "$@" >> "%s"' % self.systemctl_log)
        self.archive("RustCode-1.2.3-linux-x86_64.tar.gz", {
            "./usr/bin/rc": b"#!/bin/sh\necho shared-engine\n",
            "./usr/bin/rustcode-desktop": b"#!/bin/sh\nexit 0\n",
        })
        self.appimage = self.assets / "RustCode-1.2.3-linux-x86_64.AppImage"
        self.appimage.write_text("#!/bin/sh\nexit 1\n")
        # Deliberately no standalone CLI archive: shared installs must not fetch it.
        self.manifest()

    def command(self, name, body):
        path = self.commands / name
        path.write_text("#!/bin/sh\n" + body + "\n")
        path.chmod(0o755)

    def archive(self, name, files):
        with tarfile.open(self.assets / name, "w:gz") as archive:
            for path, content in files.items():
                entry = tarfile.TarInfo(path)
                entry.mode = 0o755
                entry.size = len(content)
                archive.addfile(entry, io.BytesIO(content))

    def manifest(self):
        entries = []
        for path in self.assets.iterdir():
            if path.name != "SHA256SUMS":
                entries.append(hashlib.sha256(path.read_bytes()).hexdigest() + "  " + path.name)
        (self.assets / "SHA256SUMS").write_text("\n".join(entries) + "\n")

    def run_installer(self, *args, success=True):
        env = dict(os.environ, CI="1", HOME=str(self.home), XDG_DATA_HOME=str(self.home / "data"),
                   XDG_CONFIG_HOME=str(self.home / "config"),
                   RUSTCODE_INSTALL_ARTIFACTS=str(self.assets),
                   PATH=str(self.commands) + os.pathsep + os.environ["PATH"])
        result = subprocess.run(["bash", str(INSTALLER), "--bin-dir", str(self.home / "bin"), *args],
                                env=env, text=True, capture_output=True, timeout=20)
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def run_interactive(self, replies, *args, success=True, env_overrides=None):
        env = dict(os.environ, HOME=str(self.home), XDG_DATA_HOME=str(self.home / "data"),
                   XDG_CONFIG_HOME=str(self.home / "config"), TERM="xterm", NO_COLOR="1",
                   RUSTCODE_INSTALL_ARTIFACTS=str(self.assets),
                   PATH=str(self.home / "bin") + os.pathsep + str(self.commands) + ":/usr/bin:/bin")
        for key in ("CI", "RUSTCODE_VERSION", "RUSTCODE_WITH_HARNESS"):
            env.pop(key, None)
        env.update(env_overrides or {})
        pid, master = pty.fork()
        if pid == 0:
            os.execve("/bin/bash", ["bash", "-c",
                      'cat "$1" | bash -s -- --bin-dir "$2" "${@:3}"',
                      "installer-test", str(INSTALLER), str(self.home / "bin"), *args], env)
        before = termios.tcgetattr(master)
        output = b""
        position = 0
        pending = list(replies)
        deadline = time.monotonic() + 20
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self.fail("Installer stalled: " + output.decode(errors="replace"))
                ready, _, _ = select.select([master], [], [], remaining)
                if not ready:
                    self.fail("Installer stalled: " + output.decode(errors="replace"))
                try:
                    chunk = os.read(master, 65536)
                except OSError as error:
                    if error.errno == errno.EIO:
                        break
                    raise
                if not chunk:
                    break
                output += chunk
                if pending and pending[0][0].encode() in output[position:]:
                    _, keys = pending.pop(0)
                    position = len(output)
                    os.write(master, keys)
            _, status = os.waitpid(pid, 0)
            pid = None
            text = output.decode(errors="replace")
            self.assertFalse(pending, text)
            self.assertEqual(os.waitstatus_to_exitcode(status) == 0, success, text)
            self.assertEqual(termios.tcgetattr(master), before, text)
            return text
        finally:
            if pid is not None:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
            os.close(master)

    def interactive_assets(self):
        self.release_archives()
        self.archive("RustCode-2.0.0-linux-x86_64.tar.gz", {
            "./usr/bin/rc": b"#!/bin/sh\necho rc 2.0.0\n",
            "./usr/bin/rustcode-desktop": b"#!/bin/sh\nexit 0\n",
        })
        (self.assets / "RustCode-1.2.3-linux-x86_64.tar.gz").unlink()
        self.appimage.unlink()
        self.manifest()

    def test_interactive_product_choices_from_piped_script(self):
        for product in (1, 2, 3):
            with self.subTest(product=product):
                self.interactive_assets()
                output = self.run_interactive([
                    ("> Install", b"1"),
                    ("> RustCode app", str(product).encode()),
                ])
                self.assertEqual((self.home / "bin/rc").exists(), product != 2)
                self.assertEqual(self.engine.exists(), product != 2)
                self.assertEqual((self.home / "bin/rustcode").exists(), product != 1)
                self.assertIn("Installation complete", output)
                shutil.rmtree(self.home)
                self.home.mkdir()
                self.appimage.write_text("#!/bin/sh\nexit 1\n")
                self.archive("RustCode-1.2.3-linux-x86_64.tar.gz", {})

    def test_interactive_upgrade_keeps_harness_only(self):
        self.interactive_assets()
        self.binary("rustcode", b'#!/bin/sh\necho rustcode 1.50.0\n')
        output = self.run_interactive([("> Upgrade", b"\n"), ("> RustCode harness", b"\n")])
        self.assertIn("Selected: Upgrade", output)
        self.assertFalse((self.home / "bin/rc").exists())
        self.assertFalse(self.engine.exists())
        self.assertEqual((self.home / "bin/rustcode").read_bytes(), self.HARNESS)

    def test_interactive_upgrade_keeps_cli_only(self):
        self.interactive_assets()
        self.binary("rc", b'#!/bin/sh\necho rc 1.50.0\n')
        self.run_interactive([("> Upgrade", b"\n"), ("> RustCode app", b"\n")])
        self.assertFalse(self.engine.exists())
        self.assertFalse((self.home / "bin/rustcode").exists())
        self.assertIn("rc-cli", (self.home / "bin/rc").read_text())

    def test_interactive_migration_preserves_service_protection(self):
        self.interactive_assets()
        legacy = self.binary("rustcode", self.LEGACY_CLI)
        self.legacy_unit(legacy)
        self.run_interactive([("> Migrate", b"\n"), ("> RustCode app", b"\n")])
        self.assertIn(str(self.home / "bin/rc"), self.unit.read_text())
        self.assertEqual(legacy.read_bytes(), self.LEGACY_CLI)
        self.assertFalse(self.engine.exists())

    def test_fully_current_installation_has_no_actions(self):
        self.interactive_assets()
        self.run_installer()
        self.binary("rustcode", b'#!/bin/sh\necho rustcode 2.0.0\n')
        output = self.run_interactive([])
        self.assertIn("All products are up to date", output)
        self.assertNotIn("What would you like to do?", output)

    def test_existing_appimage_version_is_read_without_launching_desktop(self):
        self.release_archives()
        self.appimage.parent.joinpath("RustCode-1.2.3-linux-x86_64.tar.gz").unlink()
        self.manifest()
        installed = self.home / "Applications/RustCode.AppImage"
        installed.parent.mkdir()
        installed.write_text(
            '#!/bin/sh\n[ "$1" = --appimage-extract ] || exit 99\n'
            'mkdir -p squashfs-root/usr/bin\n'
            'printf "#!/bin/sh\\necho rc 1.50.0\\n" > squashfs-root/usr/bin/rc\n'
            'chmod +x squashfs-root/usr/bin/rc\n')
        installed.chmod(0o755)
        self.appimage.rename(self.assets / "RustCode-2.0.0-linux-x86_64.AppImage")
        self.manifest()
        output = self.run_interactive([("> Upgrade", b"q")], success=False)
        self.assertIn("Desktop: 1.50.0", output)

    def test_interactive_old_version_offers_migrate_without_service(self):
        self.interactive_assets()
        self.binary("rustcode", b'#!/bin/sh\necho rustcode 1.44.0\n')
        output = self.run_interactive([("> Migrate", b"q")], success=False)
        self.assertIn("Legacy app CLI/service detected", output)
        self.assertFalse((self.home / "bin/rc").exists())

    def test_interactive_navigation(self):
        self.interactive_assets()
        output = self.run_interactive([("> Install", b"\n"), ("> RustCode app", b"\x1b[Bj\x1b[Ak\n")])
        self.assertIn("Selected: RustCode app", output)
        self.assertFalse((self.home / "bin/rustcode").exists())

    def test_interactive_cancel_at_either_prompt_changes_nothing(self):
        self.interactive_assets()
        for keys in (b"q", b"\x03"):
            for second in (False, True):
                replies = [("> Install", b"\n"), ("> RustCode app", keys)] if second else [("> Install", keys)]
                self.run_interactive(replies, success=False)
                self.assertEqual(list(self.home.iterdir()), [])
                self.assertFalse(self.systemctl_log.exists())

    def test_interactive_error_restores_terminal(self):
        self.interactive_assets()
        (self.assets / "rustcode-linux-x86_64.tar.gz").write_bytes(b"corrupt")
        output = self.run_interactive([("> Install", b"1"), ("> RustCode app", b"2")], success=False)
        self.assertIn("SHA-256 mismatch", output)
        self.assertFalse((self.home / "bin").exists())

    def test_prompt_suppression_with_yes_ci_and_dumb_term(self):
        self.interactive_assets()
        for args, env in [(("--yes",), {}), ((), {"CI": ""}), ((), {"TERM": "dumb"})]:
            output = self.run_interactive([], *args, env_overrides=env)
            self.assertNotIn("Which product?", output)
            self.assertNotIn("What would you like to do?", output)
            self.assertTrue(self.engine.exists())
            self.assertFalse((self.home / "bin/rustcode").exists())

    def test_selection_flags_answer_product_prompt(self):
        self.interactive_assets()
        output = self.run_interactive([("> Install", b"\n")], "--no-app", "--with-harness")
        self.assertNotIn("Which product?", output)
        self.assertTrue((self.home / "bin/rc").exists())
        self.assertTrue((self.home / "bin/rustcode").exists())
        self.assertFalse(self.engine.exists())

    def test_without_controlling_terminal_keeps_unattended_defaults(self):
        self.interactive_assets()
        env = dict(os.environ, HOME=str(self.home), XDG_DATA_HOME=str(self.home / "data"),
                   XDG_CONFIG_HOME=str(self.home / "config"), TERM="xterm", NO_COLOR="1",
                   RUSTCODE_INSTALL_ARTIFACTS=str(self.assets),
                   PATH=str(self.commands) + ":/usr/bin:/bin")
        env.pop("CI", None)
        env.pop("RUSTCODE_VERSION", None)
        env.pop("RUSTCODE_WITH_HARNESS", None)
        result = subprocess.run(["bash", str(INSTALLER), "--bin-dir", str(self.home / "bin")],
                                env=env, input="", text=True, capture_output=True,
                                start_new_session=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("Which product?", result.stdout)
        self.assertNotIn("\x1b", result.stdout)
        self.assertTrue(self.engine.exists())
        self.assertFalse((self.home / "bin/rustcode").exists())

    def test_version_answers_action_prompt(self):
        self.interactive_assets()
        output = self.run_interactive([("> RustCode app", b"1")], "--version", "2.0.0")
        self.assertNotIn("What would you like to do?", output)
        self.assertTrue(self.engine.exists())

    def test_upgrade_explicit_both_adds_the_missing_product(self):
        self.interactive_assets()
        self.binary("rustcode", b'#!/bin/sh\necho rustcode 1.50.0\n')
        self.run_interactive([("> Upgrade", b"\n"), ("> RustCode harness", b"3")])
        self.assertTrue(self.engine.exists())
        self.assertTrue((self.home / "bin/rc").exists())

    def test_homebrew_harness_is_left_to_homebrew(self):
        self.interactive_assets()
        cellar = self.home / "Cellar/rustcode-cli/1.50.0/bin/rustcode"
        cellar.parent.mkdir(parents=True)
        cellar.write_text('#!/bin/sh\necho rustcode 1.50.0\n')
        cellar.chmod(0o755)
        (self.home / "bin").mkdir()
        (self.home / "bin/rustcode").symlink_to(cellar)
        output = self.run_interactive([("> Upgrade", b"\n"), ("> RustCode harness", b"\n")])
        self.assertIn("brew upgrade lhagfoss/tap/rustcode-cli", output)
        self.assertIn("rustcode 1.50.0", cellar.read_text())
        self.assertFalse((self.home / "bin/rc").exists())

    def test_modern_missing_rc_asset_never_installs_harness_as_rc(self):
        self.release_archives()
        (self.assets / "rc-linux-x86_64.tar.gz").unlink()
        self.manifest()
        self.run_installer("--no-app", success=False)
        self.assertFalse((self.home / "bin/rc").exists())

    def test_modern_rc_archive_cannot_contain_harness_instead(self):
        self.archive("rc-linux-x86_64.tar.gz", {"rustcode-linux-x86_64": self.HARNESS})
        self.manifest()
        self.run_installer("--no-app", success=False)
        self.assertFalse((self.home / "bin/rc").exists())

    def test_only_explicit_legacy_version_can_use_old_cli_asset(self):
        self.archive("rustcode-linux-x86_64.tar.gz", {"rustcode-linux-x86_64": self.LEGACY_CLI})
        self.manifest()
        self.run_installer("--no-app", "--version", "1.44.0")
        self.assertEqual((self.home / "bin/rc").read_bytes(), self.LEGACY_CLI)

    def test_pre_split_harness_install_is_rejected(self):
        self.release_archives()
        self.run_installer("--no-app", "--with-harness", "--version", "1.44.0", success=False)
        self.assertFalse((self.home / "bin/rc").exists())

    def test_homebrew_binaries_are_left_to_homebrew(self):
        self.interactive_assets()
        cellar = self.home / "Cellar/rustcode/1.50.0/bin/rc"
        cellar.parent.mkdir(parents=True)
        cellar.write_text('#!/bin/sh\necho rc 1.50.0\n')
        cellar.chmod(0o755)
        (self.home / "bin").mkdir()
        (self.home / "bin/rc").symlink_to(cellar)
        output = self.run_interactive([("> Upgrade", b"\n"), ("> RustCode app", b"\n")])
        self.assertIn("brew upgrade lhagfoss/tap/rustcode", output)
        self.assertIn("rc 1.50.0", cellar.read_text())
        self.assertTrue((self.home / "bin/rc").is_symlink())

    @property
    def engine(self):
        return self.home / "data/rustcode/desktop/usr/bin/rc"

    def test_auto_shares_engine_and_preserves_link_on_reinstall(self):
        self.run_installer()
        cli = self.home / "bin/rc"
        self.assertTrue(cli.is_symlink())
        self.assertEqual(cli.resolve(), self.engine)
        self.assertEqual(subprocess.check_output([str(cli)], text=True).strip(), "shared-engine")
        self.run_installer()
        self.assertTrue(cli.is_symlink())
        entry = (self.home / "data/applications/rustcode.desktop").read_text()
        self.assertIn('Exec="' + str(self.engine.with_name("rustcode-desktop")) + '" %U', entry)

    def test_no_cli_preserves_existing_cli(self):
        cli = self.home / "bin/rc"
        cli.parent.mkdir()
        cli.write_text("existing CLI")
        self.run_installer("--no-cli", "--system-webkit")
        self.assertEqual(cli.read_text(), "existing CLI")
        self.assertTrue(self.engine.exists())

    def test_missing_webkit_is_actionable_and_does_not_install(self):
        self.command("ldconfig", "exit 0")
        output = self.run_installer("--system-webkit", success=False)
        self.assertIn("sudo pacman -S webkit2gtk-4.1", output)
        self.assertFalse(self.engine.exists())
        self.assertFalse((self.home / "bin/rc").exists())

    def test_missing_transitive_dependency_stops_before_install(self):
        self.command("ldd", 'echo "libexample.so => not found"')
        self.run_installer("--system-webkit", success=False)
        self.assertFalse(self.engine.exists())

    def test_checksum_failure_stops_before_install(self):
        with (self.assets / "RustCode-1.2.3-linux-x86_64.tar.gz").open("ab") as archive:
            archive.write(b"tampered")
        self.assertIn("SHA-256 mismatch", self.run_installer("--system-webkit", success=False))
        self.assertFalse(self.engine.exists())

    def test_incomplete_archive_stops_before_install(self):
        self.archive("RustCode-1.2.3-linux-x86_64.tar.gz", {"./usr/bin/rc": b"engine"})
        self.manifest()
        self.run_installer("--system-webkit", success=False)
        self.assertFalse(self.engine.exists())

    def test_explicit_appimage_and_auto_fallback(self):
        self.run_installer("--appimage", "--no-cli")
        self.assertEqual((self.home / "Applications/RustCode.AppImage").read_bytes(), self.appimage.read_bytes())
        self.assertFalse(self.engine.exists())
        self.command("ldconfig", "exit 0")
        self.run_installer("--no-cli")
        self.assertFalse(self.engine.exists())

    def test_old_release_without_tarball_uses_appimage(self):
        (self.assets / "RustCode-1.2.3-linux-x86_64.tar.gz").unlink()
        self.manifest()
        self.run_installer("--no-cli")
        self.assertTrue((self.home / "Applications/RustCode.AppImage").exists())

    def test_with_harness_installs_standalone_rustcode_binary(self):
        self.archive("rc-linux-x86_64.tar.gz", {
            "rc-linux-x86_64": b"#!/bin/sh\necho rc-cli\n",
        })
        self.archive("rustcode-linux-x86_64.tar.gz", {
            "rustcode-linux-x86_64": b"#!/bin/sh\necho standalone-harness\n",
        })
        self.manifest()
        self.run_installer("--no-app", "--with-harness")
        self.assertEqual(
            subprocess.check_output([str(self.home / "bin/rc")], text=True).strip(),
            "rc-cli",
        )
        self.assertEqual(
            subprocess.check_output([str(self.home / "bin/rustcode")], text=True).strip(),
            "standalone-harness",
        )

    # The server service an older release installed (LagosVPS, 1.45.0).

    LEGACY_CLI = b'#!/bin/sh\ncase "$1" in server) exit 0;; esac\necho legacy-cli\n'
    HARNESS = b'#!/bin/sh\ncase "$1" in server) echo "unrecognized subcommand \'server\'" >&2; exit 2;; esac\necho standalone-harness\n'

    def release_archives(self):
        self.rc_log = self.root / "rc.log"
        self.archive("rc-linux-x86_64.tar.gz", {
            "rc-linux-x86_64": b'#!/bin/sh\necho "$@" >> "%s"\necho rc-cli\n' % str(self.rc_log).encode(),
        })
        self.archive("rustcode-linux-x86_64.tar.gz", {"rustcode-linux-x86_64": self.HARNESS})
        self.manifest()

    @property
    def unit(self):
        return self.home / "config/systemd/user/rustcode-server.service"

    def legacy_unit(self, program, name="rustcode-server.service"):
        unit = self.unit.with_name(name)
        unit.parent.mkdir(parents=True, exist_ok=True)
        quoted = '"%s"' % program if " " in str(program) else str(program)
        unit.write_text(
            "[Unit]\nDescription=RustCode server\n\n[Service]\nType=simple\n"
            "ExecStart=%s server run --service\nRestart=on-failure\nRestartSec=5\n\n"
            "[Install]\nWantedBy=default.target\n" % quoted)
        unit.chmod(0o600)
        return unit

    def binary(self, name, content):
        path = self.home / "bin" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        path.chmod(0o755)
        return path

    def systemctl_calls(self):
        return self.systemctl_log.read_text().splitlines() if self.systemctl_log.exists() else []

    def test_a_legacy_unit_on_the_harness_is_pointed_at_rc_and_restarted(self):
        self.release_archives()
        # The harness was written over the server CLI: the unit is in a restart loop.
        self.binary("rustcode", self.HARNESS)
        self.legacy_unit(self.home / "bin/rustcode")
        output = self.run_installer("--no-app")
        rc = self.home / "bin/rc"
        unit = self.unit.read_text()
        self.assertIn('ExecStart="%s" server run --service\n' % rc, unit)
        self.assertNotIn("bin/rustcode", unit)
        self.assertIn("Restart=on-failure\n", unit)
        self.assertEqual(self.unit.stat().st_mode & 0o777, 0o600)
        self.assertIn("no longer the server CLI", output)
        self.assertEqual(self.systemctl_calls(),
                         ["--user daemon-reload", "--user restart rustcode-server.service"])
        # Again: nothing left to migrate.
        self.run_installer("--no-app")
        self.assertEqual(len(self.systemctl_calls()), 2)

    def test_a_legacy_unit_on_the_old_cli_restarts_once_no_turn_runs(self):
        self.release_archives()
        self.binary("rustcode", self.LEGACY_CLI)
        self.legacy_unit(self.home / "bin/rustcode")
        self.run_installer("--no-app")
        self.assertIn('ExecStart="%s" server run --service' % (self.home / "bin/rc"),
                      self.unit.read_text())
        self.assertEqual(self.systemctl_calls(), ["--user daemon-reload"])
        deadline = time.time() + 5
        while time.time() < deadline and not self.rc_log.exists():
            time.sleep(0.05)
        self.assertEqual(self.rc_log.read_text().strip(), "server restart --when-idle --yes")

    def test_a_unit_whose_program_is_gone_is_migrated_and_another_rc_is_left_alone(self):
        self.release_archives()
        gone = self.legacy_unit(self.home / "old/rc", name="rustcode-server-1a2b3c4d.service")
        elsewhere = self.binary("other-rc", b"#!/bin/sh\nexit 0\n")
        kept = self.legacy_unit(elsewhere)
        before = kept.read_text()
        self.run_installer("--no-app")
        self.assertIn('ExecStart="%s" server run --service' % (self.home / "bin/rc"), gone.read_text())
        self.assertEqual(kept.read_text(), before)
        self.assertIn("--user restart rustcode-server-1a2b3c4d.service", self.systemctl_calls())

    def test_the_harness_never_replaces_the_cli_a_service_still_runs(self):
        self.release_archives()
        legacy = self.binary("rustcode", self.LEGACY_CLI)
        self.legacy_unit(legacy)
        output = self.run_installer("--no-app", "--no-cli", "--with-harness")
        self.assertIn("NOT installing the standalone harness", output)
        self.assertEqual(legacy.read_bytes(), self.LEGACY_CLI)
        self.assertIn(str(legacy), self.unit.read_text())
        self.assertEqual(self.systemctl_calls(), [])

    def test_with_harness_migrates_the_service_before_installing_the_harness(self):
        self.release_archives()
        legacy = self.binary("rustcode", self.LEGACY_CLI)
        self.legacy_unit(legacy)
        self.run_installer("--no-app", "--with-harness")
        self.assertEqual(
            subprocess.check_output([str(legacy)], text=True).strip(), "standalone-harness")
        self.assertIn('ExecStart="%s" server run --service' % (self.home / "bin/rc"),
                      self.unit.read_text())


if __name__ == "__main__":
    unittest.main()
