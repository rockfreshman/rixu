# Build 日序.exe (embedded assets + local HTTP server) and package it as a Windows installer.
# Requirements: Windows PowerShell 5.1+, .NET Framework 4.x csc.exe, Inno Setup 6 (ISCC.exe).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $root

# 1) Build and locally sign the desktop exe.
& (Join-Path $root 'build-exe.ps1')
if ($LASTEXITCODE -ne 0) { throw 'build-exe.ps1 failed.' }

# 2) Locate the Inno Setup compiler.
$isccCandidates = @(
  (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
  (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe')
)
$iscc = $isccCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $iscc) {
  throw 'Inno Setup 6 compiler (ISCC.exe) not found. Install it from https://jrsoftware.org/isdl.php first.'
}

# Install the Simplified Chinese messages if the compiler does not have them yet.
$langSource = Join-Path $root 'installer\ChineseSimplified.isl'
$langTarget = Join-Path (Split-Path -Parent $iscc) 'Languages\ChineseSimplified.isl'
if (-not (Test-Path -LiteralPath $langTarget) -and (Test-Path -LiteralPath $langSource)) {
  Copy-Item -LiteralPath $langSource -Destination $langTarget -Force
}

# 3) Compile into an ASCII-only temporary directory.
#    Inno Setup's generated Setup.exe may fail to initialize when both its directory and file name
#    contain non-ASCII characters; compiling/copying to ASCII paths keeps it reliable.
$asciiOut = Join-Path $env:TEMP 'rixu-setup-build'
if (Test-Path -LiteralPath $asciiOut) { Remove-Item -LiteralPath $asciiOut -Recurse -Force }
New-Item -ItemType Directory -Force -Path $asciiOut | Out-Null
& $iscc "/O$asciiOut" (Join-Path $root 'installer\rixu.iss')
if ($LASTEXITCODE -ne 0) { throw "ISCC compile failed (exit $LASTEXITCODE)." }

$name = 'Rixu-Setup-1.0.2.exe'
$built = Join-Path $asciiOut $name
if (-not (Test-Path -LiteralPath $built)) { throw "Installer was not created: $built" }

# 4) Copy the finished installer to convenient ASCII-safe locations.
$targets = @(
  (Join-Path $root 'dist'),
  ([Environment]::GetFolderPath('Desktop'))
)
foreach ($dir in $targets) {
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $dest = Join-Path $dir $name
  Copy-Item -LiteralPath $built -Destination $dest -Force
  $sizeKb = [math]::Round((Get-Item -LiteralPath $dest).Length / 1KB, 1)
  Write-Host ("Copied installer: {0} ({1} KB)" -f $dest, $sizeKb)
}
Write-Host ''
Write-Host 'Reminder: run the installer from an ASCII-only path (for example Desktop or C:\Rixu-Setup).'
