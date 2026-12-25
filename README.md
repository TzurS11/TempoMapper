# Tempo mapper

A browser tool for Beat Saber mapping in ChroMapper. Drop in a song and it:

- tracks every beat, including songs whose tempo drifts (live drummers, older recordings) or jumps suddenly
- finds the base BPM (the tempo of the longest steady section)
- lists every BPM change as *grid beat → BPM*
- pads or trims the start so the first beat lands on the beat you choose (or adds an exact amount of silence)
- plays the song with clicks on the exported grid so you can check it by ear
- exports the padded song as **OGG Vorbis** (quality 5/7/9), encoded locally with libvorbis compiled to WebAssembly
- exports a zip containing the padded WAV, v3 `bpmEvents` JSON, v4 `AudioData` JSON and a text list

Everything runs locally in the browser. No audio is uploaded anywhere. The page loads Google Tag Manager (container `GTM-M4C9PPF8`) for site analytics; that's set in the `<head>` of `index.html`.

## Files

```
index.html       page markup
css/style.css    styles
js/engine.js     audio analysis: onset detection, tempo estimation, beat tracking, tempo map (no DOM)
js/app.js        UI: loading, playback, waveform/tempo drawing, exports
js/restore.js    keeps settings across reloads when hosted as a Claude artifact; inert elsewhere
js/vendor/       wasm-media-encoders 0.7.0 (MIT): UMD loader + ogg-wasm.js (libvorbis WASM as base64, loaded on first OGG export)
```

There's no build step. The only third-party code is the vendored Vorbis encoder in `js/vendor/`. Everything is static files.

## Run locally

Just open `index.html`: everything, including OGG export, runs in the browser with no server. To test it the way GitHub Pages serves it, you can also run a local static server:

```
npx serve .
```

or

```
python -m http.server
```

## Publish on GitHub Pages

1. Push this folder to a GitHub repository.
2. In the repo, go to **Settings → Pages**, set **Source** to *Deploy from a branch*, then pick `main` and `/ (root)`.
3. The site appears at `https://<user>.github.io/<repo>/`.

## How it works

1. **Onsets.** A spectral-flux envelope on 48 log-spaced bands (22.05 kHz, 5.8 ms hop).
2. **Local tempo.** Windowed autocorrelation (8 s windows, 1 s hop), followed by a Viterbi path that allows gradual drift and occasional jumps.
3. **Beats.** Dynamic-programming beat tracking (Ellis-style) with a time-varying beat period. Beat times are corrected for the analysis window's latency.
4. **Tempo map.** Beats are grouped into constant-BPM segments that stay within the tolerance. Each segment ends exactly on a detected beat, so rounding errors never accumulate.

## Using the output in ChroMapper

- Set the song BPM to the **base BPM** and load the exported OGG (rename it to `.egg` if you like).
- **v3 maps:** replace `bpmEvents` in each difficulty `.dat` with the exported array.
- **v4 maps:** replace `bpmData` in `AudioData.dat`. Sample positions assume 44.1 kHz.
