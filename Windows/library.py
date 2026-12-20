"""Per-meeting storage. No index file to rebuild or overwrite after a crash."""
import json
import os
import re
import shutil
import uuid
import wave
from datetime import datetime

RATE = 16000
CHUNK_BYTES = RATE * 2 * 60
EXTENSIONS = (".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".wma", ".mp4", ".webm")


def save_json(path, data):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w", encoding="utf-8") as file:
        json.dump(data, file, ensure_ascii=False, indent=2)
        file.flush()
        os.fsync(file.fileno())
    temporary.replace(path)


def read_json(path):
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise TypeError(f"Archivo no válido: {path.name}")
    return data


def wav_seconds(path):
    with wave.open(str(path), "rb") as wav:
        frames = wav.getnframes()
        width = wav.getsampwidth() * wav.getnchannels()
        if not frames or not wav.getframerate():
            raise ValueError("El archivo WAV no contiene audio.")
        wav.setpos(frames - 1)
        if len(wav.readframes(1)) != width:
            raise ValueError("El archivo WAV está incompleto.")
        return frames / wav.getframerate()


def clock(seconds):
    m, s = divmod(int(seconds), 60)
    return f"{m // 60}:{m % 60:02}:{s:02}" if m >= 60 else f"{m:02}:{s:02}"


class Meeting:
    def __init__(self, folder, data):
        self.folder = folder
        self.data = data

    @classmethod
    def create(cls, root, name="", extension=".wav"):
        if extension not in EXTENSIONS:
            raise ValueError("Formato de audio no compatible.")
        now = datetime.now().astimezone()
        folder = root / uuid.uuid4().hex
        folder.mkdir(parents=True, exist_ok=False)
        meeting = cls(folder, {})
        meeting.update(name=name.strip() or now.strftime("Reunión del %d/%m · %H:%M"),
                       created=now.isoformat(), extension=extension, seconds=0)
        return meeting

    @classmethod
    def import_file(cls, root, path):
        if not path.is_file() or not path.stat().st_size:
            raise ValueError("El archivo está vacío o no se puede abrir.")
        ext = path.suffix.lower()
        seconds = 0
        if ext == ".wav":
            try:
                seconds = wav_seconds(path)
            except (wave.Error, EOFError):
                raise ValueError("No se pudo leer el archivo WAV como audio PCM.") from None
        meeting = cls.create(root, path.stem, ext)
        try:
            partial = meeting.folder / "import.partial"
            shutil.copyfile(path, partial)
            partial.replace(meeting.audio)
            meeting.update(seconds=seconds, imported=True)
        except Exception:
            # Only the new copy belongs to Memois.
            shutil.rmtree(meeting.folder, ignore_errors=True)
            raise
        return meeting

    @property
    def audio(self):
        return self.folder / ("audio" + self.data["extension"])

    @property
    def name(self):
        return self.data["name"]

    @property
    def date(self):
        return datetime.fromisoformat(self.data["created"]).strftime("%d/%m/%Y · %H:%M")

    @property
    def transcript(self):
        names = self.data.get("speakers", {})
        lines = []
        for turn in self.data.get("turns", []):
            speaker = turn.get("speaker")
            text = turn["text"]
            if speaker:
                speaker = names.get(speaker) or f"Voz {speaker}"
                text = f"{speaker}: {text}"
            lines.append(text)
        return "\n\n".join(lines)

    def matches(self, query):
        duration = clock(self.data["seconds"])
        transcript = self.transcript or self.data.get("live_text", "")
        status = "transcrita" if transcript else "pendiente"
        if self.data.get("processed"):
            status += " procesada"
        search = f"{self.name}\n{self.date}\n{duration}\n{status}\n{transcript}"
        return query.strip().casefold() in search.casefold()

    def update(self, **fields):
        new = {**self.data, **fields}
        save_json(self.folder / "meeting.json", new)
        self.data = new

    def shot(self, index):
        # Never interpret a path from imported metadata or a transcript.
        return self.folder / f"captura-{index:04}.png"

    def chunks(self):
        return sorted(p for p in self.folder.glob("part-??????.pcm")
                      if re.fullmatch(r"part-[0-9]{6}\.pcm", p.name) and not p.is_symlink() and p.is_file())

    def finalize(self):
        """Keep every chunk until both the WAV and its metadata are committed."""
        parts = self.chunks()
        if self.data["extension"] != ".wav" or self.audio.is_symlink():
            raise ValueError("No se pueden combinar estos fragmentos.")
        rebuild = not self.audio.exists()
        if not rebuild:
            try:
                wav_seconds(self.audio)
            except (wave.Error, EOFError, ValueError):
                rebuild = True
        if rebuild:
            if not any(part.stat().st_size >= 2 for part in parts):
                raise ValueError("No llegó audio. Revisa las fuentes de grabación.")
            partial = self.folder / "audio.partial"
            if partial.is_symlink():
                raise ValueError("El archivo provisional está enlazado.")
            with wave.open(str(partial), "wb") as wav:
                wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
                for part in parts:
                    with part.open("rb") as src:
                        while block := src.read(65536):
                            wav.writeframesraw(block[:len(block) // 2 * 2])
            wav_seconds(partial)
            if self.audio.exists():
                self.audio.rename(self.folder / f"audio-previo-{uuid.uuid4().hex}.wav")
            partial.replace(self.audio)
        self.update(seconds=wav_seconds(self.audio))
        for part in parts:
            part.unlink()


def from_folder(folder):
    """Recover orphaned audio from an interrupted session without discarding damaged metadata."""
    metadata = folder / "meeting.json"
    if metadata.is_symlink():
        raise ValueError("Los datos de la reunión están enlazados.")
    try:
        data = read_json(metadata)
        if data.get("extension") not in EXTENSIONS or not isinstance(data.get("name"), str):
            raise ValueError("Faltan datos de la grabación.")
        return Meeting(folder, data)
    except (ValueError, TypeError):
        files = [folder / ("audio" + ext) for ext in EXTENSIONS]
        files = [p for p in files if p.is_file() and not p.is_symlink() and p.stat().st_size]
        meeting = Meeting(folder, {})
        parts = meeting.chunks()
        if parts and not any(p.stat().st_size >= 2 for p in parts):
            raise
        if len(files) > 1 or (not files and not parts):
            raise
        path = parts[0] if parts else files[0]
        ext = ".wav" if parts else path.suffix
        seconds = wav_seconds(path) if not parts and ext == ".wav" else 0
        when = datetime.fromtimestamp(path.stat().st_mtime).astimezone()
        if metadata.exists():
            shutil.copyfile(metadata, folder / f"meeting-previo-{uuid.uuid4().hex}.json")
        meeting.update(name=when.strftime("Recuperada del %d/%m · %H:%M"), created=when.isoformat(),
                       extension=ext, seconds=seconds, recovered=True)
        return meeting


def load_meetings(root):
    meetings, errors = [], []
    root.mkdir(parents=True, exist_ok=True)
    for folder in root.iterdir():
        if not re.fullmatch("[0-9a-f]{32}", folder.name) or not folder.is_dir() or folder.is_symlink() or folder.is_junction():
            continue
        try:
            meeting = from_folder(folder)
            if meeting.chunks():
                meeting.finalize()
                meeting.update(recovered=True)
            if not meeting.audio.is_file() or meeting.audio.is_symlink():
                raise ValueError("No hay audio guardado.")
            # Validate fields used by the list before exposing this item.
            meeting.matches("")
            for shot in meeting.data.get("screens", []):
                clock(shot["at"])
            for turn in meeting.data.get("turns", []):
                int(turn["start"])
            meetings.append(meeting)
        except (OSError, EOFError, KeyError, TypeError, ValueError, OverflowError, AttributeError, wave.Error) as error:
            errors.append(f"{folder.name[:8]} · {error}")
    return sorted(meetings, key=lambda item: item.data["created"], reverse=True), errors


class Chunks:
    """Raw PCM has no header that a power loss can leave stale."""
    def __init__(self, folder):
        self.folder = folder
        self.index = self.size = 0
        self.file = None

    def write(self, block):
        while block:
            if self.file is None:
                self.index += 1
                self.file = (self.folder / f"part-{self.index:06}.pcm").open("xb")
                self.size = 0
            n = min(len(block), CHUNK_BYTES - self.size)
            self.file.write(block[:n])
            self.size += n
            block = block[n:]
            if self.size == CHUNK_BYTES:
                self.close()

    def close(self):
        if self.file:
            with self.file as f:
                f.flush()
                os.fsync(f.fileno())
            self.file = None
