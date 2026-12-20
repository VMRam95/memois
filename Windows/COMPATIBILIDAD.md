# Funciones de Memois para Windows 11 x64

El punto de comparación es [Memois para macOS](https://github.com/arturogj92/memois/tree/be9e10ced16c75a2762d853606bc737efd2bf75a/Sources/App). El empaquetado y los atajos siguen la [rama de Windows de BlaBlaBla](https://github.com/VMRam95/blablabla/tree/d1430c71076d6ea96c12f31d6d85a2c2dcf8e639/Windows). Esta tabla describe el comportamiento esperado de la versión 1.1.0 y cómo comprobarlo. No sustituye una prueba con dispositivos y cuentas reales.

| Función de Mac | Recorrido en Windows | Cómo comprobarlo |
|---|---|---|
| Menú y ventana principal | Icono de la bandeja, recientes, todas las grabaciones, Ajustes, Compacto y Salir. La X puede mantener la app en la bandeja. | Activa la preferencia, cierra la ventana y recupera la misma instancia desde el acceso directo. |
| Panel flotante | **Compacto** o `Memois.exe --compact`, también si ya está en la bandeja. En Ajustes → Grabación se puede dejar visible en reposo, fijar su posición o restablecerla. | Mueve la barra, abre la ventana y vuelve al panel. Con movimiento libre desactivado se ancla a la pantalla del puntero. |
| Preparación | Nombre, comprobación de micrófono y sistema en dos medidores, selección y actualización de fuentes. | Prueba Esc y confirma que no se ha creado una reunión. Repite con Intro. Es posible desactivar la confirmación. |
| Grabación | Micrófono elegido, salida predeterminada de Windows por WASAPI o ambos. Avisos de pérdida de fuente y de silencio. | Habla y reproduce audio autorizado por separado. Observa ambas barras, para y escucha las dos fuentes en el WAV. |
| Seguimiento | Tiempo, niveles, Foto, Ampliar, Reducir, nombre, subtítulos, avisos y Parar. | Al ampliar cambia el título y el tamaño. Reduce, para y comprueba título y duración en el historial. |
| Atajos globales | Ajustes → Atajos → Cambiar o Restablecer para grabar/parar y capturar una zona. | Cambia ambos, prueba una colisión, guarda, reinicia y verifica las teclas también desde la bandeja. Windows reserva algunas combinaciones. |
| Captura de zona | **Foto** o el atajo durante la grabación. Selección de una zona en la pantalla del puntero. | Selecciona solo material de prueba, comprueba la imagen, copia y salta al instante del audio. Esc cancela. |
| Historial | Barra plegable, Ctrl+F, lista desplazable, filtro de título, texto, fecha, duración y estado. Doble clic para cambiar el nombre. | Filtra, oculta y muestra la lista. Marca una reunión como procesada, vuelve a abrirla y comprueba la marca. |
| Importación y recuperación | Importar audio o arrastrar un archivo. Segmentos locales, recuperación al abrir y **Reparar** para reintentar. | Importa el MP3 de muestra. Prueba interrupción y recuperación solo en un perfil temporal. Los fragmentos se retiran tras guardar correctamente el WAV y sus datos. |
| Reproducción | Onda del archivo, clic o arrastre para saltar, pausa y avance/retroceso de diez segundos. | Mueve la posición, escucha en una salida conectada y pulsa una marca de tiempo. |
| Transcripción | En el equipo con Vosk en español o en la nube con AssemblyAI. Elección de modelo, voces y reanudación de consultas pendientes. | Con el MP3, comprueba «calendario» en local. Para probar voces usa dos hablantes y una clave personal con saldo. |
| Subtítulos | Activación en la preparación o desde Ampliar. Español local sin clave, o AssemblyAI con conexión, idioma y datos enviados. Se conservan el texto y las dimensiones del panel. | Con una fuente autorizada, prueba la activación automática de subtítulos locales y el cambio manual. Desactívalos y comprueba que la grabación continúa. Para probar el servicio externo utiliza tu clave y saldo. |
| Edición y búsqueda | Filtro de voz, nombre de cada voz, resaltado de coincidencias e intervención en curso, flechas de navegación, copiar y exportar. | Filtra una transcripción con varias voces, cambia un nombre y comprueba el texto copiado y exportado. |
| Proyectos | Ajustes → Proyectos. Claude Code y Codex, carpetas, rutas de programa y plantillas por proyecto. Opciones → Consultar con Claude o Codex. | Selecciona el proyecto, revisa el contexto y comprueba la respuesta guardada. Solo con la herramienta instalada, autenticada y permiso para enviar el texto. |
| Preferencias | Inicio con Windows, bandeja, ocultación de la barra de tareas, micrófono, sonido de inicio y fin, privacidad, guía y versiones. | Cambia las preferencias en un perfil de prueba, reinicia y verifica que se conservan. |
| Uso | Estadísticas sobre archivos guardados, transcripciones, modelo, duración y estimación de coste por archivo. | Realiza una transcripción local y verifica que el coste estimado es cero. El saldo del proveedor se consulta en Billing. |
| Eliminación | Opciones → Eliminar grabación o Vaciar para toda la biblioteca. Ambas acciones requieren confirmación. | Cancela primero. Ensaya la eliminación exclusivamente con copias de prueba y comprueba que el audio original importado sigue fuera de Memois. |

## Diferencias de plataforma

- La protección de la clave utiliza DPAPI del usuario de Windows. El audio y el texto se guardan en la carpeta local del usuario. La biblioteca de macOS no se migra automáticamente.
- Windows utiliza su bandeja, sus sonidos, permisos y combinaciones de teclas. La captura de salida depende del dispositivo activo y del controlador WASAPI. Cuando se corta la última fuente, Memois para y conserva el audio recibido.
- La búsqueda de actualizaciones consulta las versiones públicas del fork y abre las descargas. La sustitución de la carpeta es manual para conservar la versión anterior. El ZIP portátil no está firmado.
- El modo local gratuito transcribe y subtitula en español sin identificación de hablantes. Las funciones de red requieren conexión, credenciales y saldo del proveedor. Los programas de proyectos se invocan por petición explícita del usuario en modo de consulta.
- Las pruebas automáticas usan perfiles temporales. Las que inyectan audio, simulan servicios o envían mensajes a la propia cola de Windows no acreditan el funcionamiento físico de altavoces, teclado o micrófonos ni la facturación de terceros.
