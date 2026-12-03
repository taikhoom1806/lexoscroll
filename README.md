# LexoScroll

Keep your place while you read. Hold an arrow key and a highlight sweeps
through the text at your chosen pace, so your eyes always have an anchor
and you can see exactly where you drifted off.

## Install (unpacked)

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Optional, for local PDFs and HTML files: click **Details** on LexoScroll and
   turn on **Allow access to file URLs**.

## Use it

| Action | Keys |
| --- | --- |
| Start at the first word on screen | press **→** |
| Read forward (tap = one word) | hold **→** |
| Go back (un-marks words) | hold **←** |
| Jump a sentence | **Shift + → / ←** |
| Put the cursor on any word | **Alt + click** |
| Faster / slower | **+ / −** |
| Pause | **Esc** (→ resumes) |

The forward and back keys can be changed in the popup, as can the pace, the
highlight look (highlight, dim read text, underline), the colour, and whether
LexoScroll lingers on punctuation and paragraph ends.

Your position is saved per page and shown again when you come back.

## How it finds the text

On normal pages LexoScroll runs Mozilla's Readability (the engine behind
Firefox Reader View) on a copy of the page, then maps the result back onto
the live page. Navigation, sidebars, ads, share bars and comment widgets are
left out. Pages that aren't articles fall back to a heuristic that skips
link lists and page chrome. If you want to read something it skipped (a
comment, a caption), Alt+click it.

Highlights use the CSS Custom Highlight API, so the page itself is never
modified.

## PDFs

Chrome's built-in PDF viewer is sealed off from extensions: they can't draw
inside it, see where it is scrolled, or receive key presses from it. So on
PDF tabs LexoScroll shows a small **Track this PDF with LexoScroll** button
(you can also use the popup). It opens the PDF in the LexoScroll reader,
which draws the pages with pdf.js and tracks the real text layer.
**Open in Chrome viewer** takes you straight back. Nothing is redirected
automatically, so Chrome's viewer stays the default.

## Files

- `src/detect.js`: finds the readable text on web pages
- `src/engine.js`: word tokens, cursor, keys, highlights, auto-scroll, saved progress, the on-page status pill
- `src/content.js`: starts the engine on pages, and shows the PDF button on Chrome's viewer
- `src/background.js`: default settings, opening the reader, pruning old saved positions
- `reader/`: the opt-in PDF reader
- `popup/`: settings and per-tab status
- `lib/Readability.js`, `pdfjs/`: Mozilla Readability and pdf.js 4.10.38

## License

LexoScroll is released under the [MIT License](LICENSE).

Bundled third-party code keeps its own license:

- `lib/Readability.js`: Mozilla Readability, Apache License 2.0
- `pdfjs/`: Mozilla pdf.js 4.10.38, Apache License 2.0 (font and CMap licenses are in `pdfjs/standard_fonts/` and `pdfjs/cmaps/`)
