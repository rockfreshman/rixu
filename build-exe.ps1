# Rebuild the Rixu Windows desktop app. No Node / SDK needed (uses built-in .NET Framework csc.exe).
# This script is intentionally ASCII-only so Windows PowerShell 5.1 reads it correctly.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $root

$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
  $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path -LiteralPath $csc)) {
  throw 'csc.exe not found. Please install .NET Framework 4.x.'
}

$resources = @(
  'index.html,Rixu.index.html',
  'styles.css,Rixu.styles.css',
  'parser.js,Rixu.parser.js',
  'app.js,Rixu.app.js',
  'sw.js,Rixu.sw.js',
  'manifest.webmanifest,Rixu.manifest.webmanifest',
  'icons\favicon.svg,Rixu.icons.favicon.svg',
  'icons\icon-192.png,Rixu.icons.icon-192.png',
  'icons\icon-512.png,Rixu.icons.icon-512.png'
)

$tmpOut = Join-Path $root 'rixu-build.tmp.exe'
$cscArgs = @(
  '/nologo', '/target:winexe', '/platform:anycpu', '/optimize+', '/codepage:65001',
  '/win32icon:icons\app.ico',
  "/out:$tmpOut",
  '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll',
  '/r:System.Web.Extensions.dll'
)
foreach ($item in $resources) { $cscArgs += "/resource:$item" }
$cscArgs += @('desktop\RixuDesktop.cs', 'desktop\RixuBackend.cs')

& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw "Compile failed (exit $LASTEXITCODE)" }

$exeName = ([string][char]0x65E5) + ([char]0x5E8F) + '.exe'   # "Rixu" in Chinese
$exe = Join-Path $root $exeName
if (Test-Path -LiteralPath $exe) { Remove-Item -LiteralPath $exe -Force }
Move-Item -LiteralPath $tmpOut -Destination $exe -Force
$size = [math]::Round((Get-Item -LiteralPath $exe).Length / 1KB, 1)
Write-Host ("Built: {0} ({1} KB)" -f $exe, $size)

# Local code signature (SHA-256). This is a self-signed, locally trusted certificate:
# it verifies file integrity but does NOT replace a public CA certificate for SmartScreen reputation.
$subject = 'CN=Rixu Daily Memo (Local Code Signing)'
$cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert -ErrorAction SilentlyContinue |
  Where-Object { $_.Subject -eq $subject -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date) } |
  Sort-Object NotAfter -Descending | Select-Object -First 1
if (-not $cert) {
  Write-Host 'No local code-signing certificate found; creating a self-signed one...'
  $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $subject `
    -FriendlyName 'Rixu Local Code Signing' -CertStoreLocation 'Cert:\CurrentUser\My' `
    -KeyUsage DigitalSignature -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3') `
    -NotAfter (Get-Date).AddYears(5)
}
$cerPath = Join-Path $root 'desktop\rixu-codesign.cer'
Export-Certificate -Cert $cert -FilePath $cerPath -Force | Out-Null
$thumb = $cert.Thumbprint
if (-not (Get-ChildItem Cert:\CurrentUser\Root -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $thumb })) {
  $x509 = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($cerPath)
  $rootStore = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root', 'CurrentUser')
  $rootStore.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  $rootStore.Add($x509)
  $rootStore.Close()
}
if (-not (Get-ChildItem Cert:\CurrentUser\TrustedPublisher -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -eq $thumb })) {
  Import-Certificate -FilePath $cerPath -CertStoreLocation 'Cert:\CurrentUser\TrustedPublisher' | Out-Null
}
$sig = Set-AuthenticodeSignature -FilePath $exe -Certificate $cert -HashAlgorithm SHA256
if ($sig.Status -ne 'Valid') {
  Write-Warning ("Code signature status: {0} {1}" -f $sig.Status, $sig.StatusMessage)
} else {
  Write-Host ("Signed: {0} (local certificate {1})" -f $exeName, $thumb)
}
