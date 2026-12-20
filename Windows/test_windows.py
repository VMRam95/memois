"""Headless suite. No network, real keystrokes, personal audio or cloud credits."""
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from unittest.mock import Mock, patch

os.environ["QT_QPA_PLATFORM"] = "offscreen"
if sys.platform == "win32":
    os.environ.setdefault("QT_QPA_FONTDIR", str(Path(os.environ["SystemRoot"]) / "Fonts"))

import capture
import jobs
import native
import speech
from app import STYLE, App, main
from dialogs import Settings
from library import RATE, Chunks, Meeting, clock, load_meetings
from PySide6.QtCore import QPoint, QSize, Qt, QTimer, QUrl
from PySide6.QtGui import QKeySequence, QPixmap
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QApplication, QMessageBox
from test_capture import LOOP, MIC, fake_module, tone

QT = QApplication.instance() or QApplication([])
QT.setStyle("Fusion")
QT.setStyleSheet(STYLE)
QT.setQuitOnLastWindowClosed(False)


def wait(condition, seconds=5):
    deadline = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("El evento esperado no llegó a tiempo.")
        QT.processEvents()
        time.sleep(0.01)
    QT.processEvents()


class Storage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "reuniones ñ"

    def test_interrupted_two_minutes_plus_partial_sample(self):
        meeting = Meeting.create(self.root, "Reunión")
        chunks = Chunks(meeting.folder)
        data = tone(RATE, 1, 0.1) * 1240
        chunks.write(data + b"\x03")
        chunks.close()
        self.assertEqual(len(meeting.chunks()), 3)
        items, errors = load_meetings(self.root)
        self.assertFalse(errors)
        self.assertTrue(items[0].data["recovered"])
        self.assertEqual(items[0].data["seconds"], 124)
        self.assertFalse(items[0].chunks())
        with wave.open(str(items[0].audio)) as audio:
            self.assertEqual(audio.readframes(audio.getnframes()), data)
        self.assertEqual(len(load_meetings(self.root)[0]), 1)

    def test_disk_failure_keeps_parts_until_metadata_is_saved(self):
        meeting = Meeting.create(self.root)
        chunks = Chunks(meeting.folder)
        chunks.write(tone(RATE, 1, 1))
        chunks.close()
        with patch("library.save_json", side_effect=OSError("disk full")), self.assertRaises(OSError):
            meeting.finalize()
        self.assertTrue(meeting.chunks())
        self.assertEqual(meeting.data["seconds"], 0)
        self.assertEqual(load_meetings(self.root)[0][0].data["seconds"], 1)

    def test_import_copies_original_even_for_duplicate_names(self):
        raw = self.root.parent / "plan.wav"
        with wave.open(str(raw), "wb") as target:
            target.setparams((1, 2, RATE, 0, "NONE", ""))
            target.writeframes(tone(RATE, 1, 1))
        one, two = [Meeting.import_file(self.root, raw) for _ in range(2)]
        self.assertNotEqual(one.audio, two.audio)
        one.audio.unlink()
        self.assertEqual(two.audio.read_bytes(), raw.read_bytes())
        self.assertEqual(two.data["seconds"], 1)

    def test_invalid_or_empty_input(self):
        raw = self.root.parent / "wrong.wav"
        for data in (b"", b"not audio"):
            raw.write_bytes(data)
            with self.assertRaises(ValueError):
                Meeting.import_file(self.root, raw)
        with self.assertRaises(ValueError):
            Meeting.create(self.root, "unsafe", "/../../other")
        self.assertFalse(self.root.exists())

    def test_broken_metadata_never_deletes_the_audio(self):
        bad = Meeting.create(self.root)
        bad.audio.write_bytes(b"saved")
        (bad.folder / "meeting.json").write_text("{")
        items, errors = load_meetings(self.root)
        self.assertEqual((len(items), len(errors)), (0, 1))
        self.assertEqual(bad.audio.read_bytes(), b"saved")

    def test_search_duration_transcript_timestamp_and_speaker(self):
        item = Meeting.create(self.root, "Reunión de producto")
        turn = {"speaker": "A", "text": "Revisar el catálogo", "start": 200}
        item.update(seconds=3723, turns=[turn], speakers={"A": "María"}, processed=True)
        for word in ("REUNIÓN", "catálogo", item.date[:10], "1:02:03", "maría", "procesada", "Transcrita"):
            self.assertTrue(item.matches(word), word)
        self.assertFalse(item.matches("inventario"))
        self.assertEqual(clock(125), "02:05")


class Services(unittest.TestCase):
    def test_upload_model_and_diarization(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp) / "A.wav"
            f.write_bytes(b"pcm")
            api = Mock(side_effect=[{"upload_url": "https://example.test/1"}, {"id": "job1"},
                                     {"status": "queued"}, {"status": "completed", "utterances": [
                                         {"speaker": "A", "start": 200, "text": "hola"}]}])
            events = []
            stop = threading.Event()
            with patch.object(speech, "request", api), patch.object(stop, "wait"):
                result = speech.transcribe(f, "not-a-key", speech.BEST, True, "",
                                           lambda *values: events.append(values), stop)
            self.assertEqual(result["turns"][0]["text"], "hola")
            self.assertEqual(api.call_args_list[0].args[3], 3)
            body = api.call_args_list[1].args[2]
            self.assertEqual(body["speech_models"], [speech.BEST, speech.STANDARD])
            self.assertTrue(body["speaker_labels"])
            self.assertTrue(body["language_detection"])
            self.assertEqual(events[-1][1], "job1")

    def test_resume_only_polls_existing_job(self):
        with patch("speech.request", return_value={"status": "completed", "text": "hola"}) as call:
            result = speech.transcribe(None, "test", speech.STANDARD, False, "xyz", Mock(), threading.Event())
            call.assert_called_once_with("test", "transcript/xyz")
            self.assertEqual(result["turns"], [{"text": "hola", "start": 0}])
        with self.assertRaises(ValueError):
            speech.transcribe(None, "test", speech.STANDARD, False, "../oops", Mock(), threading.Event())

    def test_error_does_not_expose_sensitive_server_responses(self):
        with patch("speech.http.client.HTTPSConnection") as ctor:
            conn = ctor.return_value
            conn.getresponse.return_value.status = 401
            conn.getresponse.return_value.read.return_value = b"secret"
            with self.assertRaisesRegex(RuntimeError, "rechazó") as exc:
                speech.request("secret", "upload", io.BytesIO(), 0)
            self.assertNotIn("secret", str(exc.exception))
            conn.close.assert_called_once()
            conn.getresponse.side_effect = TimeoutError("secret")
            with self.assertRaisesRegex(RuntimeError, "conexión"):
                speech.request("secret", "upload", io.BytesIO(), 0)

    def test_failed_or_silent_job_clears_its_id(self):
        for result in [{"status": "error", "error": "details"}, {"status": "completed", "text": ""}]:
            progress = Mock()
            with patch("speech.request", return_value=result), self.assertRaises(RuntimeError):
                speech.transcribe(None, "test", speech.BEST, True, "abc", progress, threading.Event())
            self.assertEqual(progress.call_args.args[1], "")

    def test_live_turns_replaced_and_socket_closed(self):
        ready = threading.Event()
        end = threading.Event()
        socket = Mock()
        events = iter([{"type": "Begin"}, {"type": "Turn", "turn_order": 1, "transcript": "hol"},
                       {"type": "Turn", "turn_order": 1, "transcript": "hola"}])

        def receive():
            try:
                return json.dumps(next(events))
            except StopIteration:
                ready.set()
                end.wait(3)
                return '{"type":"Termination"}'

        socket.recv.side_effect = receive
        socket.send.side_effect = lambda _: end.set()
        warnings = Mock()
        turns = {}
        live = speech.Live("test", lambda i, t: turns.update({i: t}), warnings)
        with patch("speech.websocket.create_connection", return_value=socket):
            live.push(b"\0" * 3200)
            live.thread.start()
            self.assertTrue(ready.wait(3))
            live.stop.set()
            live.thread.join(4)
        self.assertFalse(live.thread.is_alive())
        self.assertEqual(turns, {1: "hola"})
        warnings.assert_not_called()
        socket.send_binary.assert_called_once()
        socket.close.assert_called_once()

    def test_live_connection_failure_leaves_recording_enabled(self):
        warn = Mock()
        live = speech.Live("private-key", Mock(), warn)
        with patch("speech.websocket.create_connection", side_effect=OSError("private-key")):
            live.run()
        warn.assert_called_once()
        self.assertNotIn("private-key", warn.call_args.args[0])
        self.assertTrue(live.stop.is_set())

    def test_agent_prompt_never_in_command(self):
        where = str(Path(tempfile.gettempdir()).resolve())
        with patch("os.get_exec_path", return_value=[where]), \
                patch("shutil.which", return_value=str(Path(where) / "claude.exe")), \
                patch("jobs.subprocess.run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = "Resumen"
            self.assertEqual(jobs.ask_agent("claude", ".", "privado & <datos>"), "Resumen")
            self.assertNotIn("privado", " ".join(run.call_args.args[0]))
            self.assertNotIn("shell", run.call_args.kwargs)
            self.assertEqual(run.call_args.kwargs["input"], "privado & <datos>")

    def test_reject_unknown_agent(self):
        with patch("jobs.subprocess.run") as run, self.assertRaises(ValueError):
            jobs.ask_agent("not-a-cli", ".", "test")
        run.assert_not_called()

    def test_shortcut_validation(self):
        self.assertEqual(native.combination(QKeySequence("Ctrl+Shift+R")), (6, 82))
        for value in ("", "A", "Ctrl+A, Alt+X", "Meta+A", "Shift+B"):
            with self.assertRaises(ValueError):
                native.combination(QKeySequence(value))


class Startup(unittest.TestCase):
    def test_launch_restore_close_and_reopen(self):
        # Exercise main and the real file lock with an isolated, offscreen desktop.
        with tempfile.TemporaryDirectory() as folder, \
                patch.dict(os.environ, LOCALAPPDATA=folder), patch.object(sys, "argv", ["Memois"]), \
                patch("capture.devices", return_value=([], False)), patch.object(App, "register_keys"), \
                patch("app.QSystemTrayIcon.isSystemTrayAvailable", return_value=False), \
                patch("app.QFileDialog.getOpenFileName", return_value=("", "")) as choose_file, \
                patch.object(QMessageBox, "information") as info:
            lock = Path(folder) / "Memois" / ".running.lock"
            observed = []

            def reopen():
                window = next(w for w in QT.topLevelWidgets() if isinstance(w, App) and w.isVisible())
                observed.append(lock.is_file())
                window.hide()
                with patch.object(sys, "argv", ["Memois", "--compact"]):
                    observed.append(main())
                wait(window.floating.isVisible, 2)
                observed.append(window.compact_mode and not window.isVisible())
                observed.append(main())
                wait(window.isVisible, 2)
                observed.append(window.close())

            for arguments in ([], [""]):
                sys.argv[1:] = arguments
                timer = QTimer()
                timer.setSingleShot(True)
                timer.timeout.connect(lambda: QT.exit(3))
                timer.start(5000)
                QTimer.singleShot(0, reopen)
                try:
                    self.assertEqual(main(), 0)
                finally:
                    timer.stop()
                self.assertFalse(lock.exists())
            self.assertEqual(observed, [True, 0, True, 0, True] * 2)
            info.assert_not_called()
            choose_file.assert_not_called()


class Desktop(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.demo = Path(__file__).with_name("Prueba de Memois.mp3").resolve()
        with patch("capture.devices", return_value=([MIC["name"]], True)):
            self.window = App(self.root, desktop=False)
        # Direct recording with the optional confirmation turned off. The compact
        # confirmation path is exercised separately, including its default.
        self.window.settings.update(confirm=False, effects=False)
        self.window.show()
        QT.processEvents()

    def tearDown(self):
        if self.window.recording:
            self.window.stop()
            wait(lambda: not self.window.recording)
        if self.window.work:
            self.window.work.stop.set()
            wait(lambda: not self.window.work, 15)
        self.window.close()
        self.window.deleteLater()
        QT.processEvents()
        self.temp.cleanup()

    def test_no_devices_import_and_refresh(self):
        w = self.window
        with patch("capture.devices", return_value=([], False)):
            w.refresh.click()
        self.assertIn("SIN DISPOSITIVOS", w.state.text())
        self.assertIn("Actualizar", w.device_help.text())
        self.assertTrue(w.import_button.isEnabled())
        with patch("capture.devices", return_value=([], True)):
            w.refresh.click()
        self.assertIn("LISTO", w.state.text())
        self.assertIn("micrófono", w.device_help.text())
        with patch("capture.devices", return_value=([MIC["name"]], True)):
            w.refresh.click()
        self.assertTrue(w.device_help.isHidden())
        self.assertEqual(w.mic.findData(MIC["name"]), 1)

    def test_device_failure_visible_without_empty_meetings(self):
        w = self.window
        with patch("capture.run", side_effect=RuntimeError("Sin dispositivos de audio")):
            w.record.click()
            wait(lambda: w.recording is None)
        self.assertIn("Sin dispositivos", w.info.text())
        self.assertTrue(w.record.isEnabled())
        self.assertFalse(w.meetings)
        self.assertFalse(list(w.root.iterdir()))

    def test_none_selected_and_no_cloud_key(self):
        w = self.window
        w.mic.setCurrentIndex(w.mic.count() - 1)
        w.system.setChecked(False)
        w.record.click()
        self.assertIn("Elige un micrófono", w.info.text())
        w.system.setChecked(True)
        w.settings["model"] = speech.BEST
        w.live.setChecked(True)
        w.record.click()
        self.assertIn("clave", w.info.text())
        self.assertFalse(w.recording)

    def test_preview_discards_then_record_stop_and_reload(self):
        w = self.window
        mod, _ = fake_module([MIC, LOOP], LOOP, {MIC["name"]: {}, LOOP["name"]: {}})
        with patch.object(capture, "_pyaudio", return_value=mod):
            w.preview.click()
            wait(lambda: w.meters[0].value() > 0)
            w.preview.click()
            wait(lambda: not w.recording)
            self.assertFalse(any(w.root.iterdir()))
            w.name.setText("Una reunión")
            w.record.click()
            wait(lambda: w.floating.isVisible())
            self.assertTrue(all(m.value() > 0 for m in w.meters))
            self.assertFalse(w.list.isEnabled())
            # Select part of our own offscreen Qt window, never a real desktop.
            screen = Mock()
            screen.geometry.return_value = w.rect()
            screen.grabWindow.return_value = w.grab()
            with patch("app.QApplication.screenAt", return_value=screen):
                w.photo.click()
            QTest.mousePress(w.region, Qt.LeftButton, pos=QPoint(10, 10))
            QTest.mouseMove(w.region, QPoint(110, 60))
            QTest.mouseRelease(w.region, Qt.LeftButton, pos=QPoint(110, 60))
            self.assertIsNone(w.region)
            w.stop()
            wait(lambda: not w.recording)
        self.assertFalse(w.floating.isVisible())
        items, errors = load_meetings(w.root)
        self.assertFalse(errors)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0].name, "Una reunión")
        self.assertGreater(items[0].data["seconds"], 0)
        shot, = items[0].data["screens"]
        self.assertGreater(shot["at"], 0)
        image = QPixmap(str(items[0].folder / shot["file"]))
        self.assertEqual(image.size(), QSize(101, 51) * w.devicePixelRatioF())

    def test_exit_during_recording_confirms_save_and_closes(self):
        w = self.window
        mod, _ = fake_module([MIC, LOOP], LOOP, {MIC["name"]: {}, LOOP["name"]: {}})
        with patch.object(capture, "_pyaudio", return_value=mod):
            w.record.click()
            wait(lambda: w.floating.isVisible())
            with patch.object(QMessageBox, "question", return_value=QMessageBox.No):
                w.quit_app()
            self.assertFalse(w.quitting)
            self.assertTrue(w.isVisible())
            with patch.object(QMessageBox, "question", return_value=QMessageBox.Yes):
                w.quit_app()
            wait(lambda: not w.recording and not w.isVisible())
        items, errors = load_meetings(w.root)
        self.assertFalse(errors)
        self.assertEqual(len(items), 1)
        self.assertGreater(items[0].data["seconds"], 0)

    def test_tray_is_opt_in_and_explicit_exit_releases_it(self):
        w = self.window
        w.tray = Mock()
        w.save_settings(tray=True)
        self.assertFalse(w.close())
        self.assertFalse(w.isVisible())
        w.tray.hide.assert_not_called()
        w.restore()
        self.assertTrue(w.isVisible())
        w.quit_app()
        w.tray.hide.assert_called_once()

    def test_local_sample_to_search_without_cloud(self):
        w = self.window
        with patch("speech.request", side_effect=AssertionError("network not expected")):
            w.import_audio(self.demo)
            wait(lambda: not w.work)
            w.transcribe.click()
            wait(lambda: not w.work, 40)
        self.assertIn("calendario", w.selected.transcript.lower(), w.info.text())
        self.assertIn("Vosk", w.detail_status.text())
        self.assertGreater(w.selected.data["seconds"], 3)
        w.search.setText("CALENDARIO")
        self.assertEqual(w.list.count(), 1)
        if folder := os.environ.get("MEMOIS_TEST_SHOTS"):
            wait(lambda: not w.slider.decoder.isDecoding(), 15)
            self.assertTrue(w.grab().save(str(Path(folder) / "transcripcion-local.png")))
        w.search.setText("zzz")
        self.assertEqual(w.list.count(), 0)
        w.search.clear()
        self.assertEqual(w.list.count(), 1)
        w.copy.click()
        self.assertIn("calendario", QT.clipboard().text().lower())
        export = self.root / "reunión de prueba.txt"
        with patch("app.QFileDialog.getSaveFileName", return_value=(str(export), "")):
            w.export_text()
        self.assertEqual(export.read_text(encoding="utf-8"), w.selected.transcript)
        items, errors = load_meetings(w.root)
        self.assertFalse(errors)
        self.assertEqual(items[0].transcript, w.selected.transcript)
        self.assertEqual(next(iter(w.settings["usage"].values()))["cost"], 0)

    def test_cloud_flow_mock_with_speaker_filter_seek_and_copy(self):
        w = self.window
        w.import_audio(self.demo)
        wait(lambda: not w.work)
        w.save_settings(model=speech.BEST, speakers=True)
        result = {"status": "completed", "utterances": [
            {"start": 10, "speaker": "A", "text": "Primer <turno> & prueba"},
            {"start": 600, "speaker": "B", "text": "Segundo turno"}], "audio_duration": 6}
        with patch.object(w, "get_key", return_value="test"), \
                patch.object(QMessageBox, "question", return_value=QMessageBox.Yes), \
                patch("speech.request", side_effect=[{"upload_url": "https://example.test/1"},
                                                      {"id": "test1"}, result]):
            w.transcribe.click()
            wait(lambda: not w.work)
        self.assertIn("<turno> & prueba", w.text.toPlainText())
        self.assertEqual(w.speaker.count(), 3)
        w.speaker.setCurrentIndex(2)
        self.assertNotIn("Primer", w.text.toPlainText())
        self.assertIn("Segundo", w.text.toPlainText())
        w.find.setText("xxx")
        self.assertIn("Sin coincidencias", w.text.toPlainText())
        with patch.object(w, "player") as player:
            w.seek_turn(QUrl("time:600"))
            player.setPosition.assert_called_once_with(600)
        w.change(speakers={"B": "Ana"})
        w.copy.click()
        self.assertIn("Ana: Segundo", QT.clipboard().text())
        self.assertGreater(w.settings["usage"][speech.BEST]["cost"], 0)

    def test_confirm_delete_preserves_source(self):
        w = self.window
        w.import_audio(self.demo)
        wait(lambda: not w.work)
        folder = w.selected.folder
        with patch.object(QMessageBox, "question", return_value=QMessageBox.No):
            w.delete()
        self.assertTrue(folder.is_dir())
        with patch.object(QMessageBox, "question", return_value=QMessageBox.Yes):
            w.delete()
        self.assertFalse(folder.exists())
        self.assertTrue(self.demo.exists())
        self.assertEqual(w.list.count(), 0)

    @patch("native.check_shortcuts", return_value=None)
    def test_settings_protect_key_and_allow_forgetting_it(self, shortcuts):
        d = Settings(self.window)
        d.key.setText("private")
        with patch("native.protect_key", return_value="protected"):
            d.save()
        self.assertEqual(d.data["key"], "protected")
        self.assertNotIn("private", json.dumps(d.data))
        self.window.settings = d.data
        d = Settings(self.window)
        self.assertFalse(d.key.text())
        d.forget.setChecked(True)
        d.save()
        self.assertNotIn("key", d.data)
        self.assertEqual(shortcuts.call_count, 2)

    def test_controls_fit_small_window_and_long_titles(self):
        w = self.window
        for width, height in ((780, 560), (1240, 800)):
            w.resize(width, height)
            w.notice("Sin dispositivos. " * 5, True)
            QT.processEvents()
            for item in (w.record, w.preview, w.import_button, w.preferences):
                self.assertTrue(item.isVisible())
                self.assertTrue(w.rect().contains(item.mapTo(w, item.rect().bottomRight())))
        w.import_audio(self.demo)
        wait(lambda: not w.work)
        w.change(name="Reunión con participantes " * 10)
        w.resize(780, 560)
        QT.processEvents()
        self.assertTrue(w.rect().contains(w.transcribe.mapTo(w, w.transcribe.rect().bottomRight())))
        self.assertEqual(w.detail_title.toolTip(), w.selected.name)


if native.WINDOWS:
    class WindowsIntegration(unittest.TestCase):
        def test_dpapi_round_trip(self):
            value = "memois-test-ü"
            protected = native.protect_key(value)
            self.assertNotIn(value, protected)
            self.assertEqual(native.unprotect_key(protected), value)
            with self.assertRaises((ValueError, OSError)):
                native.unprotect_key("bad!")

        def test_registered_key_delivered_to_own_queue(self):
            keys = native.Shortcuts()
            QT.installNativeEventFilter(keys)
            callback = Mock()
            try:
                keys.add(0x4D0A, "Ctrl+Alt+Shift+9", callback)
                self.assertTrue(native.user32.PostThreadMessageW(
                    native.kernel32.GetCurrentThreadId(), 0x0312, 0x4D0A, 0))
                wait(lambda: callback.called)
                callback.assert_called_once()
            finally:
                keys.close()
                QT.removeNativeEventFilter(keys)


if __name__ == "__main__":
    unittest.main()
