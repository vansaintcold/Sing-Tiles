"""Prepare word pitch estimates from local recordings. Requires ffmpeg, numpy, scipy."""
import argparse
import json
import math
import subprocess
from pathlib import Path

import numpy as np
from scipy.signal import correlate

ROOT = Path(__file__).resolve().parents[1]
RATE = 11025


def detect_midi(frame):
    if np.sqrt(np.mean(frame * frame)) < 0.009:
        return None
    half = len(frame) // 2
    low, high = max(2, int(RATE / 850)), min(half - 1, int(RATE / 75))
    correlation = correlate(frame, frame[:half], mode="valid", method="fft")[:high + 1]
    squares = np.concatenate(([0.0], np.cumsum(frame * frame, dtype=np.float64)))
    shifts = np.arange(high + 1)
    difference = np.maximum(0, squares[half] + squares[shifts + half] - squares[shifts] - 2 * correlation)
    cumulative = np.cumsum(difference[low:])
    normalized = np.ones(high + 1)
    normalized[low:] = difference[low:] * np.arange(1, high - low + 2) / np.maximum(cumulative, 1e-12)
    for tau in range(low + 1, high - 1):
        if normalized[tau] >= 0.16:
            continue
        while tau + 1 < high and normalized[tau + 1] < normalized[tau]:
            tau += 1
        left, center, right = normalized[tau - 1:tau + 2]
        divisor = 2 * (2 * center - right - left)
        shift = (right - left) / divisor if divisor else 0
        period = tau + max(-0.5, min(0.5, shift))
        frequency = RATE / period
        if 75 <= frequency <= 850:
            return round(69 + 12 * math.log2(frequency / 440))
    return None


def make_pitches(song):
    source = ROOT / "frontend" / song.get("pitchSourceUrl", song["audioUrl"]).lstrip("/")
    length = song["clipEnd"] - song["clipStart"]
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(song["clipStart"]),
        "-i", str(source), "-t", str(length), "-ac", "1", "-ar", str(RATE),
        "-f", "f32le", "pipe:1"], check=True, capture_output=True).stdout
    audio = np.frombuffer(raw, dtype="<f4")
    padded = np.pad(audio, (1024, 1024))
    samples = []
    for sample in range(0, len(audio), round(RATE * 0.12)):
        midi = detect_midi(padded[sample:sample + 2048])
        if midi is not None:
            samples.append((sample / RATE, midi))
    if not samples:
        raise ValueError("No pitch detected")
    result = []
    for start, end, _ in song["lyricWords"]:
        pitches = [m for t, m in samples if start <= t <= end]
        if not pitches:
            pitches = [min(samples, key=lambda item: abs(item[0] - (start + end) / 2))[1]]
        result.append(round(float(np.median(pitches))))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--song")
    args = parser.parse_args()
    path = ROOT / "data/songs.json"
    catalogue = json.loads(path.read_text(encoding="utf-8"))
    for song in catalogue["songs"]:
        if args.song and song["id"] != args.song:
            continue
        if not song.get("audioUrl") or not song.get("lyricWords"):
            continue
        pitches = make_pitches(song)
        song["wordPitches"] = pitches
        print(song["id"], len(pitches), "word pitches", flush=True)
    path.write_text(json.dumps(catalogue, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
