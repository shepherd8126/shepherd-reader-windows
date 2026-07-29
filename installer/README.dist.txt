Shepherd Reader
===============

A fast, offline reader for your whole library: PDF, EPUB, CBZ and CBR.
No account, no telemetry, no limits on how many books you keep.

Getting started
---------------
1. Click "Add folder" and point it at the folder holding your books.
   Subfolders are included. Nothing is copied or moved.
2. Click a cover to start reading.

Reading
-------
  PageDn / PageUp        next / previous page
  S / Z                  read forward / back
  Home / End             first / last page
  Ctrl+PageDn / PageUp   next / previous book in the series
  P                      cycle page mode (1 page, 2 pages, 2+cover, scroll)
  F                      cycle fit (width, height, whole page, 1:1)
  M                      manga mode (right-to-left)
  B                      bookmark this page
  T                      contents / bookmarks / page thumbnails
  N                      dim the page for night reading
  + / - / 0              zoom in / out / reset
  Ctrl+F                 fullscreen
  Backspace              back to the library

Continuous scroll can run vertically or horizontally - Settings > Reading >
Scroll direction, or the arrow button in the title bar while reading.

Performance
-----------
Pages are laid out at their true size immediately, then rasterised as they come
into view and released once they drift away, so a 900-page book stays as
responsive as a short one and memory stays flat. Settings > Performance lets you
tune how many pages are kept ready ahead of and behind you, and trade render
quality against resources.

Notes
-----
- .cbr and .cb7 need WinRAR or 7-Zip installed. PDF, EPUB and .cbz do not.
- Your library index, covers, reading positions and bookmarks live in
  %APPDATA%\Shepherd Reader. Uninstalling asks before deleting them, and never
  touches your actual book files.
- Requires the Microsoft Edge WebView2 runtime, which ships with Windows 11.

Shepherd Reader is independent of Shepherd Markdown and Shepherd PDF. Installing
or removing one never affects the others.

MIT licensed. Bundled PDF.js is Apache-2.0.
