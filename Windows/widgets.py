"""Memois Qt controls. Palette from MainWindowView.swift and BlaBlaBla Windows."""
import sys
from collections import deque
from pathlib import Path

from library import clock
from PySide6.QtCore import QRect, Qt, Signal
from PySide6.QtGui import QColor, QLinearGradient, QPainter, QPen, QPixmap
from PySide6.QtWidgets import (
    QComboBox,
    QDialog,
    QFrame,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QRubberBand,
    QSizePolicy,
    QVBoxLayout,
    QWidget,
)

ICON = Path(__file__).resolve().parent / "icon_256.png" if getattr(sys, "frozen", False) else (
    Path(__file__).resolve().parents[1] / "Resources/Assets.xcassets/AppIcon.appiconset/icon_256.png")
CYAN, GREEN, GOLD, PINK = "#54e2ef", "#6deb9a", "#ffda69", "#ff648c"
STYLE = """
QWidget { color: #f3f3f6; font-size: 14px; selection-background-color: #145a64; }
QMainWindow, QDialog, QScrollArea, QWidget#page, QStackedWidget { background: #121214; }
QFrame, QLabel { border: none; background: transparent; }
QFrame#sidebar, QFrame#header { background: #19191d; }
QFrame#card { background: #1d1d23; border: 1px solid #34343b; border-radius: 14px; }
QLabel[role=brand] { font-size: 23px; font-weight: 700; }
QLabel[role=title] { font-size: 24px; font-weight: 650; }
QLabel[role=section] { font-size: 16px; font-weight: 600; }
QLabel[role=muted], QCheckBox:disabled { color: #b1b1bf; font-size: 13px; }
QLabel[role=number] { font-size: 34px; font-weight: 650; color: #78e7ef; }
QLabel[role=counter] { font-size: 48px; font-weight: 600; }
QLabel[role=eyebrow] { color: #75e1e9; font-size: 12px; font-weight: 650; letter-spacing: 1px; }
QLabel[role=status] { color: #a4edf2; padding: 8px; background: #173236; border-radius: 6px; }
QLabel[role=warning] { color: #ffda84; padding: 8px; background: #392f1d; border-radius: 6px; }
QFrame#rule { background: #313139; max-height: 1px; min-height: 1px; }
QFrame#spectrum { max-height: 2px; min-height: 2px;
    background: qlineargradient(x1:0, y1:0, x2:1, y2:0,
    stop:0 #00d9f2,stop:0.35 #4df296,stop:0.64 #ffd91a,stop:1 #ff4d99); }
QPushButton, QToolButton, QComboBox, QLineEdit {
    background: #26262e; border: 1px solid #393942; border-radius: 8px; padding: 7px 12px; min-height: 20px; }
QLineEdit { background: #1d1d23; padding: 8px 11px; }
QLineEdit:read-only { color: #bebec8; }
QPushButton, QToolButton { font-weight: 550; }
QPushButton:hover, QComboBox:hover { background: #34343e; border-color: #575764; }
QPushButton:pressed { background: #111116; }
QPushButton[role=accent] { background: #67e4ef; border-color: #67e4ef; color: #0a2429; font-weight: 650; }
QPushButton[role=accent]:hover { background: #a3f7fa; }
QPushButton[role=record] { color:#210f16; background:#ff718f; border-color:#ff718f; font-weight: 650; }
QPushButton[role=record]:hover { background:#ff99ad; }
QPushButton[role=link] { background: transparent; color: #87e8ee; border-color: transparent; }
QPushButton[role=link]:hover { background: #233436; }
QPushButton:disabled, QComboBox:disabled { color: #92929e; background: #202025; border-color: #303037; }
QComboBox { padding-right: 22px; }
QComboBox QAbstractItemView, QMenu { background:#27272d; border:1px solid #484853; padding:5px; }
QMenu::item { padding:8px 18px; border-radius:4px; }
QMenu::item:selected, QComboBox QAbstractItemView::item:selected { background:#21545d; }
QListWidget, QTextBrowser, QPlainTextEdit { background: transparent; border: 1px solid transparent; }
QPlainTextEdit { background: #212126; padding: 8px; border-radius: 8px; }
QListWidget::item { padding: 11px 9px; margin: 2px 0; border-radius: 8px; }
QListWidget::item:hover { background: #24242c; }
QListWidget::item:selected { background: #18353c; color: #97f3fc; }
QCheckBox { spacing: 9px; padding: 3px 1px; }
QCheckBox::indicator { width: 16px; height: 16px; border: 1px solid #9696a5; border-radius: 5px; background:#212128; }
QCheckBox::indicator:checked { background:#54e2ef; border: 3px solid #215159; width:12px; height:12px; }
QCheckBox::indicator:hover { border-color:#97f3fc; }
QScrollBar:vertical { width:10px; background:transparent; }
QScrollBar::handle:vertical { border-radius:4px; background:#4d4d59; min-height:25px; }
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height:0; }
QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical { background:transparent; }
QSlider::groove:horizontal { height:5px; border-radius:2px; background:#41414c; }
QSlider::sub-page:horizontal { background:#54e2ef; }
QSlider::handle:horizontal { background:#84f7ff; width:15px; margin:-5px 0; border-radius:7px; }
QPushButton:focus, QComboBox:focus, QLineEdit:focus, QTextBrowser:focus, QPlainTextEdit:focus,
QListWidget:focus, QCheckBox:focus, QSlider:focus, QKeySequenceEdit:focus { border:1px solid #f5ce66; }
QToolTip { color: #eeeef2; background: #28282f; border: 1px solid #5a5a68; padding: 5px; }
"""


def label(text="", role="", wrap=False):
    item = QLabel(text)
    item.setTextFormat(Qt.PlainText)
    item.setWordWrap(wrap)
    item.setProperty("role", role)
    return item


def button(text, action, role=""):
    item = QPushButton(text)
    item.setProperty("role", role)
    item.setCursor(Qt.PointingHandCursor)
    item.setAutoDefault(False)
    item.clicked.connect(action)
    return item


def frame(name):
    item = QFrame()
    item.setObjectName(name)
    return item


def layout(parent=None, *, horizontal=False, pad=0, gap=10):
    box = (QHBoxLayout if horizontal else QVBoxLayout)(parent)
    box.setContentsMargins(pad, pad, pad, pad)
    box.setSpacing(gap)
    return box


def row(*items):
    box = layout(horizontal=True)
    for item in items:
        if item is None:
            box.addStretch()
        else:
            box.addWidget(item)
    return box


def field(title):
    item = QLineEdit()
    item.setPlaceholderText(title)
    item.setAccessibleName(title)
    item.setClearButtonEnabled(True)
    return item


class Choice(QComboBox):
    def wheelEvent(self, event):
        if self.view().isVisible():
            super().wheelEvent(event)
        else:
            event.ignore()


class Wave(QWidget):
    """Last few seconds of actual input, with no animation while idle."""
    def __init__(self):
        super().__init__()
        self.setMinimumHeight(44)
        self.setSizePolicy(QSizePolicy.Expanding, QSizePolicy.Fixed)
        self.setAccessibleName("Nivel de la grabación")
        self.levels = deque([0] * 96, maxlen=96)

    def push(self, level):
        self.levels.append(max(0, min(1, level)))
        self.update()

    def paintEvent(self, event):
        p = QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        gradient = QLinearGradient(0, 0, self.width(), 0)
        for i, color in enumerate([CYAN, GREEN, GOLD, PINK]):
            gradient.setColorAt(i / 3, QColor(color))
        pen = QPen(gradient, 3)
        pen.setCapStyle(Qt.RoundCap)
        p.setPen(pen)
        mid = self.height() // 2
        for i, level in enumerate(self.levels):
            x = int((i + 0.5) * self.width() / len(self.levels))
            h = max(1, int((mid - 2) * level**0.5))
            p.drawLine(x, mid - h, x, mid + h)
        p.end()


class Floating(QWidget):
    def __init__(self, stop, screenshot, restore):
        super().__init__(None, Qt.Tool | Qt.WindowStaysOnTopHint | Qt.FramelessWindowHint)
        self.setAttribute(Qt.WA_ShowWithoutActivating)
        self.setObjectName("page")
        self.setWindowTitle("Memois · Grabando")
        self.timer = label("00:00", "section")
        self.wave = Wave()
        self.wave.setFixedWidth(84)
        self.caption = label("", "", True)
        self.caption.setVisible(False)
        self.setFixedWidth(440)
        box = layout(self, pad=12, gap=6)
        box.addLayout(row(button("Memois", restore, "link"), self.timer, self.wave,
                          button("Foto", screenshot), button("Parar", stop, "record")))
        box.addWidget(self.caption)

    def mousePressEvent(self, event):
        if event.button() == Qt.LeftButton:
            self.windowHandle().startSystemMove()

    def update_level(self, seconds, level):
        self.timer.setText(clock(seconds))
        self.wave.push(level)


class Region(QDialog):
    """Only save the region selected by the user after an explicit request."""
    captured = Signal(QPixmap)

    def __init__(self, screen, parent):
        super().__init__(parent, Qt.FramelessWindowHint | Qt.WindowStaysOnTopHint | Qt.Tool)
        self.setWindowTitle("Arrastra para capturar · Esc para cancelar")
        self.setCursor(Qt.CrossCursor)
        self.setGeometry(screen.geometry())
        self.image = screen.grabWindow(0)
        self.start = None
        self.band = QRubberBand(QRubberBand.Rectangle, self)

    def paintEvent(self, event):
        p = QPainter(self)
        p.drawPixmap(0, 0, self.image)
        p.fillRect(self.rect(), QColor(0, 0, 0, 75))
        p.setPen(Qt.white)
        p.drawText(24, 32, "Arrastra para capturar · Esc para cancelar")
        p.end()

    def mousePressEvent(self, event):
        if event.button() == Qt.LeftButton:
            self.start = event.position().toPoint()
            self.band.setGeometry(QRect(self.start, self.start))
            self.band.show()

    def mouseMoveEvent(self, event):
        if self.start is not None:
            self.band.setGeometry(QRect(self.start, event.position().toPoint()).normalized())

    def mouseReleaseEvent(self, event):
        if self.start is None:
            return
        rect = self.band.geometry().intersected(self.rect())
        if min(rect.width(), rect.height()) > 4:
            scale = self.image.devicePixelRatio()
            self.captured.emit(self.image.copy(QRect(rect.topLeft() * scale, rect.size() * scale)))
        self.accept()
