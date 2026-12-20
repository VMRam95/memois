"""Meeting details, playback, permissions and safe recovery on temporary data."""
import os
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

os.environ["QT_QPA_PLATFORM"] = "offscreen"

import dialogs
from app import App
from library import RATE, Chunks, Meeting, load_meetings
from PySide6.QtCore import QPoint, Qt
from PySide6.QtGui import QPixmap
from PySide6.QtTest import QTest
from PySide6.QtWidgets import (
    QCheckBox,
    QDialog,
    QLabel,
    QMessageBox,
    QPushButton,
    QTextBrowser,
)
from test_capture import MIC, tone
from test_compact import snap
from test_windows import QT, wait
from widgets import Choice


class Restore(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.meeting = Meeting.create(self.root, "Seguimiento")
        self.raw = tone(RATE, 1, 0.7)

    def interrupted(self):
        stream = Chunks(self.meeting.folder)
        stream.write(self.raw)
        stream.close()

    def test_bad_metadata_kept_and_chunks_recovered(self):
        self.interrupted()
        folder = self.meeting.folder
        (folder / "meeting.json").write_text('{"name": broken')
        items, errors = load_meetings(self.root)
        self.assertFalse(errors)
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0].data["recovered"])
        self.assertAlmostEqual(items[0].data["seconds"], 0.7)
        backup, = folder.glob("meeting-previo-*.json")
        self.assertEqual(backup.read_text(), '{"name": broken')
        self.assertFalse(items[0].chunks())

    def test_orphaned_audio(self):
        self.interrupted()
        self.meeting.finalize()
        (self.meeting.folder / "meeting.json").unlink()
        items, errors = load_meetings(self.root)
        self.assertFalse(errors)
        self.assertEqual(items[0].audio, self.meeting.audio)
        self.assertAlmostEqual(items[0].data["seconds"], 0.7)

    def test_incomplete_wav_backed_up_before_repair(self):
        self.interrupted()
        with wave.open(str(self.meeting.audio), "wb") as target:
            target.setparams((1, 2, RATE, 0, "NONE", ""))
            target.writeframes(self.raw)
        truncated = self.meeting.audio.read_bytes()[:64]
        self.meeting.audio.write_bytes(truncated)
        items, errors = load_meetings(self.root)
        self.assertFalse(errors)
        previous, = self.meeting.folder.glob("audio-previo-*.wav")
        self.assertEqual(previous.read_bytes(), truncated)
        with wave.open(str(items[0].audio)) as audio:
            self.assertEqual(audio.readframes(audio.getnframes()), self.raw)

    def test_ignore_unrelated_files(self):
        self.interrupted()
        other = self.meeting.folder / "part-notpcm.pcm"
        other.write_bytes(b"untouched")
        self.meeting.finalize()
        self.assertEqual(other.read_bytes(), b"untouched")
        self.assertEqual(self.meeting.data["seconds"], 0.7)


class Detail(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.home = Path(self.temp.name)
        self.sample = Path(__file__).with_name("Prueba de Memois.mp3").resolve()
        with patch("capture.devices", return_value=([MIC["name"]], True)):
            self.w = App(self.home, desktop=False)
        self.w.show()
        self.w.import_audio(self.sample)
        wait(lambda: not self.w.work)
        self.m = self.w.selected

    def tearDown(self):
        if self.w.work:
            wait(lambda: not self.w.work, 10)
        self.w.close()
        self.w.deleteLater()
        QT.processEvents()
        self.temp.cleanup()

    def turns(self):
        self.w.change(name="Revisión semanal", speakers={"A": "Irene", "B": "Jaime"}, turns=[
            {"speaker": "A", "start": 10, "text": "El proyecto empieza en enero."},
            {"speaker": "B", "start": 1130, "text": "Hay que revisar el calendario."},
            {"speaker": "A", "start": 2380, "text": "El proyecto sigue en marcha."},
            {"speaker": "B", "start": 3500, "text": "Actualizamos el <calendario> y el proyecto."}])

    def test_waveform_click_skip_and_search_navigation(self):
        w = self.w
        self.turns()
        wait(lambda: w.slider.peaks and not w.slider.decoder.isDecoding() and w.slider.maximum() > 0, 15)
        self.assertGreater(len(w.slider.peaks), 100)
        self.assertGreater(len(set(w.slider.peaks)), 16)
        self.assertGreater(max(w.slider.peaks), 0)
        QTest.mouseClick(w.slider, Qt.LeftButton, pos=QPoint(w.slider.width() // 2, 8))
        self.assertAlmostEqual(w.slider.value() / w.slider.maximum(), 0.5, places=2)
        w.rewind.click()
        self.assertEqual(w.player.position(), 0)
        w.forward.click()
        self.assertEqual(w.player.position(), min(10000, w.slider.maximum()))
        w.position_changed(1200)
        self.assertEqual(w.active_turn, 1)
        visible = w.text.extraSelections()
        self.assertIn("calendario", visible[0].cursor.selectedText())
        w.find.setText("PROYECTO")
        self.assertEqual(w.match_count.text(), "1/3")
        self.assertIn("<calendario>", w.text.toPlainText())
        self.assertNotIn("Hay que", w.text.toPlainText())
        w.previous_match.click()
        self.assertEqual(w.match_count.text(), "3/3")
        visible = w.text.extraSelections()
        self.assertIn("Actualizamos", visible[0].cursor.selectedText())
        w.next_match.click()
        self.assertEqual(w.match_count.text(), "1/3")
        w.resize(780, 560)
        w.speaker.setCurrentIndex(1)
        QT.processEvents()
        self.assertEqual(w.match_count.text(), "1/2")
        self.assertGreater(w.find.width(), 65)
        self.assertTrue(w.rect().contains(w.speaker.mapTo(w, w.speaker.rect().bottomRight())))
        self.assertNotIn("Jaime", w.text.toPlainText())
        w.resize(1030, 715)
        snap(w, "detalle-busqueda")
        w.find.setText("nada")
        self.assertFalse(w.next_match.isEnabled())
        self.assertEqual(w.match_count.text(), "0/0")

    def test_sidebar_toggle_keeps_selection_and_filter(self):
        w = self.w
        self.turns()
        w.search.setText("proyecto")
        w.side_toggle.click()
        self.assertTrue(w.sidebar.isHidden())
        self.assertTrue(w.settings["collapsed"])
        w.focus_search()
        self.assertFalse(w.sidebar.isHidden())
        self.assertIs(w.selected, self.m)
        self.assertEqual(w.search.text(), "proyecto")

    def test_screenshot_viewer_and_timestamp(self):
        w = self.w
        self.turns()
        pix = QPixmap(130, 105)
        pix.fill(Qt.cyan)
        self.assertTrue(pix.save(str(self.m.shot(1))))
        pix.fill(Qt.green)
        self.assertTrue(pix.save(str(self.m.shot(2))))
        w.change(screens=[{"at": 0.1, "file": "../untrusted.png"}, {"at": 0.8, "file": "captura-0002.png"}])
        self.assertTrue(w.images.isVisible())
        w.copy_text()
        self.assertNotIn("untrusted", QT.clipboard().text())
        self.assertIn("captura-0001.png", QT.clipboard().text())

        def verify(viewer):
            viewer.findChild(Choice).setCurrentIndex(1)
            viewer.findChild(QCheckBox).click()
            self.assertEqual(viewer.findChild(QLabel).pixmap().width(), 130)
            for item in viewer.findChildren(QPushButton):
                if item.text() in ("Copiar imagen", "Ir al audio"):
                    item.click()
            viewer.close()
        with patch.object(QDialog, "exec", verify), patch.object(w, "play_pause") as play:
            dialogs.screenshots(w, self.m)
        self.assertEqual(QT.clipboard().pixmap().toImage().pixelColor(0, 0), Qt.green)
        self.assertEqual(w.player.position(), 800)
        play.assert_called_once()

    def test_agent_round_trip_explicit_folder_and_response(self):
        w = self.w
        self.turns()
        cli = self.home / "codex.exe"
        cli.write_text("test")
        w.save_settings(codex_path=str(cli))
        query = ("codex", str(self.home), "Texto de prueba\nSin comandos", "Reuniones")
        with patch("projects.agent_dialog", return_value=query), patch("jobs.subprocess.run") as invoked, \
                patch("dialogs.answer") as view:
            invoked.return_value.stdout = "Respuesta de prueba"
            invoked.return_value.returncode = 0
            w.agent()
            wait(lambda: not w.work)
            invoked.assert_called_once()
            self.assertEqual(invoked.call_args.args[0][0], str(cli.resolve()))
            self.assertIn("read-only", invoked.call_args.args[0])
            self.assertEqual(invoked.call_args.kwargs["input"], query[2])
            self.assertEqual(invoked.call_args.kwargs["cwd"], str(self.home))
            view.assert_called_once_with(w, "codex", "Reuniones", "Respuesta de prueba")
            self.assertTrue(w.selected.data["processed"])
            w.view_answer("codex")
            self.assertEqual(view.call_count, 2)
            self.assertEqual(view.call_args.args[-1], "Respuesta de prueba")

    def test_answer_from_saved_project_can_be_copied(self):
        text = "Punto de revisión <resumen> & calendario"
        def inspect(viewer):
            self.assertEqual(viewer.findChild(QTextBrowser).toPlainText(), text)
            next(b for b in viewer.findChildren(QPushButton) if b.text() == "Copiar respuesta").click()
        with patch.object(QDialog, "exec", inspect):
            dialogs.answer(self.w, "claude", "Reuniones", text)
        self.assertEqual(QT.clipboard().text(), text)

    def test_repair_then_confirm_bulk_delete_keeps_original_and_other_folders(self):
        w = self.w
        other = Meeting.create(w.root, "Interrumpida")
        source = Chunks(other.folder)
        source.write(tone(RATE, 1, 1))
        source.close()
        foreign = w.root / "otra-carpeta"
        foreign.mkdir()
        w.repair.click()
        wait(lambda: not w.work)
        self.assertEqual(len(w.meetings), 2)
        self.assertEqual(w.selected.folder, self.m.folder)
        w.search.setText("Interrumpida")
        self.assertEqual(w.list.count(), 1)
        with patch.object(QMessageBox, "question", return_value=QMessageBox.No):
            w.clear_all()
        self.assertEqual(len(w.meetings), 2)
        with patch.object(QMessageBox, "question", return_value=QMessageBox.Yes) as confirm:
            w.clear_all()
            self.assertIn("2 grabaciones", confirm.call_args.args[2])
        self.assertEqual(len(w.meetings), 0)
        self.assertTrue(foreign.is_dir())
        self.assertTrue(self.sample.exists())
