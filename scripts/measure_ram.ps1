[CmdletBinding()]
param(
    [Parameter(Mandatory = $false)]
    [int]$RootPid = 0,

    [Parameter(Mandatory = $false)]
    [string]$ProcessName = "zalo-telegram-desktop",

    [Parameter(Mandatory = $false)]
    [ValidateSet("both", "json", "markdown")]
    [string]$OutputFormat = "both",

    [Parameter(Mandatory = $false)]
    [string]$OutputJsonPath = "",

    [Parameter(Mandatory = $false)]
    [string]$OutputMarkdownPath = "",

    [Parameter(Mandatory = $false)]
    [switch]$Quiet
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not ("Win32MemoryProbe.MemoryInspector" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

namespace Win32MemoryProbe
{
    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_MEMORY_COUNTERS_EX
    {
        public uint cb;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
        public UIntPtr PrivateUsage;
    }

    public struct MemorySample
    {
        public bool Success;
        public int Win32Error;
        public string Stage;
        public ulong PrivateBytes;
        public ulong WorkingSetBytes;
    }

    public static class MemoryInspector
    {
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool K32GetProcessMemoryInfo(
            IntPtr Process,
            out PROCESS_MEMORY_COUNTERS_EX ppsmemCounters,
            uint cb);

        public static MemorySample ProbeProcess(uint pid)
        {
            MemorySample sample = new MemorySample();
            IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle == IntPtr.Zero)
            {
                sample.Success = false;
                sample.Win32Error = Marshal.GetLastWin32Error();
                sample.Stage = "OpenProcess";
                return sample;
            }

            try
            {
                PROCESS_MEMORY_COUNTERS_EX counters = new PROCESS_MEMORY_COUNTERS_EX();
                counters.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX));
                if (!K32GetProcessMemoryInfo(handle, out counters, counters.cb))
                {
                    sample.Success = false;
                    sample.Win32Error = Marshal.GetLastWin32Error();
                    sample.Stage = "K32GetProcessMemoryInfo";
                    return sample;
                }

                sample.Success = true;
                sample.Win32Error = 0;
                sample.Stage = "OK";
                sample.PrivateBytes = counters.PrivateUsage.ToUInt64();
                sample.WorkingSetBytes = counters.WorkingSetSize.ToUInt64();
                return sample;
            }
            finally
            {
                CloseHandle(handle);
            }
        }
    }
}
"@
}

function Convert-BytesToMb {
    param([Parameter(Mandatory = $true)][double]$Bytes)
    return [Math]::Round($Bytes / 1048576.0, 2)
}

function Get-AllWin32Processes {
    $rows = Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, Name, CreationDate
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($r in $rows) {
        $list.Add([pscustomobject]@{
            pid          = [uint32]$r.ProcessId
            parentPid    = [uint32]$r.ParentProcessId
            name         = [string]$r.Name
            creationDate = $r.CreationDate
        })
    }
    return ,($list.ToArray())
}

function Get-ProcessTreeMemory {
    param(
        [Parameter(Mandatory = $true)]
        [uint32]$TargetRootPid,

        [Parameter(Mandatory = $false)]
        [object]$ProcessSnapshot = $null
    )

    $timestamp = (Get-Date).ToUniversalTime().ToString("o")
    if ($null -eq $ProcessSnapshot) {
        $ProcessSnapshot = Get-AllWin32Processes
    }

    $byPid = @{}
    $childrenByParent = @{}
    foreach ($rec in $ProcessSnapshot) {
        $byPid[$rec.pid] = $rec
        if ($rec.pid -ne $rec.parentPid) {
            if (-not $childrenByParent.ContainsKey($rec.parentPid)) {
                $childrenByParent[$rec.parentPid] = New-Object System.Collections.Generic.List[uint32]
            }
            $childrenByParent[$rec.parentPid].Add($rec.pid)
        }
    }

    $visited = New-Object System.Collections.Generic.HashSet[uint32]
    $queue = New-Object System.Collections.Generic.Queue[uint32]
    $treeRecords = New-Object System.Collections.Generic.List[object]

    [void]$visited.Add($TargetRootPid)
    $queue.Enqueue($TargetRootPid)

    while ($queue.Count -gt 0) {
        $pidVal = $queue.Dequeue()
        $parentRec = $null
        if ($byPid.ContainsKey($pidVal)) {
            $parentRec = $byPid[$pidVal]
            $treeRecords.Add($parentRec)
        } elseif ($pidVal -eq $TargetRootPid) {
            $parentRec = [pscustomobject]@{
                pid          = $TargetRootPid
                parentPid    = [uint32]0
                name         = "unknown"
                creationDate = $null
            }
            $treeRecords.Add($parentRec)
        }

        if ($childrenByParent.ContainsKey($pidVal)) {
            foreach ($childPid in $childrenByParent[$pidVal]) {
                $childRec = $byPid[$childPid]
                # Guard against Windows PID reuse: a genuine child cannot be created before its parent.
                if ($null -ne $parentRec -and $null -ne $parentRec.creationDate -and $null -ne $childRec.creationDate) {
                    if ($childRec.creationDate -lt $parentRec.creationDate) {
                        continue
                    }
                }
                if ($visited.Add($childPid)) {
                    $queue.Enqueue($childPid)
                }
            }
        }
    }

    $processes = New-Object System.Collections.Generic.List[object]
    $diagnostics = New-Object System.Collections.Generic.List[string]
    [uint64]$totalPrivateBytes = 0
    [uint64]$totalWorkingSetBytes = 0

    foreach ($rec in $treeRecords) {
        $probe = [Win32MemoryProbe.MemoryInspector]::ProbeProcess([uint32]$rec.pid)
        if (-not $probe.Success) {
            $diagnostics.Add(("{0} failed for pid {1} ({2}): Win32 error {3}" -f $probe.Stage, $rec.pid, $rec.name, $probe.Win32Error))
            continue
        }

        $privBytes = [uint64]$probe.PrivateBytes
        $wsBytes = [uint64]$probe.WorkingSetBytes
        $totalPrivateBytes += $privBytes
        $totalWorkingSetBytes += $wsBytes

        $processes.Add([pscustomobject]@{
            pid             = [uint32]$rec.pid
            parentPid       = [uint32]$rec.parentPid
            name            = [string]$rec.name
            privateBytes    = $privBytes
            workingSetBytes = $wsBytes
            privateMb       = (Convert-BytesToMb $privBytes)
            workingSetMb    = (Convert-BytesToMb $wsBytes)
        })
    }

    $webviewPids = @($processes | Where-Object { $_.name -ieq "msedgewebview2.exe" } | ForEach-Object { [uint32]$_.pid })

    return [pscustomobject]@{
        timestamp            = $timestamp
        mainPid              = [uint32]$TargetRootPid
        processCount         = $processes.Count
        webviewProcessCount  = $webviewPids.Count
        webviewPids          = $webviewPids
        totalPrivateBytes    = $totalPrivateBytes
        totalWorkingSetBytes = $totalWorkingSetBytes
        totalPrivateMb       = (Convert-BytesToMb $totalPrivateBytes)
        totalWorkingSetMb    = (Convert-BytesToMb $totalWorkingSetBytes)
        processes            = $processes.ToArray()
        diagnostics          = $diagnostics.ToArray()
    }
}

function Get-HostNativeAppSnapshot {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Label,

        [Parameter(Mandatory = $true)]
        [string[]]$NamePrefixes,

        [Parameter(Mandatory = $false)]
        [AllowEmptyCollection()]
        [uint32[]]$ExcludePids = @(),

        [Parameter(Mandatory = $false)]
        [object]$ProcessSnapshot = $null
    )

    $timestamp = (Get-Date).ToUniversalTime().ToString("o")
    if ($null -eq $ProcessSnapshot) {
        $ProcessSnapshot = Get-AllWin32Processes
    }

    $excludeSet = New-Object System.Collections.Generic.HashSet[uint32]
    foreach ($ep in $ExcludePids) {
        [void]$excludeSet.Add([uint32]$ep)
    }

    $matchedRoots = New-Object System.Collections.Generic.List[uint32]
    foreach ($rec in $ProcessSnapshot) {
        if ($excludeSet.Contains($rec.pid)) { continue }
        if ($rec.name -ilike "zalo-telegram-desktop*") { continue }

        foreach ($prefix in $NamePrefixes) {
            if ($rec.name -ilike "$prefix*") {
                $matchedRoots.Add($rec.pid)
                break
            }
        }
    }

    if ($matchedRoots.Count -eq 0) {
        return [pscustomobject]@{
            app            = $Label
            state          = "not_running_on_host"
            timestamp      = $timestamp
            processCount   = 0
            privateMb      = 0.0
            workingSetMb   = 0.0
            pids           = @()
            diagnostics    = @()
        }
    }

    # Collect unique union of all matched roots + descendants
    $seenPids = New-Object System.Collections.Generic.HashSet[uint32]
    $mergedProcs = New-Object System.Collections.Generic.List[object]
    $diagnostics = New-Object System.Collections.Generic.List[string]
    [uint64]$totalPriv = 0
    [uint64]$totalWs = 0

    foreach ($rootPid in $matchedRoots) {
        $tree = Get-ProcessTreeMemory -TargetRootPid $rootPid -ProcessSnapshot $ProcessSnapshot
        foreach ($d in $tree.diagnostics) {
            $diagnostics.Add($d)
        }
        foreach ($p in $tree.processes) {
            if ($excludeSet.Contains([uint32]$p.pid)) { continue }
            if ($seenPids.Add([uint32]$p.pid)) {
                $mergedProcs.Add($p)
                $totalPriv += [uint64]$p.privateBytes
                $totalWs += [uint64]$p.workingSetBytes
            }
        }
    }

    return [pscustomobject]@{
        app          = $Label
        state        = "running_on_host"
        timestamp    = $timestamp
        processCount = $mergedProcs.Count
        privateMb    = (Convert-BytesToMb $totalPriv)
        workingSetMb = (Convert-BytesToMb $totalWs)
        pids         = @($mergedProcs.ToArray() | ForEach-Object { [uint32]$_.pid })
        diagnostics  = $diagnostics.ToArray()
    }
}

function Get-ReferenceNativeBaseline {
    # Caller-supplied logged-in reference baseline from earlier host measurement
    $zalo = [pscustomobject]@{
        app          = "Zalo PC (Reference Baseline, Electron 43.8.7)"
        processCount = 11
        privateMb    = 1738.4
        workingSetMb = 1658.8
        source       = "caller_supplied_logged_in_reference_baseline"
    }
    $telegram = [pscustomobject]@{
        app          = "Telegram Desktop (Reference Baseline, Qt6)"
        processCount = 1
        privateMb    = 520.3
        workingSetMb = 486.4
        source       = "caller_supplied_logged_in_reference_baseline"
    }
    $combined = [pscustomobject]@{
        app          = "Combined Native Reference Baseline (Zalo PC + Telegram Desktop)"
        processCount = ($zalo.processCount + $telegram.processCount)
        privateMb    = [Math]::Round($zalo.privateMb + $telegram.privateMb, 2)
        workingSetMb = [Math]::Round($zalo.workingSetMb + $telegram.workingSetMb, 2)
        source       = "caller_supplied_logged_in_reference_baseline"
    }

    return [pscustomobject]@{
        zaloPc   = $zalo
        telegram = $telegram
        combined = $combined
    }
}

function Measure-AppAndBaselineRam {
    param(
        [Parameter(Mandatory = $true)]
        [uint32]$TargetRootPid,

        [Parameter(Mandatory = $false)]
        [string]$PhaseLabel = "snapshot"
    )

    $snapshot = Get-AllWin32Processes
    $appTree = Get-ProcessTreeMemory -TargetRootPid $TargetRootPid -ProcessSnapshot $snapshot
    $appPids = @($appTree.processes | ForEach-Object { [uint32]$_.pid })

    $hostZalo = Get-HostNativeAppSnapshot -Label "Zalo* (Live Host Inspection)" -NamePrefixes @("Zalo") -ExcludePids $appPids -ProcessSnapshot $snapshot
    $hostTelegram = Get-HostNativeAppSnapshot -Label "Telegram* (Live Host Inspection)" -NamePrefixes @("Telegram") -ExcludePids $appPids -ProcessSnapshot $snapshot
    $refBaseline = Get-ReferenceNativeBaseline

    $deltaPrivMb = [Math]::Round($refBaseline.combined.privateMb - $appTree.totalPrivateMb, 2)
    $deltaWsMb = [Math]::Round($refBaseline.combined.workingSetMb - $appTree.totalWorkingSetMb, 2)
    $pctPriv = if ($refBaseline.combined.privateMb -gt 0) {
        [Math]::Round(($deltaPrivMb / $refBaseline.combined.privateMb) * 100.0, 2)
    } else { 0.0 }
    $pctWs = if ($refBaseline.combined.workingSetMb -gt 0) {
        [Math]::Round(($deltaWsMb / $refBaseline.combined.workingSetMb) * 100.0, 2)
    } else { 0.0 }

    return [pscustomobject]@{
        phase                  = $PhaseLabel
        timestamp              = $appTree.timestamp
        app                    = $appTree
        hostNativeInspection   = [pscustomobject]@{
            zalo     = $hostZalo
            telegram = $hostTelegram
        }
        referenceBaseline      = $refBaseline
        comparisonVsReference  = [pscustomobject]@{
            privateBytesSavedMb   = $deltaPrivMb
            workingSetSavedMb     = $deltaWsMb
            privateReductionPct   = $pctPriv
            workingSetReductionPct = $pctWs
        }
    }
}

function Format-MemoryComparisonMarkdown {
    param([Parameter(Mandatory = $true)][object]$Report)

    $app = $Report.app
    $hz = $Report.hostNativeInspection.zalo
    $ht = $Report.hostNativeInspection.telegram
    $ref = $Report.referenceBaseline
    $cmp = $Report.comparisonVsReference

    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("### Windows RAM Measurement Report ($($Report.phase))")
    $lines.Add("")
    $lines.Add("- **Timestamp (UTC)**: ``$($Report.timestamp)``")
    $lines.Add("- **App Main PID**: ``$($app.mainPid)`` (Tree Processes: ``$($app.processCount)``, WebView2 Children: ``$($app.webviewProcessCount)``)")
    $lines.Add("")
    $lines.Add("| Subject | Source / State | Processes | Private Bytes (MB) | Working Set (MB) |")
    $lines.Add("|---|---|---:|---:|---:|")
    $lines.Add(("| **Unified Tauri v2 App** (``zalo-telegram-desktop.exe`` + WebView2) | Live Win32 ``K32GetProcessMemoryInfo`` | {0} | {1:N2} | {2:N2} |" -f $app.processCount, $app.totalPrivateMb, $app.totalWorkingSetMb))
    $lines.Add(("| Host ``Zalo*`` check | ``{0}`` @ ``{1}`` | {2} | {3:N2} | {4:N2} |" -f $hz.state, $hz.timestamp, $hz.processCount, $hz.privateMb, $hz.workingSetMb))
    $lines.Add(("| Host ``Telegram*`` check | ``{0}`` @ ``{1}`` | {2} | {3:N2} | {4:N2} |" -f $ht.state, $ht.timestamp, $ht.processCount, $ht.privateMb, $ht.workingSetMb))
    $lines.Add(("| $($ref.zaloPc.app) | Caller-supplied baseline | {0} | {1:N2} | {2:N2} |" -f $ref.zaloPc.processCount, $ref.zaloPc.privateMb, $ref.zaloPc.workingSetMb))
    $lines.Add(("| $($ref.telegram.app) | Caller-supplied baseline | {0} | {1:N2} | {2:N2} |" -f $ref.telegram.processCount, $ref.telegram.privateMb, $ref.telegram.workingSetMb))
    $lines.Add(("| **$($ref.combined.app)** | Caller-supplied baseline | **{0}** | **{1:N2}** | **{2:N2}** |" -f $ref.combined.processCount, $ref.combined.privateMb, $ref.combined.workingSetMb))
    $lines.Add("")
    $lines.Add(("- **Savings vs Combined Native Reference Baseline**: Private Bytes ``{0:+0.00;-0.00;0.00} MB`` ({1:N2}% reduction), Working Set ``{2:+0.00;-0.00;0.00} MB`` ({3:N2}% reduction)." -f $cmp.privateBytesSavedMb, $cmp.privateReductionPct, $cmp.workingSetSavedMb, $cmp.workingSetReductionPct))

    if ($app.diagnostics -and $app.diagnostics.Count -gt 0) {
        $lines.Add("")
        $lines.Add("**Diagnostics**:")
        foreach ($d in $app.diagnostics) {
            $lines.Add("- $d")
        }
    }

    $lines.Add("")
    $lines.Add("<details><summary>Process Tree Breakdown ($($app.processCount) processes)</summary>")
    $lines.Add("")
    $lines.Add("| PID | Parent PID | Process Name | Private Bytes (MB) | Working Set (MB) |")
    $lines.Add("|---:|---:|---|---:|---:|")
    foreach ($p in ($app.processes | Sort-Object -Property privateBytes -Descending)) {
        $lines.Add(("| {0} | {1} | ``{2}`` | {3:N2} | {4:N2} |" -f $p.pid, $p.parentPid, $p.name, $p.privateMb, $p.workingSetMb))
    }
    $lines.Add("")
    $lines.Add("</details>")

    return ($lines -join "`n")
}

# Execute main only when invoked directly (not dot-sourced)
if ($MyInvocation.InvocationName -ne '.') {
    $resolvedPid = [uint32]$RootPid
    if ($resolvedPid -eq 0) {
        $proc = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $proc) {
            throw "Target process '$ProcessName' is not running and -RootPid was not specified."
        }
        $resolvedPid = [uint32]$proc.Id
    }

    $report = Measure-AppAndBaselineRam -TargetRootPid $resolvedPid -PhaseLabel "cli_measurement"
    $jsonText = $report | ConvertTo-Json -Depth 8
    $mdText = Format-MemoryComparisonMarkdown -Report $report

    if (-not [string]::IsNullOrWhiteSpace($OutputJsonPath)) {
        $jsonDir = Split-Path -Parent $OutputJsonPath
        if ($jsonDir -and -not (Test-Path $jsonDir)) { New-Item -ItemType Directory -Path $jsonDir -Force | Out-Null }
        Set-Content -Path $OutputJsonPath -Value $jsonText -Encoding UTF8
    }

    if (-not [string]::IsNullOrWhiteSpace($OutputMarkdownPath)) {
        $mdDir = Split-Path -Parent $OutputMarkdownPath
        if ($mdDir -and -not (Test-Path $mdDir)) { New-Item -ItemType Directory -Path $mdDir -Force | Out-Null }
        Set-Content -Path $OutputMarkdownPath -Value $mdText -Encoding UTF8
    }

    if (-not $Quiet) {
        if ($OutputFormat -in @("both", "json")) {
            Write-Output $jsonText
        }
        if ($OutputFormat -in @("both", "markdown")) {
            Write-Output $mdText
        }
    }
}
