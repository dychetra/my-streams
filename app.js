/* My Streams: a personal audio stream player that runs as an iPhone home-screen app.
   Plain JavaScript, no build step. Each numbered section explains what it does. */

// ---------- 1. Page elements and settings ----------
const $ = (id) => document.getElementById(id);
const audio = $('audio');
const listEl = $('list');

const STORE_KEY = 'myStreams.list.v1';   // where your edited list is saved on the phone
const LAST_KEY = 'myStreams.last.v1';    // the stream you played last
// hls.js is only downloaded on browsers without built-in HLS (desktop Chrome/Edge).
// iPhone Safari plays .m3u8 natively, so the phone never needs it.
const HLS_JS_URL = 'https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js';
const MAX_RETRIES = 8;        // reconnect attempts before giving up
const STALE_AFTER_MS = 30000; // after a pause this long, reconnect so you hear "live", not old audio

// ---------- 2. App state ----------
let streams = [];        // [{ name, url, artwork }]
let current = -1;        // index of the selected stream
let wantPlaying = false; // what YOU asked for (the audio element may disagree while it buffers)
let switching = false;   // true while we are loading a new source (ignore its side-effects)
let hls = null;          // hls.js instance, desktop only
let retryCount = 0;
let retryTimer = null;
let stallTimer = null;
let pausedAt = 0;
let yt = null;           // YouTube player, while a YouTube item is open
let ytApiPromise = null; // YouTube's player script, loaded the first time it is needed
let ytNow = null;        // { id, title } of the video YouTube is showing right now
                         // (can differ from the list item if you tapped a suggested video)

// "Play now" items are not in your list. While one plays, `current` is TEMP
// and the item lives in tempItem. cur() returns whatever is selected either way.
const TEMP = -2;
let tempItem = null;
const cur = () => (current === TEMP ? tempItem : streams[current]);

// ---------- 3. Load and save the stream list ----------
// Your edits live on the phone (localStorage). If you have never edited,
// the default list comes from streams.json on the server.
async function loadStreams() {
  const saved = localStorage.getItem(STORE_KEY);
  if (saved) {
    try { streams = cleanList(JSON.parse(saved)); return; } catch { /* fall through to defaults */ }
  }
  try {
    const res = await fetch('streams.json', { cache: 'no-store' });
    streams = cleanList(await res.json());
  } catch {
    streams = [];
  }
}

function saveStreams() {
  localStorage.setItem(STORE_KEY, JSON.stringify(streams));
}

// Keeps only well-formed entries, whether from the default file or a restored backup.
function cleanList(data) {
  if (!Array.isArray(data)) throw new Error('The file must contain a list of streams.');
  return data
    .filter((s) => s && typeof s.url === 'string' && s.url.trim())
    .map((s) => ({
      name: String(s.name || s.url).trim().slice(0, 80),
      url: s.url.trim(),
      artwork: typeof s.artwork === 'string' ? s.artwork.trim() : '',
      ...(s.web === true ? { web: true } : {}), // website shortcut (opens in Safari)
    }));
}

// ---------- 4. Draw the screen ----------
function streamType(url) {
  const t = youTubeTarget(url);
  if (t) return t.list ? 'YouTube playlist' : 'YouTube video';
  if (isYouTubeHost(url)) return 'YouTube page, not playable';
  const path = url.toLowerCase().split('?')[0];
  if (path.endsWith('.m3u8')) return 'HLS';
  if (path.endsWith('.mp3')) return 'MP3';
  if (path.endsWith('.aac') || path.endsWith('.m4a')) return 'AAC';
  return 'Stream';
}

function render() {
  // The list: one row per stream, plus an Edit button.
  // textContent (not innerHTML) so a stream name can never inject code.
  listEl.replaceChildren();
  $('empty').hidden = streams.length > 0;
  streams.forEach((s, i) => {
    const li = document.createElement('li');
    if (i === current) li.className = 'active';

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'row';
    row.addEventListener('click', () => (i === current && wantPlaying ? pause() : playStream(i)));
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = s.name;
    const kind = document.createElement('span');
    kind.className = 'kind';
    kind.textContent = s.web
      ? 'Website · opens in Safari'
      : streamType(s.url) + (i === current && wantPlaying ? ' · playing' : '');
    row.append(name, kind);

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'edit';
    edit.textContent = 'Edit';
    edit.addEventListener('click', () => openEditor(i));

    li.append(row, edit);
    listEl.append(li);
  });

  // The player bar. For YouTube, show the video actually on screen.
  const s = cur();
  $('npTitle').textContent = (yt && ytNow && ytNow.title) || (s ? s.name : 'Nothing playing');
  const art = (yt && ytNow ? thumbFor(ytNow.id) : artworkFor(s)) || 'icons/icon-192.png';
  if ($('npArt').getAttribute('src') !== art) $('npArt').setAttribute('src', art);
  $('btnPlay').innerHTML = wantPlaying ? '&#10074;&#10074;' : '&#9654;&#xFE0E;';

  // Tell iOS (lock screen, CarPlay Now Playing) whether we are playing.
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = wantPlaying ? 'playing' : 'paused';
}

function setStatus(text) { $('npStatus').textContent = text; }

// Picture for a stream: your own picture if set, else the YouTube thumbnail, else none.
function artworkFor(s) {
  if (!s) return '';
  if (s.artwork) return s.artwork;
  return thumbFor(youTubeId(s.url));
}
const thumbFor = (id) => (id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : '');

// ---------- 5. Connect the audio element to a stream ----------
const isHls = (url) => /\.m3u8(\?|$)/i.test(url);
const hasNativeHls = () => audio.canPlayType('application/vnd.apple.mpegurl') !== '';

function loadHlsJs() {
  if (window.Hls) return Promise.resolve();
  return new Promise((ok, fail) => {
    const tag = document.createElement('script');
    tag.src = HLS_JS_URL;
    tag.onload = ok;
    tag.onerror = () => fail(new Error('Could not load the HLS helper'));
    document.head.append(tag);
  });
}

// Returns null when ready at once (MP3/AAC, or HLS on iPhone), so play() runs straight
// from the tap. iOS only allows audio to start from a tap. Returns a Promise only
// when the desktop HLS helper has to download first.
// Disconnects the audio element from whatever it was playing.
function releaseAudio() {
  switching = true;
  clearTimers();
  if (hls) { hls.destroy(); hls = null; }
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
}

function attachSource(url) {
  releaseAudio();

  if (isHls(url) && !hasNativeHls()) {
    return loadHlsJs().then(() => {
      if (!window.Hls.isSupported()) throw new Error('This browser cannot play HLS');
      hls = new window.Hls({ liveDurationInfinity: true });
      hls.on(window.Hls.Events.ERROR, (_e, data) => { if (data.fatal) scheduleReconnect('Stream error'); });
      hls.loadSource(url);
      hls.attachMedia(audio);
    });
  }
  audio.src = url;
  return null;
}

// ---------- 6. Play, pause, stop, next, previous ----------
// Play an item from your list.
function playStream(i) {
  if (!streams[i]) return;
  if (streams[i].web) { openWebsite(streams[i]); return; }
  current = i;
  tempItem = null;
  localStorage.setItem(LAST_KEY, String(i));
  startCurrent();
}

// Website shortcut: open the page in Safari (for channels that only play on their own site).
// Pauses our own audio/video first so the two do not play over each other.
function openWebsite(s) {
  if (wantPlaying) pause();
  window.open(s.url, '_blank', 'noopener');
  setStatus(`Opened “${s.name}” in Safari`);
}

// "Play now": play a link without adding it to your list.
// knownTitle is passed when we already have it (from search results).
function playNow(url, knownTitle) {
  tempItem = { name: knownTitle || 'Loading…', url, artwork: '' };
  current = TEMP;
  startCurrent();
  if (knownTitle) return;
  // Fill in the real title when YouTube tells us (only if this is still playing).
  const item = tempItem;
  fetchYouTubeTitle(url).then((title) => {
    if (tempItem === item) { item.name = title || url; render(); updateMediaSession(); }
  });
}

// Start whatever cur() is: YouTube in the video panel, everything else as audio.
async function startCurrent() {
  const url = cur().url;
  wantPlaying = true;
  retryCount = 0;
  setStatus('Connecting…');
  render();
  updateMediaSession();

  const target = youTubeTarget(url);
  if (target) {
    releaseAudio();
    openYouTube(target);
    return;
  }
  closeYouTube();
  // A YouTube page that is not a video (home page, channel, search) cannot play.
  if (isYouTubeHost(url)) {
    releaseAudio();
    wantPlaying = false;
    setStatus(NOT_A_VIDEO);
    render();
    return;
  }
  try {
    const wait = attachSource(url);
    if (wait) await wait;
    await audio.play();
  } catch (err) {
    handlePlayError(err);
  }
}

function pause() {
  if (yt) { yt.pauseVideo(); return; } // YouTube reports back through onYouTubeState
  wantPlaying = false;
  clearTimers();
  audio.pause();
  pausedAt = Date.now();
  setStatus('Paused');
  render();
}

async function resume() {
  if (!cur()) { if (streams.length) playStream(0); return; }
  if (isYouTubeHost(cur().url)) {
    if (yt) yt.playVideo(); else startCurrent();
    return;
  }
  // A live stream that sat paused has old audio in its buffer: reconnect to get "now".
  const nothingLoaded = !audio.getAttribute('src') && !hls;
  if (nothingLoaded || Date.now() - pausedAt > STALE_AFTER_MS) { startCurrent(); return; }
  wantPlaying = true;
  retryCount = 0;
  render();
  try { await audio.play(); } catch (err) { handlePlayError(err); }
}

function stop() {
  wantPlaying = false;
  closeYouTube();
  releaseAudio();
  setStatus('Stopped');
  render();
}

const togglePlay = () => (wantPlaying ? pause() : resume());
// Next / previous move through your list but SKIP website shortcuts, so the
// steering-wheel buttons never suddenly open Safari while you drive.
// From a "Play now" item, next starts at the top of the list and previous at the bottom.
function stepTo(dir) {
  const n = streams.length;
  let i = current < 0 ? (dir > 0 ? -1 : n) : current;
  for (let k = 0; k < n; k++) {
    i = (i + dir + n) % n;
    if (!streams[i].web) { playStream(i); return; }
  }
}
const next = () => stepTo(1);
const prev = () => stepTo(-1);

function handlePlayError(err) {
  if (err && err.name === 'AbortError') return; // a newer stream replaced this one: harmless
  if (err && err.name === 'NotAllowedError') {
    // iOS refused to start audio without a tap (e.g. after a long interruption).
    wantPlaying = false;
    setStatus('Tap ▶ to start');
    render();
    return;
  }
  scheduleReconnect((err && err.message) || 'Could not start');
}

// ---------- 7. Keep the stream alive: reconnect on drops ----------
// Waits 1, 2, 4, 8, 16, then 30 seconds between tries, so a tunnel or dead zone
// does not hammer the server, and stops after MAX_RETRIES.
function scheduleReconnect(reason) {
  if (!wantPlaying || !cur() || retryTimer || yt) return;
  clearTimeout(stallTimer); stallTimer = null;
  if (retryCount >= MAX_RETRIES) {
    wantPlaying = false;
    setStatus(`${reason}. Gave up after ${MAX_RETRIES} tries. Tap ▶ to try again.`);
    render();
    return;
  }
  const delay = Math.min(30, 2 ** retryCount) * 1000;
  retryCount++;
  setStatus(`${reason}. Retrying in ${delay / 1000}s (${retryCount}/${MAX_RETRIES})`);
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    try {
      const wait = attachSource(cur().url);
      if (wait) await wait;
      await audio.play();
    } catch (err) {
      handlePlayError(err);
    }
  }, delay);
}

// If buffering lasts more than 15 seconds, treat the connection as dead and reconnect.
function armStallWatchdog() {
  if (stallTimer) return;
  stallTimer = setTimeout(() => {
    stallTimer = null;
    if (wantPlaying && audio.readyState < 3) scheduleReconnect('Signal lost');
  }, 15000);
}

function clearTimers() {
  clearTimeout(retryTimer); retryTimer = null;
  clearTimeout(stallTimer); stallTimer = null;
}

// ---------- 8. Listen to what the audio element reports ----------
audio.addEventListener('playing', () => {
  switching = false;
  clearTimers();
  retryCount = 0;
  setStatus('Live');
  render();
});
audio.addEventListener('waiting', () => { if (wantPlaying) { setStatus('Buffering…'); armStallWatchdog(); } });
audio.addEventListener('stalled', () => { if (wantPlaying) armStallWatchdog(); });
audio.addEventListener('error', () => {
  if (!audio.getAttribute('src')) return; // we cleared the source on purpose
  switching = false;
  scheduleReconnect('Stream error');
});
audio.addEventListener('ended', () => scheduleReconnect('Stream ended')); // live streams should not end
audio.addEventListener('pause', () => {
  // A pause we did not ask for = phone call, Siri, another app's audio,
  // or headphones/Bluetooth disconnected. Show it, and let ▶ (or the steering wheel) resume.
  // Browsers also fire "pause" after a stream error; that case is handled by the reconnect logic.
  if (switching || !wantPlaying || audio.error || retryTimer) return;
  wantPlaying = false;
  pausedAt = Date.now();
  clearTimers();
  setStatus('Paused (interrupted)');
  render();
});

// ---------- 9. YouTube videos (official embedded player) ----------
// Uses YouTube's own player, the way YouTube allows other apps to show its videos.
// Limits set by YouTube and Apple: video plays only while this app is on screen
// (it stops when the phone locks), and CarPlay never shows video.

// Finds the 11-character video ID in the usual YouTube link formats:
// youtube.com/watch?v=ID, youtu.be/ID, youtube.com/live/ID, /shorts/ID, /embed/ID
function youTubeId(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(live|shorts|embed)\/([^/?]+)/);
      if (m) id = m[2];
    }
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

// Is this any YouTube address at all (even one we cannot play)?
function isYouTubeHost(url) {
  try {
    const host = new URL(url).hostname.replace(/^(www|m|music)\./, '');
    return ['youtube.com', 'youtu.be', 'youtube-nocookie.com'].includes(host);
  } catch { return false; }
}

// What to play for a YouTube link: one video ({ videoId }) or a playlist ({ list }).
// Returns null for YouTube pages that are neither (home page, channel, search).
function youTubeTarget(url) {
  const videoId = youTubeId(url);
  if (videoId) return { videoId };
  if (!isYouTubeHost(url)) return null;
  const list = new URL(url).searchParams.get('list');
  return list && /^[\w-]{10,}$/.test(list) ? { list } : null;
}
const sameTarget = (a, b) => !!a && !!b && a.videoId === b.videoId && a.list === b.list;

const NOT_A_VIDEO = 'This is a YouTube page, not a video. In the YouTube app open the video, tap Share → Copy link, and paste that link.';

function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (!ytApiPromise) {
    ytApiPromise = new Promise((ok, fail) => {
      window.onYouTubeIframeAPIReady = ok; // YouTube's script calls this when ready
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.onerror = () => { ytApiPromise = null; fail(new Error('Could not reach YouTube')); };
      document.head.append(tag);
    });
  }
  return ytApiPromise;
}

async function openYouTube(target) {
  $('videoBox').hidden = false;
  setStatus('Loading YouTube…');
  try {
    await loadYouTubeApi();
  } catch (err) {
    wantPlaying = false;
    setStatus(err.message);
    render();
    return;
  }
  // You may have tapped something else while YouTube was loading.
  if (!sameTarget(youTubeTarget((cur() || {}).url || ''), target)) return;

  // Player already open: just switch what it plays.
  if (yt) {
    if (target.list) yt.loadPlaylist({ listType: 'playlist', list: target.list });
    else yt.loadVideoById(target.videoId);
    return;
  }
  // rel: 1 = show suggested videos from any channel at the end; tapping one plays it here.
  const playerVars = { playsinline: 1, autoplay: 1, rel: 1 };
  if (target.list) { playerVars.listType = 'playlist'; playerVars.list = target.list; }
  yt = new window.YT.Player('ytPlayer', {
    width: '100%',
    height: '100%',
    videoId: target.videoId, // undefined for a playlist, which YouTube then starts from the top
    playerVars,
    events: { onStateChange: onYouTubeState, onError: onYouTubeError },
  });
}

function closeYouTube() {
  if (yt) { yt.destroy(); yt = null; } // destroy() puts the empty placeholder back
  ytNow = null;
  $('videoBox').hidden = true;
}

// Reads which video YouTube is showing (it changes if you tap a suggested video).
function refreshYtNow() {
  const d = yt && yt.getVideoData ? yt.getVideoData() : null;
  if (!d || !d.video_id) return;
  if (!ytNow || ytNow.id !== d.video_id || (d.title && ytNow.title !== d.title)) {
    ytNow = { id: d.video_id, title: d.title || '' };
    updateMediaSession();
  }
  const saved = streams.some((s) => youTubeId(s.url) === ytNow.id);
  $('btnSaveVideo').textContent = saved ? 'Saved ✓' : 'Save to my list';
  $('btnSaveVideo').disabled = saved;
}

// "Save to my list": keeps the video on screen right now.
function saveCurrentVideo() {
  refreshYtNow();
  if (!ytNow) return;
  if (streams.some((s) => youTubeId(s.url) === ytNow.id)) return;
  streams.push({ name: (ytNow.title || 'YouTube video').slice(0, 80), url: `https://youtu.be/${ytNow.id}`, artwork: '' });
  saveStreams();
  // If it was a "Play now" video, it now becomes the selected list item.
  if (current === TEMP && youTubeId(tempItem.url) === ytNow.id) {
    current = streams.length - 1;
    tempItem = null;
    localStorage.setItem(LAST_KEY, String(current));
  }
  refreshYtNow();
  render();
}

// YouTube tells us what its player is doing; mirror it in our player bar.
function onYouTubeState(e) {
  const S = window.YT.PlayerState;
  refreshYtNow();
  if (e.data === S.PLAYING) { wantPlaying = true; setStatus('Playing (YouTube, keep the app open)'); }
  else if (e.data === S.PAUSED) { wantPlaying = false; setStatus('Paused'); }
  else if (e.data === S.BUFFERING) { setStatus('Buffering…'); }
  else if (e.data === S.ENDED) { wantPlaying = false; setStatus('Video ended'); }
  else if (e.data === S.CUED || e.data === -1) { setStatus('Tap ▶ on the video to start'); }
  render();
}

function onYouTubeError(e) {
  const reasons = {
    2: 'This YouTube link is not valid.',
    5: 'YouTube could not play this video here.',
    100: 'Video not found, or it is private.',
    101: 'The owner does not allow this video to play outside YouTube.',
    150: 'The owner does not allow this video to play outside YouTube.',
  };
  wantPlaying = false;
  setStatus(reasons[e.data] || `YouTube error ${e.data}`);
  render();
}

// ---------- 10. Lock screen, CarPlay Now Playing and steering-wheel buttons ----------
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const s = cur();
  if (!s) return;
  const pic = (yt && ytNow && thumbFor(ytNow.id)) || artworkFor(s);
  const art = pic
    ? { src: pic }
    : { src: new URL('icons/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' };
  navigator.mediaSession.metadata = new MediaMetadata({
    title: (yt && ytNow && ytNow.title) || s.name,
    artist: 'Live stream',
    album: 'My Streams',
    artwork: [art],
  });
}

function setupMediaKeys() {
  if (!('mediaSession' in navigator)) return;
  const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* not supported */ } };
  set('play', () => resume());
  set('pause', () => pause());
  set('stop', () => stop());
  // Next/previous = switch station. Setting these also makes iOS show skip
  // buttons instead of "jump 15 seconds", which make no sense on a live stream.
  set('nexttrack', () => next());
  set('previoustrack', () => prev());
  set('seekbackward', null);
  set('seekforward', null);
  set('seekto', null);
}

// ---------- 11. Add / edit / delete a stream ----------
let editingIndex = -1;

function openEditor(i) {
  editingIndex = i;
  const s = streams[i] || { name: '', url: '', artwork: '' };
  $('editTitle').textContent = i < 0 ? 'Add stream' : 'Edit stream';
  $('fName').value = s.name;
  $('fUrl').value = s.url;
  $('fArt').value = s.artwork || '';
  $('fWeb').checked = !!s.web;
  $('fWarn').textContent = '';
  $('btnDelete').hidden = i < 0;
  $('dlgEdit').showModal();
}

// The iPhone blocks http:// audio inside an https:// app, so only https is accepted
// for streams. Website shortcuts open in Safari, so any web page is fine for them.
function checkUrl(text, optional, web) {
  if (!text) return optional ? '' : 'Enter the stream address.';
  let u;
  try { u = new URL(text); } catch { return 'That is not a valid web address.'; }
  if (web) return /^https?:$/.test(u.protocol) ? '' : 'The address must start with https://';
  if (u.protocol === 'http:') return 'Use the https:// version of this address. The iPhone blocks http:// audio inside this app.';
  if (u.protocol !== 'https:') return 'The address must start with https://';
  if (!optional && isYouTubeHost(text) && !youTubeTarget(text)) return NOT_A_VIDEO + ' Or tick "Website shortcut" to open it in Safari.';
  return '';
}

// Adds https:// when you type just "example.com/…"
function withScheme(text) {
  return text && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? 'https://' + text : text;
}

$('formEdit').addEventListener('submit', (e) => {
  const action = e.submitter && e.submitter.value;
  if (action === 'cancel') return;

  if (action === 'delete') {
    if (!confirm(`Delete "${streams[editingIndex].name}"?`)) { e.preventDefault(); return; }
    deleteStream(editingIndex);
    return;
  }

  const name = $('fName').value.trim();
  const url = withScheme($('fUrl').value.trim());
  const artwork = withScheme($('fArt').value.trim());
  const web = $('fWeb').checked;
  const problem = checkUrl(url, false, web) || checkUrl(artwork, true);
  if (problem) { e.preventDefault(); $('fWarn').textContent = problem; return; }

  const item = { name: (name || url).slice(0, 80), url, artwork };
  if (web) item.web = true;
  if (editingIndex < 0) streams.push(item);
  else streams[editingIndex] = item;
  saveStreams();
  if (editingIndex === current) updateMediaSession();
  render();
});

// "Paste link": reads the link you copied in YouTube. iPhone shows a small
// "Paste" bubble first, which you tap to allow it.
$('btnPaste').addEventListener('click', async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) { $('fWarn').textContent = 'Nothing copied yet. In YouTube tap Share → Copy link first.'; return; }
    $('fUrl').value = text;
    linkChanged();
  } catch {
    // Clipboard blocked: fall back to normal pasting.
    $('fUrl').focus();
    $('fWarn').textContent = 'Tap and hold the address box, then choose Paste.';
  }
});
$('fUrl').addEventListener('change', linkChanged);
$('fUrl').addEventListener('paste', () => setTimeout(linkChanged, 0));

// When a YouTube link is entered: check it, and fill in the video's title as the name.
async function linkChanged() {
  const url = withScheme($('fUrl').value.trim());
  $('fWarn').textContent = checkUrl(url, false, $('fWeb').checked);
  if ($('fWeb').checked || !youTubeTarget(url) || $('fName').value.trim()) return;
  const title = await fetchYouTubeTitle(url);
  if (title && !$('fName').value.trim()) $('fName').value = title;
}

// YouTube's public "oEmbed" service returns a video's title without needing a key.
// Returns '' if it cannot (not YouTube, offline, private video).
async function fetchYouTubeTitle(url) {
  if (!youTubeTarget(url)) return '';
  try {
    const res = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(url));
    if (!res.ok) return '';
    const info = await res.json();
    return info.title ? String(info.title).slice(0, 80) : '';
  } catch { return ''; }
}

// ---------- Top box: search YouTube, or play a pasted link ----------
function showQuickWarn(text) { $('qWarn').textContent = text; $('qWarn').hidden = !text; }

// A link has no spaces and looks like "something.xx/…" (or starts with http).
const looksLikeLink = (t) => /^https?:\/\//i.test(t) || (!/\s/.test(t) && /^[\w-]+(\.[\w-]+)+(\/|$)/.test(t));

function quickGo() {
  const text = $('qUrl').value.trim();
  showQuickWarn('');
  if (!text) return;
  $('qUrl').blur(); // hide the keyboard so you can see the screen
  if (!looksLikeLink(text)) { searchYouTube(text, false); return; }
  const url = withScheme(text);
  const problem = checkUrl(url, false);
  if (problem) { showQuickWarn(problem); return; }
  $('qUrl').value = '';
  playNow(url);
}
$('quickForm').addEventListener('submit', (e) => { e.preventDefault(); quickGo(); });
$('qPaste').addEventListener('click', async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) { showQuickWarn('Nothing copied yet. In YouTube tap Share → Copy link first.'); return; }
    $('qUrl').value = text;
    quickGo(); // paste and go in one tap
  } catch {
    $('qUrl').focus();
    showQuickWarn('Tap and hold the box, choose Paste, then tap Go.');
  }
});
// Ticking "Live now only" repeats the last search with the filter.
$('qLive').addEventListener('change', () => { if (search.q) searchYouTube(search.q, false); });

// ---------- YouTube search (YouTube Data API v3, needs your own free key) ----------
// Each search uses 100 of the key's 10,000 free daily units, so about 100 searches a day.
const YT_KEY_STORE = 'myStreams.ytKey.v1';
let search = { q: '', next: '', run: 0 }; // run = counter, so an old slow search cannot overwrite a newer one

// YouTube sends titles with HTML codes (&#39; for '); turn them back into plain text.
const plainText = (t) => new DOMParser().parseFromString(t || '', 'text/html').documentElement.textContent;

function resultsMessage(text) {
  const li = document.createElement('li');
  const span = document.createElement('span');
  span.className = 'msg';
  span.textContent = text;
  li.append(span);
  $('resultsList').append(li);
}

async function searchYouTube(q, more) {
  $('results').hidden = false;
  $('btnMore').hidden = true;
  if (!more) { $('resultsList').replaceChildren(); search = { q, next: '', run: search.run + 1 }; }
  const run = search.run;

  const key = localStorage.getItem(YT_KEY_STORE);
  if (!key) {
    $('resultsTitle').textContent = 'Search is not set up yet';
    resultsMessage('Search needs your free YouTube key. Tap ••• (top right) → YouTube search key. Steps are in the guide.');
    return;
  }

  $('resultsTitle').textContent = `Searching “${q}”…`;
  const params = new URLSearchParams({
    part: 'snippet', type: 'video', videoEmbeddable: 'true', // only videos that can play in this app
    maxResults: '15', q, key,
  });
  if ($('qLive').checked) params.set('eventType', 'live');
  if (more && search.next) params.set('pageToken', search.next);

  try {
    const res = await fetch('https://www.googleapis.com/youtube/v3/search?' + params);
    const data = await res.json();
    if (run !== search.run) return; // a newer search has started
    if (!res.ok) throw new Error(searchErrorText(data));
    search.next = data.nextPageToken || '';
    const items = (data.items || []).filter((it) => it.id && it.id.videoId);
    items.forEach(addResultRow);
    const shown = $('resultsList').querySelectorAll('.res').length;
    $('resultsTitle').textContent = shown ? `Results for “${q}”` : `No videos found for “${q}”`;
    $('btnMore').hidden = !search.next || !items.length;
  } catch (err) {
    if (run !== search.run) return;
    $('resultsTitle').textContent = 'Search did not work';
    resultsMessage(err.message && err.message !== 'Failed to fetch' ? err.message : 'Could not reach YouTube. Check your signal.');
  }
}

function searchErrorText(data) {
  const e = (data && data.error) || {};
  const reason = e.errors && e.errors[0] && e.errors[0].reason;
  if (reason === 'quotaExceeded') return 'Daily search limit reached (about 100 searches a day). It resets around 3 pm Cambodia time. Pasting links still works.';
  if (reason === 'accessNotConfigured') return 'YouTube Data API v3 is not turned on in the Google project that owns this key.';
  if (/API key not valid/i.test(e.message || '')) return 'The YouTube key is not valid. Check it in ••• → YouTube search key.';
  if (/referer|referrer/i.test(e.message || '')) return 'The key does not allow this website. In Google Cloud, add dychetra.github.io/* to the key\'s website restrictions.';
  return e.message || 'Search failed.';
}

function addResultRow(item) {
  const id = item.id.videoId;
  const sn = item.snippet || {};
  const title = plainText(sn.title) || 'YouTube video';
  const li = document.createElement('li');

  // Tap the row: play now (not saved).
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'res';
  const img = document.createElement('img');
  img.src = (sn.thumbnails && sn.thumbnails.default && sn.thumbnails.default.url) || thumbFor(id);
  img.alt = '';
  img.loading = 'lazy';
  const text = document.createElement('span');
  text.className = 'res-text';
  const t = document.createElement('span');
  t.className = 'res-title';
  t.textContent = title;
  const ch = document.createElement('span');
  ch.className = 'res-channel';
  ch.textContent = plainText(sn.channelTitle);
  if (sn.liveBroadcastContent === 'live') {
    const live = document.createElement('span');
    live.className = 'res-live';
    live.textContent = ' · LIVE';
    ch.append(live);
  }
  text.append(t, ch);
  row.append(img, text);
  row.addEventListener('click', () => {
    playNow(`https://youtu.be/${id}`, title.slice(0, 80));
    window.scrollTo({ top: 0, behavior: 'smooth' }); // the video is at the top
  });

  // "+" saves it to your list.
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'res-save';
  const isSaved = () => streams.some((s) => youTubeId(s.url) === id);
  const showSaved = () => { save.textContent = isSaved() ? '✓' : '+'; save.disabled = isSaved(); };
  save.setAttribute('aria-label', 'Save to my list');
  save.addEventListener('click', () => {
    if (isSaved()) return;
    streams.push({ name: title.slice(0, 80), url: `https://youtu.be/${id}`, artwork: '' });
    saveStreams();
    showSaved();
    if (yt) refreshYtNow();
    render();
  });
  showSaved();

  li.append(row, save);
  $('resultsList').append(li);
}

$('btnMore').addEventListener('click', () => searchYouTube(search.q, true));
$('btnCloseResults').addEventListener('click', () => {
  $('results').hidden = true;
  $('resultsList').replaceChildren();
  search = { q: '', next: '', run: search.run + 1 };
  $('qUrl').value = '';
});

// ---------- YouTube key (Options) ----------
function showKeyState() {
  const key = localStorage.getItem(YT_KEY_STORE);
  $('keyState').textContent = key ? `Key saved on this phone (ends …${key.slice(-4)}).` : 'No key yet: search is off.';
  $('fYtKey').value = '';
}
$('btnSaveKey').addEventListener('click', () => {
  const key = $('fYtKey').value.trim();
  if (!key) {
    if (localStorage.getItem(YT_KEY_STORE) && confirm('Remove the saved YouTube key? Search will stop working.')) {
      localStorage.removeItem(YT_KEY_STORE);
    }
    showKeyState();
    return;
  }
  // Google API keys are 39 characters and start with "AIza".
  if (!/^AIza[\w-]{35}$/.test(key)) { $('keyState').textContent = 'That does not look like a Google API key (they start with AIza and are 39 characters).'; return; }
  localStorage.setItem(YT_KEY_STORE, key);
  showKeyState();
});

function deleteStream(i) {
  if (i === current) { stop(); current = -1; setStatus('Idle'); }
  else if (i < current) current--;
  streams.splice(i, 1);
  saveStreams();
  localStorage.setItem(LAST_KEY, String(current));
  render();
}

// ---------- 12. Back up, restore, reset ----------
$('btnExport').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(streams, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'my-streams.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 5000);
});

$('btnImport').addEventListener('click', () => $('fileImport').click());
$('fileImport').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const list = cleanList(JSON.parse(await file.text()));
    if (!confirm(`Replace your list with ${list.length} stream(s) from this file?`)) return;
    stop();
    streams = list;
    current = -1;
    saveStreams();
    setStatus('Idle');
    render();
    $('dlgMenu').close();
  } catch (err) {
    alert('Could not read that file: ' + err.message);
  }
});

$('btnReset').addEventListener('click', async () => {
  if (!confirm('Replace your list with the default list from the server? Your edits will be lost.')) return;
  stop();
  localStorage.removeItem(STORE_KEY);
  localStorage.removeItem(LAST_KEY);
  current = -1;
  await loadStreams();
  setStatus('Idle');
  render();
  $('dlgMenu').close();
});

// ---------- 13. Buttons and start-up ----------
$('btnPlay').addEventListener('click', togglePlay);
$('btnNext').addEventListener('click', next);
$('btnPrev').addEventListener('click', prev);
$('btnAdd').addEventListener('click', () => openEditor(-1));
$('btnMenu').addEventListener('click', () => { showKeyState(); $('dlgMenu').showModal(); });
$('btnCloseVideo').addEventListener('click', stop);
$('btnSaveVideo').addEventListener('click', saveCurrentVideo);

(async function start() {
  setupMediaKeys();
  await loadStreams();
  const last = parseInt(localStorage.getItem(LAST_KEY), 10);
  if (streams[last] && !streams[last].web) { current = last; updateMediaSession(); }
  setStatus(current >= 0 ? 'Ready. Tap ▶ to play.' : 'Idle');
  render();
  // Register the service worker (works only over https or on localhost).
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();

// Ticking or unticking "Website shortcut" re-checks the address straight away.
$('fWeb').addEventListener('change', () => {
  const url = withScheme($('fUrl').value.trim());
  $('fWarn').textContent = url ? checkUrl(url, false, $('fWeb').checked) : '';
});
