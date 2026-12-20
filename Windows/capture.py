"""Native WASAPI capture: microphone + system loopback mixed on one clock.

run() blocks the caller's audio thread and hands mono PCM16 LE 16 kHz blocks
of 100 ms to on_block. pyaudiowpatch is imported lazily so tests run anywhere.
"""
import audioop
import collections
import threading
import time
from contextlib import suppress

RATE = 16000
BLOCK_SECONDS = 0.1
BLOCK_BYTES = int(RATE * BLOCK_SECONDS) * 2
LEAD_BLOCKS = 2            # jitter cushion before the first block
MAX_BACKLOG_BLOCKS = 5     # beyond this a source is drifting/stalled: trim
MIC_STALL_SECONDS = 2.0    # a live mic always delivers, even silence
RETRY_SECONDS = 5.0


def _pyaudio():
    import pyaudiowpatch
    return pyaudiowpatch


def _wasapi(pa, pyaudio):
    return pa.get_host_api_info_by_type(pyaudio.paWASAPI)


def _input_devices(pa, pyaudio):
    api = _wasapi(pa, pyaudio)["index"]
    for i in range(pa.get_device_count()):
        info = pa.get_device_info_by_index(i)
        if (info["hostApi"] == api and info["maxInputChannels"] > 0
                and not info.get("isLoopbackDevice", False)):
            yield info


def devices():
    pyaudio = _pyaudio()
    pa = pyaudio.PyAudio()
    try:
        names = [d["name"] for d in _input_devices(pa, pyaudio)]
        return names, _wasapi(pa, pyaudio)["defaultOutputDevice"] >= 0
    finally:
        pa.terminate()


class _Source:
    """Raw device bytes in (PortAudio thread), 16 kHz mono blocks out."""

    def __init__(self, label, info, pyaudio):
        self.label = label
        self.info = info
        self.rate = int(info["defaultSampleRate"])
        self.channels = max(1, int(info["maxInputChannels"]))
        # At 10 ms per callback, cap memory when a disk write stalls.
        self.pending = collections.deque(maxlen=100)
        self.lock = threading.Lock()
        self.buf = bytearray()
        self.state = None
        self.last_data = time.monotonic()
        self.overflows = 0
        self.stream = None
        self.flag_overflow = getattr(pyaudio, "paInputOverflow", 2)
        self.continue_ = getattr(pyaudio, "paContinue", 0)

    def callback(self, data, frames, time_info, status):
        with self.lock:
            if len(self.pending) == self.pending.maxlen or status & self.flag_overflow:
                self.overflows += 1
            self.pending.append(data)
        return (None, self.continue_)

    def convert(self, raw):
        if self.channels > 1:
            raw = _downmix(raw, self.channels)
        if self.rate != RATE:
            raw, self.state = audioop.ratecv(raw, 2, 1, self.rate, RATE, self.state)
        return raw

    def drain(self):
        with self.lock:
            chunks, self.pending = self.pending, collections.deque(maxlen=self.pending.maxlen)
            overflows, self.overflows = self.overflows, 0
        if chunks:
            self.last_data = time.monotonic()
        for raw in chunks:
            self.buf += self.convert(raw)
        return overflows

    def take(self):
        """One block; silence fills a gap so the other source stays aligned."""
        dropped = 0
        if len(self.buf) > MAX_BACKLOG_BLOCKS * BLOCK_BYTES:
            dropped = len(self.buf) - LEAD_BLOCKS * BLOCK_BYTES
            del self.buf[:dropped]
        block = bytes(self.buf[:BLOCK_BYTES])
        del self.buf[:BLOCK_BYTES]
        return block + b"\0" * (BLOCK_BYTES - len(block)), dropped


def _downmix(raw, channels):
    """Average interleaved int16 channels into mono."""
    if channels == 2:
        return audioop.tomono(raw, 2, 0.5, 0.5)
    import array
    samples = array.array("h", raw[: len(raw) // (2 * channels) * 2 * channels])
    mono = array.array("h", (
        sum(samples[i:i + channels]) // channels
        for i in range(0, len(samples), channels)))
    return mono.tobytes()


def _level(block):
    return min(1.0, audioop.rms(block, 2) / 32768 * 4)


def _open(pa, pyaudio, label, info):
    source = _Source(label, info, pyaudio)
    source.stream = pa.open(
        format=pyaudio.paInt16, channels=source.channels, rate=source.rate,
        input=True, input_device_index=info["index"],
        frames_per_buffer=max(1, source.rate // 100),
        stream_callback=source.callback, start=False)
    try:
        source.stream.start_stream()
    except Exception:
        _close(source)
        raise
    return source


def _find_microphone(pa, pyaudio, name):
    if name == "":
        index = _wasapi(pa, pyaudio)["defaultInputDevice"]
        if index < 0:
            raise RuntimeError("no hay micrófono predeterminado")
        return pa.get_device_info_by_index(index)
    for info in _input_devices(pa, pyaudio):
        if info["name"] == name:
            return info
    raise RuntimeError(f"no se encuentra el micrófono «{name}»")


def _close(source):
    # Even if the USB device vanished, give PortAudio a chance to release it.
    with suppress(OSError, RuntimeError, ValueError):
        source.stream.stop_stream()
    with suppress(OSError, RuntimeError, ValueError):
        source.stream.close()


def run(microphone, system, stop, on_block, warn):
    if microphone is None and not system:
        raise ValueError("No hay ninguna fuente de audio activada.")
    pyaudio = _pyaudio()
    pa = pyaudio.PyAudio()
    mic = sys_src = None
    failures = []
    try:
        if microphone is not None:
            try:
                mic = _open(pa, pyaudio, "micrófono",
                            _find_microphone(pa, pyaudio, microphone))
            except (OSError, RuntimeError, ValueError, LookupError) as exc:
                failures.append(f"micrófono: {exc}")
        if system:
            try:
                if _wasapi(pa, pyaudio).get("defaultOutputDevice", 0) < 0:
                    raise RuntimeError("no hay salida de audio predeterminada")
                sys_src = _open(pa, pyaudio, "audio del sistema",
                                pa.get_default_wasapi_loopback())
            except (OSError, RuntimeError, ValueError, LookupError) as exc:
                failures.append(f"audio del sistema: {exc}")
        if mic is None and sys_src is None:
            raise RuntimeError("No se pudo abrir ninguna fuente de audio ("
                               + "; ".join(failures) + ").")
        for failure in failures:
            warn(f"Grabando sin {failure}")
        started = time.monotonic()
        deadline = started + BLOCK_SECONDS * LEAD_BLOCKS
        written = 0
        retry = None
        while not stop.is_set():
            wait = deadline - time.monotonic()
            stopping = wait > 0 and stop.wait(wait)
            end = time.monotonic() if stopping else None
            deadline += BLOCK_SECONDS
            if time.monotonic() - deadline > 1.0:  # caller blocked us: resync
                deadline = time.monotonic() + BLOCK_SECONDS
            blocks = {}
            # Retry a lost source alongside the surviving one. Never silently
            # switch to an unrelated microphone or mistake quiet loopback for loss.
            if retry and not stopping and deadline >= retry[0]:
                _, label, name, tries = retry
                try:
                    info = (_find_microphone(pa, pyaudio, name) if label == "micrófono"
                            else pa.get_default_wasapi_loopback())
                    if info["name"] != name:
                        raise RuntimeError("La fuente predeterminada ha cambiado.")
                    reopened = _open(pa, pyaudio, label, info)
                    if label == "micrófono":
                        mic = reopened
                    else:
                        sys_src = reopened
                    retry = None
                    warn(f"Se ha recuperado el {label}. Revisa el intervalo sin señal.")
                except (OSError, RuntimeError, ValueError, LookupError):
                    retry = (deadline + RETRY_SECONDS, label, name, tries - 1) if tries > 1 else None
                    if not retry:
                        warn(f"No se pudo recuperar el {label}. Continúa la otra fuente.")
            for source in (mic, sys_src):
                if source is None:
                    continue
                if source.drain():
                    warn(f"Se han perdido muestras del {source.label}.")
                if stopping:
                    continue
                try:
                    dead = not source.stream.is_active() or (
                        source is mic
                        and time.monotonic() - source.last_data > MIC_STALL_SECONDS)
                except (OSError, RuntimeError, ValueError):
                    dead = True
                if dead:
                    _close(source)
                    if source is mic:
                        mic = None
                    else:
                        sys_src = None
                    if mic is None and sys_src is None:
                        raise RuntimeError(
                            f"El {source.label} ha dejado de funcionar y no "
                            "queda ninguna fuente de audio.")
                    retry = (deadline + RETRY_SECONDS, source.label, source.info["name"], 3)
                    warn(f"El {source.label} se ha desconectado. Se intentará recuperar. "
                         "La grabación sigue con la otra fuente.")
                    continue
                block, dropped = source.take()
                if dropped:
                    warn(f"Se han descartado {dropped // 2 * 1000 // RATE} ms "
                         f"de retraso del {source.label}.")
                blocks[source.label] = block
            if stopping:
                # The jitter cushion contains the last syllable. Drain what
                # arrived before Stop without waiting for any more callbacks.
                remaining = min(int((end - started) * RATE) * 2 - written,
                                MAX_BACKLOG_BLOCKS * BLOCK_BYTES)
                while remaining > 0 and any(s and s.buf for s in (mic, sys_src)):
                    count = min(remaining, BLOCK_BYTES)
                    a = mic.take()[0][:count] if mic else bytes(count)
                    b = sys_src.take()[0][:count] if sys_src else bytes(count)
                    on_block(audioop.add(a, b, 2), _level(a), _level(b))
                    remaining -= count
                break
            mic_block = blocks.get("micrófono")
            sys_block = blocks.get("audio del sistema")
            if mic_block and sys_block:
                mixed = audioop.add(mic_block, sys_block, 2)
            else:
                mixed = mic_block or sys_block
            written += len(mixed)
            on_block(mixed,
                     _level(mic_block) if mic_block else 0.0,
                     _level(sys_block) if sys_block else 0.0)
    finally:
        for source in (mic, sys_src):
            if source:
                _close(source)
        pa.terminate()
