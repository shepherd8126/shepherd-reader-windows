# Shepherd Reader | Books & Comics — Windows

A fast, offline reader for a whole library: **PDF, EPUB, CBZ and CBR**, with no cap on how many
books you keep. This is the native Windows build (C# WinForms host + WebView2), the third member
of the family alongside [Shepherd Markdown](https://github.com/shepherd8126/shepherd-md-windows)
and [Shepherd PDF](https://github.com/shepherd8126/shepherd-pdf-windows) — separate repo,
separate installer, separate app data, so installing one never touches the others.

## What it is

- A tiny native `.exe` that hosts the UI in WebView2 and serves it from an in-process,
  zero-dependency HTTP server bound to `127.0.0.1`. No Node, no .NET SDK, no NuGet — every
  assembly it references ships with Windows.
- PDF rendering by [PDF.js](https://mozilla.github.io/pdf.js/), bundled for full offline use.
- CBZ and EPUB read directly out of their ZIP containers via in-box `System.IO.Compression`;
  the EPUB OPF/NCX is parsed with `System.Xml.Linq`.

## How the rendering works

One virtualized page pipeline serves both PDF and comic archives. Each format supplies a small
adapter (page count, natural size, render, unload) and the pipeline owns everything else:

- **Stable layout first.** Every page gets a correctly-sized placeholder the moment the book
  opens, so the scrollbar is accurate immediately and never jumps as bitmaps land.
- **A moving window.** Only pages inside `[visible − preloadBefore, visible + preloadAfter]`
  hold a bitmap. Both bounds are user-tunable.
- **Active release with cancellation.** Pages leaving the window are freed and their in-flight
  decode is abandoned — a cancelled `RenderTask` for PDF, a dropped `<img>` for comics. This is
  what stops the stutter when you scroll fast through a long book.
- **Nearest-first loading.** Within the window, pages closest to the viewport resolve first.

Measured on a 2,000-book library: a 384 MB / 492-page PDF opens in ~2.3 s holding 4 rasterized
pages; a 185-page CBZ holds ~9 whether you are at page 0, 100 or 184.

## Features

- **Library** — recursive folder scan with add/remove reconciliation, covers, read status
  (unread / reading / finished), favourites, automatic series detection, filter, group and sort.
  1,957 books index in under half a second.
- **Page modes** — one page, two pages, two-pages-cover-first (spreads align the way the book
  was printed), and continuous scroll **vertically or horizontally**.
- **Fit modes** — width, height, whole page, actual size, plus zoom.
- **Manga mode** — right-to-left paging and scrolling, per book or as a global default. A book
  you set by hand keeps its choice when the default changes.
- **History-marker scrollbar** — gold breadcrumbs showing where you have been, fading with age,
  alongside blue bookmark pins.
- **Bookmarks** — unlimited, with a docked pane; contents and page-thumbnail panes beside it.
- **Two-tier settings** — every reading setting is global, overridable per book.
- **Night reading** — five themes, a separate page-background colour, and a virtual dimmer.
- **Series navigation** — read to the end of volume 1 and roll straight into volume 2.
- Keyboard-first, remappable-by-design shortcut set; keeps the screen awake while reading.

## Build

Requires only the in-box .NET Framework compiler (no .NET SDK) and the WebView2 SDK DLLs
(already in the repo root).

```powershell
./bin/build-exe.ps1        # compile the exe
./bin/build-installer.ps1  # build the installer (needs Inno Setup 6)
./bin/make-icon.ps1        # regenerate the icon set
```

## Layout

- `native/` — `Program.cs` (WebView2 host, custom window frame, update check),
  `Server.cs` (loopback HTTP server, content API, HTTP range support),
  `Library.cs` (JSON library index, scan reconciliation, series detection),
  `Archive.cs` (CBZ/CBR page sources, EPUB container/OPF/NCX parsing), `Json.cs`.
- `public/` — the web UI (`index.html`, `app.js`, `app.css`, `update-banner.js`).
- `lib/` — the bundled PDF.js engine and worker.
- `installer/` — the Inno Setup script. `bin/` — build and icon scripts.

## Data

Everything user-specific lives in `%APPDATA%\Shepherd Reader` — never next to the exe — so an
update or reinstall cannot lose a large library:

```
library.json      the index (one file, ~0.5 KB per book)
settings.json     global settings
covers/           extracted or rendered cover images
pagecache/        unpacked pages for .cbr/.cb7 only (RAR has no usable random access)
annotations/      one file per book: bookmarks, highlights, notes
```

## Known limits

- `.cbr` / `.cb7` need WinRAR or 7-Zip installed; the app says so plainly when they are missing.
  PDF, EPUB and `.cbz` need nothing.
- EPUB renders as continuously scrolled chapters. Column-paginated EPUB, text highlighting,
  read-aloud, reading statistics and full-text search across the library are not in this build.

## License

MIT — see [LICENSE](LICENSE). Bundled PDF.js is Apache-2.0 (`lib/pdfjs-LICENSE`).
