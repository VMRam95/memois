"""Memois for Windows."""
import html
import os
import re
import shutil
import sys
from bisect import bisect_right
from datetime import datetime
from pathlib import Path

import capture
import dialogs
import jobs
import native
import offline
import speech
from compact import Compact
from library import EXTENSIONS, Meeting, clock, load_meetings, read_json, save_json
from PySide6.QtCore import QLockFile, QSignalBlocker, Qt, QUrl
from PySide6.QtGui import (
    QColor,
    QCursor,
    QDesktopServices,
    QFont,
    QIcon,
    QKeySequence,
    QPixmap,
    QShortcut,
    QTextCursor,
    QTextFormat,
)
from PySide6.QtMultimedia import QAudioOutput, QMediaPlayer
from PySide6.QtNetwork import QLocalServer, QLocalSocket
from PySide6.QtWidgets import (
    QApplication,
    QCheckBox,
    QFileDialog,
    QInputDialog,
    QListWidget,
    QListWidgetItem,
    QMainWindow,
    QMenu,
    QMessageBox,
    QScrollArea,
    QSizePolicy,
    QStackedWidget,
    QSystemTrayIcon,
    QTextBrowser,
    QTextEdit,
    QWidget,
)
from widgets import (
    ICON,
    STYLE,
    Choice,
    Playback,
    Region,
    Wave,
    button,
    field,
    frame,
    label,
    layout,
    level_bar,
    row,
)

APP_VERSION = "1.1.0"


class App(QMainWindow):
    application_version = APP_VERSION

    def __init__(self, home, desktop=True):
        super().__init__()
        self.setWindowTitle("Memois")
        self.setWindowIcon(QIcon(str(ICON)))
        self.resize(1020, 690)
        self.setMinimumSize(780, 560)
        self.root = home / "Grabaciones"
        self.config = home / "settings.json"
        self.settings = read_json(self.config)
        self.meetings, errors = load_meetings(self.root)
        self.recording = self.work = self.selected = None
        self.region = self.tray = self.keys = None
        self.quitting = False
        self.desktop = desktop
        self.player = QMediaPlayer(self)
        self.output = QAudioOutput(self)
        self.player.setAudioOutput(self.output)
        self.player.errorOccurred.connect(lambda *_: self.notice(
            "No se pudo reproducir. Revisa el archivo y la salida de audio de Windows.", True))
        self.preparing = self.compact_mode = False
        self.after_preview = None
        self.sound_started = False
        self.key_warning = ""
        central = QWidget()
        self.setCentralWidget(central)
        app = layout(central, gap=0)
        header = frame("header")
        top = layout(header, horizontal=True, pad=13)
        logo = label()
        logo.setPixmap(QPixmap(str(ICON)).scaled(50, 50, Qt.KeepAspectRatio, Qt.SmoothTransformation))
        self.side_toggle = button("‹", self.toggle_sidebar)
        self.side_toggle.setFixedWidth(36)
        top.addWidget(self.side_toggle)
        top.addWidget(logo)
        top.addWidget(label("Memois", "brand"))
        top.addStretch()
        self.usage = button("Uso", lambda: dialogs.usage(self), "link")
        self.preferences = button("Ajustes", self.open_settings)
        self.new = button("+  Nueva grabación", self.new_recording, "accent")
        self.compact_button = button("Compacto", self.enter_compact)
        self.compact_button.setToolTip("Usar el panel flotante de Memois")
        for control in [self.compact_button, self.usage, self.preferences, self.new]:
            top.addWidget(control)
        app.addWidget(header)
        app.addWidget(frame("spectrum"))
        self.info = label("", "status", True)
        self.info.hide()
        app.addWidget(self.info)
        main = layout(horizontal=True, gap=0)
        app.addLayout(main, 1)
        self.sidebar = frame("sidebar")
        self.sidebar.setFixedWidth(282)
        left = layout(self.sidebar, pad=14, gap=12)
        self.count = label("0", "muted")
        self.clear_button = button("Vaciar…", self.clear_all, "link")
        self.clear_button.setAccessibleName("Eliminar todas las grabaciones")
        left.addLayout(row(label("Grabaciones", "section"), self.count, None, self.clear_button))
        self.search = field("Buscar título, fecha o texto")
        self.search.setToolTip("Busca también por duración o estado")
        self.search.textChanged.connect(self.filter)
        QShortcut(QKeySequence.Find, self, activated=self.focus_search)
        QShortcut(QKeySequence.HelpContents, self, activated=dialogs.open_guide)
        left.addWidget(self.search)
        self.empty = label("", "muted", True)
        left.addWidget(self.empty)
        self.list = QListWidget()
        self.list.setAccessibleName("Grabaciones guardadas")
        self.list.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.list.currentItemChanged.connect(self.select)
        self.list.itemDoubleClicked.connect(lambda *_: self.rename() if self.selected else None)
        left.addWidget(self.list, 1)
        left.addWidget(frame("rule"))
        self.import_button = button("Importar audio…", self.import_audio)
        left.addWidget(self.import_button)
        self.repair = button("Reparar…", self.retry_recovery, "link")
        self.repair.setToolTip("Volver a buscar y recuperar grabaciones interrumpidas")
        left.addLayout(row(button("Abrir carpeta", lambda: self.open_path(self.root), "link"), None, self.repair))
        main.addWidget(self.sidebar)
        self.show_sidebar(not self.settings.get("collapsed", False))
        self.pages = QStackedWidget()
        main.addWidget(self.pages, 1)
        self.build_recorder()
        self.build_detail()
        self.floating = Compact(self)
        self.live.toggled.connect(self.toggle_captions)
        self.new_recording()
        self.filter()
        self.refresh_devices()
        if errors:
            self.notice("Grabaciones sin abrir. Se han conservado en disco. " + errors[0], True)
        if desktop and native.WINDOWS:
            self.keys = native.Shortcuts()
            QApplication.instance().installNativeEventFilter(self.keys)
            self.register_keys()
            if QSystemTrayIcon.isSystemTrayAvailable():
                self.tray = QSystemTrayIcon(self.windowIcon(), self)
                self.tray.setToolTip("Memois")
                menu = QMenu(self)
                menu.aboutToShow.connect(lambda: self.populate_menu(menu))
                self.tray.setContextMenu(menu)
                self.tray.activated.connect(lambda reason: self.restore() if reason ==
                                            QSystemTrayIcon.Trigger else None)
                self.tray.show()
        self.apply_tray()
        if self.desktop and self.settings.get("always_panel"):
            self.floating.present("idle")
        self.setAcceptDrops(True)

    def apply_tray(self):
        if not self.tray:
            return
        hidden = bool(self.settings.get("hide_icon", False))
        if (self.windowType() == Qt.Tool) != hidden:
            visible = self.isVisible()
            self.setWindowFlags(Qt.Tool if hidden else Qt.Window)
            if visible:
                self.show()

    def populate_menu(self, menu):
        menu.clear()
        menu.addAction("Abrir Memois", self.restore)
        menu.addAction("Modo compacto", self.enter_compact).setEnabled(not self.work)
        command = "Cancelar preparación" if self.preparing else "Parar" if self.recording else "Grabar"
        menu.addAction(command + "\t" + self.shortcut.text(), self.toggle).setEnabled(not self.work)
        menu.addSeparator()
        recent = menu.addMenu("Grabaciones recientes")
        recent.setEnabled(bool(self.meetings) and not self.recording and not self.work and not self.preparing)
        for meeting in self.meetings[:10]:
            status = "Transcrita" if meeting.transcript else "Pendiente"
            title = meeting.name.replace("&", "&&")[:38]
            recent.addAction(f"{title} · {meeting.date} · {clock(meeting.data['seconds'])} · {status}",
                             lambda checked=False, item=meeting: self.open_recent(item))
        menu.addAction("Todas las grabaciones", self.focus_search).setEnabled(not self.recording and not self.work)
        menu.addAction("Ajustes", self.open_settings).setEnabled(self.preferences.isEnabled() and not self.preparing)
        menu.addAction("Guía de Memois", dialogs.open_guide)
        menu.addSeparator()
        menu.addAction("Salir", self.quit_app)

    def open_recent(self, meeting):
        if not self.recording and not self.work and not self.preparing:
            self.restore()
            self.search.clear()
            self.show_meeting(meeting)

    def show_sidebar(self, show):
        self.sidebar.setVisible(show)
        self.side_toggle.setText("‹" if show else "›")
        title = "Ocultar grabaciones" if show else "Mostrar grabaciones"
        self.side_toggle.setAccessibleName(title)
        self.side_toggle.setToolTip(title)

    def toggle_sidebar(self):
        visible = self.sidebar.isHidden()
        self.show_sidebar(visible)
        self.preference(collapsed=not visible)

    def focus_search(self):
        self.restore()
        self.show_sidebar(True)
        self.search.setFocus()
        self.search.selectAll()

    def enter_compact(self):
        if self.work or QApplication.activeModalWidget() or (
                self.recording and self.recording.preview and not self.preparing):
            return
        self.compact_mode = True
        self.hide()
        if not self.preparing:
            self.floating.present(self.panel_mode() if self.recording else "idle")

    def panel_mode(self):
        expanded = self.floating.warning.text() or (self.live.isChecked() and self.settings.get("expand_subtitles", True))
        return "expanded" if expanded else "record"

    def preference(self, **fields):
        try:
            self.save_settings(**fields)
        except OSError as error:
            self.notice(f"No se han guardado las preferencias. {error}", True)

    def idle_panel(self):
        if self.compact_mode or (self.settings.get("always_panel") and not self.quitting):
            self.floating.present("idle")
        else:
            self.floating.hide()
            self.floating.mode = ""

    def build_recorder(self):
        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        recorder = QWidget()
        pane = layout(recorder, gap=0)
        pane.addWidget(scroll, 1)
        self.pages.addWidget(recorder)
        page = QWidget()
        page.setObjectName("page")
        scroll.setWidget(page)
        box = layout(page, pad=20, gap=12)
        box.addWidget(label("Nueva grabación", "title"))
        self.name = field("Nombre de la reunión (opcional)")
        self.name.setMaxLength(160)
        box.addWidget(self.name)
        card = frame("card")
        body = layout(card, pad=16)
        self.state = label("LISTO PARA GRABAR", "eyebrow")
        self.timer = label("00:00", "counter")
        self.timer.setFont(QFont("Consolas"))
        self.wave = Wave()
        body.addWidget(self.state, 0, Qt.AlignCenter)
        body.addWidget(self.timer, 0, Qt.AlignCenter)
        body.addWidget(self.wave)
        self.meters = []
        meters = layout(horizontal=True, gap=14)
        for source, color in [("Micrófono", "#6deb9a"), ("Sistema", "#54e2ef")]:
            meter = level_bar(source, color)
            self.meters.append(meter)
            meters.addWidget(label(source, "muted"))
            meters.addWidget(meter, 1)
        body.addLayout(meters)
        self.caption = label("", "", True)
        self.caption.hide()
        body.addWidget(self.caption)
        box.addWidget(card)
        self.mic = Choice()
        self.mic.setAccessibleName("Micrófono")
        self.mic.setSizePolicy(QSizePolicy.Ignored, QSizePolicy.Fixed)
        self.refresh = button("Actualizar", self.refresh_devices)
        sources = layout(horizontal=True)
        sources.addWidget(self.mic, 1)
        sources.addWidget(self.refresh)
        self.mic.currentTextChanged.connect(self.mic.setToolTip)
        box.addLayout(sources)
        self.system = QCheckBox("Grabar audio del sistema")
        self.system.setChecked(self.settings.get("system", True))
        self.live = QCheckBox("Subtítulos en directo")
        self.live.setChecked(self.default_live())
        box.addLayout(row(self.system, None, self.live))
        self.device_help = label("", "warning", True)
        box.addWidget(self.device_help)
        self.privacy = label("", "muted", True)
        self.live.toggled.connect(self.update_privacy)
        self.update_privacy()
        box.addWidget(self.privacy)
        box.addStretch()
        self.photo = button("Capturar zona", self.screenshot)
        self.photo.hide()
        self.preview = button("Probar niveles", self.preflight)
        self.record = button("●  Grabar", self.toggle, "record")
        self.record.setMinimumSize(125, 44)
        self.shortcut = label(self.settings.get("hotkey", dialogs.RECORD), "muted")
        self.shortcut.setMaximumWidth(145)
        self.shortcut.setWordWrap(True)
        actions = row(self.preview, self.photo, None, self.shortcut, self.record)
        actions.setContentsMargins(20, 10, 20, 16)
        pane.addWidget(frame("rule"))
        pane.addLayout(actions)

    def build_detail(self):
        page = QWidget()
        self.pages.addWidget(page)
        box = layout(page, pad=20, gap=13)
        self.detail_title = label("", "title")
        self.detail_title.setSizePolicy(QSizePolicy.Ignored, QSizePolicy.Preferred)
        self.more = button("Opciones", self.show_menu)
        self.detail_meta = label("", "muted", True)
        headline = layout(horizontal=True)
        headline.addWidget(self.detail_title, 1)
        headline.addWidget(self.more)
        box.addLayout(headline)
        box.addWidget(self.detail_meta)
        playback = frame("card")
        player_box = layout(playback, pad=10, gap=4)
        controls = layout(horizontal=True, gap=8)
        self.play = button("Reproducir", self.play_pause)
        controls.addWidget(self.play)
        self.rewind = button("−10 s", lambda: self.skip(-10000))
        self.forward = button("+10 s", lambda: self.skip(10000))
        self.rewind.setAccessibleName("Retroceder diez segundos")
        self.forward.setAccessibleName("Avanzar diez segundos")
        controls.addWidget(self.rewind)
        controls.addWidget(self.forward)
        controls.addStretch()
        self.position = label("00:00", "muted")
        controls.addWidget(self.position)
        self.slider = Playback()
        self.slider.setAccessibleName("Posición de reproducción")
        self.slider.setRange(0, 0)
        self.slider.setSingleStep(5000)
        self.slider.setPageStep(15000)
        self.slider.valueChanged.connect(self.player.setPosition)
        player_box.addWidget(self.slider)
        player_box.addLayout(controls)
        controls.addWidget(label("/", "muted"))
        self.duration = label("00:00", "muted")
        controls.addWidget(self.duration)
        self.player.durationChanged.connect(self.duration_changed)
        self.player.positionChanged.connect(self.position_changed)
        self.player.playbackStateChanged.connect(lambda state: self.play.setText(
            "Pausa" if state == QMediaPlayer.PlayingState else "Reproducir"))
        box.addWidget(playback)
        self.transcribe = button("Transcribir", self.transcribe_current, "accent")
        self.copy = button("Copiar", self.copy_text)
        self.copy.setToolTip("Copiar transcripción y referencias a las capturas")
        box.addLayout(row(label("Transcripción", "section"), None, self.copy, self.transcribe))
        self.find = field("Filtrar la transcripción")
        self.find.textChanged.connect(self.render_text)
        self.speaker = Choice()
        self.speaker.setAccessibleName("Filtrar por voz")
        self.speaker.currentIndexChanged.connect(self.render_text)
        self.find.setSizePolicy(QSizePolicy.Ignored, QSizePolicy.Fixed)
        self.find.returnPressed.connect(lambda: self.move_match(1))
        self.speaker.setMaximumWidth(140)
        self.match_count = label("", "muted")
        self.previous_match = button("↑", lambda: self.move_match(-1))
        self.next_match = button("↓", lambda: self.move_match(1))
        for item, name in [(self.previous_match, "Coincidencia anterior"), (self.next_match, "Coincidencia siguiente")]:
            item.setFixedWidth(38)
            item.setAccessibleName(name)
            item.setToolTip(name)
        self.visible_turns = []
        self.turn_starts = []
        self.active_turn = self.match = -1
        self.match_widgets = (self.match_count, self.previous_match, self.next_match)
        find_row = layout(horizontal=True, gap=5)
        find_row.addWidget(self.find, 1)
        for item in [*self.match_widgets, self.speaker]:
            find_row.addWidget(item)
        box.addLayout(find_row)
        self.images = button("", self.browse_shots, "link")
        box.addWidget(self.images, 0, Qt.AlignLeft)
        self.text = QTextBrowser()
        self.text.setAccessibleName("Texto de la reunión")
        self.text.setOpenLinks(False)
        self.text.anchorClicked.connect(self.seek_turn)
        box.addWidget(self.text, 1)
        self.detail_status = label("", "muted", True)
        box.addWidget(self.detail_status)

    def notice(self, text="", error=False):
        self.info.setProperty("role", "warning" if error else "status")
        self.info.style().unpolish(self.info)
        self.info.style().polish(self.info)
        self.info.setText(text)
        self.info.setVisible(bool(text))
        if error and self.tray and not self.isVisible():
            self.tray.showMessage("Memois", text, QSystemTrayIcon.Warning)

    def save_settings(self, **fields):
        data = {**self.settings, **fields}
        save_json(self.config, data)
        self.settings = data

    def open_settings(self):
        if self.recording or self.work or self.preparing or QApplication.activeModalWidget():
            return
        if not self.isVisible():
            self.restore()
        if self.keys:
            self.keys.close()
        changed_startup = False
        dialog = None
        before = self.settings.get("startup", False)
        try:
            dialog = dialogs.Settings(self)
            if not dialog.exec():
                return
            data = dialog.data
            if self.keys:
                self.register_keys(data)
            if data["startup"] != before:
                native.startup(data["startup"])
                changed_startup = True
            save_json(self.config, data)
            self.settings = data
            self.live.setChecked(self.default_live())
            self.shortcut.setText(self.settings["hotkey"])
            if data["mic"] is not None and self.mic.findData(data["mic"]) < 0:
                self.mic.insertItem(self.mic.count() - 1, "No disponible · " + data["mic"], data["mic"])
            self.mic.setCurrentIndex(max(0, self.mic.findData(data["mic"])))
            self.apply_tray()
            self.idle_panel()
            self.update_privacy()
            if self.selected:
                self.render_text()
                self.update_model_label()
            self.notice("Ajustes guardados")
        except (OSError, ValueError) as error:
            if self.keys:
                self.keys.close()
            if changed_startup:
                try:
                    native.startup(before)
                except OSError:
                    self.notice("No se pudo restaurar el inicio automático. Revisa los ajustes de Windows.", True)
                    return
            self.notice(f"No se han guardado los ajustes. {error}", True)
        finally:
            if dialog is not None:
                dialog.key.clear()
                dialog.deleteLater()
            if self.keys and not self.keys.actions:
                self.register_keys()

    def register_keys(self, pending=None):
        data = self.settings if pending is None else pending
        for index, key, default, callback in [(0x4D01, "hotkey", dialogs.RECORD, self.toggle),
                                                (0x4D02, "photo_key", dialogs.SCREENSHOT, self.screenshot)]:
            try:
                self.keys.add(index, data.get(key, default), callback)
            except (OSError, ValueError) as error:
                if pending is not None:
                    raise
                self.notice(str(error), True)

    def get_key(self):
        try:
            key = native.unprotect_key(self.settings.get("key", ""))
        except (ValueError, OSError):
            self.notice("No se pudo descifrar la clave. Escríbela de nuevo en Ajustes.", True)
            return ""
        if not key:
            self.notice("Añade tu clave de AssemblyAI en Ajustes para transcribir.", True)
        return key

    def refresh_devices(self):
        selected = self.mic.currentData() if self.mic.count() else self.settings.get("mic", "")
        self.mic.clear()
        self.mic.addItem("Micrófono predeterminado", "")
        try:
            names, output = capture.devices()
            for name in names:
                self.mic.addItem(name, name)
        except (RuntimeError, ImportError, OSError) as exc:
            names, output = [], False
            self.notice(f"No se pudieron consultar los dispositivos de audio. {exc}", True)
        self.ready_text = "LISTO PARA GRABAR" if names or output else "SIN DISPOSITIVOS DE AUDIO"
        self.state.setText(self.ready_text)
        help_text = ""
        if not names and not output:
            help_text = ("Conecta un micrófono o una salida de sonido y pulsa Actualizar. "
                         "También puedes importar y transcribir un archivo.")
        elif not names:
            help_text = "Sin micrófono. Puedes grabar el audio del sistema."
        elif not output:
            help_text = "Sin salida de sonido. Puedes grabar el micrófono."
        self.device_help.setText(help_text)
        self.device_help.setVisible(bool(help_text))
        if selected and self.mic.findData(selected) < 0:
            self.mic.addItem(f"No disponible · {selected}", selected)
        self.mic.addItem("Sin micrófono", None)
        self.mic.setCurrentIndex(self.mic.count() - 1 if selected is None else max(0, self.mic.findData(selected)))

    def local(self):
        return self.settings.get("model", offline.MODE) == offline.MODE

    def default_live(self):
        return self.local() and self.settings.get("local_subtitles", False)

    def update_privacy(self):
        if self.local():
            hint = "Subtítulos en español en este equipo, sin clave ni conexión."
            text = hint if self.live.isChecked() else "Audio y transcripción en español en este equipo. No necesitas conexión."
        else:
            hint = "Los subtítulos envían el audio a AssemblyAI y consumen saldo."
            text = hint if self.live.isChecked() else "El audio se guarda en este equipo. Solo se envía si eliges transcribirlo."
        self.live.setToolTip(hint)
        if hasattr(self, "floating"):
            self.floating.live.setToolTip(hint)
        self.privacy.setText(text)

    def toggle_captions(self, enabled):
        rec = self.recording
        if not enabled and self.key_warning:
            if self.floating.warning.text() == self.key_warning:
                self.floating.set_warning()
            if self.info.text() == self.key_warning:
                self.notice()
            self.key_warning = ""
        if rec and not rec.preview and not rec.stop.is_set():
            if enabled and self.local():
                rec.set_live(local=True)
            elif enabled:
                key = self.get_key()
                if not key or QMessageBox.question(
                        self.floating if self.floating.isVisible() else self, "Subtítulos en directo",
                        "El audio se enviará a AssemblyAI y consumirá saldo hasta que los desactives. ¿Continuar?",
                        QMessageBox.Yes | QMessageBox.No, QMessageBox.No) != QMessageBox.Yes:
                    self.live.setChecked(False)
                    if not key:
                        self.floating.set_warning(self.info.text())
                    return
                rec.set_live(key)
            else:
                rec.set_live("")
                self.caption.hide()
        self.floating.update_captions()

    def live_status(self):
        stream = self.recording.live if self.recording else None
        if self.local():
            return stream.status if stream else "Cargando el modelo local…"
        if not stream:
            return "Conectando a AssemblyAI…"
        language = f" · {stream.language}" if stream.language else ""
        return f"{stream.status}{language} · 16 kHz · {stream.bytes_sent // 1024} KiB enviados"

    def update_model_label(self):
        default = "Español local · sin conexión" if self.local() else "Transcripción con AssemblyAI"
        self.detail_status.setText(self.selected.data.get("model", default))
        if self.selected.data.get("job"):
            self.detail_status.setText("Transcripción enviada a AssemblyAI. Reanuda para consultar su estado.")

    def filter(self):
        with QSignalBlocker(self.list):
            self.list.clear()
            for item in self.meetings:
                if not item.matches(self.search.text()):
                    continue
                length = clock(item.data["seconds"]) if item.data["seconds"] else "—"
                prefix = "✓  " if item.data.get("processed") else ""
                title = self.list.fontMetrics().elidedText(prefix + item.name, Qt.ElideRight,
                                                            self.sidebar.width() - 67)
                entry = QListWidgetItem(f"{title}\n{item.date}    {length}")
                state = "Transcrita" if item.transcript else "Pendiente"
                entry.setToolTip(f"{item.name} · {state}")
                entry.setData(Qt.AccessibleDescriptionRole, state)
                entry.setData(Qt.UserRole, item)
                self.list.addItem(entry)
                if self.selected is item:
                    self.list.setCurrentItem(entry)
            self.count.setText(str(self.list.count()))
            self.clear_button.setVisible(bool(self.meetings))
            self.empty.setText("No hay coincidencias." if self.meetings else
                               "Las reuniones que grabes o importes aparecerán aquí.")
            self.empty.setVisible(self.list.count() == 0)

    def select(self, item, previous):
        if item and not self.recording and not self.preparing and not self.work:
            self.notice()
            self.show_meeting(item.data(Qt.UserRole))

    def new_recording(self):
        if self.work or self.recording or self.preparing:
            return
        self.player.stop()
        self.player.setSource(QUrl())
        self.slider.load()
        self.selected = None
        self.list.setCurrentRow(-1)
        self.pages.setCurrentIndex(0)
        self.new.setDisabled(True)
        self.notice()
        self.name.setFocus()

    def show_meeting(self, meeting):
        self.selected = meeting
        self.pages.setCurrentIndex(1)
        self.new.setEnabled(not self.work)
        self.player.stop()
        self.slider.setRange(0, 0)
        self.slider.load(meeting.audio)
        self.position.setText("00:00")
        self.duration.setText(clock(meeting.data["seconds"]))
        source = QUrl.fromLocalFile(str(meeting.audio))
        if self.player.source() == source:
            self.duration_changed(self.player.duration())
        else:
            self.player.setSource(source)
        with QSignalBlocker(self.find):
            self.find.clear()
        self.detail_title.setText(self.detail_title.fontMetrics().elidedText(
            meeting.name, Qt.ElideRight, max(260, self.width() - self.sidebar.width() - 172)))
        self.detail_title.setToolTip(meeting.name)
        meta = [meeting.date, meeting.audio.suffix[1:].upper()]
        if meeting.data.get("recovered"):
            meta.append("Recuperada")
        if meeting.data.get("processed"):
            meta.append("Procesada")
        count = len(meeting.data.get("screens", []))
        self.images.setVisible(bool(count))
        self.images.setText("Ver captura de pantalla" if count == 1 else f"Ver las {count} capturas de pantalla")
        self.detail_meta.setText("   ·   ".join(meta))
        self.transcribe.setText("Reanudar" if meeting.data.get("job") else
                                "Retranscribir" if meeting.transcript else "Transcribir")
        self.transcribe.setEnabled(not self.work)
        self.copy.setEnabled(bool(meeting.transcript or meeting.data.get("live_text") or
                                  meeting.data.get("screens")))
        names = meeting.data.get("speakers", {})
        with QSignalBlocker(self.speaker):
            self.speaker.clear()
            self.speaker.addItem("Todas las voces", "")
            for speaker in dict.fromkeys(t["speaker"] for t in meeting.data.get("turns", []) if t.get("speaker")):
                self.speaker.addItem(names.get(speaker) or f"Voz {speaker}", speaker)
        self.speaker.setVisible(self.speaker.count() > 1)
        self.find.setVisible(bool(meeting.transcript or meeting.data.get("live_text")))
        self.render_text()
        self.update_model_label()
        self.filter()

    def render_text(self):
        if not self.selected:
            return
        data = self.selected.data
        names = data.get("speakers", {})
        turns = data.get("turns", [])
        query = self.find.text().strip()
        pattern = re.compile(re.escape(query), re.IGNORECASE) if query else None

        def marked(text):
            if not pattern:
                return html.escape(text)
            parts = pattern.split(text)
            matches = pattern.findall(text)
            return html.escape(parts[0]) + "".join(
                '<span style="background-color:#655320;color:#ffefb0">' + html.escape(match)
                + "</span>" + html.escape(tail) for match, tail in zip(matches, parts[1:]))

        voice = self.speaker.currentData()
        self.visible_turns = []
        self.turn_starts = [int(t["start"]) for t in turns]
        lines = []
        for index, turn in enumerate(turns):
            speaker = turn.get("speaker", "")
            title = names.get(speaker) or (f"Voz {speaker}" if speaker else "")
            if voice and speaker != voice:
                continue
            if pattern and not pattern.search(turn["text"] + " " + title):
                continue
            self.visible_turns.append(index)
            ms = self.turn_starts[index]
            lines.append(f'<p><a style="color:#67e4ef" href="time:{ms}">{clock(ms / 1000)}</a>'
                         f' &nbsp; <b>{marked(title)}</b></p>'
                         f'<p style="line-height:140%">{marked(turn["text"])}</p>')
        if not turns:
            live = data.get("live_text")
            if live:
                if not pattern or pattern.search(live):
                    self.visible_turns.append(0)
                    lines.append("<p>Subtítulos en directo</p><p>" + marked(live) + "</p>")
            else:
                message = ("Pulsa Transcribir para obtener el texto en español en este equipo."
                           if self.local() else "Pulsa Transcribir para enviar el audio a AssemblyAI y obtener el texto.")
                lines.append(f'<p style="color:#b1b1bf">{message}</p>')
        self.text.setHtml("".join(lines) or "<p>Sin coincidencias.</p>")
        for control in self.match_widgets:
            control.setVisible(bool(query))
            control.setEnabled(control is self.match_count or len(self.visible_turns) > 1)
        self.active_turn = self.match = -1
        self.match_count.setText("0/0")
        if query:
            self.move_match(1)
        else:
            self.highlight_turn(self.player.position())

    def move_match(self, direction):
        if self.visible_turns and self.find.text().strip():
            count = len(self.visible_turns)
            self.match = (self.match + direction) % count
            self.match_count.setText(f"{self.match + 1}/{count}")
            self.highlight(self.match, "#463b21", True)

    def highlight_turn(self, ms):
        if self.find.text().strip() or not self.turn_starts:
            return
        index = bisect_right(self.turn_starts, ms) - 1
        if index == self.active_turn:
            return
        self.active_turn = index
        if index in self.visible_turns:
            self.highlight(self.visible_turns.index(index), "#19393f",
                           self.player.playbackState() == QMediaPlayer.PlayingState)
        else:
            self.text.setExtraSelections([])

    def highlight(self, index, color, scroll):
        block = self.text.document().findBlockByNumber(index * 2)
        if not block.isValid():
            return
        cursor = QTextCursor(block)
        if scroll:
            self.text.setTextCursor(cursor)
            self.text.ensureCursorVisible()
        selection = QTextEdit.ExtraSelection()
        cursor.movePosition(QTextCursor.NextBlock, QTextCursor.KeepAnchor)
        cursor.movePosition(QTextCursor.EndOfBlock, QTextCursor.KeepAnchor)
        selection.cursor = cursor
        selection.format.setBackground(QColor(color))
        selection.format.setProperty(QTextFormat.FullWidthSelection, True)
        self.text.setExtraSelections([selection])

    def seek_turn(self, url):
        if url.scheme() == "time" and url.path().isdigit():
            self.player.setPosition(int(url.path()))
            self.player.play()

    def skip(self, amount):
        self.player.setPosition(max(0, min(self.player.position() + amount, self.slider.maximum())))

    def play_pause(self):
        if self.player.playbackState() == QMediaPlayer.PlayingState:
            self.player.pause()
        elif self.output.device().isNull():
            self.notice("Conecta unos altavoces o auriculares para reproducir.", True)
        else:
            self.player.play()

    def position_changed(self, ms):
        if not self.slider.isSliderDown():
            with QSignalBlocker(self.slider):
                self.slider.setValue(ms)
        self.position.setText(clock(ms / 1000))
        self.highlight_turn(ms)

    def duration_changed(self, ms):
        if not self.selected or not ms:
            return
        with QSignalBlocker(self.slider):
            self.slider.setRange(0, ms)
        self.duration.setText(clock(ms / 1000))
        if not self.selected.data["seconds"]:
            try:
                self.selected.update(seconds=ms / 1000)
                self.filter()
            except OSError as exc:
                self.notice(str(exc), True)

    def busy(self, active):
        for widget in [self.preferences, self.import_button, self.list, self.more, self.transcribe,
                       self.clear_button, self.repair]:
            widget.setDisabled(active)
        self.new.setEnabled(not active and self.selected is not None)
        self.search.setDisabled(active)
        self.record.setEnabled(not active or bool(self.recording))
        self.preview.setEnabled(not active or bool(self.recording))
        self.compact_button.setEnabled(not self.work and not (self.recording and self.recording.preview))
        self.floating.start.setEnabled(not active)

    def preflight(self):
        if self.recording:
            self.stop()
        elif not self.work:
            self.start(True)

    def toggle(self):
        if self.preparing:
            self.cancel_check()
        elif self.recording:
            self.stop()
        elif not self.work and not QApplication.activeModalWidget():
            if self.selected:
                self.new_recording()
            if self.settings.get("confirm", True):
                self.preparing = True
                self.floating.set_warning()
                self.refresh_devices()
                self.floating.present("check")
                self.restart_check()
            else:
                self.start(False)

    def restart_check(self, refresh=False):
        if not self.preparing:
            return
        self.floating.confirm.setDisabled(True)
        self.floating.set_warning()
        if self.recording:
            self.after_preview = "refresh" if refresh else "retry"
            self.stop()
            return
        if refresh:
            self.refresh_devices()
            self.floating.sync_sources()
        self.start(True)

    def cancel_check(self):
        if not self.preparing:
            return
        self.preparing = False
        self.after_preview = None
        self.live.setChecked(self.default_live())
        self.idle_panel()
        if self.recording:
            self.stop()
        else:
            self.finish_check()

    def reset_controls(self):
        self.preview.setText("Probar niveles")
        self.preview.show()
        self.photo.hide()
        self.photo.setText("Capturar zona")
        self.record.setText("●  Grabar")
        self.record.show()
        self.shortcut.show()
        self.controls_enabled(True)
        self.state.setText(self.ready_text)
        self.timer.setText("00:00")
        self.caption.hide()
        self.update_privacy()
        for meter in self.meters:
            meter.setValue(0)
        self.wave.levels.extend([0] * self.wave.levels.maxlen)
        self.wave.update()

    def finish_check(self):
        self.preparing = False
        self.busy(False)
        self.reset_controls()
        self.idle_panel()
        self.notice()
        self.floating.set_warning()

    def confirm_check(self):
        if not self.preparing or not self.recording or self.recording.stop.is_set():
            return
        if self.live.isChecked() and not self.local() and not self.get_key():
            self.key_warning = self.info.text()
            self.floating.set_warning(self.key_warning)
            return
        self.after_preview = "record"
        self.floating.confirm.setDisabled(True)
        self.stop()

    def controls_enabled(self, enabled):
        for widget in [self.mic, self.system, self.name, self.refresh]:
            widget.setEnabled(enabled)
        self.live.setEnabled(enabled or not self.preparing)

    def start_error(self, message):
        self.notice(message, True)
        if self.preparing:
            self.busy(True)
            self.controls_enabled(False)
            self.floating.set_warning(message)
        elif self.compact_mode:
            self.restore()

    def start(self, preview):
        mic, system = self.mic.currentData(), self.system.isChecked()
        if mic is None and not system:
            self.start_error("Elige un micrófono o activa el audio del sistema.")
            return
        live = self.live.isChecked() and not preview
        cloud_live = live and not self.local()
        key = self.get_key() if cloud_live else ""
        if cloud_live and not key:
            self.start_error(self.info.text())
            return
        try:
            self.save_settings(mic=mic, system=system)
        except OSError as error:
            self.start_error(f"No se puede escribir en la carpeta de Memois. {error}")
            return
        self.notice()
        self.player.stop()
        self.recording = jobs.Recording(self.root, self.name.text(), mic, system, key, preview,
                                        live_local=live and not cloud_live)
        self.recording.levels.connect(self.on_level)
        self.recording.warning.connect(self.recording_warning)
        self.recording.caption.connect(self.on_caption)
        self.recording.finished.connect(self.recorded)
        self.busy(True)
        self.controls_enabled(False)
        self.sound_started = False
        self.state.setText("COMPROBANDO NIVELES" if preview else "CONECTANDO AUDIO")
        self.preview.setVisible(preview and not self.preparing)
        self.preview.setText("Terminar prueba")
        self.privacy.setText("La prueba de niveles no guarda ni envía audio." if preview else self.privacy.text())
        self.record.setText("■  Parar")
        self.record.setVisible(not preview)
        self.shortcut.setVisible(not preview)
        for wave in (self.wave, self.floating.wave):
            wave.levels.extend([0] * wave.levels.maxlen)
        self.floating.caption.clear()
        if not preview:
            self.floating.photo.setText("Foto")
            self.floating.timer.setText("● 00:00")
            self.floating.set_warning()
            self.floating.hide()
            self.floating.stop.setEnabled(True)
            self.floating.photo.setEnabled(False)
        self.recording.start()

    def recording_warning(self, message):
        self.notice(message, True)
        self.floating.set_warning(message)

    def on_level(self, seconds, mic, system):
        if not self.recording or self.recording.stop.is_set():
            return
        self.timer.setText(clock(seconds))
        for value, meter in zip((mic, system), self.meters):
            meter.setValue(round(value * 100))
        self.wave.push(max(mic, system))
        if self.preparing:
            self.floating.update_level(seconds, mic, system)
            self.floating.confirm.setEnabled(True)
        elif not self.recording.preview:
            if not self.sound_started:
                self.sound_started = True
                self.floating.present(self.panel_mode())
                if self.settings.get("effects", True):
                    dialogs.play_sound(self.settings.get("start_sound", "SystemAsterisk"))
            self.state.setText("●  GRABANDO")
            self.photo.show()
            self.floating.photo.setEnabled(True)
            self.floating.update_level(seconds, mic, system)

    def on_caption(self, text):
        if self.recording and self.live.isChecked():
            self.caption.setText(text[-140:])
            self.caption.show()
            self.floating.set_caption(text)

    def stop(self):
        if self.recording and not self.recording.stop.is_set():
            if self.region:
                self.region.reject()
            self.recording.stop.set()
            self.floating.stop.setDisabled(True)
            self.floating.photo.setDisabled(True)
            self.state.setText("FINALIZANDO…")
            self.record.setDisabled(True)
            self.preview.setDisabled(True)
            self.photo.setVisible(False)

    def recorded(self):
        rec = self.recording
        rec.wait()
        self.recording = None
        pending = self.after_preview
        self.after_preview = None
        if self.preparing and not self.quitting:
            rec.deleteLater()
            if pending in ("retry", "refresh"):
                self.restart_check(refresh=pending == "refresh")
                return
            if pending == "record":
                self.preparing = False
                self.floating.hide()
                self.start(False)
                if not self.recording:
                    self.busy(False)
                    self.reset_controls()
                    self.idle_panel()
                return
            self.start_error(rec.error or "Sin señal. Revisa las fuentes y pulsa Actualizar.")
            return
        self.preparing = False
        self.busy(False)
        self.floating.hide()
        if not rec.preview and self.sound_started and self.settings.get("effects", True):
            dialogs.play_sound(self.settings.get("stop_sound", "SystemDefault"))
        self.reset_controls()
        if rec.saved:
            if self.name.text().strip() and self.name.text().strip() != rec.meeting.name:
                try:
                    rec.meeting.update(name=self.name.text().strip())
                except OSError as error:
                    self.notice(f"Se guardó el audio, pero no el cambio de nombre. {error}", True)
            self.name.clear()
            self.live.setChecked(self.default_live())
            self.meetings.insert(0, rec.meeting)
            self.search.clear()
            self.show_meeting(rec.meeting)
            if not self.info.text():
                self.notice("Grabación guardada")
        self.floating.set_warning()
        if not self.quitting:
            self.idle_panel()
        if rec.error:
            self.notice(rec.error, True)
            if not self.isVisible():
                self.restore()
        rec.deleteLater()
        if self.quitting:
            self.close()

    def screenshot(self):
        rec = self.recording
        if not rec or rec.preview or not rec.meeting or rec.stop.is_set() or self.region:
            return
        self.region = Region(QApplication.screenAt(QCursor.pos()) or self.screen(), self)
        self.region.captured.connect(self.save_image)
        self.region.finished.connect(self.end_region)
        self.region.show()

    def save_image(self, pixmap):
        rec = self.recording
        if not rec or rec.stop.is_set():
            return
        meeting = rec.meeting
        screens = meeting.data.get("screens", [])
        name = f"captura-{len(screens) + 1:04}.png"
        try:
            if not pixmap.save(str(meeting.folder / name)):
                raise OSError("No se pudo guardar la captura.")
            meeting.update(screens=screens + [{"file": name, "at": rec.samples / capture.RATE}])
            self.photo.setText(f"Capturas · {len(screens) + 1}")
            self.floating.photo.setText(f"Foto · {len(screens) + 1}")
        except OSError as error:
            self.notice(str(error), True)

    def end_region(self):
        self.region.deleteLater()
        self.region = None

    def execute(self, work, done, message):
        self.work = work
        self.busy(True)
        self.notice(message)

        def finish():
            work.wait()
            self.work = None
            self.busy(False)
            try:
                if work.error:
                    self.notice(work.error, True)
                elif work.result is not None:
                    done(work.result)
            except (OSError, ValueError) as error:
                self.notice(f"No se pudo guardar el resultado. {error}", True)
            finally:
                work.deleteLater()

        work.finished.connect(finish, Qt.QueuedConnection)
        work.start()

    def import_audio(self, path=None):
        if self.recording or self.work or self.preparing:
            return
        if not path:
            types = " ".join("*" + x for x in EXTENSIONS)
            path, _ = QFileDialog.getOpenFileName(self, "Importar audio", "", f"Audio ({types})")
        if not path:
            return

        def imported(meeting):
            self.meetings.insert(0, meeting)
            self.search.clear()
            self.show_meeting(meeting)
            self.notice("Audio importado")

        self.execute(jobs.Work(lambda _: Meeting.import_file(self.root, Path(path))), imported, "Importando audio…")

    def dragEnterEvent(self, event):
        urls = event.mimeData().urls()
        if (len(urls) == 1 and urls[0].isLocalFile() and not self.recording and not self.work
                and Path(urls[0].toLocalFile()).suffix.lower() in EXTENSIONS):
            event.acceptProposedAction()

    def dropEvent(self, event):
        self.import_audio(event.mimeData().urls()[0].toLocalFile())
        event.acceptProposedAction()

    def transcribe_current(self):
        meeting = self.selected
        if not meeting or self.work:
            return
        if self.local() and not meeting.data.get("job"):
            work = jobs.Work(lambda job: offline.transcribe(meeting.audio, job.stop))
            self.execute(work, self.transcribed, "Transcribiendo en español en este equipo…")
            return
        key = self.get_key()
        if not key:
            return
        if not meeting.data.get("job") and QMessageBox.question(
                self, "Confirmar transcripción",
                "Se enviará el audio a AssemblyAI y se consumirá saldo. ¿Continuar?",
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No) != QMessageBox.Yes:
            return
        speakers = self.settings.get("speakers", True)
        model = self.settings.get("model", speech.BEST)
        work = jobs.transcription(meeting, key, model, speakers)
        work.progress.connect(self.progress)
        self.execute(work, self.transcribed, "Preparando transcripción…")

    def progress(self, status, job):
        self.notice(status)
        try:
            self.selected.update(job=job)
            self.transcribe.setText("Reanudar" if job else "Transcribir")
        except OSError as error:
            self.notice(str(error), True)

    def transcribed(self, result):
        seconds = result["seconds"] or self.selected.data["seconds"]
        model = result["model"]
        self.selected.update(job="", turns=result["turns"], speakers={}, model=model,
                             seconds=self.selected.data["seconds"] or seconds)
        self.show_meeting(self.selected)
        stats = self.settings.get("usage", {})
        runs = stats.setdefault(model, {"count": 0, "seconds": 0, "cost": 0.0})
        runs["count"] += 1
        runs["seconds"] += seconds
        rate = 0.15 if model == speech.STANDARD else 0.21
        if model in (speech.STANDARD, speech.BEST):
            runs["cost"] += seconds / 3600 * (rate + (0.02 if self.settings.get("speakers", True) else 0))
        self.save_settings(usage=stats, last_run=datetime.now().strftime("%d/%m/%Y · %H:%M"))
        self.notice("Transcripción guardada")

    def copy_text(self):
        meeting = self.selected
        text = meeting.transcript or meeting.data.get("live_text", "")
        for index, shot in enumerate(meeting.data.get("screens", []), 1):
            text += f"\n[{clock(shot['at'])}] {meeting.shot(index)}"
        QApplication.clipboard().setText(f"# {meeting.name}\n\n{text}")
        self.notice("Texto copiado")

    def show_menu(self):
        meeting = self.selected
        menu = QMenu(self)
        menu.addAction("Cambiar nombre…", self.rename)
        menu.addAction("Quitar marca de procesada" if meeting.data.get("processed") else
                       "Marcar como procesada", lambda: self.change(processed=not meeting.data.get("processed")))
        menu.addAction("Abrir carpeta de la reunión", lambda: self.open_path(meeting.folder))
        if self.speaker.count() > 1:
            speakers = menu.addMenu("Cambiar nombre de una voz")
            for i in range(1, self.speaker.count()):
                key = self.speaker.itemData(i)
                speakers.addAction(self.speaker.itemText(i), lambda checked=False, k=key: self.rename_speaker(k))
        if meeting.transcript or meeting.data.get("live_text"):
            menu.addAction("Exportar texto…", self.export_text)
            menu.addAction("Consultar con Claude o Codex…", self.agent)
        for tool in ("claude", "codex"):
            if (meeting.folder / f"{tool}.txt").is_file():
                menu.addAction(f"Ver respuesta de {tool}", lambda checked=False, t=tool:
                               self.view_answer(t))
        if meeting.data.get("screens"):
            menu.addAction("Ver capturas…", self.browse_shots)
        menu.addSeparator()
        menu.addAction("Eliminar grabación…", self.delete)
        menu.exec(self.more.mapToGlobal(self.more.rect().bottomLeft()))

    def browse_shots(self):
        if self.selected and self.selected.data.get("screens"):
            dialogs.screenshots(self, self.selected)

    def view_answer(self, tool):
        try:
            last = (self.selected.folder / f"{tool}.txt").read_text(encoding="utf-8")
            dialogs.answer(self, tool, self.selected.data.get(f"{tool}_project", ""), last)
        except (OSError, ValueError) as error:
            self.notice(f"No se pudo leer la respuesta. {error}", True)

    def agent(self):
        try:
            import projects
            request = projects.agent_dialog(self, self.selected)
            if not request:
                return
            tool, folder, prompt, project_name = request
            override = projects.override(self.settings, tool)
            path = self.selected.folder / f"{tool}.txt"

            def received(text):
                path.write_text(text, encoding="utf-8")
                self.change(processed=True, **{f"{tool}_project": project_name})
                self.notice(f"Respuesta de {tool} guardada en Opciones.")
                dialogs.answer(self, tool, project_name, text)

            self.execute(jobs.Work(lambda _: jobs.ask_agent(tool, folder, prompt, override)),
                         received, f"Consultando a {tool}…")
        except (ValueError, OSError) as exc:
            self.notice(str(exc), True)

    def export_text(self):
        path, _ = QFileDialog.getSaveFileName(self, "Exportar texto", "Memois.txt", "Texto (*.txt)")
        if path:
            try:
                Path(path).write_text(self.selected.transcript or self.selected.data["live_text"], encoding="utf-8")
                self.notice("Texto exportado")
            except OSError as exc:
                self.notice(str(exc), True)

    def change(self, **fields):
        try:
            self.selected.update(**fields)
            self.show_meeting(self.selected)
        except OSError as exc:
            self.notice(str(exc), True)

    def rename_speaker(self, key):
        names = self.selected.data.get("speakers", {})
        name, ok = QInputDialog.getText(self, "Cambiar voz", "Nombre para la voz " + key,
                                        text=names.get(key, ""))
        if ok:
            self.change(speakers={**names, key: name.strip()[:80]})

    def rename(self):
        name, ok = QInputDialog.getText(self, "Cambiar nombre", "Título de la reunión", text=self.selected.name)
        if ok and name.strip():
            self.change(name=name.strip()[:160])

    def retry_recovery(self):
        if self.work or self.recording or self.preparing:
            return
        selected = self.selected.folder if self.selected else None
        existing = {m.folder for m in self.meetings}
        self.new_recording()

        def restored(result):
            meetings, errors = result
            count = sum(m.folder not in existing for m in meetings)
            self.meetings = meetings
            self.filter()
            if chosen := next((m for m in meetings if m.folder == selected), None):
                self.show_meeting(chosen)
            if errors:
                self.notice("Quedan archivos sin reparar. Se han conservado en disco. " + errors[0], True)
            else:
                self.notice(f"Grabaciones recuperadas: {count}." if count else "No hay grabaciones pendientes de reparar.")

        self.execute(jobs.Work(lambda _: load_meetings(self.root)), restored, "Buscando grabaciones interrumpidas…")

    def clear_all(self):
        if self.work or self.recording or self.preparing or not self.meetings:
            return
        count = len(self.meetings)
        if QMessageBox.question(self, "Eliminar todas las grabaciones",
                f"Se eliminarán las {count} grabaciones, también las que no muestra el filtro, "
                "con su audio, capturas, respuestas y texto. No se puede deshacer. ¿Continuar?",
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No) != QMessageBox.Yes:
            return
        self.remove_meetings(list(self.meetings))

    def delete(self):
        meeting = self.selected
        if QMessageBox.question(self, "Eliminar grabación",
            "Se eliminarán el audio, las capturas y el texto de esta reunión en Memois. "
            "La acción no se puede deshacer. ¿Continuar?", QMessageBox.Yes | QMessageBox.No,
            QMessageBox.No) != QMessageBox.Yes:
            return
        self.remove_meetings([meeting])

    def remove_meetings(self, items):
        self.new_recording()
        try:
            for meeting in items:
                folder = meeting.folder
                if (meeting not in self.meetings or folder.parent != self.root or folder.is_symlink()
                        or folder.is_junction() or not re.fullmatch("[0-9a-f]{32}", folder.name)):
                    raise OSError("La carpeta no se reconoce como una grabación de Memois.")
                shutil.rmtree(folder)
                self.meetings.remove(meeting)
            self.notice("Grabación eliminada" if len(items) == 1 else "Grabaciones eliminadas")
        except OSError as exc:
            self.notice(f"No se pudo completar el borrado. {exc}", True)
        finally:
            self.filter()

    def open_path(self, path):
        if not QDesktopServices.openUrl(QUrl.fromLocalFile(str(path))):
            self.notice("Windows no pudo abrir el archivo o la carpeta.", True)

    def restore(self):
        self.compact_mode = False
        if not self.preparing and not self.recording:
            self.idle_panel()
        self.showNormal()
        self.raise_()
        self.activateWindow()

    def quit_app(self):
        self.quitting = True
        self.close()

    def closeEvent(self, event):
        if self.tray and self.settings.get("tray") and not self.quitting:
            self.hide()
            event.ignore()
            return
        if self.work:
            self.quitting = False
            self.notice("Espera a que termine la operación antes de salir.", True)
            event.ignore()
            return
        if self.preparing:
            self.preparing = False
            self.after_preview = None
        if self.recording:
            event.ignore()
            if self.recording.preview or QMessageBox.question(self, "Salir de Memois",
                    "¿Parar y guardar la grabación antes de salir?", QMessageBox.Yes | QMessageBox.No,
                    QMessageBox.No) == QMessageBox.Yes:
                self.quitting = True
                self.stop()
            else:
                self.quitting = False
            return
        self.player.stop()
        self.player.setSource(QUrl())
        self.slider.load()
        if self.keys:
            self.keys.close()
            QApplication.instance().removeNativeEventFilter(self.keys)
        if self.tray:
            self.tray.hide()
        self.floating.hide()
        self.floating.deleteLater()
        event.accept()
        if self.desktop:
            # Leave the event loop after accepting this close. quit() can send
            # another close event while the window is still being destroyed.
            QApplication.exit(0)


def main():
    qt = QApplication.instance() or QApplication(sys.argv)
    qt.setApplicationName("Memois")
    qt.setApplicationVersion(APP_VERSION)
    qt.setStyle("Fusion")
    qt.setFont(QFont("Segoe UI", 10))
    qt.setStyleSheet(STYLE)
    try:
        home = Path(os.environ["LOCALAPPDATA"]) / "Memois"
        home.mkdir(parents=True, exist_ok=True)
        compact = "--compact" in sys.argv
        lock = QLockFile(str(home / ".running.lock"))
        lock.setStaleLockTime(0)
        if not lock.tryLock(0):
            pid, _, _ = lock.getLockInfo()
            if pid:
                # A second launch only wakes our window. Never receive files or commands.
                client = QLocalSocket()
                suffix = "-compact" if compact else ""
                client.connectToServer(f"Memois-{pid}{suffix}", QLocalSocket.WriteOnly)
                if client.waitForConnected(800):
                    return 0
            QMessageBox.information(None, "Memois", "Memois ya está abierto o la carpeta de datos está bloqueada. Revisa la bandeja del sistema.")
            return 1
        window = App(home)

        def listen(suffix, action):
            server = QLocalServer(window)
            server.setSocketOptions(QLocalServer.UserAccessOption)

            def activate():
                while server.hasPendingConnections():
                    server.nextPendingConnection().deleteLater()
                action()

            server.newConnection.connect(activate)
            server.listen(f"Memois-{os.getpid()}{suffix}")
            return server

        servers = [listen("", window.restore), listen("-compact", window.enter_compact)]
    except (OSError, ValueError, TypeError, KeyError) as error:
        QMessageBox.critical(None, "Memois", f"No se han podido abrir los datos locales. {error}")
        return 1
    if compact:
        window.enter_compact()
    elif "--background" not in sys.argv or not window.tray:
        window.show()
    if len(sys.argv) == 2 and sys.argv[1].strip() and not sys.argv[1].startswith("-"):
        window.import_audio(sys.argv[1])
    try:
        return qt.exec()
    finally:
        for server in servers:
            server.close()
        lock.unlock()


if __name__ == "__main__":
    sys.exit(main())
