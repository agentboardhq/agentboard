$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$requiredKeys = @('POSTGRES_PASSWORD', 'BOARD_RUNTIME_PASSWORD', 'BOARD_API_TOKEN', 'BLOB_ACCESS_KEY', 'BLOB_SECRET_KEY')
if (Test-Path -LiteralPath '.env') {
    $content = Get-Content -LiteralPath '.env' -Raw
    $missing = @($requiredKeys | Where-Object { $content -notmatch "(?m)^$($_)=.+$" })
    if ($missing.Count) { throw "Existing .env left unchanged. Missing values: $($missing -join ', '). See docs/local-setup.md; do not rotate credentials on an existing board." }
    Write-Host '.env already exists; left unchanged.'
    exit 0
}
function New-Secret {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}
$content = "BIND_IP=127.0.0.1`nBOARD_PORT=8080`nPOSTGRES_PASSWORD=$(New-Secret)`nBOARD_RUNTIME_PASSWORD=$(New-Secret)`nBOARD_API_TOKEN=$(New-Secret)`nBLOB_ACCESS_KEY=$(New-Secret)`nBLOB_SECRET_KEY=$(New-Secret)`n"
# Exclusive creation prevents a concurrent setup from replacing credentials after another instance starts.
$stream = [IO.File]::Open((Join-Path (Get-Location) '.env'), [IO.FileMode]::CreateNew)
try {
    $bytes = [Text.Encoding]::ASCII.GetBytes($content)
    $stream.Write($bytes, 0, $bytes.Length)
} finally { $stream.Dispose() }
Write-Host 'Created .env with random credentials and loopback binding. Keep it private.'
Write-Host 'Next: follow docs/local-setup.md to start the board and provision your first agent.'
