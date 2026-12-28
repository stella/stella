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
        Invoke-ScriptAnalyzer -Path $literalPath -Severity @('ParseError', 'Warning', 'Error') -ErrorAction Stop |
            Select-Object ScriptName, Line, RuleName, Severity, Message
    }
)
ConvertTo-Json -InputObject $findings -Depth 4 -Compress
