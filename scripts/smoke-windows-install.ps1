param(
    [Parameter(Mandatory = $true)]
    [string] $Installer
)

$ErrorActionPreference = 'Stop'
$installDirectory = Join-Path $env:RUNNER_TEMP "Chorux-Smoketest"
$application = $null
try {
    $setup = Start-Process -FilePath (Resolve-Path $Installer).Path -ArgumentList "/S /D=$installDirectory" -Wait -PassThru
    if ($setup.ExitCode -ne 0) { throw "NSIS exited with code $($setup.ExitCode)" }

    $exe = Join-Path $installDirectory "chorux-desktop.exe"
    $sidecar = Join-Path $installDirectory "chorux-server.exe"
    $ui = Join-Path $installDirectory "ui/index.html"
    foreach ($file in @($exe, $sidecar, $ui)) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing installed file: $file" }
    }

    $env:CHORUX_PROVIDER = 'mock'
    $application = Start-Process -FilePath $exe -PassThru
    $ready = $false
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        if ($application.HasExited) { throw "Chorux exited with code $($application.ExitCode)" }
        try {
            $health = Invoke-RestMethod -Uri 'http://127.0.0.1:4317/api/health' -TimeoutSec 2
            $ready = $health.ok -eq $true
            if ($ready) { break }
        } catch {
            Start-Sleep -Milliseconds 500
        }
    }
    if (-not $ready) { throw 'The installed Chorux server did not become ready' }
    $page = Invoke-WebRequest -Uri 'http://127.0.0.1:4317/' -TimeoutSec 5
    if ($page.Content -notmatch 'id="root"') { throw 'The installed application did not serve its bundled UI' }
    Write-Host 'Chorux installed, started, and served its bundled UI.'
} finally {
    if ($application -and -not $application.HasExited) {
        & taskkill.exe /PID $application.Id /T /F
    }
}
