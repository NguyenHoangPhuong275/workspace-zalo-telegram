param(
  [string]$ExePath = "$PSScriptRoot\..\src-tauri\target\release\zalo-telegram-desktop.exe",
  [string]$ScreenshotDir = "D:\Browser Preview"
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;

public static class Win32Helper {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    public static IntPtr FindMainWindowForPid(uint targetPid) {
        IntPtr found = IntPtr.Zero;
        EnumWindows((h, lp) => {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (pid == targetPid && IsWindowVisible(h)) {
                RECT r;
                if (GetWindowRect(h, out r) && (r.Right - r.Left) > 400 && (r.Bottom - r.Top) > 300) {
                    found = h;
                    return false;
                }
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;

    public static void ClickAt(int x, int y) {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(80);
        mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(50);
        mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    }
}
"@

function Get-DescendantTreeStats {
    param([int]$RootPid)
    $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
    $byPid = @{}
    $children = @{}
    foreach ($p in $all) {
        $pidInt = [int]$p.ProcessId
        $ppidInt = [int]$p.ParentProcessId
        $byPid[$pidInt] = $p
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
    $totalPriv = [math]::Round(($rows | Measure-Object PrivateMB -Sum).Sum, 2)
    $totalWS = [math]::Round(($rows | Measure-Object WorkingSetMB -Sum).Sum, 2)
    return [PSCustomObject]@{
        ProcessCount = $rows.Count
        TotalPrivateMB = $totalPriv
        TotalWorkingSetMB = $totalWS
        Processes = $rows
    }
}

function Capture-Window {
    param([IntPtr]$Hwnd, [string]$OutFile)
    $rect = New-Object Win32Helper+RECT
    [void][Win32Helper]::GetWindowRect($Hwnd, [ref]$rect)
    $w = $rect.Right - $rect.Left
    $h = $rect.Bottom - $rect.Top
    if ($w -le 0 -or $h -le 0) { throw "Invalid window rect: ${w}x${h}" }
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    $bmp.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png)
    $gfx.Dispose()
    $bmp.Dispose()
    return @{ Width = $w; Height = $h; Rect = $rect }
}

function Wait-ForWindow {
    param([int]$ProcId, [int]$TimeoutSec = 15)
    [void][Win32Helper]::SetProcessDPIAware()
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        $h = [Win32Helper]::FindMainWindowForPid([uint32]$ProcId)
        if ($h -ne [IntPtr]::Zero) {
            return $h
        }
        Start-Sleep -Milliseconds 200
    }
    throw "Timed out waiting for window of PID $ProcId"
}

if (-not (Test-Path $ExePath)) { throw "Binary not found: $ExePath" }
New-Item -ItemType Directory -Path $ScreenshotDir -Force | Out-Null

# ==================== RUN 1: CLEAN PROFILE + LIVE ZALO QR + RAM MEASURE ====================
$tmp1 = Join-Path $env:TEMP ("zalo_tg_e2e_clean_" + [guid]::NewGuid().ToString("N").Substring(0,8))
New-Item -ItemType Directory -Path $tmp1 -Force | Out-Null

$env:ZALO_TG_DATA_DIR = $tmp1
$env:ZALO_TG_NO_AUTO_RECONNECT = "1"
$proc1 = Start-Process -FilePath $ExePath -PassThru
try {
    $hwnd1 = Wait-ForWindow -ProcId $proc1.Id -TimeoutSec 15
    [void][Win32Helper]::ShowWindow($hwnd1, 9)
    [void][Win32Helper]::SetForegroundWindow($hwnd1)
    Start-Sleep -Seconds 4

    $statsIdle = Get-DescendantTreeStats -RootPid $proc1.Id
    $cap1 = Capture-Window -Hwnd $hwnd1 -OutFile (Join-Path $ScreenshotDir "unified_hub_main.png")
    Write-Output "=== RUN 1: IDLE UNIFIED CHAT HUB ==="
    Write-Output "Window: $($cap1.Width)x$($cap1.Height) | Procs: $($statsIdle.ProcessCount) | Private: $($statsIdle.TotalPrivateMB) MB | WS: $($statsIdle.TotalWorkingSetMB) MB"
    $statsIdle.Processes | Format-Table -AutoSize

    $hasNode = @($statsIdle.Processes | Where-Object { $_.Name -eq "node" }).Count -ge 1
    $hasWV2 = @($statsIdle.Processes | Where-Object { $_.Name -eq "msedgewebview2" }).Count -ge 1
    Write-Output "CHECK node sidecar running: $hasNode"
    Write-Output "CHECK msedgewebview2 running: $hasWV2"
    if (-not $hasNode) { throw "Node sidecar process was not detected!" }
    if (-not $hasWV2) { throw "WebView2 process was not detected!" }

    # Click "+ Thêm tài khoản" button in left rail
    $r = $cap1.Rect
    $clickAddX = [int]($r.Left + ($cap1.Width * 0.095))
    $clickAddY = [int]($r.Top + ($cap1.Height * 0.16))
    [Win32Helper]::ClickAt($clickAddX, $clickAddY)
    Start-Sleep -Milliseconds 900

    # Click "Tạo mã QR đăng nhập Zalo" button inside modal
    $clickQrX = [int]($r.Left + ($cap1.Width * 0.50))
    $clickQrY = [int]($r.Top + ($cap1.Height * 0.61))
    [Win32Helper]::ClickAt($clickQrX, $clickQrY)
    Start-Sleep -Seconds 4

    $statsQr = Get-DescendantTreeStats -RootPid $proc1.Id
    $cap2 = Capture-Window -Hwnd $hwnd1 -OutFile (Join-Path $ScreenshotDir "unified_hub_add_account_qr.png")
    Write-Output "=== RUN 1: ADD ACCOUNT MODAL + LIVE ZALO QR ==="
    Write-Output "Procs: $($statsQr.ProcessCount) | Private: $($statsQr.TotalPrivateMB) MB | WS: $($statsQr.TotalWorkingSetMB) MB"
} finally {
    if ($proc1 -and -not $proc1.HasExited) {
        $proc1.CloseMainWindow() | Out-Null
        if (-not $proc1.WaitForExit(4000)) { Stop-Process -Id $proc1.Id -Force -ErrorAction SilentlyContinue }
    }
    Start-Sleep -Seconds 1
    $leaked = Get-DescendantTreeStats -RootPid $proc1.Id
    Write-Output "CHECK post-exit remaining processes: $($leaked.ProcessCount)"
    Remove-Item $tmp1 -Recurse -Force -ErrorAction SilentlyContinue
}

# ==================== RUN 2: POPULATED MULTI-ACCOUNT LAYOUT VERIFICATION ====================
$tmp2 = Join-Path $env:TEMP ("zalo_tg_e2e_populated_" + [guid]::NewGuid().ToString("N").Substring(0,8))
$bridgeDir2 = Join-Path $tmp2 "bridge-data"
New-Item -ItemType Directory -Path $bridgeDir2 -Force | Out-Null

$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$seedStore = @{
    version = 1
    telegramConfig = @{ apiId = 123456; apiHash = "demo_hash_preview_only" }
    accounts = @{
        "zalo_demo1" = @{
            id = "zalo_demo1"; platform = "zalo"; label = "Zalo Công việc"; displayName = "Zalo Công việc"
            externalUserId = "10001"; phone = "+84901000001"; avatar = ""; status = "online"; error = $null
            createdAt = $now - 100000; lastSyncAt = $now
        }
        "tg_demo1" = @{
            id = "tg_demo1"; platform = "telegram"; label = "Telegram Cá nhân"; displayName = "Telegram Cá nhân"
            externalUserId = "20001"; phone = "+84902000002"; avatar = ""; status = "online"; error = $null
            createdAt = $now - 90000; lastSyncAt = $now
        }
    }
    conversations = @{
        "zalo_demo1:p1" = @{
            id = "zalo_demo1:p1"; accountId = "zalo_demo1"; platform = "zalo"; peerId = "p1"; threadType = "user"
            title = "Minh Khôi (Khách hàng)"; avatar = ""; lastMessageText = "Bên anh chốt lịch triển khai 14h chiều nay nhé"
            lastMessageAt = $now - 120000; lastMessageSender = "Minh Khôi"; unreadCount = 2; pinned = $false; tags = @("VIP")
        }
        "tg_demo1:g1" = @{
            id = "tg_demo1:g1"; accountId = "tg_demo1"; platform = "telegram"; peerId = "g1"; threadType = "group"
            title = "Dev Ops Release Team"; avatar = ""; lastMessageText = "Build v2.4 passed all integration checks"
            lastMessageAt = $now - 300000; lastMessageSender = "Alex"; unreadCount = 5; pinned = $false; tags = @("Kỹ thuật")
        }
        "zalo_demo1:g2" = @{
            id = "zalo_demo1:g2"; accountId = "zalo_demo1"; platform = "zalo"; peerId = "g2"; threadType = "group"
            title = "Nhóm CSKH Miền Nam"; avatar = ""; lastMessageText = "Đã gửi báo giá mới cho đại lý quận 7"
            lastMessageAt = $now - 900000; lastMessageSender = "Thu Hà"; unreadCount = 0; pinned = $false; tags = @()
        }
    }
    messages = @{
        "zalo_demo1:p1" = @(
            @{ id = "m1"; convId = "zalo_demo1:p1"; accountId = "zalo_demo1"; platform = "zalo"; peerId = "p1"; senderId = "p1"; senderName = "Minh Khôi"; isSelf = $false; text = "Chào bạn, bản demo ứng dụng quản lý chat gộp Zalo và Telegram xong chưa?"; mediaType = $null; mediaUrl = $null; timestamp = $now - 360000; replyToId = $null; status = "delivered" }
            @{ id = "m2"; convId = "zalo_demo1:p1"; accountId = "zalo_demo1"; platform = "zalo"; peerId = "p1"; senderId = "10001"; senderName = "Bạn"; isSelf = $true; text = "Đã hoàn thiện giao diện 3 cột và phần thêm tài khoản QR/OTP cho cả Zalo lẫn Telegram."; mediaType = $null; mediaUrl = $null; timestamp = $now - 240000; replyToId = $null; status = "sent" }
            @{ id = "m3"; convId = "zalo_demo1:p1"; accountId = "zalo_demo1"; platform = "zalo"; peerId = "p1"; senderId = "p1"; senderName = "Minh Khôi"; isSelf = $false; text = "Bên anh chốt lịch triển khai 14h chiều nay nhé"; mediaType = $null; mediaUrl = $null; timestamp = $now - 120000; replyToId = $null; status = "delivered" }
        )
    }
}
$jsonOut = $seedStore | ConvertTo-Json -Depth 8
[System.IO.File]::WriteAllText((Join-Path $bridgeDir2 "unified-store.json"), $jsonOut, [System.Text.UTF8Encoding]::new($false))

$env:ZALO_TG_DATA_DIR = $tmp2
$env:ZALO_TG_NO_AUTO_RECONNECT = "1"
$proc2 = Start-Process -FilePath $ExePath -PassThru
try {
    $hwnd2 = Wait-ForWindow -ProcId $proc2.Id -TimeoutSec 15
    [void][Win32Helper]::ShowWindow($hwnd2, 9)
    [void][Win32Helper]::SetForegroundWindow($hwnd2)
    Start-Sleep -Seconds 3

    # Click first conversation item in middle column
    $rect2 = New-Object Win32Helper+RECT
    [void][Win32Helper]::GetWindowRect($hwnd2, [ref]$rect2)
    $w2 = $rect2.Right - $rect2.Left
    $h2 = $rect2.Bottom - $rect2.Top
    [Win32Helper]::ClickAt([int]($rect2.Left + $w2 * 0.30), [int]($rect2.Top + $h2 * 0.25))
    Start-Sleep -Seconds 2

    $statsPop = Get-DescendantTreeStats -RootPid $proc2.Id
    $cap3 = Capture-Window -Hwnd $hwnd2 -OutFile (Join-Path $ScreenshotDir "unified_hub_populated.png")
    Write-Output "=== RUN 2: POPULATED 3-COLUMN UNIFIED CHAT UI ==="
    Write-Output "Procs: $($statsPop.ProcessCount) | Private: $($statsPop.TotalPrivateMB) MB | WS: $($statsPop.TotalWorkingSetMB) MB"
} finally {
    if ($proc2 -and -not $proc2.HasExited) {
        $proc2.CloseMainWindow() | Out-Null
        if (-not $proc2.WaitForExit(4000)) { Stop-Process -Id $proc2.Id -Force -ErrorAction SilentlyContinue }
    }
    Start-Sleep -Seconds 1
    Remove-Item $tmp2 -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item Env:ZALO_TG_DATA_DIR -ErrorAction SilentlyContinue
    Remove-Item Env:ZALO_TG_NO_AUTO_RECONNECT -ErrorAction SilentlyContinue
}
