from __future__ import annotations

import json
import re
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "frontend"
SONGS = ROOT / "data" / "songs.json"
LYRICS = ROOT / "data" / "lyrics"

_STAMP = re.compile(r"\[(\d{1,3}):(\d{2}(?:\.\d+)?)\]")
_WORD_STAMP = re.compile(r"<(\d{1,3}):(\d{2}(?:\.\d+)?)>")


def read_lrc(path, clip_start, clip_end):
    """Read local LRC timestamps; return times relative to the song clip."""
    lines = []
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        stamps = list(_STAMP.finditer(line))
        if not stamps:
            continue
        body = _STAMP.sub("", line).strip()
        for stamp in stamps:
            time = int(stamp[1]) * 60 + float(stamp[2])
            lines.append((time, body))
    lines.sort(key=lambda entry: entry[0])
    words = []
    for index, (start, body) in enumerate(lines):
        end = lines[index + 1][0] if index + 1 < len(lines) else clip_end
        if end <= start or start >= clip_end or end <= clip_start:
            continue
        marks = list(_WORD_STAMP.finditer(body))
        if marks:
            pieces = []
            prefix = body[:marks[0].start()].strip()
            if prefix:
                pieces.append((start, int(marks[0][1]) * 60 + float(marks[0][2]), prefix))
            for n, mark in enumerate(marks):
                stop = marks[n + 1].start() if n + 1 < len(marks) else len(body)
                next_time = (int(marks[n + 1][1]) * 60 + float(marks[n + 1][2])
                             if n + 1 < len(marks) else end)
                pieces.append((int(mark[1]) * 60 + float(mark[2]), next_time, body[mark.end():stop]))
        else:
            tokens = body.split()
            step = (end - start) / len(tokens) if tokens else 0
            pieces = [(start + n * step, start + (n + 1) * step, word)
                      for n, word in enumerate(tokens)]
        for a, b, text in pieces:
            tokens = text.split()
            step = (b - a) / len(tokens) if tokens else 0
            for n, word in enumerate(tokens):
                lo, hi = max(a + n * step, clip_start), min(a + (n + 1) * step, clip_end)
                if hi > lo:
                    words.append([round(lo - clip_start, 3), round(hi - clip_start, 3), word])
    return words


def load_catalogue():
    catalogue = json.loads(SONGS.read_text(encoding="utf-8"))
    for song in catalogue["songs"]:
        song_id = song["id"]
        # Only catalogue IDs may select a local lyric file.
        if not re.fullmatch(r"[a-z0-9-]+", song_id):
            raise ValueError("Invalid song ID")
        sidecar = LYRICS / f"{song_id}.lrc"
        word_map = LYRICS / f"{song_id}.json"
        if word_map.is_file():
            song["lyricWords"] = json.loads(word_map.read_text(encoding="utf-8"))
        elif sidecar.is_file() and "clipStart" in song and "clipEnd" in song:
            song["lyricWords"] = read_lrc(sidecar, song["clipStart"], song["clipEnd"])
        song["lyricWords"] = song.get("lyricWords") or []
        song["events"] = song.get("events") or []
        song["difficulty"] = song.get("difficulty", "Medium")
        if song["difficulty"] not in ("Easy", "Medium", "Hard"):
            song["difficulty"] = "Medium"
        song["lyricsAvailable"] = bool(song["lyricWords"] or song["events"])
    return catalogue


class VocalTilesHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB), **kwargs)

    def do_GET(self):
        route = urlparse(self.path).path
        if route == "/api/health":
            payload = {"ok": True, "app": "Sing Tiles", "version": "0.2.0"}
            self.send_json(payload)
            return
        if route == "/api/songs":
            try:
                payload = load_catalogue()
                self.send_json(payload)
            except (OSError, ValueError, KeyError) as exc:
                self.send_error(500, f"Could not load song catalogue: {exc}")
            return
        if route == "/":
            self.path = "/index.html"
        return super().do_GET()

    def send_json(self, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print(f"[{self.log_date_time_string()}] {fmt % args}")


def main():
    host, port = "127.0.0.1", 8000
    server = ThreadingHTTPServer((host, port), VocalTilesHandler)
    print("Sing Tiles is ready")
    print(f"Open http://{host}:{port} in Chrome or Edge")
    print("Microphone audio is analysed in your browser and is not uploaded.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Sing Tiles...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
