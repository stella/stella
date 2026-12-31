"""Pin public desktop release files once, then compare them at publication."""

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

MAC = "Stella-macos-universal.app.tar.gz"
WINDOWS = "Stella-windows-x64-setup.exe"
ARM = "Stella-windows-arm64-setup.exe"
DMG = "Stella-macos-universal.dmg"
REQUIRED = {MAC, WINDOWS, ARM, DMG, *(name + ".sig" for name in (MAC, WINDOWS, ARM))}
FEED = "https://downloads.stll.app/desktop/{channel}/latest.json"
SCRIPTS = Path(__file__).resolve().parent.parent


# Windows keeps its own bash here: the WSL launcher, which fails without a
# distribution and cannot see the runner's tools.
WINDOWS_BASH = {"system32", "sysnative", "syswow64", "windowsapps"}


def is_windows_bash(directory):
    return not WINDOWS_BASH.isdisjoint(re.split(r"[\\/]", directory.lower()))


def bash(script, *arguments):
    """The command line of a sibling script.

    Windows looks for a bare program name in System32 before PATH, so the
    command always names the bash on PATH by its full path. A line break in an
    argument is lost there, because Python quotes only spaces and tabs.
    """
    if any("\n" in argument for argument in arguments):
        raise ValueError("A line break in an argument does not reach bash on Windows")
    path = os.pathsep.join(
        entry
        for entry in os.environ.get("PATH", "").split(os.pathsep)
        if entry and not is_windows_bash(entry)
    )
    found = shutil.which("bash", path=path) if path else None
    if found is None or is_windows_bash(os.path.dirname(found)):
        raise RuntimeError("No bash on PATH besides the one Windows brings")
    return [found, (SCRIPTS / script).as_posix(), *arguments]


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
        subprocess.check_output(
            bash(
                "gh-retry.sh",
                "api",
                f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}",
            )
        )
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


def read_feed(channel):
    if channel not in ("prod", "rc", "alpha", "beta"):
        raise ValueError("Unknown desktop channel")
    response = subprocess.check_output(
        bash(
            "retry.sh",
            "curl",
            "--silent",
            "--show-error",
            "--max-time",
            "25",
            "--retry",
            "2",
            "--write-out",
            " %{http_code}",
            FEED.format(channel=channel),
        )
    )
    body, _, status = response.rpartition(b" ")
    if status == b"404":
        return None
    if status != b"200":
        raise ValueError("Could not read the desktop feed")
    feed = json.loads(body)
    if not isinstance(feed, dict) or not feed.get("platforms"):
        raise ValueError("Invalid desktop feed")
    return feed


def version_key(version, channel):
    suffix = "" if channel == "prod" else rf"-{channel}\.([0-9]+)"
    match = re.fullmatch(r"([0-9]+)\.([0-9]+)\.([0-9]+)" + suffix, version)
    if not match:
        raise ValueError("Unexpected desktop version for this channel")
    return tuple(map(int, match.groups()))


def previous_version(version, channel):
    feed = read_feed(channel)
    candidate = version_key(version, channel)
    if feed is None:
        return None
    previous = feed["version"]
    if version_key(previous, channel) >= candidate:
        raise ValueError("Expected an upgrade from the current desktop feed")
    if channel == "prod":
        served_version(feed, os.environ["GITHUB_REPOSITORY"])
    return previous


def pin(version):
    previous = previous_version(version, "prod")
    if previous is None:
        raise ValueError("Desktop starts needs the previous stable release")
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


def check_publication(channel, manifest):
    feed = read_feed(channel)
    candidate = version_key(manifest["version"], channel)
    if channel == "prod":
        pair = json.loads(os.environ["DESKTOP_PAIR"])
        if feed is None or manifest["version"] != pair["candidate"]["version"]:
            raise ValueError("Missing previous feed or unexpected candidate")
        version = served_version(feed, os.environ["GITHUB_REPOSITORY"])
        if version == pair["previous"]["version"]:
            return "publish"
    else:
        if feed is None or version_key(feed["version"], channel) < candidate:
            return "publish"
        version = feed["version"]
    # A retry after the feed write needs only the outstanding invalidation.
    # The generated publication time changes on every attempt.
    if version == manifest["version"] and feed["platforms"] == manifest["platforms"]:
        return "resume"
    raise ValueError("The live desktop feed changed during the startup checks")


def download(pair, name):
    if name not in (MAC, WINDOWS):
        raise ValueError("Unsupported installer")
    for which in ("previous", "candidate"):
        version = stable(pair[which]["version"])
        url = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/releases/download/v{version}/{name}"
        subprocess.run(
            bash(
                "retry.sh",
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
            ),
            check=True,
        )


if __name__ == "__main__":
    if sys.argv[1] == "served":
        print((read_feed(os.environ["CHANNEL"]) or {}).get("version", "none"))
    elif sys.argv[1] == "before-upload":
        previous_version(os.environ["APP_VERSION"], os.environ["CHANNEL"])
    elif sys.argv[1] == "before-manifest":
        print(
            check_publication(
                os.environ["CHANNEL"], json.loads(Path("latest.json").read_text())
            )
        )
    elif sys.argv[1] == "pin":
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
        sys.exit(
            "Expected served, before-upload, pin, verify, before-manifest or download"
        )
