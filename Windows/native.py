"""Windows integration adapted from BlaBlaBla feat/windows-local, d1430c7.

See LICENSE-BlaBlaBla for the original copyright and terms.
"""
import base64
import ctypes as c
import sys
from ctypes import wintypes as w

from PySide6.QtCore import QAbstractNativeEventFilter, Qt, QTimer
from PySide6.QtGui import QKeySequence

WINDOWS = sys.platform == "win32"

if WINDOWS:
    user32 = c.WinDLL("user32", use_last_error=True)
    crypt32 = c.WinDLL("crypt32", use_last_error=True)
    kernel32 = c.WinDLL("kernel32", use_last_error=True)
    user32.RegisterHotKey.argtypes = [w.HWND, c.c_int, w.UINT, w.UINT]
    user32.UnregisterHotKey.argtypes = [w.HWND, c.c_int]
    kernel32.LocalFree.argtypes = [c.c_void_p]
    kernel32.LocalFree.restype = c.c_void_p

class Blob(c.Structure):
    _fields_ = [("size", w.DWORD), ("data", c.POINTER(c.c_ubyte))]


if WINDOWS:
    crypt32.CryptProtectData.argtypes = [c.POINTER(Blob), w.LPCWSTR, c.POINTER(Blob),
        c.c_void_p, c.c_void_p, w.DWORD, c.POINTER(Blob)]
    crypt32.CryptUnprotectData.argtypes = [c.POINTER(Blob), c.c_void_p, c.POINTER(Blob),
        c.c_void_p, c.c_void_p, w.DWORD, c.POINTER(Blob)]


def _protect(data, decrypt=False):
    if not WINDOWS:
        raise OSError("El almacén de credenciales requiere Windows.")
    buffer = (c.c_ubyte * len(data)).from_buffer_copy(data)
    source = Blob(len(data), buffer)
    result = Blob()
    function = crypt32.CryptUnprotectData if decrypt else crypt32.CryptProtectData
    if not function(c.byref(source), None, None, None, None, 1, c.byref(result)):
        raise c.WinError(c.get_last_error())
    try:
        return c.string_at(result.data, result.size)
    finally:
        kernel32.LocalFree(result.data)


def protect_key(key):
    return base64.b64encode(_protect(key.encode("utf-8"))).decode("ascii") if key else ""


def unprotect_key(value):
    return _protect(base64.b64decode(value, validate=True), True).decode("utf-8") if value else ""


def combination(sequence):
    if sequence.count() != 1:
        raise ValueError("Elige una sola combinación de teclas.")
    key = sequence[0].key().value
    flags = sequence[0].keyboardModifiers()
    mods = (int(bool(flags & Qt.AltModifier)) | (int(bool(flags & Qt.ControlModifier)) << 1)
            | (int(bool(flags & Qt.ShiftModifier)) << 2))
    if (not mods & 3 or flags & Qt.MetaModifier or
            not (48 <= key <= 57 or 65 <= key <= 90 or key == 32)):
        raise ValueError("Usa Ctrl o Alt y una letra, número o espacio. Puedes añadir Mayús.")
    return mods, key


class Shortcuts(QAbstractNativeEventFilter):
    def __init__(self):
        super().__init__()
        self.actions = {}

    def add(self, name, sequence, callback):
        mods, key = combination(QKeySequence(sequence))
        if WINDOWS:
            if not user32.RegisterHotKey(None, name, 0x4000 | mods, key):
                raise OSError(f"Atajo ocupado: {sequence}. Puedes cambiarlo en Ajustes.")
            self.actions[name] = callback

    def nativeEventFilter(self, kind, message):
        if kind in (b"windows_generic_MSG", b"windows_dispatcher_MSG"):
            msg = w.MSG.from_address(int(message))
            if msg.message == 0x0312 and msg.wParam in self.actions:
                QTimer.singleShot(0, self.actions[msg.wParam])
                return True, 0
        return False, 0

    def close(self):
        for name in self.actions:
            user32.UnregisterHotKey(None, name)
        self.actions.clear()


def startup(enabled):
    import winreg
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run") as key:
        if enabled:
            winreg.SetValueEx(key, "Memois", 0, winreg.REG_SZ, f'"{sys.executable}" --background')
        else:
            try:
                winreg.DeleteValue(key, "Memois")
            except FileNotFoundError:
                pass
