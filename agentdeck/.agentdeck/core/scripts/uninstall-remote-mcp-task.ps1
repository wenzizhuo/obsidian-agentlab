<#
.SYNOPSIS
  Stop and remove the Deck Core Remote MCP Windows Scheduled Task and its process.
#>
[CmdletBinding()]
param(
  [string]$TaskName = "Deck Core-Remote-MCP",
  [string]$ProjectRoot = $env:AGENTDECK_HUB_ROOT,
  [string]$StateDir = $env:AGENTDECK_STATE_DIR,
  [string]$PidFile = $env:AGENTDECK_REMOTE_PID_FILE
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

$effectiveStateDir = if ([string]::IsNullOrWhiteSpace($StateDir)) { Join-Path $ProjectRoot ".agentdeck/state" } else { [System.IO.Path]::GetFullPath($StateDir) }
if ([string]::IsNullOrWhiteSpace($PidFile)) {
  $PidFile = Join-Path $effectiveStateDir "remote-mcp.pid"
}

$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
  if ($existingTask.State -eq "Running") {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
  }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "Removed scheduled task '$TaskName'."
} else {
  Write-Host "Scheduled task '$TaskName' was not registered."
}

if (Test-Path $PidFile) {
  $rawPid = (Get-Content -Path $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($rawPid -match '^\d+$') {
    $oldPid = [int]$rawPid
    $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -match '^node') {
      Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
      Write-Host "Stopped Remote MCP process (pid=$oldPid)."
    }
  }
  Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
}
