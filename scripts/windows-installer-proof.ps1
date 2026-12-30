$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$shell = $env:PROOF_SHELL
$env:NO_COLOR = '1'
$published = Join-Path $PWD 'apps/landing/public/install.ps1'
$work = Join-Path $env:RUNNER_TEMP 'installer-proof'
New-Item -ItemType Directory -Path $work | Out-Null
$oldHash = 'C5BBEDB9C0AD884668CBF385022B9CCB521E5657F069061AD9BB8418ABAD5AB9'
$script:failed = 0

function Check([string]$Name, [bool]$Passed) {
    if ($Passed) { Write-Output "  ok    $Name" } else { Write-Output "  FAIL  $Name"; $script:failed++ }
}
function Get-StoredPath {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    try { [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } finally { $key.Dispose() }
}
function New-Home([string]$Name) {
    $path = Join-Path $work $Name
    New-Item -ItemType Directory -Path $path | Out-Null
    $path
}
# The child gets its own home; 5.1 reads HOMEDRIVE and HOMEPATH, 7 USERPROFILE.
function Invoke-Installer([string]$Script, [string]$HomeDir, [string]$Version, [switch]$Piped) {
    $env:USERPROFILE = $HomeDir
    $env:HOMEDRIVE = $HomeDir.Substring(0, 2)
    $env:HOMEPATH = $HomeDir.Substring(2)
    $env:STELLA_VERSION = $Version
    if ($Piped) {
        $output = & $shell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content -Raw -LiteralPath '$Script' | Invoke-Expression" 2>&1
    } else {
        $output = & $shell -NoProfile -ExecutionPolicy Bypass -File $Script 2>&1
    }
    $code = $LASTEXITCODE
    $text = ($output | ForEach-Object { "$_" }) -join "`n"
    Write-Host ($text -replace '(?m)^', '    | ')
    # Error views wrap at the console width, with a frame and colours in 7.
    @{ Code = $code; Text = (Get-Plain $text) }
}
function Get-Plain([string]$Text) { $Text -replace '\x1b\[[0-9;]*m', '' -replace '[\s|]', '' }
function Has($Result, [string]$Text) { $Result.Text.Contains((Get-Plain $Text)) }
# The shell keeps files of its own in a fresh home. They are listed, and only
# what the installer writes is judged: .local, .config and any stella name.
function Get-InstallerItem([string]$HomeDir) {
    $items = @(Get-ChildItem -Recurse -Force $HomeDir | ForEach-Object { $_.FullName.Substring($HomeDir.Length + 1) })
    $own = @($items | Where-Object { $_ -match '^\.(local|config)(\\|$)' -or $_ -match 'stella' })
    foreach ($item in $items) { if ($own -notcontains $item) { Write-Host "    other: $item" } }
    $own
}
function Edit-Copy([string]$Name, [string]$From, [string]$To, [string]$Source) {
    $text = [System.IO.File]::ReadAllText($Source)
    if (($text -split [regex]::Escape($From)).Count -ne 2) { throw "Expected one '$From'" }
    $target = Join-Path $work $Name
    [System.IO.File]::WriteAllText($target, $text.Replace($From, $To))
    $target
}
function Count-Entry([string]$Directory) {
    @((Get-StoredPath) -split ';' | Where-Object { $_.TrimEnd('\', '/') -eq $Directory }).Count
}

& $shell -NoProfile -Command '"shell: $($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)"'
$start = Get-StoredPath

Write-Output 'Control: the shell alone in a fresh home'
$empty = Join-Path $work 'empty.ps1'
[System.IO.File]::WriteAllText($empty, 'exit 0')
$dir = New-Home 'control'
$r = Invoke-Installer $empty $dir ''
Check 'control has no installer item' (@(Get-InstallerItem $dir).Count -eq 0)

foreach ($piped in @($false, $true)) {
    Write-Output "Published script, no files for the version (piped: $piped)"
    $dir = New-Home "missing-$piped"
    if ($piped) {
        New-Item -ItemType Directory -Path (Join-Path $dir '.local\bin') | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $dir '.local\bin\stella.exe'), 'earlier file')
    }
    $r = Invoke-Installer $published $dir '' -Piped:$piped
    Check 'exit code is not 0' ($r.Code -ne 0)
    Check 'names the npm command' (Has $r 'npm install -g @stll/cli@')
    $items = @(Get-InstallerItem $dir) -join ','
    if ($piped) {
        Check 'only the earlier stella.exe is there' ($items -eq '.local,.local\bin,.local\bin\stella.exe')
        Check 'the earlier stella.exe is unchanged' ([System.IO.File]::ReadAllText((Join-Path $dir '.local\bin\stella.exe')) -ceq 'earlier file')
    } else { Check 'only the empty install folder is left' ($items -eq '.local,.local\bin') }
    Check 'no staging folder is left' (@(Get-ChildItem -Recurse -Force -Directory -Filter '.stella-install-*' $dir).Count -eq 0)
    Check 'stored PATH is unchanged' ((Get-StoredPath) -ceq $start)
}

foreach ($version in '0.9.146', '0.9.147') {
    Write-Output "Published script, STELLA_VERSION=$version"
    $dir = New-Home "stella-$version"
    $r = Invoke-Installer $published $dir $version
    Check 'exit code is not 0' ($r.Code -ne 0)
    Check 'has its own message' (Has $r 'No standalone file exists for 0.x. STELLA_VERSION takes a version of the CLI')
    Check 'the installer wrote nothing' (@(Get-InstallerItem $dir).Count -eq 0)
}

$good = Edit-Copy 'good.ps1' '"$base/download/cli-v$version"' '"$base/download/v0.9.146"' $published
$dir = New-Home 'success'
$bin = Join-Path $dir '.local\bin'
$exe = Join-Path $bin 'stella.exe'
foreach ($round in 1, 2) {
    Write-Output "Copy with an existing release, run $round"
    if ($round -eq 2) { [System.IO.File]::WriteAllText($exe, 'earlier file') }
    $r = Invoke-Installer $good $dir '' -Piped:($round -eq 2)
    Check 'exit code is 0' ($r.Code -eq 0)
    Check 'file has the released hash' ((Test-Path $exe) -and (Get-FileHash -Algorithm SHA256 $exe).Hash -eq $oldHash)
    Check 'directory holds only stella.exe' ((@(Get-ChildItem -Force $bin).Name -join ',') -eq 'stella.exe')
    Check 'stored PATH has the directory once' ((Count-Entry $bin) -eq 1)
    Check 'the other PATH entries are kept' ((Get-StoredPath).EndsWith($start))
    $channel = Join-Path $dir '.config\stella\install-channel'
    Check 'channel is recorded' ((Test-Path $channel) -and [System.IO.File]::ReadAllText($channel) -ceq "native`n")
}

Write-Output 'Copy with a wrong checksum over an existing file'
$before = Get-StoredPath
$bad = Edit-Copy 'bad.ps1' '    $entries = @(Get-Content $checksums' "    ((Get-Content `$checksums) -replace '^[0-9a-f]{8}', '00000000') | Set-Content `$checksums`n    `$entries = @(Get-Content `$checksums" $good
$dir = New-Home 'mismatch'
$bin = Join-Path $dir '.local\bin'
$exe = Join-Path $bin 'stella.exe'
New-Item -ItemType Directory -Path $bin | Out-Null
[System.IO.File]::WriteAllText($exe, 'earlier file')
$r = Invoke-Installer $bad $dir ''
Check 'exit code is not 0' ($r.Code -ne 0)
Check 'names the mismatch' (Has $r 'Checksum mismatch; installation refused.')
Check 'the earlier file stays' ([System.IO.File]::ReadAllText($exe) -ceq 'earlier file')
Check 'no staging folder is left' ((@(Get-ChildItem -Force $bin).Name -join ',') -eq 'stella.exe')
Check 'stored PATH is unchanged' ((Get-StoredPath) -ceq $before)

Write-Output "failed checks: $script:failed"
if ($script:failed -ne 0) { exit 1 }
exit 0
