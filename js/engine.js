// Tempo mapper — audio analysis engine (no DOM access).
// Onset detection -> tempogram -> tempo candidates + tempo path (Viterbi) -> DP beat tracking -> tempo map.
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
    const o = new Float32Array(T), rms = new Float32Array(T), lo = new Float32Array(T);
    const LOB = Math.floor(NB * Math.log(130 / f0) / Math.log(f1 / f0)); // bands below ~130 Hz: kick drum
    for (let t = 0; t < T; t++) {
      const s = t * H - N / 2; let e = 0;
      for (let i = 0; i < N; i++) { const j = s + i; const v = j >= 0 && j < x.length ? x[j] * g : 0; re[i] = v * win[i]; im[i] = 0; e += v * v; }
      rms[t] = Math.sqrt(e / N);
      fft(re, im); cur.fill(0);
      for (let k = 1; k <= N / 2; k++) { const b = band[k]; if (b >= 0) cur[b] += Math.hypot(re[k], im[k]); }
      let f = 0;
      let fl = 0;
      for (let b = 0; b < NB; b++) { const c = Math.log1p(10 * cur[b]); const d = c - prev[b]; if (d > 0) { f += d; if (b <= LOB) fl += d; } prev[b] = c; }
      o[t] = t ? f : 0; lo[t] = t ? fl : 0;
      if (t % 4000 === 0) { prog(t / T); await tick(); }
    }
    // remove slow trend, normalise
    const fps = sr / H, w = Math.round(fps * 0.5), on = new Float32Array(T);
    let acc = 0; const cs = new Float64Array(T + 1); for (let t = 0; t < T; t++) { acc += o[t]; cs[t + 1] = acc; }
    for (let t = 0; t < T; t++) { const a = Math.max(0, t - w), b = Math.min(T, t + w + 1); on[t] = Math.max(0, o[t] - (cs[b] - cs[a]) / (b - a)); }
    let m = 0, v = 0; for (let t = 0; t < T; t++) m += on[t]; m /= T; for (let t = 0; t < T; t++) v += (on[t] - m) ** 2; const sd = Math.sqrt(v / T) || 1;
    for (let t = 0; t < T; t++) on[t] /= sd;
    return { on, rms, fps, lo };
  }

  // Tempogram: for each 8 s window (1 s hop), how periodic the onsets are at each tempo.
  // Tempo axis is log-spaced (0.5% steps, 50-250 BPM); scores are normalised by window energy,
  // so a breakdown with no rhythm scores low everywhere instead of producing random peaks.
  const TG_MIN = 50, TG_MAX = 250, TG_STEP = Math.log(1.005);
  function tempogram(o, fps) {
    const T = o.length, W = Math.round(8 * fps), hop = Math.round(fps), nW = Math.max(1, Math.ceil(T / hop));
    const M = Math.floor(Math.log(TG_MAX / TG_MIN) / TG_STEP) + 1, bpm = new Float64Array(M);
    for (let i = 0; i < M; i++) bpm[i] = TG_MIN * Math.exp(i * TG_STEP);
    const maxL = Math.ceil(2 * 60 * fps / TG_MIN) + 2, lagMin = Math.floor(60 * fps / TG_MAX) - 1;
    const win = new Float64Array(W); for (let i = 0; i < W; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / W);
    const seg = new Float64Array(W + maxL + 1), a = new Float64Array(maxL + 1), S = [];
    const A = L => { const i = Math.floor(L), f = L - i; return a[i] * (1 - f) + a[i + 1] * f; };
    for (let k = 0; k < nW; k++) {
      const s0 = k * hop - (W >> 1); let mean = 0;
      for (let i = 0; i < seg.length; i++) { const j = s0 + i; seg[i] = j >= 0 && j < T ? o[j] : 0; if (i < W) mean += seg[i]; }
      mean /= W; for (let i = 0; i < seg.length; i++) seg[i] -= mean;
      let e = 0; for (let i = 0; i < W; i++) e += win[i] * seg[i] * seg[i];
      for (let L = lagMin; L <= maxL; L++) { let sum = 0; for (let i = 0; i < W; i++) sum += win[i] * seg[i] * seg[i + L]; a[L] = sum; }
      const sc = new Float32Array(M);
      if (e > 1e-9) for (let i = 0; i < M; i++) { const L = 60 * fps / bpm[i]; sc[i] = Math.max(0, (A(L) + 0.5 * A(2 * L)) / e); }
      S.push(sc);
    }
    return { S, bpm, nW, hop, T, fps, M };
  }

  // Whole-song tempo candidates (like ArrowVortex's list): peaks of the summed tempogram,
  // weighted towards typical mapping tempos (centre 145 BPM) to settle half/double ambiguity.
  function tempoCandidates(tg) {
    const { S, bpm, M } = tg, tot = new Float64Array(M);
    for (const sc of S) for (let i = 0; i < M; i++) tot[i] += sc[i];
    const w = tot.map((v, i) => v * Math.exp(-0.5 * (Math.log2(bpm[i] / 145) / 0.6) ** 2));
    const peaks = [];
    for (let i = 2; i < M - 2; i++) {
      if (!(w[i] > 0) || w[i] < w[i - 1] || w[i] < w[i + 1] || w[i] < w[i - 2] || w[i] < w[i + 2]) continue;
      const d = w[i - 1] - 2 * w[i] + w[i + 1], f = d < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (w[i - 1] - w[i + 1]) / d)) : 0;
      peaks.push({ bpm: TG_MIN * Math.exp((i + f) * TG_STEP), score: w[i] });
    }
    peaks.sort((x, y) => y.score - x.score);
    const out = [];
    for (const p of peaks) { if (out.some(q => Math.abs(Math.log(p.bpm / q.bpm)) < 0.03)) continue; out.push(p); if (out.length === 4) break; }
    const sum = out.reduce((s, p) => s + p.score, 0) || 1;
    return out.map(p => ({ bpm: p.bpm, conf: p.score / sum }));
  }

  // Tempo over time, kept within ±40% of the chosen tempo (so it can't flip octave).
  // Small drift is cheap, a real jump costs as much as several seconds of evidence, so it
  // only happens when the music really changes tempo and stays there.
  function tempoPath(tg, center) {
    const { S, bpm, nW, hop, T, fps, M } = tg;
    let lo = 0, hi = M - 1; while (lo < M - 1 && bpm[lo] < center / 1.4) lo++; while (hi > 0 && bpm[hi] > center * 1.4) hi--;
    const N = hi - lo + 1, K = 8, STEP = 0.03, JUMP = 2.5;
    let D = new Float64Array(N); const back = [];
    for (let k = 0; k < nW; k++) {
      const sc = S[k], nd = new Float64Array(N), bk = new Int32Array(N);
      let mj = 0; for (let j = 1; j < N; j++) if (D[j] > D[mj]) mj = j;
      for (let i = 0; i < N; i++) {
        let best = D[mj] - JUMP, bi = mj;
        for (let j = Math.max(0, i - K); j <= Math.min(N - 1, i + K); j++) { const v = D[j] - STEP * Math.abs(i - j); if (v > best) { best = v; bi = j; } }
        nd[i] = best + sc[lo + i]; bk[i] = bi;
      }
      D = nd; back.push(bk);
    }
    let cur = 0; for (let i = 1; i < N; i++) if (D[i] > D[cur]) cur = i;
    const path = new Float64Array(nW);
    const str = new Float64Array(nW);
    for (let k = nW - 1; k >= 0; k--) { path[k] = bpm[lo + cur]; str[k] = S[k][lo + cur]; cur = back[k][cur]; }
    const sm = path.map((_, k) => median([path[Math.max(0, k - 2)], path[Math.max(0, k - 1)], path[k], path[Math.min(nW - 1, k + 1)], path[Math.min(nW - 1, k + 2)]]));
    const per = new Float32Array(T);
    for (let t = 0; t < T; t++) { const x = t / hop, k = Math.min(nW - 1, Math.floor(x)), k2 = Math.min(nW - 1, k + 1), f = x - k; per[t] = 60 * fps / (sm[k] * (1 - f) + sm[k2] * f); }
    // rhythm strength at the chosen tempo, per second of audio, relative to the song median
    const ms = median(Array.from(str).filter(v => v > 0)) || 1;
    return { per, path: sm, strength: Array.from(str, v => v / ms), hop, fps };
  }

  // Steady-tempo fit over the whole song (the ArrowVortex approach): fold the onsets at a candidate
  // period and look for the BPM whose fold gives the sharpest peak; the peak gives the phase. The kick
  // band is weighted in so the phase lands on the beat, not on offbeat hats. Then every 8 s window is
  // checked: if the strongly rhythmic windows sit on that same grid, the song is steady.
  function constantFit(env, center, tol) {
    const { on, lo, fps } = env, T = on.length, NB = 128;
    let mOn = 0, mLo = 0; for (let t = 0; t < T; t++) { mOn += on[t]; mLo += lo[t]; }
    const wl = mLo > 0 ? mOn / mLo : 0, x = new Float32Array(T);
    for (let t = 0; t < T; t++) x[t] = on[t] + wl * lo[t];
    const fold = (b, a0 = 0, a1 = T) => {
      const p = 60 * fps / b, h = new Float64Array(NB);
      for (let t = a0; t < a1; t++) { const q = (t / p) % 1 * NB, i = q | 0, f = q - i; h[i] += x[t] * (1 - f); h[(i + 1) % NB] += x[t] * f; }
      return h;
    };
    const peak = h => {
      let best = -1, bi = 0, sum = 0; const v = i => h[(i + NB) % NB];
      for (let i = 0; i < NB; i++) { sum += h[i]; const s = v(i - 1) + 2 * v(i) + v(i + 1); if (s > best) { best = s; bi = i; } }
      const y0 = v(bi - 1), y1 = v(bi), y2 = v(bi + 1), d = y0 - 2 * y1 + y2, dl = d < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / d)) : 0;
      return { phase: ((bi + dl) / NB + 1) % 1, sharp: sum > 0 ? best / 4 / (sum / NB) : 0 };
    };
    const score = b => peak(fold(b)).sharp;
    let bb = center, bs = -1;
    for (let b = center * 0.98; b <= center * 1.02; b += 0.02) { const s = score(b); if (s > bs) { bs = s; bb = b; } }
    for (let b = bb - 0.03; b <= bb + 0.03; b += 0.002) { const s = score(b); if (s > bs) { bs = s; bb = b; } }
    const w = Math.round(bb); if (Math.abs(w - bb) < 0.15 && score(w) >= 0.97 * bs) bb = w;
    const P = 60 / bb, pf = 60 * fps / bb, g = peak(fold(bb)), t0 = g.phase * pf / fps + 0.0116;
    // section-by-section check. A window disagrees if it prefers another tempo, or sits on the same tempo
    // but drifted off the grid. Exactly half a beat off is offbeat-only material (ambiguous), not counted.
    // Steady = no sustained disagreement (see below) and at most 25% of windows disagree.
    const W = Math.round(8 * fps), H = Math.round(4 * fps), wins = [], rec = []; let strong = 0, agree = 0;
    for (let a = 0; a + W <= T; a += H) {
      const pk = peak(fold(bb, a, a + W)); if (pk.sharp < 1.8) { rec.push(null); continue; }
      strong++;
      let lb = bb, ls = pk.sharp; for (let b = bb / 1.3; b <= bb * 1.3; b += bb * 0.002) { const q = peak(fold(b, a, a + W)).sharp; if (q > ls) { ls = q; lb = b; } }
      let d = (pk.phase - g.phase) % 1; if (d > 0.5) d -= 1; if (d < -0.5) d += 1;
      const ms = d * P, otherTempo = Math.abs(lb / bb - 1) > 0.015 && pk.sharp < 0.8 * ls && Math.abs(Math.log2(lb / bb)) % 1 > 0.05;
      let v;
      if (otherTempo) v = 'x';
      else if (Math.abs(ms) <= 1.5 * tol) v = 'ok';
      else if (Math.abs(Math.abs(ms) - P / 2) <= 1.5 * tol) v = 'half';
      else v = 'x';
      if (v === 'ok') agree++;
      rec.push(v === 'x' ? { lb: otherTempo ? lb : 0 } : { ok: 1 });
      wins.push(v === 'x' && otherTempo ? 'bpm' + lb.toFixed(1) : v === 'x' ? (ms * 1000).toFixed(0) + 'ms' : v);
    }
    // a real change shows in neighbouring windows that agree with each other (same other tempo, or both drifted)
    let bad = 0, sustained = false;
    for (let i = 0; i < rec.length; i++) { const r = rec[i]; if (!r || r.ok) continue; bad++; const q = rec[i + 1];
      if (q && !q.ok && (r.lb === 0) === (q.lb === 0) && (r.lb === 0 || Math.abs(r.lb / q.lb - 1) < 0.02)) sustained = true; }
    const constant = strong >= 3 && !sustained && bad <= 0.25 * strong;
    return { bpm: bb, t0, P, constant, agree: strong ? (strong - bad) / strong : 0, strong, wins };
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

  // On-beat or off-beat? Offbeat bass and hi-hats can pull the tracker half a beat off.
  // The tracker keeps whatever phase it has until it slips, so the beats are split into runs at slips
  // (an interval far from its neighbours), and the kick drum (low-band onsets) decides each run as a
  // whole: if its kicks sit on the midpoints, the run moves to the midpoints. Kick-less runs stay put.
  function fixPhase(beats, env) {
    const { lo, on, fps } = env, T = lo.length, n = beats.length;
    if (n < 8) return { beats, shifted: 0 };
    const at = (arr, t) => { const f = Math.round((t - 0.0116) * fps); let m = 0; for (let d = -2; d <= 2; d++) { const j = f + d; if (j >= 0 && j < T && arr[j] > m) m = arr[j]; } return m; };
    const kOn = beats.map(b => at(lo, b.t)), kOff = beats.map((b, i) => i + 1 < n ? at(lo, (b.t + beats[i + 1].t) / 2) : 0);
    const avg = kOn.concat(kOff).reduce((x, y) => x + y, 0) / (2 * n) || 1;
    const iv0 = []; for (let i = 0; i + 1 < n; i++) iv0.push(beats[i + 1].t - beats[i].t);
    const flip = new Uint8Array(n); let shifted = 0, start = 0;
    const decide = (a, z) => { // beats a..z-1 (midpoints exist up to n-2)
      let x = 0, y = 0, c = 0; for (let j = a; j < Math.min(z, n - 1); j++) { x += kOn[j]; y += kOff[j]; c++; }
      if (c >= 4 && y > 1.4 * x && (x + y) / c > 0.25 * avg) for (let j = a; j < Math.min(z, n - 1); j++) { flip[j] = 1; shifted++; }
    };
    for (let i = 0; i < iv0.length; i++) {
      const P = median(iv0.slice(Math.max(0, i - 8), i + 9));
      if (Math.abs(iv0[i] / P - 1) > 0.08) { decide(start, i + 1); start = i + 1; }
    }
    decide(start, n);
    if (!shifted) return { beats, shifted: 0 };
    let out = [];
    for (let i = 0; i < n; i++) { if (flip[i]) { const t = (beats[i].t + beats[i + 1].t) / 2; out.push({ t, s: at(on, t) }); } else out.push(beats[i]); }
    // where a shifted run meets an unshifted one, a gap of ~2 beats or ~0 appears: fill or drop
    const iv = []; for (let i = 1; i < out.length; i++) iv.push(out[i].t - out[i - 1].t);
    const clean = [out[0]];
    for (let i = 1; i < out.length; i++) {
      const P = median(iv.slice(Math.max(0, i - 9), i + 8)), d = out[i].t - clean[clean.length - 1].t;
      if (d < 0.5 * P) continue;
      if (d > 1.5 * P) { const k = Math.round(d / P); for (let j = 1; j < k; j++) { const t = clean[clean.length - 1].t + d / k; clean.push({ t, s: at(on, t) }); } }
      clean.push(out[i]);
    }
    return { beats: clean, shifted };
  }

  // How much rhythm is around each beat (0..1+): low in breakdowns, so those beats don't force BPM changes.
  // Also distrusts beats whose spacing jumps away from their neighbours (where the tracker slipped).
  function beatConfidence(beats, tp) {
    const s = beats.map(b => b.s), med = median(s) || 1, n = beats.length;
    const iv = []; for (let i = 0; i + 1 < n; i++) iv.push(beats[i + 1].t - beats[i].t);
    return s.map((_, i) => {
      let c = median(s.slice(Math.max(0, i - 4), i + 5)) / med;
      if (tp) { const k = Math.min(tp.strength.length - 1, Math.max(0, Math.round((beats[i].t - 0.0116) * tp.fps / tp.hop))); c = Math.min(c, tp.strength[k]); }
      const P = median(iv.slice(Math.max(0, i - 8), i + 8));
      const dev = j => j >= 0 && j < iv.length && Math.abs(iv[j] / P - 1) > 0.06;
      if (dev(i - 1) && dev(i)) c = 0;
      return c;
    });
  }

  // Tempo map from beat times (seconds in the original audio)
  function buildMap(beats, o, conf) {
    const n = beats.length; if (n < 2) return null;
    const prec = o.prec, tol = o.tol / 1000;
    // Start the grid from a line fitted through the first 16 beats, not the single (jittery) first beat.
    beats = beats.slice();
    { const m = Math.min(16, n); let si = 0, st = 0, sii = 0, sit = 0;
      for (let i = 0; i < m; i++) { si += i; st += beats[i]; sii += i * i; sit += i * beats[i]; }
      const den = m * sii - si * si; if (m >= 4 && den > 0) { const slope = (m * sit - si * st) / den, icpt = (st - slope * si) / m; if (Math.abs(icpt - beats[0]) < tol) beats[0] = icpt; } }
    // Greedy segmentation. Each section is a least-squares fit of all its beats, pivoting on where the
    // grid already is (g), so the grid stays continuous. Up to 3% of beats may miss by up to 3x the
    // tolerance (a stray detection must not cause a BPM change). Whole/half BPMs are preferred when they fit.
    // Beats in stretches with no rhythm (breakdowns) are not trusted: they neither shape nor break a section.
    const ok = beats.map((_, m) => !conf || m === 0 || conf[m] >= 0.35);
    const segment = (s, mode, g0 = s[0]) => {
      const segs = []; let i = 0, g = g0;
      const W = new Float64Array(n + 1), WI = new Float64Array(n + 1), WII = new Float64Array(n + 1), PS = new Float64Array(n + 1), PM = new Float64Array(n + 1);
      for (let m = 0; m < n; m++) { const w = ok[m] ? 1 : 0; W[m + 1] = W[m] + w; WI[m + 1] = WI[m] + w * m; WII[m + 1] = WII[m] + w * m * m; PS[m + 1] = PS[m] + w * s[m]; PM[m + 1] = PM[m] + w * m * s[m]; }
      const sum = (A, j) => A[j + 1] - A[i + 1];
      const check = (j, bpm) => {
        const P = 60 / bpm, allow = Math.floor((j - i) * 0.03); let bad = 0;
        for (let m = i + 1; m <= j; m++) { if (!ok[m]) continue; const r = Math.abs(g + (m - i) * P - s[m]); if (r > tol) { if (r > 3 * tol || ++bad > allow) return false; } }
        return Math.abs(g + (j - i) * P - s[j]) <= tol; // the section must end on a beat
      };
      const fit = j => {
        if (!ok[j]) return -1;
        const sk = sum(PM, j) - i * sum(PS, j), k1 = sum(WI, j) - i * sum(W, j), k2 = sum(WII, j) - 2 * i * sum(WI, j) + i * i * sum(W, j);
        if (!(k2 > 0)) return -1;
        const P = (sk - g * k1) / k2; if (!(P > 0)) return 0;
        const raw = 60 / P, cands = [];
        if (o.whole) { const w = Math.round(raw), h = Math.round(raw * 2) / 2; if (Math.abs(w - raw) / raw < 0.004) cands.push(w); if (h !== w && Math.abs(h - raw) / raw < 0.003) cands.push(h); }
        cands.push(rnd(raw, prec));
        for (const c of cands) if (check(j, c)) return c;
        return 0;
      };
      while (i < n - 1) {
        let best, bb;
        if (mode === 'auto') {
          best = i + 1; bb = rnd(60 / (s[i + 1] - g), prec); let fails = 0;
          for (let j = i + 2; j < n; j++) { const b = fit(j); if (b > 0) { best = j; bb = b; fails = 0; } else if (b === 0 && ++fails > 8) break; }
        } else { best = Math.min(n - 1, i + (mode === 'bar' ? Math.max(1, o.bpb | 0) : 1)); bb = rnd(60 * (best - i) / (s[best] - g), prec); }
        segs.push({ i, g, bpm: bb, dur: s[best] - s[i] }); g += (best - i) * 60 / bb; i = best;
      }
      if (mode !== 'auto' || segs.length < 2) return segs;
      // Cleanup: merge neighbouring sections whenever one BPM fits both without making any later section fail.
      const run = bounds => {
        const out = []; let fails = 0; i = bounds[0]; g = g0;
        for (let q = 1; q < bounds.length; q++) {
          const j = bounds[q]; let b = fit(j);
          if (!(b > 0)) { b = rnd(60 * (j - i) / (s[j] - g), prec); fails++; }
          out.push({ i, g, bpm: b, dur: s[j] - s[i] }); g += (j - i) * 60 / b; i = j;
        }
        return { out, fails };
      };
      let bounds = segs.map(x => x.i).concat(n - 1), cur = run(bounds);
      for (let q = 1; q < bounds.length - 1; q++) {
        const nb = bounds.slice(0, q).concat(bounds.slice(q + 1)), r = run(nb);
        if (r.fails <= cur.fails) { bounds = nb; cur = r; q--; }
      }
      return cur.out;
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
    const errs = s.map((t, j) => beatToTime(map, k + j) - t), abs = errs.filter((_, j) => ok[j]).map(Math.abs).sort((x, y) => x - y);
    map.maxErr = abs[abs.length - 1]; map.p95 = abs[Math.floor(abs.length * 0.95)]; map.errs = errs;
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

  return { resample, onsetEnv, tempogram, tempoCandidates, tempoPath, constantFit, trackBeats, fixPhase, beatConfidence, buildMap, beatToTime, timeToBeat, median, tick };
})();
