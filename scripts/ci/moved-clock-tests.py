"""Runs one shard of the listed test files on a machine whose clock was moved.

usage: moved-clock-tests.py <unit|postgres> <shard> <shards>
A failing file runs again alone, at the moved clock and then at the real one.
"""
import collections
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time

ROOT = os.getcwd()
kind, shard, shards = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
postgres = kind == "postgres"
if postgres:
    os.environ.update(DATABASE_URL=os.environ["SERVICE_DATABASE_URL"], REDIS_URL="redis://127.0.0.1:6379")
SIZE = 10 if postgres else 20
files = [l.strip() for l in open("scripts/ci/moved-clock-files.txt") if l.strip()]
files = [f for f in files if (".postgres." in f) == postgres]


def package(file):
    parts = file.split("/")
    return "/".join(parts[:2]) if parts[0] in ("apps", "packages", "crates") else "."


def run(folder, names, limit):
    if postgres:
        command = ["bun", "scripts/run-postgres-tests.ts", *names]
    elif folder in ("apps/api", "apps/web"):
        command = ["bun", "scripts/run-tests.ts", *names]
    else:
        command = ["bun", "test", "--isolate", "--timeout", "60000", *["./" + n for n in names]]
    # Output to a file and a process group of its own: a helper left behind must not keep a pipe open.
    with tempfile.TemporaryFile() as out:
        p = subprocess.Popen(command, cwd=f"{ROOT}/{folder}", stdout=out, stderr=out, start_new_session=True)
        try:
            code = p.wait(timeout=limit)
        except subprocess.TimeoutExpired:
            code = "timeout"
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        p.wait()
        out.seek(0)
        raw = out.read()
    return re.sub(r"\x1b\[[0-9;]*m", "", raw.decode(errors="replace")), code


def count(text, word):
    return sum(map(int, re.findall(rf"^ *(\d+) {word}$", text, re.M)))


def failed(text):
    return set(re.findall(r"^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$", text, re.M))


def skipped(text):
    return set(re.findall(r"^\((?:skip|todo)\) (.*?)(?: \[[\d.]+m?s\])?$", text, re.M))


groups = collections.defaultdict(list)
for file in files:
    folder = package(file)
    groups[folder].append(file if folder == "." else file[len(folder) + 1:])
batches = [(d, names[i:i + SIZE]) for d, names in sorted(groups.items()) for i in range(0, len(names), SIZE)]
batches = batches[shard - 1::shards]

started = time.monotonic()
subprocess.run(["date"])
passed, skips, suspects, ran = 0, set(), [], 0
for folder, names in batches:
    text, code = run(folder, names, 420)
    passed += count(text, "pass")
    ran += len(names)
    skips |= {f"{folder}: {s}" for s in skipped(text)}
    print(f"{folder} {len(names)} files, pass {count(text, 'pass')}, fail {count(text, 'fail')}, exit {code}", flush=True)
    if code == "timeout":
        print("    last lines: " + " | ".join(text.splitlines()[-4:])[:600], flush=True)
    if code != 0:
        suspects += [(folder, name) for name in names]

moved = {}
for folder, name in suspects:
    text, code = run(folder, [name], 300)
    if code != 0:
        moved[(folder, name)] = (code, failed(text), text)
print(f"moved clock: {ran} files, {passed} tests passed, {len(suspects)} files run again alone, {len(moved)} still fail")
subprocess.run(["bash", "scripts/ci/move-clock.sh", "back"], check=True)

result = []
for (folder, name), (code, bad, text) in sorted(moved.items()):
    today_text, today = run(folder, [name], 300)
    new = sorted(bad - failed(today_text))
    label = "CLOCK" if today == 0 else ("MORE WITH MOVED CLOCK" if new else "ALSO TODAY")
    result.append(dict(file=f"{folder}/{name}", label=label, moved=str(code), today=str(today), new=new))
    print(f"RESULT {label} {folder}/{name} moved {code} today {today} {new[:12]}", flush=True)
    if label != "ALSO TODAY":
        errors = [l for l in text.splitlines() if re.match(r"^\s*(error|Expected|Received|\(fail\))", l)]
        print("\n".join("    " + l[:200] for l in errors[:24]), flush=True)
print("SKIPPED", len(skips), json.dumps(sorted(skips))[:6000])
print("SUMMARY", json.dumps(dict(kind=kind, shard=shard, files=ran, passed=passed, skipped=len(skips), results=result)))
print(f"done in {round(time.monotonic() - started)} s")
