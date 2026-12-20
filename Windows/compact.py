"""One always-on-top controller for the same recording as the main window."""
from library import clock
from PySide6.QtCore import QPoint, QSignalBlocker, QSize, Qt, QTimer
from PySide6.QtGui import QCursor, QKeySequence, QPixmap, QShortcut
from PySide6.QtWidgets import (
    QApplication,
    QCheckBox,
    QFrame,
    QMenu,
    QSizeGrip,
    QSizePolicy,
    QTextBrowser,
)
from widgets import (
    CYAN,
    GREEN,
    ICON,
    Choice,
    Wave,
    button,
    field,
    frame,
    label,
    layout,
    level_bar,
    row,
)


class Compact(QFrame):
    def __init__(self, app):
        super().__init__(None, Qt.Tool | Qt.WindowStaysOnTopHint | Qt.FramelessWindowHint)
        self.app = app
        self.mode = ""
        self.drag = None
        self.setWindowTitle("Memois · Compacto")
        self.setWindowIcon(app.windowIcon())
        self.setAccessibleName("Panel compacto de Memois")
        self.setObjectName("panel")
        self.setAttribute(Qt.WA_TranslucentBackground)
        skin = frame("panel")
        layout(self).addWidget(skin)
        box = layout(skin, pad=9, gap=8)
        logo = label()
        logo.setPixmap(QPixmap(str(ICON)).scaled(27, 27, Qt.KeepAspectRatio, Qt.SmoothTransformation))
        self.title = label("Memois", "section")
        self.timer = label("● 00:00", "recordTime")
        self.wave = Wave()
        self.wave.setFixedSize(60, 32)
        self.dual = frame("levels")
        self.dual.setFixedWidth(40)
        bars = layout(self.dual, gap=4)
        self.mini_meters = [level_bar("micrófono", GREEN), level_bar("sistema", CYAN)]
        for meter in self.mini_meters:
            bars.addWidget(meter)
        self.dual.setToolTip("Micrófono arriba · Sistema abajo")
        self.badge = label("CC", "level")
        self.photo = button("Foto", app.screenshot)
        self.photo.setAccessibleName("Capturar una zona")
        self.expand = button("Ampliar", self.flip, "link")
        self.full = button("Abrir", app.restore, "link")
        self.full.setToolTip("Abrir la ventana principal")
        self.more = button("···", self.menu)
        self.more.setAccessibleName("Menú de Memois")
        self.more.setToolTip("Grabaciones recientes y opciones")
        self.start = button("● Grabar", app.toggle, "record")
        self.stop = button("Parar", app.stop, "record")
        box.addLayout(row(logo, self.title, self.timer, self.wave, self.dual, self.badge, None,
                          self.photo, self.expand, self.full, self.start, self.stop, self.more))
        self.body = frame("controls")
        body = layout(self.body, gap=8)
        box.addWidget(self.body, 1)
        self.name = field("Nombre de la reunión (opcional)")
        self.name.setMaxLength(160)
        self.name.textEdited.connect(app.name.setText)
        app.name.textChanged.connect(self.name.setText)
        body.addWidget(self.name)
        sources = layout(horizontal=True)
        self.microphone = Choice()
        self.microphone.setAccessibleName("Micrófono del modo compacto")
        self.microphone.setSizePolicy(QSizePolicy.Ignored, QSizePolicy.Fixed)
        self.microphone.currentIndexChanged.connect(self.change_mic)
        self.refresh = button("Actualizar", self.refresh_devices)
        sources.addWidget(self.microphone, 1)
        sources.addWidget(self.refresh)
        body.addLayout(sources)
        self.system = QCheckBox("Audio del sistema")
        self.system.toggled.connect(self.change_system)
        self.live = QCheckBox("Subtítulos en directo")
        self.live.setChecked(app.live.isChecked())
        self.live.setToolTip(app.live.toolTip())
        self.live.toggled.connect(app.live.setChecked)
        app.live.toggled.connect(self.live.setChecked)
        body.addLayout(row(self.system, None, self.live))
        self.meters = [level_bar("micrófono", GREEN), level_bar("sistema", CYAN)]
        for source, meter in zip(("Micro", "Sistema"), self.meters):
            title = label(source, "muted")
            title.setFixedWidth(55)
            level = layout(horizontal=True)
            level.addWidget(title)
            level.addWidget(meter, 1)
            body.addLayout(level)
        self.source_note = label("", "muted", True)
        body.addWidget(self.source_note)
        self.note = label("", "muted", True)
        body.addWidget(self.note)
        self.caption = QTextBrowser()
        self.caption.setAccessibleName("Subtítulos de la reunión")
        self.caption.setMinimumHeight(72)
        self.caption.setOpenLinks(False)
        self.caption.setStyleSheet("background:#202027; border-radius:6px; padding:6px;")
        body.addWidget(self.caption, 1)
        self.warning = label("", "warning", True)
        self.warning.hide()
        box.addWidget(self.warning)
        self.actions = frame("actions")
        actions = layout(self.actions, horizontal=True)
        self.cancel = button("Cancelar", app.cancel_check)
        self.confirm = button("Iniciar grabación", app.confirm_check, "record")
        self.grip = QSizeGrip(self)
        self.grip.setAccessibleName("Cambiar tamaño")
        actions.addWidget(self.cancel)
        actions.addStretch()
        actions.addWidget(self.confirm)
        actions.addWidget(self.grip)
        box.addWidget(self.actions)
        for key in ("Return", "Enter", "Escape"):
            QShortcut(QKeySequence(key), self, activated=lambda k=key: self.key_action(k))
        self.follow = QTimer(self, interval=800)
        self.follow.timeout.connect(self.follow_screen)
        self.placement = None
        QApplication.instance().screenRemoved.connect(self.screen_removed)

    def sync_sources(self):
        with QSignalBlocker(self.microphone), QSignalBlocker(self.system):
            self.microphone.clear()
            for i in range(self.app.mic.count()):
                self.microphone.addItem(self.app.mic.itemText(i), self.app.mic.itemData(i))
            self.microphone.setCurrentIndex(self.app.mic.currentIndex())
            self.microphone.setToolTip(self.microphone.currentText())
            self.system.setChecked(self.app.system.isChecked())
        self.live.setChecked(self.app.live.isChecked())

    def change_mic(self, index):
        self.app.mic.setCurrentIndex(index)
        self.microphone.setToolTip(self.microphone.currentText())
        self.app.restart_check()

    def change_system(self, enabled):
        self.app.system.setChecked(enabled)
        self.app.restart_check()

    def refresh_devices(self):
        self.app.restart_check(refresh=True)

    def key_action(self, key):
        if self.mode == "check":
            if key == "Escape":
                self.cancel.click()
            else:
                self.confirm.click()
        elif key == "Escape" and self.mode == "expanded":
            self.flip()
        elif key == "Escape" and self.mode == "idle":
            self.app.restore()

    def flip(self):
        if self.mode in ("expanded", "record"):
            if self.app.live.isChecked():
                self.app.preference(expand_subtitles=self.mode == "record")
            self.present("record" if self.mode == "expanded" else "expanded")

    def present(self, mode):
        was_open = self.isVisible()
        if self.mode == "expanded" and was_open:
            self.remember_size()
        self.mode = mode
        self.setAttribute(Qt.WA_ShowWithoutActivating, mode != "check")
        recording = mode in ("record", "expanded")
        checking = mode == "check"
        big = mode in ("check", "expanded")
        self.setMinimumSize(0, 0)
        self.setMaximumSize(16777215, 16777215)
        self.title.setText("Preparar grabación" if checking else "Memois")
        self.title.setVisible(not recording)
        for item in (self.timer, self.photo, self.expand, self.stop):
            item.setVisible(recording)
        self.photo.setToolTip("Capturar una zona · " + self.app.settings.get("photo_key", "Ctrl+Shift+S"))
        self.expand.setText("Reducir" if big else "Ampliar")
        self.full.setVisible(not checking)
        self.more.setVisible(not checking)
        self.wave.setVisible(mode == "idle")
        if mode in ("idle", "check"):
            self.wave.levels.extend([0] * self.wave.levels.maxlen)
            for meter in self.meters:
                meter.setValue(0)
        self.dual.setVisible(mode == "record")
        self.start.setVisible(mode == "idle")
        self.start.setEnabled(not self.app.work and not self.app.recording)
        self.start.setToolTip(self.app.shortcut.text())
        self.source_note.setVisible(mode == "expanded")
        if mode == "expanded":
            source = self.app.mic.currentText()
            system = "Sistema activado" if self.app.system.isChecked() else "Sin audio del sistema"
            self.source_note.setText(self.source_note.fontMetrics().elidedText(source, Qt.ElideMiddle, 200) +
                                     "  ·  " + system)
            self.source_note.setToolTip(source)
        self.body.setVisible(big)
        self.actions.setVisible(big)
        self.grip.setVisible(mode == "expanded")
        for item in (self.microphone, self.refresh, self.system, self.cancel, self.confirm):
            item.setVisible(checking)
        if checking:
            self.sync_sources()
            self.confirm.setEnabled(False)
        self.warning.setVisible(bool(self.warning.text()) and big)
        self.update_captions()
        # Qt updates the size hints of the newly visible controls when shown.
        self.show()
        self.place()
        if checking:
            self.activateWindow()
            self.name.setFocus()
        if not self.app.settings.get("free_position", True):
            self.follow.start()
        else:
            self.follow.stop()

    def update_captions(self):
        active = self.app.live.isChecked()
        self.badge.setVisible(self.mode == "record" and active)
        self.caption.setVisible(self.mode == "expanded" and active)
        if self.mode == "check":
            self.note.setText(self.app.live.toolTip() if active else
                              "La prueba de niveles no guarda audio. Intro inicia y Esc cancela.")
        elif self.mode == "expanded":
            self.note.setText(self.app.live_status() if active else "Subtítulos desactivados")
            if self.isVisible():
                self.resize(self.size().expandedTo(self.minimumSizeHint()))
        elif self.mode == "record" and self.isVisible():
            self.resize(self.sizeHint())
        if self.isVisible() and self.mode == "check":
            self.adjust_check()

    def set_warning(self, message=""):
        self.warning.setText(message)
        self.warning.setVisible(bool(message) and self.mode in ("expanded", "check"))
        if self.mode == "check":
            self.adjust_check()
        elif message:
            if self.mode == "record":
                self.present("expanded")
            elif self.mode == "expanded":
                self.resize(self.size().expandedTo(self.minimumSizeHint()))

    def update_level(self, seconds, mic, system):
        text = "● " + clock(seconds)
        changed = text != self.timer.text()
        self.timer.setText(text)
        self.wave.push(max(mic, system))
        for bars in (self.meters, self.mini_meters):
            for value, meter in zip((mic, system), bars):
                meter.setValue(round(value * 100))
        if changed and self.mode == "record":
            self.resize(self.sizeHint())
            self.move(self.clamp(self.pos(), self.screen().availableGeometry()))
        if changed and self.mode == "expanded" and self.app.live.isChecked():
            self.update_captions()

    def set_caption(self, text):
        bar = self.caption.verticalScrollBar()
        value = bar.value()
        follow = value >= bar.maximum() - 3
        self.caption.setPlainText(text)
        bar.setValue(bar.maximum() if follow else value)

    def place(self):
        mouse = QApplication.screenAt(QCursor.pos()) or self.app.screen()
        free = self.app.settings.get("free_position", True)
        pos = self.app.settings.get("position") if free else None
        if isinstance(pos, list) and len(pos) == 2 and all(type(n) is int and abs(n) <= 100000 for n in pos):
            screen = QApplication.screenAt(QPoint(*pos))
        else:
            screen = None
        area = (screen or mouse).availableGeometry()
        self.placement = area
        self.layout().activate()
        if self.mode == "expanded":
            saved = self.app.settings.get("panel_size")
            valid = isinstance(saved, list) and len(saved) == 2 and all(type(n) is int and 0 < n <= 20000 for n in saved)
            size = QSize(*saved) if valid else QSize(484, 345 if self.live.isChecked() else 260)
            self.setMinimumSize(min(400, area.width()), 250)
            self.resize(size.boundedTo(area.size()).expandedTo(self.minimumSizeHint()))
        elif self.mode == "check":
            self.adjust_check()
        else:
            self.resize(self.sizeHint())
        if screen:
            target = QPoint(*pos)
        else:
            target = area.center() - QPoint(self.width() // 2, self.height() // 2)
            if self.mode != "check":
                target.setY(area.bottom() - self.height() - 12)
        self.move(self.clamp(target, area))

    def clamp(self, target, area):
        return QPoint(max(area.left(), min(target.x(), area.right() - self.width() + 1)),
                      max(area.top(), min(target.y(), area.bottom() - self.height() + 1)))

    def adjust_check(self):
        area = self.placement or self.app.screen().availableGeometry()
        width = min(area.width(), 420)
        height = self.layout().totalHeightForWidth(width)
        self.resize(width, max(height, self.minimumSizeHint().height()))
        if self.isVisible():
            self.move(self.clamp(self.pos(), area))

    def screen_removed(self, *_):
        if self.isVisible():
            self.place()

    def follow_screen(self):
        mouse = QApplication.screenAt(QCursor.pos())
        if self.isVisible() and not self.underMouse() and self.mode != "check" and mouse and (
                mouse.availableGeometry() != self.placement):
            self.place()

    def hideEvent(self, event):
        self.follow.stop()
        self.drag = None
        if self.mode == "expanded":
            self.remember_size()
        super().hideEvent(event)

    def remember_size(self):
        self.app.preference(panel_size=[self.width(), self.height()])

    def mousePressEvent(self, event):
        if event.button() == Qt.LeftButton:
            self.drag = (event.globalPosition().toPoint(), self.pos())

    def mouseMoveEvent(self, event):
        if self.drag and self.app.settings.get("free_position", True):
            delta = event.globalPosition().toPoint() - self.drag[0]
            if delta.manhattanLength() >= QApplication.startDragDistance():
                self.move(self.drag[1] + delta)

    def mouseReleaseEvent(self, event):
        if self.drag and event.button() == Qt.LeftButton:
            moved = (event.globalPosition().toPoint() - self.drag[0]).manhattanLength()
            if moved >= QApplication.startDragDistance() and self.app.settings.get("free_position", True):
                area = self.screen().availableGeometry()
                self.move(self.clamp(self.pos(), area))
                self.app.preference(position=[self.x(), self.y()])
            elif self.mode == "record":
                self.flip()
        self.drag = None

    def contextMenuEvent(self, event):
        self.menu(event.globalPos())

    def menu(self, pos=None):
        menu = QMenu(self)
        self.app.populate_menu(menu)
        menu.exec(pos if isinstance(pos, QPoint) else self.more.mapToGlobal(self.more.rect().bottomLeft()))

    def closeEvent(self, event):
        event.ignore()
        if self.mode == "check":
            self.app.cancel_check()
        else:
            self.app.restore()
