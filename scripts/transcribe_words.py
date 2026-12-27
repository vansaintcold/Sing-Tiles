"""Create local word maps from recordings already in the project.

Requires ffmpeg and mlx-whisper on Apple Silicon. Review generated timings
and words against the recording before relying on them.
"""
import argparse
import json
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--song", help="Catalogue song ID, or omit for all missing maps")
    parser.add_argument("--model", default="mlx-community/whisper-large-v3-turbo")
    args = parser.parse_args()
    import mlx_whisper

    songs = json.loads((ROOT / "data/songs.json").read_text(encoding="utf-8"))["songs"]
    output = ROOT / "data/lyrics"
    output.mkdir(parents=True, exist_ok=True)
    for song in songs:
        if args.song and song["id"] != args.song:
            continue
        target = output / (song["id"] + ".json")
        if not song.get("audioUrl") or song.get("lyricWords") or target.exists() or (output / (song["id"] + ".lrc")).exists():
            continue
        source = ROOT / "frontend" / song.get("pitchSourceUrl", song["audioUrl"]).lstrip("/")
        if not source.is_file():
            print(song["id"], "recording missing")
            continue
        length = song["clipEnd"] - song["clipStart"]
        with tempfile.TemporaryDirectory() as tmp:
            clip = Path(tmp) / "clip.wav"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(song["clipStart"]),
                            "-i", str(source), "-t", str(length), "-ar", "16000",
                            "-ac", "1", str(clip)], check=True)
            result = mlx_whisper.transcribe(str(clip), path_or_hf_repo=args.model,
                word_timestamps=True, language="en", condition_on_previous_text=False, verbose=None)
        words = []
        for segment in result["segments"]:
            if segment.get("no_speech_prob", 0) > 0.6:
                continue
            for item in segment.get("words", []):
                word = item["word"].strip()
                start, end = max(0, float(item["start"])), min(length, float(item["end"]))
                if word and end > start and item.get("probability", 1) >= 0.25:
                    words.append([round(start, 3), round(end, 3), word])
        if words:
            target.write_text(json.dumps(words, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(song["id"], len(words), "words")


if __name__ == "__main__":
    main()
