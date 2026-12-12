# @stll/test-policy

Stella's property tests and Tear models share a deterministic seed. The API
test planner also reads the property markers here. Importing the package does
not configure the test runner or read the environment.

- Pass the environment to `seedForRun`. A run factor above one enables fresh
  draws unless a seed is pinned.
- Call `replayForSeed` with the effective seed. A stored regression with a
  different seed ignores the environment's counterexample path.
- Run `bun ../../scripts/run-tear.ts` in a workspace with Tear installed. Optional
  model paths precede the shared seed and trial count. The command forwards
  the test process's exit status.

## License

Apache-2.0
