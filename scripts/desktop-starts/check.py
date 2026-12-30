"""Check signed starts on a disposable hosted runner. Diagnostics contain phase names only."""

import hashlib
import base64
import datetime
import json
import os
import plistlib
import secrets
import ssl
import subprocess as sp
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from assets import MAC as MAC_ASSET, WINDOWS, stable

if not (
    os.getenv("GITHUB_ACTIONS") == "true"
    and os.getenv("DESKTOP_RUNNER") == "github-hosted"
    and os.getenv("GITHUB_REPOSITORY") == "stella/stella"
    and os.getenv("GITHUB_REF") == "refs/heads/proof/desktop-starts-run"
    and sys.platform in ("darwin", "win32")
):
    sys.exit("Requires the disposable sample runner")

MAC = sys.platform == "darwin"
ROOT = Path(tempfile.mkdtemp(dir=os.environ["RUNNER_TEMP"])).resolve()
HERE = Path(__file__).parent.resolve()
DATA = (
    Path.home() / "Library/Application Support" if MAC else Path(os.environ["APPDATA"])
) / "legal.stella.desktop"
ASSET = MAC_ASSET if MAC else WINDOWS
PAIR = json.loads(os.environ["DESKTOP_PAIR"])
PREVIOUS = stable(PAIR["previous"]["version"])
CANDIDATE = stable(PAIR["candidate"]["version"])
if PREVIOUS == CANDIDATE:
    sys.exit("Two distinct desktop versions are required")
ORIGIN = "https://127.0.0.1:18443"
IDENTITY = dict(userId="sample", organizationId="example")
ACCOUNT = dict(
    email="reader@example.com", name="Example", verifiedAt="2026-01-01T00:00:00Z"
)
KEY = "stella_dr_" + secrets.token_hex(32)
revoked = threading.Event()
public_keys = []
received_config = []
invalid = threading.Event()
lock = threading.Lock()
correlation = None
redeemed = threading.Event()
connected = threading.Event()
phase = "initialization"


def step(label):
    global phase
    phase = label
    print(label)


def require(ok):
    if not ok:
        raise RuntimeError()


def wait(predicate, seconds=20):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if predicate():
            return
        time.sleep(0.5)
    raise TimeoutError()


def run(*args, data=b"", timeout=45):
    return sp.run(
        args, input=data, capture_output=True, check=True, timeout=timeout
    ).stdout


class Service(ThreadingHTTPServer):
    def finish_request(self, request, client_address):
        request.settimeout(10)
        with self.context.wrap_socket(request, server_side=True) as secure:
            super().finish_request(secure, client_address)

    def handle_error(self, *args):
        print("Sample request interrupted")


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, body, mime="application/json"):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/settings/account/connections":
            self.send(
                b"""<!doctype html><title>Sample</title><script>
            const id = new URLSearchParams(location.hash.split('?')[1]).get('correlationId');
            if (id) fetch('/sample', {method:'POST', body:id});
            </script>""",
                "text/html",
            )
        else:
            self.send_error(404)

    def do_POST(self):
        global correlation
        received = time.time()
        if (
            self.path == "/sample"
            and self.headers.get("Origin") == ORIGIN
            and self.headers.get("Content-Length") == "36"
        ):
            correlation = str(uuid.UUID(self.rfile.read(36).decode()))
            return self.send(b"{}")
        if self.path == "/v1/desktop-registry/redeem-link":
            if redeemed.is_set():
                invalid.set()
                return self.send_error(409)
            expiry = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(
                days=1
            )
            reply = dict(
                status="credential",
                account=ACCOUNT,
                organizationName="Example",
                key=KEY,
                expiresAt=expiry.isoformat(),
            )
            print("Issued one-day sample connection")
            redeemed.set()
        elif self.path == "/v1/desktop-registry/request":
            if self.headers.get("Authorization") != "Bearer " + KEY:
                invalid.set()
                return self.send_error(403)
            length = int(self.headers.get("Content-Length", 0))
            require(0 < length < 65536)
            kind = json.loads(self.rfile.read(length)).get("type")
            if kind == "revoke":
                print("Sample connection revoked")
                revoked.set()
                return self.send(b"{}")
            if kind != "config":
                return self.send_error(404)
            # Compare only the public key advertised to this sample service.
            encoded = self.headers["DPoP"].split(".")[0]
            key = json.loads(base64.urlsafe_b64decode(encoded + "==="))["jwk"]
            require(
                key["kty"] == "EC" and key["crv"] == "P-256" and key["x"] and key["y"]
            )
            reply = dict(
                account=ACCOUNT,
                identity=IDENTITY,
                registries=[],
                defaultRegistryId=None,
            )
            with lock:
                if public_keys and key != public_keys[0]:
                    invalid.set()
                    return self.send_error(409)
                public_keys.append(key)
                received_config.append(received)
                connected.set()
            print("Sample configuration requested")
        else:
            return self.send_error(404)
        self.send(json.dumps(reply).encode())


def setup():
    step("Fresh runner and managed settings")
    require(not DATA.exists())
    DATA.mkdir()
    (DATA / "desktop-telemetry-disabled").touch()
    policy = dict(
        DisableUpdates=True,
        DisableLocalMcp=True,
        DisableDictation=True,
        DisableActivity=True,
        DisableClipboard=True,
        ServerWebOrigin=ORIGIN,
        ServerApiURL=ORIGIN,
    )
    if MAC:
        dest = Path("/Library/Preferences/legal.stella.desktop.plist")
        require(not dest.exists())
        source = ROOT / "policy.plist"
        source.write_bytes(plistlib.dumps(policy))
        run("sudo", "-n", "install", "-m", "644", source, dest)
    else:
        import winreg

        with winreg.CreateKey(
            winreg.HKEY_LOCAL_MACHINE, r"Software\Policies\stella\Desktop"
        ) as key:
            for name, value in policy.items():
                winreg.SetValueEx(
                    key,
                    name,
                    0,
                    winreg.REG_SZ if isinstance(value, str) else winreg.REG_DWORD,
                    value,
                )
    step("Generate loopback certificate")
    cfg, cert, key = [ROOT / name for name in ("local.cnf", "local.crt", "local.key")]
    cfg.write_text("""[req]
prompt=no
distinguished_name=subject
x509_extensions=ext
[subject]
CN=127.0.0.1
[ext]
subjectAltName=IP:127.0.0.1
basicConstraints=critical,CA:FALSE
extendedKeyUsage=serverAuth
""")
    run(
        "openssl",
        "req",
        "-x509",
        "-nodes",
        "-newkey",
        "rsa:2048",
        "-days",
        "1",
        "-sha256",
        "-config",
        cfg,
        "-keyout",
        key,
        "-out",
        cert,
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    key.unlink()
    step("Trust the loopback certificate on the disposable runner")
    if MAC:
        run(
            "sudo",
            "-n",
            "security",
            "add-trusted-cert",
            "-d",
            "-r",
            "trustRoot",
            "-p",
            "ssl",
            "-k",
            "/Library/Keychains/System.keychain",
            cert,
        )
    else:
        run("certutil.exe", "-addstore", "Root", cert)
    step("Start the loopback sample service")
    server = Service(("127.0.0.1", 18443), Fixture)
    server.context = tls
    threading.Thread(target=server.serve_forever, daemon=True).start()
    if MAC:
        step("Compile external window observer")
        run("swiftc", HERE / "window.swift", "-o", ROOT / "window", timeout=90)


def install(record):
    version = stable(record["version"])
    step(version + " published digest")
    package = Path(f"{version}-{ASSET}").resolve()
    require(
        "sha256:" + hashlib.sha256(package.read_bytes()).hexdigest()
        == record["assets"][ASSET]["digest"]
    )
    step(version + " signature and installed version")
    if MAC:
        folder = ROOT / version
        folder.mkdir()
        run("tar", "-xzf", package, "-C", folder)
        (app,) = folder.glob("*.app")
        run("codesign", "--verify", "--deep", "--strict", app)
        info = sp.run(["codesign", "-dvvv", app], check=True, capture_output=True)
        require(b"Authority=Developer ID Application:" in info.stderr)
        meta = plistlib.loads((app / "Contents/Info.plist").read_bytes())
        require(
            meta["CFBundleShortVersionString"] == version
            and meta["CFBundleIdentifier"] == DATA.name
        )
    else:
        step(version + " verify signed installer")
        ui("verify", package, version)
        step(version + " silent installation")
        run(package, "/S", timeout=90)
        app = Path(os.environ["LOCALAPPDATA"]) / "stella desktop/stella-desktop.exe"
        step(version + " locate installed application")
        require(app.is_file())
        step(version + " installed signature and version")
        ui("version", app, version)
    print("Package verified")
    return app


def ui(action, target, arg=""):
    driver = (
        [ROOT / "window"]
        if MAC
        else ["pwsh", "-NoProfile", "-STA", "-File", HERE / "window.ps1"]
    )
    return run(*driver, action, str(target), arg, timeout=30)


def link(app, path, **params):
    url = "stella://" + path + "?" + urllib.parse.urlencode(params)
    if MAC:
        run("open", "-a", app, url)
    else:
        os.startfile(url)


def connect(app, target):
    step("Open the managed sample service in the default browser")
    link(app, "account/connect", apiBaseUrl=ORIGIN, webOrigin=ORIGIN, intent="connect")
    wait(lambda: correlation)
    step("Sample connection reaches desktop")
    link(app, "account/complete", correlationId=correlation, **IDENTITY)
    wait(redeemed.is_set)
    step("Click Connect in the sample account window")
    require(not connected.is_set())
    clicked = float(ui("click", target, "Connect"))
    step("Confirm sample connection after click")
    wait(lambda: connected.is_set() or revoked.is_set() or invalid.is_set())
    require(connected.is_set() and not revoked.is_set() and not invalid.is_set())
    require(min(received_config) >= clicked)
    # A later request comes from the app refreshing its account after storage.
    step("First app reads its stored sample account")
    wait(lambda: len(received_config) >= 2)


def file_ids(log):
    ids = []
    for path in (DATA, log.parent, log):
        value = path.stat()
        require(value.st_ino and not path.is_symlink())
        ids.append((value.st_dev, value.st_ino))
    return ids


def confirm_restart(log, ids, prefix, started):
    step("Compare folder and file identities and previous log prefix")
    require(ids == file_ids(log) and prefix and log.read_bytes().startswith(prefix))
    step("Check the same account and public device key without another link")
    wait(lambda: connected.is_set() or invalid.is_set() or revoked.is_set())
    require(not invalid.is_set() and not revoked.is_set() and connected.is_set())
    require(any(at >= started for at in received_config))


def check(label, fn):
    step(label)
    try:
        fn()
        print(label + " passed")
        return True
    except Exception as error:
        code = error.returncode if isinstance(error, sp.CalledProcessError) else "-"
        print(
            f"::error::{label} failed during {phase} ({type(error).__name__}, exit {code})"
        )
        return False


def exercise():
    setup()
    ok = True
    ids, prefix = None, None
    for record in (PAIR["previous"], PAIR["candidate"]):
        version = record["version"]
        app = install(record)
        step(version + " launch")
        log = DATA / "logs/desktop.log"
        offset = log.stat().st_size if log.exists() else 0
        connected.clear()
        started = time.time()
        cmd = ["open", "-n", "-W", "-a", app] if MAC else [app]
        process = sp.Popen(cmd, stdout=sp.DEVNULL, stderr=sp.DEVNULL, stdin=sp.DEVNULL)
        target = app if MAC else process.pid
        try:

            def managed():
                if not log.exists():
                    return False
                added = log.read_bytes()[offset:]
                return any(
                    b"managed policy applies" in line
                    and b"updates_disabled=true" in line
                    and ORIGIN.encode() in line
                    for line in added.splitlines()
                )

            window = check(version + " visible window", lambda: ui("window", target))
            policy = check(version + " updates disabled", lambda: wait(managed, 5))
            ok &= window and policy
            if window and policy:
                if version == PREVIOUS:
                    ok &= check("Connect sample account", lambda: connect(app, target))
                else:
                    ok &= check(
                        "Start on previous data",
                        lambda: confirm_restart(log, ids, prefix, started),
                    )
            step(version + " still running")
            require(process.poll() is None)
        finally:
            step(version + " stop")
            if process.poll() is None:
                if MAC:
                    ui("stop", app)
                else:
                    process.terminate()
                process.wait(timeout=15)
            require(process.poll() is not None)
            if version == PREVIOUS and log.is_file():
                ids, prefix = file_ids(log), log.read_bytes()
    return ok and not invalid.is_set() and not revoked.is_set()


if __name__ == "__main__":
    try:
        sys.exit(0 if exercise() else 1)
    except Exception as error:
        code = error.returncode if isinstance(error, sp.CalledProcessError) else "-"
        sys.exit(f"Failed during {phase} ({type(error).__name__}, exit {code})")
