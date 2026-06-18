/* ============================================================
   APP STATE + AUDIO ENGINE
   ============================================================ */

const state = {
  view: 'home',
  viewParams: {},
  history: [],
  historyIndex: -1,
  userPlaylists: createDefaultUserPlaylists(),
  likedIds: new Set(),
  queue: [],
  queueSourceLabel: '',
  currentTrack: null,
  currentIndex: -1,
  currentList: [],
  isPlaying: false,
  shuffle: false,
  repeatMode: 0,
  volume: 0.75,
  muted: false,
  searchQuery: '',
  recentlyPlayed: [],
};

/* ---------- Web Audio synth engine ---------- */
const AudioEngine = (() => {
  let ctx = null;
  let masterGain = null;
  let activeNodes = [];
  let startCtxTime = 0;
  let elapsedAtStart = 0;
  let track = null;
  let rafId = null;
  let onTick = () => {};
  let onEnd = () => {};
  let scheduledUntil = 0;
  let schedulerTimer = null;

  function ensureCtx() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      masterGain = ctx.createGain();
      masterGain.connect(ctx.destination);
    }
    return ctx;
  }

  function noteFreq(base, scale, degree) {
    const pattern = SCALES[scale];
    const octaveShift = Math.floor(degree / pattern.length);
    const idx = ((degree % pattern.length) + pattern.length) % pattern.length;
    const semitones = pattern[idx] + octaveShift * 12;
    return base * Math.pow(2, semitones / 12);
  }

  function buildPattern(fp) {
    const rand = mulberry32(fp.seedVal * 7 + 3);
    const len = 16;
    const notes = [];
    let degree = 0;
    for (let i = 0; i < len; i++) {
      const move = Math.floor(rand() * 5) - 2;
      degree = Math.max(-2, Math.min(10, degree + move));
      notes.push({ degree, dur: rand() < 0.2 ? 0.5 : 1, vel: 0.18 + rand() * 0.12 });
    }
    return notes;
  }

  function scheduleNoteAt(time, freq, dur, vel, waveform) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = waveform;
    o.frequency.setValueAtTime(freq, time);
    g.gain.setValueAtTime(0, time);
    g.gain.linearRampToValueAtTime(vel, time + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, time + dur * 0.95);
    o.connect(g); g.connect(masterGain);
    o.start(time); o.stop(time + dur);
    activeNodes.push(o, g);
    const o2 = ctx.createOscillator();
    const g2 = ctx.createGain();
    o2.type = 'sine';
    o2.frequency.setValueAtTime(freq / 2, time);
    g2.gain.setValueAtTime(0, time);
    g2.gain.linearRampToValueAtTime(vel * 0.5, time + 0.03);
    g2.gain.exponentialRampToValueAtTime(0.0001, time + dur * 0.9);
    o2.connect(g2); g2.connect(masterGain);
    o2.start(time); o2.stop(time + dur);
    activeNodes.push(o2, g2);
  }

  function clearActiveNodes() {
    activeNodes.forEach(n => { try { n.disconnect(); } catch (e) {} });
    activeNodes = [];
  }

  function schedulerLoop() {
    if (!track) return;
    const beatDur = 60 / track.fp.tempo * 0.5;
    const pattern = buildPattern(track.fp);
    const patternLen = pattern.reduce((s, n) => s + n.dur, 0) * beatDur;
    while (scheduledUntil < ctx.currentTime + 1.5 && scheduledUntil < startCtxTime + (track.duration - elapsedAtStart) + 2) {
      const tIntoTrack = (scheduledUntil - startCtxTime) + elapsedAtStart;
      const tIntoPattern = tIntoTrack % patternLen;
      let acc = 0, note = pattern[0];
      for (const n of pattern) {
        if (tIntoPattern < acc + n.dur * beatDur) { note = n; break; }
        acc += n.dur * beatDur;
      }
      const freq = noteFreq(track.fp.base, track.fp.scale, note.degree);
      scheduleNoteAt(scheduledUntil, freq, note.dur * beatDur, note.vel, track.fp.waveform);
      scheduledUntil += note.dur * beatDur;
    }
  }

  function tickLoop() {
    if (!track) return;
    const elapsed = elapsedAtStart + (ctx.currentTime - startCtxTime);
    if (elapsed >= track.duration) {
      onTick(track.duration);
      stopInternal();
      onEnd();
      return;
    }
    onTick(elapsed);
    rafId = requestAnimationFrame(tickLoop);
  }

  function stopInternal() {
    clearActiveNodes();
    if (schedulerTimer) { clearInterval(schedulerTimer); schedulerTimer = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  }

  return {
    load(t, startAt = 0) {
      ensureCtx();
      stopInternal();
      track = t;
      elapsedAtStart = startAt;
      startCtxTime = ctx.currentTime;
      scheduledUntil = ctx.currentTime;
      masterGain.gain.value = state.muted ? 0 : state.volume;
    },
    play() {
      ensureCtx();
      if (ctx.state === 'suspended') ctx.resume();
      startCtxTime = ctx.currentTime;
      scheduledUntil = ctx.currentTime;
      schedulerLoop();
      schedulerTimer = setInterval(schedulerLoop, 200);
      rafId = requestAnimationFrame(tickLoop);
    },
    pause() {
      elapsedAtStart = elapsedAtStart + (ctx ? (ctx.currentTime - startCtxTime) : 0);
      stopInternal();
    },
    seek(seconds) {
      elapsedAtStart = Math.max(0, Math.min(track ? track.duration : 0, seconds));
      if (ctx) {
        startCtxTime = ctx.currentTime;
        scheduledUntil = ctx.currentTime;
        clearActiveNodes();
        if (schedulerTimer) schedulerLoop();
      }
    },
    setVolume(v) { if (masterGain) masterGain.gain.value = v; },
    getElapsed() {
      if (!ctx || !track) return 0;
      return elapsedAtStart + (ctx.currentTime - startCtxTime);
    },
    setHandlers(handlers) {
      onTick = handlers.onTick || onTick;
      onEnd = handlers.onEnd || onEnd;
    },
    stop() { track = null; stopInternal(); }
  };
})();

/* ---------- Utils ---------- */
function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}
function fmtPlays(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(n);
}
function el(tag, className, html) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (html !== undefined) e.innerHTML = html;
  return e;
}
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => t.classList.remove('show'), 2200);
}
function getAlbum(id) { return ALBUMS.find(a => a.id === id); }
function getArtist(id) { return ARTISTS.find(a => a.id === id); }
function getUserPlaylist(id) { return state.userPlaylists.find(p => p.id === id); }
function isLiked(trackId) { return state.likedIds.has(trackId); }
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/* ============================================================
   CONTEXT MENU SYSTEM
   ============================================================ */
let _ctxMenu = null;

function hideCtxMenu() {
  if (_ctxMenu) { _ctxMenu.remove(); _ctxMenu = null; }
  document.querySelectorAll('.ctx-submenu').forEach(s => s.remove());
}

function showCtxMenu(items, x, y) {
  hideCtxMenu();
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';

  items.forEach(item => {
    if (item === 'divider') {
      menu.appendChild(Object.assign(document.createElement('div'), { className: 'ctx-divider' }));
      return;
    }
    if (item.type === 'label') {
      menu.appendChild(Object.assign(document.createElement('div'), { className: 'ctx-label', textContent: item.label }));
      return;
    }
    const btn = document.createElement('button');
    btn.className = 'ctx-item' + (item.danger ? ' danger' : '');
    const arrowSvg = item.sub ? `<svg class="ctx-arrow" viewBox="0 0 24 24" width="12" height="12"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>` : '';
    btn.innerHTML = `<span>${escapeHtml(item.label)}</span>${arrowSvg}`;
    if (item.action) {
      btn.addEventListener('click', e => { e.stopPropagation(); hideCtxMenu(); item.action(); });
    }
    if (item.sub) {
      btn.addEventListener('mouseenter', () => showCtxSubmenu(item.sub, btn, menu));
    } else {
      btn.addEventListener('mouseenter', () => { document.querySelectorAll('.ctx-submenu').forEach(s => s.remove()); });
    }
    menu.appendChild(btn);
  });

  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  document.body.appendChild(menu);
  _ctxMenu = menu;

  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth - 8) menu.style.left = Math.max(4, x - rect.width) + 'px';
  if (rect.bottom > window.innerHeight - 8) menu.style.top = Math.max(4, y - rect.height) + 'px';
}

function showCtxSubmenu(items, parentBtn, menu) {
  document.querySelectorAll('.ctx-submenu').forEach(s => s.remove());
  const sub = document.createElement('div');
  sub.className = 'ctx-menu ctx-submenu';
  if (!items || items.length === 0) {
    sub.appendChild(Object.assign(document.createElement('div'), { className: 'ctx-item', style: 'opacity:.5', textContent: 'No playlists yet' }));
  } else {
    items.forEach(item => {
      const btn = document.createElement('button');
      btn.className = 'ctx-item';
      btn.textContent = item.label;
      btn.addEventListener('click', e => { e.stopPropagation(); hideCtxMenu(); item.action(); });
      sub.appendChild(btn);
    });
  }
  const pRect = parentBtn.getBoundingClientRect();
  const mRect = menu.getBoundingClientRect();
  sub.style.top = pRect.top + 'px';
  sub.style.left = mRect.right + 4 + 'px';
  document.body.appendChild(sub);
  const sRect = sub.getBoundingClientRect();
  if (sRect.right > window.innerWidth - 8) sub.style.left = (mRect.left - sRect.width - 4) + 'px';
  if (sRect.bottom > window.innerHeight - 8) sub.style.top = (pRect.top - sRect.height + pRect.height) + 'px';
}

function getTrackCtxItems(track, contextList, contextLabel) {
  const userPlaylists = state.userPlaylists.filter(p => !p.isLiked);
  const addToPlSub = userPlaylists.map(p => ({
    label: p.title,
    action: () => {
      if (!p.tracks.find(t => t.id === track.id)) {
        p.tracks.push(track);
        renderSidebarPlaylists();
        toast(`Added to "${p.title}"`);
      } else {
        toast(`Already in "${p.title}"`);
      }
    }
  }));

  return [
    { label: isLiked(track.id) ? 'Remove from Liked Songs' : 'Save to Liked Songs', action: () => toggleLike(track.id) },
    { label: 'Add to queue', action: () => addToQueue(track) },
    { label: 'Play next', action: () => { state.queue.unshift(track); renderQueuePanel(); toast(`"${track.title}" will play next`); } },
    { label: 'Add to playlist', sub: addToPlSub },
    'divider',
    { label: 'Go to artist', action: () => navigateTo('artist', { id: track.artistId }) },
    { label: 'Go to album', action: () => navigateTo('album', { id: track.albumId }) },
  ];
}

/* ============================================================
   NOW PLAYING OVERLAY
   ============================================================ */
let _npOverlay = null;
let _npSeekDragging = false;

function showNowPlayingOverlay() {
  if (_npOverlay) return;
  if (!state.currentTrack) return;
  const t = state.currentTrack;
  const overlay = document.createElement('div');
  overlay.id = 'nowPlayingOverlay';
  overlay.className = 'np-overlay';
  _npOverlay = overlay;

  overlay.innerHTML = `
    <div class="np-bg" id="npBg"></div>
    <div class="np-topbar">
      <button class="np-close" id="npClose">
        <svg viewBox="0 0 24 24"><path d="M19 9l-7 7-7-7" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <div class="np-topbar-title" id="npSource">${escapeHtml(state.queueSourceLabel || 'Now Playing')}</div>
      <button class="icon-btn" id="npMoreBtn" aria-label="More options">
        <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="19" cy="12" r="1.5" fill="currentColor"/></svg>
      </button>
    </div>
    <div class="np-body">
      <img class="np-art${state.isPlaying ? ' playing' : ''}" id="npArt" src="${t.cover}" alt="">
      <div class="np-info">
        <div>
          <div class="np-title" id="npTitle">${escapeHtml(t.title)}</div>
          <div class="np-artist" id="npArtist">${escapeHtml(t.artist)}</div>
        </div>
        <button class="np-like${isLiked(t.id) ? ' liked' : ''}" id="npLike" aria-label="Like">
          <svg viewBox="0 0 24 24"><path d="M12 21s-7-4.6-9.7-9.1C.5 8.8 1.7 5.3 5 4.3c2-.6 3.9.2 5 2 1.1-1.8 3-2.6 5-2 3.3 1 4.5 4.5 2.7 7.6C19 16.4 12 21 12 21z" fill="${isLiked(t.id) ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8"/></svg>
        </button>
      </div>
      <div class="np-seek-wrap">
        <div class="np-seek-bar" id="npSeekBar">
          <div class="np-seek-bg"></div>
          <div class="np-seek-fill" id="npSeekFill"></div>
          <div class="np-seek-handle" id="npSeekHandle"></div>
        </div>
        <div class="np-times">
          <span id="npCurrentTime">0:00</span>
          <span id="npDuration">${fmtTime(t.duration)}</span>
        </div>
      </div>
      <div class="np-controls">
        <button class="np-ctrl${state.shuffle ? ' active' : ''}" id="npShuffleBtn" aria-label="Shuffle">
          <svg viewBox="0 0 24 24"><path d="M3 6h3.5c1.3 0 2.5.6 3.2 1.7l5.6 8.6c.7 1.1 1.9 1.7 3.2 1.7H21M3 18h3.5c1.3 0 2.5-.6 3.2-1.7l1-1.5M14 6h3.5c1.3 0 2.5.6 3.2 1.7" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M18 3l3 3-3 3M18 15l3 3-3 3" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="np-ctrl" id="npPrevBtn" aria-label="Previous">
          <svg viewBox="0 0 24 24"><path d="M19 5v14L8 12l11-7z" fill="currentColor"/><rect x="5" y="5" width="2" height="14" fill="currentColor"/></svg>
        </button>
        <button class="np-play-btn" id="npPlayBtn">
          <svg id="npPlayIcon" viewBox="0 0 24 24" ${state.isPlaying ? 'style="display:none"' : ''}><path d="M8 5v14l11-7L8 5z" fill="currentColor"/></svg>
          <svg id="npPauseIcon" viewBox="0 0 24 24" ${!state.isPlaying ? 'style="display:none"' : ''}><rect x="6" y="5" width="4" height="14" fill="currentColor"/><rect x="14" y="5" width="4" height="14" fill="currentColor"/></svg>
        </button>
        <button class="np-ctrl" id="npNextBtn" aria-label="Next">
          <svg viewBox="0 0 24 24"><path d="M5 5v14l11-7L5 5z" fill="currentColor"/><rect x="17" y="5" width="2" height="14" fill="currentColor"/></svg>
        </button>
        <button class="np-ctrl${state.repeatMode > 0 ? ' active' : ''}" id="npRepeatBtn" aria-label="Repeat">
          <svg viewBox="0 0 24 24"><path d="M17 1l4 4-4 4" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 13v2a4 4 0 0 1-4 4H3" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  updateNpBg(t);
  requestAnimationFrame(() => overlay.classList.add('open'));

  document.getElementById('npClose').addEventListener('click', hideNowPlayingOverlay);
  document.getElementById('npLike').addEventListener('click', () => {
    if (state.currentTrack) {
      toggleLike(state.currentTrack.id);
      const btn = document.getElementById('npLike');
      if (btn) {
        btn.classList.toggle('liked', isLiked(state.currentTrack.id));
        btn.querySelector('path').setAttribute('fill', isLiked(state.currentTrack.id) ? 'currentColor' : 'none');
      }
    }
  });
  document.getElementById('npPlayBtn').addEventListener('click', () => { togglePlayPause(); syncNpPlayState(); });
  document.getElementById('npNextBtn').addEventListener('click', () => { goNext(false); });
  document.getElementById('npPrevBtn').addEventListener('click', () => { goPrev(); });
  document.getElementById('npShuffleBtn').addEventListener('click', () => {
    toggleShuffle();
    const btn = document.getElementById('npShuffleBtn');
    if (btn) btn.classList.toggle('active', state.shuffle);
  });
  document.getElementById('npRepeatBtn').addEventListener('click', () => {
    cycleRepeat();
    const btn = document.getElementById('npRepeatBtn');
    if (btn) btn.classList.toggle('active', state.repeatMode > 0);
  });
  document.getElementById('npArtist').addEventListener('click', () => {
    if (state.currentTrack) { hideNowPlayingOverlay(); navigateTo('artist', { id: state.currentTrack.artistId }); }
  });
  document.getElementById('npMoreBtn').addEventListener('click', e => {
    if (state.currentTrack) {
      const rect = e.currentTarget.getBoundingClientRect();
      showCtxMenu(getTrackCtxItems(state.currentTrack, state.currentList, state.queueSourceLabel), rect.left, rect.bottom + 4);
    }
  });

  setupNpSeekBar();
  AudioEngine.setHandlers({
    onTick: (elapsed) => {
      updateSeekUI(elapsed, state.currentTrack ? state.currentTrack.duration : 0);
      updateNpSeekUI(elapsed, state.currentTrack ? state.currentTrack.duration : 0);
    },
    onEnd: handleTrackEnd
  });
}

function updateNpBg(track) {
  const bg = document.getElementById('npBg');
  if (bg && track) {
    const color = track.accentColor || '#333';
    bg.style.background = `linear-gradient(180deg, ${color} 0%, #121212 55%)`;
  }
}

function syncNpPlayState() {
  const playIcon = document.getElementById('npPlayIcon');
  const pauseIcon = document.getElementById('npPauseIcon');
  const art = document.getElementById('npArt');
  if (playIcon) playIcon.style.display = state.isPlaying ? 'none' : '';
  if (pauseIcon) pauseIcon.style.display = state.isPlaying ? '' : 'none';
  if (art) art.classList.toggle('playing', state.isPlaying);
}

function syncNpTrack(t) {
  if (!_npOverlay) return;
  const artEl = document.getElementById('npArt');
  const titleEl = document.getElementById('npTitle');
  const artistEl = document.getElementById('npArtist');
  const durEl = document.getElementById('npDuration');
  const likeBtn = document.getElementById('npLike');
  if (artEl) artEl.src = t.cover;
  if (titleEl) titleEl.textContent = t.title;
  if (artistEl) artistEl.textContent = t.artist;
  if (durEl) durEl.textContent = fmtTime(t.duration);
  if (likeBtn) {
    likeBtn.classList.toggle('liked', isLiked(t.id));
    const path = likeBtn.querySelector('path');
    if (path) path.setAttribute('fill', isLiked(t.id) ? 'currentColor' : 'none');
  }
  updateNpBg(t);
  syncNpPlayState();
}

function updateNpSeekUI(elapsed, duration) {
  if (!_npOverlay) return;
  if (_npSeekDragging) return;
  const pct = duration > 0 ? (elapsed / duration) * 100 : 0;
  const fill = document.getElementById('npSeekFill');
  const handle = document.getElementById('npSeekHandle');
  const timeEl = document.getElementById('npCurrentTime');
  if (fill) fill.style.width = pct + '%';
  if (handle) handle.style.left = pct + '%';
  if (timeEl) timeEl.textContent = fmtTime(elapsed);
}

function setupNpSeekBar() {
  const bar = document.getElementById('npSeekBar');
  if (!bar) return;
  function setFromEvent(clientX) {
    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const fill = document.getElementById('npSeekFill');
    const handle = document.getElementById('npSeekHandle');
    const timeEl = document.getElementById('npCurrentTime');
    if (fill) fill.style.width = (pct * 100) + '%';
    if (handle) handle.style.left = (pct * 100) + '%';
    if (timeEl && state.currentTrack) timeEl.textContent = fmtTime(pct * state.currentTrack.duration);
    return pct;
  }
  bar.addEventListener('pointerdown', e => {
    if (!state.currentTrack) return;
    _npSeekDragging = true;
    bar.classList.add('dragging');
    setFromEvent(e.clientX);
    bar.setPointerCapture(e.pointerId);
  });
  bar.addEventListener('pointermove', e => { if (_npSeekDragging) setFromEvent(e.clientX); });
  bar.addEventListener('pointerup', e => {
    if (!_npSeekDragging) return;
    _npSeekDragging = false;
    bar.classList.remove('dragging');
    const pct = setFromEvent(e.clientX);
    if (state.currentTrack) AudioEngine.seek(pct * state.currentTrack.duration);
  });
}

function hideNowPlayingOverlay() {
  if (!_npOverlay) return;
  _npOverlay.classList.remove('open');
  _npOverlay.addEventListener('transitionend', () => { if (_npOverlay) { _npOverlay.remove(); _npOverlay = null; } }, { once: true });
}

/* ============================================================
   PLAYBACK CONTROLLER
   ============================================================ */

function playTrack(track, contextList, contextLabel) {
  state.currentTrack = track;
  state.currentList = contextList || [track];
  state.currentIndex = state.currentList.findIndex(t => t.id === track.id);
  state.queueSourceLabel = contextLabel || '';
  state.isPlaying = true;

  AudioEngine.load(track, 0);
  AudioEngine.setHandlers({
    onTick: (elapsed) => {
      updateSeekUI(elapsed, track.duration);
      updateNpSeekUI(elapsed, track.duration);
    },
    onEnd: handleTrackEnd
  });
  AudioEngine.play();

  state.recentlyPlayed = [track, ...state.recentlyPlayed.filter(t => t.id !== track.id)].slice(0, 12);

  renderPlayerBar();
  renderQueuePanel();
  updatePlayingHighlights();
  if (_npOverlay) syncNpTrack(track);
}

function togglePlayPause() {
  if (!state.currentTrack) return;
  if (state.isPlaying) {
    AudioEngine.pause();
    state.isPlaying = false;
  } else {
    AudioEngine.play();
    state.isPlaying = true;
  }
  renderPlayerBar();
  if (_npOverlay) syncNpPlayState();
}

function handleTrackEnd() {
  if (state.repeatMode === 2) {
    AudioEngine.load(state.currentTrack, 0);
    AudioEngine.play();
    return;
  }
  goNext(true);
}

function getNextTrack(auto) {
  if (state.queue.length > 0) return { track: state.queue[0], fromQueue: true };
  if (state.currentList.length === 0) return null;
  let idx = state.currentIndex;
  if (state.shuffle) {
    if (state.currentList.length === 1) return { track: state.currentList[0], fromQueue: false };
    let nextIdx;
    do { nextIdx = Math.floor(Math.random() * state.currentList.length); } while (nextIdx === idx);
    return { track: state.currentList[nextIdx], fromQueue: false, idx: nextIdx };
  }
  idx = idx + 1;
  if (idx >= state.currentList.length) {
    if (state.repeatMode === 1) idx = 0;
    else return null;
  }
  return { track: state.currentList[idx], fromQueue: false, idx };
}

function goNext(auto) {
  const result = getNextTrack(auto);
  if (!result) {
    if (auto) { state.isPlaying = false; AudioEngine.pause(); renderPlayerBar(); if (_npOverlay) syncNpPlayState(); }
    return;
  }
  if (result.fromQueue) {
    state.queue.shift();
    const t = result.track;
    state.currentTrack = t;
    const idxInList = state.currentList.findIndex(x => x.id === t.id);
    state.currentIndex = idxInList;
  } else {
    state.currentTrack = result.track;
    state.currentIndex = result.idx;
  }
  state.isPlaying = true;
  AudioEngine.load(state.currentTrack, 0);
  AudioEngine.setHandlers({
    onTick: (e) => { updateSeekUI(e, state.currentTrack.duration); updateNpSeekUI(e, state.currentTrack.duration); },
    onEnd: handleTrackEnd
  });
  AudioEngine.play();
  state.recentlyPlayed = [state.currentTrack, ...state.recentlyPlayed.filter(t => t.id !== state.currentTrack.id)].slice(0, 12);
  renderPlayerBar();
  renderQueuePanel();
  updatePlayingHighlights();
  if (_npOverlay) syncNpTrack(state.currentTrack);
}

function goPrev() {
  if (!state.currentTrack) return;
  const elapsed = AudioEngine.getElapsed();
  if (elapsed > 3) {
    AudioEngine.seek(0);
    updateSeekUI(0, state.currentTrack.duration);
    return;
  }
  let idx = state.currentIndex - 1;
  if (idx < 0) {
    if (state.repeatMode === 1) idx = state.currentList.length - 1;
    else { AudioEngine.seek(0); return; }
  }
  const t = state.currentList[idx];
  if (!t) return;
  state.currentTrack = t;
  state.currentIndex = idx;
  state.isPlaying = true;
  AudioEngine.load(t, 0);
  AudioEngine.setHandlers({
    onTick: (e) => { updateSeekUI(e, t.duration); updateNpSeekUI(e, t.duration); },
    onEnd: handleTrackEnd
  });
  AudioEngine.play();
  renderPlayerBar();
  updatePlayingHighlights();
  if (_npOverlay) syncNpTrack(t);
}

function toggleShuffle() {
  state.shuffle = !state.shuffle;
  document.getElementById('shuffleBtn').classList.toggle('active', state.shuffle);
  toast(state.shuffle ? 'Shuffle on' : 'Shuffle off');
}

function cycleRepeat() {
  state.repeatMode = (state.repeatMode + 1) % 3;
  const btn = document.getElementById('repeatBtn');
  btn.classList.toggle('active', state.repeatMode > 0);
  const dot = document.getElementById('repeatDot');
  if (dot) dot.style.display = state.repeatMode === 2 ? 'block' : state.repeatMode === 1 ? 'block' : 'none';
  btn.title = ['Repeat off', 'Repeat all', 'Repeat one'][state.repeatMode];
  toast(['Repeat off', 'Repeat all', 'Repeat one'][state.repeatMode]);
}

function addToQueue(track) {
  state.queue.push(track);
  renderQueuePanel();
  toast(`Added "${track.title}" to queue`);
}

function removeFromQueue(index) {
  state.queue.splice(index, 1);
  renderQueuePanel();
}

function playFromQueue(index) {
  const t = state.queue[index];
  if (!t) return;
  state.queue.splice(0, index + 1);
  state.currentTrack = t;
  const idxInList = state.currentList.findIndex(x => x.id === t.id);
  state.currentIndex = idxInList;
  state.isPlaying = true;
  AudioEngine.load(t, 0);
  AudioEngine.setHandlers({
    onTick: (e) => { updateSeekUI(e, t.duration); updateNpSeekUI(e, t.duration); },
    onEnd: handleTrackEnd
  });
  AudioEngine.play();
  renderPlayerBar();
  renderQueuePanel();
  updatePlayingHighlights();
  if (_npOverlay) syncNpTrack(t);
}

function toggleLike(trackId) {
  const liked = getUserPlaylist('pl-user-liked');
  if (state.likedIds.has(trackId)) {
    state.likedIds.delete(trackId);
    liked.tracks = liked.tracks.filter(t => t.id !== trackId);
    toast('Removed from Liked Songs');
  } else {
    state.likedIds.add(trackId);
    const t = ALL_TRACKS.find(t => t.id === trackId);
    if (t) liked.tracks.unshift(t);
    toast('Saved to Liked Songs');
  }
  renderSidebarPlaylists();
  renderPlayerBar();
  renderCurrentView();
}

/* ============================================================
   PLAYER BAR / QUEUE / SIDEBAR RENDERING
   ============================================================ */

function renderPlayerBar() {
  const t = state.currentTrack;
  const playIcon = document.getElementById('playIcon');
  const pauseIcon = document.getElementById('pauseIcon');
  const playBtn = document.getElementById('playBtn');

  if (!t) {
    document.getElementById('playerTitle').textContent = 'Choose a song';
    document.getElementById('playerArtist').textContent = 'to start listening';
    document.getElementById('playerArt').style.backgroundImage = '';
    playIcon.style.display = '';
    pauseIcon.style.display = 'none';
    playBtn.setAttribute('aria-label', 'Play');
    return;
  }

  const titleEl = document.getElementById('playerTitle');
  const artistEl = document.getElementById('playerArtist');
  titleEl.textContent = t.title;
  titleEl.classList.add('clickable');
  artistEl.textContent = t.artist;
  artistEl.classList.add('clickable');
  document.getElementById('playerArt').style.backgroundImage = `url('${t.cover}')`;
  document.getElementById('durationTime').textContent = fmtTime(t.duration);

  const likeBtn = document.getElementById('playerLike');
  likeBtn.classList.toggle('liked', isLiked(t.id));
  const likePath = likeBtn.querySelector('path');
  if (likePath) likePath.setAttribute('fill', isLiked(t.id) ? 'currentColor' : 'none');

  if (state.isPlaying) {
    playIcon.style.display = 'none';
    pauseIcon.style.display = '';
    playBtn.setAttribute('aria-label', 'Pause');
  } else {
    playIcon.style.display = '';
    pauseIcon.style.display = 'none';
    playBtn.setAttribute('aria-label', 'Play');
  }
}

function updateSeekUI(elapsed, duration) {
  if (document.getElementById('seekBar')?.classList.contains('dragging')) return;
  const pct = duration > 0 ? (elapsed / duration) * 100 : 0;
  document.getElementById('seekFill').style.width = pct + '%';
  document.getElementById('seekHandle').style.left = pct + '%';
  document.getElementById('currentTime').textContent = fmtTime(elapsed);
}

function updatePlayingHighlights() {
  document.querySelectorAll('.track-row').forEach(row => {
    const isPlaying = state.currentTrack && row.dataset.trackId === state.currentTrack.id;
    row.classList.toggle('playing', isPlaying);
    const barsWrap = row.querySelector('.t-play-icon');
    if (barsWrap) {
      barsWrap.innerHTML = isPlaying && state.isPlaying
        ? '<div class="playing-bars"><span></span><span></span><span></span></div>'
        : `<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z"/></svg>`;
    }
  });
}

function renderQueuePanel() {
  const nowWrap = document.getElementById('queueNow');
  const listWrap = document.getElementById('queueList');
  const label = document.getElementById('nowPlayingLabel');

  nowWrap.innerHTML = '';
  if (state.currentTrack) {
    nowWrap.appendChild(buildQueueTrackEl(state.currentTrack, -1, true));
    label.style.display = '';
  } else {
    label.style.display = 'none';
  }

  listWrap.innerHTML = '';
  if (state.queue.length === 0) {
    const upcoming = (() => {
      if (!state.currentTrack || state.currentList.length === 0) return [];
      const idx = state.currentIndex;
      return state.currentList.slice(idx + 1, idx + 11);
    })();
    if (upcoming.length === 0) {
      listWrap.innerHTML = '<div class="queue-empty">Nothing in your queue. Add songs using the "..." menu on any track.</div>';
    } else {
      upcoming.forEach(t => listWrap.appendChild(buildQueueTrackEl(t, -1, false, true)));
    }
  } else {
    state.queue.forEach((t, i) => listWrap.appendChild(buildQueueTrackEl(t, i, false)));
  }
}

function buildQueueTrackEl(t, queueIndex, isCurrent, isContextPreview) {
  const row = el('div', 'queue-track' + (isCurrent ? ' current' : ''));
  row.innerHTML = `
    <img src="${t.cover}" alt="">
    <div class="qt-meta">
      <div class="qt-title">${escapeHtml(t.title)}</div>
      <div class="qt-artist">${escapeHtml(t.artist)}</div>
    </div>
    ${queueIndex >= 0 ? '<button class="qt-remove" aria-label="Remove from queue"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg></button>' : ''}
  `;
  if (!isCurrent) {
    row.addEventListener('click', e => {
      if (e.target.closest('.qt-remove')) return;
      if (queueIndex >= 0) playFromQueue(queueIndex);
      else playTrack(t, state.currentList, state.queueSourceLabel);
    });
  }
  const removeBtn = row.querySelector('.qt-remove');
  if (removeBtn) removeBtn.addEventListener('click', e => { e.stopPropagation(); removeFromQueue(queueIndex); });
  return row;
}

function renderSidebarPlaylists() {
  const wrap = document.getElementById('playlistList');
  wrap.innerHTML = '';

  const liked = getUserPlaylist('pl-user-liked');
  const likedRow = el('div', 'playlist-row liked-row');
  likedRow.innerHTML = `
    <div class="pl-cover">♥</div>
    <div class="pl-info">
      <div class="pl-title">Liked Songs</div>
      <div class="pl-sub">${liked.tracks.length} song${liked.tracks.length === 1 ? '' : 's'}</div>
    </div>`;
  likedRow.addEventListener('click', () => navigateTo('playlist', { id: 'pl-user-liked' }));
  wrap.appendChild(likedRow);

  state.userPlaylists.filter(p => !p.isLiked).forEach(p => {
    const row = el('div', 'playlist-row');
    const coverHtml = p.tracks.length > 0
      ? `<img class="pl-cover" src="${p.tracks[0].cover}" alt="">`
      : `<div class="pl-cover" style="background:#282828;display:flex;align-items:center;justify-content:center;color:#727272;font-size:1.2rem;">♪</div>`;
    row.innerHTML = `
      ${coverHtml}
      <div class="pl-info">
        <div class="pl-title">${escapeHtml(p.title)}</div>
        <div class="pl-sub">Playlist · ${p.tracks.length} song${p.tracks.length === 1 ? '' : 's'}</div>
      </div>`;
    row.addEventListener('click', () => navigateTo('playlist', { id: p.id }));
    wrap.appendChild(row);
  });
}

/* ============================================================
   VIEW RENDERING
   ============================================================ */

function navigateTo(view, params = {}, pushHistory = true) {
  state.view = view;
  state.viewParams = params;
  if (pushHistory) {
    state.history = state.history.slice(0, state.historyIndex + 1);
    state.history.push({ view, params });
    state.historyIndex = state.history.length - 1;
  }
  updateNavButtons();
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  document.getElementById('viewContent').scrollTop = 0;
  renderCurrentView();
  closeSidebarMobile();
}

function navBack() {
  if (state.historyIndex > 0) {
    state.historyIndex--;
    const h = state.history[state.historyIndex];
    navigateTo(h.view, h.params, false);
  }
}
function navForward() {
  if (state.historyIndex < state.history.length - 1) {
    state.historyIndex++;
    const h = state.history[state.historyIndex];
    navigateTo(h.view, h.params, false);
  }
}
function updateNavButtons() {
  document.getElementById('navBack').disabled = state.historyIndex <= 0;
  document.getElementById('navForward').disabled = state.historyIndex >= state.history.length - 1;
}

function renderCurrentView() {
  const wrap = document.getElementById('viewContent');
  wrap.innerHTML = '';
  wrap.classList.remove('fade-in');

  const genrePills = document.getElementById('genrePills');
  genrePills.style.display = (state.view === 'home') ? 'flex' : 'none';

  switch (state.view) {
    case 'home': renderHomeView(wrap); break;
    case 'search': renderSearchView(wrap); break;
    case 'library': renderLibraryView(wrap); break;
    case 'album': renderAlbumView(wrap, state.viewParams.id); break;
    case 'artist': renderArtistView(wrap, state.viewParams.id); break;
    case 'playlist': renderPlaylistView(wrap, state.viewParams.id); break;
  }
  requestAnimationFrame(() => wrap.classList.add('fade-in'));
  updatePlayingHighlights();
}

function greetingForTime() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

/* ---------- Home view ---------- */
function renderHomeView(wrap) {
  const greet = el('h1', 'section-title', greetingForTime());
  greet.style.cssText = 'margin-bottom:20px;font-size:1.8rem;';
  wrap.appendChild(greet);

  // Quick-pick grid
  const quickItems = [];
  if (state.recentlyPlayed.length) {
    quickItems.push(...state.recentlyPlayed.slice(0, 2).map(t => ({ type: 'track', data: t })));
  }
  quickItems.push({ type: 'playlist', data: getUserPlaylist('pl-user-liked') });
  quickItems.push(...FEATURED_PLAYLISTS.slice(0, 5).map(p => ({ type: 'feat', data: p })));

  const quickGrid = el('div', 'card-grid');
  quickGrid.style.cssText = 'grid-template-columns:repeat(auto-fill,minmax(220px,1fr));margin-bottom:40px;';
  quickItems.slice(0, 6).forEach(item => {
    const row = el('div', 'quick-item');
    let cover, title, onClickFn, onPlayFn;
    if (item.type === 'track') {
      cover = item.data.cover; title = item.data.title;
      onClickFn = () => playTrack(item.data, ALL_TRACKS, 'Recently played');
      onPlayFn = onClickFn;
    } else if (item.type === 'playlist') {
      cover = null; title = item.data.title;
      onClickFn = () => navigateTo('playlist', { id: item.data.id });
      onPlayFn = () => { const p = getUserPlaylist('pl-user-liked'); if (p.tracks.length) playTrack(p.tracks[0], p.tracks, 'Liked Songs'); else toast('Like some songs first!'); };
    } else {
      cover = item.data.cover; title = item.data.title;
      onClickFn = () => navigateTo('playlist', { id: item.data.id, featured: true });
      onPlayFn = () => playTrack(item.data.tracks[0], item.data.tracks, item.data.title);
    }
    if (cover) {
      const img = document.createElement('img');
      img.src = cover; img.alt = '';
      img.style.cssText = 'width:64px;height:64px;flex-shrink:0;object-fit:cover;border-radius:4px 0 0 4px;';
      row.appendChild(img);
    } else {
      const icon = el('div', 'qi-icon');
      icon.style.cssText = 'width:64px;height:64px;flex-shrink:0;background:linear-gradient(135deg,#450af5,#c4efd9);border-radius:4px 0 0 4px;';
      icon.textContent = '♥';
      row.appendChild(icon);
    }
    row.appendChild(Object.assign(el('div', 'qi-label', escapeHtml(title))));
    const playBtn = el('button', 'qi-play', '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z" fill="currentColor"/></svg>');
    row.appendChild(playBtn);
    row.addEventListener('click', e => { if (e.target.closest('.qi-play')) return; onClickFn(); });
    playBtn.addEventListener('click', e => { e.stopPropagation(); onPlayFn(); });
    quickGrid.appendChild(row);
  });
  wrap.appendChild(quickGrid);

  // Recently played horizontal scroll
  if (state.recentlyPlayed.length > 0) {
    const rpSection = el('div', 'hscroll-section');
    rpSection.innerHTML = '<div class="section-head"><h2 class="section-title">Recently played</h2></div>';
    const row = el('div', 'hscroll-row');
    state.recentlyPlayed.forEach(t => {
      const card = buildCard({
        id: t.id, title: t.title, sub: t.artist, cover: t.cover,
        onClick: () => playTrack(t, state.recentlyPlayed, 'Recently played'),
        onPlay: () => playTrack(t, state.recentlyPlayed, 'Recently played')
      });
      card.style.cssText = 'flex-shrink:0;width:160px;';
      row.appendChild(card);
    });
    rpSection.appendChild(row);
    wrap.appendChild(rpSection);
  }

  wrap.appendChild(buildSection('Made for you', FEATURED_PLAYLISTS.slice(0, 6).map(p => ({
    id: p.id, title: p.title, sub: p.desc, cover: p.cover,
    onClick: () => navigateTo('playlist', { id: p.id, featured: true }),
    onPlay: () => playTrack(p.tracks[0], p.tracks, p.title)
  }))));

  wrap.appendChild(buildSection('Popular albums', ALBUMS.slice(0, 6).map(a => ({
    id: a.id, title: a.title, sub: a.artist, cover: a.cover,
    onClick: () => navigateTo('album', { id: a.id }),
    onPlay: () => playTrack(a.tracks[0], a.tracks, a.title)
  }))));

  wrap.appendChild(buildSection('Popular artists', ARTISTS.slice(0, 6).map(ar => ({
    id: ar.id, title: ar.name, sub: 'Artist', cover: ar.cover, round: true,
    onClick: () => navigateTo('artist', { id: ar.id }),
    onPlay: () => { const album = ALBUMS.find(a => a.artistId === ar.id); if (album) playTrack(album.tracks[0], album.tracks, ar.name); }
  }))));

  wrap.appendChild(buildSection('More of what you like', FEATURED_PLAYLISTS.slice(6).map(p => ({
    id: p.id, title: p.title, sub: p.desc, cover: p.cover,
    onClick: () => navigateTo('playlist', { id: p.id, featured: true }),
    onPlay: () => playTrack(p.tracks[0], p.tracks, p.title)
  }))));
}

function buildSection(title, items) {
  const section = el('div', 'section');
  const head = el('div', 'section-head');
  head.innerHTML = `<h2 class="section-title">${escapeHtml(title)}</h2><button class="section-link">Show all</button>`;
  section.appendChild(head);
  const grid = el('div', 'card-grid');
  items.forEach(item => grid.appendChild(buildCard(item)));
  section.appendChild(grid);
  head.querySelector('.section-link').addEventListener('click', () => toast('Browse all is coming soon'));
  return section;
}

function buildCard(item) {
  const card = el('div', 'card' + (item.round ? ' round' : ''));
  card.dataset.context = item.id;
  card.innerHTML = `
    <div class="card-img-wrap">
      <img class="card-img" src="${item.cover}" alt="">
      <button class="card-play" aria-label="Play ${escapeHtml(item.title)}">
        <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z" fill="currentColor"/></svg>
      </button>
    </div>
    <div class="card-title">${escapeHtml(item.title)}</div>
    <div class="card-sub">${escapeHtml(item.sub)}</div>
  `;
  card.addEventListener('click', e => {
    if (e.target.closest('.card-play')) return;
    item.onClick && item.onClick();
  });
  card.querySelector('.card-play').addEventListener('click', e => {
    e.stopPropagation();
    item.onPlay && item.onPlay();
  });
  return card;
}

/* ---------- Search ---------- */
function renderSearchView(wrap) {
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) {
    const browseHead = el('div', 'section-head', '<h2 class="section-title">Browse all</h2>');
    wrap.appendChild(browseHead);
    const grid = el('div', 'genre-browse-grid');
    GENRE_BROWSE.forEach(genre => {
      const card = document.createElement('div');
      card.className = 'genre-card';
      card.style.setProperty('--gc1', genre.color);
      card.style.setProperty('--gc2', genre.color2);
      const trackForGenre = ALL_TRACKS.find(t => t.title.toLowerCase().includes(genre.name.toLowerCase()) || t.album.toLowerCase().includes(genre.name.toLowerCase())) || ALL_TRACKS[Math.floor(Math.random() * ALL_TRACKS.length)];
      card.innerHTML = `
        <div class="genre-card-name">${escapeHtml(genre.name)}</div>
        <img class="genre-card-art" src="${trackForGenre.cover}" alt="">
      `;
      card.addEventListener('click', () => {
        document.getElementById('searchInput').value = genre.name;
        onSearchInput(genre.name);
        document.querySelectorAll('.genre-pill').forEach(p => p.classList.toggle('active', p.textContent === genre.name));
      });
      grid.appendChild(card);
    });
    wrap.appendChild(grid);
    return;
  }

  const matchedTracks = ALL_TRACKS.filter(t =>
    t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q) || t.album.toLowerCase().includes(q)
  ).slice(0, 30);
  const matchedArtists = ARTISTS.filter(a => a.name.toLowerCase().includes(q)).slice(0, 6);
  const matchedAlbums = ALBUMS.filter(a => a.title.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q)).slice(0, 6);
  const matchedPlaylists = FEATURED_PLAYLISTS.filter(p => p.title.toLowerCase().includes(q)).slice(0, 6);

  if (!matchedTracks.length && !matchedArtists.length && !matchedAlbums.length && !matchedPlaylists.length) {
    wrap.innerHTML = `<div class="search-empty">
      <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="2" fill="none"/><path d="M21 21l-4.3-4.3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
      <h3 style="color:#fff;font-size:1.2rem;">No results for "${escapeHtml(state.searchQuery)}"</h3>
      <p>Check your spelling or try different keywords.</p>
    </div>`;
    return;
  }

  const grid = el('div', 'search-results-grid');
  const topItem = matchedArtists[0] ? { type: 'artist', d: matchedArtists[0] }
                : matchedTracks[0] ? { type: 'track', d: matchedTracks[0] } : null;
  if (topItem) {
    const top = el('div', 'top-result-card');
    if (topItem.type === 'artist') {
      top.innerHTML = `<img src="${topItem.d.cover}" class="round" alt="">
        <div class="top-result-title">${escapeHtml(topItem.d.name)}</div>
        <div class="top-result-sub"><span class="badge">Artist</span></div>
        <button class="top-result-play"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z" fill="currentColor"/></svg></button>`;
      top.addEventListener('click', e => { if (e.target.closest('.top-result-play')) return; navigateTo('artist', { id: topItem.d.id }); });
      top.querySelector('.top-result-play').addEventListener('click', e => {
        e.stopPropagation();
        const album = ALBUMS.find(x => x.artistId === topItem.d.id);
        if (album) playTrack(album.tracks[0], album.tracks, topItem.d.name);
      });
    } else {
      top.innerHTML = `<img src="${topItem.d.cover}" alt="">
        <div class="top-result-title">${escapeHtml(topItem.d.title)}</div>
        <div class="top-result-sub"><span class="badge">Song</span> · ${escapeHtml(topItem.d.artist)}</div>
        <button class="top-result-play"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z" fill="currentColor"/></svg></button>`;
      top.addEventListener('click', e => { if (e.target.closest('.top-result-play')) return; playTrack(topItem.d, matchedTracks, 'Search results'); });
      top.querySelector('.top-result-play').addEventListener('click', e => { e.stopPropagation(); playTrack(topItem.d, matchedTracks, 'Search results'); });
    }
    const topWrap = el('div');
    topWrap.innerHTML = '<div class="section-title" style="margin-bottom:14px;">Top result</div>';
    topWrap.appendChild(top);
    grid.appendChild(topWrap);
  }

  if (matchedTracks.length) {
    const songsWrap = el('div');
    songsWrap.innerHTML = '<div class="section-title" style="margin-bottom:14px;">Songs</div>';
    const table = buildTrackTable(matchedTracks.slice(0, 4), matchedTracks, 'Search results', { showHeader: false, showAlbum: false });
    songsWrap.appendChild(table);
    grid.appendChild(songsWrap);
  }
  wrap.appendChild(grid);

  if (matchedArtists.length) {
    wrap.appendChild(buildSection('Artists', matchedArtists.map(a => ({
      id: a.id, title: a.name, sub: 'Artist', cover: a.cover, round: true,
      onClick: () => navigateTo('artist', { id: a.id }),
      onPlay: () => { const album = ALBUMS.find(x => x.artistId === a.id); if (album) playTrack(album.tracks[0], album.tracks, a.name); }
    }))));
  }
  if (matchedAlbums.length) {
    wrap.appendChild(buildSection('Albums', matchedAlbums.map(a => ({
      id: a.id, title: a.title, sub: a.artist, cover: a.cover,
      onClick: () => navigateTo('album', { id: a.id }),
      onPlay: () => playTrack(a.tracks[0], a.tracks, a.title)
    }))));
  }
  if (matchedPlaylists.length) {
    wrap.appendChild(buildSection('Playlists', matchedPlaylists.map(p => ({
      id: p.id, title: p.title, sub: p.desc, cover: p.cover,
      onClick: () => navigateTo('playlist', { id: p.id, featured: true }),
      onPlay: () => playTrack(p.tracks[0], p.tracks, p.title)
    }))));
  }
}

function onSearchInput(val) {
  state.searchQuery = val;
  const wrap = document.getElementById('headerSearchWrap');
  wrap.classList.toggle('has-text', val.length > 0);
  if (state.view !== 'search') navigateTo('search', {});
  else renderCurrentView();
}

/* ---------- Track table ---------- */
function buildTrackTable(tracks, contextList, contextLabel, opts = {}) {
  const { showHeader = true, showAlbum = true } = opts;
  const wrap = el('div');
  const table = el('table', 'track-table');
  if (showHeader) {
    table.innerHTML = `<thead><tr>
      <th class="num-col">#</th>
      <th>Title</th>
      ${showAlbum ? '<th>Album</th>' : '<th></th>'}
      <th class="dur-col"><svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 7v5l3 3" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round"/><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6" fill="none"/></svg></th>
    </tr></thead>`;
  }
  const tbody = el('tbody');
  tracks.forEach((t, i) => {
    const row = el('tr', 'track-row');
    row.dataset.trackId = t.id;
    const liked = isLiked(t.id);
    row.innerHTML = `
      <td class="t-num-cell">
        <span class="t-num">${i + 1}</span>
        <span class="t-play-icon"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z"/></svg></span>
      </td>
      <td>
        <div class="t-title-cell">
          <img class="t-cover" src="${t.cover}" alt="">
          <div class="t-meta">
            <div class="t-title">${escapeHtml(t.title)}</div>
            <div class="t-artist" data-artist-id="${t.artistId}">${escapeHtml(t.artist)}</div>
          </div>
        </div>
      </td>
      ${showAlbum ? `<td class="t-album" data-album-id="${t.albumId}">${escapeHtml(t.album)}</td>` : '<td></td>'}
      <td class="dur-col">
        <div class="t-dur-cell">
          <button class="t-like${liked ? ' liked' : ''}" data-track-id="${t.id}" aria-label="${liked ? 'Remove from' : 'Save to'} Liked Songs">
            <svg viewBox="0 0 24 24"><path d="M12 21s-7-4.6-9.7-9.1C.5 8.8 1.7 5.3 5 4.3c2-.6 3.9.2 5 2 1.1-1.8 3-2.6 5-2 3.3 1 4.5 4.5 2.7 7.6C19 16.4 12 21 12 21z" fill="${liked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8"/></svg>
          </button>
          <span class="t-duration">${fmtTime(t.duration)}</span>
          <button class="t-more" data-track-id="${t.id}" aria-label="More options">
            <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="19" cy="12" r="1.5" fill="currentColor"/></svg>
          </button>
        </div>
      </td>
    `;
    row.addEventListener('dblclick', () => playTrack(t, contextList, contextLabel));
    row.addEventListener('click', e => {
      if (e.target.closest('.t-like')) return;
      if (e.target.closest('.t-more')) return;
      if (e.target.closest('.t-artist')) { navigateTo('artist', { id: t.artistId }); return; }
      if (e.target.closest('.t-album')) { navigateTo('album', { id: t.albumId }); return; }
      if (e.target.closest('.t-play-icon')) { playTrack(t, contextList, contextLabel); return; }
    });
    row.addEventListener('contextmenu', e => {
      e.preventDefault();
      showCtxMenu(getTrackCtxItems(t, contextList, contextLabel), e.clientX, e.clientY);
    });
    tbody.appendChild(row);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);

  wrap.querySelectorAll('.t-like').forEach(likeEl => {
    likeEl.addEventListener('click', e => {
      e.stopPropagation();
      toggleLike(likeEl.dataset.trackId);
    });
  });
  wrap.querySelectorAll('.t-more').forEach(moreEl => {
    moreEl.addEventListener('click', e => {
      e.stopPropagation();
      const trackId = moreEl.dataset.trackId;
      const track = ALL_TRACKS.find(t => t.id === trackId);
      if (track) {
        const rect = moreEl.getBoundingClientRect();
        showCtxMenu(getTrackCtxItems(track, contextList, contextLabel), rect.left, rect.bottom + 4);
      }
    });
  });
  return wrap;
}

/* ---------- Album view ---------- */
function renderAlbumView(wrap, albumId) {
  const album = getAlbum(albumId);
  if (!album) { wrap.innerHTML = '<div class="empty-state"><h3>Album not found</h3></div>'; return; }

  const hero = el('div', 'detail-hero');
  hero.style.setProperty('--accent-color', album.accentColor + '88');
  hero.innerHTML = `<div class="detail-bg-gradient"></div>`;

  const header = el('div', 'detail-header');
  header.innerHTML = `
    <img class="detail-cover" src="${album.cover}" alt="">
    <div class="detail-info">
      <span class="detail-type">Album</span>
      <h1 class="detail-title">${escapeHtml(album.title)}</h1>
      <div class="detail-meta">
        <b data-artist-id="${album.artistId}">${escapeHtml(album.artist)}</b>
        <span class="dot"></span>${album.year}
        <span class="dot"></span>${album.tracks.length} songs
      </div>
    </div>`;
  header.querySelector('b[data-artist-id]').addEventListener('click', () => navigateTo('artist', { id: album.artistId }));
  hero.appendChild(header);

  const actionsWrap = el('div', 'detail-actions-wrap');
  actionsWrap.style.setProperty('--accent-bg', hexToRgba(album.accentColor, 0.15));
  actionsWrap.appendChild(buildDetailActions(album.tracks, album.title));
  hero.appendChild(actionsWrap);

  wrap.appendChild(hero);
  wrap.appendChild(buildTrackTable(album.tracks, album.tracks, album.title, { showAlbum: false }));
}

/* ---------- Artist view ---------- */
function renderArtistView(wrap, artistId) {
  const artist = getArtist(artistId);
  if (!artist) { wrap.innerHTML = '<div class="empty-state"><h3>Artist not found</h3></div>'; return; }
  const artistAlbums = ALBUMS.filter(a => a.artistId === artistId);
  const topTracks = ALL_TRACKS.filter(t => t.artistId === artistId).sort((a, b) => b.plays - a.plays).slice(0, 5);

  const hero = el('div', 'detail-hero');
  hero.style.setProperty('--accent-color', artist.accentColor + '99');
  hero.innerHTML = `<div class="detail-bg-gradient"></div>`;

  const header = el('div', 'detail-header');
  header.innerHTML = `
    <img class="detail-cover round" src="${artist.cover}" alt="">
    <div class="detail-info">
      <span class="detail-type">Artist</span>
      <h1 class="detail-title">${escapeHtml(artist.name)}</h1>
      <div class="detail-meta">${fmtPlays(artist.monthlyListeners)} monthly listeners</div>
    </div>`;
  hero.appendChild(header);

  const actionsWrap = el('div', 'detail-actions-wrap');
  actionsWrap.style.setProperty('--accent-bg', hexToRgba(artist.accentColor, 0.12));
  actionsWrap.appendChild(buildDetailActions(topTracks, artist.name));
  hero.appendChild(actionsWrap);
  wrap.appendChild(hero);

  const popularSection = el('div', 'section');
  popularSection.innerHTML = '<div class="section-head"><h2 class="section-title">Popular</h2></div>';
  popularSection.appendChild(buildTrackTable(topTracks, topTracks, artist.name, { showHeader: false, showAlbum: false }));
  wrap.appendChild(popularSection);

  if (artistAlbums.length) {
    wrap.appendChild(buildSection('Discography', artistAlbums.map(a => ({
      id: a.id, title: a.title, sub: String(a.year), cover: a.cover,
      onClick: () => navigateTo('album', { id: a.id }),
      onPlay: () => playTrack(a.tracks[0], a.tracks, a.title)
    }))));
  }

  const otherArtists = ARTISTS.filter(a => a.id !== artistId).slice(0, 6);
  wrap.appendChild(buildSection('Fans also like', otherArtists.map(a => ({
    id: a.id, title: a.name, sub: 'Artist', cover: a.cover, round: true,
    onClick: () => navigateTo('artist', { id: a.id }),
    onPlay: () => { const album = ALBUMS.find(x => x.artistId === a.id); if (album) playTrack(album.tracks[0], album.tracks, a.name); }
  }))));
}

/* ---------- Playlist view ---------- */
function renderPlaylistView(wrap, playlistId) {
  let playlist = getUserPlaylist(playlistId) || FEATURED_PLAYLISTS.find(p => p.id === playlistId);
  if (!playlist) { wrap.innerHTML = '<div class="empty-state"><h3>Playlist not found</h3></div>'; return; }

  const isLikedPl = playlist.isLiked;
  const accentColor = playlist.accentColor || (playlist.tracks.length > 0 ? playlist.tracks[0].accentColor : null) || '#5038a0';

  const hero = el('div', 'detail-hero');
  hero.style.setProperty('--accent-color', accentColor + '88');
  hero.innerHTML = `<div class="detail-bg-gradient"></div>`;

  const header = el('div', 'detail-header');
  if (isLikedPl) {
    header.innerHTML = `
      <div class="detail-cover" style="background:linear-gradient(135deg,#450af5,#c4efd9);display:flex;align-items:center;justify-content:center;font-size:5rem;">♥</div>
      <div class="detail-info">
        <span class="detail-type">Playlist</span>
        <h1 class="detail-title">Liked Songs</h1>
        <div class="detail-meta"><b>You</b><span class="dot"></span>${playlist.tracks.length} songs</div>
      </div>`;
  } else {
    const coverHtml = playlist.tracks.length > 0
      ? `<img class="detail-cover" src="${playlist.tracks[0].cover}">`
      : `<div class="detail-cover" style="background:#282828;display:flex;align-items:center;justify-content:center;font-size:3rem;color:#727272;">♪</div>`;
    header.innerHTML = `
      ${coverHtml}
      <div class="detail-info">
        <span class="detail-type">Playlist</span>
        <h1 class="detail-title">${escapeHtml(playlist.title)}</h1>
        ${playlist.desc ? `<div class="detail-desc">${escapeHtml(playlist.desc)}</div>` : ''}
        <div class="detail-meta"><b>You</b><span class="dot"></span>${playlist.tracks.length} songs</div>
      </div>`;
  }
  hero.appendChild(header);

  if (playlist.tracks.length === 0) {
    hero.appendChild(buildDetailActionsEmpty());
    wrap.appendChild(hero);
    wrap.innerHTML += `<div class="empty-state">
      <svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13" stroke="currentColor" stroke-width="1.6" fill="none"/><circle cx="6" cy="18" r="3" stroke="currentColor" stroke-width="1.6" fill="none"/><circle cx="18" cy="16" r="3" stroke="currentColor" stroke-width="1.6" fill="none"/></svg>
      <h3>${isLikedPl ? 'Songs you like will appear here' : 'Let\'s find something for your playlist'}</h3>
      <p>${isLikedPl ? 'Tap the heart icon on any track.' : 'Search for songs and add them here.'}</p>
      <button class="empty-cta" id="emptyFindSongsBtn">Find songs</button>
    </div>`;
    document.getElementById('emptyFindSongsBtn')?.addEventListener('click', () => navigateTo('search', {}));
    return;
  }

  const actionsWrap = el('div', 'detail-actions-wrap');
  actionsWrap.style.setProperty('--accent-bg', hexToRgba(accentColor, 0.12));
  actionsWrap.appendChild(buildDetailActions(playlist.tracks, playlist.title || 'Liked Songs'));
  hero.appendChild(actionsWrap);
  wrap.appendChild(hero);
  wrap.appendChild(buildTrackTable(playlist.tracks, playlist.tracks, playlist.title || 'Liked Songs'));
}

function buildDetailActions(tracks, label) {
  const wrap = el('div', 'detail-actions');
  wrap.innerHTML = `
    <button class="play-all-btn" aria-label="Play">
      <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z" fill="currentColor"/></svg>
    </button>
    <button class="action-icon-btn" id="shuffleAllBtn" aria-label="Shuffle play">
      <svg viewBox="0 0 24 24"><path d="M3 6h3.5c1.3 0 2.5.6 3.2 1.7l5.6 8.6c.7 1.1 1.9 1.7 3.2 1.7H21M3 18h3.5c1.3 0 2.5-.6 3.2-1.7l1-1.5M14 6h3.5c1.3 0 2.5.6 3.2 1.7" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="M18 3l3 3-3 3M18 15l3 3-3 3" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    <button class="action-icon-btn" aria-label="More options" id="headerMoreBtn">
      <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="2" fill="currentColor"/><circle cx="12" cy="12" r="2" fill="currentColor"/><circle cx="19" cy="12" r="2" fill="currentColor"/></svg>
    </button>
  `;
  wrap.querySelector('.play-all-btn').addEventListener('click', () => {
    if (tracks.length) playTrack(tracks[0], tracks, label);
    else toast('Nothing to play');
  });
  wrap.querySelector('#shuffleAllBtn').addEventListener('click', () => {
    state.shuffle = true;
    document.getElementById('shuffleBtn').classList.add('active');
    const randomIdx = Math.floor(Math.random() * tracks.length);
    playTrack(tracks[randomIdx], tracks, label);
  });
  wrap.querySelector('#headerMoreBtn').addEventListener('click', e => {
    const rect = e.currentTarget.getBoundingClientRect();
    showCtxMenu([
      { label: 'Play', action: () => { if (tracks.length) playTrack(tracks[0], tracks, label); } },
      { label: 'Shuffle play', action: () => { state.shuffle = true; document.getElementById('shuffleBtn').classList.add('active'); const r = Math.floor(Math.random() * tracks.length); playTrack(tracks[r], tracks, label); } },
      'divider',
      { label: 'Add to queue', action: () => { tracks.forEach(t => state.queue.push(t)); renderQueuePanel(); toast('Added to queue'); } },
    ], rect.left, rect.bottom + 4);
  });
  return wrap;
}
function buildDetailActionsEmpty() {
  return el('div', 'detail-actions');
}

/* ---------- Library view ---------- */
function renderLibraryView(wrap) {
  const head = el('div', 'section-head');
  head.innerHTML = `<h2 class="section-title">Your Library</h2>`;
  wrap.appendChild(head);

  const items = [
    { id: 'pl-user-liked', title: 'Liked Songs', sub: `Playlist · ${getUserPlaylist('pl-user-liked').tracks.length} songs`, liked: true },
    ...state.userPlaylists.filter(p => !p.isLiked).map(p => ({ id: p.id, title: p.title, sub: `Playlist · ${p.tracks.length} songs`, cover: p.tracks[0] ? p.tracks[0].cover : null }))
  ];

  const grid = el('div', 'card-grid');
  items.forEach(item => {
    const card = el('div', 'card');
    const coverHtml = item.liked
      ? `<div class="card-img" style="background:linear-gradient(135deg,#450af5,#c4efd9);display:flex;align-items:center;justify-content:center;font-size:2.4rem;">♥</div>`
      : item.cover
        ? `<img class="card-img" src="${item.cover}">`
        : `<div class="card-img" style="background:#282828;display:flex;align-items:center;justify-content:center;font-size:2rem;color:#727272;">♪</div>`;
    card.innerHTML = `
      <div class="card-img-wrap">
        ${coverHtml}
        <button class="card-play" aria-label="Play"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z" fill="currentColor"/></svg></button>
      </div>
      <div class="card-title">${escapeHtml(item.title)}</div>
      <div class="card-sub">${escapeHtml(item.sub)}</div>
    `;
    card.addEventListener('click', e => { if (e.target.closest('.card-play')) return; navigateTo('playlist', { id: item.id }); });
    card.querySelector('.card-play').addEventListener('click', e => {
      e.stopPropagation();
      const pl = getUserPlaylist(item.id);
      if (pl && pl.tracks.length) playTrack(pl.tracks[0], pl.tracks, item.title);
      else toast('This playlist is empty');
    });
    grid.appendChild(card);
  });
  wrap.appendChild(grid);
}

/* ---------- Helpers ---------- */
function hexToRgba(hex, alpha) {
  const r = parseInt(hex.slice(1,3),16), g = parseInt(hex.slice(3,5),16), b = parseInt(hex.slice(5,7),16);
  return `rgba(${r},${g},${b},${alpha})`;
}

/* ============================================================
   EVENT WIRING / INIT
   ============================================================ */

function setupSeekBar() {
  const bar = document.getElementById('seekBar');
  let dragging = false;

  function setFromEvent(clientX) {
    const rect = bar.getBoundingClientRect();
    let pct = (clientX - rect.left) / rect.width;
    pct = Math.max(0, Math.min(1, pct));
    document.getElementById('seekFill').style.width = (pct * 100) + '%';
    document.getElementById('seekHandle').style.left = (pct * 100) + '%';
    if (state.currentTrack) document.getElementById('currentTime').textContent = fmtTime(pct * state.currentTrack.duration);
    return pct;
  }

  bar.addEventListener('pointerdown', e => {
    if (!state.currentTrack) return;
    dragging = true; bar.classList.add('dragging');
    setFromEvent(e.clientX); bar.setPointerCapture(e.pointerId);
  });
  bar.addEventListener('pointermove', e => { if (dragging) setFromEvent(e.clientX); });
  bar.addEventListener('pointerup', e => {
    if (!dragging) return;
    dragging = false; bar.classList.remove('dragging');
    const pct = setFromEvent(e.clientX);
    if (state.currentTrack) AudioEngine.seek(pct * state.currentTrack.duration);
  });
  bar.addEventListener('click', e => {
    if (!state.currentTrack) return;
    const pct = setFromEvent(e.clientX);
    AudioEngine.seek(pct * state.currentTrack.duration);
  });
}

function setupVolumeBar() {
  const bar = document.getElementById('volBar');
  let dragging = false;

  function applyVol(pct) {
    pct = Math.max(0, Math.min(1, pct));
    state.volume = pct;
    state.muted = pct === 0;
    document.getElementById('volFill').style.width = (pct * 100) + '%';
    document.getElementById('volHandle').style.left = (pct * 100) + '%';
    AudioEngine.setVolume(state.muted ? 0 : state.volume);
    updateVolIcon();
  }

  function setFromEvent(clientX) {
    const rect = bar.getBoundingClientRect();
    applyVol((clientX - rect.left) / rect.width);
  }

  bar.addEventListener('pointerdown', e => { dragging = true; bar.classList.add('dragging'); setFromEvent(e.clientX); bar.setPointerCapture(e.pointerId); });
  bar.addEventListener('pointermove', e => { if (dragging) setFromEvent(e.clientX); });
  bar.addEventListener('pointerup', () => { dragging = false; bar.classList.remove('dragging'); });
  bar.addEventListener('click', e => setFromEvent(e.clientX));
  applyVol(state.volume);
}

function updateVolIcon() {
  const icon = document.getElementById('volIcon');
  if (state.muted || state.volume === 0) {
    icon.innerHTML = `<path d="M4 9v6h4l5 5V4L8 9H4z" fill="currentColor"/><path d="M18 9l-5 5M13 9l5 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`;
  } else if (state.volume < 0.5) {
    icon.innerHTML = `<path d="M4 9v6h4l5 5V4L8 9H4z" fill="currentColor"/>`;
  } else {
    icon.innerHTML = `<path d="M4 9v6h4l5 5V4L8 9H4z" fill="currentColor"/><path d="M16 9a4 4 0 0 1 0 6" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round"/>`;
  }
}

function setupMuteToggle() {
  document.getElementById('muteBtn').addEventListener('click', () => {
    state.muted = !state.muted;
    AudioEngine.setVolume(state.muted ? 0 : state.volume);
    document.getElementById('volFill').style.width = (state.muted ? 0 : state.volume * 100) + '%';
    document.getElementById('volHandle').style.left = (state.muted ? 0 : state.volume * 100) + '%';
    updateVolIcon();
  });
}

function openSidebarMobile() {
  document.getElementById('sidebar').classList.add('open');
  document.getElementById('sidebarScrim').classList.add('show');
}
function closeSidebarMobile() {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarScrim').classList.remove('show');
}

function setupModal() {
  const overlay = el('div', 'modal-overlay');
  overlay.innerHTML = `
    <div class="modal">
      <h2>Create playlist</h2>
      <input type="text" id="playlistNameInput" placeholder="My Playlist #${state.userPlaylists.length}" maxlength="60">
      <div class="modal-desc">Give your playlist a name. You can change this anytime.</div>
      <div class="modal-actions">
        <button class="modal-btn cancel" id="modalCancel">Cancel</button>
        <button class="modal-btn confirm" id="modalConfirm">Create</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  function close() { overlay.classList.remove('open'); }
  function open() {
    document.getElementById('playlistNameInput').value = '';
    document.getElementById('playlistNameInput').placeholder = `My Playlist #${state.userPlaylists.length}`;
    overlay.classList.add('open');
    setTimeout(() => document.getElementById('playlistNameInput').focus(), 50);
  }
  document.getElementById('createPlaylistBtn').addEventListener('click', open);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  document.getElementById('modalCancel').addEventListener('click', close);
  document.getElementById('modalConfirm').addEventListener('click', () => {
    const input = document.getElementById('playlistNameInput');
    const name = input.value.trim() || input.placeholder;
    const newPl = { id: 'pl-user-' + Date.now(), title: name, tracks: [], desc: '', accentColor: '#1db954' };
    state.userPlaylists.push(newPl);
    renderSidebarPlaylists();
    close();
    toast(`Created "${name}"`);
    navigateTo('playlist', { id: newPl.id });
  });
  document.getElementById('playlistNameInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('modalConfirm').click();
  });
}

function showShortcutsModal() {
  const overlay = document.createElement('div');
  overlay.className = 'shortcuts-overlay';
  overlay.innerHTML = `
    <div class="shortcuts-modal">
      <h2>Keyboard shortcuts</h2>
      <div class="shortcut-row"><span class="shortcut-key"><kbd>Space</kbd></span><span class="shortcut-desc">Play / Pause</span></div>
      <div class="shortcut-row"><span class="shortcut-key"><kbd>Shift</kbd><kbd>→</kbd></span><span class="shortcut-desc">Next track</span></div>
      <div class="shortcut-row"><span class="shortcut-key"><kbd>Shift</kbd><kbd>←</kbd></span><span class="shortcut-desc">Previous track</span></div>
      <div class="shortcut-row"><span class="shortcut-key"><kbd>L</kbd></span><span class="shortcut-desc">Like / Unlike current track</span></div>
      <div class="shortcut-row"><span class="shortcut-key"><kbd>S</kbd></span><span class="shortcut-desc">Toggle shuffle</span></div>
      <div class="shortcut-row"><span class="shortcut-key"><kbd>?</kbd></span><span class="shortcut-desc">Show shortcuts</span></div>
    </div>`;
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);
}

function setupKeyboardShortcuts() {
  document.addEventListener('keydown', e => {
    const tag = document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (e.key === 'Escape') document.activeElement.blur();
      return;
    }
    if (e.code === 'Space') { e.preventDefault(); togglePlayPause(); }
    else if (e.key === 'ArrowRight' && e.shiftKey) { goNext(false); }
    else if (e.key === 'ArrowLeft' && e.shiftKey) { goPrev(); }
    else if (e.key.toLowerCase() === 'l' && state.currentTrack) { toggleLike(state.currentTrack.id); }
    else if (e.key.toLowerCase() === 's') { toggleShuffle(); }
    else if (e.key === '?') { showShortcutsModal(); }
    else if (e.key === 'Escape') { hideCtxMenu(); hideNowPlayingOverlay(); }
  });
}

function init() {
  renderSidebarPlaylists();
  renderPlayerBar();
  renderQueuePanel();
  navigateTo('home', {}, true);

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.view, {}));
  });

  document.getElementById('menuToggle').addEventListener('click', openSidebarMobile);
  document.getElementById('sidebarScrim').addEventListener('click', closeSidebarMobile);
  document.getElementById('topSearchToggle').addEventListener('click', () => {
    navigateTo('search', {});
    setTimeout(() => document.getElementById('searchInput').focus(), 100);
  });

  document.getElementById('likedSongsBtn').addEventListener('click', () => navigateTo('playlist', { id: 'pl-user-liked' }));
  document.getElementById('aboutBtn').addEventListener('click', () => showShortcutsModal());
  document.getElementById('upgradeBtn').addEventListener('click', () => toast('This is a demo — no premium plans here!'));
  document.getElementById('bellBtn').addEventListener('click', () => toast('No new notifications'));
  document.getElementById('userChip').addEventListener('click', e => {
    const rect = e.currentTarget.getBoundingClientRect();
    showCtxMenu([
      { type: 'label', label: 'Account' },
      { label: 'Profile', action: () => toast('Profile page not available in this demo') },
      { label: 'Settings', action: () => toast('Settings not available in this demo') },
      'divider',
      { label: 'Keyboard shortcuts', action: showShortcutsModal },
      'divider',
      { label: 'Log out', action: () => toast('You are the demo user — can\'t log out!') },
    ], rect.left, rect.bottom + 4);
  });

  // Search
  const searchInput = document.getElementById('searchInput');
  searchInput.addEventListener('input', e => onSearchInput(e.target.value));
  searchInput.addEventListener('focus', () => { if (state.view !== 'search') navigateTo('search', {}); });
  document.getElementById('clearSearch').addEventListener('click', () => {
    searchInput.value = '';
    onSearchInput('');
    searchInput.focus();
  });

  // Genre pills
  const genrePills = document.getElementById('genrePills');
  GENRES.forEach((g, i) => {
    const pill = el('button', 'genre-pill', g);
    pill.addEventListener('click', () => {
      document.querySelectorAll('.genre-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      searchInput.value = g;
      onSearchInput(g);
    });
    genrePills.appendChild(pill);
  });

  // Nav back/forward
  document.getElementById('navBack').addEventListener('click', navBack);
  document.getElementById('navForward').addEventListener('click', navForward);

  // Header scroll shadow
  const mainEl = document.getElementById('mainView');
  const header = document.getElementById('mainHeader');
  mainEl.addEventListener('scroll', () => {
    header.classList.toggle('scrolled', mainEl.scrollTop > 4);
  });

  // Player controls
  document.getElementById('playBtn').addEventListener('click', togglePlayPause);
  document.getElementById('nextBtn').addEventListener('click', () => goNext(false));
  document.getElementById('prevBtn').addEventListener('click', goPrev);
  document.getElementById('shuffleBtn').addEventListener('click', toggleShuffle);
  document.getElementById('repeatBtn').addEventListener('click', cycleRepeat);
  document.getElementById('playerLike').addEventListener('click', () => {
    if (state.currentTrack) toggleLike(state.currentTrack.id);
  });

  // Player art click -> Now Playing overlay
  document.getElementById('playerArt').addEventListener('click', () => {
    if (state.currentTrack) showNowPlayingOverlay();
  });

  // Player title/artist clicks
  document.getElementById('playerTitle').addEventListener('click', () => {
    if (state.currentTrack) navigateTo('album', { id: state.currentTrack.albumId });
  });
  document.getElementById('playerArtist').addEventListener('click', () => {
    if (state.currentTrack) navigateTo('artist', { id: state.currentTrack.artistId });
  });

  // Queue panel
  document.getElementById('queueToggle').addEventListener('click', () => {
    document.getElementById('queuePanel').classList.toggle('open');
  });
  document.getElementById('closeQueue').addEventListener('click', () => {
    document.getElementById('queuePanel').classList.remove('open');
  });

  setupSeekBar();
  setupVolumeBar();
  setupMuteToggle();
  setupModal();
  setupKeyboardShortcuts();

  // Global context menu dismiss
  document.addEventListener('click', e => {
    if (_ctxMenu && !_ctxMenu.contains(e.target)) hideCtxMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') hideCtxMenu();
  });

  // Mobile player bar tap -> Now Playing
  document.querySelector('.player-bar').addEventListener('click', e => {
    if (window.innerWidth <= 640 && state.currentTrack) {
      if (!e.target.closest('.player-art') && !e.target.closest('.like-btn') && !e.target.closest('.icon-btn')) {
        showNowPlayingOverlay();
      }
    }
  });
}

document.addEventListener('DOMContentLoaded', init);
