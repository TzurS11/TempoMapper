// Tempo mapper — audio analysis engine (no DOM access).
// Onset detection -> local tempo (autocorrelation + Viterbi) -> DP beat tracking -> tempo map.
window.TM = (() => {
  const tick = () => new Promise(r => setTimeout(r, 0));
  const median = a => { const s = Float64Array.from(a).sort(); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };
  const rnd = (v, p) => Math.round(v / p) * p;

  function makeFFT(N) {
    const lv = Math.log2(N), rev = new Uint32Array(N);
    for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < lv; b++) r |= ((i >> b) & 1) << (lv - 1 - b); rev[i] = r; }
    const cs = new Float64Array(N / 2), sn = new Float64Array(N / 2);
    for (let i = 0; i < N / 2; i++) { cs[i] = Math.cos(2 * Math.PI * i / N); sn[i] = -Math.sin(2 * Math.PI * i / N); }
    return (re, im) => {
      for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      for (let size = 2; size <= N; size <<= 1) {
        const half = size >> 1, step = N / size;
        for (let i = 0; i < N; i += size) for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half;
          const tr = re[b] * cs[k] - im[b] * sn[k], ti = re[b] * sn[k] + im[b] * cs[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    };
  }

  async function resample(buf, sr) {
    const len = Math.ceil(buf.duration * sr);
    const oc = new OfflineAudioContext(1, len, sr);
    const src = oc.createBufferSource(); src.buffer = buf; src.connect(oc.destination); src.start();
    return (await oc.startRendering()).getChannelData(0);
  }

  // Spectral-flux onset strength on 48 log bands
  async function onsetEnv(x, sr, prog = () => {}) {
    const N = 1024, H = 128, T = Math.floor(x.length / H) + 1, fft = makeFFT(N);
    const win = new Float64Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    const NB = 48, f0 = 40, f1 = Math.min(10000, sr * 0.47), band = new Int16Array(N / 2 + 1).fill(-1);
    for (let k = 1; k <= N / 2; k++) { const f = k * sr / N; if (f >= f0 && f <= f1) band[k] = Math.min(NB - 1, Math.floor(NB * Math.log(f / f0) / Math.log(f1 / f0))); }
    let peak = 0; for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; }
    const g = peak > 0 ? 1 / peak : 1;
    const re = new Float64Array(N), im = new Float64Array(N), cur = new Float64Array(NB), prev = new Float64Array(NB);
    const o = new Float32Array(T), rms = new Float32Array(T);
    for (let t = 0; t < T; t++) {
      const s = t * H - N / 2; let e = 0;
      for (let i = 0; i < N; i++) { const j = s + i; const v = j >= 0 && j < x.length ? x[j] * g : 0; re[i] = v * win[i]; im[i] = 0; e += v * v; }
      rms[t] = Math.sqrt(e / N);
      fft(re, im); cur.fill(0);
      for (let k = 1; k <= N / 2; k++) { const b = band[k]; if (b >= 0) cur[b] += Math.hypot(re[k], im[k]); }
      let f = 0;
      for (let b = 0; b < NB; b++) { const c = Math.log1p(10 * cur[b]); const d = c - prev[b]; if (d > 0) f += d; prev[b] = c; }
      o[t] = t ? f : 0;
      if (t % 4000 === 0) { prog(t / T); await tick(); }
    }
    // remove slow trend, normalise
    const fps = sr / H, w = Math.round(fps * 0.5), on = new Float32Array(T);
    let acc = 0; const cs = new Float64Array(T + 1); for (let t = 0; t < T; t++) { acc += o[t]; cs[t + 1] = acc; }
    for (let t = 0; t < T; t++) { const a = Math.max(0, t - w), b = Math.min(T, t + w + 1); on[t] = Math.max(0, o[t] - (cs[b] - cs[a]) / (b - a)); }
    let m = 0, v = 0; for (let t = 0; t < T; t++) m += on[t]; m /= T; for (let t = 0; t < T; t++) v += (on[t] - m) ** 2; const sd = Math.sqrt(v / T) || 1;
    for (let t = 0; t < T; t++) on[t] /= sd;
    return { on, rms, fps };
  }

  // Local tempo: windowed autocorrelation + Viterbi path
  function localTempo(o, fps) {
    const T = o.length, lagMin = Math.floor(fps * 60 / 240), lagMax = Math.ceil(fps * 60 / 45);
    const W = Math.round(8 * fps), hop = Math.round(fps), nW = Math.max(1, Math.ceil(T / hop)), NL = lagMax - lagMin + 1, maxL = 2 * lagMax;
    const win = new Float64Array(W); for (let i = 0; i < W; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / W);
    const seg = new Float64Array(W + maxL + 1), a = new Float64Array(maxL + 1), S = [];
    for (let k = 0; k < nW; k++) {
      const s0 = k * hop - (W >> 1); let mean = 0, cnt = 0;
      for (let i = 0; i < W + maxL + 1; i++) { const j = s0 + i; seg[i] = j >= 0 && j < T ? o[j] : 0; if (i < W) { mean += seg[i]; cnt++; } }
      mean /= cnt; for (let i = 0; i < seg.length; i++) seg[i] -= mean;
      for (let L = lagMin; L <= maxL; L++) { let sum = 0; for (let i = 0; i < W; i++) sum += win[i] * seg[i] * seg[i + L]; a[L] = sum; }
      const sc = new Float32Array(NL);
      for (let L = lagMin; L <= lagMax; L++) sc[L - lagMin] = Math.max(0, a[L] + 0.5 * a[2 * L]);
      S.push(sc);
    }
    // global
    const tot = new Float64Array(NL);
    for (const sc of S) { let mx = 0; for (const v of sc) mx = Math.max(mx, v); if (mx > 0) for (let i = 0; i < NL; i++) tot[i] += sc[i] / mx; }
    let gi = 0, gb = -1;
    for (let i = 0; i < NL; i++) { const bpm = 60 * fps / (i + lagMin), w = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2), v = tot[i] * w; if (v > gb) { gb = v; gi = i; } }
    const gl = gi + lagMin;
    // viterbi in [gl/1.45, gl*1.45]
    const lo = Math.max(lagMin, Math.floor(gl / 1.45)), hi = Math.min(lagMax, Math.ceil(gl * 1.45)), M = hi - lo + 1;
    const pen = (x, y) => Math.min(0.12 * Math.abs(Math.log(x / y)) / 0.02, 1.2);
    let D = new Float64Array(M), back = [];
    for (let k = 0; k < nW; k++) {
      const sc = S[k]; let mx = 0; for (let i = lo; i <= hi; i++) mx = Math.max(mx, sc[i - lagMin]);
      const nd = new Float64Array(M), bk = new Int32Array(M);
      for (let i = 0; i < M; i++) {
        let best = -Infinity, bi = i;
        if (k) for (let j = 0; j < M; j++) { const v = D[j] - pen(lo + i, lo + j); if (v > best) { best = v; bi = j; } } else best = 0;
        nd[i] = best + (mx > 1e-9 ? sc[lo + i - lagMin] / mx : 0); bk[i] = bi;
      }
      D = nd; back.push(bk);
    }
    let cur = 0; for (let i = 1; i < M; i++) if (D[i] > D[cur]) cur = i;
    const path = new Float64Array(nW);
    for (let k = nW - 1; k >= 0; k--) {
      const L = lo + cur, sc = S[k]; let fl = L;
      if (L > lagMin && L < lagMax) { const y0 = sc[L - 1 - lagMin], y1 = sc[L - lagMin], y2 = sc[L + 1 - lagMin], d = y0 - 2 * y1 + y2; if (d < 0) fl = L + Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / d)); }
      path[k] = fl; cur = back[k][cur];
    }
    const sm = path.map((_, k) => median([path[Math.max(0, k - 2)], path[Math.max(0, k - 1)], path[k], path[Math.min(nW - 1, k + 1)], path[Math.min(nW - 1, k + 2)]]));
    const per = new Float32Array(T);
    for (let t = 0; t < T; t++) { const x = t / hop, k = Math.min(nW - 1, Math.floor(x)), k2 = Math.min(nW - 1, k + 1), f = x - k; per[t] = sm[k] * (1 - f) + sm[k2] * f; }
    return { per, globalBpm: 60 * fps / gl };
  }

  // Ellis-style DP beat tracker with a time-varying period
  function trackBeats(o, per, fps, alpha) {
    const T = o.length, C = new Float64Array(T), B = new Int32Array(T).fill(-1);
    for (let t = 0; t < T; t++) {
      const P = per[t], a = Math.max(0, t - Math.round(2 * P)), b = t - Math.round(P / 2);
      let best = -Infinity, bi = -1;
      for (let s = a; s <= b; s++) { const v = C[s] - alpha * Math.log((t - s) / P) ** 2; if (v > best) { best = v; bi = s; } }
      if (bi >= 0 && best > 0) { C[t] = o[t] + best; B[t] = bi; } else C[t] = o[t];
    }
    const P = per[T - 1]; let e = T - 1;
    for (let t = Math.max(0, T - Math.round(P)); t < T; t++) if (C[t] > C[e]) e = t;
    const fr = []; while (e >= 0) { fr.push(e); e = B[e]; } fr.reverse();
    return fr.map(f => {
      let m = f; for (let d = -2; d <= 2; d++) { const j = f + d; if (j > 0 && j < T - 1 && o[j] > o[m]) m = j; }
      let dl = 0; if (m > 0 && m < T - 1) { const y0 = o[m - 1], y1 = o[m], y2 = o[m + 1], dd = y0 - 2 * y1 + y2; if (dd < 0) dl = Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / dd)); }
      return { t: (m + dl) / fps + 0.0116, s: o[m] };
    });
  }

  // Tempo map from beat times (seconds in the original audio)
  function buildMap(beats, o) {
    const n = beats.length; if (n < 2) return null;
    const prec = o.prec, tol = o.tol / 1000;
    const segment = (s, mode, g0 = s[0]) => {
      const segs = []; let i = 0, g = g0;
      const bpmFor = (j) => rnd(60 * (j - i) / (s[j] - g), prec);
      const fits = (j, bpm) => { const P = 60 / bpm; for (let m = i + 1; m <= j; m++) if (Math.abs(g + (m - i) * P - s[m]) > tol) return false; return true; };
      while (i < n - 1) {
        let best, bb;
        if (mode === 'auto') {
          best = i + 1; bb = bpmFor(best); let fails = 0;
          for (let j = i + 2; j < n; j++) { const b = bpmFor(j); if (b > 0 && fits(j, b)) { best = j; bb = b; fails = 0; } else if (++fails > 3) break; }
        } else { best = Math.min(n - 1, i + (mode === 'bar' ? Math.max(1, o.bpb | 0) : 1)); bb = bpmFor(best); }
        segs.push({ i, g, bpm: bb, dur: s[best] - s[i] }); g += (best - i) * 60 / bb; i = best;
      }
      return segs;
    };
    // base BPM = tempo of the longest steady stretch (summed over equal BPMs)
    let base = o.base;
    if (!(base > 0)) {
      const tally = new Map();
      for (const sg of segment(beats, 'auto')) { const key = sg.bpm.toFixed(6); tally.set(key, (tally.get(key) || 0) + sg.dur); }
      let bd = -1; for (const [key, d] of tally) if (d > bd) { bd = d; base = +key; }
    }
    const P0 = 60 / base;
    let k, pad, lead = base;
    if (o.start === 'sil') {
      // exact silence: first beat snaps to the nearest grid beat, a lead-in BPM from beat 0 makes it line up
      pad = Math.max(o.sil / 1000, 0.01 - beats[0]);
      const s0 = beats[0] + pad;
      k = Math.max(1, Math.round(s0 / P0));
      lead = rnd(60 * k / s0, 0.001);
      if (Math.abs(lead - base) < prec / 2) lead = base;
    } else {
      k = Math.max(0, o.target | 0); pad = k * P0 - beats[0];
      if (pad < -1e-9 && !o.trim && -pad > (o.silent || 0)) { k = Math.max(k, Math.ceil(beats[0] / P0 - 1e-9)); pad = k * P0 - beats[0]; }
    }
    const s = beats.map(t => t + pad);
    const segs = segment(s, o.mode, k * 60 / lead);
    const events = [{ beat: 0, time: 0, bpm: lead }];
    if (lead !== base) events.push({ beat: k, time: k * 60 / lead, bpm: base });
    for (const sg of segs) {
      const last = events[events.length - 1], e = { beat: k + sg.i, time: sg.g, bpm: sg.bpm };
      if (last.beat === e.beat && events.length > 1) { events[events.length - 1] = e; if (Math.abs(e.bpm - events[events.length - 2].bpm) <= prec / 2) events.pop(); }
      else if (Math.abs(e.bpm - last.bpm) > prec / 2) events.push(e);
    }
    const map = { base, k, pad, events, beats: s };
    const errs = s.map((t, j) => beatToTime(map, k + j) - t);
    map.maxErr = Math.max(...errs.map(Math.abs)); map.errs = errs;
    return map;
  }

  function beatToTime(map, b) {
    const ev = map.events; let j = 0; while (j + 1 < ev.length && ev[j + 1].beat <= b) j++;
    return ev[j].time + (b - ev[j].beat) * 60 / ev[j].bpm;
  }
  function timeToBeat(map, t) {
    const ev = map.events; let j = 0; while (j + 1 < ev.length && ev[j + 1].time <= t) j++;
    return ev[j].beat + (t - ev[j].time) * ev[j].bpm / 60;
  }

  return { resample, onsetEnv, localTempo, trackBeats, buildMap, beatToTime, timeToBeat, median, tick };
})();
