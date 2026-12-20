# Same onedir packaging as VMRam95/blablabla feat/windows-local.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'setup.ps1') -Release
# OpenSSL 3 stores the patch after a zero in Python's version tuple.
& $python -c 'import ssl,sys; print(sys.version, ssl.OPENSSL_VERSION, ssl.OPENSSL_VERSION_INFO); sys.exit(0 if sys.version_info[:3] == (3,12,16) and ssl.OPENSSL_VERSION_INFO[:4] == (3,5,0,10) else 1)'
if ($LASTEXITCODE -ne 0) { throw 'El entorno no coincide con las versiones verificadas de Python y OpenSSL.' }
& $python -m pip install --disable-pip-version-check 'pyinstaller==6.22.3' 'pillow==12.1.1'
if ($LASTEXITCODE -ne 0) { throw 'No se pudo instalar PyInstaller.' }
$root = Split-Path $PSScriptRoot -Parent
$icon = Join-Path $root 'Resources\Assets.xcassets\AppIcon.appiconset\icon_256.png'
$app = Join-Path $PSScriptRoot 'app.py'
$version = (Select-String -Path $app -Pattern '^APP_VERSION = "(.+)"').Matches[0].Groups[1].Value
$dist = Join-Path $PSScriptRoot 'dist'
$target = Join-Path $dist 'Memois'
$buildArgs = @(
    '--noconfirm', '--onedir', '--windowed', '--name', 'Memois', '--noupx',
    '--workpath', $build, '--specpath', $build, '--distpath', $dist, '--exclude-module', 'tkinter',
    '--icon', $icon, '--add-data', "$icon;.", '--add-data', "$build\$model;$model",
    '--collect-binaries', 'vosk', '--hidden-import', '_cffi_backend', $app
)
& $python -m PyInstaller @buildArgs
if ($LASTEXITCODE -ne 0) { throw 'No se pudo compilar Memois.' }

# PyInstaller can otherwise resolve a same-named DLL from another program on PATH.
foreach ($dll in 'libcrypto-3-x64.dll', 'libssl-3-x64.dll') {
    $source = Join-Path $build "python\DLLs\$dll"
    $dest = Join-Path $target "_internal\$dll"
    Copy-Item -LiteralPath $source -Destination $dest -Force
    if ((Get-FileHash -LiteralPath $dest).Hash -ne (Get-FileHash -LiteralPath $source).Hash) {
        throw "El paquete no contiene la copia verificada de $dll"
    }
}

$licenses = Join-Path $target 'Licenses'
New-Item -ItemType Directory -Force $licenses | Out-Null
Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination $licenses
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'LICENSE-BlaBlaBla') -Destination $licenses
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'THIRD-PARTY.txt') -Destination $licenses
foreach ($file in 'LEEME.txt', 'Guia-Memois.html', 'HANDOFF.md') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $target
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Prueba de Memois.mp3') -Destination $target
& $python (Join-Path $PSScriptRoot 'licenses.py') $licenses
if ($LASTEXITCODE -ne 0) { throw 'No se pudieron reunir las licencias.' }
foreach ($file in 'Memois.exe', '_internal\python312.dll', '_internal\vosk\libvosk.dll',
    "_internal\$model\am\final.mdl", '_internal\icon_256.png', 'Licenses\LICENSE', 'LEEME.txt',
    'Guia-Memois.html', 'HANDOFF.md', 'Prueba de Memois.mp3') {
    if (-not (Test-Path -LiteralPath (Join-Path $target $file))) { throw "Falta $file" }
}

$zip = Join-Path $build "Memois-v$version-Windows-x64.zip"
$entries = (Get-ChildItem -LiteralPath $target -Force).FullName
& $python -m zipfile -c $zip @entries
if ($LASTEXITCODE -ne 0) { throw 'No se pudo crear el ZIP.' }
$hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  $(Split-Path $zip -Leaf)" | Set-Content -LiteralPath "$zip.sha256" -Encoding ASCII
Write-Host "EXE: $target\Memois.exe"
Write-Host "ZIP: $zip"
Write-Host "SHA256: $hash"
