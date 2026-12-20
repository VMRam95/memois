"""Projects, templates and CLI paths. Offscreen Qt, temporary folders, no real CLI or meeting."""
import copy
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ["QT_QPA_PLATFORM"] = "offscreen"

import projects
from library import Meeting
from PySide6.QtCore import QTimer
from PySide6.QtWidgets import (
    QApplication,
    QDialog,
    QMessageBox,
    QPlainTextEdit,
    QPushButton,
    QWidget,
)
from widgets import STYLE

QT = QApplication.instance() or QApplication([])
QT.setStyleSheet(STYLE)


def meeting(folder, **data):
    base = {"name": "Equipo {{speakers}}", "created": "2026-12-20T10:30:00+01:00", "extension": ".wav",
            "seconds": 60, "speakers": {"A": "Ana"},
            "turns": [{"speaker": "A", "text": "Hola"}, {"speaker": "B", "text": "Adiós"}]}
    return Meeting(Path(folder), {**base, **data})


class Parent(QDialog):
    def __init__(self, settings):
        super().__init__()
        self.settings = settings
        self.saved = []

    def save_settings(self, **fields):
        self.saved.append(fields)
        self.settings = {**self.settings, **fields}


def editor(dialog, name):
    return next(e for e in dialog.findChildren(QPlainTextEdit) if e.accessibleName() == name)


def answer(action):
    """Act on the modal dialog once it is open. A failure closes it and is raised by the caller."""
    errors = []

    def run():
        dialog = QT.activeModalWidget()
        if dialog is None:
            QTimer.singleShot(10, run)
            return
        try:
            action(dialog)
        except BaseException as error:  # noqa: BLE001 - re-raised outside the modal loop
            errors.append(error)
            dialog.reject()
    QTimer.singleShot(0, run)
    return errors


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.addCleanup(self.tmp.cleanup)
        env = patch.dict(os.environ, {"LOCALAPPDATA": str(self.root), "APPDATA": str(self.root)})
        env.start()
        self.addCleanup(env.stop)
        self.work = self.root / "repo"
        self.work.mkdir()

    def program(self, name):
        path = self.root / "bin" / name
        path.parent.mkdir(exist_ok=True)
        path.write_text("@echo off\n", encoding="utf-8")
        return path


class Executable(Base):
    def test_override_must_be_absolute_named_and_existing(self):
        good = self.program("claude.cmd")
        self.assertEqual(projects.executable("claude", f"  {good}  "), str(good.resolve()))
        for bad in ("claude.exe", r".\claude.exe", str(self.program("claude.bat")), str(self.program("codex.exe")),
                    str(self.program("claude-x.exe")), str(self.root / "missing" / "claude.exe"),
                    r"\\server\share\claude.exe", "C:claude.exe"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                projects.executable("claude", bad)

    def test_unknown_agent(self):
        for call in (lambda: projects.executable("sh"), lambda: projects.override({}, "sh")):
            with self.assertRaises(ValueError):
                call()

    def test_autodetect_skips_relative_current_and_wrong_names(self):
        where = str(self.root / "bin")
        with patch("os.get_exec_path", return_value=["", ".", "bin", str(Path.cwd()), where]), \
                patch("shutil.which", side_effect=lambda tool, path: str(Path(path) / tool)) as which:
            self.assertEqual(projects.executable("codex"), str(Path(where) / "codex.exe"))
        self.assertEqual([c.kwargs["path"] for c in which.call_args_list], [where])

    def test_autodetect_rejects_other_suffix_or_folder(self):
        where = str(self.root / "bin")
        for found in (str(Path(where) / "claude.ps1"), str(self.root / "claude.exe"), "claude.exe"):
            with self.subTest(found=found), patch("os.get_exec_path", return_value=[where]), \
                    patch("shutil.which", return_value=found), self.assertRaises(RuntimeError):
                projects.executable("claude")

    def test_real_which_in_isolated_path(self):
        program = self.program("claude.exe")
        if os.name != "nt":
            program.chmod(0o700)  # Only the temporary fixture. which() checks the executable bit here.
        with patch("os.get_exec_path", return_value=[str(self.root / "bin")]):
            self.assertEqual(Path(projects.executable("claude")), self.root / "bin" / "claude.exe")
            with self.assertRaises(RuntimeError):
                projects.executable("codex")

    def test_override_reader(self):
        self.assertEqual(projects.override({"codex_path": "  C:/x/codex.exe "}, "codex"), "C:/x/codex.exe")
        self.assertEqual(projects.override({"claude_path": None}, "claude"), "")


class Prompt(Base):
    def test_default_prompt_order_speakers_and_safety(self):
        text = projects.build_prompt(meeting(self.root), "", "  Prioriza fechas ")
        self.assertTrue(text.startswith("Transcripción de la reunión «Equipo {{speakers}}» del 20/12/2026 · 10:30."))
        self.assertIn("Participantes: Ana\n\nContexto adicional del usuario:\nPrioriza fechas\n\n", text)
        self.assertIn(projects.SAFETY, text)
        self.assertTrue(text.endswith("Transcripción:\nAna: Hola\n\nVoz B: Adiós"))
        self.assertLess(text.index(projects.SAFETY), text.index("Ana: Hola"))

    def test_template_variables_without_duplicates(self):
        template = ("{{meetingName}}|{{recordingName}}|{{transcriptDate}}|{{meetingDate}}|"
                    "{{speakers}}|{{transcript}}|{{x}}")
        text = projects.build_prompt(meeting(self.root), template)
        first = text.split("\n\n")[0]
        self.assertEqual(first, "Equipo {{speakers}}|Equipo {{speakers}}|20/12/2026 · 10:30|"
                                "20/12/2026 · 10:30|Ana||{{x}}")
        self.assertEqual(text.count("Ana: Hola"), 1)
        self.assertEqual(text.count(projects.SAFETY), 1)
        self.assertNotIn("Contexto adicional", text)

    def test_only_variables_and_live_text(self):
        text = projects.build_prompt(meeting(self.root, turns=[], live_text="En directo"), "{{transcript}}", "x")
        self.assertTrue(text.startswith("Contexto adicional del usuario:\nx\n\n" + projects.SAFETY))
        self.assertTrue(text.endswith("Transcripción:\nEn directo"))
        with self.assertRaises(ValueError):
            projects.build_prompt(meeting(self.root, turns=[]))


class Settings(Base):
    def data(self):
        return {"key": "secreto", "claude_projects": [
            {"id": "1", "name": "Memois", "folder": str(self.work), "prompt": "{{meetingName}}"}],
            "codex_path": "", "other": {"keep": True}}

    def test_fits_tab_and_edits_copy_only(self):
        original = self.data()
        data = copy.deepcopy(original)
        tab = projects.ProjectSettings(None, data)
        tab.resize(580, 400)
        tab.show()
        QT.processEvents()
        claude, codex = tab.agents["claude"], tab.agents["codex"]
        self.assertEqual(claude.list.count(), 1)
        claude.list.setCurrentRow(0)
        self.assertEqual((claude.name.text(), claude.save_button.text()), ("Memois", "Actualizar proyecto"))
        claude.name.setText("Memois Win")
        claude.insert("{{speakers}}")
        self.assertTrue(claude.store())
        self.assertEqual(data, original)  # nothing written before save()
        other = self.root / "other"
        other.mkdir()
        codex.clear()
        with patch("projects.QFileDialog.getExistingDirectory", return_value=str(other)):
            codex.browse()
        self.assertEqual(codex.name.text(), "other")
        self.assertTrue(codex.store())
        program = self.program("codex.exe")
        with patch("projects.QFileDialog.getOpenFileName", return_value=(str(program), "")):
            codex.choose_path()
        tab.save()
        self.assertEqual(data["claude_projects"][0]["name"], "Memois Win")
        self.assertEqual(data["claude_projects"][0]["prompt"], "{{meetingName}} {{speakers}}")
        self.assertEqual([p["name"] for p in data["codex_projects"]], ["other"])
        self.assertEqual(data["codex_path"], str(program))
        self.assertEqual((data["key"], data["other"]), ("secreto", {"keep": True}))
        self.assertEqual(original["claude_projects"][0]["name"], "Memois")
        tab.close()

    def test_validation_and_confirmed_delete(self):
        data = self.data()
        tab = projects.ProjectSettings(None, data)
        claude = tab.agents["claude"]
        with patch.object(QMessageBox, "warning") as warning:
            for name, folder in (("", str(self.work)), ("memois", str(self.work)), ("Otro", "relativa"),
                                 ("Otro", str(self.root / "missing")), ("a\nb", str(self.work))):
                claude.clear()
                claude.name.setText(name)
                claude.folder.setText(folder)
                self.assertFalse(claude.store())
        self.assertEqual(warning.call_count, 5)
        with self.assertRaises(ValueError):
            tab.save()  # unsaved editor
        claude.clear()
        tab.agents["codex"].path.setText(r".\codex.exe")
        with self.assertRaises(ValueError):
            tab.save()
        tab.agents["codex"].path.clear()
        claude.list.setCurrentRow(0)
        with patch.object(QMessageBox, "question", return_value=QMessageBox.No):
            claude.remove()
        self.assertEqual(len(claude.items), 1)
        with patch.object(QMessageBox, "question", return_value=QMessageBox.Yes):
            claude.remove()
        self.assertEqual(claude.items, [])
        self.assertEqual(len(data["claude_projects"]), 1)
        tab.save()
        self.assertEqual(data["claude_projects"], [])
        self.assertTrue(self.work.is_dir())  # the folder itself is never removed

    def test_ignores_malformed_settings(self):
        data = {"claude_projects": [{"id": 1}, "x", {"id": "2", "name": "ok", "folder": "C:/"}], "codex_projects": "x"}
        tab = projects.ProjectSettings(None, data)
        self.assertEqual([p["id"] for p in tab.agents["claude"].items], ["2"])
        self.assertEqual(tab.agents["codex"].items, [])


class Dialog(Base):
    def ask(self, settings, action):
        parent = Parent(settings)
        errors = answer(action)
        with patch.object(QMessageBox, "warning") as warning:
            result = projects.agent_dialog(parent, meeting(self.root))
        if errors:
            raise errors[0]
        return result, parent, warning

    def test_saved_project_uses_its_template(self):
        settings = {"agent": "codex", "codex_projects": [
            {"id": "c1", "name": "Docs", "folder": str(self.work), "prompt": "Para {{meetingName}}"}]}

        def act(dialog):
            choices = dialog.findChildren(projects.Choice)
            self.assertEqual(choices[0].currentData(), "codex")
            self.assertEqual(choices[1].currentText(), "Docs")
            editor(dialog, "Instrucciones para el agente").setPlainText("ignorado")
            editor(dialog, "Contexto adicional").setPlainText("Solo acuerdos")
            next(b for b in dialog.findChildren(QPushButton) if b.text() == "Enviar texto").click()

        result, parent, warning = self.ask(settings, act)
        tool, folder, prompt, name = result
        self.assertEqual((tool, folder, name), ("codex", str(self.work), "Docs"))
        self.assertTrue(prompt.startswith("Para Equipo {{speakers}}\n\nContexto adicional del usuario:\nSolo acuerdos"))
        self.assertNotIn("ignorado", prompt)
        self.assertEqual(parent.saved, [{"agent": "codex"}])
        warning.assert_not_called()

    def test_one_off_folder_respects_legacy_keys(self):
        settings = {"project": str(self.work), "prompt": "Resumen de {{meetingName}}"}

        def act(dialog):
            choices = dialog.findChildren(projects.Choice)
            self.assertEqual(choices[1].currentData(), projects.ONE_OFF)
            self.assertEqual(editor(dialog, "Instrucciones para el agente").toPlainText(),
                             "Resumen de {{meetingName}}")
            next(b for b in dialog.findChildren(QPushButton) if b.text() == "Enviar texto").click()

        result, parent, _ = self.ask(settings, act)
        self.assertEqual(result[:2], ("claude", str(self.work)))
        self.assertEqual(result[3], "repo")
        self.assertTrue(result[2].startswith("Resumen de Equipo {{speakers}}\n\n" + projects.SAFETY))
        self.assertEqual(parent.saved, [{"agent": "claude", "project": str(self.work),
                                         "prompt": "Resumen de {{meetingName}}"}])

    def test_new_project_is_saved_and_validated(self):
        def act(dialog):
            choices = dialog.findChildren(projects.Choice)
            choices[1].setCurrentIndex(choices[1].findData(projects.NEW))
            QT.processEvents()
            visible = sorted((w.geometry() for w in dialog.findChildren(QWidget)
                              if w.parent() is dialog and w.isVisible()), key=lambda r: r.top())
            for upper, lower in zip(visible, visible[1:], strict=False):
                self.assertFalse(upper.intersects(lower), "Los controles no deben solaparse.")
            send = next(b for b in dialog.findChildren(QPushButton) if b.text() == "Enviar texto")
            send.click()  # no folder yet: stays open
            with patch("projects.QFileDialog.getExistingDirectory", return_value=str(self.work)):
                next(b for b in dialog.findChildren(QPushButton) if b.text() == "Elegir…").click()
            send.click()

        result, parent, warning = self.ask({}, act)
        self.assertEqual(warning.call_count, 1)
        self.assertEqual(result[3], "repo")
        saved = parent.settings["claude_projects"]
        self.assertEqual([(p["name"], p["folder"]) for p in saved], [("repo", str(self.work))])
        self.assertEqual(saved[0]["prompt"], projects.DEFAULT)

    def test_cancel_writes_nothing(self):
        settings = {"project": str(self.work)}
        result, parent, _ = self.ask(settings, lambda d: d.reject())
        self.assertIsNone(result)
        self.assertEqual(parent.saved, [])


if __name__ == "__main__":
    unittest.main()
