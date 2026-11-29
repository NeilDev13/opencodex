# Launch Windows Codex through the Compose proxy without editing config.toml.
[CmdletBinding()]
param([string] $Model)

$ErrorActionPreference = 'Stop'
$repo = Join-Path $PSScriptRoot ../..
$composeArgs = @('compose', '-f', 'compose.yaml', '-f', 'deployment/compose/desktop.yaml')
$cli = Get-Command codex.exe, codex.cmd -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty Source
if (-not $cli) {
    $package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
    if ($package) {
        $candidate = Join-Path $package.InstallLocation 'app/resources/codex.exe'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $cli = $candidate }
    }
}
if (-not $cli) { throw 'Install the Windows Codex CLI or Codex desktop app first.' }

$previousToken = $env:OPENCODEX_API_AUTH_TOKEN
Push-Location -LiteralPath $repo
try {
    $binding = docker @composeArgs port hub 10100
    if ($LASTEXITCODE -ne 0 -or "$binding" -notmatch '^(?:127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):\d+$') {
        throw 'No supported local port found. Start the stack as described in deployment/compose/README.md.'
    }
    $address = if ("$binding" -match '^\[') { '[::1]' } else { '127.0.0.1' }
    $port = "$binding".Split(':')[-1]
    $token = docker @composeArgs exec -T hub cat /home/bun/.opencodex/service-api-token
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace("$token")) {
        throw 'Could not load the OpenCodex admission token.'
    }
    $env:OPENCODEX_API_AUTH_TOKEN = "$token".Trim()

    $cliArgs = @(
        '--no-daemon'
        '-c', "model_provider='opencodex'"
        '-c', "model_providers.opencodex.name='OpenCodex'"
        '-c', ("model_providers.opencodex.base_url='http://{0}:{1}/v1'" -f $address, $port)
        '-c', "model_providers.opencodex.wire_api='responses'"
        '-c', "model_providers.opencodex.env_key='OPENCODEX_API_AUTH_TOKEN'"
    )
    if ($Model) { $cliArgs += @('--model', $Model) }
    & $cli @cliArgs
    if ($LASTEXITCODE -ne 0) { throw "Codex exited with code $LASTEXITCODE." }
} finally {
    $env:OPENCODEX_API_AUTH_TOKEN = $previousToken
    Pop-Location
}
