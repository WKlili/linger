"""Resolves LINGER_FLAVOR against apps/desktop/flavors.json for packaging scripts.

Stable is the implicit default with code-defined values so official releases
stay identical even if flavors.json changes only non-stable entries. Unknown
flavors fail closed.
"""
from dataclasses import dataclass
import json
import os
import sys

DEFAULT_FLAVOR = "stable"


@dataclass(frozen=True)
class MacOSFlavor:
    app_name: str = "Linger.app"
    bundle_id: str = "com.simplexai.linger.desktop.preview"
    window_share_bundle_id: str = "com.heylinger.window-share"


@dataclass(frozen=True)
class WindowsFlavor:
    install_dir_name: str = "Linger"
    uninstall_registry_key: str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Linger"
    shortcut_name: str = "Linger.lnk"
    app_user_model_id: str = "com.simplexai.linger.desktop.preview"


@dataclass(frozen=True)
class LinuxFlavor:
    archive_prefix: str = "Linger"


@dataclass(frozen=True)
class ReleaseFlavor:
    artifact_prefix: str = "Linger"


@dataclass(frozen=True)
class PackagingFlavor:
    id: str = DEFAULT_FLAVOR
    display_name: str = "Linger"
    allow_legacy_migration: bool = True
    macos: MacOSFlavor = MacOSFlavor()
    windows: WindowsFlavor = WindowsFlavor()
    linux: LinuxFlavor = LinuxFlavor()
    release: ReleaseFlavor = ReleaseFlavor()

    def resource_path(self, desktop_dir: str, relative_path: str) -> str:
        """Returns the flavor-specific resource file, or the default for stable."""
        if self.id == DEFAULT_FLAVOR:
            return os.path.join(desktop_dir, "resources", relative_path)
        candidate = os.path.join(
            desktop_dir, "resources", "flavors", self.id, relative_path
        )
        if not os.path.isfile(candidate):
            raise FileNotFoundError(
                f"Missing flavor resource for {self.id!r}: {candidate}"
            )
        return candidate


STABLE_FLAVOR = PackagingFlavor()


def load_flavor(
    desktop_dir: str,
    raw_flavor: str | None = None,
) -> PackagingFlavor:
    """Loads LINGER_FLAVOR (default: stable) from apps/desktop/flavors.json."""
    if raw_flavor is None:
        raw_flavor = os.environ.get("LINGER_FLAVOR", "")
    name = raw_flavor.strip() or DEFAULT_FLAVOR
    if name == DEFAULT_FLAVOR:
        return STABLE_FLAVOR

    flavors_file = os.path.join(desktop_dir, "flavors.json")
    with open(flavors_file, encoding="utf-8") as source:
        table = json.load(source)
    if not isinstance(table, dict):
        raise ValueError(f"{flavors_file} must be a JSON object keyed by flavor name")
    if name not in table:
        known = ", ".join([DEFAULT_FLAVOR, *sorted(table.keys())])
        raise ValueError(f'Unknown LINGER_FLAVOR "{name}"; expected one of: {known}')
    entry = table[name]
    if not isinstance(entry, dict):
        raise ValueError(f'Invalid flavor entry "{name}" in {flavors_file}')

    macos_raw = entry.get("macos") or {}
    windows_raw = entry.get("windows") or {}
    linux_raw = entry.get("linux") or {}
    release_raw = entry.get("release") or {}

    return PackagingFlavor(
        id=name,
        display_name=entry.get("displayName", STABLE_FLAVOR.display_name),
        allow_legacy_migration=entry.get(
            "allowLegacyMigration", STABLE_FLAVOR.allow_legacy_migration
        ),
        macos=MacOSFlavor(
            app_name=macos_raw.get("appName", STABLE_FLAVOR.macos.app_name),
            bundle_id=macos_raw.get("bundleId", STABLE_FLAVOR.macos.bundle_id),
            window_share_bundle_id=macos_raw.get(
                "windowShareBundleId", STABLE_FLAVOR.macos.window_share_bundle_id
            ),
        ),
        windows=WindowsFlavor(
            install_dir_name=windows_raw.get(
                "installDirName", STABLE_FLAVOR.windows.install_dir_name
            ),
            uninstall_registry_key=windows_raw.get(
                "uninstallRegistryKey", STABLE_FLAVOR.windows.uninstall_registry_key
            ),
            shortcut_name=windows_raw.get(
                "shortcutName", STABLE_FLAVOR.windows.shortcut_name
            ),
            app_user_model_id=windows_raw.get(
                "appUserModelId", STABLE_FLAVOR.windows.app_user_model_id
            ),
        ),
        linux=LinuxFlavor(
            archive_prefix=linux_raw.get(
                "archivePrefix", STABLE_FLAVOR.linux.archive_prefix
            ),
        ),
        release=ReleaseFlavor(
            artifact_prefix=release_raw.get(
                "artifactPrefix", STABLE_FLAVOR.release.artifact_prefix
            ),
        ),
    )


def load_flavor_or_exit(desktop_dir: str, raw_flavor: str | None = None) -> PackagingFlavor:
    try:
        return load_flavor(desktop_dir, raw_flavor)
    except (OSError, ValueError) as error:
        sys.exit(str(error))
