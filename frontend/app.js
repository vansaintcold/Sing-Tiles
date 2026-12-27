(() => {
    'use strict';
    const $ = (id) => document.getElementById(id);
    const LANE_KEYS = ['a', 's', 'd', 'f'];
    const KEY_LANES = Object.fromEntries(LANE_KEYS.map((key, lane) => [key, lane]));
    const NOTE_NAMES = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
    const PITCH_TOLERANCE = 4.2;
    const HIT_WINDOW_EXTRA = 0.78;
    const LIVES_MAX = 5;
    let backingVolume = 0.28, activeBackingVoices = [], backingAudio = new Audio(), backingAudioAudible = false;
    const AUDIO_NOTE_LEAD_IN = 2;
    backingAudio.preload = 'auto';
    let songs = [], selectedSong = null, mode = 'keys', audioContext = null, analyser = null, micStream = null, micBuffer = null;
    let startingSong = false;
    let draftMode = 'keys';
    let animationFrame = 0, lastPitchAt = 0, pitchHistory = [], currentPitch = null, calibrationOffset = 0, calibrationPitches = [];
    let state = 'menu', startedAt = 0, pausedAt = 0, pausedTotal = 0, songTime = 0, score = 0, streak = 0, lives = LIVES_MAX, best = 0, toastTimer = 0;
    let events = [], tileEls = [], laneEls = [], characterLane = 0;

    function midiName(midi) { const n = Math.round(midi); return `${NOTE_NAMES[(n % 12 + 12) % 12]}${Math.floor(n / 12) - 1}`; }
    function frequencyToMidi(freq) { return 69 + 12 * Math.log2(freq / 440); }
    function median(values) { const v = [...values].sort((a,b) => a-b); return v.length ? v[Math.floor(v.length/2)] : null; }
    function formatTime(seconds) { const s = Math.max(0, Math.floor(seconds)); return `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`; }
    function showToast(message) { $('toast').textContent = message; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2100); }
    function bestKey(song) { return `vocal-tiles-best-${song.id}`; }
    function songCountdown() { return Math.max(1, Number(selectedSong?.countdownSeconds) || 3); }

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
      backingAudio.volume = 0;
      backingAudioAudible = false;
      backingAudio.currentTime = Math.max(0, selectedSong.clipStart - songCountdown() - AUDIO_NOTE_LEAD_IN);
      backingAudio.play().catch(error => console.warn('Backing audio could not start', error));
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
        showToast(error.message || 'Could not start this song.');
      } finally {
        startingSong = false;
        button.classList.remove('starting');
        button.removeAttribute('aria-busy');
      }
    }

    function showDialog(kind = 'start') {
      const isCalibration = kind === 'calibrate';
      const isMode = kind === 'mode';
      if (isMode) draftMode = mode;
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
    }

    async function enableMic() {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser does not provide microphone access. Open the game at http://127.0.0.1:8000 in Chrome or Edge.');
      await ensureAudioContext();
      if (!micStream) {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 }, video: false });
        const source = audioContext.createMediaStreamSource(micStream);
        analyser = audioContext.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0;
        source.connect(analyser);
        micBuffer = new Float32Array(analyser.fftSize);
      }
      return true;
    }

    // YIN-style difference function. Returns fundamental frequency or null for silence/noisy frames.
    function detectPitch(buffer, sampleRate) {
      let rms = 0;
      for (let i = 0; i < buffer.length; i++) rms += buffer[i] * buffer[i];
      rms = Math.sqrt(rms / buffer.length);
      if (rms < 0.009) return null;
      const half = Math.floor(buffer.length / 2);
      const minTau = Math.max(2, Math.floor(sampleRate / 850));
      const maxTau = Math.min(half - 1, Math.floor(sampleRate / 75));
      const difference = new Float32Array(maxTau + 1);
      for (let tau = minTau; tau <= maxTau; tau++) {
        let sum = 0;
        for (let i = 0; i < half; i++) { const delta = buffer[i] - buffer[i + tau]; sum += delta * delta; }
        difference[tau] = sum;
      }
      let running = 0;
      const cmnd = new Float32Array(maxTau + 1);
      for (let tau = minTau; tau <= maxTau; tau++) { running += difference[tau]; cmnd[tau] = running ? difference[tau] * (tau - minTau + 1) / running : 1; }
      let candidate = -1;
      for (let tau = minTau + 1; tau < maxTau - 1; tau++) {
        if (cmnd[tau] < 0.16) {
          while (tau + 1 < maxTau && cmnd[tau + 1] < cmnd[tau]) tau++;
          candidate = tau;
          break;
        }
      }
      if (candidate < 0) return null;
      const left = cmnd[candidate - 1], center = cmnd[candidate], right = cmnd[candidate + 1];
      const divisor = 2 * (2 * center - right - left);
      const shift = divisor ? (right - left) / divisor : 0;
      const period = candidate + Math.max(-0.5, Math.min(0.5, shift));
      const clarity = 1 - center;
      if (clarity < 0.72 || !period) return null;
      const frequency = sampleRate / period;
      return frequency >= 75 && frequency <= 850 ? frequency : null;
    }

    function readMic(now) {
      if (!analyser || now - lastPitchAt < 48) return;
      lastPitchAt = now;
      analyser.getFloatTimeDomainData(micBuffer);
      const frequency = detectPitch(micBuffer, audioContext.sampleRate);
      if (frequency) {
        pitchHistory.push(frequencyToMidi(frequency));
        if (pitchHistory.length > 5) pitchHistory.shift();
        currentPitch = median(pitchHistory);
        $('pitchName').textContent = midiName(currentPitch);
        $('pitchLabel').textContent = `${Math.round(frequency)} HZ · LIVE`;
        $('pitchState').textContent = 'Pitch detected. Keep the note steady.';
        const cents = ((currentPitch - Math.round(currentPitch)) * 100);
        $('pitchMeter').style.width = `${Math.min(50, Math.abs(cents) / 50 * 50)}%`;
        $('pitchMeter').style.background = cents < 0 ? 'var(--blue)' : 'var(--coral)';
      } else {
        currentPitch = null;
        pitchHistory = [];
        $('pitchName').textContent = '— —';
        $('pitchLabel').textContent = 'LISTENING';
        $('pitchState').textContent = 'Sing a steady vowel to wake up the pitch meter.';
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

    function buildTrack() {
      const track = $('track');
      track.querySelectorAll('.tile').forEach(el => el.remove());
      laneEls = [...track.querySelectorAll('.lane')];
      tileEls = [];
      const sourceEvents = selectedSong.mappedEvents || selectedSong.events.map(entry => ({ t: entry[0], duration: entry[1], word: entry[2], midi: entry[3] }));
      events = sourceEvents.map((entry, index) => ({ t: entry.t, duration: entry.duration, word: entry.word, midi: entry.midi + calibrationOffset, lane: laneForMidi(entry.midi + calibrationOffset), index, judged: false, status: 'pending', guidePlayed: false }));
      events.forEach(event => {
        const tile = document.createElement('div');
        tile.className = 'tile word-tile';
        tile.dataset.lane = String(event.lane);
        const key = document.createElement('span');
        key.className = 'tile-key';
        key.textContent = LANE_KEYS[event.lane].toUpperCase();
        const word = document.createElement('span');
        word.className = 'tile-word';
        word.textContent = event.word;
        tile.append(key, word);
        tile.setAttribute('aria-label', `${event.word}, key ${LANE_KEYS[event.lane].toUpperCase()}`);
        tile.title = event.word;
        tile.style.top = '-60px';
        laneEls[event.lane].appendChild(tile);
        tileEls[event.index] = tile;
      });
    }

    function resetRun() {
      score = 0; streak = 0; lives = LIVES_MAX; songTime = 0; pausedTotal = 0; pausedAt = 0;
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
        backingAudio.volume = 0;
        backingAudioAudible = false;
        backingAudio.currentTime = Math.max(0, selectedSong.clipStart - songCountdown() - AUDIO_NOTE_LEAD_IN);
        if (backingAudio.paused) {
          try { await backingAudio.play(); }
          catch (error) { console.warn('Backing audio could not start', error); showToast('Could not start the instrumental. Tap START SONG to try again.'); return; }
        }
      }
      resetRun();
      $('menu').classList.remove('active'); $('game').classList.add('active');
      $('songName').textContent = selectedSong.title; $('songArtist').textContent = selectedSong.artist.toUpperCase();
      $('lyricKicker').textContent = selectedSong.lyricWords?.length ? 'SING THE WORD · FOLLOW THE PITCH' : 'FOLLOW THE NOTE · MATCH THE PITCH';
      $('modeLabel').textContent = `MODE · ${mode === 'mic' ? 'MICROPHONE' : 'KEYBOARD'}`;
      state = 'countdown'; startedAt = performance.now(); pausedTotal = 0;
      $('calibrateBtn').disabled = Boolean(selectedSong.audioUrl);
      $('lyricWord').textContent = '3'; $('lyricNext').textContent = 'Get ready…';
      hideDialog();
      cancelAnimationFrame(animationFrame);
      animationFrame = requestAnimationFrame(gameLoop);
    }

    function pauseGame() {
      if (state === 'playing' || state === 'countdown') {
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

    function hitEvent(event) {
      if (event.judged) return;
      event.judged = true; event.status = 'hit';
      score += 100 + Math.min(streak, 20) * 5; streak++;
      characterLane = event.lane;
      tileEls[event.index].classList.add('hit');
      $('runner').style.left = `${(characterLane + 0.5) * 25}%`;
      updateHud();
    }

    function missEvent(event) {
      if (event.judged) return;
      event.judged = true; event.status = 'miss';
      lives = Math.max(0, lives - 1);
      streak = 0;
      tileEls[event.index].classList.add('missed');
      updateHud();
      if (lives <= 0) endRun(false);
    }

    function inputLane(lane) {
      if (state !== 'playing' || mode !== 'keys') return;
      const candidate = events.find(event => !event.judged && songTime >= event.t - 0.18 && songTime <= event.t + event.duration + HIT_WINDOW_EXTRA && event.lane === lane);
      if (candidate) hitEvent(candidate);
      else { streak = 0; updateHud(); showToast('Not quite — follow the falling tile.'); }
    }

    function updateLyrics() {
      let active;
      if (selectedSong.audioUrl) {
        active = events.filter(event => songTime >= event.t - 0.06 && songTime <= event.t + event.duration + 0.06)
          .sort((a, b) => Math.abs(songTime - a.t) - Math.abs(songTime - b.t))[0];
        if (!active) {
          const previous = [...events].reverse().find(event => event.t < songTime);
          if (previous && songTime - (previous.t + previous.duration) < 0.18) active = previous;
        }
      } else active = events.find(event => songTime >= event.t - 0.35 && songTime <= event.t + event.duration + 0.45);
      const nextIndex = events.findIndex(event => event.t > songTime);
      if (!active && nextIndex > 0 && !selectedSong.audioUrl) active = events[nextIndex - 1];
      const index = active ? active.index : -1;
      $('lyricPrev').textContent = index > 0 ? events[index - 1].word : '♪';
      $('lyricWord').textContent = active ? active.word : (songTime < events[0].t ? 'Get ready.' : '…');
      $('lyricNext').textContent = index >= 0 && events[index + 1] ? events[index + 1].word : 'Hold the last note';
      if (active) {
        const lead = selectedSong.audioUrl ? 0.06 : 0.35;
        const tail = selectedSong.audioUrl ? 0.12 : 0.8;
        const progress = Math.max(0, Math.min(1, (songTime - (active.t - lead)) / (active.duration + lead + tail)));
        $('lyricProgress').style.width = `${progress * 100}%`;
      } else $('lyricProgress').style.width = '0%';
    }

    function gameLoop(now) {
      if (state === 'paused' || state === 'over' || state === 'menu') return;
      const elapsed = (now - startedAt - pausedTotal) / 1000;
      const countdownSeconds = songCountdown();
      if (elapsed < countdownSeconds) {
        state = 'countdown'; $('lyricWord').textContent = String(Math.max(1, countdownSeconds - Math.floor(elapsed)));
        const countdownDuration = selectedSong.audioUrl ? selectedSong.clipEnd - selectedSong.clipStart : events.at(-1).t + events.at(-1).duration;
        $('timeLabel').textContent = `00:00 / ${formatTime(countdownDuration)}`;
        animationFrame = requestAnimationFrame(gameLoop); return;
      }
      state = 'playing';
      const elapsedSongTime = elapsed - countdownSeconds - (selectedSong.audioUrl ? AUDIO_NOTE_LEAD_IN : 0);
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
          if (!selectedSong.audioUrl) { playGuideNote(event.midi, event.duration); playBackingNote(event.midi, event.duration); }
        }
        const remaining = event.t - songTime;
        const hitY = $('track').clientHeight - 48;
        const fallRate = (hitY - 20) / (selectedSong.audioUrl ? 1.4 : 2.15);
        const y = hitY - remaining * fallRate;
        tileEls[event.index].style.top = `${y}px`;
        if (event.judged) continue;
        if (songTime > event.t + event.duration + HIT_WINDOW_EXTRA) missEvent(event);
      }
      if (mode === 'mic' && currentPitch != null) {
        const active = events.filter(event => !event.judged && songTime >= event.t - 0.12 && songTime <= event.t + event.duration + HIT_WINDOW_EXTRA)
          .sort((a, b) => Math.abs(songTime - a.t) - Math.abs(songTime - b.t))[0];
        if (active && Math.abs(currentPitch - active.midi) <= PITCH_TOLERANCE) hitEvent(active);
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

    function handleKey(event) {
      if (event.repeat) return;
      const key = event.key.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(KEY_LANES, key)) inputLane(KEY_LANES[key]);
      if (key === 'escape') { event.preventDefault(); if (state === 'playing' || state === 'countdown' || state === 'paused') pauseGame(); }
      if (key === 'r' && state === 'over') { primeBackingAudio(); startRun(); }
    }

    $('enterGameBtn').addEventListener('click', revealSongMenu);
    $('modeBtn').addEventListener('click', () => showDialog('mode'));
    $('howBtn').addEventListener('click', () => {
      $('dialogKicker').textContent = 'THE RULES ARE PRETTY SIMPLE'; $('dialogTitle').textContent = 'Sing it. Or tap it.';
      $('dialogText').textContent = 'In microphone mode, sing a steady vowel near the pitch of the falling word. The song is shifted to your comfortable range after calibration. In keyboard mode, press A, S, D or F when a tile reaches the coral line. Five missed words end the run.';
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
      } else if (action === 'mode') { mode = draftMode; hideDialog(); }
      else if (action === 'calibrate') calibrate();
      else if (action === 'calibrated') { hideDialog(); if (state === 'paused') resumeGame(); }
      else if (action === 'dismiss') hideDialog();
      else if (action === 'resume') resumeGame();
      else if (action === 'restart') { primeBackingAudio(); startRun(); }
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
    window.addEventListener('keydown', handleKey);
    window.addEventListener('beforeunload', () => { micStream?.getTracks().forEach(track => track.stop()); });
    loadSongs();
  })();
