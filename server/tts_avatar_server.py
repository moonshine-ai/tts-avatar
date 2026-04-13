#!/usr/bin/env python3
"""
Static file + TTS API for the speech-avatar demo.

- Serves the repository root (demo/, lib/, images/, …) over HTTP GET.
- POST /api/tts accepts JSON {"text": "...", "voice": "piper_en_US-saikat", "language": "en-us"}
  and returns JSON {"text": "...", "mime": "audio/wav", "audio_base64": "...", "sample_rate": …}.

Synthesis uses Moonshine Voice ``TextToSpeech`` as in:
https://github.com/moonshine-ai/moonshine#getting-started-with-text-to-speech
"""

from __future__ import annotations

import argparse
import array
import base64
import io
import json
import logging
import mimetypes
import threading
import wave
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent.parent

DEFAULT_LANGUAGE = "en-us"
DEFAULT_VOICE = "piper_en_US-saikat"

_tts = None
_tts_key: tuple[str, str] | None = None
_tts_lock = threading.Lock()


def _float_samples_to_wav_bytes(samples, sample_rate: int) -> bytes:
    """Moonshine returns mono float samples (~−1…1) and a sample rate."""
    ints = array.array("h")
    for x in samples:
        v = float(x)
        if v > 1.0:
            v = 1.0
        elif v < -1.0:
            v = -1.0
        ints.append(int(round(v * 32767.0)))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(ints.tobytes())
    return buf.getvalue()


def synthesize_wav_bytes(text: str, *, language: str, voice: str) -> tuple[bytes, int]:
    global _tts, _tts_key
    text = (text or "").strip()
    if not text:
        raise ValueError("empty text")

    from moonshine_voice import TextToSpeech

    with _tts_lock:
        key = (language, voice)
        if _tts is None or _tts_key != key:
            old = _tts
            if old is not None:
                try:
                    old.close()
                except Exception:
                    logging.warning("Failed to close previous TextToSpeech", exc_info=True)
            _tts = TextToSpeech(language, voice=voice, download=True)
            _tts_key = key
        samples, sample_rate = _tts.synthesize(text)

    wav = _float_samples_to_wav_bytes(samples, int(sample_rate))
    return wav, int(sample_rate)


class TtsAvatarRequestHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt: str, *args) -> None:
        logging.info("%s - %s", self.address_string(), fmt % args)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path != "/api/tts":
            self.send_error(HTTPStatus.NOT_FOUND, "Not found")
            return

        max_body = 96 * 1024
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > max_body:
            self.send_error(HTTPStatus.BAD_REQUEST, "Invalid Content-Length")
            return

        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_error(HTTPStatus.BAD_REQUEST, "Expected JSON body")
            return

        text = str(payload.get("text", "")).strip()
        voice_id = str(payload.get("voice", DEFAULT_VOICE)).strip()
        language = str(payload.get("language", DEFAULT_LANGUAGE)).strip()

        try:
            audio, sample_rate = synthesize_wav_bytes(text, language=language, voice=voice_id)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return
        except Exception as exc:
            logging.exception("TTS failed")
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
            return

        body = {
            "text": text,
            "voice": voice_id,
            "language": language,
            "mime": "audio/wav",
            "sample_rate": sample_rate,
            "audio_base64": base64.b64encode(audio).decode("ascii"),
        }
        self._send_json(HTTPStatus.OK, body)

    def _send_json(self, status: HTTPStatus, obj: object) -> None:
        data = json.dumps(obj).encode("utf-8")
        self.send_response(int(status))
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        if path == "/":
            self.send_response(HTTPStatus.MOVED_PERMANENTLY)
            self.send_header("Location", "/demo/speech-avatar-demo.html")
            self.end_headers()
            return

        if path == "/api/tts":
            self._send_json(
                HTTPStatus.OK,
                {
                    "tts_avatar_server": True,
                    "message": "POST JSON to this URL to synthesize speech. "
                    "If you see 501 on POST, you are using python -m http.server; "
                    "run python3 server/tts_avatar_server.py instead.",
                    "post_body_example": {
                        "text": "Hello",
                        "voice": DEFAULT_VOICE,
                        "language": DEFAULT_LANGUAGE,
                    },
                },
            )
            return

        rel = path.lstrip("/")
        if ".." in Path(rel).parts:
            self.send_error(HTTPStatus.FORBIDDEN, "Invalid path")
            return

        target = (ROOT / rel).resolve()
        try:
            target.relative_to(ROOT)
        except ValueError:
            self.send_error(HTTPStatus.FORBIDDEN, "Invalid path")
            return

        if target.is_dir():
            idx = target / "index.html"
            if idx.is_file():
                target = idx
            else:
                self.send_error(HTTPStatus.NOT_FOUND, "Not found")
                return

        if not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "Not found")
            return

        ctype, _ = mimetypes.guess_type(str(target))
        if ctype is None:
            ctype = "application/octet-stream"

        data = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    parser = argparse.ArgumentParser(description="tts-avatar static + TTS server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    httpd = ThreadingHTTPServer((args.host, args.port), TtsAvatarRequestHandler)
    logging.info("Serving %s at http://%s:%s/", ROOT, args.host, args.port)
    logging.info("TTS (Moonshine Voice): POST http://%s:%s/api/tts", args.host, args.port)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        logging.info("Shutting down.")


if __name__ == "__main__":
    main()
