#!/usr/bin/env python3
"""Builds Linger-<version>-x64-setup.exe and Linger-<version>-x64.zip on Linux.

Inputs: the desktop bundle from `node build.mjs` (dist/, which includes the
teamhub CLI and, built with LINGER_DESKTOP_DAEMON_TARGETS=win32-x64, the Go
daemon) and the official Electron zip for win32-x64.
Tools: the `wintool` image from ./Dockerfile (NSIS, ImageMagick, resedit).

    docker build -t wintool packaging/win
    python3 packaging/win/package.py [--out DIR]

The setup program installs for the current user into
%LOCALAPPDATA%\\Programs\\Linger without administrator rights, adds a Start
menu shortcut and an entry under Installed apps. The zip holds the same
folder for running without installing.

Neither is Authenticode-signed yet, so SmartScreen asks the user to confirm
the first start. The desktop updater runs a newer setup program with
/update /relaunch: it stops Linger, replaces the installed version behind a
progress page and starts it again. The zip has no self-update.

The Go daemon goes to resources/computer/ and the browser and computer-control
tools it loads to resources/cli/ and resources/runtime/ (../computer_tools.py);
a portable PowerShell 7 runtime goes to resources/runtime/pwsh/ and a portable
Git Bash runtime goes to resources/runtime/git-bash/ on Windows, and
the finished zip is checked for them. With a bundled source package, the
TeamHub binaries and the Native runtime build.mjs built from it must be there
and match their manifests and that package (../native_bundle.py).
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
DESKTOP = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.dirname(HERE))
from archive import sha256  # noqa: E402
import computer_tools  # noqa: E402
from flavor import STABLE_FLAVOR, load_flavor_or_exit  # noqa: E402
from native_bundle import check_runtime, check_seed_manifest, check_teamhub  # noqa: E402
DAEMON = os.path.join(DESKTOP, "dist", "computer", "win32-x64", "linger-computer-daemon.exe")
TEAMHUB_LAUNCHER = os.path.join(DESKTOP, "dist", "teamhub-cli", "teamhub.exe")
ELECTRON_MAIN = "dist/main/index.mjs"
PWSH_VERSION = "7.6.10"
PWSH_ARCHIVE = f"PowerShell-{PWSH_VERSION}-win-x64.zip"
PWSH_SHA256 = "7d871531806eb1646264e4bbabd9f0c30c23355591bc756bb9909448c29ae166"
PWSH_ARCHIVE_ENTRY = "Linger/resources/runtime/pwsh/pwsh.exe"
PWSH_DEFAULT_MIRROR = "https://github.com/PowerShell/PowerShell/releases/download/"

GIT_BASH_VERSION = "2.56.0.4"
GIT_BASH_TAG = "v2.56.0.windows.4"
GIT_BASH_ARCHIVE = f"PortableGit-{GIT_BASH_VERSION}-64-bit.7z.exe"
GIT_BASH_SHA256 = "b1f3e52216e2ed6882d1bebfd4d3fdf319bec40d2edbbf9fd26ec4fd3fce7ed1"
GIT_BASH_ARCHIVE_ENTRY = "Linger/resources/runtime/git-bash/bin/bash.exe"
GIT_BASH_DEFAULT_MIRROR = "https://github.com/git-for-windows/git/releases/download/"
GIT_BASH_PRUNE_PATHS = (
    "mingw64/share/doc",
    "mingw64/libexec/git-core/git-gui",
    "mingw64/libexec/git-core/git-gui--askpass",
    "mingw64/libexec/git-core/gitk",
    "cmd/git-gui.exe",
    "git-bash.exe",
    "ReleaseNotes.html",
)


def verify_teamhub_cli_archive(archive, root_name="Linger"):
    """Exits unless the finished zip holds a non-empty teamhub.exe and no teamhub.cmd."""
    launcher = f"{root_name}/resources/app/dist/teamhub-cli/teamhub.exe"
    legacy_cmd = f"{root_name}/resources/app/dist/teamhub-cli/teamhub.cmd"
    with zipfile.ZipFile(archive) as source:
        sizes = {
            info.filename.replace("\\", "/"): info.file_size
            for info in source.infolist()
            if not info.is_dir()
        }
    if not sizes.get(launcher):
        sys.exit(f"{os.path.basename(archive)} is missing non-empty {launcher}")
    if legacy_cmd in sizes:
        sys.exit(f"{os.path.basename(archive)} must not contain {legacy_cmd}")


def _verify_archive_entry(archive, entry):
    """Exits unless the finished zip holds a non-empty entry."""
    with zipfile.ZipFile(archive) as source:
        sizes = {
            info.filename.replace("\\", "/"): info.file_size
            for info in source.infolist()
            if not info.is_dir()
        }
    if not sizes.get(entry):
        sys.exit(f"{os.path.basename(archive)} is missing non-empty {entry}")


def verify_electron_archive(archive, root_name="Linger"):
    """Exits unless the portable zip has the expected Electron app entry."""
    app_dir = f"{root_name}/resources/app/"
    package_entry = app_dir + "package.json"
    with zipfile.ZipFile(archive) as source:
        try:
            package = json.loads(source.read(package_entry))
        except KeyError:
            sys.exit(f"{os.path.basename(archive)} is missing {package_entry}")
        except ValueError:
            sys.exit(f"{os.path.basename(archive)} has invalid JSON in {package_entry}")
    if not isinstance(package, dict) or package.get("main") != ELECTRON_MAIN:
        sys.exit(f"{os.path.basename(archive)}: {package_entry} must set main to {ELECTRON_MAIN}")
    _verify_archive_entry(archive, app_dir + ELECTRON_MAIN)


def verify_pwsh_archive(archive, root_name="Linger"):
    """Exits unless the finished zip holds a non-empty bundled pwsh.exe."""
    _verify_archive_entry(archive, f"{root_name}/resources/runtime/pwsh/pwsh.exe")


def verify_git_bash_archive(archive, root_name="Linger"):
    """Exits unless the finished zip holds a non-empty bundled Git Bash bash.exe."""
    _verify_archive_entry(archive, f"{root_name}/resources/runtime/git-bash/bin/bash.exe")


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def wintool(workdir, *args):
    run("docker", "run", "--rm", "-u", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{workdir}:/w", "-w", "/w", "wintool", *args)


def electron_zip(version, cache):
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, f"electron-v{version}-win32-x64.zip")
    if not os.path.exists(path):
        mirror = os.environ.get("ELECTRON_MIRROR", "https://github.com/electron/electron/releases/download/")
        url = f"{mirror}v{version}/electron-v{version}-win32-x64.zip"
        print(f"downloading {url}")
        with urllib.request.urlopen(url) as response, open(path + ".part", "wb") as out:
            shutil.copyfileobj(response, out)
        os.rename(path + ".part", path)
    return path


def _cached_verified_archive(cache, filename, expected_sha256, mirror_env, default_mirror, release_tag):
    """Returns a cached archive path after verifying its SHA-256 digest."""
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, filename)
    if os.path.exists(path):
        if sha256(path) == expected_sha256:
            return path
        os.remove(path)
    mirror = os.environ.get(mirror_env, default_mirror)
    if mirror and not mirror.endswith("/"):
        mirror += "/"
    url = f"{mirror}{release_tag}/{filename}"
    part = path + ".part"
    print(f"downloading {url}")
    try:
        with urllib.request.urlopen(url) as response, open(part, "wb") as out:
            shutil.copyfileobj(response, out)
        actual = sha256(part)
        if actual != expected_sha256:
            sys.exit(f"{filename} sha256 mismatch: expected {expected_sha256}, got {actual}")
        os.replace(part, path)
    except BaseException:
        if os.path.exists(part):
            os.remove(part)
        raise
    return path


def pwsh_zip(cache):
    """Returns the cached PowerShell 7 archive path after verifying SHA-256."""
    return _cached_verified_archive(
        cache,
        PWSH_ARCHIVE,
        PWSH_SHA256,
        "PWSH_MIRROR",
        PWSH_DEFAULT_MIRROR,
        f"v{PWSH_VERSION}",
    )


def extract_pwsh(archive_path, destination):
    """Extracts the SHA-256-verified PowerShell archive into destination."""
    os.makedirs(destination, exist_ok=True)
    with zipfile.ZipFile(archive_path) as archive:
        archive.extractall(destination)
    pwsh_exe = os.path.join(destination, "pwsh.exe")
    if not os.path.isfile(pwsh_exe) or os.path.getsize(pwsh_exe) <= 0:
        sys.exit(f"{os.path.basename(archive_path)} is missing non-empty pwsh.exe")


def git_bash_archive(cache):
    """Returns the cached PortableGit archive path after verifying SHA-256."""
    return _cached_verified_archive(
        cache,
        GIT_BASH_ARCHIVE,
        GIT_BASH_SHA256,
        "GIT_BASH_MIRROR",
        GIT_BASH_DEFAULT_MIRROR,
        GIT_BASH_TAG,
    )


def _unpack_7z(archive_path, destination):
    """Unpacks a PortableGit self-extracting 7z archive via host 7z or wintool."""
    seven_zip = next((shutil.which(name) for name in ("7z", "7zz", "7za") if shutil.which(name)), None)
    if seven_zip:
        run(seven_zip, "x", "-y", f"-o{destination}", archive_path)
        return
    scratch = tempfile.mkdtemp(prefix="linger-gitbash-")
    try:
        staged_archive = os.path.join(scratch, os.path.basename(archive_path))
        shutil.copy2(archive_path, staged_archive)
        out_dir = os.path.join(scratch, "out")
        os.makedirs(out_dir)
        wintool(scratch, "7z", "x", "-y", "-oout", os.path.basename(archive_path))
        shutil.copytree(out_dir, destination, dirs_exist_ok=True)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def extract_git_bash(archive_path, destination):
    """Extracts the SHA-256-verified PortableGit archive, trims GUI/docs, and verifies bash.exe."""
    os.makedirs(destination, exist_ok=True)
    _unpack_7z(archive_path, destination)
    for relative in GIT_BASH_PRUNE_PATHS:
        target = os.path.join(destination, *relative.split("/"))
        if os.path.isdir(target):
            shutil.rmtree(target)
        elif os.path.exists(target):
            os.remove(target)
    for required in (("bin", "bash.exe"), ("usr", "bin", "bash.exe")):
        exe = os.path.join(destination, *required)
        if not os.path.isfile(exe) or os.path.getsize(exe) <= 0:
            sys.exit(f"{os.path.basename(archive_path)} is missing non-empty {'/'.join(required)}")


def write_icon(output, flavor=STABLE_FLAVOR):
    """The logo's Windows icon (apps/assets/logo/windows), 16 to 256 px."""
    shutil.copy(flavor.resource_path(DESKTOP, "linger.ico"), output)


KEPT_LOCALES = {"en-US.pak", "zh-CN.pak"}


def stage_app(version, electron_version, workdir, cache, flavor=STABLE_FLAVOR):
    stage = os.path.join(workdir, "Linger")
    with zipfile.ZipFile(electron_zip(electron_version, cache)) as archive:
        archive.extractall(stage)
    resources = os.path.join(stage, "resources")
    # Electron treats an app with default_app.asar as unpackaged.
    default_app = os.path.join(resources, "default_app.asar")
    if os.path.exists(default_app):
        os.remove(default_app)
    for name in ("LICENSES.chromium.html", "version"):
        if os.path.exists(os.path.join(stage, name)):
            os.remove(os.path.join(stage, name))
    # The app speaks English and Chinese; Chromium falls back to en-US.
    locales = os.path.join(stage, "locales")
    for name in os.listdir(locales):
        if name not in KEPT_LOCALES:
            os.remove(os.path.join(locales, name))

    dist = os.path.join(DESKTOP, "dist")
    app_dir = os.path.join(resources, "app")
    shutil.copytree(dist, os.path.join(app_dir, "dist"),
                    ignore=shutil.ignore_patterns("*.map", "computer", "computer-tools"))
    with open(os.path.join(app_dir, "package.json"), "w") as out:
        json.dump({"name": "linger-desktop", "productName": flavor.display_name, "version": version,
                   "type": "module", "main": ELECTRON_MAIN}, out, indent=2)
    computer = os.path.join(resources, "computer")
    os.makedirs(computer)
    shutil.copy2(DAEMON, computer)
    computer_tools.copy(resources, "win32-x64")
    extract_pwsh(pwsh_zip(cache), os.path.join(resources, "runtime", "pwsh"))
    extract_git_bash(git_bash_archive(cache), os.path.join(resources, "runtime", "git-bash"))

    write_icon(os.path.join(resources, "linger.ico"), flavor=flavor)
    os.rename(os.path.join(stage, "electron.exe"), os.path.join(stage, "Linger.exe"))
    shutil.copy(os.path.join(HERE, "resources.mjs"), workdir)
    wintool(workdir, "node", "resources.mjs", "Linger/Linger.exe", "Linger/resources/linger.ico", version, flavor.display_name)
    return stage


NSIS_ASSETS = (
    "installer.nsi",
    "linger-nsis-sidebar-164x314.bmp",
    "linger-nsis-header-150x57.bmp",
)
NSIS_ZH_LOCALE = os.path.join(
    DESKTOP, "src", "i18n", "locales", "win-installer-zh-CN.nsh"
)


def makensis_defines(version, flavor=STABLE_FLAVOR):
    return [
        f"-DVERSION={version}",
        f"-DNUMERIC_VERSION={version.split('-')[0]}",
        "-DSTAGE=Linger",
        "-DOUTPUT=Linger-setup.exe",
        f"-DPRODUCT_NAME={flavor.display_name}",
        f"-DINSTALL_DIR_NAME={flavor.windows.install_dir_name}",
        f"-DUNINSTALL_KEY={flavor.windows.uninstall_registry_key}",
        f"-DSHORTCUT_NAME={flavor.windows.shortcut_name}",
        f"-DAPP_ID={flavor.windows.app_user_model_id}",
        f"-DALLOW_LEGACY_MIGRATION={1 if flavor.allow_legacy_migration else 0}",
    ]


def build_setup(workdir, version, output, flavor=STABLE_FLAVOR):
    for name in NSIS_ASSETS:
        shutil.copy(os.path.join(HERE, name), workdir)
    shutil.copy(NSIS_ZH_LOCALE, workdir)
    wintool(workdir, "makensis", "-INPUTCHARSET", "UTF8", "-V2",
            *makensis_defines(version, flavor), "installer.nsi")
    shutil.move(os.path.join(workdir, "Linger-setup.exe"), output)


# Extensions already compressed with high-entropy formats; storing them skips
# wasted DEFLATE work without growing the archive.
PRECOMPRESSED_EXTENSIONS = (".gz", ".tgz", ".zst", ".zip", ".xz", ".bz2", ".png", ".woff2")


def build_zip(stage, output, root_name="Linger"):
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for root, _, files in os.walk(stage):
            for name in sorted(files):
                path = os.path.join(root, name)
                compress_type = (
                    zipfile.ZIP_STORED
                    if name.lower().endswith(PRECOMPRESSED_EXTENSIONS)
                    else zipfile.ZIP_DEFLATED
                )
                archive.write(
                    path,
                    os.path.join(root_name, os.path.relpath(path, stage)),
                    compress_type=compress_type,
                )


def report(path):
    print(f"{path} {os.path.getsize(path)} sha256={sha256(path)}", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=os.path.join(DESKTOP, "out"))
    parser.add_argument("--cache", default=os.path.expanduser("~/.cache/linger-desktop"))
    args = parser.parse_args()
    flavor = load_flavor_or_exit(DESKTOP)
    with open(os.path.join(DESKTOP, "package.json")) as source:
        package = json.load(source)
    version = package["version"]
    electron_version = package["devDependencies"]["electron"].lstrip("^~")
    if not os.path.exists(DAEMON):
        sys.exit("dist/ is missing the daemon for win32-x64; run "
                 "`LINGER_DESKTOP_DAEMON_TARGETS=win32-x64 node build.mjs` first")
    if not os.path.isfile(TEAMHUB_LAUNCHER) or os.path.getsize(TEAMHUB_LAUNCHER) <= 0:
        sys.exit("dist/ is missing dist/teamhub-cli/teamhub.exe for win32-x64; run "
                 "`LINGER_DESKTOP_DAEMON_TARGETS=win32-x64 node build.mjs` first")
    electron_main = os.path.join(DESKTOP, *ELECTRON_MAIN.split("/"))
    if not os.path.isfile(electron_main) or os.path.getsize(electron_main) <= 0:
        sys.exit(f"dist/ is missing non-empty {ELECTRON_MAIN} for win32-x64; run "
                 "`LINGER_DESKTOP_DAEMON_TARGETS=win32-x64 node build.mjs` first")
    check_teamhub("win32-x64")
    check_runtime("win32-x64")
    check_seed_manifest("win32-x64")
    os.makedirs(args.out, exist_ok=True)
    workdir = tempfile.mkdtemp(prefix="linger-win-")
    try:
        stage = stage_app(version, electron_version, workdir, args.cache, flavor=flavor)
        setup = os.path.join(args.out, f"{flavor.release.artifact_prefix}-{version}-x64-setup.exe")
        archive = os.path.join(args.out, f"{flavor.release.artifact_prefix}-{version}-x64.zip")

        def make_setup():
            build_setup(workdir, version, setup, flavor=flavor)
            report(setup)

        def make_zip():
            zip_root = flavor.windows.install_dir_name
            build_zip(stage, archive, root_name=zip_root)
            computer_tools.check_archive(archive, f"{zip_root}/resources/", "win32-x64")
            verify_electron_archive(archive, root_name=zip_root)
            verify_teamhub_cli_archive(archive, root_name=zip_root)
            verify_pwsh_archive(archive, root_name=zip_root)
            verify_git_bash_archive(archive, root_name=zip_root)
            report(archive)

        # Both read the finalized stage folder and write distinct outputs.
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(make_setup), pool.submit(make_zip)]
            for future in futures:
                future.result()
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
