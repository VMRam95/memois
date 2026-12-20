"""Global shortcut validation and registration. No hardware, network or input to other apps.

Native cases register unusual combinations on this thread only and deliver WM_HOTKEY with
PostThreadMessageW to this process' own queue.
"""
import ctypes as c
import os
import time
import unittest
from ctypes import wintypes as w
from unittest.mock import Mock, patch

os.environ["QT_QPA_PLATFORM"] = "offscreen"

import native
from PySide6.QtGui import QKeySequence
from PySide6.QtWidgets import QApplication

QT = QApplication.instance() or QApplication([])
# Combinations nobody uses, so the native cases do not depend on other installed apps.
A, B, C = "Ctrl+Alt+Shift+F20", "Ctrl+Alt+Shift+F21", "Ctrl+Alt+Shift+F22"
LPARAM = {A: 7 | 0x83 << 16, B: 7 | 0x84 << 16, C: 7 | 0x85 << 16}


def combo(value):
    return native.combination(QKeySequence(value))


def pump(seconds=0.2):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        QT.processEvents()


class Validation(unittest.TestCase):
    def test_accepted_keys(self):
        for value, expected in {
                "Ctrl+Shift+R": (6, 0x52), "Alt+7": (1, 0x37), "Ctrl+Shift+Space": (6, 0x20),
                "Ctrl+F1": (2, 0x70), "Alt+F11": (1, 0x7A), "Ctrl+F13": (2, 0x7C),
                "Ctrl+Shift+F24": (6, 0x87), "Alt+Home": (1, 0x24), "Ctrl+End": (2, 0x23),
                "Ctrl+PgUp": (2, 0x21), "Alt+PgDown": (1, 0x22), "Ctrl+Left": (2, 0x25),
                "Ctrl+Up": (2, 0x26), "Alt+Right": (1, 0x27), "Ctrl+Shift+Down": (6, 0x28),
                "Ctrl+Insert": (2, 0x2D), "Ctrl+Shift+Del": (6, 0x2E),
                "Alt+Backspace": (1, 0x08), "Ctrl+Return": (2, 0x0D)}.items():
            with self.subTest(value):
                self.assertEqual(combo(value), expected)

    def test_rejected_keys(self):
        for value in ("", "A", "F5", "Shift+B", "Shift+F1", "Meta+A", "Ctrl+Meta+A",
                      "Ctrl+A, Alt+X", "Ctrl+F12", "Alt+Shift+F12", "Ctrl+Esc", "Alt+Tab",
                      "Ctrl+Tab", "Ctrl+Num+1", "Ctrl+Shift", "Ctrl+CapsLock", "Ctrl+Print"):
            with self.subTest(value), self.assertRaises(ValueError):
                combo(value)

    def test_reserved_system_and_editing(self):
        for value in ("Alt+F4", "Alt+Space", "Ctrl+Alt+Del", "Ctrl+C", "Ctrl+V", "Ctrl+X",
                      "Ctrl+Z", "Ctrl+Y", "Ctrl+A"):
            with self.subTest(value), self.assertRaisesRegex(ValueError, "reservad"):
                combo(value)
        self.assertEqual(combo("Ctrl+Shift+C"), (6, 0x43))  # only the plain Ctrl one is reserved

    def test_same_key_compared_by_native_code(self):
        self.assertEqual(combo("Ctrl+Return"), combo("Ctrl+Enter"))
        with self.assertRaisesRegex(ValueError, "distintos"):
            native.check_shortcuts("Ctrl+Return", "Ctrl+Enter")


@unittest.skipUnless(native.WINDOWS, "Requiere la distribución de teclado de Windows")
class Layout(unittest.TestCase):
    def fake(self, scan, mapped=0x2C):
        user32 = Mock(GetKeyboardLayout=Mock(return_value=1), VkKeyScanExW=Mock(return_value=scan),
                      MapVirtualKeyExW=Mock(return_value=mapped))
        return patch.object(native, "user32", user32)

    def test_symbol_follows_active_layout(self):
        with self.fake(0xBC):  # ',' unshifted on VK_OEM_COMMA
            self.assertEqual(combo("Ctrl+,"), (2, 0xBC))
            self.assertEqual(combo("Ctrl+Shift+,"), (6, 0xBC))
        with self.fake(0x131, mapped=0x31):  # '!' is Shift+1
            self.assertEqual(combo("Ctrl+Shift+!"), combo("Ctrl+Shift+1"))
            with self.assertRaises(ValueError):
                combo("Ctrl+!")  # a shifted symbol without Shift is ambiguous

    def test_unreliable_symbols_rejected(self):
        for scan, mapped in ((-1, 0), (0x6BC, 0x2C), (0xBC, 0x8000002C), (0xBC, 0x2E)):
            # not on the layout, needs AltGr, dead key, layout round trip disagrees
            with self.subTest(hex(scan)), self.fake(scan, mapped), self.assertRaises(ValueError):
                combo("Ctrl+,")

    def test_real_layout_symbol_or_clear_error(self):
        found = native._layout_key(ord(","))
        if found and not found[1]:
            self.assertEqual(combo("Ctrl+,"), (2, found[0]))
        else:
            self.assertRaises(ValueError, combo, "Ctrl+,")

    def test_ctrl_alt_that_types_text_is_rejected(self):
        with patch.object(native, "_altgr_char", return_value="@") as altgr, \
                self.assertRaisesRegex(ValueError, "@"):
            combo("Ctrl+Alt+2")
        altgr.assert_called_once_with(0x32, 0)
        with patch.object(native, "_altgr_char", return_value="") as altgr:
            self.assertEqual(combo("Ctrl+Alt+Shift+2"), (7, 0x32))
        altgr.assert_called_once_with(0x32, 4)
        self.assertEqual(native._altgr_char(0x83, False), "")  # F20 never types text


@unittest.skipUnless(native.WINDOWS, "Requiere RegisterHotKey")
class Reservation(unittest.TestCase):
    def free(self, value):
        """True when the combination can be registered now (and releases it again)."""
        ok = bool(native.user32.RegisterHotKey(None, 0x4DE0, native.NOREPEAT | combo(value)[0],
                                               combo(value)[1]))
        if ok:
            native.user32.UnregisterHotKey(None, 0x4DE0)
        return ok

    def test_free_pair_is_released(self):
        self.assertEqual(native.check_shortcuts(A, QKeySequence(B)), [(7, 0x83), (7, 0x84)])
        self.assertTrue(self.free(A) and self.free(B))

    def test_native_conflict_on_each_side_releases_the_other(self):
        keys = native.Shortcuts()
        try:
            keys.add(0x4D0B, A, Mock())
            with self.assertRaisesRegex(OSError, "grabar"):
                native.check_shortcuts(A, B)
            self.assertTrue(self.free(B))
            keys.close()
            keys.add(0x4D0B, B, Mock())
            with self.assertRaisesRegex(OSError, "captura"):
                native.check_shortcuts(A, B)
            self.assertTrue(self.free(A))  # first reservation released in finally
        finally:
            keys.close()
        self.assertTrue(self.free(A) and self.free(B))

    def test_finally_releases_only_what_it_took(self):
        user32 = Mock(RegisterHotKey=Mock(side_effect=[1, 0]))
        with patch.object(native, "user32", user32), self.assertRaises(OSError):
            native.check_shortcuts("Ctrl+Shift+F13", "Ctrl+Shift+F14")
        user32.UnregisterHotKey.assert_called_once_with(None, 0x4DF1)
        user32 = Mock(RegisterHotKey=Mock(side_effect=[1, RuntimeError("boom")]))
        with patch.object(native, "user32", user32), self.assertRaises(RuntimeError):
            native.check_shortcuts("Ctrl+Shift+F13", "Ctrl+Shift+F14")
        user32.UnregisterHotKey.assert_called_once_with(None, 0x4DF1)
        ids = [call.args[1] for call in user32.RegisterHotKey.call_args_list]
        self.assertEqual(ids, [0x4DF1, 0x4DF2])
        self.assertFalse({0x4D01, 0x4D02} & set(ids))  # never the app's own IDs

    def test_invalid_input_never_touches_windows(self):
        user32 = Mock()
        with patch.object(native, "user32", user32), self.assertRaises(ValueError):
            native.check_shortcuts("Ctrl+Shift+F13", "Meta+A")
        user32.RegisterHotKey.assert_not_called()


@unittest.skipUnless(native.WINDOWS, "Requiere la cola de mensajes de Windows")
class Delivery(unittest.TestCase):
    def setUp(self):
        self.keys = native.Shortcuts()
        QT.installNativeEventFilter(self.keys)

    def tearDown(self):
        self.keys.close()
        QT.removeNativeEventFilter(self.keys)

    def post(self, name, lparam):
        self.assertTrue(native.user32.PostThreadMessageW(
            native.kernel32.GetCurrentThreadId(), native.WM_HOTKEY, name, lparam))

    def filter(self, name, lparam):
        msg = w.MSG(None, native.WM_HOTKEY, name, lparam)
        return self.keys.nativeEventFilter(b"windows_generic_MSG", c.addressof(msg))

    def test_press_runs_callback_once(self):
        callback = Mock()
        self.keys.add(0x4D0C, A, callback)
        self.post(0x4D0C, LPARAM[A])
        pump()
        callback.assert_called_once()

    def test_burst_before_callback_runs_once(self):
        callback = Mock()
        self.keys.add(0x4D0C, A, callback)
        for _ in range(3):
            self.post(0x4D0C, LPARAM[A])
        pump()
        callback.assert_called_once()
        self.post(0x4D0C, LPARAM[A])  # a later press runs again
        pump()
        self.assertEqual(callback.call_count, 2)

    def test_stale_press_after_rebinding_is_dropped(self):
        old, new = Mock(), Mock()
        self.keys.add(0x4D0C, A, old)
        self.keys.add(0x4D0C, B, new)
        self.assertEqual(self.filter(0x4D0C, LPARAM[A]), (True, 0))  # consumed, not run
        pump()
        old.assert_not_called()
        new.assert_not_called()
        self.post(0x4D0C, LPARAM[B])
        pump()
        new.assert_called_once()
        old.assert_not_called()

    def test_rebinding_frees_the_previous_combination(self):
        self.keys.add(0x4D0C, A, Mock())
        self.keys.add(0x4D0C, B, Mock())
        other = native.Shortcuts()
        try:
            other.add(0x4D0D, A, Mock())  # would raise if A were still held
            with self.assertRaisesRegex(OSError, "ocupado"):
                other.add(0x4D0E, B, Mock())
            self.assertNotIn(0x4D0E, other.actions)
        finally:
            other.close()

    def test_queued_press_is_dropped_when_closed_or_replaced(self):
        callback = Mock()
        self.keys.add(0x4D0C, A, callback)
        self.assertEqual(self.filter(0x4D0C, LPARAM[A]), (True, 0))
        self.keys.close()
        pump()
        callback.assert_not_called()
        self.keys.add(0x4D0C, A, callback)
        self.filter(0x4D0C, LPARAM[A])
        self.keys.add(0x4D0C, C, Mock())
        pump()
        callback.assert_not_called()

    def test_unknown_or_closed_ids_pass_through(self):
        self.assertEqual(self.filter(0x4D0F, LPARAM[A]), (False, 0))
        self.keys.add(0x4D0C, A, Mock())
        self.keys.close()
        self.keys.close()  # idempotent
        self.assertEqual(self.filter(0x4D0C, LPARAM[A]), (False, 0))


if __name__ == "__main__":
    unittest.main()
