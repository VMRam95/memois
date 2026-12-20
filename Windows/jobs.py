"""Blocking work is isolated from the Qt event loop."""
import os
import subprocess
import threading
import wave
from pathlib import Path

import capture
from library import RATE, Chunks, Meeting
from PySide6.QtCore import QThread, Signal
from speech import Live, transcribe


class Recording(QThread):
    levels = Signal(float, float, float)
    warning = Signal(str)
    caption = Signal(str)

    def __init__(self, root, name, microphone, system, live_key="", preview=False):
        super().__init__()
        self.root, self.name = root, name
        self.microphone, self.system = microphone, system
        self.preview = preview
        self.meeting = None
        self.chunks = None
        self.saved = False
        self.error = ""
        self.stop = threading.Event()
        self.samples = 0
        self.silent = 0
        self.turns = {}
        self.live = Live(live_key, self.on_turn, self.warning.emit) if live_key else None

    def on_turn(self, index, text):
        self.turns[index] = text
        self.caption.emit(text)

    def block(self, pcm, mic, system):
        if not self.preview:
            if self.meeting is None:
                self.meeting = Meeting.create(self.root, self.name)
                self.chunks = Chunks(self.meeting.folder)
            self.chunks.write(pcm)
            if self.live:
                if not self.samples:
                    self.live.thread.start()
                self.live.push(pcm)
            self.silent = self.silent + len(pcm) // 2 if max(mic, system) < 0.0005 else 0
            if self.silent == RATE * 10:
                self.warning.emit("Diez segundos sin señal. Revisa las fuentes y el volumen.")
        self.samples += len(pcm) // 2
        self.levels.emit(self.samples / RATE, mic, system)

    def run(self):
        try:
            capture.run(self.microphone, self.system, self.stop, self.block, self.warning.emit)
        except Exception as error:  # noqa: BLE001 - report all recorder failures across the Qt thread boundary
            self.error = str(error) or "Se interrumpió la grabación."
        finally:
            if self.live:
                self.live.stop.set()
            if self.chunks:
                try:
                    self.chunks.close()
                    self.meeting.finalize()
                    self.saved = True
                except (OSError, ValueError, EOFError, wave.Error) as error:
                    self.error = f"No se pudo terminar el audio. Conserva los fragmentos. {error}"
            if self.live and self.live.thread.ident is not None:
                self.live.thread.join()
                if self.turns and self.saved:
                    try:
                        self.meeting.update(live_text=" ".join(self.turns[i] for i in sorted(self.turns)))
                    except OSError:
                        self.error = "Se guardó el audio, pero no los subtítulos."


class Work(QThread):
    progress = Signal(str, str)

    def __init__(self, action):
        super().__init__()
        self.action = action
        self.result = None
        self.error = ""
        self.stop = threading.Event()

    def run(self):
        try:
            self.result = self.action(self)
        except Exception as error:  # noqa: BLE001 - surface any background failure in the GUI
            self.error = str(error) or "No se pudo completar la operación."


def transcription(meeting, key, model, speakers):
    return Work(lambda task: transcribe(meeting.audio, key, model, speakers,
                                        meeting.data.get("job"), task.progress.emit, task.stop))


def ask_agent(tool, folder, prompt):
    # Constant executable and flags. No transcript or user input in the command line.
    import shutil
    if tool not in ("claude", "codex"):
        raise ValueError("Agente desconocido.")
    # Do not let a meeting, a ZIP or the selected project supply an executable.
    exe = None
    for directory in os.get_exec_path():
        if Path(directory).is_absolute() and Path(directory).resolve() != Path.cwd():
            exe = shutil.which(tool, path=directory)
            if exe and Path(exe).is_absolute() and Path(exe).parent.resolve() == Path(directory).resolve():
                break
            exe = None
    if not exe or Path(exe).suffix.lower() not in (".exe", ".cmd"):
        raise RuntimeError(f"No se encontró {tool}. Instala su CLI e inicia sesión primero.")
    args = (["-p", "--tools", ""] if tool == "claude" else
            ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-"])
    try:
        result = subprocess.run(  # noqa: S603 - fixed CLI flags, meeting text goes only to stdin
                                [exe, *args], input=prompt, text=True, encoding="utf-8",
                                errors="replace", timeout=300, cwd=folder, capture_output=True, check=False,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"{tool} no respondió en cinco minutos.") from None
    if result.returncode or not result.stdout.strip():
        raise RuntimeError(f"No hubo respuesta de {tool}. Comprueba su instalación e inicio de sesión.")
    return result.stdout.strip()
