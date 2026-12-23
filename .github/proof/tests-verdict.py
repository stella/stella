"""Lists every test a log reports and judges the run.

Usage: proof-tests-verdict.py <log> <exit code> <files, space separated, or "">
Reads the console output of bun test and cargo test.
"""
import re, sys

log, status, wanted = sys.argv[1], int(sys.argv[2]), sys.argv[3].split()
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
TURBO = re.compile(r"^(?:@[\w.-]+/)?[\w.-]+:[\w:.-]+: ")
BUN = re.compile(r"^\s*(?:\((pass|fail|skip|todo)\)|(✓|✗|»|✎)) (.+?)(?: \[[\d.,]+ ?m?s\])?$")
RUST = re.compile(r"^test (\S.*?)(?: - should panic)? \.\.\. (ok|FAILED|ignored)\b")
GLYPH = {"✓": "pass", "✗": "fail", "»": "skip", "✎": "todo"}
WORD = {"ok": "pass", "FAILED": "fail", "ignored": "skip"}
LABEL = {"pass": "PASS", "fail": "FAIL", "skip": "SKIP", "todo": "SKIP"}

file = ""
ran = set()
seen = []
for raw in open(log, encoding="utf-8", errors="replace"):
    line = TURBO.sub("", ANSI.sub("", raw).rstrip()).removeprefix("::group::").removeprefix("##[group]")
    header = re.fullmatch(r"(\S+\.test\.tsx?):", line)
    if header:
        file = header.group(1).removeprefix("./")
        continue
    if m := BUN.match(line):
        kind, name = m.group(1) or GLYPH[m.group(2)], m.group(3)
    elif m := RUST.match(line):
        kind, name = WORD[m.group(2)], m.group(1)
    else:
        continue
    seen.append((LABEL[kind], file, name))
    if kind in ("pass", "fail"):
        ran.add(file)

for label, where, name in seen:
    print(f"{label}  {where + '  ' if where else ''}{name}")
count = {k: sum(label == k for label, _, _ in seen) for k in ("PASS", "FAIL", "SKIP")}
missing = [w for w in wanted if not any(r == w or r.endswith("/" + w) for r in ran)]
for w in missing:
    print(f"NONE  {w}  no test of this file ran")
if count["PASS"] + count["FAIL"] == 0:
    print(f"RESULT no test ran: the setup or the build stopped before them, or the filter matches none (exit {status})")
    sys.exit(1)
print(f"RESULT {count['PASS']} passed, {count['FAIL']} failed, {count['SKIP']} skipped (exit {status})")
if status and not count["FAIL"]:
    print("RESULT no test failed, but the command did: read the log")
sys.exit(1 if status or count["FAIL"] or missing else 0)
