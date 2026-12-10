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

function Get-DescendantTreeStats {
    param([int]$RootPid)
    $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
    $children = @{}
    foreach ($p in $all) {
        $pidInt = [int]$p.ProcessId
        $ppidInt = [int]$p.ParentProcessId
        if ($pidInt -ne $ppidInt) {
            if (-not $children.ContainsKey($ppidInt)) { $children[$ppidInt] = New-Object System.Collections.ArrayList }
            [void]$children[$ppidInt].Add($pidInt)
        }
    }
    $visited = New-Object 'System.Collections.Generic.HashSet[int]'
    $queue = New-Object 'System.Collections.Generic.Queue[int]'
    [void]$visited.Add($RootPid)
    $queue.Enqueue($RootPid)
    $rows = @()
    while ($queue.Count -gt 0) {
        $curr = $queue.Dequeue()
        $proc = Get-Process -Id $curr -ErrorAction SilentlyContinue
        if ($proc) {
            $rows += [PSCustomObject]@{
                PID = $curr
                Name = $proc.ProcessName
                PrivateMB = [math]::Round($proc.PrivateMemorySize64 / 1MB, 2)
                WorkingSetMB = [math]::Round($proc.WorkingSet64 / 1MB, 2)
            }
        }
        if ($children.ContainsKey($curr)) {
            foreach ($c in $children[$curr]) {
                if ($visited.Add($c)) { $queue.Enqueue($c) }
            }
        }
    }
    return [PSCustomObject]@{
        ProcessCount = $rows.Count
        TotalPrivateMB = [math]::Round(($rows | Measure-Object PrivateMB -Sum).Sum, 2)
        TotalWorkingSetMB = [math]::Round(($rows | Measure-Object WorkingSetMB -Sum).Sum, 2)
        Processes = $rows
    }
}

function Run-Shot {
    param([string]$Action, [int]$WaitSec, [string]$OutName, [string]$DataDir = "", [switch]$KeepDir)
    $tmp = if ($DataDir) { $DataDir } else { Join-Path $env:TEMP ("tg_qr_verify_" + [guid]::NewGuid().ToString("N").Substring(0,6)) }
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
        $stats = Get-DescendantTreeStats -RootPid $p.Id
        [WinTGCapture]::CapturePrintWindow($hwnd, (Join-Path $ScreenshotDir $OutName))
        Write-Output "=== CAPTURED $OutName ($Action after ${WaitSec}s) ==="
        Write-Output "Procs: $($stats.ProcessCount) | Private: $($stats.TotalPrivateMB) MB | WS: $($stats.TotalWorkingSetMB) MB"
        $stats.Processes | Format-Table -AutoSize
    } finally {
        if ($p -and -not $p.HasExited) {
            $p.CloseMainWindow() | Out-Null
            if (-not $p.WaitForExit(3000)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
        }
        Start-Sleep -Milliseconds 700
        if (-not $KeepDir) {
            Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
        }
        Remove-Item Env:ZALO_TG_E2E_ACTION -ErrorAction SilentlyContinue
    }
}

Run-Shot -Action "open_tg_modal" -WaitSec 4 -OutName "telegram_modal_direct_qr.png"
Run-Shot -Action "open_tg_direct_qr" -WaitSec 22 -OutName "telegram_embedded_qr_live.png"
