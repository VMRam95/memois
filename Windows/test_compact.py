"""Exercise the actual compact panel using synthetic audio and a disposable profile."""
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ["QT_QPA_PLATFORM"] = "offscreen"

import capture
import dialogs
import jobs
import native
import offline
import speech
from app import App
from library import load_meetings
from PySide6.QtCore import QPoint, Qt, QTimer
from PySide6.QtGui import QFont, QKeySequence
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QApplication, QDialog, QMessageBox, QPushButton
from test_capture import LOOP, MIC, fake_module
from test_windows import QT, wait

QT.setFont(QFont("Segoe UI", 10))


def snap(widget, filename):
    # Only for isolated test windows. No desktop capture, real accounts or microphones.
    folder = os.environ.get("MEMOIS_TEST_SHOTS")
    if folder:
        QT.processEvents()
        if not widget.grab().save(str(Path(folder) / (filename + ".png"))):
            raise OSError("No se pudo guardar la captura de la prueba.")


class Panel(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.mod, self.streams = fake_module([MIC, LOOP], LOOP, {MIC["name"]: {}, LOOP["name"]: {}})
        for target, result in (("capture.devices", ([MIC["name"]], True)),
                               ("capture._pyaudio", self.mod), ("dialogs.play_sound", True)):
            driver = patch(target, return_value=result)
            self.addCleanup(driver.stop)
            driver.start()
        self.w = App(self.home, desktop=False)
        self.p = self.w.floating
        self.w.show()
        QT.processEvents()

    def tearDown(self):
        if self.w.preparing:
            self.w.cancel_check()
        if self.w.recording:
            self.w.stop()
            wait(lambda: not self.w.recording)
        self.w.close()
        self.w.deleteLater()
        QT.processEvents()

    def prepare(self):
        w, p = self.w, self.p
        w.compact_button.click()
        self.assertFalse(w.isVisible())
        self.assertTrue(p.isVisible())
        self.assertTrue(p.windowFlags() & Qt.WindowStaysOnTopHint)
        self.assertEqual(p.mode, "idle")
        self.assertEqual(p.size(), p.sizeHint())
        p.start.click()
        self.assertTrue(w.preparing and w.recording.preview)
        wait(lambda: p.confirm.isEnabled())
        self.assertEqual(p.mode, "check")
        self.assertTrue(all(m.value() > 0 for m in p.meters))
        self.assertFalse(any(w.root.iterdir()))

    def record(self):
        self.prepare()
        QTest.keyClick(self.p.name, Qt.Key_Return)
        wait(lambda: self.p.mode == "record" and self.w.sound_started)
        self.assertFalse(self.w.recording.preview)
        self.assertEqual(self.p.size(), self.p.sizeHint())

    def test_full_path_and_restart(self):
        w, p = self.w, self.p
        snap(w, "inicio")
        w.compact_button.click()
        snap(p, "compacto-reposo")
        p.full.click()
        self.prepare()
        QTest.keyClicks(p.name, "Plan de equipo")
        self.assertEqual(w.name.text(), "Plan de equipo")
        p.microphone.setCurrentIndex(1)
        wait(lambda: p.confirm.isEnabled())
        self.assertEqual(w.mic.currentData(), MIC["name"])
        p.refresh.click()
        wait(lambda: p.confirm.isEnabled())
        snap(p, "compacto-preparar")
        self.assertTrue(all(s.closed for s in self.streams[:-2]))
        p.confirm.click()
        wait(lambda: w.sound_started and w.recording.samples >= capture.RATE)
        self.assertTrue(p.isVisible() and all(m.value() > 0 for m in p.mini_meters))
        self.assertEqual(p.mode, "record")
        snap(p, "compacto-grabando")
        p.expand.click()
        self.assertEqual(p.mode, "expanded")
        p.resize(530, 380)
        p.name.selectAll()
        QTest.keyClicks(p.name, "Seguimiento de equipo")
        snap(p, "compacto-ampliado")
        QTest.keyClick(p.name, Qt.Key_Escape)
        self.assertEqual(p.mode, "record")
        self.assertEqual(p.size(), p.sizeHint())
        p.expand.click()
        self.assertEqual(p.width(), 530)
        p.stop.click()
        wait(lambda: not w.recording)
        self.assertEqual(p.mode, "idle")
        self.assertEqual(p.size(), p.sizeHint())
        p.full.click()
        self.assertTrue(w.isVisible())
        self.assertFalse(p.isVisible())
        self.assertTrue(all(s.closed for s in self.streams))
        self.assertEqual(w.selected.name, "Seguimiento de equipo")
        items, errors = load_meetings(w.root)
        self.assertFalse(errors)
        self.assertEqual([item.name for item in items], [w.selected.name])
        self.assertGreater(items[0].data["seconds"], 0)
        self.assertEqual(json.loads(w.config.read_text("utf-8"))["panel_size"], [530, 380])

    def test_escape_and_second_shortcut_cancel_without_meeting(self):
        self.prepare()
        QTest.keyClick(self.p.name, Qt.Key_Escape)
        wait(lambda: not self.w.recording)
        self.assertEqual(self.p.mode, "idle")
        self.p.start.click()
        self.w.toggle()
        wait(lambda: not self.w.recording)
        self.assertFalse(any(self.w.root.iterdir()))
        self.assertFalse(self.w.preparing)
        self.assertTrue(self.p.start.isEnabled())

    def test_check_without_sources_can_be_fixed_or_cancelled(self):
        w, p = self.w, self.p
        w.settings["model"] = speech.BEST
        self.prepare()
        p.system.setChecked(False)
        wait(lambda: p.confirm.isEnabled())
        p.microphone.setCurrentIndex(p.microphone.count() - 1)
        wait(lambda: not w.recording)
        self.assertFalse(p.confirm.isEnabled())
        self.assertIn("Elige un micrófono", p.warning.text())
        p.microphone.setCurrentIndex(0)
        wait(lambda: p.confirm.isEnabled())
        p.live.click()
        p.confirm.click()
        self.assertTrue(w.preparing)
        self.assertIn("clave", p.warning.text())
        p.cancel.click()
        wait(lambda: not w.recording)
        p.full.click()
        self.assertTrue(w.preview.isVisible() and w.record.isEnabled() and w.record.isVisible())
        self.assertFalse(any(w.root.iterdir()))

    def test_startup_error_closes_and_restores_controls(self):
        w, p = self.w, self.p
        with patch("capture.run", side_effect=RuntimeError("Sin dispositivos de audio")):
            w.record.click()
            wait(lambda: not w.recording)
            self.assertTrue(p.warning.isVisible())
            self.assertIn("Sin dispositivos", p.warning.text())
            p.cancel.click()
        self.assertFalse(w.preparing)
        self.assertTrue(w.preview.isVisible() and w.record.isVisible())
        self.assertTrue(w.record.isEnabled() and w.preview.isEnabled())
        self.assertFalse(any(w.root.iterdir()))

    def test_guide_opens_the_copy_beside_the_executable(self):
        with patch("dialogs.sys.frozen", True, create=True), patch("dialogs.QDesktopServices.openUrl") as launch:
            with patch("dialogs.sys.executable", str(self.home / "Memois.exe")):
                dialog = dialogs.Settings(self.w)
                next(b for b in dialog.findChildren(QPushButton) if b.text() == "Guía de Memois").click()
        self.assertEqual(Path(launch.call_args.args[0].toLocalFile()), self.home / "Guia-Memois.html")

    def test_updates_skip_prereleases_and_only_open_version_pages(self):
        dialog = dialogs.Settings(self.w)
        with patch("dialogs.QNetworkAccessManager") as network, patch("dialogs.QDesktopServices.openUrl") as launch:
            reply = network.return_value.get.return_value
            for tags, text in [
                ([{"tag_name": "windows-v1.9.0", "prerelease": True},
                  {"tag_name": "windows-v2.0.0", "draft": True, "prerelease": False},
                  {"tag_name": "macos-v2.0.0", "prerelease": False},
                  {"tag_name": "windows-v1.1.0", "prerelease": False}], "más reciente"),
                ({"message": "no connection"}, "No se pudo"),
                ([{"tag_name": "windows-v1.2.0", "prerelease": False},
                  {"tag_name": "windows-v1.11.0", "prerelease": False}], "Disponible la versión 1.11.0"),
            ]:
                reply.readAll.return_value = json.dumps(tags).encode()
                dialog.updates.click()
                reply.finished.connect.call_args.args[0]()
                self.assertIn(text, dialog.update_result.text())
                self.assertTrue(dialog.updates.isEnabled())
            launch.assert_not_called()
            dialog.download.click()
            self.assertEqual(launch.call_args.args[0].toString(), dialogs.RELEASES + "/tag/windows-v1.11.0")

    def test_move_clamp_and_restore(self):
        w, p = self.w, self.p
        w.settings["position"] = [-9000, 8000]
        w.enter_compact()
        area = p.screen().availableGeometry()
        self.assertTrue(area.contains(p.geometry()))
        point = QPoint(6, 8)
        QTest.mousePress(p, Qt.LeftButton, pos=point)
        QTest.mouseMove(p, point + QPoint(40, -85))
        QTest.mouseRelease(p, Qt.LeftButton, pos=point)
        self.assertEqual(w.settings["position"], [p.x(), p.y()])
        last = p.pos()
        p.full.click()
        w.enter_compact()
        self.assertEqual(p.pos(), last)
        w.settings["free_position"] = False
        p.present("idle")
        self.assertTrue(p.follow.isActive())
        w.restore()
        self.assertFalse(p.follow.isActive())
        self.assertFalse(p.isVisible())

    def test_toggle_captions_only_with_consent(self):
        w, p = self.w, self.p
        w.settings["model"] = speech.BEST
        self.record()
        p.expand.click()
        with patch.object(jobs, "Live") as streaming, patch.object(w, "get_key", return_value="example"):
            streaming.return_value.language = "ES"
            streaming.return_value.status = "En directo"
            streaming.return_value.bytes_sent = 4000
            with patch.object(QMessageBox, "question", return_value=QMessageBox.No):
                p.live.click()
            self.assertFalse(w.live.isChecked())
            streaming.assert_not_called()
            with patch.object(QMessageBox, "question", return_value=QMessageBox.Yes):
                p.live.click()
                wait(lambda: streaming.called)
                streaming.call_args.args[1](1, "Hola")
                wait(lambda: p.caption.toPlainText() == "Hola")
                p.live.click()
                self.assertFalse(w.recording.live)
                streaming.return_value.stop.set.assert_called_once()
                self.assertFalse(p.caption.isVisible())
                p.live.click()
                wait(lambda: streaming.call_count == 2)
                streaming.call_args.args[1](1, "Seguimos")
                wait(lambda: p.caption.toPlainText() == "Hola\nSeguimos")
                p.stop.click()
                wait(lambda: not w.recording)
            self.assertEqual(w.selected.data["live_text"], "Hola Seguimos")
            self.assertFalse(w.live.isChecked())

    def test_live_spanish_sample_without_network(self):
        w, p = self.w, self.p
        raw = bytearray()
        offline.decode(Path(__file__).with_name("Prueba de Memois.mp3").resolve(), threading.Event(), raw.extend)

        def replay(mic, system, stop, on_block, warn):
            for pos in range(0, len(raw), capture.BLOCK_BYTES):
                block = bytes(raw[pos:pos + capture.BLOCK_BYTES])
                on_block(block, capture._level(block), 0)
                if stop.wait(0.02):
                    return
            for _ in range(15):
                on_block(bytes(capture.BLOCK_BYTES), 0, 0)
            stop.wait(40)

        with (patch("speech.websocket.create_connection") as socket, patch("speech.request") as upload,
              patch.object(w, "get_key") as key):
            self.prepare()
            p.live.click()
            p.name.setText("Prueba con el MP3 de Memois")
            self.assertIn("sin clave", p.note.text())
            with patch("capture.run", replay):
                p.confirm.click()
                wait(lambda: w.sound_started and not w.preparing)
                self.assertEqual(p.mode, "expanded")
                p.expand.click()
                self.assertTrue(p.badge.isVisible())
                self.assertFalse(w.settings["expand_subtitles"])
                p.expand.click()
                wait(lambda: "calendario" in p.caption.toPlainText().lower(), 30)
                self.assertIn("local", w.live_status())
                wait(lambda: w.recording.samples >= len(raw) // 2 + capture.RATE)
                snap(p, "compacto-subtitulos-locales")
                p.stop.click()
                wait(lambda: not w.recording, 40)
            socket.assert_not_called()
            upload.assert_not_called()
            key.assert_not_called()
        self.assertIn("calendario", w.selected.data["live_text"].lower())
        items, errors = load_meetings(w.root)
        self.assertFalse(errors)
        self.assertEqual(items[0].data["live_text"], w.selected.data["live_text"])

    def test_missing_local_model_keeps_recording(self):
        w, p = self.w, self.p
        self.record()
        p.expand.click()
        with patch("offline.recognizer", side_effect=RuntimeError()), patch("jobs.Live") as cloud:
            p.live.click()
            wait(lambda: "subtítulos locales" in p.warning.text())
            self.assertTrue(p.warning.isVisible())
            samples = w.recording.samples
            p.live.click()
            wait(lambda: w.recording.samples > samples)
            self.assertFalse(w.recording.live)
            p.stop.click()
            wait(lambda: not w.recording)
            self.assertTrue(w.selected.audio.exists())
            cloud.assert_not_called()

    def test_caption_preference_only_applies_to_local(self):
        w = self.w

        def always_local():
            dialog = QApplication.activeModalWidget()
            dialog.local_subtitles.setChecked(True)
            dialog.save()

        with patch("native.check_shortcuts"):
            QTimer.singleShot(0, always_local)
            w.open_settings()
        self.assertTrue(w.live.isChecked())
        self.prepare()
        self.assertTrue(self.p.live.isChecked())
        self.p.cancel.click()
        wait(lambda: not w.recording)
        fresh = App(self.home, desktop=False)
        self.assertTrue(fresh.live.isChecked())
        fresh.close()
        fresh.deleteLater()

    def test_changing_to_cloud_resets_captions(self):
        w = self.w
        w.live.setChecked(True)
        def select_cloud():
            dialog = QApplication.activeModalWidget()
            dialog.model.setCurrentIndex(1)
            dialog.save()
        with patch("native.check_shortcuts"):
            QTimer.singleShot(0, select_cloud)
            w.open_settings()
        self.assertFalse(w.local())
        self.assertFalse(w.live.isChecked())
        self.assertFalse(self.p.live.isChecked())
        self.assertIn("AssemblyAI", self.p.live.toolTip())

    def test_assign_shortcuts_and_reset(self):
        w = self.w
        with patch("native.check_shortcuts") as validate:
            dialog = dialogs.Settings(w)
            dialog.show()
            for index, name in enumerate(("transcripcion", "atajos", "grabacion", "general", "proyectos")):
                dialog.tabs.setCurrentIndex(index)
                snap(dialog, "ajustes-" + name)
            dialog.tabs.setCurrentIndex(0)
            dialog.model.setCurrentIndex(1)
            snap(dialog, "ajustes-nube")
            dialog.tabs.setCurrentIndex(1)
            change = next(b for b in dialog.findChildren(QPushButton) if b.accessibleName() == "Cambiar · Grabar y parar")
            change.click()
            QTest.keyClick(dialog.shortcuts["hotkey"], Qt.Key_F9, Qt.ControlModifier | Qt.ShiftModifier)
            self.assertEqual(dialog.shortcuts["hotkey"].keySequence(), QKeySequence("Ctrl+Shift+F9"))
            reset = next(b for b in dialog.findChildren(QPushButton) if b.accessibleName().startswith("Restablecer · Grabar"))
            reset.click()
            self.assertEqual(dialog.shortcuts["hotkey"].keySequence(), QKeySequence(dialogs.RECORD))
            dialog.shortcuts["hotkey"].setKeySequence(QKeySequence("Ctrl+Alt+F9"))
            dialog.shortcuts["photo_key"].setKeySequence(QKeySequence("Ctrl+Alt+F10"))
            dialog.save()
            validate.assert_called_once_with("Ctrl+Alt+F9", "Ctrl+Alt+F10")
            self.assertEqual(dialog.result(), QDialog.Accepted)

    if native.WINDOWS:
        def test_native_hotkeys_through_compact_record_and_photo(self):
            # Real registrations. Only this process' thread receives the messages.
            w, p = self.w, self.p
            w.save_settings(hotkey="Ctrl+Alt+Shift+F17", photo_key="Ctrl+Alt+Shift+F18")
            w.keys = native.Shortcuts()
            QT.installNativeEventFilter(w.keys)
            w.register_keys()
            self.assertEqual(len(w.keys.actions), 2)
            w.enter_compact()

            def fire(identifier):
                self.assertTrue(native.user32.PostThreadMessageW(
                    native.kernel32.GetCurrentThreadId(), native.WM_HOTKEY, identifier,
                    w.keys.actions[identifier][0]))

            fire(0x4D01)
            wait(lambda: w.preparing and p.confirm.isEnabled())
            QTest.keyClick(p.name, Qt.Key_Return)
            wait(lambda: w.sound_started and p.mode == "record")
            self.assertEqual(p.size(), p.sizeHint())
            snap(p, "atajo-grabando")
            from unittest.mock import Mock
            screen = Mock()
            screen.geometry.return_value = w.rect()
            screen.grabWindow.return_value = w.grab()
            with patch("app.QApplication.screenAt", return_value=screen):
                fire(0x4D02)
                wait(lambda: w.region is not None)
                QTest.mousePress(w.region, Qt.LeftButton, pos=QPoint(10, 10))
                QTest.mouseMove(w.region, QPoint(240, 66))
                QTest.mouseRelease(w.region, Qt.LeftButton, pos=QPoint(240, 66))
            self.assertIsNone(w.region)
            fire(0x4D01)
            wait(lambda: not w.recording)
            self.assertTrue(w.selected.shot(1).is_file())
            self.assertEqual(p.mode, "idle")

    def test_bad_combo_and_conflict_do_not_overwrite(self):
        dialog = dialogs.Settings(self.w)
        dialog.shortcuts["photo_key"].setKeySequence(QKeySequence(dialogs.RECORD))
        with patch.object(QMessageBox, "warning") as warn:
            dialog.save()
            self.assertIn("distintos", warn.call_args.args[2])
            with patch.object(native, "check_shortcuts", side_effect=OSError("ocupado")):
                dialog.save()
            self.assertIn("ocupado", warn.call_args.args[2])
        self.assertEqual(dialog.result(), QDialog.Rejected)
        self.assertFalse(self.w.config.exists())

    def test_saved_settings_survive_reopen(self):
        w = self.w
        def choose():
            dialog = QApplication.activeModalWidget()
            dialog.shortcuts["hotkey"].setKeySequence(QKeySequence("Alt+Shift+F7"))
            dialog.shortcuts["photo_key"].setKeySequence(QKeySequence("Alt+Shift+F8"))
            dialog.confirm.setChecked(False)
            dialog.always.setChecked(True)
            dialog.effects.setChecked(False)
            dialog.save()
        with patch("native.check_shortcuts"):
            QTimer.singleShot(0, choose)
            w.open_settings()
        self.assertEqual(w.shortcut.text(), "Alt+Shift+F7")
        self.assertTrue(self.p.isVisible())
        self.assertEqual(self.p.mode, "idle")
        w.floating.hide()
        fresh = App(self.home, desktop=False)
        self.assertFalse(fresh.settings["confirm"])
        self.assertFalse(fresh.settings["effects"])
        self.assertEqual(fresh.shortcut.text(), "Alt+Shift+F7")
        self.assertEqual(fresh.settings["photo_key"], "Alt+Shift+F8")
        fresh.close()
        fresh.deleteLater()
