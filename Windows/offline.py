"""Bundled Spanish recognizer. Qt decodes locally, including on PCs without speakers."""
import json
import queue
import sys
from pathlib import Path

from library import RATE
from PySide6.QtCore import QEventLoop, QTimer, QUrl
from PySide6.QtMultimedia import QAudioDecoder, QAudioFormat
from speech import CaptionStream

MODEL = "vosk-model-small-es-0.42"
MODE = "local"
MODEL_DIR = Path(__file__).parent / ("" if getattr(sys, "frozen", False) else "build") / MODEL


def recognizer():
    from vosk import KaldiRecognizer, Model, SetLogLevel
    if not (MODEL_DIR / "am" / "final.mdl").is_file():
        raise RuntimeError("Falta el modelo de español. Extrae de nuevo el ZIP completo de Memois.")
    SetLogLevel(-1)
    recognizer = KaldiRecognizer(Model(str(MODEL_DIR)), RATE)
    recognizer.SetWords(True)
    return recognizer


class Live(CaptionStream):
    """Feed the same 16 kHz PCM that is written to the recording, without uploading it."""
    def run(self):
        try:
            self.status = "Cargando el modelo local…"
            rec = recognizer()
            self.status = "En directo · español local"
            index, previous = 0, ""
            while True:
                try:
                    pcm = self.audio.get(timeout=0.1)
                except queue.Empty:
                    if self.stop.is_set():
                        break
                    continue
                final = rec.AcceptWaveform(pcm)
                value = json.loads(rec.Result() if final else rec.PartialResult())
                text = value.get("text" if final else "partial", "").strip()
                if text != previous:
                    self.caption(index, text)
                    previous = text
                if final:
                    index += 1
                    previous = ""
            text = json.loads(rec.FinalResult()).get("text", "").strip()
            if text or previous:
                self.caption(index, text or previous)
            self.status = "Detenidos"
        except Exception:  # noqa: BLE001 - including model load and recognition errors from Vosk
            self.status = "Modelo local no disponible"
            self.warn("No hay subtítulos locales. Revisa el modelo de español. La grabación sigue en el PC.")
        finally:
            self.stop.set()


def decode(path, stop, consume):
    decoder = QAudioDecoder()
    fmt = QAudioFormat()
    fmt.setSampleRate(RATE)
    fmt.setChannelCount(1)
    fmt.setSampleFormat(QAudioFormat.Int16)
    decoder.setAudioFormat(fmt)
    decoder.setSource(QUrl.fromLocalFile(str(path)))
    loop = QEventLoop()
    timeout = QTimer()
    timeout.setSingleShot(True)
    errors = []
    samples = 0

    def fail(*_):
        errors.append("No se pudo leer el audio para transcribirlo. Prueba con un WAV o MP3 válido.")
        loop.quit()

    def read():
        nonlocal samples
        if stop.is_set():
            loop.quit()
            return
        try:
            buf = decoder.read()
            if buf.format() != fmt:
                fail()
                return
            raw = bytes(buf.constData())
            samples += len(raw) // 2
            consume(raw)
            timeout.start(30000)
        except Exception:  # noqa: BLE001 - Vosk raises plain Exception on recognition failure
            fail()

    decoder.bufferReady.connect(read)
    decoder.finished.connect(loop.quit)
    decoder.error.connect(fail)
    timeout.timeout.connect(fail)
    timeout.start(30000)
    QTimer.singleShot(0, decoder.start)
    loop.exec()
    timeout.stop()
    decoder.stop()
    if errors:
        raise RuntimeError(errors[0])
    return samples


def transcribe(path, stop):
    rec = recognizer()
    turns = []

    def append(raw):
        result = json.loads(raw)
        if result.get("text"):
            words = result.get("result") or [{}]
            turns.append({"start": int(words[0].get("start", 0) * 1000), "text": result["text"]})

    def consume(raw):
        if rec.AcceptWaveform(raw):
            append(rec.Result())

    samples = decode(path, stop, consume)
    if stop.is_set():
        return
    append(rec.FinalResult())
    if not turns:
        raise RuntimeError("No se detectó voz en español. Comprueba el audio o prueba con AssemblyAI.")
    return {"turns": turns, "model": "Vosk · español local", "seconds": samples / RATE}
