bun test packages/portable-path/src/index.test.ts apps/api/scripts/lib/compiler-input-stamp.test.ts packages/scripts/src/result-consumption.test.ts packages/scripts/src/browser-runtime-safety.test.ts packages/scripts/src/dev-runner.test.ts packages/scripts/src/process-shutdown.test.ts packages/scripts/src/process-memory.test.ts packages/scripts/src/windows-process-ownership.test.ts packages/scripts/src/process-spawn.test.ts scripts/ci-install.test.ts packages/agent-engine/src/harness/windows-process-job.test.ts packages/agent-engine/src/harness/codex/permissions-in-effect.test.ts packages/agent-engine/src/harness/codex/permissions-in-effect.real.test.ts
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# The permissions a Codex turn is held to, with folders as Windows names them.
bun test packages/agent-engine/src/harness/codex/adapter.test.ts --test-name-pattern "the permissions Codex runs a session at|profile before sending a prompt"
exit $LASTEXITCODE
