# Memois para Windows 11 x64

[Descargar el ZIP de Windows 1.0.0](https://github.com/VMRam95/memois/releases/download/windows-v1.0.0/Memois-v1.0.0-Windows-x64.zip) · [SHA-256](https://github.com/VMRam95/memois/releases/download/windows-v1.0.0/Memois-v1.0.0-Windows-x64.zip.sha256)

Extrae el ZIP completo y abre **Memois.exe**. Conserva `_internal` a su lado. La versión portátil del fork de VMRam95 incluye Python, Qt y un modelo de voz en español. No requiere cuenta de GitHub, permisos de administrador ni compilación. El paquete no lleva firma Authenticode. Comprueba el origen y la suma antes de abrirlo.

## Primera reunión

1. Para una prueba sin micrófono, pulsa **Importar audio**, elige **Prueba de Memois.mp3** del ZIP y pulsa **Transcribir**. Busca «calendario» en el historial y vuelve a abrir la aplicación. La muestra es voz sintética de eSpeak NG.
2. Para una reunión, selecciona **Nueva grabación**. Si aparece **Sin dispositivos de audio**, revisa la conexión antes de grabar. Conecta el micrófono y los auriculares, pulsa **Actualizar** y elige las fuentes. El audio del sistema procede de la salida predeterminada de Windows, también si se usan otras aplicaciones.
3. Pulsa **Probar niveles**, habla y comprueba el sonido de la reunión. La prueba descarta el audio. Termínala y pulsa **Grabar**. El indicador flotante permite parar o añadir una captura de una zona.
4. Usa **Ctrl+Mayús+R** para grabar o parar y **Ctrl+Mayús+S** para seleccionar una zona. Los atajos se pueden cambiar en **Ajustes**.
5. Pulsa **Transcribir**, revisa el resultado y usa **Copiar** u **Opciones → Exportar texto**. Las marcas de tiempo saltan al punto correspondiente del audio.

Si una fuente falla, revisa el aviso aunque la otra mantenga la grabación. Si no hay entrada ni salida conectada, puedes seguir importando y transcribiendo archivos. Comprueba los permisos del micrófono para aplicaciones de escritorio en Windows. Las funciones de reproducción necesitan una salida operativa.

## Datos y servicios

- De forma predeterminada el audio se transcribe en el PC con [Vosk en español](https://alphacephei.com/vosk/models). Revisa especialmente cifras y nombres. El modo local no distingue participantes.
- En **Ajustes** puedes seleccionar un [modelo de AssemblyAI](https://www.assemblyai.com/docs/pre-recorded-audio/select-the-speech-model) y guardar tu propia clave. La opción de distinguir voces es para la transcripción por archivo en la nube. Los subtítulos en directo también utilizan AssemblyAI. Estos modos envían audio al proveedor y pueden consumir saldo. La estimación de **Uso** utiliza las [tarifas públicas](https://www.assemblyai.com/pricing) de transcripción por archivo, sin créditos ni descuentos.
- Con una transcripción seleccionada, **Opciones** permite consultar el texto con Claude Code o Codex si su CLI está instalada y autenticada. El envío del texto exige una acción del usuario. Estos programas son opcionales.
- Los audios, textos, capturas y respuestas quedan en `%LOCALAPPDATA%\Memois\Grabaciones` sin cifrar. La clave personal se protege mediante [DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) en `settings.json`. No copies tu perfil a otra persona. Comparte únicamente la descarga del programa.
- Al grabar se escriben segmentos de un minuto. Al parar se reúnen en un WAV de 16 kHz. Al abrir la app se intenta reparar cualquier grabación interrumpida a partir de sus segmentos. Mantén espacio libre para la copia final.
- Al pulsar la X se sale de Memois salvo que actives la opción de mantenerla en la bandeja. Si se está grabando, Memois pregunta antes de parar y guardar. Abrir el acceso directo con Memois en segundo plano recupera la ventana existente.
- Antes de actualizar, sal desde la bandeja. Extrae la nueva versión en una carpeta nueva. Para volver a la anterior, cierra la nueva y abre el ejecutable anterior. Guarda aparte una copia de la carpeta de datos antes de cambiar de versión.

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

Los tests usan Qt fuera del escritorio, audio sintético y respuestas simuladas de AssemblyAI. La prueba local en español procesa el MP3 con el modelo real. En Windows se comprueban además DPAPI y el envío de un atajo a la cola del propio proceso. Una prueba de dispositivos físicos requiere una entrada de micrófono y una salida de sonido operativas.

Se incluyen los términos del [proyecto](../LICENSE), de [BlaBlaBla](LICENSE-BlaBlaBla) y de las [dependencias](THIRD-PARTY.txt).
