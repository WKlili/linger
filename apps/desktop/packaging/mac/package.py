#!/usr/bin/env python3
"""Builds Linger-<version>-<arch>.dmg for Apple silicon and Intel on Linux.

Inputs: the desktop bundle from `node build.mjs` (dist/, which includes the
teamhub CLI, distribution/<target>.json, and the Go daemon built with
LINGER_DESKTOP_DAEMON_TARGETS=darwin-<arch> for one target at a time) and the
official Electron zip for that arch.
Tools: the `dmgtool` image from ./Dockerfile (hfsplus, dmg, ImageMagick) and
rcodesign for the signature Apple silicon requires.

    python3 packaging/mac/package.py [--arch arm64 --arch x64]
        [--rcodesign PATH] [--out DIR] [--update-archive]
        [--developer-id P12 --developer-id-password FILE [--notary-key JSON]]

Without --developer-id the app gets an ad-hoc signature and macOS asks the
user to confirm the first launch. --developer-id signs the app, its helpers
and the DMG with that Developer ID Application certificate, with the hardened
runtime and entitlements.plist. --notary-key, the App Store Connect
API key from `rcodesign encode-app-store-connect-api-key`, notarizes and
staples Linger.app (`Contents/CodeResources`) before building the DMG, then
signs, notarizes, and staples the DMG in a second Apple submission so both the
DMG and the nested app work offline (`syspolicy_check distribution`, no
CloudKit lookup dependency). Key and password files are only passed to
rcodesign.

The Go daemon goes to Contents/Resources/computer/ and is signed with the
app like every other Mach-O file. The browser and computer-control tools it
loads go to Contents/Resources/cli/ and runtime/ (../computer_tools.py); their
Node.js gets node-entitlements.plist like the Native one, and their manifest
records the signed bytes of the Mach-O files signing rewrote. Cua's driver
keeps the Developer ID signature Cua shipped it with: CuaDriver.app is
excluded from signing and the standalone cua-driver is put back after it, as
macOS grants it Accessibility and Screen Recording by that identity. The
signed app is checked for the tools. So are the Native services, Node.js and
TeamHub binaries build.mjs bundles for Apple silicon (dist/installer/native/,
checked by ../native_bundle.py): Node.js gets node-entitlements.plist for its
JIT and, as it keeps the hardened runtime of its release signature, for the
native modules it loads; their manifests then record the signed bytes before a shallow signature
seals them. The desktop copies them out of the app as they are.

--update-archive also writes <out>/Linger-<version>-<arch>.app.tar.gz, the
signed app the installed app replaces itself with. The release's signed
manifest lists it (scripts/ci/desktop-release.sh manifest).
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
DESKTOP = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.dirname(HERE))
from archive import sha256, tar_gz  # noqa: E402
import computer_tools  # noqa: E402
from flavor import STABLE_FLAVOR, load_flavor_or_exit  # noqa: E402
from native_bundle import check_runtime, check_seed_manifest, check_teamhub, refresh  # noqa: E402
BUNDLE_ID = STABLE_FLAVOR.macos.bundle_id


def privacy_usage(display_name="Linger"):
    """Prompt text for the privacy permissions tasks and voice need.

    Without NSAppleEventsUsageDescription macOS refuses Apple Events without
    asking. The microphone text replaces Electron's generic one; the prompt
    itself also needs the audio-input entitlement in entitlements.plist.
    """
    return {
        "NSMicrophoneUsageDescription": f"{display_name} uses the microphone for voice conversations and meeting recordings you start.",
        "NSAppleEventsUsageDescription": f"Tasks you send to {display_name} can control apps on this Mac for you.",
        "NSDownloadsFolderUsageDescription": f"Tasks you send to {display_name} can read and organize your downloads.",
        "NSDocumentsFolderUsageDescription": f"Tasks you send to {display_name} can read and edit your documents.",
        "NSDesktopFolderUsageDescription": f"Tasks you send to {display_name} can read and edit files on your desktop.",
    }


PRIVACY_USAGE = privacy_usage()
# macOS refuses to open the app on an older system. The bundled PostgreSQL and
# LiveKit's ffmpeg are built for 14.0; keep in step with MIN_MACOS in
# src/main/local-server.ts.
MINIMUM_MACOS = "14.0"
# Targets build.mjs bundles the Native services for.
NATIVE_TARGETS = {"darwin-arm64", "darwin-x64"}
INSTALLER = os.path.join("Contents", "Resources", "app", "dist", "installer")
NATIVE = os.path.join(INSTALLER, "native")
RESOURCES = os.path.join("Contents", "Resources")
TOOLS_NODE = "Contents/Resources/runtime/bin/node"
CUA = "Contents/Resources/cli/computer-tools/cua"
# Signed by Cua with its own entitlements; signing leaves the app bundle alone
# and package.py puts the standalone driver back after it.
CUA_APP = f"{CUA}/CuaDriver.app"
CUA_VENDOR_SIGNED = ["cua/cua-driver"]
WINDOW_SHARE_APP = "LingerWindowShare.app"
WINDOW_SHARE_BUNDLE_ID = "com.heylinger.window-share"
WINDOW_SHARE_EXECUTABLE = "linger-window-share"


SUBMISSION_ID_RE = re.compile(r"created submission ID:\s*([0-9a-fA-F-]{36})")


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def run_capture(*args, merge_stderr=False, stream=False):
    """Runs a command and returns stdout, or combined output when merge_stderr is True."""
    stderr = subprocess.STDOUT if merge_stderr else None
    errors = "replace" if (stream or merge_stderr) else "strict"
    if not stream:
        completed = subprocess.run(
            args,
            stdout=subprocess.PIPE,
            stderr=stderr,
            encoding="utf-8",
            errors=errors,
            check=True,
        )
        return completed.stdout
    chunks = []
    with subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=stderr,
        encoding="utf-8",
        errors=errors,
    ) as process:
        assert process.stdout is not None
        for line in process.stdout:
            chunks.append(line)
            sys.stderr.write(line)
            sys.stderr.flush()
        returncode = process.wait()
    output = "".join(chunks)
    if returncode != 0:
        raise subprocess.CalledProcessError(returncode, args, output=output)
    return output


def dmgtool(workdir, *args):
    run("docker", "run", "--rm", "-v", f"{workdir}:/w", "-w", "/w", "dmgtool", *args)


def electron_zip(version, arch, cache):
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, f"electron-v{version}-darwin-{arch}.zip")
    if not os.path.exists(path):
        mirror = os.environ.get("ELECTRON_MIRROR", "https://github.com/electron/electron/releases/download/")
        url = f"{mirror}v{version}/electron-v{version}-darwin-{arch}.zip"
        print(f"downloading {url}")
        with urllib.request.urlopen(url) as response, open(path + ".part", "wb") as out:
            shutil.copyfileobj(response, out)
        os.rename(path + ".part", path)
    return path


def extract_app(zip_path, destination, app_name="Linger.app"):
    """Copies Electron.app to destination/<app_name>, keeping symlinks and modes."""
    with zipfile.ZipFile(zip_path) as archive:
        for info in archive.infolist():
            if not info.filename.startswith("Electron.app/"):
                continue
            target = os.path.join(destination, app_name + info.filename[len("Electron.app"):])
            mode = info.external_attr >> 16
            if info.filename.endswith("/"):
                os.makedirs(target, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            data = archive.read(info)
            if stat.S_ISLNK(mode):
                os.symlink(data.decode(), target)
            else:
                with open(target, "wb") as out:
                    out.write(data)
                os.chmod(target, (mode & 0o777) or 0o644)
    return os.path.join(destination, app_name)


def update_plist(path, **values):
    with open(path, "rb") as source:
        info = plistlib.load(source)
    info.update(values)
    with open(path, "wb") as out:
        plistlib.dump(info, out)


def write_icon(resources, flavor=STABLE_FLAVOR):
    """electron.icns is the logo's macOS icon (apps/assets/logo/macos)."""
    shutil.copy(flavor.resource_path(DESKTOP, "linger.icns"), os.path.join(resources, "electron.icns"))


# With the grammatical-gender variants Chromium picks from the user's settings.
KEPT_LOCALES = re.compile(r"(?:en|zh_CN)(?:_FEMININE|_MASCULINE|_NEUTER)?\.lproj")


def remove_locales(contents):
    """The app speaks English and Chinese; Chromium falls back to English."""
    for root, folders, _ in os.walk(contents):
        for name in list(folders):
            if name.endswith(".lproj") and not KEPT_LOCALES.fullmatch(name):
                shutil.rmtree(os.path.join(root, name))
                folders.remove(name)


def stage_app(arch, version, electron_version, workdir, cache, flavor=STABLE_FLAVOR):
    stage = os.path.join(workdir, "stage")
    app = extract_app(
        electron_zip(electron_version, arch, cache),
        stage,
        app_name=flavor.macos.app_name,
    )
    contents = os.path.join(app, "Contents")
    resources = os.path.join(contents, "Resources")
    # Electron treats a bundle with default_app.asar, or an executable named
    # "Electron", as unpackaged.
    default_app = os.path.join(resources, "default_app.asar")
    if os.path.exists(default_app):
        os.remove(default_app)
    remove_locales(contents)

    dist = os.path.join(DESKTOP, "dist")
    app_dir = os.path.join(resources, "app")
    target = f"darwin-{arch}"

    def ignore(directory, names):
        ignored = set(shutil.ignore_patterns("*.map", "computer", "computer-tools")(directory, names))
        # The other arch's Native services.
        if os.path.basename(directory) == "native":
            ignored |= {name for name in names if name.startswith(("runtime-", "teamhub-"))
                        and not name.endswith(target)}
        return ignored

    shutil.copytree(dist, os.path.join(app_dir, "dist"), ignore=ignore, symlinks=True)
    with open(os.path.join(app_dir, "package.json"), "w") as out:
        json.dump({"name": "linger-desktop", "productName": flavor.display_name, "version": version,
                   "type": "module", "main": "dist/main/index.mjs"}, out, indent=2)
    computer = os.path.join(resources, "computer")
    os.makedirs(computer)
    shutil.copy2(daemon_binary(arch), computer)
    helper = window_share_binary(arch)
    if os.path.isfile(helper):
        stage_window_share_bundle(computer, helper, version, flavor=flavor)
    computer_tools.copy(resources, target)
    write_icon(resources, flavor=flavor)

    os.rename(os.path.join(contents, "MacOS", "Electron"), os.path.join(contents, "MacOS", "Linger"))
    update_plist(os.path.join(contents, "Info.plist"), CFBundleName=flavor.display_name,
                 CFBundleDisplayName=flavor.display_name, CFBundleExecutable="Linger",
                 CFBundleIdentifier=flavor.macos.bundle_id, CFBundleShortVersionString=version,
                 CFBundleVersion=version, LSMinimumSystemVersion=MINIMUM_MACOS,
                 **privacy_usage(flavor.display_name))
    frameworks = os.path.join(contents, "Frameworks")
    for name in sorted(os.listdir(frameworks)):
        if not (name.startswith("Electron Helper") and name.endswith(".app")):
            continue
        suffix = name[len("Electron Helper"):-len(".app")]
        helper = f"{flavor.display_name} Helper{suffix}"
        old = os.path.join(frameworks, name)
        os.rename(os.path.join(old, "Contents", "MacOS", name[:-4]),
                  os.path.join(old, "Contents", "MacOS", helper))
        # The helper plists have no CFBundleExecutable of their own; without
        # it macOS cannot start the renamed executable.
        update_plist(os.path.join(old, "Contents", "Info.plist"), CFBundleExecutable=helper,
                     CFBundleName=helper, CFBundleDisplayName=helper,
                     CFBundleIdentifier=flavor.macos.bundle_id + ".helper" + suffix.replace(" ", "").replace("(", ".").replace(")", "").lower())
        os.rename(old, os.path.join(frameworks, helper + ".app"))
    os.symlink("/Applications", os.path.join(stage, "Applications"))
    return stage, app


def daemon_binary(arch):
    return os.path.join(DESKTOP, "dist", "computer", f"darwin-{arch}", "linger-computer-daemon")


def window_share_binary(arch):
    bundled = os.path.join(
        DESKTOP,
        "dist",
        "computer",
        f"darwin-{arch}",
        WINDOW_SHARE_APP,
        "Contents",
        "MacOS",
        WINDOW_SHARE_EXECUTABLE,
    )
    if os.path.isfile(bundled):
        return bundled
    staged = os.path.join(DESKTOP, "dist", "computer", f"darwin-{arch}", WINDOW_SHARE_EXECUTABLE)
    if os.path.isfile(staged):
        return staged
    override = os.environ.get("LINGER_MACOS_WINDOW_SHARE_BIN", "").strip()
    if override and os.path.isfile(override):
        return override
    return bundled


def stage_window_share_bundle(computer_dir, helper_binary, version, flavor=STABLE_FLAVOR):
    """Packages linger-window-share inside LingerWindowShare.app so macOS's
    ScreenCaptureKit menu-bar popover displays Linger's name and icon."""
    bundle_contents = os.path.join(computer_dir, WINDOW_SHARE_APP, "Contents")
    macos_dir = os.path.join(bundle_contents, "MacOS")
    resources_dir = os.path.join(bundle_contents, "Resources")
    os.makedirs(macos_dir, exist_ok=True)
    os.makedirs(resources_dir, exist_ok=True)
    dest = os.path.join(macos_dir, WINDOW_SHARE_EXECUTABLE)
    shutil.copy2(helper_binary, dest)
    os.chmod(dest, 0o755)
    shutil.copy2(flavor.resource_path(DESKTOP, "linger.icns"), os.path.join(resources_dir, "linger.icns"))
    info = {
        "CFBundleDevelopmentRegion": "en",
        "CFBundleDisplayName": flavor.display_name,
        "CFBundleExecutable": WINDOW_SHARE_EXECUTABLE,
        "CFBundleIconFile": "linger",
        "CFBundleIdentifier": flavor.macos.window_share_bundle_id,
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": flavor.display_name,
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "LSMinimumSystemVersion": MINIMUM_MACOS,
        "LSUIElement": True,
    }
    with open(os.path.join(bundle_contents, "Info.plist"), "wb") as out:
        plistlib.dump(info, out)
    return os.path.join(computer_dir, WINDOW_SHARE_APP)


def check_window_share_helper(arch, required=False):
    path = window_share_binary(arch)
    if not os.path.isfile(path):
        if required:
            sys.exit(
                f"dist/ is missing {WINDOW_SHARE_APP} for darwin-{arch}; compile "
                "packaging/mac/linger-window-share.swift on macOS or set LINGER_MACOS_WINDOW_SHARE_BIN"
            )
        return
    with open(path, "rb") as source:
        magic = source.read(4)
    if magic not in MACHO_MAGIC:
        sys.exit(f"{path} is not a Mach-O executable")


def bundled_node(path):
    """Whether the bundle-relative path is the Node.js of a Native runtime or
    of the Computer tools."""
    parts = path.split("/")
    return path == TOOLS_NODE or (path.startswith(NATIVE + "/") and len(parts) == 10
            and parts[6].startswith("runtime-") and parts[7:] == ["node", "bin", "node"])


FAT_MAGIC = b"\xca\xfe\xba\xbe"
MACHO_MAGIC = {b"\xcf\xfa\xed\xfe", FAT_MAGIC}


def macho_files(app):
    """Bundle-relative POSIX paths of the Mach-O files in app, sorted."""
    found = []
    for root, _, files in os.walk(app):
        for name in files:
            path = os.path.join(root, name)
            if os.path.islink(path):
                continue
            with open(path, "rb") as source:
                if source.read(4) in MACHO_MAGIC:
                    found.append(os.path.relpath(path, app).replace(os.sep, "/"))
    return sorted(found)


def _be32(data, at):
    return int.from_bytes(data[at:at + 4], "big")


def _le32(data, at):
    return int.from_bytes(data[at:at + 4], "little")


def developer_id_signed(data):
    """Whether every slice of the Mach-O in data has a certificate signature
    with the hardened runtime, which notarization requires. A linker's ad-hoc
    signature has neither."""
    if data[:4] == FAT_MAGIC:
        entries = [8 + 20 * index for index in range(_be32(data, 4))]
        images = [data[_be32(data, at + 8):_be32(data, at + 8) + _be32(data, at + 12)] for at in entries]
    else:
        images = [data]
    for image in images:
        if image[:4] != b"\xcf\xfa\xed\xfe":
            return False
        signature, cursor = b"", 32
        for _ in range(_le32(image, 16)):
            if _le32(image, cursor) == 0x1D:  # LC_CODE_SIGNATURE
                start = _le32(image, cursor + 8)
                signature = image[start:start + _le32(image, cursor + 12)]
            cursor += _le32(image, cursor + 4)
        if _be32(signature, 0) != 0xFADE0CC0:  # embedded signature superblob
            return False
        blobs = {_be32(signature, 12 + 8 * index): signature[_be32(signature, 16 + 8 * index):]
                 for index in range(_be32(signature, 8))}
        flags = _be32(blobs.get(0, b""), 12)  # the CodeDirectory's flags
        cms = blobs.get(0x10000, b"")  # the CMS signature blob, empty when ad-hoc
        if flags & 0x2 or not flags & 0x10000 or _be32(cms, 4) <= 8:
            return False
    return True


def unsigned_archive_files(archive):
    """Mach-O files in the tar.gz archive that lack a Developer ID signature."""
    unsigned = []
    with tarfile.open(archive) as tar:
        for member in tar:
            if member.isfile():
                data = tar.extractfile(member).read()
                if data[:4] in MACHO_MAGIC and not developer_id_signed(data):
                    unsigned.append(member.name)
    return unsigned


def check_bundled_archives(app):
    """Apple inspects the archives inside the app and refuses to notarize it
    while one holds a Mach-O file without a Developer ID signature."""
    native = os.path.join(app, NATIVE)
    for name in sorted(os.listdir(native)) if os.path.isdir(native) else []:
        if name.endswith(".tar.gz"):
            unsigned = unsigned_archive_files(os.path.join(native, name))
            if unsigned:
                sys.exit(f"{name} holds {len(unsigned)} Mach-O files without a Developer ID signature "
                         f"(first: {unsigned[0]}); run the Sign macOS native archives workflow on this "
                         "branch and commit the pins it produces (docs/desktop-release.md#bundled-archives)")
    installer = os.path.join(app, INSTALLER)
    for name in sorted(os.listdir(installer)) if os.path.isdir(installer) else []:
        if name.endswith((".tar.gz", ".tgz")):
            unsigned = unsigned_archive_files(os.path.join(installer, name))
            if unsigned:
                sys.exit(f"{name} holds {len(unsigned)} Mach-O files without a Developer ID signature "
                         f"(first: {unsigned[0]}); sign the upstream macOS archive before bundling it "
                         "in a notarized app")


def signing_scopes(app, path):
    """rcodesign scopes that select every architecture of the Mach-O at path.

    rcodesign reads the text after the last "@" of a scope as an architecture
    selector, so a path under an npm scope (node_modules/@img/...) names each
    slice explicitly instead; rcodesign numbers a thin file's only slice 0.
    """
    if "@" not in path:
        return [path]
    with open(os.path.join(app, path), "rb") as source:
        header = source.read(8)
    slices = _be32(header, 4) if header[:4] == FAT_MAGIC else 1
    return [f"{path}@{index}" for index in range(slices)]


class Signing:
    """How the app and the DMG are signed; renaming the executables
    invalidated Electron's own signature."""

    def __init__(self, rcodesign, developer_id=None, password_file=None, notary_key=None):
        if (developer_id is None) != (password_file is None):
            sys.exit("--developer-id and --developer-id-password go together")
        if notary_key and not developer_id:
            sys.exit("--notary-key needs --developer-id: Apple notarizes only Developer ID signatures")
        self.rcodesign = rcodesign
        self.developer_id = developer_id
        self.password_file = password_file
        self.notary_key = notary_key

    def _identity(self):
        if not self.developer_id:
            return []
        return ["--p12-file", self.developer_id, "--p12-password-file", self.password_file]

    def app_args(self, app, shallow=False):
        # rcodesign applies these per path. The bundled Node.js gets the
        # entitlements its JIT and native modules need; rcodesign keeps the
        # hardened runtime flag of its release signature even when ad-hoc.
        # With a Developer ID every Mach-O also gets the hardened runtime Apple
        # requires, and the app and its helpers, which run JavaScript too, the
        # entitlements. --for-notarization refuses a certificate Apple would
        # reject before the upload.
        entitlements = os.path.join(HERE, "entitlements.plist")
        node_entitlements = os.path.join(HERE, "node-entitlements.plist")
        scoped = []
        for path in macho_files(app):
            javascript = path.startswith("Contents/MacOS/") or (
                path.startswith("Contents/Frameworks/") and ".app/Contents/MacOS/" in path
            )
            for scope in signing_scopes(app, path):
                if self.developer_id:
                    scoped += ["--code-signature-flags", f"{scope}:runtime"]
                if bundled_node(path):
                    scoped += ["--entitlements-xml-file", f"{scope}:{node_entitlements}"]
                elif self.developer_id and javascript:
                    scoped += ["--entitlements-xml-file", f"{scope}:{entitlements}"]
        check = ["--for-notarization"] if self.notary_key else []
        depth = ["--shallow"] if shallow else []
        return [self.rcodesign, "sign", *self._identity(), *check, *depth, *scoped,
                "--exclude", CUA_APP, app]

    def dmg_args(self, dmg):
        return [self.rcodesign, "sign", *self._identity(), dmg]

    def sign_app(self, app, target):
        run(*self.app_args(app))
        # Signing rewrote the bundled Mach-O files; their manifests are
        # resources, which a shallow signature seals again. It signs no
        # Mach-O file, so the vendor-signed driver put back stays as it is.
        native = os.path.join(app, NATIVE)
        if os.path.isdir(native):
            refresh(native, target, shared_node=os.path.join(app, TOOLS_NODE))
        resources = os.path.join(app, RESOURCES)
        staged = os.path.join(computer_tools.STAGED, target, computer_tools.TOOLS)
        for relative in CUA_VENDOR_SIGNED:
            shutil.copy2(os.path.join(staged, relative),
                         os.path.join(resources, computer_tools.TOOLS, relative))
        computer_tools.refresh_signed(resources, kept=CUA_VENDOR_SIGNED)
        run(*self.app_args(app, shallow=True))
        computer_tools.check(resources, target)

    def sign_dmg(self, dmg):
        # An ad-hoc DMG signature adds nothing; Gatekeeper needs a Developer ID.
        if self.developer_id:
            run(*self.dmg_args(dmg))

    def notarize(
        self,
        path,
        submit_attempts=3,
        wait_attempts=6,
        log_attempts=3,
        delay_seconds=5,
        max_wait_seconds=3600,
    ):
        """Submits path to Apple notarization, verifies an Accepted verdict, and staples it."""
        if not self.notary_key:
            return
        # Submit without --wait or --staple so transient polling errors retry
        # notary-wait on the same submission ID instead of re-uploading, and
        # check Apple's JSON notary-log because rcodesign notary-wait exits 0
        # even when Apple's verdict is Invalid or Rejected.
        submit_output = ""
        for attempt in range(1, submit_attempts + 1):
            try:
                submit_output = run_capture(
                    self.rcodesign,
                    "notary-submit",
                    "--api-key-file",
                    self.notary_key,
                    path,
                    merge_stderr=True,
                    stream=True,
                )
                break
            except subprocess.CalledProcessError:
                if attempt == submit_attempts:
                    raise
                time.sleep(delay_seconds)
        match = SUBMISSION_ID_RE.search(submit_output)
        if not match:
            raise RuntimeError(f"rcodesign notary-submit did not report a submission ID for {path}")
        submission_id = match.group(1)

        deadline = time.monotonic() + max_wait_seconds
        for attempt in range(1, wait_attempts + 1):
            remaining = max(1, int(deadline - time.monotonic()))
            try:
                run(
                    self.rcodesign,
                    "notary-wait",
                    "--api-key-file",
                    self.notary_key,
                    "--max-wait-seconds",
                    str(remaining),
                    submission_id,
                )
                break
            except subprocess.CalledProcessError:
                now = time.monotonic()
                if attempt == wait_attempts or now + delay_seconds >= deadline:
                    raise
                time.sleep(delay_seconds)

        log_output = ""
        for attempt in range(1, log_attempts + 1):
            try:
                log_output = run_capture(
                    self.rcodesign,
                    "notary-log",
                    "--api-key-file",
                    self.notary_key,
                    submission_id,
                )
                break
            except subprocess.CalledProcessError:
                if attempt == log_attempts:
                    raise
                time.sleep(delay_seconds)
        try:
            payload = json.loads(log_output)
        except json.JSONDecodeError as error:
            raise RuntimeError(
                f"Apple notarization log for {path} (submission {submission_id}) was not valid JSON"
            ) from error
        status = payload.get("status") if isinstance(payload, dict) else None
        if status != "Accepted":
            raise RuntimeError(
                f"Apple notarization did not accept {path} (submission {submission_id}, status={status!r})"
            )

        self.staple(path)

    def staple(self, path, attempts=5, delay_seconds=5):
        """Attaches Apple's already-issued notarization ticket to path."""
        if not self.notary_key:
            return
        for attempt in range(1, attempts + 1):
            try:
                run(self.rcodesign, "staple", path)
                return
            except subprocess.CalledProcessError:
                if attempt == attempts:
                    raise
                time.sleep(delay_seconds)


def build_dmg(stage, workdir, output, volume_name, app_name=None):
    if app_name is None:
        apps = sorted(name for name in os.listdir(stage) if name.endswith(".app"))
        app_name = apps[0] if apps else STABLE_FLAVOR.macos.app_name
    size = sum(os.path.getsize(os.path.join(root, f)) for root, _, files in os.walk(stage)
               for f in files if not os.path.islink(os.path.join(root, f)))
    volume = os.path.join(workdir, "vol.hfs")
    with open(volume, "wb") as out:
        # Generous: libdmg-hfsplus fails on a nearly full volume, and free
        # space compresses away in the DMG.
        out.truncate(size * 2 + 128 * 1024 * 1024)
    for asset in ("background.tiff", "dsstore.py"):
        shutil.copy(os.path.join(HERE, asset), os.path.join(workdir, asset))
    # Run the HFS+ and UDIF steps in one container invocation. The Finder
    # layout in DS_Store points at the background by catalog ID, so /.background
    # and its image must be the first items (IDs 16 and 17).
    script = (
        'python3 dsstore.py DS_Store "$1" "$2" && '
        'mkfs.hfsplus -v "$1" vol.hfs && '
        'hfsplus vol.hfs mkdir /.background && '
        'hfsplus vol.hfs add background.tiff /.background/background.tiff && '
        'hfsplus -s clone_link vol.hfs addall stage > /dev/null && '
        'hfsplus vol.hfs add DS_Store /.DS_Store && '
        'dmg dmg vol.hfs out.dmg'
    )
    dmgtool(workdir, "sh", "-ec", script, "_", volume_name, app_name)
    # The container writes out.dmg as root; a copy is this user's to sign.
    shutil.copyfile(os.path.join(workdir, "out.dmg"), output)
    os.remove(os.path.join(workdir, "out.dmg"))


def update_archive(app, output):
    """The signed bundle as Linger.app/ in a tar.gz; tar keeps its symlinks."""
    tar_gz(os.path.dirname(app), os.path.basename(app), output)
    print(f"{output} {os.path.getsize(output)} sha256={sha256(output)}", flush=True)


def emit_outputs(stage, app, workdir, out_dir, version, arch, signing, include_update_archive, flavor=STABLE_FLAVOR):
    """Produces the signed/notarized DMG and optional update archive.

    When --notary-key is set, notarizes and staples Linger.app before
    building the DMG so the nested bundle carries Contents/CodeResources, then
    builds, signs, notarizes, and staples the DMG in a second Apple submission.
    When --update-archive is also set, packing the update archive overlaps DMG
    creation because both only read the already-signed, stapled bundle.
    """
    # IMPORTANT: Do NOT remove pre-DMG Linger.app notarization/stapling to
    # optimize CI speed (two Apple submissions are required):
    # - Stapling Linger.app writes Linger.app/Contents/CodeResources.
    # - Putting Contents/CodeResources into the DMG after build_dmg mutates
    #   vol.hfs/DMG bytes and invalidates the DMG signature and notarization
    #   ticket.
    # - Stapling only the outer .dmg in a single Apple submission leaves
    #   Linger.app inside the DMG without Contents/CodeResources, failing
    #   `syspolicy_check distribution` and causing macOS Gatekeeper to block
    #   first launches ("Apple could not verify 'Linger' is free of
    #   malware...") whenever online CloudKit lookup is unavailable, slow, or
    #   blocked.
    # Therefore BOTH submissions (Linger.app before DMG build, and the signed
    # .dmg after DMG build) are required.
    signing.notarize(app)
    if signing.notary_key:
        ticket = os.path.join(app, "Contents", "CodeResources")
        if not os.path.isfile(ticket) or os.path.getsize(ticket) <= 0:
            sys.exit(
                f"missing stapled notarization ticket at {ticket} "
                "(Contents/CodeResources); Linger.app must be stapled before building the DMG"
            )

    output = os.path.join(out_dir, f"{flavor.release.artifact_prefix}-{version}-{arch}.dmg")

    def make_dmg():
        build_dmg(stage, workdir, output, f"{flavor.display_name} {version}")
        signing.sign_dmg(output)
        signing.notarize(output)
        print(f"{output} {os.path.getsize(output)} sha256={sha256(output)}", flush=True)

    if include_update_archive:
        def make_update():
            archive = os.path.join(out_dir, f"{flavor.release.artifact_prefix}-{version}-{arch}.app.tar.gz")
            update_archive(app, archive)
            computer_tools.check_archive(archive, f"{flavor.macos.app_name}/Contents/Resources/", f"darwin-{arch}")

        # Both threads only read the already-signed, stapled bundle and write
        # separate outputs.
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(make_dmg), pool.submit(make_update)]
            for future in futures:
                future.result()
    else:
        make_dmg()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--arch", action="append", choices=["arm64", "x64"])
    parser.add_argument("--rcodesign", default=shutil.which("rcodesign") or "rcodesign")
    parser.add_argument("--out", default=os.path.join(DESKTOP, "out"))
    parser.add_argument("--cache", default=os.path.expanduser("~/.cache/linger-desktop"))
    parser.add_argument("--update-archive", action="store_true",
                        help="also write the app archive installed apps update from")
    parser.add_argument("--developer-id", help="Developer ID Application certificate and key (.p12)")
    parser.add_argument("--developer-id-password", help="file holding the .p12 password")
    parser.add_argument("--notary-key", help="App Store Connect API key (JSON) for notarization")
    args = parser.parse_args()
    flavor = load_flavor_or_exit(DESKTOP)
    signing = Signing(args.rcodesign, args.developer_id, args.developer_id_password, args.notary_key)
    with open(os.path.join(DESKTOP, "package.json")) as source:
        package = json.load(source)
    version = package["version"]
    electron_version = package["devDependencies"]["electron"].lstrip("^~")
    arches = args.arch or ["arm64", "x64"]
    require_window_share = bool(
        args.developer_id
        or args.notary_key
        or os.environ.get("LINGER_MACOS_WINDOW_SHARE_BIN", "").strip()
    )
    for arch in arches:
        if not os.path.exists(daemon_binary(arch)):
            sys.exit(f"dist/ is missing the daemon for darwin-{arch}; run "
                     f"`LINGER_DESKTOP_DAEMON_TARGETS=darwin-{arch} node build.mjs` first")
        check_window_share_helper(arch, required=require_window_share)
        dist_json = os.path.join(DESKTOP, "dist", "installer", "distribution.json")
        if os.path.exists(dist_json):
            with open(dist_json) as dist_file:
                dist = json.load(dist_file)
            dist_target = f"{dist.get('platform')}-{dist.get('arch')}"
            if dist_target != f"darwin-{arch}":
                sys.exit(f"dist/installer/distribution.json is for {dist_target}, not darwin-{arch}; "
                         f"run `LINGER_DESKTOP_DAEMON_TARGETS=darwin-{arch} node build.mjs` first")
    for arch in arches:
        if f"darwin-{arch}" in NATIVE_TARGETS:
            check_teamhub(f"darwin-{arch}")
            check_runtime(f"darwin-{arch}")
            check_seed_manifest(f"darwin-{arch}")
    os.makedirs(args.out, exist_ok=True)
    for arch in arches:
        workdir = tempfile.mkdtemp(prefix=f"linger-dmg-{arch}-")
        try:
            stage, app = stage_app(arch, version, electron_version, workdir, args.cache, flavor=flavor)
            if args.notary_key:
                check_bundled_archives(app)
            signing.sign_app(app, f"darwin-{arch}")
            computer_tools.check(os.path.join(app, RESOURCES), f"darwin-{arch}")
            emit_outputs(stage, app, workdir, args.out, version, arch, signing, args.update_archive, flavor=flavor)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
