// Tempo mapper — UI: loading, playback, drawing, exports.
{
const $ = id => document.getElementById(id);
const E = TM;
const SR = 44100;
const S = { buf: null, name: 'song', env: null, per: null, raw: [], first: 0, last: 0, origRaw: null, map: null, peaks: null, view: [0, 10], dur: 0, jsonTab: 'v3' };
let ctx = null, src = null, playing = false, t0ctx = 0, t0pos = 0, clickIdx = 0, timer = null, gridTimes = [];
let downloads = null;
if (window.claude?.use) window.claude.use('downloads').then(d => { downloads = d; }).catch(() => {});

const toast = m => { const t = $('toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), 2200); };
const fmtT = t => { const s = Math.max(0, t); return Math.floor(s / 60) + ':' + (s % 60).toFixed(3).padStart(6, '0'); };
const decs = () => Math.max(0, -Math.round(Math.log10(+$('prec').value)));
const fmtB = b => (+b.toFixed(decs())).toString();
const opts = () => ({ mode: $('mode').value, tol: +$('tol').value || 12, prec: +$('prec').value, bpb: +$('bpb').value || 4, base: +$('base').value || 0, target: +$('target').value || 0, start: $('start').value, sil: +$('sil').value || 0, trim: $('trim').checked, whole: $('whole').checked, silent: S.silent || 0 });
const prog = (p, txt) => { $('prog').firstElementChild.style.width = (p * 100).toFixed(0) + '%'; if (txt) $('progTxt').textContent = txt; };

async function load(file) {
  if (!file) return;
  stop(); t0pos = 0;
  S.name = file.name.replace(/\.[^.]+$/, '') || 'song';
  $('drop').classList.remove('hidden'); $('app').classList.add('hidden'); $('progWrap').classList.remove('hidden');
  try {
    prog(0.02, 'Decoding ' + file.name + '…'); await E.tick();
    const ab = await file.arrayBuffer();
    S.buf = await new OfflineAudioContext(2, 1, SR).decodeAudioData(ab);
    S.dur = S.buf.duration;
    prog(0.08, 'Preparing audio…'); await E.tick();
    const mono = await E.resample(S.buf, 22050);
    S.env = await E.onsetEnv(mono, 22050, p => prog(0.1 + p * 0.7, 'Finding onsets… ' + Math.round(p * 100) + '%'));
    prog(0.82, 'Estimating tempo…'); await E.tick();
    S.tg = E.tempogram(S.env.on, S.env.fps);
    S.cands = E.tempoCandidates(S.tg);
    S.center = S.cands.length ? S.cands[0].bpm : 120;
    S.tp = E.tempoPath(S.tg, S.center); S.per = S.tp.per;
    showCands();
    prog(0.92, 'Tracking beats…'); await E.tick();
    makePeaks();
    track();
    $('drop').classList.add('hidden'); $('app').classList.remove('hidden'); $('progWrap').classList.add('hidden');
    S.view = [0, Math.min(S.dur + Math.max(0, S.map?.pad || 0), 12)];
    resize();
  } catch (e) {
    console.error(e); $('progWrap').classList.add('hidden');
    $('dropMsg').textContent = 'Could not read that file (' + (e.message || e) + '). Try MP3, WAV or OGG.';
  }
}

function showCands() {
  $('cands').innerHTML = (S.cands || []).map((c, i) => `<button data-i="${i}" aria-pressed="${Math.abs(c.bpm - S.center) < 0.01}">${c.bpm.toFixed(2)}<small>${Math.round(c.conf * 100)}%</small></button>`).join('');
}
$('cands').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || !S.tg) return;
  stop(); S.center = S.cands[+b.dataset.i].bpm; S.tp = E.tempoPath(S.tg, S.center); S.per = S.tp.per; showCands(); track();
});
function track() {
  const mode = $('tmode').value, tol = (+$('tol').value || 12) / 1000, { on, fps } = S.env;
  S.cf = E.constantFit(S.env, S.center, tol);
  S.steady = mode === 'steady' || (mode === 'auto' && S.cf.constant);
  if (S.steady) { // one steady grid over the whole song
    const { t0, P } = S.cf, r = [];
    for (let t = t0 - Math.floor(t0 / P) * P; t < S.dur; t += P) {
      const f = Math.round((t - 0.0116) * fps); let s = 0; for (let d = -2; d <= 2; d++) { const j = f + d; if (j >= 0 && j < on.length && on[j] > s) s = on[j]; }
      r.push({ t, s });
    }
    S.raw = r;
  } else S.raw = E.fixPhase(E.trackBeats(on, S.per, fps, +$('stiff').value), S.env).beats;
  const pct = Math.round(S.cf.agree * 100);
  $('tinfo').textContent = S.steady
    ? (mode === 'steady' ? 'Forced steady at ' : 'Steady tempo: ') + (+S.cf.bpm.toFixed(3)) + ' BPM' + (S.cf.strong ? ', ' + pct + '% of rhythmic sections sit on this grid.' : '.')
    : 'Tempo changes tracked' + (S.cf.strong ? ': only ' + pct + '% of rhythmic sections fit one steady ' + (+S.cf.bpm.toFixed(2)) + ' BPM grid.' : '.');
  S.origRaw = null; autoBounds();
}
function autoBounds() {
  const { rms, fps } = S.env; let mx = 0; for (const v of rms) mx = Math.max(mx, v);
  const thr = mx * 0.03; let a = 0, b = rms.length - 1; while (a < b && rms[a] < thr) a++; while (b > a && rms[b] < thr) b--;
  const start = a / fps - 0.05, end = b / fps + 0.05, med = E.median(S.raw.map(x => x.s));
  S.first = Math.max(0, S.raw.findIndex(x => x.t >= start && x.s >= 0.3 * med));
  S.last = S.raw.length - 1; while (S.last > S.first + 1 && (S.raw[S.last].t > end || S.raw[S.last].s < 0.3 * med)) S.last--;
  S.silent = Math.max(0, a / fps - 0.03);
  update();
}

function update() {
  const nud = (+$('nudge').value || 0) / 1000;
  const beats = S.raw.slice(S.first, S.last + 1).map(x => x.t + nud);
  const sel = S.raw.slice(S.first, S.last + 1);
  S.map = E.buildMap(beats, opts(), E.beatConfidence(sel, S.tp));
  const m = S.map; if (!m) return;
  $('sBase').textContent = fmtB(m.base);
  $('sChanges').textContent = m.events.length - 1;
  $('sPad').textContent = Math.round(Math.abs(m.pad) * 1000) + ' ms';
  $('sPadL').textContent = m.pad >= 0 ? 'Silence added' : 'Trimmed from start';
  $('sErr').textContent = (m.p95 * 1000).toFixed(1) + ' ms';
  $('fInfo').textContent = 'beat ' + m.k + ' at ' + (m.beats[0]).toFixed(3) + ' s';
  // grid
  const end = S.dur + m.pad; gridTimes = [];
  for (let b = 0; b < 100000; b++) { const t = E.beatToTime(m, b); if (t > end) break; gridTimes.push(t); }
  $('rows').innerHTML = m.events.map((e, i) => `<tr><td>${i ? i : 'Song'}</td><td class="b">${e.beat}</td><td>${e.time.toFixed(3)}</td><td class="m">${fmtB(e.bpm)}</td></tr>`).join('');
  showJson(); draw(); drawTempo();
}

/* ---------- exports ---------- */
const v3 = () => JSON.stringify({ bpmEvents: S.map.events.map(e => ({ b: e.beat, m: +e.bpm.toFixed(decs()) })) }, null, 2);
function v4() {
  const m = S.map, ev = m.events, end = S.dur + m.pad, total = Math.round(end * SR);
  const bpmData = ev.map((e, i) => {
    const nx = ev[i + 1], te = nx ? nx.time : end;
    return { si: Math.round(e.time * SR), ei: nx ? Math.round(te * SR) : total, sb: e.beat, eb: nx ? nx.beat : +E.timeToBeat(m, end).toFixed(3) };
  });
  return JSON.stringify({ version: '4.0.0', songChecksum: '', songSampleCount: total, songFrequency: SR, bpmData, lufsData: [] }, null, 2);
}
const infoTxt = () => { const m = S.map; return `Song BPM (Info.dat beatsPerMinute): ${fmtB(m.base)}\nSong time offset: 0 (the offset is baked into the padded audio)\n${m.pad >= 0 ? 'Silence added' : 'Trimmed'}: ${(Math.abs(m.pad) * 1000).toFixed(1)} ms\nFirst beat on grid beat ${m.k}\nBPM changes: ${m.events.length - 1}\nGrid error: ${(m.p95 * 1000).toFixed(1)} ms for 95% of beats, worst ${(m.maxErr * 1000).toFixed(1)} ms\n\nBeat\tBPM\n` + m.events.map(e => e.beat + '\t' + fmtB(e.bpm)).join('\n'); };
const HOW = {
  v3: ['Load the padded song in ChroMapper and set the song BPM to the base BPM.', 'Save the map in v3 format, close ChroMapper.', 'In each difficulty .dat, replace the "bpmEvents" array with this one.', 'Reopen: the grid now follows the song.'],
  v4: ['For v4 maps the tempo lives in AudioData.dat, not in the difficulties.', 'Replace its "bpmData" with this (keep your songChecksum and lufsData).', 'Sample positions assume 44.1 kHz; keep that rate when converting to OGG.'],
  info: ['Use these values in the song setup.', 'The list is beat → BPM for adding changes by hand.']
};
function showJson() {
  if (!S.map) return; const t = S.jsonTab;
  $('json').textContent = t === 'v3' ? v3() : t === 'v4' ? v4() : infoTxt();
  $('howto').innerHTML = HOW[t].map(x => `<li>${x}</li>`).join('');
  for (const [id, k] of [['tV3', 'v3'], ['tV4', 'v4'], ['tInfo', 'info']]) $(id).setAttribute('aria-pressed', t === k);
}
async function copy(txt) { try { await navigator.clipboard.writeText(txt); toast('Copied'); } catch { toast('Copy was blocked: select the text and copy it'); } }

function wav() {
  const m = S.map, b = S.buf, ch = Math.min(2, b.numberOfChannels), off = Math.round(m.pad * SR), len = b.length + off;
  const data = [0, 1].map(c => b.getChannelData(Math.min(c, ch - 1)));
  const out = new ArrayBuffer(44 + len * 4), v = new DataView(out);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + len * 4, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, len * 4, true);
  let p = 44;
  for (let i = 0; i < len; i++) { const j = i - off; for (let c = 0; c < 2; c++) { const x = j >= 0 && j < b.length ? Math.max(-1, Math.min(1, data[c][j])) : 0; v.setInt16(p, x < 0 ? x * 32768 : x * 32767, true); p += 2; } }
  return new Uint8Array(out);
}
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = u => { let c = ~0; for (let i = 0; i < u.length; i++) c = CRC[(c ^ u[i]) & 255] ^ (c >>> 8); return ~c >>> 0; };
function zip(files) {
  const parts = [], cen = []; let off = 0;
  for (const f of files) {
    const nm = new TextEncoder().encode(f.name), crc = crc32(f.data), sz = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(10, 0, true); h.setUint16(12, 33, true); h.setUint32(14, crc, true); h.setUint32(18, sz, true); h.setUint32(22, sz, true); h.setUint16(26, nm.length, true);
    parts.push(h.buffer, nm, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(14, 33, true); c.setUint32(16, crc, true); c.setUint32(20, sz, true); c.setUint32(24, sz, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
    cen.push(c.buffer, nm); off += 30 + nm.length + sz;
  }
  const cs = cen.reduce((a, x) => a + x.byteLength, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cs, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...cen, e.buffer], { type: 'application/zip' });
}
async function download() {
  if (!S.map) return;
  $('dlZip').disabled = true; $('dlZip').textContent = 'Building…'; await E.tick();
  try {
    const enc = s => new TextEncoder().encode(s);
    const blob = zip([
      { name: S.name + '_padded.wav', data: wav() },
      { name: 'bpmEvents_v3.json', data: enc(v3()) },
      { name: 'AudioData_v4.json', data: enc(v4()) },
      { name: 'tempo_map.txt', data: enc(infoTxt()) }
    ]);
    const fn = S.name + '_tempo_map.zip';
    await saveFile(fn, blob);
    toast('Saved ' + fn);
  } catch (e) { if (e?.code !== 'declined') toast('Could not save: ' + (e?.message || e?.code || e)); }
  $('dlZip').disabled = false; $('dlZip').textContent = 'Download padded song + tempo map (.zip)';
}

// Inside a Claude artifact files go through the downloads capability; elsewhere (GitHub Pages, local) a normal download link.
async function saveFile(fn, blob) {
  if (downloads) return downloads.save({ filename: fn, data: blob });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fn;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/* ---------- OGG Vorbis export (libvorbis compiled to WebAssembly, runs locally) ---------- */
let oggEnc = null;
async function getOggEncoder() {
  if (!oggEnc) {
    if (!window.WasmMediaEncoder) throw new Error('the encoder script did not load');
    if (!window.OGG_WASM_B64) await new Promise((ok, fail) => { // loaded only when first needed (~600 KB)
      const s = document.createElement('script'); s.src = 'js/vendor/ogg-wasm.js'; s.onload = ok; s.onerror = () => fail(new Error('could not load js/vendor/ogg-wasm.js'));
      document.head.appendChild(s);
    });
    const bin = atob(window.OGG_WASM_B64), wasm = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) wasm[i] = bin.charCodeAt(i);
    oggEnc = await WasmMediaEncoder.createEncoder('audio/ogg', wasm);
  }
  return oggEnc;
}
// The song with the silence added (or the start trimmed), as two Float32 channels at 44.1 kHz
function paddedChannels() {
  const b = S.buf, off = Math.round(S.map.pad * SR), len = Math.max(1, b.length + off);
  return [0, 1].map(c => {
    const src = b.getChannelData(Math.min(c, b.numberOfChannels - 1)), out = new Float32Array(len);
    if (off >= 0) out.set(src, off); else out.set(src.subarray(-off));
    for (let i = 0; i < len; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
    return out;
  });
}
async function exportOgg() {
  if (!S.map) return;
  const btn = $('dlOgg'), label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Loading encoder…'; await E.tick();
  try {
    const enc = await getOggEncoder();
    enc.configure({ channels: 2, sampleRate: SR, vbrQuality: +$('oggQ').value });
    const [L, R] = paddedChannels(), step = SR * 2, parts = [];
    for (let i = 0; i < L.length; i += step) {
      const out = enc.encode([L.subarray(i, i + step), R.subarray(i, i + step)]);
      if (out.length) parts.push(out.slice());
      if ((i / step) % 5 === 0) { btn.textContent = 'Encoding… ' + Math.round(i / L.length * 100) + '%'; await E.tick(); }
    }
    parts.push(enc.finalize().slice());
    const ogg = new Blob(parts, { type: 'audio/ogg' }), fn = S.name + '_padded.ogg';
    if (downloads) { // the artifact host does not take .ogg directly, so it goes inside a zip
      const zfn = S.name + '_padded_ogg.zip';
      await saveFile(zfn, zip([{ name: fn, data: new Uint8Array(await ogg.arrayBuffer()) }]));
      toast('Saved ' + zfn);
    } else { await saveFile(fn, ogg); toast('Saved ' + fn + ' (' + (ogg.size / 1048576).toFixed(1) + ' MB)'); }
    S.lastOgg = ogg;
  } catch (e) { if (e?.code !== 'declined') toast('OGG export failed: ' + (e?.message || e?.code || e)); }
  btn.disabled = false; btn.textContent = label;
}

/* ---------- playback ---------- */
// Two separate buses so the song and the metronome have their own volume.
let musicG = null, clickG = null, rate = 1, scrubAt = 0;
const P = { vol: 80, cvol: 60, mute: false, clicks: true };
try { Object.assign(P, JSON.parse(localStorage.getItem('tm-player') || '{}')); } catch {}
const savePrefs = () => { try { localStorage.setItem('tm-player', JSON.stringify(P)); } catch {} };
const gainOf = v => (v / 100) ** 2; // perceptual curve
function audio() {
  if (!ctx) {
    ctx = new AudioContext();
    musicG = ctx.createGain(); clickG = ctx.createGain();
    musicG.connect(ctx.destination); clickG.connect(ctx.destination);
    applyVol(true);
  }
  ctx.resume(); return ctx;
}
function applyVol(now) {
  if (!ctx) return;
  const m = P.mute ? 0 : gainOf(P.vol), c = gainOf(P.cvol) * 1.6;
  if (now) { musicG.gain.value = m; clickG.gain.value = c; }
  else { musicG.gain.setTargetAtTime(m, ctx.currentTime, 0.015); clickG.gain.setTargetAtTime(c, ctx.currentTime, 0.015); }
}
function showMix() {
  $('vol').value = P.vol; $('volV').textContent = P.vol; $('cvol').value = P.cvol; $('cvolV').textContent = P.cvol;
  $('mute').textContent = P.mute || !P.vol ? '🔇' : P.vol < 35 ? '🔈' : P.vol < 70 ? '🔉' : '🔊';
  $('mute').classList.toggle('off', P.mute); $('mute').setAttribute('aria-label', P.mute ? 'Unmute song' : 'Mute song');
  $('clicks').checked = P.clicks; $('clickTog').classList.toggle('off', !P.clicks); $('clickTog').setAttribute('aria-label', P.clicks ? 'Metronome on' : 'Metronome off');
}
const songEnd = () => S.dur + Math.max(0, S.map?.pad || 0);
const pos = () => playing ? t0pos + (ctx.currentTime - t0ctx) * rate : t0pos;
function play() {
  if (!S.buf) return;
  if (playing) { stop(); return; }
  try {
    audio();
    if ($('loop').checked && (t0pos < S.view[0] || t0pos >= S.view[0] + S.view[1] - 0.05)) t0pos = S.view[0];
    if (t0pos >= songEnd() - 0.02) t0pos = 0;
    const pad = S.map.pad, at = t0pos, when = ctx.currentTime + 0.05;
    src = ctx.createBufferSource(); src.buffer = S.buf; src.playbackRate.value = rate; src.connect(musicG);
    const into = at - pad; if (into < S.dur) src.start(when + Math.max(0, -into) / rate, Math.max(0, into));
    t0ctx = when; playing = true; $('play').textContent = '❚❚'; $('play').setAttribute('aria-label', 'Pause');
    clickIdx = gridTimes.findIndex(t => t >= at - 0.001); if (clickIdx < 0) clickIdx = gridTimes.length;
    timer = setInterval(sched, 25); sched(); requestAnimationFrame(frame);
  } catch (e) { toast('Audio playback was blocked'); }
}
function stop() {
  if (!playing) return; t0pos = pos(); playing = false; try { src.stop(); } catch {} clearInterval(timer);
  $('play').textContent = '▶'; $('play').setAttribute('aria-label', 'Play'); $('play').classList.remove('beat'); draw();
}
function sched() {
  if (!playing) return;
  const now = pos(), bpb = +$('bpb').value || 4;
  if ($('loop').checked && now >= S.view[0] + S.view[1]) { stop(); t0pos = S.view[0]; play(); return; }
  if (now > songEnd() + 0.2) { stop(); t0pos = 0; draw(); return; }
  while (clickIdx < gridTimes.length && gridTimes[clickIdx] < now + 0.15 * rate) {
    const t = gridTimes[clickIdx], when = t0ctx + (t - t0pos) / rate;
    if (P.clicks && when >= ctx.currentTime) {
      const o = ctx.createOscillator(), g = ctx.createGain(), acc = clickIdx % bpb === 0;
      o.frequency.value = acc ? 1760 : 1175; g.gain.setValueAtTime(acc ? 0.5 : 0.3, when); g.gain.exponentialRampToValueAtTime(0.001, when + 0.04);
      o.connect(g).connect(clickG); o.start(when); o.stop(when + 0.05);
    }
    clickIdx++;
  }
}
function seek(t) { const was = playing; if (was) stop(); t0pos = Math.max(0, Math.min(t, songEnd())); if (was) play(); else draw(); }
// Short grain of audio at time t, so you hear where you are while dragging.
function scrubGrain(t) {
  if (!S.buf) return;
  const nowMs = performance.now(); if (nowMs - scrubAt < 45) return; scrubAt = nowMs;
  try {
    audio(); const into = t - S.map.pad; if (into < 0 || into >= S.dur) return;
    const s = ctx.createBufferSource(), g = ctx.createGain(), w = ctx.currentTime, L = 0.07;
    s.buffer = S.buf; g.gain.setValueAtTime(0, w); g.gain.linearRampToValueAtTime(1, w + 0.008); g.gain.setValueAtTime(1, w + L - 0.015); g.gain.linearRampToValueAtTime(0, w + L);
    s.connect(g).connect(musicG); s.start(w, into, L);
  } catch {}
}
const lastGrid = p => { let lo = 0, hi = gridTimes.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (gridTimes[m] <= p + 1e-4) { r = m; lo = m + 1; } else hi = m - 1; } return r; };
// Step by beats (n = ±1) or to the next/previous bar line.
function step(dir, bar) {
  if (!gridTimes.length) return;
  const p = pos(), bpb = +$('bpb').value || 4, i = lastGrid(p);
  let j;
  if (dir > 0) { j = i + 1; if (bar) while (j < gridTimes.length && j % bpb) j++; }
  else { j = playing || (i >= 0 && p - gridTimes[i] > 0.02) ? i : i - 1; if (playing && i >= 0 && p - gridTimes[i] < 0.25 / rate) j = i - 1; if (bar) while (j > 0 && j % bpb) j--; }
  j = Math.max(0, Math.min(gridTimes.length - 1, j)); const t = gridTimes[j];
  follow(t); seek(t);
}
function follow(t) { const [a, d] = S.view; if (t < a || t > a + d) S.view[0] = Math.max(0, Math.min(songEnd() - d, t - d * 0.3)); }
function lights(p) {
  const bpb = Math.min(16, +$('bpb').value || 4), box = $('lights');
  if (box.children.length !== bpb) box.innerHTML = '<i></i>'.repeat(bpb);
  const i = lastGrid(p), next = gridTimes[i + 1] ?? (gridTimes[i] + 0.5), on = i >= 0 && p < next;
  const fresh = on && (p - gridTimes[i]) < Math.min(0.12, (next - gridTimes[i]) * 0.45);
  [...box.children].forEach((el, k) => { el.className = on && i % bpb === k ? (k === 0 ? 'on acc' : 'on') : ''; if (el.className && !fresh) el.style.opacity = '.55'; else el.style.opacity = ''; });
  $('play').classList.toggle('beat', playing && fresh);
  $('posB').textContent = i < 0 ? 'before the grid' : 'bar ' + (Math.floor(i / bpb) + 1) + ' · beat ' + (i % bpb + 1);
}
function frame() {
  if (!playing) return;
  const p = pos(), [a, d] = S.view;
  if (!$('loop').checked && (p > a + d * 0.92 || p < a)) S.view[0] = Math.max(0, Math.min(songEnd() - d, p - d * 0.1));
  draw(); requestAnimationFrame(frame);
}

/* ---------- drawing ---------- */
function makePeaks() {
  const b = S.buf, n = b.length, blk = 256, m = Math.ceil(n / blk), mn = new Float32Array(m), mx = new Float32Array(m);
  const c0 = b.getChannelData(0), c1 = b.getChannelData(Math.min(1, b.numberOfChannels - 1));
  for (let i = 0; i < m; i++) { let lo = 1, hi = -1; for (let j = i * blk, e = Math.min(n, j + blk); j < e; j++) { const v = (c0[j] + c1[j]) / 2; if (v < lo) lo = v; if (v > hi) hi = v; } mn[i] = lo; mx[i] = hi; }
  S.peaks = { mn, mx, blk };
}
function fit(cv) { const r = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight; if (cv.width !== Math.round(w * r) || cv.height !== Math.round(h * r)) { cv.width = Math.round(w * r); cv.height = Math.round(h * r); } const c = cv.getContext('2d'); c.setTransform(r, 0, 0, r, 0, 0); return [c, w, h]; }
function draw() {
  if (!S.map || !S.peaks) return;
  const [c, w, h] = fit($('wave')), m = S.map, [a, d] = S.view, x = t => (t - a) / d * w, bpb = +$('bpb').value || 4;
  c.clearRect(0, 0, w, h);
  // waveform
  const { mn, mx, blk } = S.peaks, mid = h * 0.47, amp = h * 0.42;
  c.fillStyle = '#4a5068';
  for (let px = 0; px < w; px++) {
    const ta = a + px / w * d - m.pad, tb = a + (px + 1) / w * d - m.pad;
    let i0 = Math.floor(ta * SR / blk), i1 = Math.ceil(tb * SR / blk); if (i1 <= 0 || i0 >= mn.length) continue;
    i0 = Math.max(0, i0); i1 = Math.min(mn.length, Math.max(i1, i0 + 1));
    let lo = 1, hi = -1; for (let i = i0; i < i1; i++) { if (mn[i] < lo) lo = mn[i]; if (mx[i] > hi) hi = mx[i]; }
    c.fillRect(px, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
  }
  // padding region
  if (m.pad > 0) { c.fillStyle = 'rgba(255,255,255,.04)'; c.fillRect(0, 0, Math.max(0, x(m.pad)), h); }
  // grid
  const dense = d / (60 / m.base) > w / 6;
  for (let b = 0; b < gridTimes.length; b++) {
    const t = gridTimes[b]; if (t < a || t > a + d) continue; const bar = b % bpb === 0; if (dense && !bar) continue;
    c.fillStyle = bar ? 'rgba(47,140,255,.85)' : 'rgba(47,140,255,.4)'; c.fillRect(Math.round(x(t)), 0, bar ? 2 : 1, h - 14);
    if (bar && d < 40) { c.fillStyle = '#8fb8ff'; c.font = '12px Barlow,sans-serif'; c.fillText(b, x(t) + 4, 12); }
  }
  // detected beats
  c.fillStyle = '#e8eaf2';
  for (const t of m.beats) { if (t < a || t > a + d) continue; const px = x(t); c.beginPath(); c.moveTo(px, h - 12); c.lineTo(px - 4, h - 2); c.lineTo(px + 4, h - 2); c.fill(); }
  // events
  c.font = '600 13px Barlow,sans-serif';
  m.events.forEach((e, i) => { if (!i || e.time < a || e.time > a + d) return; const px = x(e.time); c.fillStyle = '#ff3b47'; c.fillRect(px - 1, 0, 2, h - 14); const lbl = fmtB(e.bpm); const tw = c.measureText(lbl).width + 8; c.fillRect(px, 16, tw, 18); c.fillStyle = '#fff'; c.fillText(lbl, px + 4, 30); });
  // playhead
  const p = pos(); if (p >= a && p <= a + d) { c.fillStyle = '#7ee0a1'; c.fillRect(x(p) - 1, 0, 2, h); }
  $('pos').textContent = fmtT(p);
  $('pos').title = 'Grid beat ' + Math.max(0, E.timeToBeat(m, p)).toFixed(2);
  lights(p); drawSeek(p);
  drawTempo(true);
}
// Overview strip of the whole song with progress, view window, BPM changes and a draggable thumb.
let seekPeaks = null, seekDrag = null;
function drawSeek(p) {
  const [c, w, h] = fit($('seekCv')), m = S.map, end = songEnd(), x = t => t / end * w;
  if (!seekPeaks || seekPeaks.w !== w || seekPeaks.pad !== m.pad || seekPeaks.buf !== S.buf) {
    const { mn, mx, blk } = S.peaks, v = new Float32Array(w);
    for (let px = 0; px < w; px++) {
      const i0 = Math.floor((px / w * end - m.pad) * SR / blk), i1 = Math.floor(((px + 1) / w * end - m.pad) * SR / blk);
      let hi = 0; for (let i = Math.max(0, i0); i < Math.min(mn.length, Math.max(i1, i0 + 1)); i++) hi = Math.max(hi, mx[i], -mn[i]);
      v[px] = hi;
    }
    seekPeaks = { w, pad: m.pad, buf: S.buf, v };
  }
  c.clearRect(0, 0, w, h);
  const px = x(p), mid = h / 2;
  const grad = c.createLinearGradient(0, 0, w, 0); grad.addColorStop(0, '#ff3b47'); grad.addColorStop(1, '#2f8cff');
  for (let i = 0; i < w; i++) { const a = seekPeaks.v[i] * (h * 0.44); c.fillStyle = i <= px ? grad : '#3a3f52'; c.fillRect(i, mid - a, 1, Math.max(1, a * 2)); }
  c.fillStyle = 'rgba(255,255,255,.08)'; c.fillRect(x(S.view[0]), 0, Math.max(2, x(S.view[1])), h);
  c.strokeStyle = 'rgba(255,255,255,.25)'; c.strokeRect(x(S.view[0]) + 0.5, 0.5, Math.max(2, x(S.view[1])) - 1, h - 1);
  c.fillStyle = '#ff3b47'; m.events.forEach((e, i) => { if (i) c.fillRect(x(e.time) - 1, 0, 2, 7); });
  c.fillStyle = '#fff'; c.fillRect(px - 1, 0, 2, h);
  c.beginPath(); c.arc(Math.max(6, Math.min(w - 6, px)), mid, seekDrag ? 7 : 5.5, 0, 7); c.fill();
}
function drawTempo(light) {
  if (!S.map) return;
  const [c, w, h] = fit($('tempo')), m = S.map, end = S.dur + m.pad, s = m.beats;
  const inst = []; for (let i = 1; i < s.length; i++) inst.push([(s[i] + s[i - 1]) / 2, 60 / (s[i] - s[i - 1])]);
  const vals = inst.map(v => v[1]).concat(m.events.map(e => e.bpm)).sort((a, b) => a - b);
  let lo = vals[Math.floor(vals.length * 0.02)] || m.base, hi = vals[Math.floor(vals.length * 0.98)] || m.base;
  const padv = Math.max(2, (hi - lo) * 0.25); lo -= padv; hi += padv;
  const L = 44, x = t => L + t / end * (w - L - 6), y = v => 8 + (1 - (v - lo) / (hi - lo)) * (h - 26);
  c.clearRect(0, 0, w, h);
  c.fillStyle = 'rgba(47,140,255,.12)'; c.fillRect(x(S.view[0]), 0, Math.max(2, x(S.view[0] + S.view[1]) - x(S.view[0])), h);
  c.font = '12px Barlow,sans-serif'; c.fillStyle = '#9aa0b2'; c.strokeStyle = '#2c2f3a';
  for (let i = 0; i <= 3; i++) { const v = lo + (hi - lo) * i / 3, yy = y(v); c.beginPath(); c.moveTo(L, yy); c.lineTo(w, yy); c.stroke(); c.fillText(v.toFixed(1), 2, yy + 4); }
  const step = end > 300 ? 60 : end > 90 ? 30 : 10; for (let t = 0; t < end; t += step) c.fillText(fmtT(t).slice(0, -4), x(t), h - 4);
  c.fillStyle = 'rgba(236,238,244,.55)'; for (const [t, v] of inst) if (v > lo && v < hi) c.fillRect(x(t) - 1, y(v) - 1, 2.5, 2.5);
  c.strokeStyle = '#ff3b47'; c.lineWidth = 2; c.beginPath();
  m.events.forEach((e, i) => { const nx = m.events[i + 1], t1 = nx ? nx.time : end, yy = y(Math.max(lo, Math.min(hi, e.bpm))); if (i) c.lineTo(x(e.time), yy); else c.moveTo(x(e.time), yy); c.lineTo(x(t1), yy); });
  c.stroke(); c.lineWidth = 1;
}

/* ---------- interaction ---------- */
function resize() { draw(); drawTempo(); }
const ro = new ResizeObserver(resize); ro.observe($('wave'));
const zoom = (f, at) => { const [a, d] = S.view, tot = S.dur + Math.max(0, S.map?.pad || 0), nd = Math.max(0.5, Math.min(tot, d * f)); const c = at ?? a + d / 2; S.view = [Math.max(0, Math.min(tot - nd, c - (c - a) * nd / d)), nd]; draw(); };
let drag = null;
// Scrubbing: pause, move the playhead with audible grains, resume on release if it was playing.
function scrubStart() { const was = playing; stop(); return was; }
function scrubTo(t) { t0pos = Math.max(0, Math.min(t, songEnd())); scrubGrain(t0pos); draw(); }
function scrubEnd(was) { if (was) play(); else draw(); }
const waveT = e => { const r = $('wave').getBoundingClientRect(); return S.view[0] + (e.clientX - r.left) / r.width * S.view[1]; };
$('wave').addEventListener('pointerdown', e => {
  if (!S.map) return;
  const r = $('wave').getBoundingClientRect(), phx = (pos() - S.view[0]) / S.view[1] * r.width;
  const grab = Math.abs(e.clientX - r.left - phx) < 8;
  drag = { x: e.clientX, a: S.view[0], moved: false, scrub: grab, was: grab ? scrubStart() : false };
  $('wave').setPointerCapture(e.pointerId);
});
$('wave').addEventListener('pointermove', e => {
  if (!S.map) return;
  if (!drag) { const r = $('wave').getBoundingClientRect(), phx = (pos() - S.view[0]) / S.view[1] * r.width; $('wave').style.cursor = Math.abs(e.clientX - r.left - phx) < 8 ? 'ew-resize' : ''; return; }
  const dx = e.clientX - drag.x; if (Math.abs(dx) > 3) drag.moved = true;
  if (drag.scrub) { scrubTo(waveT(e)); return; }
  if (drag.moved) { S.view[0] = Math.max(0, Math.min(songEnd() - S.view[1], drag.a - dx / $('wave').clientWidth * S.view[1])); draw(); }
});
$('wave').addEventListener('pointerup', e => {
  if (drag?.scrub) scrubEnd(drag.was);
  else if (drag && !drag.moved) seek(waveT(e));
  drag = null;
});
// Seek bar
const seekT = e => { const r = $('seekCv').getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * songEnd(); };
function seekTip(e) {
  const r = $('seekCv').getBoundingClientRect(), t = seekT(e), tip = $('seekTip'), bpb = +$('bpb').value || 4, i = lastGrid(t);
  tip.textContent = fmtT(t).slice(0, -2) + (i >= 0 ? '  ·  bar ' + (Math.floor(i / bpb) + 1) : '');
  tip.style.left = Math.max(40, Math.min(r.width - 40, e.clientX - r.left)) + 'px'; tip.classList.remove('hidden');
}
$('seekCv').addEventListener('pointerdown', e => {
  if (!S.map) return; $('seekCv').setPointerCapture(e.pointerId);
  seekDrag = { was: scrubStart() }; $('seek').classList.add('drag');
  const t = seekT(e); follow(t); S.view[0] = Math.max(0, Math.min(songEnd() - S.view[1], t - S.view[1] * 0.3)); scrubTo(t); seekTip(e);
});
$('seekCv').addEventListener('pointermove', e => {
  if (!S.map) return; seekTip(e);
  if (!seekDrag) return; const t = seekT(e);
  S.view[0] = Math.max(0, Math.min(songEnd() - S.view[1], t - S.view[1] * 0.3)); scrubTo(t);
});
const seekUp = () => { if (!seekDrag) return; const w = seekDrag.was; seekDrag = null; $('seek').classList.remove('drag'); scrubEnd(w); };
$('seekCv').addEventListener('pointerup', seekUp); $('seekCv').addEventListener('pointercancel', seekUp);
$('seekCv').addEventListener('pointerleave', () => { if (!seekDrag) $('seekTip').classList.add('hidden'); });
$('seekCv').addEventListener('wheel', e => { e.preventDefault(); step(e.deltaY > 0 ? 1 : -1, true); }, { passive: false });
// Mixer
$('vol').addEventListener('input', () => { P.vol = +$('vol').value; if (P.vol) P.mute = false; applyVol(); showMix(); savePrefs(); });
$('cvol').addEventListener('input', () => { P.cvol = +$('cvol').value; if (P.cvol && !P.clicks) P.clicks = true; applyVol(); showMix(); savePrefs(); });
$('mute').onclick = () => { P.mute = !P.mute; applyVol(); showMix(); savePrefs(); };
$('clickTog').onclick = () => { P.clicks = !P.clicks; showMix(); savePrefs(); };
$('rate').addEventListener('change', () => { const w = playing; stop(); rate = +$('rate').value; if (w) play(); });
$('loop').addEventListener('change', () => { if ($('loop').checked && playing && (pos() < S.view[0] || pos() > S.view[0] + S.view[1])) seek(S.view[0]); });
$('back').onclick = () => step(-1, true); $('fwd').onclick = () => step(1, true);
showMix();
$('wave').addEventListener('wheel', e => { e.preventDefault(); const r = $('wave').getBoundingClientRect(); zoom(e.deltaY > 0 ? 1.25 : 0.8, S.view[0] + (e.clientX - r.left) / r.width * S.view[1]); }, { passive: false });
$('tempo').addEventListener('click', e => { const r = $('tempo').getBoundingClientRect(), end = S.dur + S.map.pad, t = (e.clientX - r.left - 44) / (r.width - 50) * end; S.view[0] = Math.max(0, Math.min(end - S.view[1], t - S.view[1] / 2)); seek(t); });
$('zin').onclick = () => zoom(0.6); $('zout').onclick = () => zoom(1.6); $('zfit').onclick = () => { S.view = [0, S.dur + Math.max(0, S.map.pad)]; draw(); };
$('play').onclick = play;
document.addEventListener('keydown', e => {
  if (!S.map || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target.tagName, typ = e.target.type;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && !['range', 'checkbox'].includes(typ))) return;
  const onRange = tag === 'INPUT' && typ === 'range';
  switch (e.code) {
    case 'Space': e.preventDefault(); if (tag === 'BUTTON') e.target.blur(); play(); break;
    case 'ArrowRight': if (onRange) return; e.preventDefault(); step(1, e.shiftKey); break;
    case 'ArrowLeft': if (onRange) return; e.preventDefault(); step(-1, e.shiftKey); break;
    case 'ArrowUp': case 'ArrowDown': if (onRange) return; e.preventDefault(); P.vol = Math.max(0, Math.min(100, P.vol + (e.code === 'ArrowUp' ? 5 : -5))); P.mute = false; applyVol(); showMix(); savePrefs(); break;
    case 'KeyM': $('mute').click(); break;
    case 'KeyC': $('clickTog').click(); break;
    case 'KeyL': $('loop').click(); break;
    case 'Home': e.preventDefault(); follow(0); seek(0); break;
  }
});

$('start').addEventListener('input', () => { const sil = $('start').value === 'sil'; if (sil && S.map) $('sil').value = Math.round(S.map.pad * 1000); $('wTarget').classList.toggle('hidden', sil); $('wTrim').classList.toggle('hidden', sil); $('wSil').classList.toggle('hidden', !sil); $('startHelp').textContent = sil ? 'The first beat snaps to the nearest grid beat; a lead-in BPM from beat 0 makes it line up exactly.' : 'Beat 0 is the very start, so 1 is the second beat, 2 the third.'; });
for (const id of ['whole', 'mode', 'tol', 'prec', 'bpb', 'base', 'target', 'trim', 'nudge', 'start', 'sil']) $(id).addEventListener('input', () => { if (S.map) { const w = playing; stop(); update(); if (w) play(); } });
$('stiff').addEventListener('input', () => { $('stiffV').textContent = $('stiff').value; });
$('stiff').addEventListener('change', () => { if (S.env) { stop(); track(); } });
$('tmode').addEventListener('change', () => { if (S.env) { stop(); track(); } });
$('fPrev').onclick = () => { if (S.first > 0) { S.first--; update(); } };
$('fNext').onclick = () => { if (S.first < S.last - 2) { S.first++; update(); } };
$('dbl').onclick = () => {
  if (!S.raw.length) return; S.origRaw ||= S.raw; const r = [];
  S.raw.forEach((b, i) => { r.push(b); const n = S.raw[i + 1]; if (n) r.push({ t: (b.t + n.t) / 2, s: 0 }); });
  S.first *= 2; S.last *= 2; S.raw = r; update();
};
$('half').onclick = () => {
  if (S.raw.length < 4) return; S.origRaw ||= S.raw; const par = S.first % 2;
  const r = S.raw.filter((_, i) => i % 2 === par); S.first = (S.first - par) / 2; S.last = Math.floor((S.last - par) / 2); S.raw = r; update();
};
$('reset').onclick = () => { if (S.env) { stop(); track(); } };
$('dlZip').onclick = download;
$('dlOgg').onclick = exportOgg;
$('copyList').onclick = () => copy(S.map.events.map(e => e.beat + '\t' + fmtB(e.bpm)).join('\n'));
$('copyJson').onclick = () => copy($('json').textContent);
$('tV3').onclick = () => { S.jsonTab = 'v3'; showJson(); };
$('tV4').onclick = () => { S.jsonTab = 'v4'; showJson(); };
$('tInfo').onclick = () => { S.jsonTab = 'info'; showJson(); };

for (const id of ['file', 'file2']) $(id).addEventListener('change', e => load(e.target.files[0]));
addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); $('drop').classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) load(f); });
window.TMapp = { S, load, update };
}
