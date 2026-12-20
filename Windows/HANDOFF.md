# Memois 1.1.0 para Windows 11 x64

[Descargar la guía visual](https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Guia-Memois.html) · [Descargar el programa](https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Memois-v1.1.0-Windows-x64.zip) · [Consultar la versión](https://github.com/VMRam95/memois/releases/tag/windows-v1.1.0)

Puedes empezar sin cuenta de GitHub, sin programar y sin clave. La transcripción y los subtítulos en español funcionan en tu equipo. Comparte únicamente la guía y los enlaces públicos. La carpeta de datos contiene las grabaciones y las preferencias de quien utiliza la aplicación.

## Para pegar en Claude

```text
Instala Memois 1.1.0 en Windows 11 x64 en mi sesión de usuario. Usa la versión pública del fork VMRam95/memois, sin cuenta de GitHub, sin compilar y sin permisos de administrador.

Guía visual
https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Guia-Memois.html

ZIP
https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Memois-v1.1.0-Windows-x64.zip

Suma de verificación
https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Memois-v1.1.0-Windows-x64.zip.sha256

Descarga ambos archivos, calcula el SHA-256 del ZIP y compáralo con la suma publicada. Si difieren, detente. Conserva cualquier versión anterior, sus ajustes y grabaciones. Si ya hay una grabación activa, espera a que termine. Extrae todo en una carpeta nueva bajo %LOCALAPPDATA%\Programs\Memois\1.1.0. No sobrescribas una carpeta existente. Mantén _internal junto a Memois.exe. Crea accesos directos a ese ejecutable en el escritorio y el menú Inicio. No desactives protecciones de Windows.

Comprueba la instalación con Prueba de Memois.mp3 y Español local. Busca «calendario», reinicia y verifica que el texto sigue ahí. Abre Compacto y revisa Ajustes → Atajos. Si faltan dispositivos, informa de cuáles faltan. Para grabar el micrófono o la pantalla pide mi permiso antes.

Mantén Español local para los archivos y los subtítulos. Evita el envío a servicios externos. La guía explica cómo activar AssemblyAI si lo decido. Yo introduciré la clave en Memois. No la pidas por chat ni la copies en archivos o capturas. Devuélveme la ruta instalada, la suma comprobada, las pruebas realizadas y cualquier limitación.
```

## Si lo haces tú

1. Guarda el ZIP y su [archivo de comprobación](https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Memois-v1.1.0-Windows-x64.zip.sha256) en la misma carpeta. El programa está empaquetado para Windows 11 x64 y carece de firma Authenticode. Comprueba el origen y la suma antes de abrirlo.
2. En la carpeta de descarga, haz clic derecho en el espacio vacío y elige **Abrir en Terminal**. En PowerShell ejecuta este bloque. Solo lee los dos archivos. Si la comprobación falla, detente.

```powershell
$zip = 'Memois-v1.1.0-Windows-x64.zip'
$expected = ((Get-Content -LiteralPath "$zip.sha256" -Raw -ErrorAction Stop).Trim() -split '\s+')[0]
$actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256 -ErrorAction Stop).Hash
if ($expected -notmatch '^[a-fA-F0-9]{64}$' -or $actual -ne $expected) {
    throw 'La suma no coincide. No abras el archivo.'
}
Write-Output 'El ZIP coincide con la suma publicada.'
```

3. Si ya tienes Memois, termina cualquier grabación y elige **Salir** en la bandeja. Conserva la versión anterior y haz una copia privada de `%LOCALAPPDATA%\Memois`. Haz clic derecho en el ZIP y elige **Extraer todo** en una carpeta nueva de tu usuario.
4. Abre **Memois.exe**. Deja **_internal** en la misma carpeta. Si una política de seguridad impide abrir el programa, consulta a quien administra el equipo. La aplicación se distribuye con Python, Qt y el modelo local.
5. Pulsa **Importar audio**, elige **Prueba de Memois.mp3** y pulsa **Transcribir**. Busca **calendario**. Vuelve a abrir Memois para verificar el historial. Esta prueba admite equipos sin micrófono.
6. Para grabar, conecta micrófono y salida de audio. En **Compacto → Grabar** comprueba las barras. Intro confirma y Esc cancela la preparación. El atajo de grabar y parar es **Ctrl + Mayús + R**. Durante la grabación, **Ctrl + Mayús + S** selecciona una zona. Para cambiarlos usa **Ajustes → Atajos → Cambiar → Guardar ajustes**.
7. Para ver el texto en directo, marca **Subtítulos en directo** durante la preparación o pulsa **Ampliar** mientras grabas. En **Español local** funciona sin conexión. Puedes activar los subtítulos locales al comenzar cada grabación en **Ajustes → Transcripción**.
8. Si algo falla tras actualizar, cierra la nueva versión desde la bandeja y abre el ejecutable anterior. Conserva la carpeta de datos y la copia de seguridad. No restaures la copia sobre grabaciones más recientes.

## Clave opcional de AssemblyAI

La transcripción y los subtítulos en español funcionan sin clave. Para distinguir participantes en un archivo o trabajar con otros idiomas puedes usar AssemblyAI. Memois para Windows no admite claves de ElevenLabs.

1. Abre el [registro de AssemblyAI](https://www.assemblyai.com/dashboard/signup). Puedes utilizar Google o tu correo. Completa la verificación que te indique el proveedor. Si ya tienes cuenta, [inicia sesión](https://www.assemblyai.com/dashboard/login).
2. En [API Keys](https://www.assemblyai.com/dashboard/api-keys), usa **Create New API Key**, ponle el nombre **Memois Windows** y confirma con **Create**. Copia la clave desde el panel. Si ya aparece una clave personal, también puedes usarla. [Ayuda oficial sobre las claves](https://support.assemblyai.com/articles/7562135267-how-to-get-your-api-key).
3. En **Memois → Ajustes → Transcripción**, pega la clave solo en **Clave de AssemblyAI**. Selecciona **AssemblyAI STT 3.7** o **Universal-2** y activa la distinción de voces si la necesitas. Pulsa **Guardar ajustes**. El campo queda oculto y Windows protege la clave para tu usuario.
4. Para verificar la clave, importa otra copia de la muestra sintética del ZIP. Pulsa **Transcribir** y aprueba el envío solo si aceptas que se consuma saldo. Guardar la clave por sí solo no confirma que sea válida. Con un modelo de AssemblyAI, los subtítulos en directo se activan por separado y también envían audio.
5. Consulta el saldo en **Billing** del [panel del proveedor](https://www.assemblyai.com/dashboard). La [prueba gratuita](https://support.assemblyai.com/articles/5370767329-can-i-sign-up-for-free) ofrece hasta 50 USD en crédito según las condiciones publicadas. Al agotarlo, vuelve a **Español local** y pulsa **Guardar ajustes** para continuar sin coste. Para utilizar solo la prueba evita activar un plan de pago. [Tarifas vigentes](https://www.assemblyai.com/pricing).
6. Para quitar la clave del PC, marca **Eliminar la clave guardada**, selecciona **Español local** y guarda. Para invalidar una clave compartida por error, elimínala también en el panel de AssemblyAI y crea otra.

## Privacidad y soporte

- Las grabaciones, capturas y textos se conservan en `%LOCALAPPDATA%\Memois\Grabaciones` sin cifrado propio. Evita compartir el perfil, las claves y los archivos de reuniones. Comprueba que tienes autorización para grabar y compartir contenido.
- El uso de asistentes de programación es opcional. **Ajustes → Proyectos** permite elegir carpeta, plantilla y ruta de Claude Code o Codex en el equipo Windows. Configurar el programa con la ayuda de Claude es independiente de instalar esos asistentes. Una sesión remota necesita acceso autorizado a ese Windows para instalar allí una aplicación de escritorio.
- La guía se abre también con **F1** en la ventana principal y está incluida en la descarga. El código de la edición Windows se encuentra en [feat/windows-local](https://github.com/VMRam95/memois/tree/feat/windows-local/Windows). Consulta la [tabla de funciones](https://github.com/VMRam95/memois/blob/feat/windows-local/Windows/COMPATIBILIDAD.md) para probar los demás recorridos.
