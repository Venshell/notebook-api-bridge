$ErrorActionPreference='Stop'
$port=if ($env:NOTEBOOK_LOCAL_PORT) { $env:NOTEBOOK_LOCAL_PORT } elseif ($env:QWEN4_LOCAL_PORT) { $env:QWEN4_LOCAL_PORT } else { 18766 }
$check=[Net.Sockets.TcpClient]::new()
try { $check.Connect('127.0.0.1', [int]$port); $inUse=$true } catch { $inUse=$false } finally { $check.Dispose() }
if ($inUse) {
    Write-Host "Port $port is already open; no process was stopped. Check the listener with npm run smoke."
    exit 0
}
& node (Join-Path $PSScriptRoot 'src\bridge.mjs')
exit $LASTEXITCODE
