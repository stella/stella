# Running a model eval and recording its runs

Generated from `scripts/ownership/eval-harness.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                   | Owner                           | Enforcement | Summary                                                                                                                                                                                                                                   |
| ------------------------------------------------------------ | ------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eval-harness` — Running a model eval and recording its runs | `apps/api/evals/lib/harness.ts` | none        | The harness owns the eval command line, the loop over models, scenarios and repeats, the run record, the report and the exit code. An eval supplies scenarios and scoring; apps/api/evals/README.md lists the evals that stay outside it. |
