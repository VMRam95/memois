# Memois para Windows 11 x64

[Guía visual en español](https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Guia-Memois.html) · [PDF para imprimir](https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Guia-Memois.pdf) · [Instrucciones para Claude](HANDOFF.md) · [Funciones de Windows y Mac](COMPATIBILIDAD.md)

[Descargar el ZIP de Windows 1.1.0](https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Memois-v1.1.0-Windows-x64.zip) · [SHA-256](https://github.com/VMRam95/memois/releases/download/windows-v1.1.0/Memois-v1.1.0-Windows-x64.zip.sha256)

Extrae el ZIP completo y abre **Memois.exe**. Conserva `_internal` a su lado. La versión portátil del fork de VMRam95 incluye Python, Qt y un modelo de voz en español. No requiere cuenta de GitHub, permisos de administrador ni compilación. El paquete no lleva firma Authenticode. Comprueba el origen y la suma antes de abrirlo.

Abre **Guia-Memois.html** en la carpeta extraída o pulsa **F1** en Memois. La guía incluye una comprobación del ZIP, una prueba sin micrófono, cómo crear una clave opcional y qué hacer si falla un dispositivo. Puedes consultarla sin conexión e imprimirla.

## Primera reunión

1. Para una prueba sin micrófono, pulsa **Importar audio**, elige **Prueba de Memois.mp3** del ZIP y pulsa **Transcribir**. Busca «calendario» en el historial y vuelve a abrir la aplicación. La muestra es voz sintética de eSpeak NG.
2. Para una reunión, selecciona **Nueva grabación**. Si aparece **Sin dispositivos de audio**, revisa la conexión antes de grabar. Conecta el micrófono y los auriculares, pulsa **Actualizar** y elige las fuentes. El audio del sistema procede de la salida predeterminada de Windows, también si se usan otras aplicaciones.
3. Pulsa **Compacto** para usar la barra flotante o sigue en la ventana principal. Con **Grabar** se abre la preparación. Comprueba los dos niveles y pulsa **Intro** para empezar o **Esc** para cancelar. La preparación descarta el audio. Puedes desactivarla en **Ajustes → Grabación** y usar **Probar niveles** manualmente.
4. Mientras grabas, usa **Foto** para guardar una zona o **Ampliar** para cambiar el título, ver niveles, activar subtítulos y cambiar el tamaño. Arrastra la barra por el fondo para moverla. **Reducir** recupera la barra y **Abrir** recupera la ventana grande. Se pueden restablecer la posición y el tamaño en **Ajustes → Grabación**.
5. Usa **Ctrl+Mayús+R** para preparar, cancelar o parar y **Ctrl+Mayús+S** para seleccionar una zona durante la grabación. Usa **Ajustes → Atajos → Cambiar** o **Restablecer** para cada acción. Pulsa **Guardar ajustes** y comprueba que ambas combinaciones quedan libres y son distintas.
6. Pulsa **Transcribir**, revisa el resultado y usa **Copiar** u **Opciones → Exportar texto**. Las marcas de tiempo, la onda de sonido y las capturas permiten saltar por el audio. Puedes buscar dentro del texto y en el historial.

Si una fuente falla, revisa el aviso aunque la otra mantenga la grabación. Si no hay entrada ni salida conectada, puedes seguir importando y transcribiendo archivos. Comprueba los permisos del micrófono para aplicaciones de escritorio en Windows. Las funciones de reproducción necesitan una salida operativa.

## Datos y servicios

- De forma predeterminada la transcripción y los subtítulos usan [Vosk en español](https://alphacephei.com/vosk/models) en este PC. Activa los subtítulos durante la preparación, desde **Ampliar** o en **Ajustes → Transcripción** para cada nueva grabación local. Revisa especialmente cifras y nombres. El modo local no distingue participantes.
- En **Ajustes → Transcripción** puedes seleccionar un [modelo de AssemblyAI](https://www.assemblyai.com/docs/pre-recorded-audio/select-the-speech-model) y guardar tu propia clave. La opción de distinguir voces es para la transcripción por archivo en la nube. Si eliges un modelo de AssemblyAI, los subtítulos en directo usan ese proveedor. Tanto la transcripción como los subtítulos de la nube envían audio y consumen saldo. La estimación de **Uso** utiliza las [tarifas públicas](https://www.assemblyai.com/pricing) de transcripción por archivo, sin créditos ni descuentos.
- Si necesitas una [clave nueva de AssemblyAI](https://www.assemblyai.com/dashboard/api-keys), sigue los [pasos de registro](HANDOFF.md#clave-opcional-de-assemblyai). La [prueba de la API](https://support.assemblyai.com/articles/5370767329-can-i-sign-up-for-free) ofrece crédito limitado. Para seguir sin coste, elige el modo local y guarda los ajustes. Nunca pegues la clave en un chat.
- Con una transcripción seleccionada, **Opciones** permite consultar el texto con Claude Code o Codex si su CLI está instalada y autenticada. El envío del texto exige una acción del usuario. Estos programas son opcionales. En **Ajustes → Proyectos** puedes guardar carpetas, rutas y plantillas por separado. Tras editar una plantilla, pulsa **Añadir proyecto** o **Actualizar proyecto** y **Guardar ajustes**. La respuesta se conserva en **Opciones**.
- Los audios, textos, capturas y respuestas quedan en `%LOCALAPPDATA%\Memois\Grabaciones` sin cifrar. La clave personal se protege mediante [DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) en `settings.json`. No copies tu perfil a otra persona. Comparte únicamente la descarga del programa.
- Al grabar se escriben segmentos de un minuto. Al parar se reúnen en un WAV de 16 kHz. Al abrir la app se intenta reparar cualquier grabación interrumpida a partir de sus segmentos. Mantén espacio libre para la copia final.
- Al pulsar la X se sale de Memois salvo que actives la opción de mantenerla en la bandeja. Si se está grabando, Memois pregunta antes de parar y guardar. Abrir el acceso directo con Memois en segundo plano recupera la ventana existente.
- **Ajustes → General → Buscar actualizaciones** consulta el repositorio público. Antes de actualizar, sal desde la bandeja. Extrae la nueva versión en una carpeta nueva. Para volver a la anterior, cierra la nueva y abre el ejecutable anterior. Guarda aparte una copia de la carpeta de datos antes de cambiar de versión.

- Para abrir directamente el panel desde un acceso directo, añade ` --compact` después de la ruta del ejecutable entre comillas. `--background` inicia en la bandeja. Si Memois ya está en ejecución, el segundo inicio recupera su ventana o el panel si usas `--compact`.

## Desarrollo

El cliente sigue la [rama de Windows de BlaBlaBla](https://github.com/VMRam95/blablabla/tree/d1430c71076d6ea96c12f31d6d85a2c2dcf8e639/Windows), con Qt, DPAPI, atajos nativos y un paquete PyInstaller en carpeta. La captura de Memois añade micrófono y [WASAPI loopback](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording) con un reloj común. La interfaz macOS se mantiene en `Sources/`.

Solo para desarrollar. Desde la raíz en Windows 11 con CPython 3.12 x64 y el lanzador `py`, usa PowerShell.

```powershell
.\Windows\setup.ps1
.\Windows\.venv\Scripts\python.exe -B -m unittest discover -s Windows -p "test_*.py" -v
.\Windows\build.ps1
```

El primer paso prepara el entorno y valida la descarga del modelo. `Windows\run.cmd` ejecuta desde fuentes.

Para distribuir basta con `Windows\build.ps1`. Usa un entorno separado con [CPython 3.12.16 para Windows x64](https://github.com/astral-sh/python-build-standalone/releases/tag/20261215), verifica el archivo por SHA-256 y copia su pareja de DLL de OpenSSL 3.5.10. Genera `Windows\dist\Memois\Memois.exe`, el ZIP y su suma en `Windows\build`. Para probar el mismo entorno usa `Windows\build\venv-3.12.16\Scripts\python.exe` en el comando de pruebas.

Para conservar capturas aisladas de las pruebas, asigna a `MEMOIS_TEST_SHOTS` una carpeta absoluta de pruebas ya creada solo en la sesión de test. Las imágenes se obtienen de las ventanas Qt de prueba con un perfil temporal. No se captura el escritorio del usuario.

Los tests usan Qt fuera del escritorio, audio sintético y respuestas simuladas de AssemblyAI. Las pruebas locales en español procesan el MP3 con el modelo real tanto por archivo como en directo con datos de audio inyectados. El segundo caso verifica también que la aplicación no solicite clave y que no utilice los clientes de red. En Windows se comprueban además DPAPI y el envío de un atajo a la cola del propio proceso. Una prueba de dispositivos físicos requiere una entrada de micrófono y una salida de sonido operativas.

Se incluyen los términos del [proyecto](../LICENSE), de [BlaBlaBla](LICENSE-BlaBlaBla) y de las [dependencias](THIRD-PARTY.txt).
