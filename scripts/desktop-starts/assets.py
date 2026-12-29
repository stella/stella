"""Pin public desktop release files once, then compare them at publication."""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

MAC = "Stella-macos-universal.app.tar.gz"
WINDOWS = "Stella-windows-x64-setup.exe"
ARM = "Stella-windows-arm64-setup.exe"
DMG = "Stella-macos-universal.dmg"
REQUIRED = {MAC, WINDOWS, ARM, DMG, *(name + ".sig" for name in (MAC, WINDOWS, ARM))}
FEED = "https://downloads.stll.app/desktop/prod/latest.json"
SCRIPTS = Path(__file__).resolve().parent.parent


def stable(value):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value):
        raise ValueError("Expected a stable version")
    return value


def inventory(release, version):
    if (
        release["tag_name"] != "v" + stable(version)
        or release["draft"]
        or release["prerelease"]
    ):
        raise ValueError("Expected a published stable release")
    assets = {}
    for item in release["assets"]:
        name = item["name"]
        if name not in REQUIRED:
            continue
        if (
            name in assets
            or item["state"] != "uploaded"
            or not item["size"]
            or not re.fullmatch("sha256:[0-9a-f]{64}", item["digest"] or "")
        ):
            raise ValueError("Incomplete or ambiguous desktop asset")
        assets[name] = {"id": item["id"], "digest": item["digest"]}
    if set(assets) != REQUIRED:
        raise ValueError("Missing desktop installers or signatures")
    return {"version": version, "assets": assets}


def api(path):
    return json.loads(
        subprocess.check_output([
            "bash",
            SCRIPTS / "gh-retry.sh",
            "api",
            f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}",
        ])
    )


def release(version):
    return inventory(api("releases/tags/v" + stable(version)), version)


def served_version(feed, repository):
    version = stable(feed["version"])
    for platform, name in (("darwin-aarch64", MAC), ("windows-x86_64", WINDOWS)):
        expected = (
            f"https://github.com/{repository}/releases/download/v{version}/{name}"
        )
        if feed["platforms"][platform]["url"] != expected:
            raise ValueError("The served version and installer URLs disagree")
    return version


def pin(version):
    feed = json.loads(
        subprocess.check_output([
            "bash",
            SCRIPTS / "retry.sh",
            "curl",
            "--fail",
            "--silent",
            "--show-error",
            "--max-time",
            "25",
            FEED,
        ])
    )
    previous = served_version(feed, os.environ["GITHUB_REPOSITORY"])
    if tuple(map(int, previous.split("."))) >= tuple(
        map(int, stable(version).split("."))
    ):
        raise ValueError("Expected an upgrade from the current desktop feed")
    pair = {"previous": release(previous), "candidate": release(version)}
    encoded = json.dumps(pair, separators=(",", ":"), sort_keys=True)
    Path("desktop-starts.json").write_text(encoded)
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        print("pair=" + encoded, file=out)


def verify(pair, version, receipt, run_id):
    if (
        receipt["expired"]
        or receipt["name"] != "desktop-starts-" + run_id
        or str(receipt["workflow_run"]["id"]) != run_id
    ):
        raise ValueError("Desktop start receipt unavailable")
    if (
        version != pair["candidate"]["version"]
        or pair["candidate"] != release(version)
        or pair["previous"] != release(pair["previous"]["version"])
    ):
        raise ValueError("Desktop release files changed after selection")


def download(pair, name):
    if name not in (MAC, WINDOWS):
        raise ValueError("Unsupported installer")
    for which in ("previous", "candidate"):
        version = stable(pair[which]["version"])
        url = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/releases/download/v{version}/{name}"
        subprocess.run(
            [
                "bash",
                SCRIPTS / "retry.sh",
                "curl",
                "--fail",
                "--silent",
                "--show-error",
                "--location",
                "--max-time",
                "100",
                "--output",
                f"{version}-{name}",
                url,
            ],
            check=True,
        )


if __name__ == "__main__":
    if sys.argv[1] == "pin":
        pin(os.environ["APP_VERSION"])
    elif sys.argv[1] == "verify":
        version = os.environ["APP_VERSION"]
        receipt_id = int(os.environ["RECEIPT_ID"])
        verify(
            json.loads(os.environ["DESKTOP_PAIR"]),
            version,
            api(f"actions/artifacts/{receipt_id}"),
            os.environ["GITHUB_RUN_ID"],
        )
    elif sys.argv[1] == "download":
        download(
            json.loads(os.environ["DESKTOP_PAIR"]),
            MAC if sys.platform == "darwin" else WINDOWS,
        )
    else:
        sys.exit("Expected pin, verify or download")
