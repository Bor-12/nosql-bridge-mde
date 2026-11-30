#Requires -Version 7.3
param(
    [ValidateSet('all', 'small', 'large', 'errors')][string] $Dataset = 'all',
    [ValidateRange(1, 1000000)][int] $LargeCount = 10000,
    [switch] $TrimLarge
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$compose = Join-Path $PSScriptRoot '../../infra/compose.floci.yaml'
$trim = if ($TrimLarge) { '1' } else { '0' }
Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'products.js') |
    docker compose -f $compose exec -T -e "BRIDGE_DATASET=$Dataset" -e "BRIDGE_LARGE_COUNT=$LargeCount" `
        -e "BRIDGE_TRIM_LARGE=$trim" mongodb mongosh --quiet --file /dev/stdin
