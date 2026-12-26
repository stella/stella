$ErrorActionPreference = 'Stop'

$analyzerVersion = [version]'1.25.0'
$analyzer = Get-Module -ListAvailable -Name PSScriptAnalyzer |
    Where-Object { $_.Version -eq $analyzerVersion } |
    Select-Object -First 1
if (-not $analyzer) {
    Install-Module -Name PSScriptAnalyzer -RequiredVersion $analyzerVersion -Repository PSGallery -Scope CurrentUser -Force -ErrorAction Stop
}
Import-Module -Name PSScriptAnalyzer -RequiredVersion $analyzerVersion -Force -ErrorAction Stop

$scriptPathOutput = [string]::Concat(@(& git ls-files -z -- '*.ps1'))
if ($LASTEXITCODE -ne 0) {
    throw 'Could not list tracked PowerShell scripts with git ls-files.'
}
$scriptPaths = @(
    $scriptPathOutput.Split([char]0, [System.StringSplitOptions]::RemoveEmptyEntries)
)
if ($scriptPaths.Count -eq 0) {
    throw 'No tracked PowerShell scripts were found.'
}

$findings = @(
    foreach ($scriptPath in $scriptPaths) {
        $literalPath = [System.Management.Automation.WildcardPattern]::Escape($scriptPath)
        Invoke-ScriptAnalyzer -Path $literalPath -Severity @('ParseError', 'Warning', 'Error') -ErrorAction Stop
    }
)
if ($findings.Count -gt 0) {
    foreach ($finding in $findings) {
        [Console]::Error.WriteLine(
            '{0}:{1}: {2}: {3}',
            $finding.ScriptName,
            $finding.Line,
            $finding.RuleName,
            $finding.Message
        )
    }
    throw "PSScriptAnalyzer found $($findings.Count) warning or error(s)."
}
Write-Output "PSScriptAnalyzer $analyzerVersion passed on $($scriptPaths.Count) tracked PowerShell scripts."

bun test packages/scripts/src/dev-runner.test.ts packages/scripts/src/process-shutdown.test.ts packages/scripts/src/process-memory.test.ts packages/scripts/src/windows-process-ownership.test.ts packages/scripts/src/process-spawn.test.ts scripts/ci-install.test.ts
