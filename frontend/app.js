(() => {
    'use strict';
    const $ = (id) => document.getElementById(id);
    const LANE_KEYS = ['a', 's', 'd', 'f'];
    const KEY_LANES = Object.fromEntries(LANE_KEYS.map((key, lane) => [key, lane]));
    const NOTE_NAMES = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
    const PITCH_TOLERANCE = 2.0;
    const HIT_WINDOW = 0.5;
    const FREE_MISSES = 3;
    const HOLD_RELEASE_GRACE = 0.5;
    const LIVES_MAX = 5;
    let backingVolume = 0.28, activeBackingVoices = [], backingAudio = $('backingAudio'), backingAudioAudible = false;
    const AUDIO_NOTE_LEAD_IN = 3;
    const TILE_TRAVEL_SECONDS = 3.1;
    let gameSpeed = 0.85, draftSpeed = 0.85;
    backingAudio.preload = 'auto';
    let songs = [], selectedSong = null, mode = 'keys', audioContext = null, analyser = null, micStream = null, micBuffer = null, micSource = null;
    let startingSong = false;
    let draftMode = 'keys';
    const heldKeys = new Set();
    let animationFrame = 0, lastPitchAt = 0, pitchHistory = [], currentPitch = null, calibrationOffset = 0, calibrationPitches = [];
    let state = 'menu', startedAt = 0, pausedAt = 0, pausedTotal = 0, songTime = 0, score = 0, streak = 0, lives = LIVES_MAX, freeMisses = FREE_MISSES, best = 0, toastTimer = 0;
    let events = [], lyricEvents = [], tileEls = [], laneEls = [], characterLane = 0;
    let lyricLines = [], lyricLineIndex = -1, lyricWordIndex = -1, activeLyricTile = -1;

    function midiName(midi) { const n = Math.round(midi); return `${NOTE_NAMES[(n % 12 + 12) % 12]}${Math.floor(n / 12) - 1}`; }
    function frequencyToMidi(freq) { return 69 + 12 * Math.log2(freq / 440); }
    function median(values) { const v = [...values].sort((a,b) => a-b); return v.length ? v[Math.floor(v.length/2)] : null; }
    function formatTime(seconds) { const s = Math.max(0, Math.floor(seconds)); return `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`; }
    function showToast(message, duration = 2100) { $('toast').textContent = message; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), duration); }
    function bestKey(song) { return `vocal-tiles-best-${song.id}`; }
    function songCountdown() { return Math.max(1, Number(selectedSong?.countdownSeconds) || 3); }

    function preparePlaybackSpeed() {
      backingAudio.defaultPlaybackRate = gameSpeed;
      backingAudio.playbackRate = gameSpeed;
      backingAudio.preservesPitch = true;
      if ('webkitPreservesPitch' in backingAudio) backingAudio.webkitPreservesPitch = true;
    }

    async function ensureAudioContext() {
      if (!audioContext) audioContext = new (window.AudioContext || window.webkitAudioContext)();
      if (audioContext.state === 'suspended') await audioContext.resume();
    }

    function playGuideNote(midi, duration) {
      if (!audioContext || audioContext.state !== 'running') return;
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      const start = audioContext.currentTime;
      const length = Math.max(0.12, Math.min(0.34, duration * 0.42));
      oscillator.type = 'sine';
      oscillator.frequency.value = 440 * Math.pow(2, (midi - 69) / 12);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.045, start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
      oscillator.connect(gain); gain.connect(audioContext.destination);
      oscillator.start(start); oscillator.stop(start + length + 0.02);
    }

    function playBackingNote(midi, duration) {
      if (!audioContext || audioContext.state !== 'running' || backingVolume <= 0) return;
      const start = audioContext.currentTime;
      const length = Math.max(0.22, Math.min(2.4, duration));
      for (const note of [midi - 12, midi - 7]) {
        const oscillator = audioContext.createOscillator();
        const gain = audioContext.createGain();
        oscillator.type = 'triangle';
        oscillator.frequency.value = 440 * Math.pow(2, (note - 69) / 12);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(0.012 * backingVolume, start + 0.07);
        gain.gain.setTargetAtTime(0.0001, start + length - 0.06, 0.035);
        oscillator.connect(gain); gain.connect(audioContext.destination);
        oscillator.onended = () => { activeBackingVoices = activeBackingVoices.filter(voice => voice !== oscillator); };
        activeBackingVoices.push(oscillator);
        oscillator.start(start); oscillator.stop(start + length + 0.08);
      }
    }

    function stopBackingNotes() {
      if (!audioContext) return;
      for (const oscillator of activeBackingVoices) {
        try { oscillator.stop(audioContext.currentTime + 0.02); } catch (_) {}
      }
      activeBackingVoices = [];
    }

    function primeBackingAudio() {
      if (!selectedSong?.audioUrl) return;
      backingAudio.pause();
      backingAudio.src = selectedSong.audioUrl;
      preparePlaybackSpeed();
      backingAudio.volume = 0;
      backingAudioAudible = false;
      backingAudio.play().catch(error => console.warn('Backing audio could not start', error));
    }

    function waitForAudioState(predicate, events, timeout = 12000) {
      if (predicate()) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          events.forEach(name => backingAudio.removeEventListener(name, check));
          backingAudio.removeEventListener('error', fail);
        };
        const check = () => { if (predicate()) { cleanup(); resolve(); } };
        const fail = () => { cleanup(); reject(new Error('Could not load the recording.')); };
        const timer = setTimeout(() => { cleanup(); reject(new Error('The recording took too long to load.')); }, timeout);
        events.forEach(name => backingAudio.addEventListener(name, check));
        backingAudio.addEventListener('error', fail);
        check();
      });
    }

    async function seekBackingTo(time) {
      await waitForAudioState(() => backingAudio.readyState >= 1, ['loadedmetadata', 'loadeddata', 'canplay']);
      backingAudio.currentTime = time;
      await waitForAudioState(
        () => !backingAudio.seeking && Math.abs(backingAudio.currentTime - time) < 0.25,
        ['seeked', 'timeupdate', 'canplay']
      );
    }

    async function generateAudioNoteMap(song) {
      if (song.mappedEvents?.length) return;
      const hasWords = Array.isArray(song.lyricWords) && song.lyricWords.length > 0;
      if (!hasWords) throw new Error('Add timed lyrics before playing this song.');
      // Use prepared word pitches when available so opening a song is immediate.
      if (Array.isArray(song.wordPitches) && song.wordPitches.length === song.lyricWords.length &&
          song.wordPitches.every(Number.isFinite)) {
        song.mappedEvents = song.lyricWords.map(([start, end, word], index) => ({
          t: start, duration: Math.max(0.12, Math.min(1.4, end - start)),
          word, midi: song.wordPitches[index]
        }));
        song.rootMidi = Math.round(median(song.wordPitches));
        return;
      }
      const signature = JSON.stringify(song.lyricWords || []).split('').reduce((hash, ch) => ((hash * 31) + ch.charCodeAt(0)) | 0, 0);
      const mapCacheKey = `vocal-tiles-audio-map-v8-${song.id}-${song.clipStart}-${song.clipEnd}-${signature}`;
      try {
        const cachedMap = JSON.parse(localStorage.getItem(mapCacheKey) || 'null');
        if (Array.isArray(cachedMap) && cachedMap.length && (!hasWords || cachedMap.length === song.lyricWords.length)) {
          song.mappedEvents = cachedMap;
          song.rootMidi = Math.round(median(cachedMap.map(event => event.midi)));
          return;
        }
      } catch (_) {}
      await ensureAudioContext();
      const response = await fetch(song.pitchSourceUrl || song.audioUrl);
      if (!response.ok) throw new Error(`Could not load ${song.title} audio`);
      const buffer = await audioContext.decodeAudioData(await response.arrayBuffer());
      const sourceRate = buffer.sampleRate;
      const stride = Math.max(1, Math.round(sourceRate / 11025));
      const targetRate = sourceRate / stride;
      const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
      const mono = new Float32Array(Math.floor(buffer.length / stride));
      for (let i = 0; i < mono.length; i++) {
        let sum = 0;
        const begin = i * stride;
        for (let j = 0; j < stride; j++) for (const channel of channels) sum += channel[begin + j] || 0;
        mono[i] = sum / (stride * channels.length);
      }
      const clipLength = song.clipEnd - song.clipStart;
      const hopSeconds = 0.12, windowSize = 2048, halfWindow = windowSize >> 1;
      const samples = [];
      for (let t = 0; t < clipLength; t += hopSeconds) {
        const center = Math.round((song.clipStart + t) * targetRate);
        const frame = new Float32Array(windowSize);
        for (let i = 0; i < windowSize; i++) frame[i] = mono[center - halfWindow + i] || 0;
        const frequency = detectPitch(frame, targetRate);
        samples.push({ t, midi: frequency ? Math.round(frequencyToMidi(frequency)) : null });
      }
      const smooth = samples.map((sample, index) => {
        const values = samples.slice(Math.max(0, index - 2), Math.min(samples.length, index + 3)).map(item => item.midi).filter(note => note != null);
        if (values.length < 2) return sample.midi;
        const counts = new Map();
        values.forEach(note => counts.set(note, (counts.get(note) || 0) + 1));
        return [...counts].sort((a, b) => b[1] - a[1])[0][0];
      });
      const pitchSamples = samples.map((sample, index) => ({ t: sample.t, midi: smooth[index] })).filter(sample => sample.midi != null);
      if (!pitchSamples.length) throw new Error(`Could not detect a melody in ${song.title}`);
      const fallbackMidi = Math.round(median(pitchSamples.map(sample => sample.midi)));
      song.mappedEvents = (song.lyricWords || []).map(([start, end, word]) => {
        const inWord = pitchSamples.filter(sample => sample.t >= start && sample.t <= end).map(sample => sample.midi);
        const nearest = pitchSamples.reduce((best, sample) => Math.abs(sample.t - (start + end) / 2) < Math.abs(best.t - (start + end) / 2) ? sample : best, pitchSamples[0]);
        const midi = Math.round(median(inWord) ?? nearest.midi ?? fallbackMidi);
        return { t: start, duration: Math.max(0.12, Math.min(1.4, end - start)), word, midi };
      });
      if (!song.mappedEvents.length) throw new Error(`Could not create word tiles for ${song.title}`);
      song.rootMidi = Math.round(median(song.mappedEvents.map(event => event.midi)));
      try { localStorage.setItem(mapCacheKey, JSON.stringify(song.mappedEvents)); } catch (_) {}
    }

    async function loadSongs() {
      try {
        const response = await fetch('/api/songs', { cache: 'no-store' });
        if (!response.ok) throw new Error(`Song catalogue returned ${response.status}`);
        const payload = await response.json();
        if (!Array.isArray(payload.songs) || !payload.songs.length) throw new Error('No songs found');
        songs = payload.songs;
      } catch (error) {
        console.error(error);
        showToast('Could not load songs. Restart the local server.');
        return;
      }
      selectedSong = songs.find(song => song.id === 'twinkle') || songs[0];
      renderSongs();
    }

    function renderSongs() {
      $('songGrid').innerHTML = '';
      songs.forEach((song, index) => {
        const button = document.createElement('button');
        button.className = 'song-card';
        button.type = 'button';
        button.disabled = !song.lyricsAvailable;
        button.setAttribute('aria-label', `Play ${song.title} by ${song.artist}, ${song.difficulty}`);
        button.innerHTML = `<div class="song-index">${String(index+1).padStart(2,'0')} / ${String(songs.length).padStart(2,'0')}</div><div class="song-title"></div><div class="song-artist"></div><div class="song-meta"><span>${song.bpm} BPM</span><span class="pill difficulty"></span></div>`;
        const difficulty = ['Easy', 'Medium', 'Hard'].includes(song.difficulty) ? song.difficulty : 'Medium';
        button.querySelector('.difficulty').textContent = difficulty;
        button.querySelector('.difficulty').dataset.level = difficulty.toLowerCase();
        if (button.disabled) button.title = 'Timed lyrics are needed for this song.';
        button.querySelector('.song-title').textContent = song.title;
        button.querySelector('.song-artist').textContent = song.artist;
        button.addEventListener('click', () => startSongFromCard(song, button));
        $('songGrid').appendChild(button);
      });
    }

    async function startSongFromCard(song, button) {
      if (startingSong) return;
      startingSong = true;
      selectedSong = song;
      button.classList.add('starting');
      button.setAttribute('aria-busy', 'true');
      try {
        if (song.audioUrl) primeBackingAudio();
        if (mode === 'mic') await enableMic();
        else await ensureAudioContext();
        await startRun();
      } catch (error) {
        backingAudio.pause();
        showToast(error.name === 'NotAllowedError'
          ? 'Microphone access was denied. Allow it in your browser or choose keyboard mode.'
          : error.message || 'Could not start this song.', 4500);
      } finally {
        startingSong = false;
        button.classList.remove('starting');
        button.removeAttribute('aria-busy');
      }
    }

    function showDialog(kind = 'start') {
      const isCalibration = kind === 'calibrate';
      const isMode = kind === 'mode';
      if (isMode) { draftMode = mode; draftSpeed = gameSpeed; $('playSpeed').value = String(gameSpeed); }
      $('speedOptions').classList.toggle('hidden', !isMode);
      $('dialogOverlay').classList.remove('result-screen');
      $('resultsStats').classList.add('hidden');
      $('dialogOverlay').classList.add('show');
      $('dialogKicker').textContent = isCalibration ? 'FIND YOUR COMFORTABLE REGISTER' : 'BEFORE THE FIRST NOTE';
      $('dialogTitle').textContent = isCalibration ? 'Calibrate your voice.' : 'How will you play?';
      $('dialogText').textContent = isCalibration ? 'Hold a steady “ah” for a couple of seconds. We’ll shift the melody to sit closer to your natural pitch.' : 'Sing a note to catch a tile, or use the keyboard while you learn the timing.';
      $('dialogMain').innerHTML = isCalibration ? 'CALIBRATE <span class="arrow">↗</span>' : isMode ? 'SAVE MODE <span class="arrow">↗</span>' : 'START SONG <span class="arrow">↗</span>';
      $('modeChoices').classList.toggle('hidden', isCalibration);
      $('calibrationBox').classList.toggle('hidden', isCalibration || mode === 'keys' || Boolean(selectedSong?.audioUrl));
      document.querySelectorAll('.choice').forEach(choice => choice.classList.toggle('active', choice.dataset.mode === mode));
      $('dialogCancel').textContent = isCalibration ? 'CLOSE' : 'CANCEL';
      $('dialogMain').dataset.action = kind;
    }

    function hideDialog() {
      $('dialogOverlay').classList.remove('show', 'result-screen');
      $('resultsStats').classList.add('hidden');
      $('speedOptions').classList.add('hidden');
    }

    async function enableMic() {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access is unavailable in this browser.');
      await ensureAudioContext();
      if (micStream?.getAudioTracks().some(track => track.readyState === 'live')) return;
      stopMic();
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
        video: false
      });
      micSource = audioContext.createMediaStreamSource(micStream);
      analyser = audioContext.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      micSource.connect(analyser);
      micBuffer = new Float32Array(analyser.fftSize);
    }

    function stopMic() {
      micSource?.disconnect();
      micStream?.getTracks().forEach(track => track.stop());
      micSource = null; micStream = null; analyser = null; micBuffer = null;
      pitchHistory = []; currentPitch = null; lastPitchAt = 0;
    }

    // Estimate the fundamental with a downsampled YIN difference curve.
    function detectPitch(buffer, sampleRate) {
      const stride = Math.max(1, Math.round(sampleRate / 12000));
      const samples = new Float32Array(Math.floor(buffer.length / stride));
      let energy = 0, mean = 0;
      for (let i = 0; i < samples.length; i++) {
        let value = 0;
        for (let j = 0; j < stride; j++) value += buffer[i * stride + j];
        samples[i] = value / stride;
        mean += samples[i];
      }
      mean /= samples.length;
      for (let i = 0; i < samples.length; i++) {
        samples[i] -= mean;
        energy += samples[i] * samples[i];
      }
      if (Math.sqrt(energy / samples.length) < 0.0035) return null;
      const rate = sampleRate / stride;
      const half = Math.floor(samples.length / 2);
      const minTau = Math.max(2, Math.floor(rate / 1000));
      const maxTau = Math.min(half - 1, Math.floor(rate / 65));
      const curve = new Float32Array(maxTau + 1);
      curve[0] = 1;
      let running = 0;
      for (let tau = 1; tau <= maxTau; tau++) {
        let difference = 0;
        for (let i = 0; i < half; i++) {
          const delta = samples[i] - samples[i + tau];
          difference += delta * delta;
        }
        running += difference;
        curve[tau] = running > 0 ? difference * tau / running : 1;
      }
      let best = -1;
      for (let tau = minTau; tau < maxTau; tau++) {
        if (curve[tau] < 0.22) {
          while (tau + 1 < maxTau && curve[tau + 1] < curve[tau]) tau++;
          best = tau;
          break;
        }
      }
      if (best < 1 || best >= maxTau || curve[best] > 0.22) return null;
      const left = curve[best - 1], center = curve[best], right = curve[best + 1];
      const divisor = 2 * (left - 2 * center + right);
      const shift = divisor ? (left - right) / divisor : 0;
      const period = best + Math.max(-0.5, Math.min(0.5, shift));
      const frequency = rate / period;
      return frequency >= 65 && frequency <= 1000 ? frequency : null;
    }

    function pitchDistance(pitch, target) {
      return Math.abs(((pitch - target + 6) % 12 + 12) % 12 - 6);
    }

    function readMic(now) {
      if (!analyser || now - lastPitchAt < 35) return;
      lastPitchAt = now;
      analyser.getFloatTimeDomainData(micBuffer);
      const frequency = detectPitch(micBuffer, audioContext.sampleRate);
      if (frequency) {
        const pitch = frequencyToMidi(frequency);
        if (pitchHistory.length && Math.abs(pitch - pitchHistory.at(-1)) > 2.5) pitchHistory = [];
        pitchHistory.push(pitch);
        if (pitchHistory.length > 3) pitchHistory.shift();
        currentPitch = median(pitchHistory);
        $('pitchName').textContent = midiName(currentPitch);
        $('pitchLabel').textContent = `${Math.round(frequency)} HZ · LIVE`;
        $('pitchState').textContent = 'Voice detected. Follow the highlighted word.';
        const cents = (currentPitch - Math.round(currentPitch)) * 100;
        $('pitchMeter').style.width = `${Math.min(50, Math.abs(cents) / 50 * 50)}%`;
        $('pitchMeter').style.background = cents < 0 ? 'var(--blue)' : 'var(--coral)';
      } else {
        currentPitch = null;
        pitchHistory = [];
        $('pitchName').textContent = '— —';
        $('pitchLabel').textContent = 'LISTENING';
        $('pitchState').textContent = 'Sing a steady vowel near the microphone.';
        $('pitchMeter').style.width = '0';
      }
    }

    async function calibrate() {
      if (selectedSong.audioUrl) { showToast('Voice calibration is unavailable with the original backing track.'); return; }
      if (mode !== 'mic') { showToast('Switch to microphone mode to calibrate.'); return; }
      try {
        await enableMic();
      } catch (error) { showToast(error.message); return; }
      calibrationPitches = [];
      $('dialogTitle').textContent = 'Hold one note.';
      $('dialogText').textContent = 'Sing “ah” comfortably and steadily. Listening for two seconds…';
      $('dialogMain').disabled = true;
      $('dialogMain').textContent = 'LISTENING…';
      const start = performance.now();
      const sample = () => {
        const now = performance.now(); readMic(now);
        if (currentPitch) calibrationPitches.push(currentPitch);
        if (now - start < 2200) { requestAnimationFrame(sample); return; }
        const vocalMidi = median(calibrationPitches);
        $('dialogMain').disabled = false;
        if (vocalMidi == null || calibrationPitches.length < 5) {
          $('dialogText').textContent = 'I couldn’t find a steady note. Move closer to the mic and try again.';
          $('dialogMain').textContent = 'TRY AGAIN';
          return;
        }
        const sourceEvents = selectedSong.mappedEvents || selectedSong.events.map(event => ({ midi: event[3] }));
        const songMidis = sourceEvents.map(event => event.midi);
        calibrationOffset = Math.round(vocalMidi - median(songMidis));
        $('dialogText').textContent = `Got it — your centre note is ${midiName(vocalMidi)}. The song will be shifted by ${calibrationOffset >= 0 ? '+' : ''}${calibrationOffset} semitones.`;
        $('dialogMain').textContent = 'GOT IT';
        $('dialogMain').dataset.action = 'calibrated';
      };
      requestAnimationFrame(sample);
    }

    function laneForMidi(midi) {
      const root = selectedSong.rootMidi + calibrationOffset;
      const relative = Math.round(midi - root);
      return ((relative % 4) + 4) % 4;
    }

    function buildLyricLines() {
      lyricLines = [];
      lyricLineIndex = -1;
      lyricWordIndex = -1;
      let line = [];
      for (const event of lyricEvents) {
        const previous = line.at(-1);
        const gap = previous ? event.t - (previous.t + previous.duration) : 0;
        const length = line.reduce((total, word) => total + word.word.length + 1, 0);
        if (previous && (gap > 0.65 || line.length >= 8 || length + event.word.length > 46 ||
            /[.!?]$/.test(previous.word))) {
          lyricLines.push(line);
          line = [];
        }
        event.lineIndex = lyricLines.length;
        event.wordIndex = line.length;
        line.push(event);
      }
      if (line.length) lyricLines.push(line);
    }

    function mergeCloseTiles(words) {
      const tiles = [];
      for (const word of words) {
        const previous = tiles.at(-1);
        const end = word.t + word.duration;
        const canMerge = previous && previous.lane === word.lane &&
          pitchDistance(previous.midi, word.midi) <= 0.4 &&
          word.t - previous.lastWordStart <= 0.42 &&
          word.t - (previous.t + previous.duration) <= 0.16 &&
          Math.max(previous.t + previous.duration, end) - previous.t <= 1.35;
        if (canMerge) {
          previous.duration = Math.max(previous.t + previous.duration, end) - previous.t;
          previous.word += ' ' + word.word;
          previous.wordIndices.push(word.index);
          previous.lastWordStart = word.t;
          previous.hold = true;
        } else {
          tiles.push({ ...word, wordIndices: [word.index], lastWordStart: word.t, hold: false, holding: false,
            lastHeldAt: null, judged: false, status: 'pending', guidePlayed: false });
        }
      }
      return tiles.map((tile, index) => {
        tile.wordIndices.forEach(wordIndex => { words[wordIndex].tileIndex = index; });
        return { ...tile, index };
      });
    }

    function buildTrack() {
      const track = $('track');
      track.querySelectorAll('.tile, .tile-feedback').forEach(el => el.remove());
      laneEls = [...track.querySelectorAll('.lane')];
      tileEls = [];
      activeLyricTile = -1;
      const sourceEvents = selectedSong.mappedEvents || selectedSong.events.map(entry => ({ t: entry[0], duration: entry[1], word: entry[2], midi: entry[3] }));
      lyricEvents = sourceEvents.map((entry, index) => ({ t: entry.t, duration: entry.duration, word: entry.word, midi: entry.midi + calibrationOffset, lane: laneForMidi(entry.midi + calibrationOffset), index, judged: false, status: 'pending', guidePlayed: false }));
      buildLyricLines();
      events = mergeCloseTiles(lyricEvents);
      events.forEach(event => {
        const tile = document.createElement('div');
        tile.className = 'tile word-tile' + (event.hold ? ' hold-tile' : '');
        tile.dataset.lane = String(event.lane);
        const key = document.createElement('span');
        key.className = 'tile-key';
        key.textContent = LANE_KEYS[event.lane].toUpperCase();
        const word = document.createElement('span');
        word.className = 'tile-word';
        event.wordIndices.forEach((wordIndex, i) => {
          if (i) word.appendChild(document.createTextNode(' '));
          const part = document.createElement('span');
          part.className = 'tile-lyric-word';
          part.textContent = lyricEvents[wordIndex].word;
          word.appendChild(part);
        });
        tile.append(key, word);
        tile.setAttribute('aria-label', `${event.word}, ${event.hold ? 'hold' : 'key'} ${LANE_KEYS[event.lane].toUpperCase()}`);
        tile.title = event.word;
        tile.style.top = '-60px';
        laneEls[event.lane].appendChild(tile);
        tileEls[event.index] = tile;
      });
    }

    function resetRun() {
      score = 0; streak = 0; lives = LIVES_MAX; freeMisses = FREE_MISSES; songTime = 0; pausedTotal = 0; pausedAt = 0;
      characterLane = 0;
      buildTrack(); updateHud();
      $('lyricPrev').textContent = 'Ready when you are';
      $('lyricWord').textContent = 'Take a breath.';
      $('lyricNext').textContent = 'The first note is coming up…';
      $('lyricProgress').style.width = '0%';
      $('runner').style.left = '12.5%';
    }

    function updateHud() {
      $('score').textContent = String(score).padStart(5, '0');
      $('streak').textContent = `× ${streak}`;
      $('lives').innerHTML = Array.from({length:LIVES_MAX}, (_, i) => `<i class="life${i >= lives ? ' lost' : ''}"></i>`).join('');
      best = Math.max(best, Number(localStorage.getItem(bestKey(selectedSong)) || 0));
      $('best').textContent = String(best).padStart(5, '0');
    }

    async function startRun() {
      if (selectedSong.audioUrl && !selectedSong.mappedEvents?.length) {
        showToast('Building a pitch map from this track…');
        try { await generateAudioNoteMap(selectedSong); }
        catch (error) { console.error(error); showToast(error.message || 'Could not prepare this song.'); return; }
      }
      if (selectedSong.audioUrl) calibrationOffset = 0;
      if (selectedSong.audioUrl) {
        preparePlaybackSpeed();
        backingAudio.volume = 0;
        backingAudioAudible = false;
        const start = Math.max(0, selectedSong.clipStart - (songCountdown() + AUDIO_NOTE_LEAD_IN) * gameSpeed);
        try {
          await seekBackingTo(start);
          await backingAudio.play();
        } catch (error) {
          backingAudio.pause();
          console.warn('Backing audio could not start', error);
          showToast(error.message || 'Could not start the recording. Try the song again.', 4500);
          return;
        }
      }
      resetRun();
      $('menu').classList.remove('active'); $('game').classList.add('active');
      $('songName').textContent = selectedSong.title; $('songArtist').textContent = selectedSong.artist.toUpperCase();
      $('lyricKicker').textContent = selectedSong.lyricWords?.length ? 'SING THE WORD · FOLLOW THE PITCH' : 'FOLLOW THE NOTE · MATCH THE PITCH';
      $('modeLabel').textContent = `MODE · ${mode === 'mic' ? 'MICROPHONE' : 'KEYBOARD'} · ${Math.round(gameSpeed * 100)}% SPEED`;
      $('trackHint').textContent = mode === 'keys' ? 'PRESS KEYS · HOLD FOR LONG TILES' : 'SING THE WORD · SUSTAIN LONG TILES';
      state = 'countdown'; startedAt = performance.now(); pausedTotal = 0;
      $('calibrateBtn').disabled = Boolean(selectedSong.audioUrl);
      $('lyricWord').textContent = '3'; $('lyricNext').textContent = 'Get ready…';
      hideDialog();
      cancelAnimationFrame(animationFrame);
      animationFrame = requestAnimationFrame(gameLoop);
    }

    function pauseGame() {
      if (state === 'playing' || state === 'countdown') {
        releaseKeys();
        state = 'paused'; pausedAt = performance.now();
        stopBackingNotes();
        backingAudio.pause();
        $('dialogKicker').textContent = 'TAKE YOUR TIME'; $('dialogTitle').textContent = 'Song on pause.';
        $('dialogText').textContent = 'The music is waiting. Pick it back up when you’re ready.';
        $('modeChoices').classList.add('hidden'); $('calibrationBox').classList.add('hidden');
        $('dialogMain').innerHTML = 'RESUME <span class="arrow">↗</span>'; $('dialogMain').dataset.action = 'resume'; $('dialogMain').disabled = false;
        $('dialogCancel').textContent = 'END RUN'; $('dialogOverlay').classList.add('show');
      } else if (state === 'paused') resumeGame();
    }

    function resumeGame() {
      if (state !== 'paused') return;
      pausedTotal += performance.now() - pausedAt;
      if (selectedSong.audioUrl) backingAudio.play().catch(error => console.warn('Backing audio could not resume', error));
      state = 'playing'; hideDialog();
      animationFrame = requestAnimationFrame(gameLoop);
    }

    function endRun(won = false) {
      stopMic();
      state = 'over'; cancelAnimationFrame(animationFrame); stopBackingNotes(); backingAudio.pause(); backingAudioAudible = false;
      best = Math.max(best, score);
      localStorage.setItem(bestKey(selectedSong), String(best));
      updateHud();
      $('resultScore').textContent = score.toLocaleString();
      $('resultBest').textContent = best.toLocaleString();
      $('dialogKicker').textContent = won ? 'TRACK COMPLETE' : 'FIVE MISSES';
      $('dialogTitle').textContent = won ? 'You made it through.' : 'The song got away.';
      $('dialogText').textContent = won ? `You finished ${selectedSong.title}${streak ? ` with a ${streak}-note streak` : ''}.` : `${selectedSong.title} got away${streak ? ` after a ${streak}-note streak` : ''}. Give it another go.`;
      $('modeChoices').classList.add('hidden'); $('calibrationBox').classList.add('hidden');
      $('resultsStats').classList.remove('hidden');
      $('dialogMain').innerHTML = 'PLAY AGAIN <span class="arrow">↗</span>'; $('dialogMain').dataset.action = 'restart'; $('dialogMain').disabled = false;
      $('dialogCancel').textContent = 'BACK TO SONGS'; $('dialogOverlay').classList.add('show', 'result-screen');
    }

    function showTileFeedback(lane, hit, missLabel = 'Miss') {
      const feedback = document.createElement('div');
      feedback.className = `tile-feedback ${hit ? 'feedback-hit' : 'feedback-miss'}`;
      feedback.style.left = `${(lane + 0.5) * 25}%`;
      feedback.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'feedback-label';
      label.textContent = hit ? 'Nice!' : missLabel;
      feedback.appendChild(label);
      if (hit) {
        for (let i = 0; i < 6; i++) {
          const spark = document.createElement('i');
          const angle = i * Math.PI / 3;
          spark.className = 'feedback-spark';
          spark.style.setProperty('--dx', `${Math.cos(angle) * 32}px`);
          spark.style.setProperty('--dy', `${Math.sin(angle) * 26}px`);
          feedback.appendChild(spark);
        }
      }
      $('track').appendChild(feedback);
      setTimeout(() => feedback.remove(), 700);
    }

    function hitEvent(event) {
      if (event.judged) return;
      event.judged = true; event.holding = false; event.status = 'hit';
      tileEls[event.index].classList.remove('holding');
      score += 100 + Math.min(streak, 20) * 5; streak++;
      characterLane = event.lane;
      tileEls[event.index].classList.add('hit');
      showTileFeedback(event.lane, true);
      $('runner').style.left = `${(characterLane + 0.5) * 25}%`;
      updateHud();
    }

    function missEvent(event) {
      if (event.judged) return;
      event.judged = true; event.holding = false; event.status = 'miss';
      tileEls[event.index].classList.remove('holding');
      const forgiven = freeMisses > 0;
      if (forgiven) freeMisses--;
      else lives = Math.max(0, lives - 1);
      streak = 0;
      tileEls[event.index].classList.add('missed');
      showTileFeedback(event.lane, false, forgiven ? 'Free miss' : 'Miss');
      updateHud();
      if (lives <= 0) endRun(false);
    }

    function acceptEvent(event, time) {
      if (!event.hold) { hitEvent(event); return; }
      event.holding = true;
      event.lastHeldAt = time;
      event.status = 'holding';
      tileEls[event.index].classList.add('holding');
    }

    function updateHold(event) {
      const active = mode === 'keys'
        ? heldKeys.has(LANE_KEYS[event.lane])
        : currentPitch != null && pitchHistory.length >= 2 &&
          pitchDistance(currentPitch, event.midi) <= PITCH_TOLERANCE;
      if (active) event.lastHeldAt = songTime;
      const end = event.t + event.duration;
      if (songTime >= end - 0.07 && event.lastHeldAt >= end - 0.2) hitEvent(event);
      else if (songTime - event.lastHeldAt > HOLD_RELEASE_GRACE) missEvent(event);
    }

    function inputLane(lane) {
      if (state !== 'playing' || mode !== 'keys') return;
      const inputTime = selectedSong.audioUrl
        ? backingAudio.currentTime - selectedSong.clipStart
        : ((performance.now() - startedAt - pausedTotal) / 1000 - songCountdown()) * gameSpeed;
      const candidate = events.filter(event => !event.judged && !event.holding && event.lane === lane &&
        inputTime >= event.t - HIT_WINDOW && inputTime <= event.t + HIT_WINDOW)
        .sort((a, b) => Math.abs(inputTime - a.t) - Math.abs(inputTime - b.t))[0];
      if (candidate) acceptEvent(candidate, inputTime);
      else { streak = 0; updateHud(); showToast('Not quite — follow the falling tile.'); }
    }

    function updateLyrics() {
      let low = 0, high = lyricEvents.length - 1, activeIndex = -1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        if (lyricEvents[middle].t <= songTime) {
          activeIndex = middle;
          low = middle + 1;
        } else high = middle - 1;
      }
      if (activeIndex < 0) {
        if (lyricLineIndex !== -2) {
          $('lyricPrev').textContent = 'GET READY';
          $('lyricWord').textContent = 'Sing along';
          $('lyricNext').textContent = '';
          lyricLineIndex = -2;
        }
        $('lyricProgress').style.width = '0%';
        return;
      }
      const active = lyricEvents[activeIndex];
      if (activeLyricTile !== active.tileIndex) {
        if (activeLyricTile >= 0) {
          tileEls[activeLyricTile].querySelectorAll('.tile-lyric-word').forEach(word => {
            word.classList.remove('current');
            word.classList.add('sung');
          });
        }
        activeLyricTile = active.tileIndex;
      }
      const tile = events[activeLyricTile];
      tileEls[activeLyricTile].querySelectorAll('.tile-lyric-word').forEach((word, i) => {
        word.classList.toggle('current', tile.wordIndices[i] === activeIndex);
        word.classList.toggle('sung', tile.wordIndices[i] < activeIndex);
      });
      const line = lyricLines[active.lineIndex];
      if (lyricLineIndex !== active.lineIndex) {
        const content = document.createDocumentFragment();
        line.forEach((event, index) => {
          if (index) content.appendChild(document.createTextNode(' '));
          const word = document.createElement('span');
          word.className = 'karaoke-word';
          word.textContent = event.word;
          content.appendChild(word);
        });
        $('lyricWord').replaceChildren(content);
        $('lyricPrev').textContent = `LINE ${active.lineIndex + 1} / ${lyricLines.length}`;
        $('lyricNext').textContent = '';
        lyricLineIndex = active.lineIndex;
        lyricWordIndex = -1;
      }
      if (lyricWordIndex !== active.wordIndex) {
        $('lyricWord').querySelectorAll('.karaoke-word').forEach((word, index) => {
          word.classList.toggle('current', index === active.wordIndex);
          word.classList.toggle('sung', index < active.wordIndex);
        });
        lyricWordIndex = active.wordIndex;
      }
      const start = line[0].t;
      const last = line.at(-1);
      const duration = Math.max(0.01, last.t + last.duration - start);
      const progress = Math.max(0, Math.min(1, (songTime - start) / duration));
      $('lyricProgress').style.width = `${progress * 100}%`;
    }

    function positionTile(event, time) {
      const hitY = $('track').clientHeight - 48;
      const fallRate = (hitY - 20) / TILE_TRAVEL_SECONDS;
      const extension = event.hold ? Math.max(0, event.duration - 0.22) * fallRate : 0;
      const tile = tileEls[event.index];
      tile.style.top = `${hitY - (event.t - time) * fallRate - extension}px`;
      if (event.hold) tile.style.height = `${30 + extension}px`;
    }

    function gameLoop(now) {
      if (state === 'paused' || state === 'over' || state === 'menu') return;
      const elapsed = (now - startedAt - pausedTotal) / 1000;
      const countdownSeconds = songCountdown();
      if (elapsed < countdownSeconds) {
        state = 'countdown'; $('lyricWord').textContent = String(Math.max(1, countdownSeconds - Math.floor(elapsed)));
        const previewTime = selectedSong.audioUrl
          ? backingAudio.currentTime - selectedSong.clipStart
          : (elapsed - countdownSeconds) * gameSpeed;
        events.forEach(event => positionTile(event, previewTime));
        const countdownDuration = selectedSong.audioUrl ? selectedSong.clipEnd - selectedSong.clipStart : events.at(-1).t + events.at(-1).duration;
        $('timeLabel').textContent = `00:00 / ${formatTime(countdownDuration)}`;
        animationFrame = requestAnimationFrame(gameLoop); return;
      }
      state = 'playing';
      const elapsedSongTime = (elapsed - countdownSeconds) * gameSpeed;
      if (selectedSong.audioUrl && backingAudio.ended && backingAudio.currentTime >= selectedSong.clipEnd - 0.1) {
        endRun(true); return;
      }
      if (selectedSong.audioUrl && backingAudio.paused) {
        pauseGame();
        showToast('The instrumental paused, so the run was paused to keep lyrics and tiles in sync.');
        return;
      }
      songTime = selectedSong.audioUrl
        ? Math.max(-AUDIO_NOTE_LEAD_IN, backingAudio.currentTime - selectedSong.clipStart)
        : elapsedSongTime;
      if (selectedSong.audioUrl && !backingAudioAudible && songTime >= 0) {
        backingAudio.volume = backingVolume * 0.45;
        backingAudioAudible = true;
      }
      if (mode === 'mic') readMic(now);
      if (mode === 'mic' && currentPitch != null) {
        const lane = laneForMidi(currentPitch);
        characterLane = lane;
        $('runner').style.left = `${(lane + .5) * 25}%`;
      }
      for (const event of events) {
        if (state === 'over') break;
        if (!event.guidePlayed && songTime >= event.t) {
          event.guidePlayed = true;
          if (!selectedSong.audioUrl) { playGuideNote(event.midi, event.duration / gameSpeed); playBackingNote(event.midi, event.duration / gameSpeed); }
        }
        positionTile(event, songTime);
        if (event.judged) continue;
        if (event.holding) { updateHold(event); continue; }
        const deadline = event.t + HIT_WINDOW;
        if (songTime > deadline) missEvent(event);
      }
      if (mode === 'mic') {
        const nearby = events.filter(event => songTime >= event.t - HIT_WINDOW &&
          songTime <= event.t + HIT_WINDOW)
          .sort((a, b) => Math.abs(songTime - a.t) - Math.abs(songTime - b.t));
        if (nearby[0] && currentPitch != null) {
          $('pitchState').textContent = `Target ${midiName(nearby[0].midi)} · ${pitchDistance(currentPitch, nearby[0].midi) <= PITCH_TOLERANCE ? 'In tune' : 'Keep adjusting'}`;
        }
        if (currentPitch != null && pitchHistory.length >= 2) {
          const match = nearby.find(event => !event.judged && !event.holding && pitchDistance(currentPitch, event.midi) <= PITCH_TOLERANCE);
          if (match && state !== 'over') acceptEvent(match, songTime);
        }
      }
      updateLyrics();
      const totalDuration = selectedSong.audioUrl ? selectedSong.clipEnd - selectedSong.clipStart : events.at(-1).t + events.at(-1).duration;
      $('timeLabel').textContent = `${formatTime(songTime)} / ${formatTime(totalDuration)}`;
      if (state === 'over') return;
      if (selectedSong.audioUrl && backingAudio.currentTime >= selectedSong.clipEnd) { endRun(true); return; }
      if (songTime > totalDuration + (selectedSong.audioUrl ? 0 : 1.2)) { endRun(true); return; }
      animationFrame = requestAnimationFrame(gameLoop);
    }

    function backToMenu() {
      stopMic();
      releaseKeys();
      state = 'menu'; cancelAnimationFrame(animationFrame); stopBackingNotes(); backingAudio.pause(); backingAudioAudible = false;
      $('game').classList.remove('active'); $('menu').classList.add('active'); hideDialog();
      $('pauseBtn').textContent = 'PAUSE ‖';
    }

    function revealSongMenu() {
      const welcome = $('welcome'), menu = $('menu'), header = $('mainTopbar');
      if (!welcome.classList.contains('active')) return;
      welcome.classList.remove('active');
      menu.classList.add('active');
      header.classList.remove('hidden');
    }

    function keyFromEvent(event) {
      if (event.code && /^Key[ASDF]$/.test(event.code)) return event.code.slice(3).toLowerCase();
      const key = (event.key || '').toLowerCase();
      return Object.prototype.hasOwnProperty.call(KEY_LANES, key) ? key : null;
    }

    function setKeyIndicator(key, down) {
      const label = document.querySelectorAll('.lane-key span')[KEY_LANES[key]];
      label?.classList.toggle('key-active', down);
    }

    function releaseKeys() {
      heldKeys.forEach(key => setKeyIndicator(key, false));
      heldKeys.clear();
    }

    async function restartRun() {
      primeBackingAudio();
      try {
        if (mode === 'mic') await enableMic();
        else await ensureAudioContext();
        await startRun();
      } catch (error) {
        backingAudio.pause();
        showToast(error.name === 'NotAllowedError' ? 'Allow microphone access to sing.' : error.message, 4500);
      }
    }

    function handleKey(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const laneKey = keyFromEvent(event);
      if (laneKey && mode === 'keys' && (state === 'playing' || state === 'countdown')) {
        event.preventDefault();
        if (event.repeat || heldKeys.has(laneKey)) return;
        heldKeys.add(laneKey);
        setKeyIndicator(laneKey, true);
        inputLane(KEY_LANES[laneKey]);
        return;
      }
      if (event.repeat) return;
      const key = (event.key || '').toLowerCase();
      if (key === 'escape') { event.preventDefault(); if (state === 'playing' || state === 'countdown' || state === 'paused') pauseGame(); }
      if (key === 'r' && state === 'over') restartRun();
    }

    function updateModeButton() {
      $('modeBtn').innerHTML = `GAME MODE · ${mode === 'mic' ? 'MICROPHONE' : 'KEYBOARD'} <span class="arrow">⚙</span>`;
    }

    $('enterGameBtn').addEventListener('click', revealSongMenu);
    $('modeBtn').addEventListener('click', () => showDialog('mode'));
    $('playSpeed').addEventListener('change', event => { draftSpeed = Number(event.target.value); });
    $('howBtn').addEventListener('click', () => {
      $('dialogKicker').textContent = 'THE RULES ARE PRETTY SIMPLE'; $('dialogTitle').textContent = 'Sing it. Or tap it.';
      $('dialogText').textContent = 'In microphone mode, sing a steady vowel near the pitch of the falling word. The song is shifted to your comfortable range after calibration. In keyboard mode, press A, S, D or F when a tile reaches the coral line. Hold the key for long tiles. In microphone mode, sustain the pitch through long tiles. Hits have a half-second timing window on either side. The first three misses are free. After that, each miss costs a life.';
      $('modeChoices').classList.add('hidden'); $('calibrationBox').classList.add('hidden'); $('dialogMain').innerHTML = 'GOT IT <span class="arrow">↗</span>'; $('dialogMain').dataset.action = 'dismiss'; $('dialogCancel').textContent = 'CLOSE'; $('dialogOverlay').classList.add('show');
    });
    document.querySelectorAll('.choice').forEach(choice => choice.addEventListener('click', () => {
      if ($('dialogMain').dataset.action === 'mode') draftMode = choice.dataset.mode;
      else mode = choice.dataset.mode;
      document.querySelectorAll('.choice').forEach(item => item.classList.toggle('active', item === choice));
      $('calibrationBox').classList.toggle('hidden', ( $('dialogMain').dataset.action === 'mode' ? draftMode : mode) === 'keys' || Boolean(selectedSong?.audioUrl));
    }));
    $('dialogMain').addEventListener('click', async () => {
      const action = $('dialogMain').dataset.action;
      if (action === 'start') {
        if (selectedSong.audioUrl) primeBackingAudio();
        if (mode === 'mic') { try { await enableMic(); } catch (error) { backingAudio.pause(); showToast(error.message); return; } }
        else { try { await ensureAudioContext(); } catch (error) { console.warn('Guide audio unavailable', error); } }
        startRun();
      } else if (action === 'mode') { mode = draftMode; gameSpeed = draftSpeed; updateModeButton(); hideDialog(); }
      else if (action === 'calibrate') calibrate();
      else if (action === 'calibrated') { hideDialog(); if (state === 'paused') resumeGame(); }
      else if (action === 'dismiss') hideDialog();
      else if (action === 'resume') resumeGame();
      else if (action === 'restart') restartRun();
    });
    $('dialogCancel').addEventListener('click', () => {
      if (state === 'paused' && ['calibrate', 'calibrated'].includes($('dialogMain').dataset.action)) resumeGame();
      else if (state === 'paused' || state === 'over') backToMenu();
      else hideDialog();
    });
    $('pauseBtn').addEventListener('click', pauseGame);
    $('backingVolume').addEventListener('input', event => {
      backingVolume = Number(event.target.value) / 100;
      $('backingVolumeLabel').textContent = `${event.target.value}%`;
      backingAudio.volume = backingAudioAudible ? backingVolume * 0.45 : 0;
    });
    $('exitBtn').addEventListener('click', () => { if (state === 'playing' || state === 'countdown') { state = 'paused'; backToMenu(); } else backToMenu(); });
    $('calibrateBtn').addEventListener('click', () => {
      if (selectedSong.audioUrl) { showToast('Voice calibration is unavailable with the original backing track.'); return; }
      if (mode !== 'mic') { showToast('Calibration is only used in microphone mode.'); return; }
      if (state === 'playing' || state === 'countdown') { state = 'paused'; pausedAt = performance.now(); }
      showDialog('calibrate'); $('dialogMain').dataset.action = 'calibrate';
    });
    window.addEventListener('keydown', handleKey, true);
    window.addEventListener('keyup', event => {
      const key = keyFromEvent(event);
      if (key && heldKeys.delete(key)) setKeyIndicator(key, false);
    }, true);
    window.addEventListener('blur', releaseKeys);
    window.addEventListener('beforeunload', stopMic);
    updateModeButton();
    loadSongs();
  })();
