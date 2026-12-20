# Development only. End users extract the release ZIP.
param([switch]$Release)

$ErrorActionPreference = 'Stop'
$build = Join-Path $PSScriptRoot 'build'
New-Item -ItemType Directory -Force $build | Out-Null

function Get-MemoisArchive([string]$Uri, [string]$File, [string]$Digest) {
    if (-not (Test-Path -LiteralPath $File)) {
        Invoke-WebRequest $Uri -UseBasicParsing -OutFile "$File.partial"
        if ((Get-FileHash -LiteralPath "$File.partial" -Algorithm SHA256).Hash -ne $Digest) {
            throw "Descarga no valida: $File.partial"
        }
        Move-Item -LiteralPath "$File.partial" -Destination $File
    } elseif ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Digest) {
        throw "El archivo no coincide con la version verificada: $File"
    }
}

if ($Release) {
    # Use an isolated, verified CPython with its own supported OpenSSL pair.
    $archive = Join-Path $build 'cpython-3.12.16.tar.gz'
    Get-MemoisArchive 'https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-x86_64-pc-windows-msvc-install_only_stripped.tar.gz' $archive '51ce1061f62891598a63d3adefd55d4e6381ac82f2d2dbc7fe352511789831da'
    & "$env:SystemRoot\System32\tar.exe" -xzf $archive -C $build
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo extraer CPython.' }
    $venv = Join-Path $build 'venv-3.12.16'
    $launcher = Join-Path $build 'python\python.exe'
    $arguments = @()
} else {
    $venv = Join-Path $PSScriptRoot '.venv'
    $launcher = 'py'
    $arguments = @('-3.12')
}
$python = Join-Path $venv 'Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python)) {
    & $launcher @arguments -m venv $venv
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo crear el entorno de Python 3.12 x64.' }
}
& $python -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3,12) and sys.maxsize > 2**32 else 1)'
if ($LASTEXITCODE -ne 0) { throw 'Se requiere Python 3.12 x64.' }
& $python -m pip install --disable-pip-version-check -r (Join-Path $PSScriptRoot 'requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'No se pudieron instalar las dependencias.' }
$model = 'vosk-model-small-es-0.42'
$archive = Join-Path $build "$model.zip"
Get-MemoisArchive "https://alphacephei.com/vosk/models/$model.zip" $archive '09b239888f633ef2f0b4e09736e3d9936acfd810bc65d53fad45261762c6511f'
Expand-Archive -LiteralPath $archive -DestinationPath $build -Force
