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
    user32.GetKeyboardLayout.argtypes = [w.DWORD]
    user32.GetKeyboardLayout.restype = w.HKL
    user32.VkKeyScanExW.argtypes = [w.WCHAR, w.HKL]
    user32.VkKeyScanExW.restype = c.c_short
    user32.MapVirtualKeyExW.argtypes = [w.UINT, w.UINT, w.HKL]
    user32.MapVirtualKeyExW.restype = w.UINT
    user32.ToUnicodeEx.argtypes = [w.UINT, w.UINT, c.POINTER(c.c_ubyte), w.LPWSTR,
                                   c.c_int, w.UINT, w.HKL]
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


ALT, CTRL, SHIFT, NOREPEAT, WM_HOTKEY = 1, 2, 4, 0x4000, 0x0312
K = Qt.Key
# Fixed keys: Qt key -> virtual key. Esc and Tab stay out (Windows owns their combinations).
KEYS = {K.Key_Space: 0x20, K.Key_Backspace: 0x08, K.Key_Return: 0x0D, K.Key_Enter: 0x0D,
        K.Key_Insert: 0x2D, K.Key_Delete: 0x2E, K.Key_Home: 0x24, K.Key_End: 0x23,
        K.Key_PageUp: 0x21, K.Key_PageDown: 0x22, K.Key_Left: 0x25, K.Key_Up: 0x26,
        K.Key_Right: 0x27, K.Key_Down: 0x28}
KEYS = {key.value: vk for key, vk in KEYS.items()}
KEYS.update({K.Key_F1.value + n: 0x70 + n for n in range(24) if n != 11})  # F12: debugger
KEYS.update({k: k for k in [*range(0x30, 0x3A), *range(0x41, 0x5B)]})
RESERVED = {(ALT, 0x73), (ALT, 0x20), (CTRL | ALT, 0x2E),  # Alt+F4, Alt+Espacio, Ctrl+Alt+Supr
            *((CTRL, ord(k)) for k in "ACVXYZ")}  # edición universal en todas las apps
HELP = ("Usa Ctrl o Alt (y Mayús si quieres) con una letra, número, F1–F24 salvo F12, "
        "espacio, flechas, Inicio/Fin, RePág/AvPág, Insert, Supr, Retroceso, Intro o un signo de tu teclado.")


def _layout_key(key):
    """Virtual key and Shift need of a symbol on the active layout, or None if unreliable."""
    if not WINDOWS or not 0x21 <= key <= 0xFFFF or not chr(key).isprintable():
        return None
    layout = user32.GetKeyboardLayout(0)
    char = chr(key).lower()
    scan = user32.VkKeyScanExW(char, layout)
    vk, state = scan & 0xFF, (scan >> 8) & 0xFF
    if scan == -1 or state not in (0, 1):
        return None
    mapped = user32.MapVirtualKeyExW(vk, 2, layout)  # MAPVK_VK_TO_CHAR; bit 31 = dead key
    if mapped & 0x80000000 or (state == 0 and chr(mapped & 0xFFFF).lower() != char):
        return None
    return vk, bool(state)


def _altgr_char(vk, shift):
    """Text that Ctrl+Alt(+Mayús)+vk types on the active layout (it works as AltGr there)."""
    state = (c.c_ubyte * 256)()
    for held in (0x11, 0x12, 0xA2, 0xA5) + ((0x10, 0xA0) if shift else ()):
        state[held] = 0x80
    layout = user32.GetKeyboardLayout(0)
    out = c.create_unicode_buffer(8)
    # Flag 4 leaves the keyboard's dead-key state untouched (Windows 10 1607+).
    count = user32.ToUnicodeEx(vk, user32.MapVirtualKeyExW(vk, 0, layout), state, out, 8, 4, layout)
    return out.value[:abs(count)] if count else ""


def combination(sequence):
    """Validate one QKeySequence and return its RegisterHotKey (modifiers, virtual key)."""
    if sequence.count() != 1:
        raise ValueError("Elige una sola combinación de teclas.")
    key = sequence[0].key().value
    flags = sequence[0].keyboardModifiers()
    mods = ((ALT if flags & Qt.AltModifier else 0) | (CTRL if flags & Qt.ControlModifier else 0)
            | (SHIFT if flags & Qt.ShiftModifier else 0))
    extra = flags & (Qt.MetaModifier | Qt.KeypadModifier | Qt.GroupSwitchModifier)
    vk = KEYS.get(key)
    if vk is None and (found := _layout_key(key)):
        vk, needs_shift = found
        if needs_shift and not mods & SHIFT:
            vk = None  # Qt sent a shifted symbol without Shift: ambiguous
    if not mods & (ALT | CTRL) or extra or vk is None:
        raise ValueError(HELP)
    if (mods, vk) in RESERVED:
        raise ValueError(f"{sequence.toString()} está reservado por Windows o por todas las apps.")
    if WINDOWS and mods & CTRL and mods & ALT and (text := _altgr_char(vk, mods & SHIFT)):
        raise ValueError(f"En tu teclado {sequence.toString()} escribe «{text}». Elige otra combinación.")
    return mods, vk


def check_shortcuts(record, photo):
    """Validate both shortcuts and, on Windows, briefly reserve them to detect conflicts.

    Call it with Memois' own shortcuts unregistered. Returns both (modifiers, virtual key).
    """
    keys = [combination(QKeySequence(value)) for value in (record, photo)]
    if keys[0] == keys[1]:
        raise ValueError("Elige dos atajos distintos.")
    if WINDOWS:
        taken = []
        try:
            # IDs exclusive to this check, apart from the app's (0x4D01/0x4D02).
            for index, (mods, vk), value, label in zip((0x4DF1, 0x4DF2), keys, (record, photo),
                                                     ("grabar", "la captura")):
                if not user32.RegisterHotKey(None, index, NOREPEAT | mods, vk):
                    raise OSError(f"El atajo de {label} ({QKeySequence(value).toString()}) "
                                  "lo usa otra aplicación. Elige otro.")
                taken.append(index)
        finally:
            for index in taken:
                user32.UnregisterHotKey(None, index)
    return keys


class Shortcuts(QAbstractNativeEventFilter):
    def __init__(self):
        super().__init__()
        self.actions = {}
        self.pending = set()

    def add(self, name, sequence, callback):
        mods, key = combination(QKeySequence(sequence))
        if WINDOWS:
            if name in self.actions:
                user32.UnregisterHotKey(None, name)
                del self.actions[name]
            if not user32.RegisterHotKey(None, name, NOREPEAT | mods, key):
                raise OSError(f"Atajo ocupado: {sequence}. Puedes cambiarlo en Ajustes.")
            # WM_HOTKEY's lParam carries the pressed (modifiers, key); a new tuple per binding.
            self.actions[name] = (mods | key << 16, callback)

    def nativeEventFilter(self, kind, message):
        if kind in (b"windows_generic_MSG", b"windows_dispatcher_MSG"):
            msg = w.MSG.from_address(int(message))
            entry = self.actions.get(msg.wParam) if msg.message == WM_HOTKEY else None
            if entry:
                # A press queued under an older binding is dropped; lParam 0 means unspecified.
                if (not msg.lParam or msg.lParam == entry[0]) and msg.wParam not in self.pending:
                    self.pending.add(msg.wParam)
                    QTimer.singleShot(0, lambda name=msg.wParam: self._run(name, entry))
                return True, 0
        return False, 0

    def _run(self, name, entry):
        self.pending.discard(name)
        if self.actions.get(name) is entry:  # still the same binding: not closed or replaced
            entry[1]()

    def close(self):
        for name in self.actions:
            user32.UnregisterHotKey(None, name)
        self.actions.clear()
        self.pending.clear()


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
