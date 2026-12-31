# Runs the published install script in both Windows shells. Its downloads come
# from a local folder, so no release has to exist; nothing else is changed.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
# Progress goes to the log, not into what a function returns.
$InformationPreference = 'Continue'
$env:NO_COLOR = '1'
$temporary = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$work = Join-Path $temporary ('stella-installer-' + [guid]::NewGuid().ToString('N'))
$source = Join-Path $work 'source'
$version = '12.0.0'
$failures = [System.Collections.Generic.List[string]]::new()

function Check([string]$Name, [bool]$Passed) {
    Write-Information "  $(if ($Passed) { 'ok  ' } else { 'FAIL' })  $Name"
    if (-not $Passed) { $failures.Add("${shell}: $case`: $Name") }
}

function Get-StoredPath {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    try { [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } finally { $key.Dispose() }
}

function Publish-Release([string]$Content, [string]$Checksum) {
    $binary = Join-Path $source 'stella-windows-x64.exe'
    [System.IO.File]::WriteAllText($binary, $Content)
    if (-not $Checksum) { $Checksum = (Get-FileHash -Algorithm SHA256 $binary).Hash.ToLowerInvariant() }
    [System.IO.File]::WriteAllText((Join-Path $source 'checksums.txt'), "$Checksum  stella-windows-x64.exe`n")
}

# Each home is new; 5.1 reads HOMEDRIVE and HOMEPATH, 7 USERPROFILE.
function Invoke-Installer([string]$HomeDir) {
    $env:USERPROFILE = $HomeDir
    $env:HOMEDRIVE = $HomeDir.Substring(0, 2)
    $env:HOMEPATH = $HomeDir.Substring(2)
    # The documented command pipes the script into the shell.
    $output = & $shell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content -Raw -LiteralPath '$installer' | Invoke-Expression" 2>&1
    $code = $LASTEXITCODE
    $text = ($output | ForEach-Object { "$_" }) -join "`n"
    Write-Information ($text -replace '(?m)^', '    | ')
    # Error views wrap at the console width.
    @{ Code = $code; Text = $text -replace '\x1b\[[0-9;]*m', '' -replace '[\s|]', '' }
}

function Test-Installed([string]$HomeDir, [string]$Content, $Result) {
    $bin = Join-Path $HomeDir '.local\bin'
    Check 'exit code is 0' ($Result.Code -eq 0)
    Check 'the folder holds only stella.exe' ((@(Get-ChildItem -Force $bin).Name -join ',') -eq 'stella.exe')
    $file = Join-Path $bin 'stella.exe'
    Check 'stella.exe is the released file' ((Test-Path $file) -and [System.IO.File]::ReadAllText($file) -ceq $Content)
    $stored = Get-StoredPath
    Check 'PATH has the folder once' (@($stored -split ';' | Where-Object { $_ -eq $bin }).Count -eq 1)
    Check 'PATH keeps its other entries' ($stored.EndsWith($pathBefore))
    # `stella update` reads the channel, `stella doctor` the path.
    $notes = Join-Path $HomeDir '.config\stella'
    foreach ($note in @{ 'install-channel' = 'native'; 'install-path' = $file }.GetEnumerator()) {
        $path = Join-Path $notes $note.Key
        Check "$($note.Key) is recorded" ((Test-Path $path) -and [System.IO.File]::ReadAllText($path) -ceq "$($note.Value)`n")
    }
}

$published = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot '../../apps/landing/public/install.ps1'))
$anchor = '$platform = [System.Runtime.InteropServices.RuntimeInformation]::OSDescription'
if (($published -split [regex]::Escape($anchor)).Count -ne 2) { throw 'install.ps1 no longer starts its work where the local source is added.' }
$localSource = @'
function Save-ReleaseAsset([string]$Url, [string]$Destination) {
    $name = switch ($Url) {
        'https://registry.npmjs.org/-/package/@stll%2fcli/dist-tags' { 'dist-tags.json' }
        'https://github.com/stella/stella/releases/download/cli-v12.0.0/stella-windows-x64.exe' { 'stella-windows-x64.exe' }
        'https://github.com/stella/stella/releases/download/cli-v12.0.0/checksums.txt' { 'checksums.txt' }
        default { throw "Unexpected download: $Url" }
    }
    Copy-Item -LiteralPath (Join-Path $env:STELLA_TEST_SOURCE $name) -Destination $Destination
}

'@

# These would lead the script out of its own home or to another version.
$cleared = 'XDG_CONFIG_HOME', 'STELLA_INSTALL_DIR', 'STELLA_VERSION', 'STELLA_NO_MODIFY_PATH'
$saved = @{}
foreach ($name in @('USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'STELLA_TEST_SOURCE') + $cleared) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$originalPath = Get-StoredPath
try {
    New-Item -ItemType Directory -Path $source | Out-Null
    foreach ($name in $cleared) { Remove-Item "Env:$name" -ErrorAction Ignore }
    $env:STELLA_TEST_SOURCE = $source
    $installer = Join-Path $work 'install.ps1'
    [System.IO.File]::WriteAllText($installer, $published.Replace($anchor, $localSource + $anchor))
    [System.IO.File]::WriteAllText((Join-Path $source 'dist-tags.json'), "{`"latest`":`"$version`"}")

    foreach ($shell in 'powershell', 'pwsh') {
        $homeDir = Join-Path $work "home-$shell"
        New-Item -ItemType Directory -Path $homeDir | Out-Null
        $bin = Join-Path $homeDir '.local\bin'
        $pathBefore = Get-StoredPath

        $case = 'first install'
        Write-Information "${shell}: $case"
        Publish-Release 'first release'
        Test-Installed $homeDir 'first release' (Invoke-Installer $homeDir)

        $case = 'install over an existing file'
        Write-Information "${shell}: $case"
        Publish-Release 'second release'
        Test-Installed $homeDir 'second release' (Invoke-Installer $homeDir)

        $case = 'wrong checksum'
        Write-Information "${shell}: $case"
        Publish-Release 'altered file' ('0' * 64)
        $result = Invoke-Installer $homeDir
        Check 'exit code is not 0' ($result.Code -ne 0)
        Check 'the message names the checksum' ($result.Text.Contains('Checksummismatch;installationrefused.'))
        Check 'the installed file stays' ([System.IO.File]::ReadAllText((Join-Path $bin 'stella.exe')) -ceq 'second release')
        Check 'no other file is left' ((@(Get-ChildItem -Force $bin).Name -join ',') -eq 'stella.exe')
    }
} finally {
    foreach ($name in $saved.Keys) {
        if ($null -eq $saved[$name]) { Remove-Item "Env:$name" -ErrorAction Ignore }
        else { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    }
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try { $key.SetValue('Path', $originalPath, [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $key.Dispose() }
    if (Test-Path $work) { Remove-Item -Recurse -Force $work }
}

if ($failures.Count -gt 0) { throw "Failed:`n$($failures -join "`n")" }
# The refused install left its exit code behind, and the step would end with it.
exit 0
