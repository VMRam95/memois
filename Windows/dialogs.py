"""Small modal dialogs for user choices that do not change the selected meeting."""
import sys
from pathlib import Path

import native
import offline
import speech
from library import clock
from PySide6.QtCore import Qt, QUrl
from PySide6.QtGui import QDesktopServices, QImageReader, QKeySequence, QPixmap
from PySide6.QtNetwork import QNetworkAccessManager, QNetworkRequest
from PySide6.QtWidgets import (
    QApplication,
    QCheckBox,
    QDialog,
    QFormLayout,
    QKeySequenceEdit,
    QLineEdit,
    QMessageBox,
    QScrollArea,
    QSizePolicy,
    QTabWidget,
    QTextBrowser,
    QWidget,
)
from widgets import Choice, button, field, frame, label, layout, row

RECORD = "Ctrl+Shift+R"
SCREENSHOT = "Ctrl+Shift+S"


SOUNDS = {"SystemAsterisk": "Información", "SystemExclamation": "Aviso", "SystemHand": "Alerta",
          "SystemQuestion": "Pregunta", "SystemDefault": "Predeterminado", "Notification.Default": "Notificación"}
RELEASES = "https://github.com/VMRam95/memois/releases"


def play_sound(alias):
    if native.WINDOWS and alias in SOUNDS:
        import winsound
        try:
            winsound.PlaySound(alias, winsound.SND_ALIAS | winsound.SND_ASYNC)
        except RuntimeError:
            return False
    return True


def guide_path():
    root = Path(sys.executable).parent if getattr(sys, "frozen", False) else Path(__file__).parent
    return root / "Guia-Memois.html"


def open_guide():
    QDesktopServices.openUrl(QUrl.fromLocalFile(str(guide_path())))


class Settings(QDialog):
    def __init__(self, parent):
        super().__init__(parent)
        self.setWindowTitle("Ajustes de Memois")
        self.setMinimumSize(568, 434)
        self.resize(654, 568)
        self.data = parent.settings.copy()
        box = layout(self, pad=18)
        box.addLayout(row(label("Ajustes", "title"), None, button("Guía de Memois", open_guide, "link")))
        self.tabs = QTabWidget()
        self.tabs.setAccessibleName("Secciones de ajustes")
        box.addWidget(self.tabs, 1)
        self.transcription_tab()
        self.shortcuts_tab()
        self.recording_tab()
        self.general_tab()
        from projects import ProjectSettings
        self.projects = ProjectSettings(self, self.data)
        self.tabs.addTab(self.projects, "Proyectos")
        box.addWidget(frame("rule"))
        box.addLayout(row(button("Cancelar", self.reject), None,
                          button("Guardar ajustes", self.save, "accent")))

    def tab(self, title):
        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QScrollArea.NoFrame)
        page = QWidget()
        page.setObjectName("page")
        scroll.setWidget(page)
        self.tabs.addTab(scroll, title)
        return layout(page, pad=12, gap=11)

    def transcription_tab(self):
        box = self.tab("Transcripción")
        box.addWidget(label("Dónde transcribir", "section"))
        self.model = Choice()
        self.model.addItem("Español local · sin conexión", offline.MODE)
        self.model.addItem("AssemblyAI STT 3.7 · automático", speech.BEST)
        self.model.addItem("Universal-2", speech.STANDARD)
        self.model.setCurrentIndex(max(0, self.model.findData(self.data.get("model"))))
        self.model.setAccessibleName("Modelo de transcripción")
        box.addWidget(self.model)
        self.diarize = QCheckBox("Distinguir las voces de los participantes")
        self.diarize.setChecked(self.data.get("speakers", True))
        box.addWidget(self.diarize)
        self.local_subtitles = self.setting(box, "Activar subtítulos locales al empezar a grabar", "local_subtitles")
        self.model_help = label("", "muted", True)
        box.addWidget(self.model_help)
        self.model.currentIndexChanged.connect(self.update_diarization)
        self.update_diarization()
        box.addWidget(frame("rule"))
        box.addLayout(row(label("Clave de AssemblyAI", "section"), None,
                          button("Obtener clave", lambda: QDesktopServices.openUrl(
                              QUrl("https://www.assemblyai.com/dashboard/api-keys")), "link")))
        self.key = field("Pega aquí tu clave personal")
        self.key.setEchoMode(QLineEdit.Password)
        if self.data.get("key"):
            self.key.setPlaceholderText("Clave guardada · escribe para cambiarla")
        self.forget = QCheckBox("Eliminar la clave guardada")
        self.forget.setVisible(bool(self.data.get("key")))
        self.forget.toggled.connect(self.key.setDisabled)
        box.addWidget(self.key)
        box.addWidget(self.forget)
        box.addWidget(label("Windows protege la clave para tu usuario. Con AssemblyAI, tanto la transcripción "
                            "como los subtítulos envían audio al proveedor y consumen saldo.", "muted", True))
        box.addStretch()

    def shortcuts_tab(self):
        box = self.tab("Atajos")
        box.addWidget(label("Atajos globales", "section"))
        box.addWidget(label("Pulsa Cambiar y presiona la combinación completa. Los atajos se activan al guardar, "
                            "también si Memois está en la bandeja.", "muted", True))
        self.shortcuts = {}
        for title, key, default in [("Grabar y parar", "hotkey", RECORD),
                                    ("Capturar una zona", "photo_key", SCREENSHOT)]:
            control = QKeySequenceEdit(QKeySequence(self.data.get(key, default)))
            control.setMaximumSequenceLength(1)
            control.setAccessibleName(title)
            self.shortcuts[key] = control
            box.addWidget(label(title, "section"))
            edit = button("Cambiar", lambda checked=False, c=control: c.setFocus())
            edit.setAccessibleName("Cambiar · " + title)
            reset = button("Restablecer", lambda checked=False, c=control, d=default:
                           c.setKeySequence(QKeySequence(d)), "link")
            reset.setAccessibleName("Restablecer · " + title)
            reset.setToolTip(default)
            line = layout(horizontal=True)
            line.addWidget(control, 1)
            line.addWidget(edit)
            line.addWidget(reset)
            box.addLayout(line)
        box.addWidget(label("Usa Ctrl o Alt y otra tecla. Puedes añadir Mayús. Las dos combinaciones deben "
                            "ser distintas. La captura solo está activa durante una grabación.", "muted", True))
        box.addStretch()

    def setting(self, box, title, key, default=False):
        control = QCheckBox(title)
        control.setChecked(self.data.get(key, default))
        box.addWidget(control)
        return control

    def recording_tab(self):
        box = self.tab("Grabación")
        box.addLayout(row(label("Micrófono", "section"), None, button("Actualizar", self.refresh_mics, "link")))
        self.mic = Choice()
        self.mic.setAccessibleName("Micrófono preferido")
        self.mic.setSizePolicy(QSizePolicy.Ignored, QSizePolicy.Fixed)
        self.refresh_mics()
        box.addWidget(self.mic)
        self.confirm = self.setting(box, "Confirmar el micrófono antes de grabar", "confirm", True)
        self.always = self.setting(box, "Mostrar el indicador también en reposo", "always_panel")
        self.movable = self.setting(box, "Mover el panel compacto libremente", "free_position", True)
        self.reset_position = button("Restablecer posición y tamaño", self.reset_panel, "link")
        box.addWidget(self.reset_position, 0, Qt.AlignLeft)
        box.addWidget(frame("rule"))
        self.effects = self.setting(box, "Sonidos al iniciar y parar", "effects", True)
        self.sounds = {}
        form = QFormLayout()
        for title, key, default in [("Al iniciar", "start_sound", "SystemAsterisk"),
                                    ("Al parar", "stop_sound", "SystemDefault")]:
            control = Choice()
            control.setAccessibleName("Sonido · " + title)
            for alias, text in SOUNDS.items():
                control.addItem(text, alias)
            control.setCurrentIndex(max(0, control.findData(self.data.get(key, default))))
            self.sounds[key] = control
            preview = button("Escuchar", lambda checked=False, c=control: play_sound(c.currentData()))
            preview.setAccessibleName("Escuchar · " + title)
            for item in (control, preview):
                item.setEnabled(self.effects.isChecked())
                self.effects.toggled.connect(item.setEnabled)
            form.addRow(title, row(control, preview))
        box.addLayout(form)
        box.addStretch()

    def refresh_mics(self):
        main = self.parent()
        current = self.mic.currentData() if self.mic.count() else main.mic.currentData()
        if self.mic.count():
            main.refresh_devices()
        self.mic.clear()
        for i in range(main.mic.count()):
            self.mic.addItem(main.mic.itemText(i), main.mic.itemData(i))
        self.mic.setCurrentIndex(max(0, self.mic.findData(current)))

    def reset_panel(self):
        self.data.pop("position", None)
        self.data.pop("panel_size", None)
        self.reset_position.setText("Se restablecerá al guardar")

    def general_tab(self):
        box = self.tab("General")
        self.autostart = self.setting(box, "Iniciar en la bandeja al entrar en Windows", "startup")
        self.autostart.setEnabled(bool(getattr(sys, "frozen", False)))
        self.tray = self.setting(box, "Mantener Memois en la bandeja al cerrar la ventana", "tray")
        self.hide_icon = self.setting(box, "Ocultar el icono de la barra de tareas", "hide_icon")
        self.hide_icon.setEnabled(self.parent().tray is not None)
        box.addWidget(frame("rule"))
        box.addWidget(label("Permisos de Windows", "section"))
        box.addWidget(label("Permite el acceso al micrófono de las aplicaciones de escritorio. Para capturar "
                            "una zona, selecciónala durante la grabación. Pulsa Esc para cancelar.", "muted", True))
        box.addLayout(row(button("Privacidad del micrófono", lambda: QDesktopServices.openUrl(
            QUrl("ms-settings:privacy-microphone"))), button("Sonido", lambda: QDesktopServices.openUrl(
            QUrl("ms-settings:sound"))), None))
        box.addWidget(frame("rule"))
        version = self.parent().application_version
        self.updates = button("Buscar actualizaciones", self.check_updates)
        box.addLayout(row(label(f"Memois {version}", "section"), None, self.updates))
        self.update_result = label("La consulta comprueba las versiones de Windows en GitHub.", "muted", True)
        box.addWidget(self.update_result)
        self.download_url = RELEASES
        self.download = button("Ver descargas públicas", lambda: QDesktopServices.openUrl(
                               QUrl(self.download_url)), "link")
        box.addWidget(self.download, 0, Qt.AlignLeft)
        box.addStretch()

    def check_updates(self):
        import json
        import re
        self.updates.setEnabled(False)
        self.download.setText("Ver descargas públicas")
        self.download_url = RELEASES
        self.update_result.setText("Consultando GitHub…")
        self.network = QNetworkAccessManager(self)
        request = QNetworkRequest(QUrl("https://api.github.com/repos/VMRam95/memois/releases"))
        request.setTransferTimeout(12000)
        reply = self.network.get(request)

        def finish():
            self.updates.setEnabled(True)
            try:
                releases = json.loads(bytes(reply.readAll()))
                versions = [item["tag_name"][9:] for item in releases if not item["prerelease"]
                            and not item.get("draft") and re.fullmatch(r"windows-v[0-9]+\.[0-9]+\.[0-9]+", item["tag_name"])]
                latest = max(versions, key=version_parts)
                if version_parts(latest) > version_parts(self.parent().application_version):
                    self.update_result.setText(f"Disponible la versión {latest}. Comprueba la suma y extrae el ZIP en otra carpeta.")
                    self.download_url = RELEASES + "/tag/windows-v" + latest
                    self.download.setText(f"Ver ZIP y suma de la versión {latest}")
                else:
                    self.update_result.setText("Tienes la versión más reciente de Windows.")
            except (TypeError, KeyError, ValueError):
                self.update_result.setText("No se pudo consultar la versión. Puedes abrir las descargas públicas.")
            reply.deleteLater()
            self.network.deleteLater()

        reply.finished.connect(finish)

    def update_diarization(self):
        local = self.model.currentData() == offline.MODE
        self.diarize.setVisible(not local)
        self.local_subtitles.setVisible(local)
        self.model_help.setText("Transcripción y subtítulos en español sin cuenta ni clave. No distingue voces."
                                if local else "Este modelo requiere tu clave y saldo en AssemblyAI.")

    def save(self):
        try:
            shortcut, photo = [item.keySequence().toString() for item in self.shortcuts.values()]
            native.check_shortcuts(shortcut, photo)
            key = self.key.text().strip()
            if key and (not key.isascii() or not key.isprintable() or " " in key):
                raise ValueError("Revisa la clave. No debe tener espacios ni saltos de línea.")
            self.projects.save()
            if self.forget.isChecked():
                self.data.pop("key", None)
            elif key:
                self.data["key"] = native.protect_key(key)
            self.data.update(model=self.model.currentData(), speakers=self.diarize.isChecked(),
                             local_subtitles=self.local_subtitles.isChecked(),
                             hotkey=shortcut, photo_key=photo, mic=self.mic.currentData(),
                             startup=self.autostart.isChecked(), tray=self.tray.isChecked(),
                             confirm=self.confirm.isChecked(), free_position=self.movable.isChecked(),
                             effects=self.effects.isChecked(), always_panel=self.always.isChecked(),
                             hide_icon=self.hide_icon.isChecked(),
                             **{k: c.currentData() for k, c in self.sounds.items()})
            self.accept()
        except (ValueError, OSError) as exc:
            QMessageBox.warning(self, "Ajustes", str(exc))


def answer(parent, tool, project, text):
    dialog = QDialog(parent)
    dialog.setWindowTitle(f"Respuesta de {tool}")
    dialog.resize(640, 480)
    box = layout(dialog, pad=18)
    box.addWidget(label(f"Respuesta de {tool}", "title"))
    if project:
        box.addWidget(label(project, "muted", True))
    body = QTextBrowser()
    body.setOpenLinks(False)
    body.setPlainText(text)
    box.addWidget(body, 1)
    box.addLayout(row(button("Copiar respuesta", lambda: QApplication.clipboard().setText(text)),
                      None, button("Cerrar", dialog.accept, "accent")))
    dialog.exec()


def screenshots(parent, meeting):
    dialog = QDialog(parent)
    dialog.setWindowTitle("Capturas de la reunión")
    dialog.resize(720, 510)
    box = layout(dialog, pad=14)
    shots = meeting.data["screens"]
    choice = Choice()
    choice.setAccessibleName("Captura de pantalla")
    for i, shot in enumerate(shots, 1):
        choice.addItem(f"Captura {i} de {len(shots)}  ·  {clock(shot['at'])}")
    box.addWidget(choice)
    area = QScrollArea()
    area.setWidgetResizable(True)
    area.setMinimumSize(360, 185)
    image = label()
    image.setAlignment(Qt.AlignCenter)
    area.setWidget(image)
    box.addWidget(area, 1)

    def show_picture():
        path = meeting.shot(choice.currentIndex() + 1)
        reader = QImageReader(str(path), b"png")
        size = reader.size()
        picture = QPixmap()
        if path.is_file() and not path.is_symlink() and size.isValid():
            if not zoom.isChecked():
                reader.setScaledSize(size.scaled(size.boundedTo(area.viewport().size()), Qt.KeepAspectRatio))
            picture = QPixmap.fromImage(reader.read())
        if picture.isNull():
            image.setText("No se pudo leer esta captura.")
        else:
            image.setPixmap(picture)
        copy.setEnabled(not picture.isNull())

    def jump():
        parent.player.setPosition(round(shots[choice.currentIndex()]["at"] * 1000))
        dialog.accept()
        if parent.player.playbackState() != parent.player.PlaybackState.PlayingState:
            parent.play_pause()

    def copy_picture():
        path = meeting.shot(choice.currentIndex() + 1)
        if path.is_file() and not path.is_symlink():
            pixmap = QPixmap(str(path), "PNG")
            if not pixmap.isNull():
                QApplication.clipboard().setPixmap(pixmap)

    zoom = QCheckBox("Tamaño real")
    zoom.toggled.connect(show_picture)
    copy = button("Copiar imagen", copy_picture)
    box.addLayout(row(zoom, copy, button("Ir al audio", jump), None, button("Cerrar", dialog.accept, "accent")))
    choice.currentIndexChanged.connect(show_picture)
    dialog.show()
    show_picture()
    dialog.exec()


def version_parts(version):
    return tuple(map(int, version.split(".")))


def usage(parent):
    dialog = QDialog(parent)
    dialog.setWindowTitle("Uso de Memois")
    dialog.setMinimumWidth(466)
    box = layout(dialog, pad=20, gap=9)
    box.addWidget(label("Uso en este equipo", "title"))
    count = len(parent.meetings)
    done = sum(bool(m.transcript) for m in parent.meetings)
    box.addWidget(label(f"{count} grabaciones · {done} transcritas · {count - done} pendientes", "muted"))
    box.addWidget(label(clock(sum(m.data["seconds"] for m in parent.meetings)), "number"))
    box.addWidget(frame("rule"))
    stats = parent.settings.get("usage", {})
    total = sum(s["count"] for s in stats.values())
    duration = sum(s["seconds"] for s in stats.values())
    box.addWidget(label(f"{total} transcripciones · {clock(duration)}", "section"))
    if parent.settings.get("last_run"):
        box.addWidget(label("Última transcripción · " + parent.settings["last_run"], "muted"))
    for model, runs in stats.items():
        box.addLayout(row(label(model), None, label(f"{runs['count']}  ·  {clock(runs['seconds'])}")))
    cost = sum(s["cost"] for s in stats.values())
    box.addWidget(frame("rule"))
    box.addWidget(label("Consumo estimado de AssemblyAI", "section"))
    box.addWidget(label(f"{cost:.4f} USD", "number"))
    box.addWidget(label(f"De un crédito inicial de 50 USD quedarían {max(50-cost, 0):.2f} USD "
                         "si solo hubieras transcrito estos archivos. La estimación excluye subtítulos, "
                         "otras aplicaciones y tarifas especiales. Consulta tu saldo real en Billing.", "muted", True))
    box.addLayout(row(button("Ver tarifas", lambda: QDesktopServices.openUrl(
        QUrl("https://www.assemblyai.com/pricing")), "link"),
        button("Mi cuenta", lambda: QDesktopServices.openUrl(
            QUrl("https://www.assemblyai.com/dashboard")), "link"), None, button("Cerrar", dialog.accept)))
    dialog.exec()
