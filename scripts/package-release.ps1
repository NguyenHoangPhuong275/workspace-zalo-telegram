[CmdletBinding()]
param(
    [switch]$SkipNsis
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path "$PSScriptRoot\..").Path
$AppVersion = (Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json).version
$TauriDir = Join-Path $Root "src-tauri"
$ResourceRuntimeDir = Join-Path $TauriDir "resources\runtime"
$ReleaseDir = Join-Path $Root "release"
$PortableDir = Join-Path $ReleaseDir "ZTChat-Portable"
$NodeExe = (Get-Command node.exe -ErrorAction Stop).Source

function Clear-PeRichHeader {
    param([Parameter(Mandatory = $true)][string]$ExeFile)
    $bytes = [System.IO.File]::ReadAllBytes($ExeFile)
    if ($bytes.Length -lt 256 -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) {
        return $false
    }
    $peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
    if ($peOffset -le 0x80 -or $peOffset -ge $bytes.Length) {
        return $false
    }
    # Locate "Rich" (52 69 63 68) marker between DOS stub (0x80) and PE header
    $richPos = -1
    for ($i = 0x80; $i -le ($peOffset - 8); $i++) {
        if ($bytes[$i] -eq 0x52 -and $bytes[$i + 1] -eq 0x69 -and $bytes[$i + 2] -eq 0x63 -and $bytes[$i + 3] -eq 0x68) {
            $richPos = $i
            break
        }
    }
    if ($richPos -lt 0) {
        return $false
    }
    # Zero Rich header region [0x80 .. richPos + 7] (pure DOS-stub padding before PE\0\0)
    $endPos = [Math]::Min($peOffset - 1, $richPos + 7)
    for ($i = 0x80; $i -le $endPos; $i++) {
        $bytes[$i] = 0
    }
    [System.IO.File]::WriteAllBytes($ExeFile, $bytes)
    return $true
}

Write-Host "=== ZTChat v$AppVersion Protected Packaging Pipeline ===" -ForegroundColor Cyan
Write-Host "Workspace : $Root"
Write-Host "Node      : $NodeExe ($([math]::Round((Get-Item $NodeExe).Length / 1MB, 2)) MB)"

try {
    # 1. Stage standalone Node runtime for self-contained installer & portable build
    New-Item -ItemType Directory -Path $ResourceRuntimeDir -Force | Out-Null
    Copy-Item -Path $NodeExe -Destination (Join-Path $ResourceRuntimeDir "node.exe") -Force

    # 2. Strip local workspace/user paths from compiled Rust binary
    $prevRustFlags = $env:RUSTFLAGS
    $remapFlags = "--remap-path-prefix=$Root=/zt --remap-path-prefix=$env:USERPROFILE=/u"
    $env:RUSTFLAGS = if ($prevRustFlags) { "$prevRustFlags $remapFlags" } else { $remapFlags }

    # 3. Build protected Tauri binary (+ NSIS installer unless -SkipNsis)
    Push-Location $Root
    try {
        if ($SkipNsis) {
            Write-Host "`n[package] Building protected ZTChat.exe (no-bundle)..."
            & pnpm tauri build --no-bundle -- --features protected
        } else {
            Write-Host "`n[package] Building protected ZTChat.exe + NSIS Setup installer..."
            & pnpm tauri build --bundles nsis -c src-tauri/tauri.release.conf.json -- --features protected
        }
        if ($LASTEXITCODE -ne 0) {
            throw "Tauri build failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
        $env:RUSTFLAGS = $prevRustFlags
    }

    $BuiltExe = Join-Path $TauriDir "target\release\ZTChat.exe"
    if (-not (Test-Path $BuiltExe)) {
        throw "Expected binary not found: $BuiltExe"
    }

    # 4. Assemble clean release/ directory
    New-Item -ItemType Directory -Path $ReleaseDir -Force | Out-Null
    if (Test-Path $PortableDir) { Remove-Item $PortableDir -Recurse -Force }
    New-Item -ItemType Directory -Path (Join-Path $PortableDir "runtime") -Force | Out-Null

    $PortableExe = Join-Path $PortableDir "ZTChat.exe"
    Copy-Item -Path $BuiltExe -Destination $PortableExe -Force
    Copy-Item -Path $NodeExe -Destination (Join-Path $PortableDir "runtime\node.exe") -Force

    # 5. Post-packaging PE Rich-Header sanitization (removes MSVC toolchain fingerprint)
    if (Clear-PeRichHeader -ExeFile $PortableExe) {
        Write-Host "`n[protect] Scrubbed PE Rich Header from portable ZTChat.exe"
    }

    # 6. Copy NSIS Setup installer if built
    $NsisDir = Join-Path $TauriDir "target\release\bundle\nsis"
    $FinalSetupExe = $null
    if (-not $SkipNsis -and (Test-Path $NsisDir)) {
        $setupSrc = Get-ChildItem $NsisDir -Filter "*-setup.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($setupSrc) {
            $FinalSetupExe = Join-Path $ReleaseDir "ZTChat-$AppVersion-x64-Setup.exe"
            Copy-Item -Path $setupSrc.FullName -Destination $FinalSetupExe -Force
        }
    }

    # 7. Binary Protection & Plaintext Leak Audit
    Write-Host "`n[audit] Scanning packaged ZTChat.exe for plaintext source/path leaks..."
    $exeBytes = [System.IO.File]::ReadAllBytes($PortableExe)
    $asciiText = [System.Text.Encoding]::ASCII.GetString($exeBytes)
    $forbidden = @(
        "ZaloAdapter",
        "UnifiedStore",
        "TelegramSyncController",
        "flushWorkerBatch",
        "updateChatTypingStatus",
        "D:\Downloads\Coding",
        $env:USERPROFILE
    )
    $leaks = @()
    foreach ($needle in $forbidden) {
        if ($needle -and $asciiText.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $leaks += $needle
        }
    }
    if ($leaks.Count -gt 0) {
        throw "Plaintext leak detected in packaged binary: $($leaks -join ', ')"
    }
    Write-Host "  -> PASS: 0 plaintext source/symbol/path leaks found in ZTChat.exe" -ForegroundColor Green

    # 8. Write SHA-256 manifest
    $checksumLines = @()
    $targets = @($PortableExe)
    if ($FinalSetupExe -and (Test-Path $FinalSetupExe)) { $targets = @($FinalSetupExe) + $targets }
    foreach ($file in $targets) {
        $hash = (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLowerInvariant()
        $rel = $file.Substring($ReleaseDir.Length + 1)
        $sizeMb = [math]::Round((Get-Item $file).Length / 1MB, 2)
        $checksumLines += "$hash  $rel"
        Write-Host "  -> $rel ($sizeMb MB) SHA256=$hash"
    }
    $checksumPath = Join-Path $ReleaseDir "SHA256SUMS.txt"
    [System.IO.File]::WriteAllText($checksumPath, ($checksumLines -join "`n") + "`n", [System.Text.UTF8Encoding]::new($false))

    Write-Host "`n=== Packaging Complete ===" -ForegroundColor Green
} finally {
    # Clean staged 79MB node.exe from src-tauri/resources so repo stays clean
    $resRoot = Join-Path $TauriDir "resources"
    if (Test-Path $resRoot) {
        Remove-Item $resRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
