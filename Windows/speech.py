"""AssemblyAI batch and opt-in live transcription. No Qt or audio device dependency."""
import http.client
import json
import queue
import re
import threading

import websocket

BEST = "assemblyai-stt-3-7"
STANDARD = "universal-2"
LIVE_URL = ("wss://streaming.assemblyai.com/v3/ws?sample_rate=16000&encoding=pcm_s16le"
            "&speech_model=assemblyai-stt-3-7-realtime&language_detection=true")


def request(key, path, body=None, length=None):
    """Use only the service's fixed host, including when a job is resumed."""
    headers = {"Authorization": key, "User-Agent": "Memois/Windows"}
    if length is not None:
        headers.update({"Content-Type": "application/octet-stream", "Content-Length": str(length)})
    elif body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    connection = http.client.HTTPSConnection("api.assemblyai.com", timeout=60, blocksize=65536)
    try:
        connection.request("POST" if body is not None else "GET", "/v2/" + path, body, headers)
        response = connection.getresponse()
        if response.status in (401, 403):
            raise RuntimeError("AssemblyAI rechazó la clave. Revísala en Ajustes.")
        if response.status == 429:
            raise RuntimeError("AssemblyAI ha alcanzado su límite de uso. Revisa tu cuenta.")
        if not 200 <= response.status < 300:
            raise RuntimeError(f"AssemblyAI respondió con HTTP {response.status}.")
        return json.load(response)
    except (OSError, http.client.HTTPException, ValueError):
        raise RuntimeError("No se pudo completar la conexión con AssemblyAI. Revisa la red.") from None
    finally:
        connection.close()


def transcribe(path, key, model, speakers, job, progress, stop):
    if not job:
        progress("Subiendo audio…", "")
        with path.open("rb") as audio:
            url = request(key, "upload", audio, path.stat().st_size)["upload_url"]
        if stop.is_set():
            return
        models = [BEST, STANDARD] if model == BEST else [STANDARD]
        job = request(key, "transcript", {"audio_url": url, "speaker_labels": speakers,
                                          "speech_models": models, "language_detection": True})["id"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", job):
        raise ValueError("Identificador de transcripción no válido.")
    progress("Transcribiendo…", job)
    while not stop.is_set():
        result = request(key, "transcript/" + job)
        if result["status"] == "error":
            progress("No se pudo transcribir el audio.", "")
            raise RuntimeError("AssemblyAI no pudo procesar esta grabación. Comprueba el audio.")
        if result["status"] == "completed":
            turns = [{"speaker": str(row["speaker"]), "start": int(row["start"]),
                      "text": row["text"].strip()} for row in result.get("utterances") or []
                     if row.get("text")]
            if not turns and result.get("text"):
                turns = [{"text": result["text"].strip(), "start": 0}]
            if not turns:
                progress("Sin voz", "")
                raise RuntimeError("No se detectó voz. Comprueba el volumen y las fuentes de audio.")
            return {"turns": turns, "model": result.get("speech_model_used") or model,
                    "seconds": result.get("audio_duration") or 0}
        if result["status"] not in ("queued", "processing"):
            raise RuntimeError("Respuesta inesperada de AssemblyAI.")
        stop.wait(3)


class CaptionStream:
    """Caption processing never waits on the audio thread."""
    def __init__(self, caption, warn):
        self.caption = caption
        self.warn = warn
        self.status = "Conectando…"
        self.language = ""
        self.bytes_sent = 0
        self.audio = queue.Queue(maxsize=180)
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)

    def push(self, pcm):
        if self.stop.is_set():
            return
        try:
            self.audio.put_nowait(pcm)
        except queue.Full:
            self.stop.set()
            self.warn("Los subtítulos no siguen el ritmo del audio. La grabación continúa en el PC.")


class Live(CaptionStream):
    """AssemblyAI is only used when explicitly selected."""
    def __init__(self, key, caption, warn):
        super().__init__(caption, warn)
        self.key = key

    def run(self):
        ws = None
        try:
            ws = websocket.create_connection(LIVE_URL, timeout=12, redirect_limit=0,
                                             header={"Authorization": self.key,
                                                     "AssemblyAI-Version": "2025-05-12"})
            if json.loads(ws.recv()).get("type") != "Begin":
                raise RuntimeError()
            self.status = "En directo"
            ws.settimeout(0.5)
            ended = threading.Event()

            def receive():
                try:
                    while not ended.is_set():
                        try:
                            message = json.loads(ws.recv())
                        except websocket.WebSocketTimeoutException:
                            continue
                        if message["type"] == "Turn" and message.get("transcript"):
                            self.language = (message.get("language_code") or self.language).upper()[:12]
                            self.caption(message["turn_order"], message["transcript"])
                        if message["type"] in ("Error", "Termination"):
                            break
                except (OSError, ValueError, KeyError, websocket.WebSocketException):
                    pass
                finally:
                    ended.set()

            reader = threading.Thread(target=receive, daemon=True)
            reader.start()
            while not ended.is_set():
                try:
                    pcm = self.audio.get(timeout=0.1)
                    ws.send_binary(pcm)
                    self.bytes_sent += len(pcm)
                except queue.Empty:
                    if self.stop.is_set():
                        break
            if ended.is_set() and not self.stop.is_set():
                raise RuntimeError()
            if not ended.is_set():
                ws.send('{"type":"Terminate"}')
                ended.wait(3)
            ended.set()
            reader.join(1)
        except (OSError, ValueError, RuntimeError, TypeError, AttributeError, websocket.WebSocketException):
            # WebSocket exceptions may contain headers or credential-bearing URLs.
            if not self.stop.is_set():
                self.warn("No hay subtítulos. Comprueba la red y la clave. El audio sigue en el PC.")
        finally:
            self.status = "Detenidos" if self.stop.is_set() else "Sin conexión"
            self.stop.set()
            if ws:
                ws.close(timeout=1)
