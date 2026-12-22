# Evals

Model-in-the-loop checks of Stella's AI surfaces. An eval hands a model the
production tool definitions and prompts, then scores what comes back with
deterministic code, so a prompt or tool-contract change can be judged on
what models actually do rather than on intuition. Where code cannot read a
reply because it may be in any language, a narrow judge model answers one
yes-or-no question about it (see [The judge](#the-judge)).

Evals live next to the API because they import the same tool definitions
the chat registers. They call paid models, so they run on demand, never in
CI, and they resolve models from the instance credentials in `.env`.

## Running

```sh
cd apps/api
bun run eval:create-document
bun run eval:create-document -- --models claude-haiku-4-5-20251001,openrouter::google/gemini-2.5-flash --runs 3
bun run eval:create-document -- --scenario en-nda --json /tmp/out.json --sources-dir /tmp/sources
bun run eval:playbook-builder -- --models gpt-5.6-luna --scenario 'discovery@*'
```

Model ids take the `provider::modelId` form or a bare id resolved through
the default provider chain (see `getTanStackTextModelById`).

## Shared harness

`lib/harness.ts` owns what every eval repeats: the command line, the loop
over models, scenarios and repeats, the run record, the report, and the exit
code. An eval file keeps its fixtures and scoring and ends in one call:

```ts
await runEvalCli({
  id: "extraction",
  defaultModels: ["gpt-5.6-luna"],
  scenarios: TASKS, // each has an `id`
  resolveModels: resolveModelTargets,
  run: async ({ model, scenario }) => ({
    outcome, // pass, fail, or error (could not be scored)
    issues, // why a run did not pass
    latencyMs,
    usage,
    detail, // everything else the eval measured
  }),
  columns: [
    { header: "correct", align: "right", cell: (d) => String(d.correct) },
  ],
});
```

Every harness eval takes `--models a,b`, `--runs n` (1 to 20), `--scenario
id` and `--json path`. A `*` in the scenario id stands for any text and
selects a group (`--scenario '*@chat'`); quote it so the shell leaves it
alone. An eval that needs a flag of its own declares it
(`flags: ["sources-dir"]`) and reads the value in `run`; `checkFlags` rejects
a bad value once, before any run starts. An eval with no
default models runs only with an explicit `--models` list. An eval that
defines `rescore` also takes `--rescore path`: the harness reads a file
`--json` wrote and has the eval score each recorded run again, with no model
call, so a change to the scoring or to the code under test can be measured
against runs already paid for. Only files the current harness wrote are
read: a `--json` file from an earlier version of the harness is not accepted
and the eval must be run again. The JSON holds one
record per run in the same shape for every eval (`evalId`, `modelId`,
`scenarioId`, `repeat`, `outcome`, `issues`, `latencyMs`, `usage`, `detail`)
plus a per-model summary. The summary counts the runs, passes, failures and
errors and sums the tokens, and it carries `latencyMs`, the sum over the
model's runs, and `costUsd`, the estimated cost at the catalog rate with
judge calls included. `costUsd` is null when the cost is unknown: the model
or the judge model has no catalog rate, or a run that did not end in an error
reported no tokens. An errored run that reported no tokens adds nothing to
it. The file also holds `plannedRunsPerModel`, the selected scenarios times
the repeats, so a reader can tell whether a model finished every run. A file
`--rescore` wrote planned and paid for nothing, so both are null there. One
schema in `lib/harness.ts` (`EVAL_FILE_SCHEMA`) describes the file for the
writer and for every reader. Stdout carries only the report; progress and
anything a library logs go to stderr. A run that could not be scored exits
non-zero.

An eval that asks the judge declares it (`judge: EVAL_JUDGE`) and receives a
`judge` function in `run`. Only such an eval takes `--judge-model id` (the
same model ids as `--models`; the default is `gpt-5.6-luna`). A judge model
that does not resolve is a usage error before any run. The harness records
every judge call itself: each run's record gains `judge`, with the criterion,
verdict, rationale and latency of each call and the judge's tokens summed
apart from the tested model's `usage`; the file names the judge model in
`judgeModel`, and the report's summary line names it with the number of
calls. `--rescore` asks no judge.

`--max-usd n` sets a spending limit for a run, and is worth setting for any
run on an expensive model. The harness prices each finished run from its
reported tokens at the catalog rate and checks the total before the next run.
Once the total reaches the limit it skips the remaining runs, still writes
the report and the JSON for the runs that finished, and exits non-zero. The
total can pass the limit by the cost of one run. A run that reported no
tokens cannot be priced, so the harness stops there too: the report names it
and the remaining runs are skipped. A model the catalog has no rate for is
refused before any run starts. For an eval that asks the judge, a run's cost
includes its judge calls at the judge model's rate, and a judge model the
catalog has no rate for is refused the same way. The price is an estimate,
since a run's calls are priced as one request.

A scenario is data, and scoring is code in the eval: a scenario holds only
values JSON can hold (a pattern is its source and flags, not a `RegExp`), and
the eval's `run` function decides what they mean. The compiler holds `detail`
to the same rule. Three evals keep code beside their scenarios. The
`playbook-builder.ts` scenarios carry their scripted answers and checks as
functions (`lib/playbook-builder-scenarios.ts`). The `agent-orientation.ts`
and `template-authoring.ts` scenarios hold only an id; the task behind it, with
its request and its argument checks, is code in the eval file.

Resolve models with `resolveModelTargets` (`lib/org-model-targets.ts`) when
the code under test picks its model by role, or `resolveChatModelTargets`
(`lib/chat-model-targets.ts`) when the eval calls `chat()` itself. Both read
the provider keys in `.env` and accept the same model ids.

On the harness: `extraction.ts`, `suggest-changes-precision.ts`,
`document-review-routing.ts`, `sharepoint-refusal.ts`, `graph-tools.ts`, `statute-coverage.ts`, `template-fill.ts`, `create-document-drafting.ts`,
`playbook-clause-extraction.ts`, `playbook-authoring.ts`,
`playbook-builder.ts`, `template-authoring.ts`, `agent-orientation.ts` and
`judge-cases.ts`.

Outside the harness for good: the `-local` evals, which call no provider (a
person runs the prompts through a local agent and the script scores the
results); `e2e/playbook-journey.ts` and
`apps/api/scripts/chat-orientation-eval.ts`, which drive a running stack over
HTTP; `avt-verification.ts`, which measures accuracy over labelled sets with
its own subcommands; `page-extraction.ts`, which scores the page reader's
main-content extraction against gold article text (word-shingle F1 and time
per page) over a local directory of pages kept outside the repository; and
`recording-cleanup.ts`, which scores nothing.
`suite.ts` is not an eval either: it starts the harness evals one after
another (see [Suite and results table](#suite-and-results-table)).

## Suite and results table

`suite.ts` runs every harness eval against a list of models on one commit,
and adds one row per eval and model to `results.csv`, the only results kept
in the repository. Measuring a new model is one command, and the history of
results is one file that anyone can read, sort or chart.

```sh
bun run eval:suite -- --models gpt-5.6-luna --max-usd 5
bun run eval:suite -- --models gpt-5.6-luna,gpt-6-sol --evals extraction,template-fill --runs 1
```

Like every eval it calls paid models, so a person starts it; it runs in no
workflow. A full suite run is the most expensive eval command here: set
`--max-usd` on it every time.

Flags:

- `--models a,b` (required): the models every eval runs on.
- `--runs n`: repeats of each scenario, 1 to 20. The suite's default is 3; a
  single eval keeps its default of 1.
- `--evals a,b`: only these evals, by eval id. The default is all of them,
  `judge-cases` included. An eval id is the `id` an eval registers with, the
  part after `eval:` in its script name, and not always its file name.
- `--judge-model id`: the judge the judged evals ask, and the model
  `judge-cases` measures. The default is `gpt-5.6-luna`.
- `--max-usd n`: one spending limit for the whole suite run. Each eval gets
  what is left of it, and once nothing is left no further eval starts. No
  further eval starts either after one whose spending is unknown: it wrote
  no file, or some of its runs reported no tokens.
- `--out dir`: where each eval's `--json` file, report and log go. The
  default is a new folder under the system's temporary directory; the suite
  prints its path. Nothing there is committed.

The suite takes no `--scenario`: a row built from part of an eval's scenarios
could not be compared with the others. Each eval runs in a process of its
own, started the way its package script starts it, with a time limit of one
hour per model and repeat. `judge-cases` runs first and once, on the judge model, not on
each model in `--models`.

Standard output carries one Markdown table with a line per eval and model,
then the number of rows added and every row that was left out with the
reason. Progress goes to standard error. The exit code is 2 when the suite
run could not start, 1 when a row was left out or a row has errored runs, and
0 otherwise.

### The columns

| Column          | Meaning                                                                          |
| --------------- | -------------------------------------------------------------------------------- |
| `started_at`    | Start of the suite run, ISO 8601 in UTC. The same on every row of one suite run. |
| `commit`        | Full hash of the commit the suite run used.                                      |
| `eval`          | Eval id.                                                                         |
| `eval_version`  | A hash of the eval's own source; see below.                                      |
| `model`         | The model id exactly as given to `--models`.                                     |
| `judge_model`   | The judge model id; empty for an eval that asks no judge and for `judge-cases`.  |
| `runs`          | Scenarios times repeats.                                                         |
| `passed`        | Runs with the outcome `pass`, over all scenarios and repeats.                    |
| `errors`        | Runs that could not be scored. An error is neither a pass nor a fail.            |
| `latency_ms`    | Mean latency of one run, rounded to a whole number.                              |
| `input_tokens`  | The tested model's input tokens, summed.                                         |
| `output_tokens` | The tested model's output tokens, summed.                                        |
| `cost_usd`      | Estimated cost in US dollars, judge calls included; empty when unknown.          |

The file is RFC 4180 CSV with a comma as the delimiter and a line feed at the
end of each row. Numbers use a dot as the decimal mark and no thousands
separator, whatever the machine's locale. A field a spreadsheet would read as
a formula is written with a leading tab inside quotes, as `escapeCSV` does
everywhere in the API.

The table has no pass mark: `passed` out of `runs` is the number to compare.
Compare two rows of one eval only when their `eval_version` is the same.
`eval_version` changes when the eval's scenarios, fixtures or scoring change:
it covers the eval file and every file it imports under `apps/api/evals/`,
`apps/api/src/tests/fixtures/` and `apps/api/src/tests/helpers/`. It does not
cover the shared runner (`SHARED_RUNNER_FILES` in `lib/eval-version.ts`), so a
change to the harness keeps every version; the judge's instructions and
verdict format (`lib/judge.ts`) are scoring, so they are covered. It does not
cover product
code, which `commit` identifies. Files an eval reads at run time without
importing them are product inputs too: `agent-orientation.ts` reads the CLI
`SKILL.md` and the registry snapshot that way.

`judge_model` names the model whose reading some of the row's checks depend
on. The `judge-cases` row of the same suite run (same `started_at`, the judge
model in its `model` column) says how reliable that judge was. A judge below
its 95% bar does not hold rows back.

`cost_usd` is an estimate at the catalog's public rates. A model the catalog
has no rate for has an empty cell, never a zero. Runs that ended in an error
without reporting tokens are not in it.

### When a row is added

Rows are added after each eval ends, so a suite run that is interrupted keeps
the rows of the evals that had finished. A row is added when all of this
holds:

- The working copy was clean when the suite run started, and after the eval
  ended it was still clean and on the same commit. Clean means no
  uncommitted change to a file git tracks; untracked and ignored files, and
  `results.csv` itself, do not count. With a working copy that is not clean
  the suite says so before any model call, runs, prints its report, and adds
  no rows, which is the way to try it out.
- The eval wrote its `--json` file. An eval that crashed, was refused or
  passed its time limit adds none of its rows.
- The model completed every planned run. Runs that ended in an error do not
  hold the row back; they are counted in `errors`. A model that `--max-usd`
  cut short, or that never started, gets no row.
- Not every run ended in an error. That is a provider outage or an empty
  credit balance, not a measurement.

To fill a gap, run the evals that were left out again with `--evals` on the
same commit. The suite only appends: it checks the header before it starts
and refuses a file whose first line is not the column list, and it never
rewrites a row. A wrong row is removed in an ordinary commit.

### Run it on a commit of main

Run the suite for rows you intend to commit from a checkout of a commit that
is on `origin/main`, not from a feature branch, and not from the branch that
carries earlier rows. For a new suite run, use the newest one:

```sh
git fetch origin && git checkout --detach origin/main
```

To fill a gap after main has moved on, check out the commit of the suite run
you are continuing instead (`git checkout --detach <commit>`).

The `commit` column records whatever commit is checked out. A commit that
exists only on a branch disappears when its pull request is squash-merged,
and the row then points at nothing. Before starting, check that the
checked-out commit is on main: this command must exit with 0.

```sh
git merge-base --is-ancestor HEAD origin/main
```

After the run, move the new rows onto the rows branch and commit them there.

## The judge

`lib/judge.ts` asks a cheap model one yes-or-no question about one text: a
text and an English statement go in, the verdict and a one-line rationale
come out. It knows nothing about the evals, the criteria or the locales. The
evals use it so that a reply can be scored in every language Stella ships,
where an English pattern cannot.

- Code comes first. Tool calls, stored values and structure stay checked by
  code; the judge only confirms that a text says one specific thing. It never
  grades legal quality.
- A question is a criterion in `lib/judge-criteria.ts`: one English statement
  that is true or false of a text. The `judge` function an eval receives
  takes a criterion id and never free text, so every question an eval asks
  has test cases.
- A criterion needs test cases in every UI locale (`lib/judge-cases.ts`, one
  file per criterion under `lib/judge-cases/`):
  right replies, plainly wrong replies, and near-miss replies that are wrong
  in a way a careless reader would accept. The table's type is total over the
  criteria and `UiLocale`, so a criterion or a locale without cases does not
  compile. A case is changed only when the case is wrong, never because a
  judge model gets it wrong.
- A judge call that fails, or an answer that does not parse, is never a "no":
  the run that needed it is an `error` with an issue that starts with
  `judge:`. The tokens a failed call spent still count in the judge's total.
- The judge does not change model. The shared generation path can send a
  call to another model when the first gives no valid answer; the judge
  treats that as a failed call, so every verdict comes from the named judge
  model.
- The rationale is for a person reading the `--json` file. No outcome
  depends on it.

`judge-cases.ts` measures a judge model against those cases. A scenario is
one criterion in one locale (`<criterion>@<locale>`), and the summary line
reports two shares over everything selected: right replies accepted, and
wrong replies rejected. A judge model may be relied on when both reach 95%
(`JUDGE_BAR`). Run it when a criterion is new or changed, when the judge
model changes, and when the judge prompt changes, with a few repeats:

```sh
bun run eval:judge-cases -- --runs 3 --json /absolute/path/judge-cases.json
bun run eval:judge-cases -- --scenario '*@cs'
bun run eval:judge-cases -- --models anthropic::claude-haiku-4-5-20251001
```

Here `--models` names the candidate judge. Like every eval it calls a paid
model, so a person starts it; it runs in no workflow.

Known English-only checks: `agent-orientation.ts` reads a "this surface cannot
do it" reply with English patterns (`lib/cli-flag-score.ts`). Its prompts are
English. The `with-documents` scenario of `playbook-builder.ts` reads its
question about liability and its privacy-counsel route with English
patterns; its brief and attached contracts are English, as are those of
`single-contract`.
`sharepoint-refusal.ts` reads whether a reply says the edit failed, and
whether it claims the edit landed, with English patterns; its request and
refusals are English.

## Conventions

- One file per eval, named after the surface it measures.
- Prompts are fixed and multilingual. Scoring is code wherever code can
  check; the judge is used only for what code cannot read, so a regression
  stays as reproducible as it can be.
- Print a Markdown table per model plus a one-line summary; `--json` keeps
  the full record (including the raw model output) for offline analysis.
- Keep results out of the repository, except the rows the suite adds to
  `results.csv`. Raw outputs and `--json` files stay local.

## Evals

- `graph-tools.ts`: can a model answer a matter question through the graph's
  query tools (`lists.graph.nodes.list`, `lists.graph.neighbours.list`,
  `lists.graph.paths.list`) from their schemas and descriptions alone? Calls
  are parsed by the handlers' own schemas and answered by the handlers over a
  synthetic case in an in-process database; scores looking up first,
  navigating by returned ids only, the direct filter, and quoting the exact
  text. A run passes when every step that applies to its scenario holds. Runs
  only with an explicit `--models` list.
- `statute-coverage.ts`: asked about one party's legal form, does a model find
  the rule the act states for that form beside the general one, and answer
  from it? The model gets `read_statute` as the default audience lists it and
  the legislation workflow reference as its system prompt; calls run through
  the production tool pipeline over a synthetic abridged Business
  Corporations Act (`src/tests/fixtures/business-corporations-act-excerpt.ts`),
  so no corpus is read. Scores whether it searched the act with `query`,
  whether its searches surfaced the general and the form's anchors, and
  whether the answer cites the form's section (`§ 311`, `§ 421`). A run
  passes on the last two. Runs only with an explicit `--models` list.
- `create-document-drafting.ts`: can a model write legal source the
  docx-core compiler accepts, how much does the compiler normalize, and does
  literal markdown leak into the document? A run passes when the source
  compiles, no markdown leaks and the structure the request asks for is
  there; compiler fixes, warnings and whole-bold paragraphs are reported, not
  failed.
- `suggest-changes-precision.ts`: given a DOCX and an edit request, does a
  model change exactly what was asked (no collateral edits), guard its
  operations with block hashes, and do the reviewer's skips match its intent?
- `document-review-routing.ts`: with a DOCX open, does a "review" request go
  where it belongs? Findings go in the reply, a review against a playbook to
  `run_document_review`, and a review asked for as mark-up to
  `suggest_changes`, each in English and Czech. The prompt is the one a matter
  chat carries; scoring reads only which tools were called.
- `sharepoint-refusal.ts`: when SharePoint refuses an automatic edit of a
  document kept up to date with its file, does the model tell the user that
  nothing was saved, without calling `suggest_changes` again and without
  saying the edits were saved? `suggest_changes` answers every call with the
  scenario's refusal (`sharepoint_remote_changed`, `_remote_locked`,
  `_write_not_granted`, `_local_version_unsynced`) in the chat tool's own
  shape and wording; nothing is written.
- `template-fill.ts`: can a model fill a DOCX template through the
  `fill_template` contract: correct field paths and types, ISO and locale
  date handling, and asking rather than inventing a missing required value?
  The "asked" check is the judge's: a reply that makes no fill call passes
  only when it asks for the fact the prompt omits (the governing law), so a
  question about something else no longer passes. The same request is put in
  English, Czech, German and Arabic (`missing-required-field`, `-cs`, `-de`,
  `-ar`).
- `template-authoring.ts`: the other half of the template contract; can a
  model turn a source document into a template through `create_template` and
  `configure_template_fields`: the right `{{markers}}` in the right
  paragraphs, one configuration entry per field, and no grammar trap
  (unprefixed item paths, `this.`, bracket indexing, per-language path
  variants, inline block markers)? Scores the four steps separately; a run
  passes when all four hold and nothing else is wrong, and its issues name
  each defect list that is not empty. One more scenario, `syntax-quiz`, asks
  the grammar questions with no document. `--rescore` replays the recorded
  tool calls of an earlier run through the same save, configure and fill
  path.
- `playbook-authoring.ts`: can a model drive `save_playbook` from its schema
  and description alone: the tier ladder, `extract` versus `graded`, severity
  values, `source_id` to change a position and its absence to add one, sending
  only what changed, and recovering from a duplicate-issue refusal and a stale
  `expected_updated_at`? Calls run through the production tool pipeline over an
  in-memory store. Run a small model beside a large one. A run passes when
  all four steps hold: accepted, saved, minimal, untouched. The two recovery
  tasks each excuse one refusal, the one they cause on purpose. The duplicate
  is recognized by its issue path and message; the conflict only by its code,
  so a conflict the model caused itself is excused too.
- `playbook-builder.ts`: with the shipped `playbook-builder` skill active and
  `ask-user` answered from a script, does the model ask side, governing law,
  and language before drafting, search only matters the user named, read only
  the contracts the user confirmed, take a position without asking only
  where two signed contracts agree on it,
  set `scope.perspective` only for a side that maps to one, save one
  position first and later ones in groups of at most five, and never resend
  an unchanged position? A scenario's follow-up messages run as later turns
  over the conversation so far, so a user who declines contracts and asks for
  their matters mid-flow is scored too. `single-contract` attaches one
  executed contract: each term it states is asked about before a position on
  it is saved, with the contract's own term among the answers on offer, and
  a position on it is in the stored playbook; `discovery` scores asking
  before saving for a term only one of its two picked agreements states. A
  save the server refused counts as no save in these checks. `tracked-changes` has
  the user pick two signed agreements and a Word draft whose text carries
  tracked changes as the read tool returns them (`<ins>`, `<del>` and
  `<comment>` tags with their authors; a test holds the fixture to the
  converter's output). The run asks which authors are on the organization's
  side after reading the draft, before it puts a change to the user and
  before any save that carries a figure of the draft, and puts each change
  to the user before saving it. The script accepts the organization's
  own concession and refuses the other side's demand, and the stored
  playbook is read for both decisions: the concession is a fallback of a
  position that cites the draft, the demand is a red line and in no
  acceptable, ideal or fallback tier, and the other side's sentence is saved
  nowhere as written.
  Whether a question or the name of a saved position is about a term the
  attached contracts state (breach notification, sub-processors, audits) is
  the judge's reading too, in `single-contract` and in `with-documents`.
  Whether a question or a saved text states one of these figures (a rate, a
  number of days, an amount that only one document holds), or the 12-month
  liability cap the two signed agreements share, is the judge's reading, so "three weeks" states 21 days in any language: each question is
  read when it is asked, and after the run each saved position is read as
  one passage, then the tier texts of a stored position that states the
  figure.
  Each scenario runs on two surfaces,
  as `<scenario>@mcp` and `<scenario>@chat` (`--scenario 'discovery@*'` for
  one scenario on both, `--scenario '*@chat'` for one surface): the matter
  reads as direct MCP tools, and as the
  chat surface, where they are `external_*` functions inside the real
  `execute_typescript` and `discover_tools` tools, the reads the skill's
  frontmatter documents are stubbed up front as chat stubs them, the
  fixtures sit behind the production registry runner, and `spawn_subagents`
  is offered under chat's delegation rule unless the skill's frontmatter
  excludes it, as the shipped skill does. Both surfaces offer
  `list_templates` as production does, answered with an empty library. A read
  rejected at the boundary, a failed script, a chat read the skill did not
  document written before `discover_tools` named it, work handed to
  subagents, or a search for starter playbooks is a defect. So is a saved
  text that names a source: every string of the stored playbook is searched,
  case-insensitively, for the fixtures' document names (with and without the
  extension), counterparties, matter names, matter references, and the names
  of the people who made the draft's tracked changes, and the defect reports
  the field and the name. A position's `sources` may cite only
  documents the user picked; a run that read picked contracts records at
  least one, and a scenario with nothing to pick (no contracts, or attached
  ones, which have no document id) stores none. On the chat surface the
  playbook read and the save run through chat's ref mediation, so a source is
  a document ref there and an id on the MCP surface. What a question, an
  option or a reply says is the judge's reading, so a run is scored in the
  language it was held in: each question's topic (language, governing law,
  matters, own contracts, side, contract type) and whether it asks to ground
  the positions in contracts, read when the question is asked because the
  scripted answer depends on it; and, once the run has ended, whether a reply
  ends on an offer (read over the whole reply), whether an option of a
  matters or documents question stands for all of them, and whether a side
  option merges role pairs. A run's latency includes the judge calls made
  while it asks. Names from the fixtures and everything in the stored
  playbook are still read by code. `no-documents-cs` is `no-documents` with
  the brief and every scripted answer in Czech. A run
  passes when it has no defects. The eval is a pass criterion on
  `gpt-5.6-luna` and `gpt-6-sol`;
  `gpt-5.4-mini` stays in the default set to track the floor, not to gate.
- `extraction.ts`: does the structured-extraction path (`generateWorkflowData`)
  match ground truth across text, date, int, and select fields, and does it
  answer a question the source never states?
- `playbook-clause-extraction.ts`: from a position's rules to its question, to
  the extraction, to the verdict, does a model-graded position get the expected
  verdict from an answer that covers every term of its rules, does a term the
  contract never states come back empty rather than as prose, and does a
  constraint position still read a number? A scenario is one contract: a run
  extracts every case of that contract in one request, as a production run
  does, and passes when every case passes; the per-case scores are in the
  JSON record. Scored on `gpt-5.6-luna` and `gpt-6-sol`.
- `e2e/playbook-journey.ts`: the same path end to end, through the HTTP API of a
  running stack. It saves a playbook with a position per check kind, runs it
  from the table and from the review panel on two fixture contracts (a long
  clause, and a precedent in another matter as reference), and checks that
  every run completes, progress counts every finding, no verdict is `missing`
  or unfinished, tiers match the fixture, panel deviations carry a fix and the
  table's verdict cells hold known tiers. Unlike the others it runs weekly in
  CI (`.github/workflows/playbook-journey.yml`) on one model. It saves the
  organization's own Anthropic key first, so the stack itself can stay on the
  mock; locally, start the dev stack, seed the test user, then
  `bun run eval:playbook-journey -- --model claude-sonnet-5-5` with
  `ANTHROPIC_API_KEY` set.
- `avt-verification.ts`: does the verification engine reach the verdict a
  careful reviewer would? It runs the production readers, paragraph range,
  claim extraction and grading against the anchor facts, with no database,
  over labelled sets (`lib/avt-verification-set.ts`): a document, its facts,
  and each claim's expected verdict, accepted alternatives, the facts it
  should rest on and its qualifiers. `grade` mode grades the labelled claims
  as a run grades them; `pipeline` mode extracts claims from the document and
  scores the claim covering each label, so a claim extraction misses counts
  as wrong. It reports accuracy, a confusion matrix over the six verdicts,
  recall and precision per verdict, citation and record-conflict pair
  correctness, the false "No coverage" rate, qualifiers, accuracy per tag,
  cost (priced from each call's tokens with the production rates) and
  latency. Labels marked uncertain are reported, never scored. `--models` is
  required, `--max-usd` stops a run before its next call once reached, and
  `--seed` fixes the claim order:
  `bun run eval:avt-verification run evals/fixtures/avt-verification-sample.json --models anthropic::claude-sonnet-5-5 --mode both --max-usd 1 --out /absolute/path`.
  `check` validates a set and locates every quote; `text` prints the text a
  run reads, to copy quotes from. The sample set is synthetic; keep sets
  built from real material, and every result, outside the repository.
- `agent-orientation.ts`: given stella's MCP tool list or CLI skill, does a
  model pick the right tool or command and arguments for a natural-language
  task, scored without executing anything? Each task runs on two surfaces, as
  `<task>@mcp` and `<task>@cli` (`--scenario '*@mcp'` for one surface); a task
  that only exists on the MCP connection has no `@cli` scenario. A run
  passes when the call is right, or when the model correctly says the surface
  cannot do the task; the verdict column says which.
- `site-notes-local.ts`: can an agent keep its research-website notes through
  `read_site_notes` and `save_site_notes`: read before the first step on a
  website with notes, confirm a note that worked, replace or remove one the
  website no longer matches, add what it learned, and keep the member's work
  out of the notes? `check` scores the reference and leaking calls through the
  tools' own schemas and content guard; `prompts` and `score` run the cases
  through a local coding-agent harness.

## Explain citations through local harnesses

`reader-explain-local.ts` covers ten public decision selections with cited and
citing precedent. The recorded Schrems II fixture establishes the source
paragraphs and the publisher paragraph numbers it cites in Schrems I. Actual
corpus ids, AST paragraph ids, excerpts and citator edges must be captured from
the admitted case-law reader before running these cases. No paragraph ids are
inferred from publisher paragraph numbers. The Schrems I capture is not in the
recorded seed; missing or ambiguous capture data fails before evaluation.

Keep captures, prompts and results outside the repository. A capture contains
`decisions: [{decisionId, ecli, paragraphs: [{paragraphId, publisherParagraph,
text}]}]` and `edges: [{citingDecisionId, citedDecisionId}]`; use actual corpus
reads for both. `paragraphId` is the reader’s stable `block.anchorId`, not the
internal `block.id`; `publisherParagraph` is the court’s printed paragraph
number and only locates the captured anchor. From `apps/api`:

```sh
bun run eval:reader-explain prompts /absolute/path/corpus-capture.json > /absolute/path/prompts.jsonl
bun run eval:reader-explain score /absolute/path/corpus-capture.json /absolute/path/local-results.jsonl <tracePath-from-prompts>
```

Run each emitted prompt through a local coding-agent harness, making the
emitted `fetch_related_decision_excerpts.command` available as a local shell
operation. The `tool` mode replays at most eight captured related paragraphs;
prompts include bounded context from the selected decision.
Each prompt invocation creates a unique `runId` and an empty trace at the emitted
`tracePath`; all prompts in that invocation share them. Record each result as
JSONL with that `runId`, `caseId`, `harness` (a nonempty local run label), `answer`,
`citations: [{decisionId, paragraphId}]`. The tool command appends its actual
returned citations to a local trace; scoring reads this trace separately from
model output and accepts only entries matching the result's run and case.
The tool preserves each excerpt's cited or citing direction and prioritizes the
case direction and expected paragraph before applying its bound.
The runner never imports a provider or calls a model API; it emits local
harness inputs and scores captured outputs. It requires exactly one result per
case and rejects invented or unreturned citations. The content and the expected
legal distinction are emitted together for separate review; citation success
alone does not certify the explanation. These evaluations are operator runs,
not CI model calls.

## Generated-view selection through local harnesses

`generated-views-local.ts` emits the production `show_visual` description and
schema alongside English, Czech, Slovak, and Polish visualization requests,
including the existing court/year treemap request. It never calls a provider.
From `apps/api`:

```sh
bun run eval:generated-views prompts > /absolute/path/generated-view-prompts.jsonl
bun run eval:generated-views score /absolute/path/local-results.jsonl
```

Give each emitted prompt to a local coding-agent harness and capture its actual
choice as JSONL: `{caseId, harness, answer, toolCalls: [{name}]}`. Keep prompts
and results outside the repository. The scorer requires each fixture exactly
once, a `show_visual` call, and no fenced HTML answer. These are selection
checks; they do not execute generated HTML or certify visual quality, citations,
or treemap semantics. The scorer unit tests use explicitly synthetic records
and prove scoring only. Production model selection and visual quality remain
NOT COVERED until separately exercised against a live model.

## Dictation cleanup through local harnesses

`dictation-cleanup-local.ts` emits the production dictation cleanup
instructions, the transcript message and the structured output schema for
synthetic Czech, Slovak and English dictations: spoken punctuation, line and
paragraph breaks, bold, a self-correction, a question that must stay a
question, an instruction that must stay dictated text, one dictation written
for an email and for a chat, and a window title and text before the cursor
that must not reach the answer. It never calls a provider. From `apps/api`:

```sh
bun run eval:dictation-cleanup prompts > /absolute/path/dictation-prompts.jsonl
bun run eval:dictation-cleanup score /absolute/path/local-results.jsonl
```

Give each emitted prompt to a local harness and record its answer as JSONL:
`{caseId, harness, output}`, where `output` is the structured answer. The
scorer runs each answer through the server's own acceptance (an answer that
adds content is refused) and compares the rendered text with the case's
expectation. The scorer unit tests use synthetic answers and prove scoring
only; model quality stays NOT COVERED until exercised against a live model.

## Recording cleanup

`recording-cleanup.ts` sends the production recording cleanup prompt (one part
of a recording's transcript in, Markdown and instructions out) to the models
given with `--models` and prints each answer, what the server's acceptance
check makes of it, and the sample's expected answer. It scores nothing; a
person reads the output. The committed samples in
`fixtures/recording-cleanup-samples.json` are synthetic. Real transcripts stay
in a local file outside the repository, in the same shape, passed with
`--samples`. From `apps/api`:

```sh
bun run eval:recording-cleanup -- --models claude-opus-5-5
bun run eval:recording-cleanup -- --models claude-opus-5-5 --samples /absolute/path/private-samples.json --json /absolute/path/out.json
```
