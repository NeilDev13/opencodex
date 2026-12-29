# Run in PowerShell 7. Pass --dry-run or --apply explicitly.
[CmdletBinding(DefaultParameterSetName='Preview')]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('claude-code','claude-desktop','claude-agents')]
    [string] $Client,
    [Parameter(Mandatory, ParameterSetName='Preview')]
    [Alias('-dry-run','dry-run')][switch] $DryRun,
    [Parameter(Mandatory, ParameterSetName='Apply')]
    [Alias('-apply')][switch] $Apply,
    [string] $HostDirectory,
    [Alias('-models-only')][switch] $ModelsOnly
)

$ErrorActionPreference = 'Stop'
if ($ModelsOnly -and $Client -ne 'claude-desktop') { throw 'ModelsOnly requires claude-desktop.' }
if (!$HostDirectory) {
    if ($Client -in 'claude-code','claude-agents') {
        $HostDirectory = $env:CLAUDE_CONFIG_DIR
        if (!$HostDirectory) { $HostDirectory = Join-Path $env:USERPROFILE '.claude' }
    } else {
        $HostDirectory = $env:CLAUDE_USER_DATA_DIR
        if (!$HostDirectory) { $HostDirectory = Join-Path $env:LOCALAPPDATA 'Claude-3p' }
    }
}
$destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($HostDirectory)
$service = 'sync-claude'
if ($Client -eq 'claude-agents') {
    $service = 'sync-claude-agents'
    $destination = Join-Path $destination 'agents'
    if (Test-Path -LiteralPath $destination) {
        $attributes = (Get-Item -Force -LiteralPath $destination).Attributes
        if ($attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            throw 'The agents destination must not be a link or junction.'
        }
    }
}
$composeArgs = @('compose', '-f', 'compose.yaml', '-f', 'deployment/compose/desktop.yaml')
Push-Location -LiteralPath (Join-Path $PSScriptRoot ../..)
try {
    $binding = docker @composeArgs port hub 10100
    if ($LASTEXITCODE -ne 0 -or "$binding" -notmatch '^(?:127\.0\.0\.1|0\.0\.0\.0):(\d+)$') {
        throw 'Start the Docker stack as described in deployment/compose/README.md and verify its local port.'
    }
    $port = $Matches[1]
    $exporter = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../export-claude.ts')
    $export = $exporter | docker @composeArgs exec -T hub bun run - $Client
    if ($LASTEXITCODE -ne 0) { throw 'Could not export settings from OpenCodex.' }
    # Validate before creating a missing directory. Do not echo the export.
    $document = ($export -join "`n") | ConvertFrom-Json
    if ($document.client -ne $Client -or $null -eq $document.payload) { throw 'Unexpected hub export.' }
    $runArgs = $composeArgs + @('run','--rm','--no-deps','-T','--build')
    $clientArgs = @($Client,'--port',$port)
    if ($ModelsOnly) {
        if (!(Test-Path -LiteralPath $destination -PathType Container)) { throw 'ModelsOnly requires an existing Desktop home.' }
        $clientArgs += '--models-only'
    }
    if ($Apply -and !(Test-Path -LiteralPath $destination)) {
        [void][System.IO.Directory]::CreateDirectory($destination)
    }
    Write-Host "$Client destination: $destination"
    if (Test-Path -LiteralPath $destination -PathType Container) {
        $access = if ($Apply) { 'rw' } else { 'ro' }
        $runArgs += @('--volume', "${destination}:/host:${access}")
    } elseif ($DryRun -and !(Test-Path -LiteralPath $destination)) {
        $clientArgs += '--empty-home'
    } else { throw 'The host destination must be a directory.' }
    $clientArgs += if ($Apply) { '--apply' } else { '--dry-run' }
    $export | docker @runArgs $service @clientArgs
    if ($LASTEXITCODE -ne 0) { throw 'Claude sync failed.' }
} finally {
    Pop-Location
}
