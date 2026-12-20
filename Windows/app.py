"""Memois for Windows."""
import html
import os
import shutil
import sys
from pathlib import Path

import capture
import dialogs
import jobs
import native
import offline
import speech
from library import EXTENSIONS, Meeting, clock, load_meetings, read_json, save_json
from PySide6.QtCore import QLockFile, QSignalBlocker, Qt, QUrl
from PySide6.QtGui import (
    QCursor,
    QDesktopServices,
    QFont,
    QIcon,
    QKeySequence,
    QPixmap,
    QShortcut,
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
    QProgressBar,
    QScrollArea,
    QSizePolicy,
    QSlider,
    QStackedWidget,
    QSystemTrayIcon,
    QTextBrowser,
    QWidget,
)
from widgets import (
    ICON,
    STYLE,
    Choice,
    Floating,
    Region,
    Wave,
    button,
    field,
    frame,
    label,
    layout,
    row,
)

APP_VERSION = "1.0.0"


class App(QMainWindow):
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
        self.floating = Floating(self.stop, self.screenshot, self.restore)
        self.floating.setWindowIcon(self.windowIcon())
        central = QWidget()
        self.setCentralWidget(central)
        app = layout(central, gap=0)
        header = frame("header")
        top = layout(header, horizontal=True, pad=13)
        logo = label()
        logo.setPixmap(QPixmap(str(ICON)).scaled(50, 50, Qt.KeepAspectRatio, Qt.SmoothTransformation))
        top.addWidget(logo)
        top.addWidget(label("Memois", "brand"))
        top.addStretch()
        self.usage = button("Uso", lambda: dialogs.usage(self), "link")
        self.preferences = button("Ajustes", self.open_settings)
        self.new = button("+  Nueva grabación", self.new_recording, "accent")
        for control in [self.usage, self.preferences, self.new]:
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
        left.addLayout(row(label("Grabaciones", "section"), None, self.count))
        self.search = field("Buscar título, fecha o texto")
        self.search.setToolTip("Busca también por duración o estado")
        self.search.textChanged.connect(self.filter)
        QShortcut(QKeySequence.Find, self, activated=self.search.setFocus)
        left.addWidget(self.search)
        self.empty = label("", "muted", True)
        left.addWidget(self.empty)
        self.list = QListWidget()
        self.list.setAccessibleName("Grabaciones guardadas")
        self.list.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self.list.currentItemChanged.connect(self.select)
        left.addWidget(self.list, 1)
        left.addWidget(frame("rule"))
        self.import_button = button("Importar audio…", self.import_audio)
        left.addWidget(self.import_button)
        left.addWidget(button("Abrir carpeta", lambda: self.open_path(self.root), "link"))
        main.addWidget(self.sidebar)
        self.pages = QStackedWidget()
        main.addWidget(self.pages, 1)
        self.build_recorder()
        self.build_detail()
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
                menu.addAction("Abrir Memois", self.restore)
                menu.addAction("Grabar o parar", self.toggle)
                menu.addAction("Salir", self.quit_app)
                self.tray.setContextMenu(menu)
                self.tray.activated.connect(lambda reason: self.restore() if reason ==
                                            QSystemTrayIcon.Trigger else None)
                self.tray.show()
        self.setAcceptDrops(True)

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
            meter = QProgressBar()
            meter.setTextVisible(False)
            meter.setAccessibleName("Nivel de " + source)
            meter.setFixedHeight(6)
            meter.setStyleSheet("QProgressBar {background:#3a3b46;border-radius:3px;}"
                                "QProgressBar::chunk {background:" + color + ";border-radius:3px;}")
            meter.setValue(0)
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
        self.live.setChecked(False)
        self.live.setToolTip("Envía audio a AssemblyAI durante la grabación. Consume saldo.")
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
        controls = layout(playback, horizontal=True, pad=12)
        self.play = button("Reproducir", self.play_pause)
        controls.addWidget(self.play)
        self.position = label("00:00", "muted")
        controls.addWidget(self.position)
        self.slider = QSlider(Qt.Horizontal)
        self.slider.setAccessibleName("Posición de reproducción")
        self.slider.setRange(0, 0)
        self.slider.setSingleStep(5000)
        self.slider.setPageStep(15000)
        self.slider.valueChanged.connect(self.player.setPosition)
        controls.addWidget(self.slider, 1)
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
        self.speaker.setMaximumWidth(185)
        self.speaker.currentIndexChanged.connect(self.render_text)
        box.addLayout(row(self.find, self.speaker))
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
        if self.keys:
            self.keys.close()
        dialog = dialogs.Settings(self)
        try:
            if dialog.exec():
                save_json(self.config, dialog.data)
                self.settings = dialog.data
                self.shortcut.setText(self.settings["hotkey"])
                self.update_privacy()
                if self.selected:
                    self.render_text()
                    self.update_model_label()
                self.notice("Ajustes guardados")
        except OSError as error:
            self.notice(f"No se han guardado los ajustes. {error}", True)
        finally:
            if self.keys:
                self.register_keys()

    def register_keys(self):
        for index, key, default, callback in [(0x4D01, "hotkey", dialogs.RECORD, self.toggle),
                                                (0x4D02, "photo_key", dialogs.SCREENSHOT, self.screenshot)]:
            try:
                self.keys.add(index, self.settings.get(key, default), callback)
            except (OSError, ValueError) as error:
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

    def update_privacy(self):
        if self.live.isChecked():
            text = "Los subtítulos envían el audio a AssemblyAI y consumen saldo."
        elif self.local():
            text = "Audio y transcripción en español en este equipo. No necesitas conexión."
        else:
            text = "El audio se guarda en este equipo. Solo se envía si eliges transcribirlo."
        self.privacy.setText(text)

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
                entry.setToolTip(item.name)
                entry.setData(Qt.UserRole, item)
                self.list.addItem(entry)
                if self.selected is item:
                    self.list.setCurrentItem(entry)
            self.count.setText(str(self.list.count()))
            self.empty.setText("No hay coincidencias." if self.meetings else
                               "Las reuniones que grabes o importes aparecerán aquí.")
            self.empty.setVisible(self.list.count() == 0)

    def select(self, item, previous):
        if item and not self.recording:
            self.notice()
            self.show_meeting(item.data(Qt.UserRole))

    def new_recording(self):
        if self.work or self.recording:
            return
        self.player.stop()
        self.player.setSource(QUrl())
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
        self.position.setText("00:00")
        self.duration.setText(clock(meeting.data["seconds"]))
        self.player.setSource(QUrl.fromLocalFile(str(meeting.audio)))
        self.find.clear()
        self.detail_title.setText(self.detail_title.fontMetrics().elidedText(
            meeting.name, Qt.ElideRight, max(260, self.width() - self.sidebar.width() - 172)))
        self.detail_title.setToolTip(meeting.name)
        meta = [meeting.date, meeting.audio.suffix[1:].upper()]
        if meeting.data.get("recovered"):
            meta.append("Recuperada")
        if meeting.data.get("processed"):
            meta.append("Procesada")
        if meeting.data.get("screens"):
            meta.append(f"{len(meeting.data['screens'])} capturas")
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
        query = self.find.text().casefold().strip()
        voice = self.speaker.currentData()
        lines = []
        for turn in turns:
            speaker = turn.get("speaker", "")
            title = names.get(speaker) or (f"Voz {speaker}" if speaker else "")
            if voice and speaker != voice:
                continue
            if query not in (turn["text"] + " " + title).casefold():
                continue
            ms = int(turn["start"])
            lines.append(f'<p><a style="color:#67e4ef" href="time:{ms}">{clock(ms / 1000)}</a>'
                         f' &nbsp; <b>{html.escape(title)}</b></p>'
                         f'<p style="line-height:140%">{html.escape(turn["text"])}</p>')
        if not turns:
            live = data.get("live_text")
            if live:
                if query in live.casefold():
                    lines.append("<p>Subtítulos en directo</p><p>" + html.escape(live) + "</p>")
            else:
                message = ("Pulsa Transcribir para obtener el texto en español en este equipo."
                           if self.local() else "Pulsa Transcribir para enviar el audio a AssemblyAI y obtener el texto.")
                lines.append(f'<p style="color:#b1b1bf">{message}</p>')
        self.text.setHtml("".join(lines) or "<p>Sin coincidencias.</p>")

    def seek_turn(self, url):
        if url.scheme() == "time" and url.path().isdigit():
            self.player.setPosition(int(url.path()))
            self.player.play()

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
        for widget in [self.preferences, self.import_button, self.list, self.more, self.transcribe]:
            widget.setDisabled(active)
        self.new.setEnabled(not active and self.selected is not None)
        self.search.setDisabled(active)
        self.record.setEnabled(not active or bool(self.recording))
        self.preview.setEnabled(not active or bool(self.recording))

    def preflight(self):
        if self.recording:
            self.stop()
        elif not self.work:
            self.start(True)

    def toggle(self):
        if self.recording:
            self.stop()
        elif not self.work and not QApplication.activeModalWidget():
            if self.selected:
                self.new_recording()
            self.start(False)

    def start(self, preview):
        mic, system = self.mic.currentData(), self.system.isChecked()
        if mic is None and not system:
            self.notice("Elige un micrófono o activa el audio del sistema.", True)
            return
        live = self.live.isChecked() and not preview
        key = self.get_key() if live else ""
        if live and not key:
            return
        try:
            self.save_settings(mic=mic, system=system)
        except OSError as error:
            self.notice(f"No se puede escribir en la carpeta de Memois. {error}", True)
            return
        self.notice()
        self.player.stop()
        self.recording = jobs.Recording(self.root, self.name.text(), mic, system, key, preview)
        self.recording.levels.connect(self.on_level)
        self.recording.warning.connect(self.recording_warning)
        self.recording.caption.connect(self.on_caption)
        self.recording.finished.connect(self.recorded)
        self.busy(True)
        for widget in [self.mic, self.system, self.name, self.live, self.refresh]:
            widget.setDisabled(True)
        self.state.setText("COMPROBANDO NIVELES" if preview else "CONECTANDO AUDIO")
        self.preview.setVisible(preview)
        self.preview.setText("Terminar prueba")
        self.privacy.setText("La prueba de niveles no guarda ni envía audio." if preview else self.privacy.text())
        self.record.setText("■  Parar")
        self.record.setVisible(not preview)
        self.shortcut.setVisible(not preview)
        for wave in (self.wave, self.floating.wave):
            wave.levels.extend([0] * wave.levels.maxlen)
        self.floating.caption.hide()
        self.recording.start()

    def recording_warning(self, message):
        self.notice(message, True)

    def on_level(self, seconds, mic, system):
        if not self.recording or self.recording.stop.is_set():
            return
        self.timer.setText(clock(seconds))
        for value, meter in zip((mic, system), self.meters):
            meter.setValue(round(value * 100))
        self.wave.push(max(mic, system))
        if not self.recording.preview:
            self.state.setText("●  GRABANDO")
            self.photo.show()
            self.floating.update_level(seconds, max(mic, system))
            if not self.floating.isVisible():
                pos = self.settings.get("position")
                area = self.screen().availableGeometry()
                x, y = pos or (area.center().x() - self.floating.width() // 2, area.top() + 16)
                self.floating.move(max(area.left(), min(x, area.right() - self.floating.width())),
                                   max(area.top(), min(y, area.bottom() - 130)))
                self.floating.show()

    def on_caption(self, text):
        for item in (self.caption, self.floating.caption):
            item.setText(text[-140:])
            item.show()
        self.floating.adjustSize()

    def stop(self):
        if self.recording and not self.recording.stop.is_set():
            if self.region:
                self.region.reject()
            self.recording.stop.set()
            self.state.setText("FINALIZANDO…")
            self.record.setDisabled(True)
            self.preview.setDisabled(True)
            self.photo.setVisible(False)

    def recorded(self):
        rec = self.recording
        rec.wait()
        self.recording = None
        self.busy(False)
        if self.floating.isVisible():
            try:
                self.save_settings(position=[self.floating.x(), self.floating.y()])
            except OSError as err:
                self.notice(str(err), True)
        self.floating.hide()
        self.preview.setText("Probar niveles")
        self.preview.show()
        self.photo.hide()
        self.photo.setText("Capturar zona")
        self.record.setText("●  Grabar")
        self.record.show()
        self.shortcut.show()
        for widget in [self.mic, self.system, self.name, self.live, self.refresh]:
            widget.setEnabled(True)
        self.state.setText(self.ready_text)
        self.timer.setText("00:00")
        self.caption.hide()
        self.update_privacy()
        for meter in self.meters:
            meter.setValue(0)
        self.wave.levels.extend([0] * self.wave.levels.maxlen)
        self.wave.update()
        if rec.saved:
            self.name.clear()
            self.live.setChecked(False)
            self.meetings.insert(0, rec.meeting)
            self.search.clear()
            self.show_meeting(rec.meeting)
            if not self.info.text():
                self.notice("Grabación guardada")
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
        if self.recording or self.work:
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
        self.save_settings(usage=stats)
        self.notice("Transcripción guardada")

    def copy_text(self):
        meeting = self.selected
        text = meeting.transcript or meeting.data.get("live_text", "")
        for shot in meeting.data.get("screens", []):
            text += f"\n[{clock(shot['at'])}] {meeting.folder / shot['file']}"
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
        if meeting.transcript:
            menu.addAction("Consultar con Claude o Codex…", self.agent)
        for tool in ("claude", "codex"):
            if (meeting.folder / f"{tool}.txt").is_file():
                menu.addAction(f"Ver respuesta de {tool}", lambda checked=False, t=tool:
                               self.open_path(meeting.folder / f"{t}.txt"))
        if meeting.data.get("screens"):
            shots = menu.addMenu("Capturas")
            for index, shot in enumerate(meeting.data["screens"], 1):
                file = meeting.folder / f"captura-{index:04}.png"
                shots.addAction(clock(shot["at"]), lambda checked=False, f=file: self.open_path(f))
        menu.addSeparator()
        menu.addAction("Eliminar grabación…", self.delete)
        menu.exec(self.more.mapToGlobal(self.more.rect().bottomLeft()))

    def agent(self):
        try:
            request = dialogs.agent_dialog(self, self.selected)
            if not request:
                return
            tool, folder, prompt = request
            path = self.selected.folder / f"{tool}.txt"

            def received(text):
                path.write_text(text, encoding="utf-8")
                self.change(processed=True)
                self.notice(f"Respuesta de {tool} guardada en Opciones.")

            self.execute(jobs.Work(lambda _: jobs.ask_agent(tool, folder, prompt)),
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

    def delete(self):
        meeting = self.selected
        if QMessageBox.question(self, "Eliminar grabación",
            "Se eliminarán el audio, las capturas y el texto de esta reunión en Memois. "
            "La acción no se puede deshacer. ¿Continuar?", QMessageBox.Yes | QMessageBox.No,
            QMessageBox.No) != QMessageBox.Yes:
            return
        self.player.stop()
        self.player.setSource(QUrl())
        try:
            shutil.rmtree(meeting.folder)
            self.meetings.remove(meeting)
            self.new_recording()
            self.filter()
            self.notice("Grabación eliminada")
        except OSError as exc:
            self.notice(f"No se pudo completar el borrado. {exc}", True)

    def open_path(self, path):
        if not QDesktopServices.openUrl(QUrl.fromLocalFile(str(path))):
            self.notice("Windows no pudo abrir el archivo o la carpeta.", True)

    def restore(self):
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
        if self.keys:
            self.keys.close()
            QApplication.instance().removeNativeEventFilter(self.keys)
        if self.tray:
            self.tray.hide()
        self.floating.close()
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
        lock = QLockFile(str(home / ".running.lock"))
        lock.setStaleLockTime(0)
        if not lock.tryLock(0):
            pid, _, _ = lock.getLockInfo()
            if pid:
                # A second launch only wakes our window. Never receive files or commands.
                client = QLocalSocket()
                client.connectToServer(f"Memois-{pid}", QLocalSocket.WriteOnly)
                if client.waitForConnected(800):
                    return 0
            QMessageBox.information(None, "Memois", "Memois ya está abierto o la carpeta de datos está bloqueada. Revisa la bandeja del sistema.")
            return 1
        window = App(home)
        server = QLocalServer(window)
        server.setSocketOptions(QLocalServer.UserAccessOption)

        def activate():
            while server.hasPendingConnections():
                server.nextPendingConnection().deleteLater()
            window.restore()

        server.newConnection.connect(activate)
        server.listen(f"Memois-{os.getpid()}")
    except (OSError, ValueError, TypeError, KeyError) as error:
        QMessageBox.critical(None, "Memois", f"No se han podido abrir los datos locales. {error}")
        return 1
    if "--background" not in sys.argv or not window.tray:
        window.show()
    if len(sys.argv) == 2 and sys.argv[1].strip() and not sys.argv[1].startswith("-"):
        window.import_audio(sys.argv[1])
    try:
        return qt.exec()
    finally:
        server.close()
        lock.unlock()


if __name__ == "__main__":
    sys.exit(main())
