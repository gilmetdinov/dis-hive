#!/usr/bin/env python3
"""dis-hive TTS: локальный синтез речи Silero (ru) для голосового канала.

POST /tts  {"text": "...", "speaker": "aidar"}  ->  PCM s16le 48 кГц моно (application/octet-stream)
GET  /health                                     ->  {"ok": true, "speakers": [...]}

Слушает только 127.0.0.1. Модель: ~/.dis-hive/models/silero_v4_ru.pt (torch.package).
Один поток синтеза за раз (лок) — Mac не перегружается при наплыве реплик.
"""
import json
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import setproctitle  # type: ignore

    setproctitle.setproctitle("dis-hive-tts")
except ImportError:
    pass

import torch  # noqa: E402

MODEL = os.path.expanduser(os.environ.get("DISHIVE_TTS_MODEL", "~/.dis-hive/models/silero_v4_ru.pt"))
PORT = int(os.environ.get("DISHIVE_TTS_PORT", "8792"))
RATE = 48000

torch.set_num_threads(4)
importer = torch.package.PackageImporter(MODEL)
model = importer.load_pickle("tts_models", "model")
model.to(torch.device("cpu"))
SPEAKERS = [s for s in getattr(model, "speakers", ["aidar", "baya", "kseniya", "xenia", "eugene"]) if s != "random"]
lock = threading.Lock()


def clean(text: str) -> str:
    text = re.sub(r"```.*?```", " (код — в треде) ", text, flags=re.S)
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"https?://\S+", " ссылка в треде ", text)
    text = re.sub(r"[*_#>|~]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:900]


def synth(text: str, speaker: str) -> bytes:
    if speaker not in SPEAKERS:
        speaker = SPEAKERS[0]
    out = []
    # Silero ограничен длиной входа — синтезируем по предложениям.
    for sentence in re.split(r"(?<=[.!?…])\s+", text):
        sentence = sentence.strip()
        if not sentence:
            continue
        for start in range(0, len(sentence), 800):
            chunk = sentence[start : start + 800]
            with lock:
                audio = model.apply_tts(text=chunk, speaker=speaker, sample_rate=RATE)
            out.append((audio.clamp(-1, 1) * 32767).to(torch.int16).numpy().tobytes())
            out.append(b"\x00\x00" * int(RATE * 0.12))  # короткая пауза между фразами
    return b"".join(out)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # тихо: в логах только ошибки
        pass

    def _send(self, code: int, body: bytes, kind: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, json.dumps({"ok": True, "speakers": SPEAKERS}).encode(), "application/json")
        else:
            self._send(404, b"{}", "application/json")

    def do_POST(self):
        if self.path != "/tts":
            self._send(404, b"{}", "application/json")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            data = json.loads(self.rfile.read(length) or b"{}")
            text = clean(str(data.get("text", "")))
            if not text:
                self._send(400, b'{"error":"empty"}', "application/json")
                return
            self._send(200, synth(text, str(data.get("speaker", ""))), "application/octet-stream")
        except Exception as error:  # noqa: BLE001
            print(f"tts error: {error}", file=sys.stderr, flush=True)
            self._send(500, json.dumps({"error": str(error)}).encode(), "application/json")


if __name__ == "__main__":
    print(f"dis-hive-tts: 127.0.0.1:{PORT}, голоса {SPEAKERS}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
