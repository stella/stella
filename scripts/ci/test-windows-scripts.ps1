bun test packages/portable-path/src/index.test.ts packages/concurrency/src/remove-folder.test.ts apps/api/scripts/lib/compiler-input-stamp.test.ts packages/scripts/src/result-consumption.test.ts packages/scripts/src/browser-runtime-safety.test.ts packages/scripts/src/dev-runner.test.ts packages/scripts/src/process-shutdown.test.ts packages/scripts/src/process-memory.test.ts packages/scripts/src/windows-process-ownership.test.ts packages/scripts/src/process-spawn.test.ts scripts/ci-install.test.ts packages/agent-engine/src/harness/windows-process-job.test.ts packages/agent-engine/src/harness/approval-paths.test.ts packages/agent-engine/src/harness/skill-redaction.test.ts packages/agent-engine/src/harness/codex/permissions-in-effect.test.ts packages/agent-engine/src/harness/codex/permissions-in-effect.real.test.ts packages/agent-engine/src/harness/claude-code/adapter.test.ts packages/agent-engine/src/harness/acp/adapter.test.ts packages/agent-engine/src/harness/acp/state-dir.test.ts
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# The permissions a Codex turn is held to, with folders as Windows names them.
# Bun passes a name that matches no test, so the report has to show one ran.
$temporary = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$report = Join-Path $temporary 'codex-permissions.xml'
foreach ($name in 'the permissions Codex runs a session at', 'profile before sending a prompt') {
    Remove-Item -LiteralPath $report -ErrorAction SilentlyContinue
    bun test packages/agent-engine/src/harness/codex/adapter.test.ts --test-name-pattern $name --reporter=junit --reporter-outfile=$report
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $suites = ([xml](Get-Content -Raw -LiteralPath $report)).testsuites
    $ran = [int]$suites.tests - [int]$suites.skipped
    Write-Output "$ran tests ran: $name"
    if ($ran -lt 1) { exit 1 }
}
exit 0
