$ErrorActionPreference = "Stop"
$base = Join-Path $env:RUNNER_TEMP "issue-77-pinned"
New-Item $base -ItemType Directory | Out-Null
$setup = Join-Path $base installer.exe
$url = "https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.2.2-rc.5-win-x64.exe"
curl.exe --fail --location --retry 2 --connect-timeout 20 --max-time 360 --silent --show-error --output $setup $url
if ($LASTEXITCODE -ne 0 -or (Get-Item $setup).Length -ne 299594368) { throw "Official Desktop download incomplete" }
$expected = [Convert]::ToHexString([Convert]::FromBase64String("fuoQRNZstCSpgmXpmrUrEtx4+dQ0VJg0zkBtMBFqP8E772upeG6Wx3aR+3D2mD57QGCqa+S7u8h5l1x1l6SxIg=="))
if ((Get-FileHash $setup -Algorithm SHA512).Hash -ne $expected) { throw "Official Desktop SHA512 mismatch" }
$seven = (Get-Command 7z.exe).Source
$outer = Join-Path $base outer
$inner = Join-Path $base app
& $seven x -y "-o$outer" $setup | Out-Null
if ($LASTEXITCODE -ne 0) { throw "NSIS extraction failed" }
$archive = @(Get-ChildItem $outer -File -Recurse | Where-Object { $_.Length -gt 100MB })
if ($archive.Count -ne 1) { throw "Expected a single embedded application payload" }
& $seven x -y "-o$inner" $archive[0].FullName | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Application payload extraction failed" }
$executables = @(Get-ChildItem $inner -File -Recurse -Filter "DeepSeek Harness.exe")
if ($executables.Count -ne 1) { throw "Packaged Electron executable missing" }
$electron = $executables[0].FullName
$env:ELECTRON_RUN_AS_NODE = "1"
& $electron (Join-Path $PSScriptRoot route.cjs)
if ($LASTEXITCODE -ne 0) { throw "Packaged log route probe failed" }
$legacy = Join-Path $base old
$candidate = Join-Path $base candidate
git worktree add --detach $legacy 055f78dc0416cfc6a44fea159e28828fad02d687
if ($LASTEXITCODE -ne 0) { throw "Old source unavailable" }
git worktree add --detach $candidate 76d80cc36d99f89474edd9398f663bad61e3a23c
if ($LASTEXITCODE -ne 0) { throw "Candidate source unavailable" }
if ((git -C $candidate rev-parse "HEAD^{tree}") -ne "99ba903c579e6723547d1a7d81a5b264a01bd44a") { throw "Wrong candidate tree" }
Write-Host "VERIFIED_PLUGIN_TREE 99ba903c579e6723547d1a7d81a5b264a01bd44a"
function Invoke-DesktopProbe([string]$name, [string]$script, [string[]]$arguments) {
    $log = Join-Path $base "$name.log"
    $argv = @("--expose-internals", (Join-Path $PSScriptRoot $script)) + $arguments
    $psi = [Diagnostics.ProcessStartInfo]::new($electron)
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    foreach ($argValue in $argv) { [void]$psi.ArgumentList.Add($argValue) }
    $proc = [Diagnostics.Process]::Start($psi)
    $stdout = $proc.StandardOutput.ReadToEndAsync()
    $stderr = $proc.StandardError.ReadToEndAsync()
    if (!$proc.WaitForExit(145000)) { $proc.Kill($true); throw "$name exceeded 145 seconds" }
    [IO.File]::WriteAllText($log, $stdout.Result + $stderr.Result)
    $stderr.Result -split "`n" | Where-Object { $_ -match '^PROBE_STAGE [a-z-]+\s*$' } | ForEach-Object { Write-Host $_ }
    if ($proc.ExitCode -ne 0) {
        $stderr.Result -split "`n" | Where-Object { $_ -match '(warning: .*entries|pending \(waiting for service|ValidationError:|Cannot find (package|module)|failed to activate|missing required value)' -and $_ -notmatch '(?i)https?://|token=|authorization|credential|password' } | Select-Object -First 12 | ForEach-Object { Write-Host ($_.Substring(0,[Math]::Min(190,$_.Length))) }

        $safe = $stderr.Result -split "`n" | Where-Object { $_ -match '^(AssertionError|TypeError|Error:|RangeError)' } | Select-Object -First 1
        $safe = "$safe" -replace '(?i)https?://\S+', '[URL omitted]'
        throw "$name failed (exit $($proc.ExitCode)) $safe"
    }
    if ($script -eq "desktop-native.cjs") {
        $observed = $stdout.Result | ConvertFrom-Json
        Write-Host "$name bare=$($observed.bare) error=$($observed.error) sameIdentity=$($observed.sameIdentity) providers=$($observed.providers) models=$($observed.models)"
    }
}
Invoke-DesktopProbe old desktop-native.cjs @($legacy, "old")
Invoke-DesktopProbe candidate desktop-native.cjs @($candidate, "candidate")
$control = Join-Path $base control.json
$result = Join-Path $base result.json
Invoke-DesktopProbe control desktop-profile.cjs @($candidate, $control, "0.2.2-rc.5", "control")
Invoke-DesktopProbe profile desktop-profile.cjs @($candidate, $result, "0.2.2-rc.5", $control)
Get-Content -Raw $control
Get-Content -Raw $result

$probeDir = Join-Path $base "field probe with spaces"
$zipPath = Join-Path $PSScriptRoot windows-77-probe-76d80cc.zip
if ((Get-FileHash $zipPath -Algorithm SHA256).Hash -ne '6788721aeda0ebd7d5a3fcd047a5d8ed0dbeadd91171c77ef70e069d2f10312b') { throw "Field attachment digest mismatch" }
Expand-Archive -LiteralPath $zipPath -DestinationPath $probeDir
$field = Join-Path $base "candidate installation"
node (Join-Path $PSScriptRoot field-package.cjs) $field
if ($LASTEXITCODE -ne 0) { throw "Candidate field payload differs from checked tarball" }
function Test-Field([string]$label, [string]$installed) {
    $receipt = & node (Join-Path $probeDir verify-windows.cjs) $electron $installed
    $exitCode = $LASTEXITCODE
    $r = $receipt | ConvertFrom-Json
    if ($label -eq 'old') {
        if ($exitCode -ne 1 -or $r.phase -ne 'complete' -or $r.outcome -ne 'PARTIAL' -or $r.diskAdapter -ne 'ERR_MODULE_NOT_FOUND' -or $r.bare -ne 'MODULE_NOT_FOUND' -or !$r.active -or !$r.restored) { throw "Old plugin disk or host result unexpected: $receipt" }
    } else {
        if ($exitCode -ne 0 -or $r.pluginVersion -ne '1.1.15-rc.76d80cc' -or $r.outcome -ne 'PASS' -or $r.bare -ne 'MODULE_NOT_FOUND' -or $r.diskAdapter -ne 'same-host-service' -or !$r.active -or !$r.restored -or !$r.stockIdentity) { throw "Candidate field pilot failed: $receipt" }
    }
    Write-Host "FIELD_RECEIPT $label $receipt"
}
$oldFailure = $null
try { Test-Field old $legacy } catch { $oldFailure = $_ }
Test-Field candidate $field
if ($null -ne $oldFailure) { throw $oldFailure }
