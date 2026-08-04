# Changelog

## 3.6.0

Simplified to one download per row.

- Removed the batch machinery: the "Download N selected files" footer button, the Select all / Deselect all controls, the "Main only" / "Video only" filter chips, and the per-row checkbox. Each row now has its own Download button and nothing else to configure.
- A download in progress turns its button into a red **Cancel** that genuinely aborts the transfer, rather than only hiding the progress bar. A late callback from the aborted request is ignored, so no partial file is saved and no phantom "Saved" appears.
- After cancelling, the button reads **Retry**, then returns to **Download** after five seconds.

## 3.5.0

Fixed the panel visibly blinking during a download.

The root cause was CSS entrance animations replaying: `render()` cleared its mount and rebuilt the chrome, restarting the scrim's fade and the sheet's rise keyframes from `opacity: 0`. Zoom creates one iframe per file in a separate animation frame, so five legitimate renders fired for a five-file recording — five blinks. Per-frame coalescing (3.4.0) could not merge them because they were genuinely in different frames.

The panel is now a persistent shell: the chrome is built once and mutated in place, rows are cached per file id, and rows are reordered only on an actual mismatch since re-inserting a node restarts any animation inside it.

## 3.4.0

Fixed the page appearing to refresh dozens of times per second.

Zoom's video player re-requests its media URLs continuously during playback, each time with a fresh token. Every one of those hit an interception patch, and each patch ran a synchronous full render plus a file-list API query plus a whole-DOM sweep.

- All asynchronous renders now go through `scheduleRender()`, which collapses same-frame requests into one.
- The file-list API query is behind an 8-second cooldown; the DOM sweep behind 1.2 seconds; the MutationObserver is debounced to 800ms. Explicit user actions bypass all three so they still feel instant.
- The diagnostics list collapses repeats of the same file and source into one row with a count, instead of growing without bound.

## 3.3.0

Downloads work. The key realisation: Zoom generates its download URLs only while its own click handler runs, and each URL carries a single-use token — so blocking the button meant no URLs ever existed (the catch-22 in 3.2). The button now runs freely; the `iframe.src` setter swallows the resulting navigations so nothing reaches disk and the tokens stay unspent.

[//]: # (そうしろと囁くのよ、私のゴーストが)
