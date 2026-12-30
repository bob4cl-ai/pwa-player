# PWA Player

A clean, battery- and resource-efficient Progressive Web Application modeled after the ChromeOS (Material You) design language for playing local video files.

## Features

- **Supported Video Formats**: `.m4v`, `.mp4`, `.webm`, `.mkv`, `.mov`, `.avi`, `.divx`, `.mpg`, `.mpeg`.
- **Embedded & External Subtitles**:
  - Automatically extracts and cycles embedded subtitles from **MP4 / M4V / MOV** (`tx3g` / `mov_text`, `text`, `wvtt`, `stpp` TTML, `c608` CEA-608 closed captions, and `mp4s`/`subp` DVD VobSub bitmap subtitles rendered on an on-demand canvas overlay) and **MKV / WebM** (`S_TEXT/UTF8` SRT, `S_TEXT/ASS`, `S_TEXT/SSA`, `S_TEXT/WEBVTT`).
  - Also supports external `.vtt` and `.srt` subtitle files via drag-and-drop or multi-file selection alongside the video.
  - Displays human-readable language names (**English**, **Spanish**, **French**, etc.) for both audio tracks and subtitles.
- **OS File Manager Integration**: Declares Web App `file_handlers` in `manifest.webmanifest` and consumes `window.launchQueue` so **PWA Player** can be set as the app to open compatible video files directly from the ChromeOS / OS file manager.
- **Drag & Drop + File Picker**: Drop files directly onto the window or use the **Open** button at the bottom far right of the control bar (to the right of the total duration).
- **Windowed & Fullscreen Modes**: Plays cleanly in a window or fullscreen (`f` / `Esc`), automatically hiding the controls and cursor while playing in fullscreen or idle.
- **Power & Battery Efficiency**:
  - Pure vanilla HTML/CSS/JS with zero framework overhead and offline Service Worker precaching.
  - Zero idle `requestAnimationFrame` loops; timeline updates are driven by native `<video>` events and GPU-composited transforms (`scaleX` / `translate3d`).
  - Suspends screensavers, screen dimming, and idle system sleep via the W3C **Screen Wake Lock API** while playing, immediately releasing on pause/end, while preserving critical low-battery sleep/hibernation.

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `k` / `Space` | Play / Pause |
| `f` | Toggle fullscreen |
| `Esc` | Exit fullscreen (or close dialog) |
| `j` | Skip back 10 seconds |
| `l` | Skip forward 10 seconds |
| `←` | Skip back 30 seconds |
| `→` | Skip forward 30 seconds |
| `↑` / `↓` | Increase / decrease volume |
| `m` | Toggle mute |
| `r` | Cycle aspect ratios (`Fit`, `Fill`, `16:9`, `4:3`, `21:9`, `Stretch`) |
| `s` / `w` | Cycle embedded & external subtitles / closed captions forward / reverse (`Off` included) |
| `a` / `q` | Cycle audio tracks forward / reverse |
| `[` / `]` | Set or clear loop start / end point (loops automatically when both are set) |
| `p` | Toggle ping-pong loop (forward then reverse) while looping |
| `,` / `.` | Step back / forward one frame when paused |
| `?` | Show keyboard shortcuts dialog |

## Touch Screen Controls

- **Tap center of video**: Play / Pause (tap outer edge to show/hide controls)
- **Slide up / down on right side**: Increase / decrease volume
- **Slide up / down on left side**: Increase / decrease brightness
- **Slide right / left along top or bottom**: Scrub forward / backward along the timeline

> **Audio Track Switching in Chrome / ChromeOS**: Chrome keeps native `HTMLMediaElement.audioTracks` behind `chrome://flags/#enable-experimental-web-platform-features` by default. Enable that flag and relaunch Chrome/ChromeOS to switch embedded audio tracks directly through the hardware pipeline (pressing `a` when disabled shows a built-in helper dialog with a one-click Copy button).

## Installing as a PWA

### Option 1: GitHub Pages (Recommended for ChromeOS / Desktop)
1. Open **Settings → Pages** in this repository.
2. Under **Build and deployment**, select **Deploy from a branch**, pick `main` / `/ (root)`, and click **Save**.
3. Open your live `https://<username>.github.io/pwa-player/` URL in Chrome / ChromeOS and click **Install PWA Player** in the address bar.

### Option 2: Run Locally
Serve the directory over `localhost` (required for Service Worker installation and OS `file_handlers`):

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080` in Chrome / ChromeOS and install it as a standalone app.
