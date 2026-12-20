# Development only. End users extract the release ZIP.
$ErrorActionPreference = 'Stop'
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $python)) {
    & py -3.12 -m venv (Join-Path $PSScriptRoot '.venv')
    if ($LASTEXITCODE -ne 0) { throw 'Instala Python 3.12 x64 con py.exe.' }
}
& $python -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3,12) and sys.maxsize > 2**32 else 1)'
if ($LASTEXITCODE -ne 0) { throw 'Se requiere Python 3.12 x64.' }
& $python -m pip install --disable-pip-version-check -r (Join-Path $PSScriptRoot 'requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'No se pudieron instalar las dependencias.' }
$build = Join-Path $PSScriptRoot 'build'
New-Item -ItemType Directory -Force $build | Out-Null
$model = 'vosk-model-small-es-0.42'
$archive = Join-Path $build "$model.zip"
if (-not (Test-Path -LiteralPath $archive)) {
    $download = "$archive.partial"
    Invoke-WebRequest "https://alphacephei.com/vosk/models/$model.zip" -UseBasicParsing -OutFile $download
    Move-Item -LiteralPath $download -Destination $archive
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne '09b239888f633ef2f0b4e09736e3d9936acfd810bc65d53fad45261762c6511f') {
    throw "El modelo no coincide con la version verificada. Revisa $archive."
}
Expand-Archive -LiteralPath $archive -DestinationPath $build -Force
