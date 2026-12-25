"""Lists every test of a run and judges it.

Usage: proof-tests-verdict.py <log> <exit code> <files, space separated, or ""> <report folder>
The runner's JUnit reports say which file a test is in: files that run side by
side mix their lines in the log. Tests only the log has (cargo, or a process
that died before its report) are listed without a file.
"""
import collections, glob, re, sys
import xml.etree.ElementTree as ET

log, status, wanted, folder = sys.argv[1], int(sys.argv[2]), sys.argv[3].split(), sys.argv[4]
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
TURBO = re.compile(r"^(?:@[\w.-]+/)?[\w.-]+:[\w:.-]+: ")
BUN = re.compile(r"^\s*(?:\((pass|fail|skip|todo)\)|(✓|✗|»|✎)) (.+?)(?: \[[\d.,]+ ?m?s\])?$")
RUST = re.compile(r"^test (\S.*?)(?: - should panic)? \.\.\. (ok|FAILED|ignored)\b")
LABEL = {"pass": "PASS", "✓": "PASS", "ok": "PASS", "fail": "FAIL", "✗": "FAIL", "FAILED": "FAIL",
         "skip": "SKIP", "todo": "SKIP", "»": "SKIP", "✎": "SKIP", "ignored": "SKIP"}

seen = []
unread = []

def cases(node, groups=()):
    """Each test with its groups, outermost first; `classname` has them reversed."""
    for child in node:
        if child.tag == "testsuite":
            own = child.get("name") or ""
            yield from cases(child, groups if own == child.get("file") else (*groups, own))
        elif child.tag == "testcase":
            yield child, " > ".join((*groups, child.get("name") or ""))

for path in sorted(glob.glob(f"{glob.escape(folder)}/**/*.xml", recursive=True)):
    try:
        found = list(cases(ET.parse(path).getroot()))
    except ET.ParseError:
        unread.append(path)
        continue
    for case, name in found:
        tags = {child.tag for child in case}
        label = "FAIL" if tags & {"failure", "error"} else "SKIP" if "skipped" in tags else "PASS"
        seen.append((label, case.get("file") or "", name))

reported = collections.Counter((label, " ".join(name.split())) for label, _, name in seen)
unplaced = 0
for raw in open(log, encoding="utf-8", errors="replace"):
    line = TURBO.sub("", ANSI.sub("", raw).rstrip())
    if m := BUN.match(line):
        found = (LABEL[m.group(1) or m.group(2)], " ".join(m.group(3).split()))
    elif m := RUST.match(line):
        found = (LABEL[m.group(2)], m.group(1))
    else:
        continue
    if reported[found]:
        reported[found] -= 1
        continue
    # A skipped group is named differently in the two; the report has it.
    if reported and found[0] == "SKIP":
        continue
    seen.append((found[0], "", found[1]))
    unplaced += 1

for label, file, name in seen:
    print(f"{label}  {file + '  ' if file else ''}{name}")
count = collections.Counter(label for label, _, _ in seen)
ran = {file for label, file, _ in seen if file and label != "SKIP"}
# A test without a file may belong to any of them, so only complete reports
# can say that a file did not run.
missing = [] if unplaced or not ran else [
    w for w in wanted if not any(r == w or r.endswith("/" + w) for r in ran)]
for w in missing:
    print(f"NONE  {w}  no test of this file ran")
for path in unread:
    print(f"NOTE  unreadable report {path}")
if count["PASS"] + count["FAIL"] == 0:
    print(f"RESULT no test ran: the setup or the build stopped before them, or the filter matches none (exit {status})")
    sys.exit(1)
print(f"RESULT {count['PASS']} passed, {count['FAIL']} failed, {count['SKIP']} skipped (exit {status})")
if status and not count["FAIL"]:
    print("RESULT no test failed, but the command did: read the log")
sys.exit(1 if status or count["FAIL"] or missing else 0)
