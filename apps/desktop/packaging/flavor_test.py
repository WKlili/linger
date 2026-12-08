import importlib.util
import os
import plistlib
import sys
import tempfile
import unittest
import zipfile
from unittest import mock

PACKAGING = os.path.dirname(os.path.abspath(__file__))
DESKTOP = os.path.dirname(PACKAGING)
sys.path.insert(0, PACKAGING)

from flavor import STABLE_FLAVOR, load_flavor  # noqa: E402


def _load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class PackagingFlavorTest(unittest.TestCase):
    def test_stable_defaults_match_official_release_identity(self):
        self.assertEqual(load_flavor(DESKTOP, ""), STABLE_FLAVOR)
        self.assertEqual(load_flavor(DESKTOP, "stable"), STABLE_FLAVOR)
        self.assertEqual(STABLE_FLAVOR.display_name, "Linger")
        self.assertTrue(STABLE_FLAVOR.allow_legacy_migration)
        self.assertEqual(STABLE_FLAVOR.macos.app_name, "Linger.app")
        self.assertEqual(
            STABLE_FLAVOR.macos.bundle_id, "com.simplexai.linger.desktop.preview"
        )
        self.assertEqual(
            STABLE_FLAVOR.macos.window_share_bundle_id, "com.heylinger.window-share"
        )
        self.assertEqual(STABLE_FLAVOR.windows.install_dir_name, "Linger")
        self.assertEqual(STABLE_FLAVOR.windows.shortcut_name, "Linger.lnk")
        self.assertEqual(STABLE_FLAVOR.linux.archive_prefix, "Linger")
        self.assertEqual(STABLE_FLAVOR.release.artifact_prefix, "Linger")

    def test_canary_flavor_and_resources_exist_and_are_isolated(self):
        canary = load_flavor(DESKTOP, "canary")
        self.assertEqual(canary.id, "canary")
        self.assertEqual(canary.display_name, "Linger Canary")
        self.assertFalse(canary.allow_legacy_migration)
        self.assertEqual(canary.macos.app_name, "Linger Canary.app")
        self.assertEqual(
            canary.macos.bundle_id, "com.simplexai.linger.desktop.canary"
        )
        self.assertEqual(
            canary.macos.window_share_bundle_id, "com.heylinger.window-share.canary"
        )
        self.assertEqual(canary.windows.install_dir_name, "Linger Canary")
        self.assertEqual(
            canary.windows.uninstall_registry_key,
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Linger Canary",
        )
        self.assertEqual(canary.windows.shortcut_name, "Linger Canary.lnk")
        self.assertEqual(
            canary.windows.app_user_model_id, "com.simplexai.linger.desktop.canary"
        )
        self.assertEqual(canary.linux.archive_prefix, "Linger-Canary")
        self.assertEqual(canary.release.artifact_prefix, "Linger-Canary")

        for asset, magic in (
            ("icon.png", b"\x89PNG"),
            ("linger.icns", b"icns"),
            ("linger.ico", b"\x00\x00\x01\x00"),
        ):
            stable_path = STABLE_FLAVOR.resource_path(DESKTOP, asset)
            canary_path = canary.resource_path(DESKTOP, asset)
            self.assertNotEqual(stable_path, canary_path)
            self.assertTrue(os.path.isfile(canary_path), f"missing {canary_path}")
            with open(canary_path, "rb") as handle:
                self.assertEqual(handle.read(len(magic)), magic, f"bad magic in {asset}")

    def test_unknown_flavor_fails_closed(self):
        with self.assertRaisesRegex(ValueError, 'Unknown LINGER_FLAVOR "nightly"'):
            load_flavor(DESKTOP, "nightly")

    def test_mac_window_share_bundle_uses_flavor_identity_and_icon(self):
        mac_pkg = _load_module(
            "mac_package_test", os.path.join(PACKAGING, "mac", "package.py")
        )
        canary = load_flavor(DESKTOP, "canary")
        with tempfile.TemporaryDirectory() as tmp:
            fake_bin = os.path.join(tmp, "linger-window-share")
            with open(fake_bin, "wb") as handle:
                handle.write(b"\xcf\xfa\xed\xfehelper")
            computer_dir = os.path.join(tmp, "computer")
            bundle = mac_pkg.stage_window_share_bundle(
                computer_dir, fake_bin, "0.2.4-canary.1", flavor=canary
            )
            self.assertEqual(os.path.basename(bundle), "LingerWindowShare.app")
            with open(os.path.join(bundle, "Contents", "Info.plist"), "rb") as handle:
                info = plistlib.load(handle)
            self.assertEqual(
                info["CFBundleIdentifier"], "com.heylinger.window-share.canary"
            )
            self.assertEqual(info["CFBundleDisplayName"], "Linger Canary")
            self.assertEqual(info["CFBundleName"], "Linger Canary")
            with open(
                os.path.join(bundle, "Contents", "Resources", "linger.icns"), "rb"
            ) as actual, open(canary.resource_path(DESKTOP, "linger.icns"), "rb") as expected:
                self.assertEqual(actual.read(), expected.read())

        privacy = mac_pkg.privacy_usage("Linger Canary")
        self.assertTrue(
            all("Linger Canary" in value for value in privacy.values())
        )

    def test_mac_stage_app_renames_electron_helpers_to_match_bundle_name(self):
        mac_pkg = _load_module(
            "mac_package_stage_test", os.path.join(PACKAGING, "mac", "package.py")
        )
        canary = load_flavor(DESKTOP, "canary")
        helper_suffixes = ("", " (Renderer)", " (GPU)", " (Plugin)")
        with tempfile.TemporaryDirectory() as tmp:
            electron_zip = os.path.join(tmp, "electron.zip")
            with zipfile.ZipFile(electron_zip, "w") as archive:
                archive.writestr(
                    "Electron.app/Contents/Info.plist",
                    plistlib.dumps({"CFBundleName": "Electron"}),
                )
                archive.writestr("Electron.app/Contents/MacOS/Electron", b"bin")
                archive.writestr("Electron.app/Contents/Resources/default_app.asar", b"x")
                for suffix in helper_suffixes:
                    helper_app = f"Electron Helper{suffix}.app"
                    helper_bin = f"Electron Helper{suffix}"
                    archive.writestr(
                        f"Electron.app/Contents/Frameworks/{helper_app}/Contents/Info.plist",
                        plistlib.dumps({"CFBundleName": helper_bin}),
                    )
                    archive.writestr(
                        f"Electron.app/Contents/Frameworks/{helper_app}/Contents/MacOS/{helper_bin}",
                        b"helper-bin",
                    )

            fake_dist = os.path.join(tmp, "dist")
            os.makedirs(fake_dist, exist_ok=True)
            fake_daemon = os.path.join(tmp, "linger-computer-daemon")
            with open(fake_daemon, "wb") as handle:
                handle.write(b"\xcf\xfa\xed\xfedaemon")
            fake_workdir = os.path.join(tmp, "work")
            os.makedirs(fake_workdir, exist_ok=True)

            with (
                mock.patch.object(mac_pkg, "DESKTOP", tmp),
                mock.patch.object(mac_pkg, "electron_zip", return_value=electron_zip),
                mock.patch.object(mac_pkg, "daemon_binary", return_value=fake_daemon),
                mock.patch.object(
                    mac_pkg,
                    "window_share_binary",
                    return_value=os.path.join(tmp, "missing-helper"),
                ),
                mock.patch.object(mac_pkg.computer_tools, "copy"),
                mock.patch.object(mac_pkg, "write_icon"),
            ):
                _stage, app = mac_pkg.stage_app(
                    "arm64", "0.2.4-canary.1", "44.0.0", fake_workdir, tmp, flavor=canary
                )

            self.assertEqual(os.path.basename(app), "Linger Canary.app")
            with open(os.path.join(app, "Contents", "Info.plist"), "rb") as handle:
                app_info = plistlib.load(handle)
            bundle_name = app_info["CFBundleName"]
            self.assertEqual(bundle_name, "Linger Canary")
            self.assertEqual(
                app_info["CFBundleIdentifier"], "com.simplexai.linger.desktop.canary"
            )

            frameworks = os.path.join(app, "Contents", "Frameworks")
            for suffix in helper_suffixes:
                expected_name = f"{bundle_name} Helper{suffix}"
                helper_dir = os.path.join(frameworks, f"{expected_name}.app")
                self.assertTrue(
                    os.path.isdir(helper_dir), f"missing helper bundle {helper_dir}"
                )
                helper_exe = os.path.join(helper_dir, "Contents", "MacOS", expected_name)
                self.assertTrue(
                    os.path.isfile(helper_exe), f"missing helper executable {helper_exe}"
                )
                with open(
                    os.path.join(helper_dir, "Contents", "Info.plist"), "rb"
                ) as handle:
                    helper_info = plistlib.load(handle)
                self.assertEqual(helper_info["CFBundleExecutable"], expected_name)
                self.assertEqual(helper_info["CFBundleName"], expected_name)
                self.assertEqual(helper_info["CFBundleDisplayName"], expected_name)
                self.assertTrue(
                    helper_info["CFBundleIdentifier"].startswith(
                        "com.simplexai.linger.desktop.canary.helper"
                    )
                )

    def test_win_makensis_defines_and_nsis_guards(self):
        win_pkg = _load_module(
            "win_package_test", os.path.join(PACKAGING, "win", "package.py")
        )
        stable_defs = win_pkg.makensis_defines("0.2.3", STABLE_FLAVOR)
        self.assertIn("-DPRODUCT_NAME=Linger", stable_defs)
        self.assertIn("-DINSTALL_DIR_NAME=Linger", stable_defs)
        self.assertIn("-DSHORTCUT_NAME=Linger.lnk", stable_defs)
        self.assertIn("-DALLOW_LEGACY_MIGRATION=1", stable_defs)

        canary = load_flavor(DESKTOP, "canary")
        canary_defs = win_pkg.makensis_defines("0.2.4-canary.1", canary)
        self.assertIn("-DNUMERIC_VERSION=0.2.4", canary_defs)
        self.assertIn("-DPRODUCT_NAME=Linger Canary", canary_defs)
        self.assertIn("-DINSTALL_DIR_NAME=Linger Canary", canary_defs)
        self.assertIn(
            r"-DUNINSTALL_KEY=Software\Microsoft\Windows\CurrentVersion\Uninstall\Linger Canary",
            canary_defs,
        )
        self.assertIn("-DSHORTCUT_NAME=Linger Canary.lnk", canary_defs)
        self.assertIn("-DAPP_ID=com.simplexai.linger.desktop.canary", canary_defs)
        self.assertIn("-DALLOW_LEGACY_MIGRATION=0", canary_defs)

        with open(
            os.path.join(PACKAGING, "win", "installer.nsi"), encoding="utf-8"
        ) as handle:
            nsi = handle.read()
        self.assertIn('InstallDir "$LOCALAPPDATA\\Programs\\${INSTALL_DIR_NAME}"', nsi)
        self.assertIn('CreateShortcut "$SMPROGRAMS\\${SHORTCUT_NAME}"', nsi)
        self.assertIn('Delete "$SMPROGRAMS\\${SHORTCUT_NAME}"', nsi)
        self.assertIn("!if ${ALLOW_LEGACY_MIGRATION} != 0", nsi)
        self.assertIn(
            'System::Call \'Kernel32::SetEnvironmentVariable(t "LINGER_HOME", n)\'',
            nsi,
        )

        with tempfile.TemporaryDirectory() as tmp:
            stage = os.path.join(tmp, "stage")
            os.makedirs(stage)
            with open(os.path.join(stage, "Linger.exe"), "wb") as handle:
                handle.write(b"MZ")
            out_zip = os.path.join(tmp, "canary.zip")
            win_pkg.build_zip(stage, out_zip, root_name=canary.windows.install_dir_name)
            with zipfile.ZipFile(out_zip) as archive:
                self.assertEqual(archive.namelist(), ["Linger Canary/Linger.exe"])

        with open(
            os.path.join(DESKTOP, "src", "i18n", "locales", "win-installer-zh-CN.nsh"),
            encoding="utf-8",
        ) as handle:
            zh_nsh = handle.read()
        self.assertIn("${PRODUCT_NAME}", zh_nsh)
        self.assertNotIn("Linger", zh_nsh.split("\n", 2)[2])


if __name__ == "__main__":
    unittest.main()
