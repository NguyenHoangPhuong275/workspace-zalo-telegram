param(
  [string]$ExePath = "$PSScriptRoot\..\src-tauri\target\release\zalo-telegram-desktop.exe",
  [string]$ScreenshotDir = "D:\Browser Preview"
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinTGCapture {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

    public static IntPtr FindMain(uint targetPid) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, lp) => {
            uint pid; GetWindowThreadProcessId(h, out pid);
            if (pid == targetPid && IsWindowVisible(h)) {
                RECT r;
                if (GetWindowRect(h, out r) && (r.Right - r.Left) > 400 && (r.Bottom - r.Top) > 300) { found = h; return false; }
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static void CapturePrintWindow(IntPtr hWnd, string outPath) {
        RECT r;
        GetWindowRect(hWnd, out r);
        int w = r.Right - r.Left;
        int h = r.Bottom - r.Top;
        using (var bmp = new System.Drawing.Bitmap(w, h))
        using (var gfx = System.Drawing.Graphics.FromImage(bmp)) {
            IntPtr hdc = gfx.GetHdc();
            PrintWindow(hWnd, hdc, 2); // PW_RENDERFULLCONTENT
            gfx.ReleaseHdc(hdc);
            bmp.Save(outPath, System.Drawing.Imaging.ImageFormat.Png);
        }
    }
}
"@

[void][WinTGCapture]::SetProcessDPIAware()
New-Item -ItemType Directory -Path $ScreenshotDir -Force | Out-Null

function Run-Shot {
    param([string]$Action, [int]$WaitSec, [string]$OutName)
    $tmp = Join-Path $env:TEMP ("tg_qr_verify_" + [guid]::NewGuid().ToString("N").Substring(0,6))
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    $env:ZALO_TG_DATA_DIR = $tmp
    $env:ZALO_TG_NO_AUTO_RECONNECT = "1"
    $env:ZALO_TG_E2E_ACTION = $Action
    $p = Start-Process -FilePath $ExePath -PassThru
    try {
        $hwnd = [IntPtr]::Zero
        for ($i = 0; $i -lt 50; $i++) {
            $hwnd = [WinTGCapture]::FindMain([uint32]$p.Id)
            if ($hwnd -ne [IntPtr]::Zero) { break }
            Start-Sleep -Milliseconds 200
        }
        if ($hwnd -eq [IntPtr]::Zero) { throw "Window not found for $Action" }
        Start-Sleep -Seconds $WaitSec
        [WinTGCapture]::CapturePrintWindow($hwnd, (Join-Path $ScreenshotDir $OutName))
        Write-Output "CAPTURED $OutName"
    } finally {
        if ($p -and -not $p.HasExited) {
            $p.CloseMainWindow() | Out-Null
            if (-not $p.WaitForExit(3000)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
        }
        Start-Sleep -Milliseconds 600
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item Env:ZALO_TG_E2E_ACTION -ErrorAction SilentlyContinue
    }
}

Run-Shot -Action "open_tg_modal" -WaitSec 4 -OutName "telegram_modal_direct_qr.png"
Run-Shot -Action "open_tg_direct_qr" -WaitSec 12 -OutName "telegram_embedded_qr_live.png"
