import os, shutil, subprocess, sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "scripts", "desktop-starts"))
import assets

print("on PATH:", shutil.which("bash"))
print("helper:", assets.bash("retry.sh")[:2])
for name in ("bash", assets.bash("retry.sh")[0]):
    run = subprocess.run([name, "-c", "command -v bash curl; uname -s"], capture_output=True)
    text = run.stdout + run.stderr
    print(name, "rc", run.returncode, text.replace(b"\0", b"").decode(errors="replace").strip()[:600])
