# Zoom Recording — Pick What You Download

Zoom's cloud recording page gives you one button: **Download (5 files)**. Click it and you get all five — the main recording, the speaker-only cut, the gallery grid, the audio, the transcript — usually several gigabytes, with filenames like `GMT20260318-140233_Recording_gvo_1920x1200.mp4` that tell you nothing.

This userscript replaces that button with a picker. Every file is described in plain English, with its size and its own download button.

<!-- Replace with a real screenshot once you have one:
![The picker](docs/screenshot.png)
-->

```
This recording has 5 files

  Main Recording                      Recommended   Video   1.7 GB
  Screen share and the speaker's face together. The complete
  version — almost always the one you want.
  GMT20260318-140233_Recording_1920x1200.mp4        [ Download ] [ Open in tab ]

  Gallery View                                      Video   1.2 GB
  The grid of everyone's cameras. No screen share.
  GMT20260318-140233_Recording_gvo_1920x1200.mp4    [ Download ] [ Open in tab ]

  Audio Only                                        Audio    38 MB
  M4A audio track. Small file — good for transcription or
  listening back.
  GMT20260318-140233_Recording.m4a                  [ Download ] [ Open in tab ]

  Transcript                                        Text     91 KB
  Timestamped text of everything said, as a VTT subtitle file.
  GMT20260318-140233_Recording.transcript.vtt       [ Download ] [ Open in tab ]
```

---

## Install

**Step 1 — install a userscript manager.** Pick the one for your browser:

| Browser | Extension |
| --- | --- |
| Chrome / Edge / Brave | [Tampermonkey](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo) |
| Firefox | [Tampermonkey](https://addons.mozilla.org/firefox/addon/tampermonkey/) or [Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/) |
| Safari | [Userscripts](https://apps.apple.com/app/userscripts/id1463298887) |

**Step 2 — install the script.** Click this link:

### → [Install Zoom Recording Picker](https://raw.githubusercontent.com/HyperBioGhost/zoom-recording-picker/main/zoom-recording-picker.user.js)

Your userscript manager opens an install page showing what the script does and what permissions it wants. Click **Install**. That's it.

**Step 3 — use it.** Open any Zoom cloud recording page and click Zoom's own **Download** button. The picker opens instead of five downloads starting.

### Updates

Automatic. Tampermonkey re-checks this repo on its own schedule (roughly daily) and upgrades silently when a new version ships. Nothing to do — you don't need to reinstall, and you won't be asked.

To force a check now: Tampermonkey dashboard → **Installed userscripts** → click the ⟳ icon on the last-updated column.

---

## What it does

Zoom hands out its download URLs only while its own click handler runs, and each URL carries a single-use token. So the script doesn't block the button — it lets the handler run, quietly catches the URLs it generates, and stops the actual transfers from starting. Your tokens stay unspent until you pick a file.

Concretely:

- **Reads the filenames Zoom generates** and translates the suffixes. `_gvo` is the gallery grid, `_as` is the active speaker, `_avo` is the speaker's camera with the screen share stripped out, no suffix at all is the composite everyone actually wants. That last one is marked **Recommended**.
- **Downloads through your userscript manager**, not the page. Zoom's media redirects to S3/CloudFront with no CORS headers, so an ordinary in-page fetch fails; `GM_download` runs outside that restriction. You get a real progress bar and the file lands in your normal downloads folder.
- **Cancels cleanly.** While a file is downloading its button becomes a red **Cancel**, which aborts the transfer for real. Misclicked a 3 GB file? Stop it.
- **Shows its work.** A collapsible "What did the script see?" panel lists every URL it noticed, whether it matched, and how many times it appeared. Useful when a file you expected isn't listed.
- **Has an escape hatch.** A "let Zoom download everything" link re-fires the original button with all interception disabled, so you're never worse off than before installing. It's offered whenever there's something to re-fire — including when the picker caught nothing at all, which is when you're most likely to want it.

The UI lives in a shadow root with `all: initial`, so Zoom's stylesheets can't reach in and Zoom's page can't see it.

---

## Privacy

The script talks to exactly two hosts: the Zoom page you're already on, and whatever CDN Zoom redirects its media to. There is no analytics, no telemetry, no remote config, no external endpoint of any kind. Nothing is stored anywhere except a list of the current page's files in `sessionStorage`, which your browser discards when you close the tab.

It runs only on `/rec/` paths — the recording pages. Not on Zoom meetings, not on the rest of the site.

### About `@connect *`

The script requests `@connect *`, which lets it download from any host. This looks broad and is worth explaining: Zoom's media URLs redirect to hosts that vary by account, region, and datacenter — `ssrweb.zoom.us`, various CloudFront distributions, S3 buckets — and the set changes without notice. A narrower allowlist would silently break for someone whose account happens to sit behind a host that isn't on it. Every URL passed to a download is one the script captured from the Zoom page itself; it never constructs a destination of its own.

---

## Troubleshooting

**The picker doesn't open when I click Download.**
Check that the script is enabled for the page — Tampermonkey's toolbar icon shows a count badge when a script is active. If it shows nothing, the URL may not match; the script covers `/rec/*` on `zoom.us`, `zoom.com`, and `zoomgov.com`. If your company uses a vanity domain that isn't one of those, open an issue with the hostname.

**A file I know exists isn't in the list.**
Open **What did the script see?** at the bottom of the panel. If the file's URL is there but marked as not matched, that's a detection gap — open an issue and paste the log. If the URL isn't there at all, Zoom didn't generate it; try **Ask Zoom for the list**, which queries Zoom's own file-list API directly.

**A download fails or says the link expired.**
Usually a spent token. Click **Refresh list from Zoom** at the bottom of the panel, then download again. If that doesn't help, reload the recording page and click Download to get a fresh set of links. As a last resort use **Open in tab** on that row and save with your browser's own save dialog.

Note that small files are legitimately small — a short chat log can be a couple of hundred bytes and a brief transcript under a kilobyte. Those are complete files, not failures.

**I installed from a downloaded file and nothing happens.**
Chrome refuses `file://` userscript installs unless you enable *Allow access to file URLs* on the Tampermonkey extension. Install from the link above instead — it avoids the problem entirely and gets you auto-updates.

---

## Development

Single file, no build step, no dependencies. Edit `zoom-recording-picker.user.js` and check it parses:

```sh
node --check zoom-recording-picker.user.js
```

To test a local copy without breaking your installed version, disable the installed one in the Tampermonkey dashboard first, then create a new script and paste yours in.

When you change behaviour, bump `@version` in the metadata block. That number is what triggers auto-update for everyone else — an unbumped change ships to nobody.

Pull requests welcome, particularly for filename patterns from Zoom configurations I can't see: enterprise accounts, non-English locales, and anything on `zoomgov.com`.

---

## License

MIT — see [LICENSE](LICENSE).

Not affiliated with, endorsed by, or connected to Zoom Video Communications, Inc. It reads a page you already have access to and downloads files you are already entitled to download.

[//]: # (そうしろと囁くのよ、私のゴーストが)
