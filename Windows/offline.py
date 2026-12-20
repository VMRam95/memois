"""Bundled Spanish recognizer. Qt decodes locally, including on PCs without speakers."""
import json
import sys
from pathlib import Path

from library import RATE
from PySide6.QtCore import QEventLoop, QTimer, QUrl
from PySide6.QtMultimedia import QAudioDecoder, QAudioFormat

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


def transcribe(path, stop):
    rec = recognizer()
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
    turns = []
    errors = []
    samples = 0

    def append(raw):
        result = json.loads(raw)
        if result.get("text"):
            words = result.get("result") or [{}]
            turns.append({"start": int(words[0].get("start", 0) * 1000), "text": result["text"]})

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
            if rec.AcceptWaveform(raw):
                append(rec.Result())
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
    if stop.is_set():
        return
    append(rec.FinalResult())
    if not turns:
        raise RuntimeError("No se detectó voz en español. Comprueba el audio o prueba con AssemblyAI.")
    return {"turns": turns, "model": "Vosk · español local", "seconds": samples / RATE}
