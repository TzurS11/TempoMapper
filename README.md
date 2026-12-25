# Tempo mapper

A browser tool for Beat Saber mapping in ChroMapper. Drop in a song and it:

- tracks every beat, including songs whose tempo drifts (live drummers, older recordings) or jumps suddenly
- finds the base BPM (the tempo of the longest steady section)
- lists every BPM change as *grid beat → BPM*
- pads or trims the start so the first beat lands on the beat you choose (or adds an exact amount of silence)
- plays the song with clicks on the exported grid so you can check it by ear
- has a player with separate song and metronome volumes, a scrub bar with audible scrubbing, bar/beat lights, 0.5×–1.25× speed, looping the visible part, and keyboard shortcuts (Space, ←/→ beat, Shift+←/→ bar, ↑/↓ volume, M, C, L)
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
2. **Tempo candidates.** A tempogram (autocorrelation in 8 s windows, 0.5% tempo steps, normalised by energy) is summed over the song. Its peaks, weighted towards typical mapping tempos, give a ranked candidate list (like ArrowVortex). Click one to re-track at that tempo.
3. **Steady or not?** The onsets (with the kick band weighted in) are folded at candidate periods around the top tempo, finely and preferring whole BPMs; the sharpest fold gives the BPM and the phase, as in ArrowVortex. Each 8 s section is then checked against that grid. The song counts as steady unless neighbouring sections consistently prefer another tempo or drift off the grid. Steady songs get that single grid with no changes. The Tempo setting can force either way.
4. **Tempo over time** (songs that aren't steady). A Viterbi path through the tempogram stays within ±40% of the chosen tempo. Small drift is cheap, while a jump has to be backed by several seconds of evidence, so a steady song stays steady.
5. **Beats.** Dynamic-programming beat tracking (Ellis-style) with that time-varying period, corrected for analysis latency. The kick drum (onsets below ~130 Hz) decides on-beat vs off-beat for each continuous run of beats.
6. **Tempo map.** Beats with no rhythm around them (breakdowns) or irregular spacing (tracker slips) are not trusted. The trusted beats are split into sections, each fitted by least squares while keeping the grid continuous and within the tolerance; up to 3% of beats may be stray. Whole and half BPMs are preferred when they fit, and neighbouring sections merge when one BPM fits both.

## Using the output in ChroMapper

- Set the song BPM to the **base BPM** and load the exported OGG (rename it to `.egg` if you like).
- **v3 maps:** replace `bpmEvents` in each difficulty `.dat` with the exported array.
- **v4 maps:** replace `bpmData` in `AudioData.dat`. Sample positions assume 44.1 kHz.
