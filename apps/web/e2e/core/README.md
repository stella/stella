# Core workflow checks

A passing workflow proves that a user can finish a task and recover its result.
For a document edit, start at the matter table, edit through the visible UI,
leave the editor, and check the version list, downloaded DOCX text and reopened
editor. A successful checkpoint alone proves only that a draft reached the server.

A chat handoff must store each question once in the intended thread. Closing
a task inspector with a focused title must preserve the title on the same task.
During a browser edit, multiple acknowledged drafts must leave version history
unchanged. The final keystrokes must appear after close in exactly one version.

## Adding a workflow

1. Give each user outcome a stable tag in its area's file under `areas/`, with
   the evidence it requires. Attach the tag to one Playwright test. Reuse an
   existing spec when it exercises that outcome. Put extended nightly journeys
   in `core/`.
2. Seed prerequisites through the API. Take the action through the product.
   Check the durable result independently of the component that initiated it.
   Include the unchanged case when the action creates a version or sends a write.
3. Exercise the transition most likely to lose work, including interruption,
   retry, navigation or an overlapping write. Prove the intended path ran.
   A resumed draft must report that it resumed and show unchanged version history.
4. Cover the underlying invariant in the owning package. For high-impact writes,
   remove the behavior in an isolated run and verify the intended assertion fails.
   Register repeatable mutations with the existing mutation matrix. Setup errors
   and timeouts do not count as detecting the change.

For a workflow that replaces one resource, use the same named capture in
the area file on both its write and its independent read. The observer retains
the identifiers locally across navigations and ignores unrelated responses.
It also checks task and file rename targets from the request body. Keep
asserting exact content and counts in the browser test. The observer cannot
verify the values read or identify a file from a signed download.

`areas/area.ts` describes what an area registers: the request patterns, the
capability domain, and where identifiers come from. `creates` takes a new
object's ID from the create response, and `moves` counts a batch only when its
response gives the bound entry the expected status. `accepts` refuses a read
that does not show the changed resource. A journey may use kinds that another
area registers; two areas may not register the same request.

`asks` names a browser request that saves nothing, such as a search or a public
page, for a journey that begins with one. It covers no domain.

`covers` names the screens a journey opens, as `core/screens.ts` derives them
from the route files, such as `/time/approvals`. The observer follows the
address bar of every tab, records the screen's name without its identifiers, and
fails a journey that never opened a screen it covers.

A send that rewrites stored chat history counts as `send-<intent>`, never as
`send`. `CHAT_REWRITE_JOURNEY` in `areas/chat.ts` names the journey of each
intent, so a new intent does not compile without one.

## What needs a journey

Every resource a person can save, every screen and every queue needs a journey.
`scripts/journey-coverage.ts` takes the resources from the capability document,
the screens from the route files and the queues from the worker registry.
`bun scripts/workflow-evidence.ts` refuses a new one without a journey, and
refuses a change that removes the only journey of an existing one.

The writes a journey covers come from its required evidence, so register the
write kind; there is nothing else to declare. Queues are the exception: the
browser cannot see one, so name it under `covers` only when the spec reads back
its finished work.

- `journey-gaps-baseline.json` lists what had no journey when the check began.
  It only shrinks. After adding a journey, run
  `bun scripts/journey-coverage.ts --write`; CI autofix does the same.
- `exceptions/<id>.json` excuses something new for at most 30 days, with an
  owner and a reason. `area:<name>` in `covers` puts a date on the known gaps
  of one area.

The check sees resources, not buttons: a second action on a resource that has a
journey passes without one of its own.

`watchColleague` adds a second person's browser to the evidence.

A journey whose steps pass still fails when its evidence is incomplete, in
every suite that runs it. Change its registration together with its steps.

## Execution

The regular browser suite includes the inspector close and full-view exit
tests in `specs/upload-docx.spec.ts`. `core-journeys.yml` runs the whole
inventory every night against the production build, in parts. The parts carry
no verdict: the reporter judges their merged reports. It requires one
first-attempt success for each tag and rejects missing, duplicate, skipped,
unexpectedly failing or retried cases, so a missing part fails the night.
A failed journey runs a second time. If it passes, the report calls it flaky
and the night still fails. The flaky-test quarantine admits Bun tests only, so
it cannot excuse a journey.

A journey in `flagged/` uses a feature that the production build leaves out.
It runs in a part of its own, against a web build with that feature's flag on.
The journeys that need the PDF converter stand there too, so that only this part
starts it.

Every test in this folder runs, tagged or not, and one without exactly one
registered tag fails the run. After a re-run of the failed jobs, each part
counts with the newest attempt it ran in; the report names that attempt.

With the seeded browser stack configured, run
`bun --filter @stll/web test:e2e:core` for the whole inventory.
For diagnosis only, use `--grep @core-docx --reporter=list` to select the
document cases without asserting that the other workflows ran.

Run `bun apps/api/scripts/chat-mutation-matrix.ts --only docx-last-slot-leave`
in an isolated checkout to exercise the save boundary. The matrix runs on
demand. PR checks validate the targets and the owning test runner
checks that the registered scenario ran when its file was selected.

## Runs on the member's computer

`local-run/scenarios.ts` lists what such a run can do: per agent the test that
proves it, or a gap with its reason and last day. A new action, tool or
capability fails the type check until it has an entry. Tag each test in
`local-run/` with `localRunTags`; the suite's reporter fails a listed scenario
without one first-attempt success, and a test the list does not name. For a run
of a few files, pass `--reporter=list`.

`local-run-e2e.yml` is the only workflow that runs the suite. A pull request or
a push to main runs it whole and judges it there. `core-journeys.yml` calls it
every night with `set: full`, which runs it in parts that share one build of the
stand-in computer; the verdict judges their merged reports and names each
scenario and agent that is not proven. A suite without a complete report is
unknown, and a gap past its last day fails too: both fail the night.
