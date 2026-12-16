#!/usr/bin/env python3
"""dis-hive TTS: локальный синтез речи Silero для голосового канала (ru и en).

POST /tts  {"text": "...", "speaker": "aidar", "lang": "ru"}  ->  PCM s16le 48 кГц моно
GET  /health  ->  {"ok": true, "languages": {"ru": [...голоса], "en": [...голоса]}, "speakers": [...ru]}

`lang` не указан — ru (старый Hub). Язык без модели: 501 {"error": "no_model", "lang": ...} — Hub
такой язык не озвучивает. Голос из запроса, которого нет у модели языка, подбирается по хешу
имени: у одного агента голос стабильный и на русском, и на английском.

Слушает только 127.0.0.1. Модели (torch.package), каждая грузится, только если файл есть:
  ru: ~/.dis-hive/models/silero_v4_ru.pt   (DISHIVE_TTS_MODEL)
  en: ~/.dis-hive/models/silero_v3_en.pt   (DISHIVE_TTS_MODEL_EN)
Один поток синтеза за раз (лок) — Mac не перегружается при наплыве реплик.
"""
import json
import os
import re
import sys
import threading
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import setproctitle  # type: ignore

    setproctitle.setproctitle("dis-hive-tts")
except ImportError:
    pass

import torch  # noqa: E402

from speech_text import speakable  # noqa: E402

PORT = int(os.environ.get("DISHIVE_TTS_PORT", "8792"))
RATE = 48000
TEXT_MAX = 1500  # после раскрытия чисел и слов; сверх — по границе слова
CHUNK_MAX = 800  # предел Silero на один вызов
MODEL_FILES = {
    "ru": os.path.expanduser(os.environ.get("DISHIVE_TTS_MODEL", "~/.dis-hive/models/silero_v4_ru.pt")),
    "en": os.path.expanduser(os.environ.get("DISHIVE_TTS_MODEL_EN", "~/.dis-hive/models/silero_v3_en.pt")),
}
# Английская модель знает en_0…en_117; для агентов берём небольшой набор, а не все подряд.
EN_VOICES = ["en_0", "en_5", "en_21", "en_41", "en_56", "en_73", "en_89", "en_99"]
# То, что бот говорит вместо кода и ссылок.
PHRASES = {
    "ru": {"code": " (код — в треде) ", "link": " ссылка в треде "},
    "en": {"code": " (code in the thread) ", "link": " link in the thread "},
}

torch.set_num_threads(4)
models: dict = {}
speakers: dict = {}
for lang, path in MODEL_FILES.items():
    if not os.path.exists(path):
        continue
    loaded = torch.package.PackageImporter(path).load_pickle("tts_models", "model")
    loaded.to(torch.device("cpu"))
    models[lang] = loaded
    names = [s for s in getattr(loaded, "speakers", []) if s != "random"]
    speakers[lang] = names or ["aidar", "baya", "kseniya", "xenia", "eugene"]
if not models:
    print(f"dis-hive-tts: нет ни одной модели ({', '.join(MODEL_FILES.values())})", file=sys.stderr, flush=True)
    sys.exit(1)
lock = threading.Lock()


def clean(text: str, lang: str) -> str:
    phrases = PHRASES[lang]
    text = re.sub(r"```.*?```", phrases["code"], text, flags=re.S)
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"https?://\S+", phrases["link"], text)
    # Модель молча выбрасывает всё вне своего алфавита — числа и чужие буквы раскрываем в слова.
    return (pieces(speakable(text, lang), TEXT_MAX) or [""])[0]


def pieces(text: str, limit: int) -> list:
    """Куски не длиннее limit, по возможности по границе слова."""
    out = []
    text = text.strip()
    while len(text) > limit:
        cut = text.rfind(" ", 0, limit + 1)
        if cut <= 0:
            cut = limit
        out.append(text[:cut].strip())
        text = text[cut:].strip()
    if text:
        out.append(text)
    return out


def pick_speaker(lang: str, speaker: str) -> str:
    known = speakers[lang]
    if lang == "en":
        if speaker in known:
            return speaker
        pool = [v for v in EN_VOICES if v in known] or known
    else:
        if speaker in known:
            return speaker
        pool = known
    return pool[zlib.crc32(speaker.encode()) % len(pool)]


def synth(text: str, speaker: str, lang: str) -> bytes:
    model = models[lang]
    speaker = pick_speaker(lang, speaker)
    out = []
    # Silero ограничен длиной входа — синтезируем по предложениям.
    for sentence in re.split(r"(?<=[.!?…])\s+", text):
        sentence = sentence.strip()
        if not sentence:
            continue
        for chunk in pieces(sentence, CHUNK_MAX):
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
            body = {"ok": True, "languages": speakers, "speakers": speakers.get("ru", [])}
            self._send(200, json.dumps(body).encode(), "application/json")
        else:
            self._send(404, b"{}", "application/json")

    def do_POST(self):
        if self.path != "/tts":
            self._send(404, b"{}", "application/json")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            data = json.loads(self.rfile.read(length) or b"{}")
            lang = str(data.get("lang") or "ru")
            if lang not in models:
                self._send(501, json.dumps({"error": "no_model", "lang": lang}).encode(), "application/json")
                return
            text = clean(str(data.get("text", "")), lang)
            if not text:
                self._send(400, b'{"error":"empty"}', "application/json")
                return
            self._send(200, synth(text, str(data.get("speaker", "")), lang), "application/octet-stream")
        except Exception as error:  # noqa: BLE001
            print(f"tts error: {error}", file=sys.stderr, flush=True)
            self._send(500, json.dumps({"error": str(error)}).encode(), "application/json")


if __name__ == "__main__":
    print(f"dis-hive-tts: 127.0.0.1:{PORT}, языки {sorted(models)}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
