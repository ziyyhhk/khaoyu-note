# Khaoyu Note: start the relay locally and expose it only to your Tailscale tailnet.
# Prints the https://<machine>.<tailnet>.ts.net URL to paste into
# Khaoyu Settings > Account > Live sync server URL.

$Port = 8787
if ($env:PORT -match '^\d+$') { $Port = [int]$env:PORT }

$ScriptDir = $PSScriptRoot
if (-not $ScriptDir) { $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$RepoRoot = Split-Path -Parent $ScriptDir
$RelayPath = Join-Path $RepoRoot "cloud\relay.mjs"

function Fail($Message) {
    Write-Host "Error: $Message" -ForegroundColor Red
    exit 1
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail "Node.js not found. Install it from https://nodejs.org and run this script again."
}
if (-not (Get-Command tailscale -ErrorAction SilentlyContinue)) {
    Fail "Tailscale not found. Install it from https://tailscale.com/download and run this script again."
}
if (-not (Test-Path $RelayPath)) {
    Fail "Relay not found at $RelayPath. Run this script from the khaoyu-note repo."
}

function Test-Relay {
    try {
        Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -ErrorAction Stop | Out-Null
        return $true
    } catch {
        return $false
    }
}

if (Test-Relay) {
    Write-Host "Relay already running on port $Port."
} else {
    Write-Host "Starting relay on port $Port..."
    $env:PORT = [string]$Port
    Start-Process -FilePath "node" -ArgumentList "`"$RelayPath`"" -WorkingDirectory $RepoRoot
    for ($i = 0; $i -lt 10; $i++) {
        if (Test-Relay) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not (Test-Relay)) {
        Fail "Relay did not answer on http://127.0.0.1:$Port/health. Port $Port may already be in use by another program."
    }
}

& tailscale serve --bg $Port
if ($LASTEXITCODE -ne 0) {
    Fail "tailscale serve failed. Make sure Tailscale is running and signed in (run 'tailscale status'), then run this script again."
}

$StatusJson = (& tailscale status --json) -join "`n"
if ($LASTEXITCODE -ne 0) {
    Fail "Could not run 'tailscale status --json'. Make sure Tailscale is running and signed in."
}
try {
    $Status = $StatusJson | ConvertFrom-Json
} catch {
    Fail "Could not parse 'tailscale status --json' output."
}
if (-not $Status.Self.DNSName) {
    Fail "Could not determine this machine's tailnet name from 'tailscale status --json'. Make sure Tailscale is running and signed in."
}

$DnsName = ([string]$Status.Self.DNSName).TrimEnd('.')
$Url = "https://$DnsName"

Write-Host ""
Write-Host "Live sync server URL: $Url" -ForegroundColor Cyan
Write-Host "Paste this URL into Khaoyu Settings > Account on this PC and each friend's PC."
Write-Host "Friends must join your tailnet (Tailscale admin console > Users > Invite)."
Write-Host "Then use Share in Khaoyu."
