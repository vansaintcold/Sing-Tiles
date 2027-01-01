# Sing Tiles

A local rhythm game that turns timed words into falling tiles. Play with the keyboard or match pitches using your microphone.

## Features

- Keyboard and microphone modes with timing feedback
- Browser-based pitch detection and vocal calibration
- Song catalogue with difficulty levels and word-synchronized tiles
- Optional local tools for transcription and pitch precomputation

## Tech stack

Python, JavaScript, HTML, CSS, and the browser Web Audio API.

## Architecture

- `server.py` serves the application and loads the song catalogue.
- `frontend/` contains the game interface, input handling, audio processing, and game loop.
- `data/` holds catalogue metadata and optional timed word maps.
- `scripts/` contains tools for preparing word timings and pitches.

## Run locally

Install Python 3.10 or newer, then run from the repository root.

```sh
python3 server.py
```

Open [http://127.0.0.1:8000](http://127.0.0.1:8000). Use A, S, D, and F for keyboard play, and Esc to pause. Allow microphone access for microphone mode. Headphones can reduce feedback.

## Add a local song

1. Place audio you have permission to use in `frontend/audio/`.
2. Add an entry to `data/songs.json` with its ID, title, artist, tag, BPM, audio URL, and clip boundaries. Set `difficulty` to Easy, Medium, or Hard if desired.
3. Provide `lyricWords` as `[start, end, word]` triples in seconds relative to the clip start, or add a word map at `data/lyrics/<id>.json`. Local LRC files at `data/lyrics/<id>.lrc` are also supported, with timestamps relative to the full recording.

Songs need timed words to be playable. The example catalogue in `data/recorded-catalogue.example.json` contains metadata only. Audio and timed lyrics are not bundled.

## Optional preparation tools

On Apple Silicon, install ffmpeg and `mlx-whisper` in a Python environment, then run `python3 scripts/transcribe_words.py`. Use `--song ID` to process one song. Review generated timings against the recording.

For precomputed pitches, install ffmpeg, NumPy, and SciPy, then run `python3 scripts/precompute_word_pitches.py`. Re-run it after changing recordings or word timings. The browser can estimate pitches when precomputed values are absent.

## Screenshots and demo

Gameplay screenshots and a demo can be added here.
