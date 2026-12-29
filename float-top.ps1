param(
  [string]$Action = 'place',
  [string]$Title = '',
  [string]$MainTitle = '',
  [int]$Width = 500,
  [int]$Height = 360,
  [int]$Margin = 24
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class RixuFloatWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

  static IntPtr FindWindow(string contains) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      StringBuilder sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      string t = sb.ToString();
      if (t.Length > 0 && t.IndexOf(contains, StringComparison.Ordinal) >= 0) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static IntPtr WaitFor(string title, int waitMs) {
    DateTime deadline = DateTime.UtcNow.AddMilliseconds(waitMs);
    while (true) {
      IntPtr h = FindWindow(title);
      if (h != IntPtr.Zero) return h;
      if (DateTime.UtcNow >= deadline) return IntPtr.Zero;
      System.Threading.Thread.Sleep(120);
    }
  }

  // 把悬浮窗放到屏幕右上角、设为 500x360 左右的横向长方形，并始终置顶
  public static bool Place(IntPtr h, int width, int height, int margin) {
    ShowWindow(h, 9); // SW_RESTORE
    int screenW = GetSystemMetrics(0);
    int x = Math.Max(0, screenW - width - margin);
    // HWND_TOPMOST=-1, SWP_SHOWWINDOW=0x40
    return SetWindowPos(h, new IntPtr(-1), x, margin, width, height, 0x0040);
  }

  public static bool Focus(IntPtr h) {
    return SetForegroundWindow(h);
  }

  public static bool CloseWindow(IntPtr h) {
    // WM_CLOSE = 0x0010
    return PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }
}
'@

function Wait-Find([string]$needle, [int]$ms) {
  $deadline = (Get-Date).AddMilliseconds($ms)
  do {
    $h = [RixuFloatWin]::WaitFor($needle, 80)
    if ($h -ne [IntPtr]::Zero) { return $h }
  } while ((Get-Date) -lt $deadline)
  return [IntPtr]::Zero
}

if ($Action -eq 'place') {
  $h = Wait-Find $Title 9000
  if ($h -eq [IntPtr]::Zero) { exit 2 }
  if (-not [RixuFloatWin]::Place($h, $Width, $Height, $Margin)) { exit 3 }
  [void][RixuFloatWin]::Focus($h)
  exit 0
}

if ($Action -eq 'focus') {
  $h = Wait-Find $Title 500
  if ($h -eq [IntPtr]::Zero) { exit 2 }
  if (-not [RixuFloatWin]::Place($h, $Width, $Height, $Margin)) { exit 3 }
  [void][RixuFloatWin]::Focus($h)
  exit 0
}

if ($Action -eq 'close') {
  $h = Wait-Find $Title 900
  if ($h -eq [IntPtr]::Zero) { exit 2 }
  if (-not [RixuFloatWin]::CloseWindow($h)) { exit 3 }
  exit 0
}

if ($Action -eq 'focusmain') {
  $h = Wait-Find $MainTitle 900
  if ($h -eq [IntPtr]::Zero) { exit 2 }
  [void][RixuFloatWin]::ShowWindow($h, 9)
  [void][RixuFloatWin]::Focus($h)
  exit 0
}

exit 4
