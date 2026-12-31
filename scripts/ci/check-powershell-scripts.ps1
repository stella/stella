$ErrorActionPreference = 'Stop'

$analyzerVersion = [version]'1.25.0'
$analyzer = Get-Module -ListAvailable -Name PSScriptAnalyzer |
    Where-Object { $_.Version -eq $analyzerVersion } |
    Select-Object -First 1
if (-not $analyzer) {
    Install-Module -Name PSScriptAnalyzer -RequiredVersion $analyzerVersion -Repository PSGallery -Scope CurrentUser -Force -ErrorAction Stop
}
Import-Module -Name PSScriptAnalyzer -RequiredVersion $analyzerVersion -Force -ErrorAction Stop

# Native command capture can split stdout at newlines before the NUL separators
# are read, corrupting Git paths that contain a newline. Read git's raw stream.
$gitProcess = [System.Diagnostics.Process]::new()
try {
    $gitProcess.StartInfo.FileName = 'git'
    $gitProcess.StartInfo.UseShellExecute = $false
    $gitProcess.StartInfo.RedirectStandardOutput = $true
    foreach ($argument in @('ls-files', '-z', '--', '*.ps1')) {
        [void]$gitProcess.StartInfo.ArgumentList.Add($argument)
    }
    if (-not $gitProcess.Start()) {
        throw 'Could not start git ls-files.'
    }
    $scriptPathOutput = $gitProcess.StandardOutput.ReadToEnd()
    $gitProcess.WaitForExit()
    if ($gitProcess.ExitCode -ne 0) {
        throw 'Could not list tracked PowerShell scripts with git ls-files.'
    }
}
finally {
    $gitProcess.Dispose()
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
            # The record names only the file, and JSON would write the severity as a number.
            Select-Object @{ Name = 'Path'; Expression = { $scriptPath } }, Line, RuleName, @{ Name = 'Severity'; Expression = { "$($_.Severity)" } }, Message
    }
)
ConvertTo-Json -InputObject $findings -Depth 4 -Compress
