# Sing Tiles

A local singing rhythm game with falling word tiles, microphone pitch matching and keyboard practice.

## Run

Install Python 3.10 or newer, then run `python3 server.py`. Open http://127.0.0.1:8000 in a browser and allow microphone access if using microphone mode. Use A, S, D and F for keyboard mode; Esc pauses.

## Add your own recordings

The public demo includes practice songs. Recordings and timed lyrics are not bundled. Add audio you have permission to use under `frontend/audio/` and add a catalogue entry in `data/songs.json` with `id`, `title`, `artist`, `tag`, `bpm`, `audioUrl`, `clipStart` and `clipEnd`. Optionally set `pitchSourceUrl` to a separate vocal recording for pitch analysis.

Provide `lyricWords` as [start, end, word] triples in seconds relative to the clip start, or place a local LRC file at `data/lyrics/<id>.lrc`. LRC timestamps refer to the full recording. Enhanced word timestamps are supported; line timestamps are divided evenly among words. Songs without timed lyrics are unavailable until a word map is provided. Pitch estimates from mixed recordings can be inaccurate.

Microphone processing stays in the browser. Use headphones to reduce feedback.

The file `data/recorded-catalogue.example.json` lists the recorded tracks from the local project. To enable a track, add its entry to `data/songs.json`, supply the corresponding audio files at the listed paths, and add its timed lyrics. The example contains metadata only.

Set each song's `difficulty` to `Easy`, `Medium` or `Hard` to show its level. Tiles are created from timed words. You can also supply `data/lyrics/<id>.json` as an array of [start, end, word] triples relative to the clip start.

## Transcribe local recordings

On Apple Silicon, install ffmpeg and `mlx-whisper` in a Python environment, then run `python3 scripts/transcribe_words.py`. Add `--song ID` to process one song. The first run downloads speech model weights. Audio processing stays local. Generated word maps can contain recognition errors, especially with singing. Review them against the recording before use.

## Prepare pitches before playback

For faster song startup, install ffmpeg, numpy and scipy, then run `python3 scripts/precompute_word_pitches.py` from the project folder. The script estimates pitches from local recordings and saves them alongside the timed words in the catalogue. Run it again after changing word timings or recordings. The game can still calculate pitches in the browser when prepared pitches are absent.
