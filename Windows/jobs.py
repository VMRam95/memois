"""Blocking work is isolated from the Qt event loop."""
import ctypes
import subprocess
import sys
import threading
import wave

import capture
import offline
from library import RATE, Chunks, Meeting
from PySide6.QtCore import QThread, Signal
from speech import Live, transcribe


class Recording(QThread):
    levels = Signal(float, float, float)
    warning = Signal(str)
    caption = Signal(str)

    def __init__(self, root, name, microphone, system, live_key="", preview=False, live_local=False):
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
        self.live_key = live_key
        self.live_local = live_local
        self.live = None
        self.sessions = []
        self.turns = {}
        self.turn_lock = threading.Lock()
        self.stream_lock = threading.Lock()

    def set_live(self, key="", local=False):
        with self.stream_lock:
            self.live_key = key
            self.live_local = local
            if not key and not local and self.live:
                self.live.stop.set()
                self.live = None

    def on_turn(self, session, index, text):
        with self.turn_lock:
            if text:
                self.turns[session, index] = text
            else:
                self.turns.pop((session, index), None)
            # Keep the live view bounded. The full transcript is saved at the end.
            recent = sorted(self.turns)[-100:]
            self.caption.emit("\n".join(self.turns[i] for i in recent))

    def stream(self, pcm):
        with self.stream_lock:
            if not self.live_key and not self.live_local:
                return
            if self.live is None:
                session = len(self.sessions)
                def update(i, text):
                    self.on_turn(session, i, text)

                if self.live_local:
                    self.live = offline.Live(update, self.warning.emit)
                else:
                    self.live = Live(self.live_key, update, self.warning.emit)
                self.sessions.append(self.live)
                self.live.thread.start()
            self.live.push(pcm)

    def block(self, pcm, mic, system):
        if not self.preview:
            if self.meeting is None:
                self.meeting = Meeting.create(self.root, self.name)
                self.chunks = Chunks(self.meeting.folder)
            self.chunks.write(pcm)
            self.stream(pcm)
            self.silent = self.silent + len(pcm) // 2 if max(mic, system) < 0.0005 else 0
            if self.silent == RATE * 10:
                self.warning.emit("Diez segundos sin señal. Revisa las fuentes y el volumen.")
        self.samples += len(pcm) // 2
        self.levels.emit(self.samples / RATE, mic, system)

    def run(self):
        awake = sys.platform == "win32" and not self.preview
        if awake:
            ctypes.windll.kernel32.SetThreadExecutionState(0x80000003)
        try:
            capture.run(self.microphone, self.system, self.stop, self.block, self.warning.emit)
        except Exception as error:  # noqa: BLE001 - report all recorder failures across the Qt thread boundary
            self.error = str(error) or "Se interrumpió la grabación."
        finally:
            if awake:
                ctypes.windll.kernel32.SetThreadExecutionState(0x80000000)
            self.set_live("")
            if self.chunks:
                try:
                    self.chunks.close()
                    self.meeting.finalize()
                    self.saved = True
                except (OSError, ValueError, EOFError, wave.Error) as error:
                    self.error = f"No se pudo terminar el audio. Conserva los fragmentos. {error}"
            for stream in self.sessions:
                stream.thread.join()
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


def ask_agent(tool, folder, prompt, override=""):
    # Constant executable and flags. No transcript or user input in the command line.
    import projects
    exe = projects.executable(tool, override)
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
