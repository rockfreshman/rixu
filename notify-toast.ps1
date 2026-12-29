# Rixu fallback tray balloon for the Node server mode (installed desktop build uses native NotifyIcon).
# Keep this file ASCII-only; Chinese text arrives as base64 UTF-8 from server.js.
param(
  [string]$TitleB64 = '',
  [string]$BodyB64 = ''
)
$ErrorActionPreference = 'SilentlyContinue'
try {
  $title = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($TitleB64))
  $body = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($BodyB64))
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $ni = New-Object System.Windows.Forms.NotifyIcon
  $ni.Icon = [System.Drawing.SystemIcons]::Information
  $ni.Text = 'Rixu Reminder'
  $ni.Visible = $true
  $ni.ShowBalloonTip(9000, $title, $body, [System.Windows.Forms.ToolTipIcon]::Info)
  Start-Sleep -Seconds 10
  $ni.Visible = $false
  $ni.Dispose()
} catch {
}
