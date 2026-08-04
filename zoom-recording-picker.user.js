// ==UserScript==
// @name         Zoom Recording — Pick What You Download
// @namespace    zoom-recording-picker
// @version      3.6.1
// @description  Hijacks Zoom's "Download (N files)" button and opens a picker instead: every file described in plain English, with its own download button.
// @author       HyperBioGhost
// @license      MIT
// @homepageURL  https://github.com/HyperBioGhost/zoom-recording-picker
// @supportURL   https://github.com/HyperBioGhost/zoom-recording-picker/issues
// @downloadURL  https://raw.githubusercontent.com/HyperBioGhost/zoom-recording-picker/main/zoom-recording-picker.user.js
// @updateURL    https://raw.githubusercontent.com/HyperBioGhost/zoom-recording-picker/main/zoom-recording-picker.user.js
// @icon         data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='6' fill='%230b5cff'/%3E%3Cpath d='M12 5.5v8m0 0 3.2-3.2M12 13.5 8.8 10.3M6.5 16.5h11' stroke='%23fff' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round' fill='none'/%3E%3C/svg%3E
// @match        https://*.zoom.us/rec/*
// @match        https://zoom.us/rec/*
// @match        https://*.zoom.com/rec/*
// @match        https://*.zoomgov.com/rec/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @connect      *
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ---------------------------------------------------------------------
   * Originals, captured before Zoom's bundle can touch them, so our own
   * downloads never get re-intercepted by our own patches.
   * ------------------------------------------------------------------- */
  const origAnchorClick  = HTMLAnchorElement.prototype.click;
  const origDispatchEvent = EventTarget.prototype.dispatchEvent;
  const origWindowOpen   = window.open;
  const origFormSubmit   = HTMLFormElement.prototype.submit;
  const origFetch        = window.fetch;
  const origXhrOpen      = XMLHttpRequest.prototype.open;
  const iframeSrcDesc    = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
  const origAssign  = Location.prototype.assign;
  const origReplace = Location.prototype.replace;

  const GMX = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest
            : (typeof GM !== 'undefined' && GM.xmlHttpRequest) ? GM.xmlHttpRequest : null;
  const GMD = typeof GM_download === 'function' ? GM_download
            : (typeof GM !== 'undefined' && GM.download) ? GM.download : null;

  /* =====================================================================
   * URL DETECTION
   *
   * v2 only matched the path /rec/download/ — too narrow. Zoom serves the
   * actual bytes from other hosts (ssrweb.zoom.us and friends) with the
   * filename sitting in the path, so those slipped through untouched.
   *
   * Three independent signals now, any one is enough:
   *   1. a known Zoom download path
   *   2. a Zoom recording filename anywhere in the URL
   *   3. a media/text file extension on a Zoom-ish host
   * =================================================================== */
  /* Every extension Zoom ships in a recording. One list, because it used to
   * be spelled out in five places and had already drifted — the copy that
   * adopted filenames from Zoom's API was missing json and csv, so a polls
   * file never picked up its real name. */
  const MEDIA_EXT = 'mp4|m4v|mov|m4a|mp3|vtt|srt|txt|json|csv';
  const NAME_TAIL = new RegExp(`\\.(?:${MEDIA_EXT})$`, 'i');

  const PATH_HINT = /\/rec\/(?:download|webhook_download|archive_download|archive\/download|play\/download)\//i;
  const NAME_HINT = new RegExp(`(?:GMT\\d{8}-\\d{6}|recording|zoom_?\\d)[^/?#]*\\.(?:${MEDIA_EXT})`, 'i');
  // Deliberately narrower than MEDIA_EXT: an extension alone is weak evidence,
  // so only playable media earns a match on it, never .txt/.json/.csv.
  const EXT_HINT  = /\.(?:mp4|m4v|mov|m4a|mp3|vtt|srt)(?:$|[?#])/i;
  const ZOOM_HOST = /(?:^|\.)(?:zoom\.us|zoom\.com|zoomgov\.com)$/i;
  const NOT_MEDIA = /\/(?:static|assets|css|js|img|image|icon|font|analytics|log|beacon|metric)\//i;
  // Zoom's own media endpoints — the transcript lives behind one of these.
  const API_MEDIA = /\/nws\/recording\/[\d.]+\/play\/(?:vtt|audio|transcript|cc)\b/i;
  // The endpoint that returns the authoritative file list for a recording.
  const API_INFO  = /\/nws\/recording\/[\d.]+\/play\/info\//i;

  /**
   * decodeURIComponent throws URIError on a stray or truncated percent sign,
   * and such URLs are ordinary here: Zoom builds filenames from meeting
   * topics, so one meeting called "Q3 100% Review" was enough. The throw was
   * escaping through capture() into Zoom's own click handler — which skipped
   * our preventDefault and let all five files download, the exact thing this
   * script exists to stop. Undecoded text is a fine fallback: every caller
   * only ever pattern-matches the result.
   */
  function safeDecode(s) {
    const str = String(s);
    try { return decodeURIComponent(str); } catch { return str; }
  }

  function isDownloadUrl(u) {
    let url;
    try { url = new URL(String(u), location.href); } catch { return false; }
    const full = safeDecode(url.href);
    if (NOT_MEDIA.test(url.pathname)) return false;
    if (API_MEDIA.test(url.pathname)) return true;
    if (PATH_HINT.test(url.pathname)) return true;
    if (NAME_HINT.test(full)) return true;
    // ZOOM_HOST is the whole test: it already requires the literal "zoom", so
    // the loose /zoom/i alternative it used to sit beside made it unreachable
    // and let ssrweb.zoom.us.evil.com through.
    if (EXT_HINT.test(url.pathname) && ZOOM_HOST.test(url.hostname)) return true;
    return false;
  }

  /* =====================================================================
   * STATE
   * =================================================================== */
  const files = new Map();      // url -> record
  const sightings = [];         // diagnostics: everything the script noticed
  let modalOpen = false;
  let letThrough = false;       // one-shot: allow Zoom's own downloads so we can watch
  let showDiag = false;
  let seq = 0;
  let lastButton = null;

  const SS_KEY = 'zrp_files_' + location.pathname;

  /* ---------------------------------------------------------------------
   * RENDER SCHEDULING (v3.4)
   *
   * render() tears the whole panel down and rebuilds it. That is fine once,
   * but it was being called straight from every async source there is:
   * each capture, each probe reply, each info response, each download
   * progress tick. Zoom's player re-requests its media URLs constantly, so
   * the panel was rebuilding itself dozens of times a second — visible as
   * wild flickering, restarted spinner animations and lost scroll position.
   *
   * Everything asynchronous now goes through scheduleRender(), which
   * collapses any number of requests in the same frame into one rebuild.
   * Direct user actions still call render() so they feel instant.
   * ------------------------------------------------------------------- */
  let renderQueued = false;
  function scheduleRender() {
    if (!modalOpen || renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; if (modalOpen) render(); });
  }

  /* Diagnostics used to append one row per sighting, and Zoom's player
   * re-fetches the same URL endlessly — so the list filled with near
   * identical lines and the array grew without bound. Collapse repeats of
   * the same file+source into a single row with a count. */
  const SIGHT_MAX = 220;
  let sightDropped = 0;        // surfaced in the panel; silence here reads as "saw everything"
  const sightIndex = new Map();
  function note(url, source, matched) {
    const s = String(url).slice(0, 400);
    let k;
    try { k = source + '|' + dedupKey(s) + '|' + (new URL(s, location.href).searchParams.get('mode') || ''); }
    catch { k = source + '|' + s; }
    const prev = sightIndex.get(k);
    if (prev) { prev.n++; return; }
    if (sightings.length >= SIGHT_MAX) { sightDropped++; return; }
    const rec = { url: s, source, matched, n: 1 };
    sightIndex.set(k, rec);
    sightings.push(rec);
  }

  /* =====================================================================
   * CLASSIFICATION — filename first (reliable), URL slug as fallback.
   *
   *   Recording_1920x1200.mp4   no suffix -> screen share + speaker  <- the one you want
   *   Recording_as_*.mp4        _as       -> active speaker
   *   Recording_avo_*.mp4       _avo      -> speaker camera only
   *   Recording_gvo_*.mp4       _gvo      -> gallery grid
   *   Recording.m4a                       -> audio only
   *   Recording.txt / .vtt                -> chat log or transcript
   * =================================================================== */
  const KIND_META = {
    composite: { label: 'Main Recording', group: 'video', star: true,
      desc: 'Screen share and the speaker’s face together. The complete version — almost always the one you want.' },
    cc:        { label: 'Main Recording — burned-in captions', group: 'video',
      desc: 'Same as the main recording, with subtitles baked permanently into the picture.' },
    as:        { label: 'Active Speaker', group: 'video',
      desc: 'Whoever is talking, full frame. The shared screen is not in this file.' },
    avo:       { label: 'Speaker Camera Only', group: 'video',
      desc: 'Just the camera feed, screen share stripped out. Good for a talking-head cut.' },
    gvo:       { label: 'Gallery View', group: 'video',
      desc: 'The grid of everyone’s cameras. No screen share.' },
    screen:    { label: 'Screen Share Only', group: 'video',
      desc: 'Only the shared screen — no faces, no camera feed.' },
    audio:     { label: 'Audio Only', group: 'audio',
      desc: 'M4A audio track. Small file — good for transcription or listening back.' },
    transcript:{ label: 'Transcript', group: 'text',
      desc: 'Timestamped text of everything said, as a VTT subtitle file.' },
    chat:      { label: 'Chat Log', group: 'text',
      desc: 'Everything participants typed into the meeting chat.' },
    summary:   { label: 'AI Summary', group: 'text',
      desc: 'Zoom’s auto-generated recap of the meeting.' },
    timeline:  { label: 'Timeline', group: 'text',
      desc: 'JSON data of who spoke when. Rarely useful on its own.' },
    poll:      { label: 'Polls', group: 'text',
      desc: 'Poll questions and how people voted.' },
    unknown:   { label: 'Unidentified File', group: 'unknown',
      desc: 'Zoom hasn’t revealed what this one is. Its name and size may still be loading.' },
  };

  function kindFromName(name) {
    if (!name) return null;
    const n = name.toLowerCase();
    if (/\.m4a$/.test(n) || /\.mp3$/.test(n)) return 'audio';
    if (/\.vtt$/.test(n) || /\.srt$/.test(n)) return 'transcript';
    if (/\.json$/.test(n)) return 'timeline';
    if (/\.csv$/.test(n)) return 'poll';
    if (/\.txt$/.test(n)) return /chat/.test(n) ? 'chat' : 'transcript';
    if (/recording[_-]?cc/.test(n)) return 'cc';
    if (/[_-]gvo[_.]/.test(n) || /gallery/.test(n)) return 'gvo';
    if (/[_-]avo[_.]/.test(n)) return 'avo';
    if (/[_-]as[_.]/.test(n) || /active[_-]?speaker/.test(n)) return 'as';
    if (/recording(_\d+x\d+)?\.(mp4|m4v|mov)$/.test(n)) return 'composite';
    if (/\.(mp4|m4v|mov)$/.test(n)) return 'composite';
    return null;
  }

  function kindFromUrl(url) {
    const h = safeDecode(url).toLowerCase();
    if (h.includes('shared_screen_with_speaker_view_cc')) return 'cc';
    if (h.includes('shared_screen_with_speaker_view'))    return 'composite';
    if (h.includes('shared_screen_with_gallery_view'))    return 'gvo';
    if (h.includes('gallery_view'))                       return 'gvo';
    if (h.includes('active_speaker'))                     return 'as';
    if (h.includes('speaker_view'))                       return 'avo';
    if (h.includes('shared_screen'))                      return 'screen';
    if (h.includes('audio_transcript') || h.includes('cc_transcript')) return 'transcript';
    if (h.includes('closed_caption'))                     return 'transcript';
    if (h.includes('audio_only'))                         return 'audio';
    if (h.includes('chat_file'))                          return 'chat';
    if (h.includes('summary'))                            return 'summary';
    if (h.includes('timeline'))                           return 'timeline';
    if (h.includes('poll'))                               return 'poll';
    if (/[_-]gvo[_.]/.test(h)) return 'gvo';
    if (/[_-]avo[_.]/.test(h)) return 'avo';
    if (/[_-]as[_.]/.test(h))  return 'as';
    return null;
  }

  /** Zoom often puts the real filename right in the URL path. */
  function nameFromUrl(url) {
    try {
      const u = new URL(String(url), location.href);
      const m = NAME_HINT.exec(safeDecode(u.href));
      if (m) return m[0].split('/').pop();
      const last = safeDecode(u.pathname).split('/').filter(Boolean).pop() || '';
      if (NAME_TAIL.test(last)) return last;
    } catch {}
    return '';
  }

  function classify(rec) {
    rec.kind = kindFromName(rec.name) || kindFromUrl(rec.url) || 'unknown';
    const m = KIND_META[rec.kind];
    rec.label = m.label;
    rec.desc  = m.desc;
    rec.group = m.group;
    rec.star  = !!m.star;
  }

  const decodeEntities = (s) => s.replace(/&amp;/g, '&').replace(/&#38;/g, '&').replace(/&quot;/g, '"');

  function fmtBytes(n) {
    if (!n || n < 0) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
  }

  /* ---------------------------------------------------------------------
   * Capture. Returns true when the caller should be blocked.
   * ------------------------------------------------------------------- */
  /**
   * Dedup key. Zoom hands out the same file under several URLs (different
   * tokens, mode=play vs mode=download), so keying on the raw URL showed
   * the same recording two or three times. The recording filename embedded
   * in the URL is the stable identity; fall back to the URL when absent.
   */
  function dedupKey(url) {
    const n = nameFromUrl(url);
    if (n) return 'name:' + n.toLowerCase();
    try {
      const u = new URL(url, location.href);
      const p = safeDecode(u.searchParams.get('path') || '');
      if (p) return 'path:' + p.toLowerCase();
      return 'url:' + u.origin + u.pathname;
    } catch { return 'url:' + url; }
  }

  /**
   * capture() runs inside our prototype patches, so anything it throws lands
   * in the middle of Zoom's own code and can break the page. Only one caller
   * used to wrap it. This wrapper makes that structurally impossible: a
   * failure means "not a download", the patch forwards to Zoom untouched, and
   * the worst case is one uncaught file rather than a broken recording page.
   */
  function capture(rawUrl, source) {
    try { return captureInner(rawUrl, source); } catch { return false; }
  }

  function captureInner(rawUrl, source) {
    if (!rawUrl) return false;
    let href;
    try { href = new URL(String(rawUrl), location.href).href; } catch { return false; }

    const hit = isDownloadUrl(href);
    if (source !== 'scan') note(href, source, hit);
    if (!hit) return false;

    const key = dedupKey(href);
    if (!files.has(key)) {
      const rec = { key, url: href, id: ++seq, name: nameFromUrl(href), size: 0,
                    state: 'idle', pct: 0, msg: '', source };
      classify(rec);
      files.set(key, rec);
      persist();
      probe(rec);
      scheduleRender();
    } else {
      // Prefer a URL that already asks for a download over a playback one.
      // Zoom's player re-requests the same media endlessly with fresh
      // tokens, so this branch runs constantly — it must never re-render.
      const rec = files.get(key);
      if (/mode=download/i.test(href) && !/mode=download/i.test(rec.url)) rec.url = href;
    }
    return true;
  }

  /* ---------------------------------------------------------------------
   * Remember URLs across reloads. If Zoom already blasted the files once,
   * we still know what the set was and can offer them individually.
   * ------------------------------------------------------------------- */
  function persist() {
    try {
      sessionStorage.setItem(SS_KEY, JSON.stringify(
        [...files.values()].map((r) => ({ url: r.url, name: r.name, size: r.size }))
      ));
    } catch {}
  }

  function restore() {
    try {
      const raw = sessionStorage.getItem(SS_KEY);
      if (!raw) return;
      JSON.parse(raw).forEach((o) => {
        if (!o.url) return;
        const key = dedupKey(o.url);
        if (files.has(key)) return;
        const rec = { key, url: o.url, id: ++seq, name: o.name || nameFromUrl(o.url), size: o.size || 0,
                      state: 'idle', pct: 0, msg: '', source: 'remembered' };
        classify(rec);
        files.set(key, rec);
      });
    } catch {}
  }

  /* ---------------------------------------------------------------------
   * PATCHES — every route a page can use to start a download.
   * `letThrough` is a one-shot escape hatch so the user can always fall
   * back to Zoom's native behaviour.
   * ------------------------------------------------------------------- */
  const blocking = () => !letThrough;

  HTMLAnchorElement.prototype.click = function () {
    if (capture(this.href, 'a.click()') && blocking()) { openModal(); return; }
    return origAnchorClick.apply(this, arguments);
  };

  // Synthetic clicks on detached anchors never reach document, so the
  // capture-phase listener below can't see them. This is the gap that let
  // v2 miss everything.
  EventTarget.prototype.dispatchEvent = function (ev) {
    try {
      if (ev && ev.type === 'click' && this instanceof HTMLAnchorElement && this.href) {
        if (capture(this.href, 'dispatchEvent') && blocking()) { openModal(); return false; }
      }
    } catch {}
    return origDispatchEvent.apply(this, arguments);
  };

  window.open = function (url, ...rest) {
    if (capture(url, 'window.open()') && blocking()) { openModal(); return null; }
    return origWindowOpen.call(window, url, ...rest);
  };

  HTMLFormElement.prototype.submit = function () {
    if (capture(this.action, 'form.submit()') && blocking()) { openModal(); return; }
    return origFormSubmit.apply(this, arguments);
  };

  Location.prototype.assign = function (url) {
    if (capture(url, 'location.assign()') && blocking()) { openModal(); return; }
    return origAssign.apply(this, arguments);
  };

  Location.prototype.replace = function (url) {
    if (capture(url, 'location.replace()') && blocking()) { openModal(); return; }
    return origReplace.apply(this, arguments);
  };

  if (iframeSrcDesc && iframeSrcDesc.set) {
    Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
      configurable: true, enumerable: iframeSrcDesc.enumerable,
      get() { return iframeSrcDesc.get.call(this); },
      set(v) {
        if (capture(v, 'iframe.src') && blocking()) { openModal(); return; }
        return iframeSrcDesc.set.call(this, v);
      },
    });
  }

  /* Above this, a response body is not worth scanning: the info JSON is a few
   * KB, and buffering a huge one just to regex it costs memory and main-thread
   * time on a page that is also decoding video. */
  const SCAN_MAX_BYTES = 4e6;

  // Passive sniffing — discovery only, never blocks.
  window.fetch = function (input) {
    const u = typeof input === 'string' ? input : (input && input.url);
    if (u) capture(u, 'fetch');
    return origFetch.apply(this, arguments).then((res) => {
      try {
        const ct = res.headers.get('content-type') || '';
        // The XHR path has always had this ceiling; this one did not, and would
        // buffer an entire response of any size.
        const len = parseInt(res.headers.get('content-length') || '', 10);
        const tooBig = Number.isFinite(len) && len > SCAN_MAX_BYTES;
        if (/json|text|html/i.test(ct) && !tooBig) {
          res.clone().text()
            .then((t) => { if (t.length <= SCAN_MAX_BYTES) scanText(t); })
            .catch(() => {});
        }
      } catch {}
      return res;
    });
  };

  XMLHttpRequest.prototype.open = function (method, url) {
    if (url) {
      capture(url, 'xhr');
      // The page tells us its own info endpoint — including the exact
      // recording id and query params. Far better than reconstructing it.
      try {
        const abs = new URL(String(url), location.href).href;
        if (API_INFO.test(abs)) { infoUrlSeen = abs; infoAsked = false; }
      } catch {}
    }
    this.addEventListener('load', () => {
      try {
        if (typeof this.responseText !== 'string' || this.responseText.length > SCAN_MAX_BYTES) return;
        // If this IS the info response, mine it properly rather than by regex.
        if (API_INFO.test(String(url))) {
          try { absorbInfoJson(JSON.parse(this.responseText)); } catch { scanText(this.responseText); }
          scheduleRender();
        } else {
          scanText(this.responseText);
        }
      } catch {}
    });
    return origXhrOpen.apply(this, arguments);
  };

  /* ---------------------------------------------------------------------
   * THE HIJACK. Capture-phase, ahead of any Zoom handler.
   * ------------------------------------------------------------------- */
  const BTN_RE = /^\s*download\s*(?:all)?\s*(\(\s*\d+\s*(files?|个文件|个)?\s*\))?\s*$/i;

  function looksLikeDownloadButton(el) {
    for (let n = el, hops = 0; n && hops < 4; n = n.parentElement, hops++) {
      if (!(n instanceof HTMLElement)) break;
      const actsLikeButton = (n.tagName === 'BUTTON' || n.getAttribute('role') === 'button' ||
                              n.tagName === 'A' || /btn|button/i.test(n.className || ''));
      if (!actsLikeButton) continue;
      const txt = (n.textContent || '').trim();
      if (txt.length <= 40 && BTN_RE.test(txt)) return n;
      const aria = (n.getAttribute('aria-label') || '').trim();
      if (aria && BTN_RE.test(aria)) return n;
      if (/download/i.test(n.id || '') || /download/i.test(n.getAttribute('data-testid') || '')) return n;
    }
    return null;
  }

  document.addEventListener('click', function (e) {
    const t = e.target;
    if (!t || !t.closest) return;
    if (host && (t === host || host.contains(t))) return;   // our own UI

    const a = t.closest('a[href]');
    if (a && isDownloadUrl(a.href)) {
      if (letThrough) return;         // escape hatch armed: let Zoom do its thing
      // preventDefault comes first, before any code that could throw. When a
      // decode error used to escape from here the click fell through to Zoom
      // and every file downloaded — the one outcome this script must prevent.
      e.preventDefault(); e.stopImmediatePropagation();
      lastButton = a;                 // so the escape hatch has something to re-fire
      capture(a.href, 'your click');
      openModal();
      return;
    }

    const btn = looksLikeDownloadButton(t);
    if (btn) {
      lastButton = btn;
      if (letThrough) return;         // escape hatch armed: let Zoom do its thing

      // KEY INSIGHT (v3.3): Zoom generates the real download URLs *inside*
      // its own click handler — it creates an iframe per file and sets
      // iframe.src to the mode=download URL. Our iframe.src patch already
      // catches and SWALLOWS those (blocking() is true here). So the fix is
      // NOT to block the button — blocking it stops Zoom from ever
      // generating the URLs, which is the catch-22 that made earlier
      // versions come up empty. Instead: open the picker, let Zoom's
      // handler run, and let the iframe patch divert every download into
      // the list. Nothing reaches disk because the patch never forwards
      // the src when blocking() is true.
      openModal();
      // deliberately no preventDefault / stopImmediatePropagation
    }
  }, true);

  /* ---------------------------------------------------------------------
   * Escape hatch: re-fire Zoom's own button with interception relaxed, so
   * whatever it does gets recorded even if a mechanism isn't patched.
   * ------------------------------------------------------------------- */
  function letZoomThrough() {
    if (!lastButton) return;
    const target = lastButton;
    letThrough = true;
    // Get out of the way: the user has asked for Zoom's own behaviour, so the
    // picker should not sit over the top of it.
    modalOpen = false;
    render();
    // Exactly one dispatch. This used to call the native click() *and* then
    // dispatch a synthetic MouseEvent; since HTMLAnchorElement inherits click
    // from HTMLElement, both landed on Zoom's handler and it could start two
    // full sets of downloads.
    try {
      origAnchorClick.call(target);
    } catch {
      try { target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); } catch {}
    }
    setTimeout(() => { letThrough = false; }, 4000);
  }

  /* ---------------------------------------------------------------------
   * Discovery: sweep the DOM and any inline state for download URLs.
   * ------------------------------------------------------------------- */
  function scanText(text) {
    if (!text) return;
    const norm = String(text).replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
    const re = /https?:\/\/[^\s"'<>()\[\]{}\\]+/gi;
    let m;
    while ((m = re.exec(norm))) {
      const u = decodeEntities(m[0]).replace(/[.,;]+$/, '');
      if (isDownloadUrl(u)) capture(u, 'scan');
    }
  }

  /**
   * Sweep the DOM and inline state. Cheap-ish but not free: it stringifies
   * documentElement.innerHTML. Called from openModal() — i.e. from every
   * interception — so it needs its own floor, otherwise a busy player pins
   * the main thread. 1.2s between full sweeps is plenty.
   */
  let harvestLast = 0;
  function harvest(bypassCooldown) {
    const now = Date.now();
    if (!bypassCooldown && now - harvestLast < 1200) return;
    harvestLast = now;
    scanDocument();
    document.querySelectorAll('a[href]').forEach((a) => { if (isDownloadUrl(a.href)) capture(a.href, 'dom anchor'); });
    ['__INITIAL_STATE__', '__NUXT__', '__DATA__', 'pageData', 'recordingData'].forEach((k) => {
      try { if (window[k]) scanText(JSON.stringify(window[k])); } catch {}
    });
    askZoomForFileList();
  }

  /* =====================================================================
   * THE RELIABLE WAY — ask Zoom's own API.
   *
   * Scraping the DOM was always a guess. The page itself calls
   *   /nws/recording/1.0/play/info/<recordingId>
   * which returns JSON describing every file in the recording. Querying it
   * directly gets the complete, current set with fresh tokens — instead of
   * whatever happened to be lying around in the markup.
   * =================================================================== */
  let infoUrlSeen = null;      // captured from the page's own XHR
  let infoAsked = false;

  /** Pull the recording id out of whatever URL form we're on. */
  function recordingIdFromLocation() {
    const m = /\/rec\/(?:play|share)\/([A-Za-z0-9_.\-]+)/.exec(location.pathname + location.search);
    return m ? m[1] : null;
  }

  function infoEndpoints() {
    const out = [];
    if (infoUrlSeen) out.push(infoUrlSeen);
    const id = recordingIdFromLocation();
    if (id) {
      const qs = new URLSearchParams({
        accessLevel: 'meeting', canPlayFromShare: 'true', from: 'share_recording_detail',
        continueMode: 'true', oldStyle: 'true', componentName: 'rec-play',
      });
      out.push(`${location.origin}/nws/recording/1.0/play/info/${id}?${qs}`);
    }
    return [...new Set(out)];
  }

  /**
   * Walk the JSON for anything that looks like a media URL. Zoom's shape
   * changes between deployments, so pattern-matching the values is more
   * durable than hard-coding key paths.
   */
  function absorbInfoJson(obj) {
    let found = 0;
    const NAME_KEYS = /^(?:fileName|name|title)$/i;
    const URL_KEYS  = /(?:url|Url|URL|src|link|download)/;

    const walk = (node, inheritedName) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((v) => walk(v, inheritedName)); return; }

      // A sibling filename in the same object is the best label we'll get.
      let localName = inheritedName;
      for (const k of Object.keys(node)) {
        if (NAME_KEYS.test(k) && typeof node[k] === 'string' && NAME_TAIL.test(node[k])) {
          localName = node[k];
        }
      }

      for (const [k, v] of Object.entries(node)) {
        if (typeof v === 'string' && /^https?:\/\//i.test(v) && URL_KEYS.test(k)) {
          if (isDownloadUrl(v)) {
            const before = files.size;
            capture(v, 'zoom API');
            if (files.size > before) {
              found++;
              // Attach the API's filename if the URL didn't carry one.
              const rec = files.get(dedupKey(v));
              if (rec && !rec.name && localName) { rec.name = localName; classify(rec); }
            }
          }
        } else if (v && typeof v === 'object') {
          walk(v, localName);
        }
      }
    };

    walk(obj, '');
    return found;
  }

  /**
   * Ask Zoom for the file list.
   *
   * v3.4 — this was the runaway loop. openModal() called it with force=true,
   * and openModal() runs from *every* interception patch. Zoom's player
   * touches media URLs continuously, so each touch re-queried the info API,
   * whose response captured more URLs, which logged more sightings, which
   * re-rendered… the panel appeared to refresh a dozen times a second.
   *
   * A forced refresh is rate-limited: at most one query per 8 seconds however
   * many times we're asked. Only genuinely user-initiated refreshes — the
   * "Refresh list from Zoom" and "Ask Zoom for the list" buttons — skip the
   * limit, because that click is a real intent.
   *
   * Two things were wrong with the earlier version of this. Every caller
   * passed bypassCooldown, so the cooldown could never gate anything and the
   * real protection was openModal()'s early return — the credited mechanism
   * was not the working one. And `infoAsked` latched on the attempt but was
   * never cleared on failure, so a single failed query permanently disabled
   * the automatic path: boot's 20 retries over the next 30 seconds all
   * returned early and the list stayed empty with no explanation.
   */
  const INFO_COOLDOWN_MS = 8000;
  let infoLastAsk = 0;

  function askZoomForFileList(force, bypassCooldown) {
    if (!GMX) return;
    if (infoAsked && !force) return;
    const now = Date.now();
    if (!bypassCooldown && now - infoLastAsk < INFO_COOLDOWN_MS) return;
    const eps = infoEndpoints();
    if (!eps.length) return;
    infoAsked = true;
    infoLastAsk = now;

    let pending = eps.length;
    let anyOk = false;
    // Re-arm the automatic path if every endpoint failed, so the retries that
    // follow can actually try again instead of returning early forever.
    const settle = (ok) => {
      if (ok) anyOk = true;
      if (--pending === 0 && !anyOk) infoAsked = false;
    };

    eps.forEach((ep) => {
      GMX({
        method: 'GET', url: ep,
        headers: { Accept: 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' },
        onload(res) {
          const body = res.responseText || '';
          const ok = res.status >= 200 && res.status < 300 && !!body;
          note(ep, ok ? 'zoom API' : `zoom API (HTTP ${res.status})`, ok);
          let n = 0;
          try { n = absorbInfoJson(JSON.parse(body)); } catch { scanText(body); }
          if (!n) scanText(body);      // regex sweep as a backstop
          settle(ok);
          scheduleRender();
        },
        onerror() { note(ep, 'zoom API (failed)', false); settle(false); },
        ontimeout() { note(ep, 'zoom API (timed out)', false); settle(false); },
      });
    });
  }

  const scanDocument = () => { try { scanText(document.documentElement.innerHTML); } catch {} };

  /* ---------------------------------------------------------------------
   * Probe — 2-byte range request reads the real filename from
   * Content-Disposition and total size from Content-Range. No file
   * transfer. Via GM_xmlhttpRequest to sidestep CORS.
   * ------------------------------------------------------------------- */
  function probe(rec) {
    if (!GMX || rec.probed) return;
    rec.probed = true;
    GMX({
      method: 'GET', url: rec.url, headers: { Range: 'bytes=0-1' },
      responseType: 'blob', anonymous: false,
      onload(res) {
        const h = res.responseHeaders || '';
        const cd = /content-disposition:\s*([^\r\n]+)/i.exec(h);
        if (cd) {
          const star = /filename\*=(?:UTF-8'')?["']?([^"';\r\n]+)/i.exec(cd[1]);
          const plain = /filename=["']?([^"';\r\n]+)/i.exec(cd[1]);
          const fn = star ? safeDecode(star[1]) : (plain ? plain[1] : '');
          if (fn) { rec.name = fn.trim().replace(/^["']|["']$/g, ''); classify(rec); }
        }
        const cr = /content-range:\s*bytes\s+\d+-\d+\/(\d+)/i.exec(h);
        if (cr) rec.size = parseInt(cr[1], 10);
        else {
          const cl = /content-length:\s*(\d+)/i.exec(h);
          if (cl && +cl[1] > 2) rec.size = +cl[1];
        }
        persist();
        scheduleRender();
      },
      onerror() { scheduleRender(); },
    });
  }

  /* =====================================================================
   * DOWNLOADING
   *
   * A plain anchor does NOT work here, which is why v3.0 appeared to do
   * nothing. Two reasons:
   *
   *   1. Zoom's URLs carry mode=play and come back without
   *      Content-Disposition: attachment, so the browser streams the video
   *      instead of saving it.
   *   2. The URL is cross-origin (ssrweb.zoom.us), and the download="name"
   *      attribute is ignored cross-origin — so even a forced save would
   *      land under a junk filename.
   *
   * So: flip mode=play -> mode=download, then save the bytes ourselves.
   * GM_download is tried first (streams to disk, shows native progress);
   * GM_xmlhttpRequest + blob is the fallback.
   * =================================================================== */

  /** Zoom serves inline for playback and attachment for download. */
  function toDownloadUrl(u) {
    try {
      const url = new URL(u, location.href);
      if (url.searchParams.has('mode')) url.searchParams.set('mode', 'download');
      if (url.searchParams.get('action') === 'play') url.searchParams.set('action', 'download');
      return url.href;
    } catch { return u; }
  }

  /**
   * Name for a file Zoom never told us the name of. Numbered by position in
   * the visible list rather than by the global id counter, which keeps
   * incrementing across refreshes and used to make the first file of a fresh
   * list arrive as "07_Main_Recording.mp4".
   */
  function fallbackName(rec) {
    const ext = rec.group === 'video' ? 'mp4' : rec.group === 'audio' ? 'm4a' : 'txt';
    const pos = sorted().findIndex((r) => r.key === rec.key);
    const n = (pos < 0 ? 0 : pos) + 1;
    return `${String(n).padStart(2, '0')}_${rec.label.replace(/[^a-z0-9]+/gi, '_')}.${ext}`;
  }

  function saveBlob(blob, filename) {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;          // same-origin blob: honoured
    a.style.display = 'none';
    document.body.appendChild(a);
    origAnchorClick.call(a);
    setTimeout(() => { URL.revokeObjectURL(href); a.remove(); }, 60000);
  }

  /**
   * Stop a download in flight.
   *
   * Both GM_download and GM_xmlhttpRequest return a handle carrying an
   * abort() — keep it on the record so the row's Cancel button can call it.
   * `canceled` is also checked in every callback, because an abort that
   * lands mid-flight can still deliver one final onload/onerror.
   */
  function cancelOne(rec) {
    if (rec.state !== 'downloading') return;
    rec.canceled = true;
    try { if (rec.abort) rec.abort(); } catch {}
    rec.abort = null;
    rec.state = 'canceled';
    rec.pct = 0;
    rec.msg = '';
    render();
    setTimeout(() => { if (rec.state === 'canceled') { rec.state = 'idle'; render(); } }, 5000);
  }

  function downloadOne(rec) {
    if (rec.state === 'downloading') return;
    const url = toDownloadUrl(rec.url);
    const name = rec.name || fallbackName(rec);

    rec.state = 'downloading';
    rec.canceled = false;
    rec.abort = null;
    rec.pct = 0;
    rec.msg = 'Starting…';
    render();

    // Preferred: GM_download streams straight to the downloads folder.
    if (GMD) {
      let settled = false;
      try {
        const handle = GMD({
          url, name, saveAs: false,
          headers: { Referer: location.href },
          onload() {
            if (rec.canceled) return;
            settled = true;
            rec.state = 'done'; rec.pct = 1; rec.msg = ''; rec.abort = null;
            render();
            setTimeout(() => { if (rec.state === 'done') { rec.state = 'idle'; render(); } }, 6000);
          },
          onprogress(p) {
            if (rec.canceled) return;
            if (p && p.total) {
              rec.pct = p.loaded / p.total;
              rec.msg = `${fmtBytes(p.loaded)} of ${fmtBytes(p.total)}`;
              paintProgress(rec);
            }
          },
          onerror(err) {
            if (settled || rec.canceled) return;
            settled = true;
            // Tampermonkey refuses some MIME types / configs — fall back.
            xhrDownload(rec, url, name, (err && (err.error || err.details)) || '');
          },
          ontimeout() {
            if (settled || rec.canceled) return;
            settled = true;
            xhrDownload(rec, url, name, 'timeout');
          },
        });
        if (handle && typeof handle.abort === 'function') rec.abort = () => handle.abort();
        return;
      } catch (e) {
        // fall through to XHR
      }
    }
    xhrDownload(rec, url, name, '');
  }

  /**
   * Decide whether a finished response is really the file or an error page.
   * Returns an explanation to show, or '' when the bytes look genuine.
   *
   * This used to reject anything under 1 KB as an expired link. Small text
   * files are ordinary — a three-line chat log is ~120 bytes, a short VTT
   * ~600 — so real files were refused with advice ("Refresh list from Zoom")
   * that could never help, and only on this path: the GM_download route saved
   * the same file without complaint.
   *
   * The probe already recorded the true size from Content-Range, so compare
   * against that when we have it and fall back to a floor low enough to clear
   * any legitimate text file but still catch an empty or truncated reply.
   */
  const TINY_FLOOR = 32;
  const EXPIRED_ADVICE = 'Click “Refresh list from Zoom” below, then download again.';
  function looksLikeErrorPage(blob, rec) {
    if (!(blob instanceof Blob)) return 'Zoom returned nothing at all. Try “Open in tab”, then save from there.';
    if (blob.size === 0) return `Zoom returned an empty file — the link has probably expired. ${EXPIRED_ADVICE}`;

    // A size from the probe (read off Content-Range) is the strongest signal
    // we have, so it decides on its own — both ways. Checking it only for
    // rejection meant a complete small file could still be failed by the
    // generic floor below, which is how a 1000-byte file that was genuinely
    // 1000 bytes long got reported as expired.
    if (rec.size > TINY_FLOOR) {
      return blob.size < rec.size * 0.5
        ? `Only ${fmtBytes(blob.size)} of ${fmtBytes(rec.size)} arrived — the link has probably expired. ${EXPIRED_ADVICE}`
        : '';
    }

    // No size known: fall back to plausibility. Media can never be this
    // small; text legitimately can, so it only has to clear the tiny floor.
    if (rec.group !== 'text' && blob.size < 1024) {
      return `Zoom returned no usable file — this link has expired. ${EXPIRED_ADVICE}`;
    }
    if (blob.size < TINY_FLOOR) {
      return `Zoom returned an almost empty file — the link has probably expired. ${EXPIRED_ADVICE}`;
    }
    return '';
  }

  /** Fetch bytes via GM_xmlhttpRequest (CORS-immune), then save as a blob. */
  function xhrDownload(rec, url, name, why) {
    if (!GMX) {
      rec.state = 'error';
      rec.msg = 'Needs Tampermonkey with GM_download / GM_xmlhttpRequest allowed.';
      render();
      return;
    }
    if (rec.canceled) return;
    rec.state = 'downloading';
    rec.msg = why ? 'Retrying in-page…' : 'Fetching…';
    render();

    const req = GMX({
      method: 'GET', url, responseType: 'blob',
      headers: { Referer: location.href },
      onprogress(p) {
        if (rec.canceled) return;
        if (p && p.total) {
          rec.pct = p.loaded / p.total;
          rec.msg = `${fmtBytes(p.loaded)} of ${fmtBytes(p.total)}`;
        } else if (p && p.loaded) {
          rec.msg = fmtBytes(p.loaded);
        }
        paintProgress(rec);
      },
      onload(res) {
        if (rec.canceled) return;
        rec.abort = null;
        const blob = res.response;
        const bad = looksLikeErrorPage(blob, rec);
        if (bad) {
          rec.state = 'error';
          rec.msg = bad;
          render();
          return;
        }
        saveBlob(blob, name);
        rec.state = 'done'; rec.pct = 1; rec.msg = '';
        render();
        setTimeout(() => { if (rec.state === 'done') { rec.state = 'idle'; render(); } }, 6000);
      },
      onerror() {
        if (rec.canceled) return;
        rec.abort = null;
        rec.state = 'error';
        rec.msg = 'Download failed. Try “Open in a new tab”, then save from there.';
        render();
      },
      ontimeout() {
        if (rec.canceled) return;
        rec.abort = null;
        rec.state = 'error';
        rec.msg = 'Timed out.';
        render();
      },
    });
    if (req && typeof req.abort === 'function') rec.abort = () => req.abort();
  }

  /**
   * Update one row's progress text and bar without rebuilding the panel.
   * A download fires onprogress many times a second; routing that through
   * render() rebuilt every row each tick, which restarted CSS animations,
   * dropped scroll position and made checkboxes unclickable mid-download.
   */
  function paintProgress(rec) {
    if (!modalOpen) return;
    const r = rowEls.get(rec.id);
    if (!r) { scheduleRender(); return; }
    setText(r.st, rec.msg || 'Downloading…');
    if (rec.pct) {
      r.fill.classList.remove('indet');
      r.fill.style.width = `${Math.round(rec.pct * 100)}%`;
    }
  }

  /** Last resort the user can always fall back on. */
  function openInTab(rec) {
    origWindowOpen.call(window, toDownloadUrl(rec.url), '_blank');
  }

  /* =====================================================================
   * UI
   * =================================================================== */
  let host, root;

  const CSS = `
    :host { all: initial; --zrp-build: "そうしろと囁くのよ、私のゴーストが"; }
    * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }

    .scrim {
      position: fixed; inset: 0; z-index: 2147483647;
      background: rgba(16,24,40,.42); backdrop-filter: blur(3px);
      display: flex; align-items: center; justify-content: center; padding: 28px;
      animation: fade .16s ease;
    }
    @keyframes fade { from { opacity: 0 } to { opacity: 1 } }
    @keyframes rise { from { opacity: 0; transform: translateY(10px) scale(.99) } to { opacity: 1; transform: none } }

    .sheet {
      width: 740px; max-width: 100%; max-height: 100%;
      display: flex; flex-direction: column; overflow: hidden;
      background: #fff; color: #101828; border-radius: 16px;
      box-shadow: 0 24px 68px rgba(16,24,40,.3);
      animation: rise .2s cubic-bezier(.2,.8,.2,1);
    }

    header { padding: 22px 26px 16px; border-bottom: 1px solid #eaecf0; }
    .hrow { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
    h1 { margin: 0; font-size: 19px; font-weight: 700; letter-spacing: -.02em; }
    .sub { margin: 7px 0 0; font-size: 13px; color: #667085; line-height: 1.55; max-width: 60ch; }
    .x { border: 0; background: transparent; color: #667085; font-size: 24px; line-height: 1; cursor: pointer; padding: 2px 6px; border-radius: 8px; flex: none; }
    .x:hover { background: #f2f4f7; color: #101828; }

    .list { overflow-y: auto; flex: 1; }

    .item { display: flex; align-items: flex-start; gap: 13px; padding: 15px 26px; border-bottom: 1px solid #f2f4f7; border-left: 3px solid transparent; }
    .item:hover { background: #fcfcfd; }
    .item.star { border-left-color: #12a150; background: #f7fcf9; }
    .item.star:hover { background: #f2faf6; }
    .body { min-width: 0; flex: 1; }
    .l1 { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .nm { font-size: 14px; font-weight: 650; letter-spacing: -.01em; }
    .pill { font-size: 9.5px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; padding: 3px 7px; border-radius: 5px; }
    .pill.rec { background: #12a150; color: #fff; }
    .pill.video { background: #eaf0fc; color: #1a4fa0; }
    .pill.audio { background: #e8f6ed; color: #14663a; }
    .pill.text { background: #fdf3e4; color: #8a5a10; }
    .pill.unknown { background: #f2f4f7; color: #667085; }
    .sz { font-size: 12px; color: #475467; font-weight: 650; }
    .ds { font-size: 12.5px; color: #667085; margin-top: 5px; line-height: 1.55; }
    .fn { font-size: 11px; color: #98a2b3; margin-top: 6px; word-break: break-all; font-family: ui-monospace, Consolas, monospace; }
    .st { font-size: 11.5px; font-weight: 700; margin-top: 6px; color: #12a150; }
    .st.err { color: #b42318; font-weight: 650; line-height: 1.5; }
    .st.busy { color: #8a5a10; }
    .track { height: 4px; background: #eaecf0; border-radius: 2px; margin-top: 7px; overflow: hidden; }
    .fill { height: 100%; background: #101828; border-radius: 2px; transition: width .25s ease; }
    .fill.indet { animation: slide 1.1s ease-in-out infinite; }
    @keyframes slide { 0% { margin-left: -35% } 100% { margin-left: 100% } }

    .acts { flex: none; display: flex; flex-direction: column; gap: 6px; align-items: stretch; margin-top: 1px; }
    .one { border: 1px solid #d0d5dd; background: #fff; color: #101828; font-size: 12px; font-weight: 650; padding: 7px 14px; border-radius: 8px; cursor: pointer; white-space: nowrap; }
    .one:hover:not(:disabled) { background: #101828; border-color: #101828; color: #fff; }
    .one:disabled { color: #98a2b3; background: #f9fafb; cursor: default; }
    .one.cancel { border-color: #b42318; color: #b42318; }
    .one.cancel:hover:not(:disabled) { background: #b42318; border-color: #b42318; color: #fff; }
    .tiny { border: 0; background: transparent; color: #667085; font-size: 10.5px; font-weight: 600; cursor: pointer; padding: 0; text-decoration: underline; text-underline-offset: 2px; }
    .tiny:hover { color: #101828; }

    .empty { padding: 34px 30px 30px; text-align: center; }
    .empty h2 { margin: 0 0 8px; font-size: 15px; font-weight: 700; color: #101828; }
    .empty p { margin: 0 auto 18px; font-size: 13px; color: #667085; line-height: 1.65; max-width: 52ch; }
    .big { border: 0; border-radius: 10px; padding: 12px 20px; background: #101828; color: #fff; font-size: 13px; font-weight: 700; cursor: pointer; }
    .big:hover { background: #000; }
    .waiting { display: inline-flex; align-items: center; gap: 9px; font-size: 12.5px; color: #8a5a10; font-weight: 650; }
    .spin { width: 15px; height: 15px; border: 2px solid #f0e2c8; border-top-color: #8a5a10; border-radius: 50%; animation: sp .7s linear infinite; }
    @keyframes sp { to { transform: rotate(360deg) } }

    footer { padding: 13px 26px 15px; border-top: 1px solid #eaecf0; background: #fafbfc; }
    .frow { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
    .link { border: 0; background: transparent; color: #667085; font-size: 11.5px; font-weight: 650; cursor: pointer; padding: 0; text-decoration: underline; text-underline-offset: 2px; }
    .link:hover { color: #101828; }

    .diag { border-top: 1px solid #eaecf0; background: #f7f9fc; padding: 12px 26px 16px; max-height: 210px; overflow-y: auto; }
    .diag h3 { margin: 0 0 4px; font-size: 11.5px; font-weight: 700; color: #344054; text-transform: uppercase; letter-spacing: .05em; }
    .diag p { margin: 0 0 9px; font-size: 11.5px; color: #667085; line-height: 1.5; }
    .sight { font-family: ui-monospace, Consolas, monospace; font-size: 10.5px; line-height: 1.5; padding: 3px 0; border-bottom: 1px solid #eef1f5; word-break: break-all; color: #475467; }
    .sight b { color: #101828; }
    .yes { color: #12a150; font-weight: 700; }
    .no { color: #b42318; font-weight: 700; }
  `;

  function ensureHost() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'zrp-host';
    root = host.attachShadow({ mode: 'open' });
    const s = document.createElement('style');
    s.textContent = CSS;
    root.appendChild(s);
    const m = document.createElement('div');
    m.className = 'mount';
    root.appendChild(m);
    (document.body || document.documentElement).appendChild(host);
  }

  /**
   * Open the picker.
   *
   * v3.4: this is called from *every* interception patch, and Zoom's player
   * re-requests its media URLs many times a second — so the old
   * `if (modalOpen) { render(); return; }` meant a full synchronous panel
   * rebuild on each one. That was the flickering. When already open there is
   * nothing to do beyond a coalesced repaint.
   */
  let lastFocus = null;             // where focus was before we took over

  function openModal() {
    if (modalOpen) { scheduleRender(); return; }
    modalOpen = true;
    lastFocus = document.activeElement;
    askZoomForFileList(true, true);   // fresh list from Zoom's API on real open
    harvest(true);
    files.forEach(probe);
    render();
    // After render, so the sheet exists. Focusing the sheet itself rather than
    // a button avoids implying which action is the default.
    try { if (ui && ui.sheet) ui.sheet.focus({ preventScroll: true }); } catch {}
  }

  /** Discard everything and re-query — for when cached links have expired. */
  function refreshFromZoom() {
    files.clear();
    try { sessionStorage.removeItem(SS_KEY); } catch {}
    infoAsked = false;
    sightIndex.clear();
    sightings.length = 0;
    sightDropped = 0;
    // Not clearing rowEls: render() removes a row's node only while its entry
    // is still in the map, so clearing it here would orphan every node.
    render();
    askZoomForFileList(true, true);   // explicit user intent — skip the cooldown
    harvest(true);
  }
  function closeModal() {
    modalOpen = false;
    render();
    // Hand focus back where it was, so keyboard users are not dumped at the
    // top of Zoom's page.
    try { if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true }); } catch {}
    lastFocus = null;
  }

  document.addEventListener('keydown', (e) => {
    if (!modalOpen) return;
    if (e.key === 'Escape') { e.stopImmediatePropagation(); closeModal(); return; }

    // Keep Tab inside the picker. Without this, tabbing walks straight out of
    // the sheet and into Zoom's page behind the scrim, which is invisible to
    // the user and unreachable by mouse.
    if (e.key !== 'Tab' || !ui || !ui.sheet) return;
    const focusable = [...ui.sheet.querySelectorAll('button, [href], input, select, textarea, [tabindex]')]
      .filter((el) => !el.disabled && el.tabIndex !== -1 && el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    // activeElement is the host from outside a shadow root, so ask the root.
    const active = root && root.activeElement;
    if (e.shiftKey && (active === first || active === ui.sheet)) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault(); first.focus();
    }
  }, true);

  const GROUP_ORDER = { video: 0, audio: 1, text: 2, unknown: 3 };
  const sorted = () => [...files.values()].sort((a, b) => {
    if (a.star !== b.star) return a.star ? -1 : 1;
    const g = GROUP_ORDER[a.group] - GROUP_ORDER[b.group];
    return g || (a.id - b.id);
  });

  /* =====================================================================
   * RENDERING — persistent shell, updated in place.
   *
   * v3.5. The blinking was the entrance animation replaying, not the render
   * count. The old render() did `mount.innerHTML = ''` and rebuilt the
   * scrim and sheet from scratch, so the CSS `fade` and `rise` keyframes
   * restarted from opacity:0 every single time — one visible flash per
   * repaint. Coalescing per frame (v3.4) could not fix that, because Zoom
   * creates its five download iframes in five *different* frames, so five
   * separate renders were still legitimately scheduled — and each one
   * re-ran the animation.
   *
   * So the panel is now built exactly once into `ui`, and every subsequent
   * update mutates the existing nodes: text is reassigned, rows are created
   * only for genuinely new files, and nothing that animates is ever
   * re-inserted. The chrome is stationary from the moment it appears.
   * =================================================================== */
  let ui = null;                    // persistent shell node references
  const rowEls = new Map();         // rec.id -> per-row node references

  /* Assign only when changed — writing textContent unconditionally would
   * still be cheap, but skipping it avoids needless layout invalidation. */
  const setText = (el, t) => { if (el.textContent !== t) el.textContent = t; };
  const show = (el, on) => {
    const v = on ? '' : 'none';
    if (el.style.display !== v) el.style.display = v;
  };

  function buildShell(mount) {
    const scrim = document.createElement('div');
    scrim.className = 'scrim';
    scrim.onclick = (e) => { if (e.target === scrim) closeModal(); };

    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    // Dialog semantics: without these a screen reader announces nothing when
    // the picker takes over the page. aria-labelledby points at the heading,
    // which already says how many files were found.
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-labelledby', 'zrp-title');
    sheet.tabIndex = -1;

    // ---------- header
    const head = document.createElement('header');
    const hrow = document.createElement('div');
    hrow.className = 'hrow';
    const hl = document.createElement('div');
    const h1 = document.createElement('h1');
    h1.id = 'zrp-title';
    const sub = document.createElement('p');
    sub.className = 'sub';
    hl.append(h1, sub);
    const x = document.createElement('button');
    x.className = 'x'; x.textContent = '×'; x.title = 'Close (Esc)';
    x.setAttribute('aria-label', 'Close');
    x.onclick = closeModal;
    hrow.append(hl, x);
    head.appendChild(hrow);
    sheet.appendChild(head);

    // ---------- list
    const list = document.createElement('div');
    list.className = 'list';

    // Empty state, kept aside and swapped in only while the list is empty.
    const empty = document.createElement('div');
    empty.className = 'empty';
    const h2 = document.createElement('h2');
    h2.textContent = 'Catching the file list…';
    const ep = document.createElement('p');
    ep.textContent =
      'Zoom hands out the real download links only while its own button runs — so this panel lets the button fire, then diverts every file it reaches for into this list instead of your disk. They should appear in a second. If nothing shows, click below to ask Zoom directly.';
    empty.append(h2, ep);
    const w = document.createElement('div');
    w.className = 'waiting';
    const spin = document.createElement('div'); spin.className = 'spin';
    const wt = document.createElement('span'); wt.textContent = 'Waiting for Zoom to generate the links…';
    w.append(spin, wt);
    empty.appendChild(w);
    const askBtn = document.createElement('button');
    askBtn.className = 'big';
    askBtn.style.marginTop = '18px';
    askBtn.textContent = 'Ask Zoom for the list';
    askBtn.onclick = () => { infoAsked = false; askZoomForFileList(true, true); harvest(true); };
    empty.appendChild(askBtn);
    list.appendChild(empty);
    sheet.appendChild(list);

    // ---------- footer
    const foot = document.createElement('footer');
    const frow = document.createElement('div');
    frow.className = 'frow';
    const left = document.createElement('div');
    left.style.cssText = 'display:flex;gap:16px;align-items:center;';
    const diagLink = document.createElement('button');
    diagLink.className = 'link';
    diagLink.onclick = () => { showDiag = !showDiag; render(); };
    left.appendChild(diagLink);
    const rf = document.createElement('button');
    rf.className = 'link';
    rf.textContent = 'Refresh list from Zoom';
    rf.title = 'Discard cached links and ask Zoom for a fresh list — use this if downloads say the link expired';
    rf.onclick = refreshFromZoom;
    left.appendChild(rf);
    frow.appendChild(left);
    const ltLink = document.createElement('button');
    ltLink.className = 'link';
    ltLink.textContent = 'Let Zoom download everything instead';
    ltLink.onclick = letZoomThrough;
    frow.appendChild(ltLink);
    foot.appendChild(frow);
    sheet.appendChild(foot);

    // ---------- diagnostics (body filled on demand)
    const diag = document.createElement('div');
    diag.className = 'diag';
    const h3 = document.createElement('h3');
    h3.textContent = 'Everything the script noticed';
    const dp = document.createElement('p');
    dp.textContent = 'Green matched the download filter, red was ignored. If a file you wanted is red, its URL shape needs adding to the matcher.';
    const diagBody = document.createElement('div');
    diag.append(h3, dp, diagBody);
    sheet.appendChild(diag);

    scrim.appendChild(sheet);
    mount.appendChild(scrim);

    return { scrim, sheet, h1, sub, list, empty,
             diagLink, ltLink, diag, diagBody, diagCount: -1 };
  }

  /** Create the nodes for one file row. Every optional line exists up front
   *  and is shown or hidden, so updates never restructure the row. */
  function buildRow(rec) {
    const el = document.createElement('div');
    el.className = 'item';

    const body = document.createElement('div');
    body.className = 'body';
    const l1 = document.createElement('div');
    l1.className = 'l1';
    const nm = document.createElement('span'); nm.className = 'nm';
    const pillRec = document.createElement('span'); pillRec.className = 'pill rec'; pillRec.textContent = 'Recommended';
    const pillGrp = document.createElement('span'); pillGrp.className = 'pill';
    const sz = document.createElement('span'); sz.className = 'sz';
    l1.append(nm, pillRec, pillGrp, sz);

    const ds = document.createElement('div'); ds.className = 'ds';
    const fn = document.createElement('div'); fn.className = 'fn';
    const st = document.createElement('div'); st.className = 'st';
    const track = document.createElement('div'); track.className = 'track';
    const fill = document.createElement('div'); fill.className = 'fill';
    track.appendChild(fill);
    body.append(l1, ds, fn, st, track);

    const acts = document.createElement('div');
    acts.className = 'acts';
    const one = document.createElement('button');
    one.className = 'one';
    // One button, two jobs: start the download, or cancel one in flight.
    one.onclick = () => (rec.state === 'downloading' ? cancelOne(rec) : downloadOne(rec));
    const tab = document.createElement('button');
    tab.className = 'tiny';
    tab.textContent = 'Open in tab';
    tab.title = 'Open the file directly — then use your browser’s own save option';
    tab.onclick = () => openInTab(rec);
    acts.append(one, tab);

    el.append(body, acts);
    return { el, nm, pillRec, pillGrp, sz, ds, fn, st, track, fill, one };
  }

  /** Push a record's current state into its existing nodes. */
  function paintRow(rec, r) {
    const starCls = 'item' + (rec.star ? ' star' : '');
    if (r.el.className !== starCls) r.el.className = starCls;
    setText(r.nm, rec.label);
    show(r.pillRec, rec.star);
    const grpCls = 'pill ' + rec.group;
    if (r.pillGrp.className !== grpCls) r.pillGrp.className = grpCls;
    setText(r.pillGrp, rec.group);
    setText(r.sz, rec.size ? fmtBytes(rec.size) : '');
    show(r.sz, !!rec.size);
    setText(r.ds, rec.desc);
    setText(r.fn, rec.name || '');
    show(r.fn, !!rec.name);

    const dl = rec.state === 'downloading';
    let stTxt = '', stCls = 'st';
    if (rec.state === 'done')          { stTxt = '✓ Saved to your downloads folder'; }
    else if (rec.state === 'error')    { stTxt = rec.msg || 'Failed'; stCls = 'st err'; }
    else if (rec.state === 'canceled') { stTxt = 'Canceled'; stCls = 'st err'; }
    else if (dl)                       { stTxt = rec.msg || 'Downloading…'; stCls = 'st busy'; }
    if (r.st.className !== stCls) r.st.className = stCls;
    setText(r.st, stTxt);
    show(r.st, !!stTxt);

    show(r.track, dl);
    if (dl) {
      if (rec.pct) {
        r.fill.classList.remove('indet');
        r.fill.style.width = `${Math.round(rec.pct * 100)}%`;
      } else if (!r.fill.classList.contains('indet')) {
        // Only add the class when absent — re-adding restarts the keyframes.
        r.fill.style.width = '35%';
        r.fill.classList.add('indet');
      }
    }

    // Mid-download the button becomes Cancel, so a mis-clicked 3 GB file can
    // be stopped instead of leaving the user to wait it out.
    r.one.disabled = false;
    const oneCls = 'one' + (dl ? ' cancel' : '');
    if (r.one.className !== oneCls) r.one.className = oneCls;
    setText(r.one, dl ? 'Cancel'
                  : rec.state === 'done' ? 'Again'
                  : rec.state === 'error' || rec.state === 'canceled' ? 'Retry' : 'Download');
    r.one.title = dl ? 'Stop this download' : 'Save just this file to your downloads folder';
  }

  function render() {
    if (!document.body) return;
    ensureHost();
    const mount = root.querySelector('.mount');

    if (!modalOpen) {
      if (ui) { mount.innerHTML = ''; ui = null; rowEls.clear(); }
      return;
    }
    if (!ui) { mount.innerHTML = ''; rowEls.clear(); ui = buildShell(mount); }

    const recs = sorted();

    // ---------- header
    setText(ui.h1, recs.length
      ? `This recording has ${recs.length} file${recs.length > 1 ? 's' : ''}`
      : 'Nothing caught yet');
    setText(ui.sub, recs.length
      ? 'Download whichever ones you need — the main recording is marked. Each file has its own button.'
      : 'Zoom hands out its download links only while its own button runs. Nothing has turned up yet.');

    // ---------- rows: create for new files, update the rest, drop the gone
    show(ui.empty, !recs.length);
    const seen = new Set();
    recs.forEach((rec) => {
      seen.add(rec.id);
      let r = rowEls.get(rec.id);
      if (!r) { r = buildRow(rec); rowEls.set(rec.id, r); ui.list.appendChild(r.el); }
      paintRow(rec, r);
    });
    rowEls.forEach((r, id) => {
      if (!seen.has(id)) { r.el.remove(); rowEls.delete(id); }
    });

    // Reorder only on an actual mismatch — re-inserting a node restarts any
    // CSS animation inside it, which is exactly what we are avoiding.
    const want = recs.map((rec) => rowEls.get(rec.id).el);
    const have = [...ui.list.children].filter((c) => c !== ui.empty);
    if (want.length === have.length && want.some((el, i) => el !== have[i])) {
      want.forEach((el) => ui.list.appendChild(el));
    }

    // ---------- footer
    setText(ui.diagLink, showDiag ? 'Hide what the script saw' : `What did the script see? (${sightings.length})`);
    // Shown whenever there is something to re-fire — deliberately including
    // the empty state, which is when it matters most. It used to require
    // recs.length, so a user who caught nothing had no way back to Zoom's own
    // behaviour, contradicting the promise that you are never worse off than
    // before installing.
    show(ui.ltLink, !!lastButton);

    // ---------- diagnostics: rebuild only when it changed
    show(ui.diag, showDiag);
    if (showDiag) {
      const stamp = sightings.reduce((a, s) => a + s.n, 0) + sightings.length * 1e6 + sightDropped;
      if (ui.diagCount !== stamp) {
        ui.diagCount = stamp;
        const keepScroll = ui.diag.scrollTop;
        ui.diagBody.textContent = '';
        if (!sightings.length) {
          const s = document.createElement('div');
          s.className = 'sight';
          s.textContent = 'No URLs observed at all — Zoom may not have run its handler yet.';
          ui.diagBody.appendChild(s);
        } else {
          // textContent, not innerHTML — an older version stripped every "&"
          // for HTML safety, which made intact URLs look corrupted.
          sightings.slice(-80).reverse().forEach((s) => {
            const d2 = document.createElement('div');
            d2.className = 'sight';
            const tag = document.createElement('span');
            tag.className = s.matched ? 'yes' : 'no';
            tag.textContent = s.matched ? 'MATCH' : 'ignored';
            const src = document.createElement('b');
            src.textContent = ' ' + s.source + (s.n > 1 ? ` ×${s.n}` : '') + ' — ';
            const u = document.createElement('span');
            u.textContent = s.url;
            d2.append(tag, src, u);
            ui.diagBody.appendChild(d2);
          });
          // Say so rather than quietly stopping: this list is what people paste
          // into a bug report, and a truncated one that looks complete is worse
          // than no list at all.
          const shown = Math.min(sightings.length, 80);
          if (shown < sightings.length || sightDropped) {
            const f = document.createElement('div');
            f.className = 'sight';
            f.textContent = `Showing the ${shown} most recent of ${sightings.length} distinct URLs`
              + (sightDropped ? `; ${sightDropped} further URLs were not recorded (list is full).` : '.');
            ui.diagBody.appendChild(f);
          }
        }
        ui.diag.scrollTop = keepScroll;
      }
    }
  }

  /* ---------------------------------------------------------------------
   * Boot. SPA, so sweep for a while rather than once.
   * ------------------------------------------------------------------- */
  function boot() {
    restore();
    harvest(true);
    let n = 0;
    const iv = setInterval(() => { harvest(true); if (++n > 20) clearInterval(iv); }, 1500);

    // Zoom's player mutates the DOM constantly (progress bar, captions,
    // controls). Re-scanning the entire innerHTML on every mutation was
    // burning the main thread and firing captures in bursts. Debounce hard —
    // new download links do not appear on a millisecond cadence.
    let mo = null;
    new MutationObserver(() => {
      if (mo) return;
      mo = setTimeout(() => { mo = null; scanDocument(); }, 800);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
