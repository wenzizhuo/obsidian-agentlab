<#
.SYNOPSIS
  Install and start a hidden-window Windows Scheduled Task for Deck Core Remote MCP.
.DESCRIPTION
  Registers a per-user logon task with automatic restart on failure using
  wscript.exe //B //Nologo + launch-remote-mcp.vbs so no console window appears.
  All paths, host, and port are parameterized or read from environment variables;
  AGENTDECK_REMOTE_SECRET is read at runtime from the User environment.
#>
[CmdletBinding()]
param(
  [string]$TaskName = "Deck Core-Remote-MCP",
  [string]$ProjectRoot = $env:AGENTDECK_HUB_ROOT,
  [string]$ObsidianDir = $env:AGENTDECK_OBSIDIAN_DIR,
  [string]$StateDir = $env:AGENTDECK_STATE_DIR,
  [string]$BindHost = $(if ($env:AGENTDECK_REMOTE_HOST) { $env:AGENTDECK_REMOTE_HOST } else { "127.0.0.1" }),
  [int]$Port = $(if ($env:AGENTDECK_REMOTE_PORT) { [int]$env:AGENTDECK_REMOTE_PORT } else { 3847 }),
  [string]$NodePath = "",
  [string]$AgentDeckBin = "",
  [string]$LogFile = $env:AGENTDECK_REMOTE_LOG_FILE,
  [string]$PidFile = $env:AGENTDECK_REMOTE_PID_FILE,
  [switch]$NoStart
)

$ErrorActionPreference = "Stop"

$agentDeckRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($ProjectRoot)) {
  $parentDir = Split-Path -Parent $agentDeckRoot
  if ((Split-Path -Leaf $parentDir) -eq ".agentdeck") {
    $ProjectRoot = Split-Path -Parent $parentDir
  } else {
    $ProjectRoot = $agentDeckRoot
  }
}
$ProjectRoot = (Resolve-Path $ProjectRoot).Path

if ([string]::IsNullOrWhiteSpace($ObsidianDir)) {
  $ObsidianDir = $ProjectRoot
}
$ObsidianDir = (Resolve-Path $ObsidianDir).Path

if ([string]::IsNullOrWhiteSpace($AgentDeckBin)) {
  $AgentDeckBin = Join-Path $agentDeckRoot "bin\agentdeck.mjs"
}
$AgentDeckBin = (Resolve-Path $AgentDeckBin).Path

if ([string]::IsNullOrWhiteSpace($NodePath)) {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { $nodeCmd = Get-Command node -ErrorAction SilentlyContinue }
  if (-not $nodeCmd) { throw "Node.js executable not found on PATH. Pass -NodePath explicitly." }
  $NodePath = $nodeCmd.Source
}
$NodePath = (Resolve-Path $NodePath).Path

$effectiveStateDir = if ([string]::IsNullOrWhiteSpace($StateDir)) { Join-Path $ProjectRoot ".agentdeck/state" } else { [System.IO.Path]::GetFullPath($StateDir) }
if ([string]::IsNullOrWhiteSpace($LogFile)) {
  $LogFile = Join-Path $effectiveStateDir "remote-mcp.log"
} else {
  $LogFile = [System.IO.Path]::GetFullPath($LogFile)
}
if ([string]::IsNullOrWhiteSpace($PidFile)) {
  $PidFile = Join-Path $effectiveStateDir "remote-mcp.pid"
} else {
  $PidFile = [System.IO.Path]::GetFullPath($PidFile)
}

$secret = $env:AGENTDECK_REMOTE_SECRET
if ([string]::IsNullOrWhiteSpace($secret)) {
  $secret = [Environment]::GetEnvironmentVariable("AGENTDECK_REMOTE_SECRET", "User")
}
if ([string]::IsNullOrWhiteSpace($secret) -or $secret.Trim().Length -lt 24) {
  throw "AGENTDECK_REMOTE_SECRET (>= 24 chars) must be set in User environment before installing the daemon task."
}

$vbsPath = (Resolve-Path (Join-Path $PSScriptRoot "launch-remote-mcp.vbs")).Path
$wscriptPath = Join-Path $env:SystemRoot "System32\wscript.exe"
if (-not (Test-Path $wscriptPath)) {
  $wscriptCmd = Get-Command wscript.exe -ErrorAction Stop
  $wscriptPath = $wscriptCmd.Source
}

function Quote-WinArg([string]$value) {
  return '"' + ($value -replace '"', '\"') + '"'
}

# Clean up any existing scheduled task and stale remote-mcp process to avoid port conflict.
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
  if ($existingTask.State -eq "Running") {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
  }
}

if (Test-Path $PidFile) {
  $rawPid = (Get-Content -Path $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($rawPid -match '^\d+$') {
    $oldPid = [int]$rawPid
    $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -match '^node') {
      Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 300
    }
  }
  Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
}

Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
  $cmdLine = [string]$_.CommandLine
  if ($cmdLine -and $cmdLine -match 'remote-mcp' -and ($cmdLine -match "--port\s+$Port\b" -or $cmdLine -like "*$AgentDeckBin*")) {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
}

$vbsArgs = @(
  "//B",
  "//Nologo",
  (Quote-WinArg $vbsPath),
  "--node", (Quote-WinArg $NodePath),
  "--bin", (Quote-WinArg $AgentDeckBin),
  "--host", (Quote-WinArg $BindHost),
  "--port", "$Port",
  "--project-root", (Quote-WinArg $ProjectRoot),
  "--obsidian-dir", (Quote-WinArg $ObsidianDir),
  "--log-file", (Quote-WinArg $LogFile),
  "--pid-file", (Quote-WinArg $PidFile)
)
if (-not [string]::IsNullOrWhiteSpace($StateDir)) {
  $vbsArgs += @("--state-dir", (Quote-WinArg $effectiveStateDir))
}

$action = New-ScheduledTaskAction -Execute $wscriptPath -Argument ($vbsArgs -join " ") -WorkingDirectory $ProjectRoot
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -Hidden `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -RestartCount 5 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Registered scheduled task '$TaskName' (hidden window, restart-on-failure=5)."

if (-not $NoStart) {
  Start-ScheduledTask -TaskName $TaskName
  $deadline = (Get-Date).AddSeconds(15)
  $listening = $false
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 400
    try {
      $tcp = New-Object System.Net.Sockets.TcpClient
      $async = $tcp.BeginConnect($BindHost, $Port, $null, $null)
      if ($async.AsyncWaitHandle.WaitOne(300, $false)) {
        $tcp.EndConnect($async)
        $tcp.Close()
        $listening = $true
        break
      }
      $tcp.Close()
    } catch {
      # Keep waiting until deadline.
    }
  }
  $pidText = if (Test-Path $PidFile) { (Get-Content -Path $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim() } else { "pending" }
  if (-not $listening) {
    throw "Scheduled task '$TaskName' started, but ${BindHost}:${Port} did not become reachable within 15s. Check log: $LogFile"
  }
  Write-Host "Started '$TaskName': listening on ${BindHost}:${Port} (pid=$pidText, log=$LogFile)."
}
