<#
.SYNOPSIS
Runs one Time Tracker regression level end to end and returns its result.

.DESCRIPTION
For levels that need Android (full-mobile, full), starts the TimeTrackerRegression emulator headless,
waits for it to boot, runs the level, and shuts the emulator down again. An emulator that was
already running is reused and left running. Only one regression run executes at a time.

Exit code: 0 when every stage passed, 1 when any stage failed or was blocked, 2 when setup failed.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\regression\run.ps1 -Level full
#>
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("fast", "basic", "default", "full-mobile", "full-server", "full-desktop", "full")]
    [string]$Level,
    # Show the emulator window instead of running it headless.
    [switch]$ShowEmulator,
    [int]$BootTimeoutSeconds = 300
)

$ErrorActionPreference = "Stop"
$avd = "TimeTrackerRegression"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { Join-Path $env:LOCALAPPDATA "Android\Sdk" }
$adb = Join-Path $sdk "platform-tools\adb.exe"
$emulatorExe = Join-Path $sdk "emulator\emulator.exe"
$needsEmulator = @("full-mobile", "full") -contains $Level
$log = Join-Path ([IO.Path]::GetTempPath()) ("tt-regression-run-{0}-{1:yyyyMMdd-HHmmss}.log" -f $Level, (Get-Date))

function Write-Step([string]$message) { Write-Host ("[{0:HH:mm:ss}] {1}" -f (Get-Date), $message) }

function Invoke-Adb([string[]]$arguments) {
    # adb reports "device not found" on stderr while booting; Windows PowerShell would turn that into a terminating error.
    $ErrorActionPreference = "Continue"
    $output = & $adb @arguments 2>$null
    if ($null -eq $output) { return "" }
    return ($output | Out-String).Trim()
}

function Find-RegressionEmulator {
    $lines = (Invoke-Adb @("devices")) -split "`r?`n"
    foreach ($line in $lines) {
        if ($line -match '^(emulator-\d+)\s+device$') {
            $serial = $Matches[1]
            $name = ((Invoke-Adb @("-s", $serial, "emu", "avd", "name")) -split "`r?`n")[0].Trim()
            if ($name -eq $avd) { return $serial }
        }
    }
    return $null
}

function Get-FreeEmulatorPort {
    $used = @()
    foreach ($line in ((Invoke-Adb @("devices")) -split "`r?`n")) {
        if ($line -match '^emulator-(\d+)') { $used += [int]$Matches[1] }
    }
    foreach ($port in 5580..5680) {
        if ($port % 2 -ne 0 -or $used -contains $port) { continue }
        $busy = Get-NetTCPConnection -LocalPort $port, ($port + 1) -State Listen -ErrorAction SilentlyContinue
        if (-not $busy) { return $port }
    }
    throw "No free emulator console port between 5580 and 5680"
}

$mutex = New-Object System.Threading.Mutex($false, "Global\TimeTrackerRegressionRun")
$owned = $false
$started = $null
$serial = $null
$exitCode = 2
try {
    try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) {
        Write-Step "Another regression run is in progress; waiting for it to finish"
        try { $owned = $mutex.WaitOne([TimeSpan]::FromHours(3)) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
        if (-not $owned) { throw "Timed out waiting for the other regression run" }
    }

    if ($needsEmulator) {
        foreach ($tool in @($adb, $emulatorExe)) { if (-not (Test-Path $tool)) { throw "Android SDK tool not found: $tool" } }
        & $adb start-server 2>$null | Out-Null
        $serial = Find-RegressionEmulator
        if ($serial) {
            Write-Step "Reusing running $avd emulator $serial (it will be left running)"
        } else {
            $port = Get-FreeEmulatorPort
            $serial = "emulator-$port"
            $emulatorArgs = @("-avd", $avd, "-port", "$port", "-no-snapshot-save", "-no-boot-anim", "-no-audio")
            if (-not $ShowEmulator) { $emulatorArgs += "-no-window" }
            Write-Step "Starting $avd as $serial"
            $started = Start-Process -FilePath $emulatorExe -ArgumentList $emulatorArgs -PassThru -WindowStyle Hidden `
                -RedirectStandardOutput "$log.emulator.out" -RedirectStandardError "$log.emulator.err"
            $deadline = (Get-Date).AddSeconds($BootTimeoutSeconds)
            while ((Invoke-Adb @("-s", $serial, "shell", "getprop", "sys.boot_completed")) -ne "1") {
                if ($started.HasExited) { throw "Emulator exited during boot (code $($started.ExitCode)); see $log.emulator.err" }
                if ((Get-Date) -gt $deadline) { throw "Emulator did not finish booting within $BootTimeoutSeconds seconds" }
                Start-Sleep -Seconds 2
            }
            # Animations slow UI checks down and make their timing less predictable.
            foreach ($setting in @("window_animation_scale", "transition_animation_scale", "animator_duration_scale")) {
                Invoke-Adb @("-s", $serial, "shell", "settings", "put", "global", $setting, "0") | Out-Null
            }
            Write-Step "Emulator booted"
        }
    }

    $npmArgs = "run test:regression -- --level $Level"
    if ($serial) { $npmArgs += " --serial $serial" }
    Write-Step "Running regression level $Level (log: $log)"
    Push-Location $repo
    try {
        cmd /c "npm $npmArgs 2>&1" | Tee-Object -FilePath $log | ForEach-Object { Write-Host $_ }
        $exitCode = if ($LASTEXITCODE -eq 0) { 0 } else { 1 }
    } finally {
        Pop-Location
    }
} catch {
    Write-Host "SETUP FAILED: $($_.Exception.Message)"
    $exitCode = 2
} finally {
    if ($started) {
        Write-Step "Shutting down $serial"
        Invoke-Adb @("-s", $serial, "emu", "kill") | Out-Null
        if (-not $started.WaitForExit(30000)) {
            Stop-Process -Id $started.Id -Force -ErrorAction SilentlyContinue
            Get-CimInstance Win32_Process -Filter "ParentProcessId = $($started.Id)" -ErrorAction SilentlyContinue |
                ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        }
    }
    if ($owned) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

$result = switch ($exitCode) { 0 { "PASSED" } 1 { "FAILED" } default { "SETUP FAILED" } }
Write-Host ""
Write-Host "RESULT: $result (level $Level, exit $exitCode)"
Write-Host "Log: $log"
exit $exitCode
