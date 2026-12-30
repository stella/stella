# Real install of the public CLI in an empty home, with the command people use.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$env:NO_COLOR = '1'
$want = $env:WANT_VERSION
$homeDir = Join-Path $env:RUNNER_TEMP 'real-home'
New-Item -ItemType Directory -Path $homeDir | Out-Null
$script:bad = 0
function Check([string]$Name, [bool]$Passed) { if ($Passed) { Write-Host "  ok    $Name" } else { Write-Host "  FAIL  $Name"; $script:bad++ } }
foreach ($name in 'XDG_CONFIG_HOME', 'STELLA_INSTALL_DIR', 'STELLA_VERSION', 'STELLA_NO_MODIFY_PATH') { Remove-Item "Env:$name" -ErrorAction Ignore }
# 5.1 reads HOMEDRIVE and HOMEPATH, 7 USERPROFILE.
$env:USERPROFILE = $homeDir; $env:HOMEDRIVE = $homeDir.Substring(0, 2); $env:HOMEPATH = $homeDir.Substring(2)
& $env:REAL_SHELL -NoProfile -Command '"shell: $($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)"'
& $env:REAL_SHELL -NoProfile -ExecutionPolicy Bypass -Command 'irm https://stll.app/install.ps1 | iex'
Check 'installer exit code 0' ($LASTEXITCODE -eq 0)
$exe = Join-Path $homeDir '.local\bin\stella.exe'
$got = (& $exe --version) -join ''
Write-Host "  version: $got"
Check "version is $want" ($got.Contains($want))
$sums = (Invoke-WebRequest -UseBasicParsing "https://github.com/stella/stella/releases/download/cli-v$want/checksums.txt").Content
if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
$hash = (Get-FileHash -Algorithm SHA256 $exe).Hash.ToLowerInvariant()
Check "checksum equals the release's" (($sums -split "`n") -ccontains "$hash  stella-windows-x64.exe")
Check 'install-channel is native' ([IO.File]::ReadAllText((Join-Path $homeDir '.config\stella\install-channel')) -ceq "native`n")
Check 'install-path names the program' ([IO.File]::ReadAllText((Join-Path $homeDir '.config\stella\install-path')) -ceq "$exe`n")
Check 'signature is valid' ((Get-AuthenticodeSignature $exe).Status -eq 'Valid')
Write-Host '  stella update (11.3.0: expected to refuse, it carries the earlier update):'
& $exe update 2>&1 | ForEach-Object { Write-Host "    | $_" }
Check 'program unchanged after it' ((Get-FileHash -Algorithm SHA256 $exe).Hash.ToLowerInvariant() -eq $hash)
if ($script:bad) { exit 1 }
exit 0
