# Long screenshot

Turn an HTML page or a PDF into one long screenshot PNG.

## What it does

The plugin registers one model-facing tool, `longshot_capture`.

| Input | How it becomes one image |
|---|---|
| `.html` / `.htm` | A headless Chromium opens the file, measures the real document height over the DevTools Protocol, and captures the whole page at that height. |
| `.pdf` | The Host Office renderer draws every page, and the plugin stacks them top to bottom in reading order. |

The result is written as a PNG inside the session workspace. Surrounding
whitespace is trimmed by default, so a document with trailing empty space or
wide page margins produces a tight image instead of a mostly blank one.

## Usage

Ask the agent to take a long screenshot of a file:

```text
把 D:\docs\report.html 转成长截图
```

Or call the tool directly:

```json
{
  "input": "report.html",
  "output": "report-long.png",
  "width": 1200,
  "scale": 2,
  "trim": true
}
```

- `input` — `.html`, `.htm`, or `.pdf`, resolved against the session working directory.
- `output` — destination `.png`; defaults to `<input name>-longshot.png` beside the input.
- `width` / `scale` — HTML viewport width (200–10000) and pixel density (0.5–4; 2 renders print-quality text).
- `dpi` / `pages` / `gap` — PDF resolution (24–600), page selection, and separation between stacked pages.
- `trim` — trim whitespace; `true` by default. A small margin (`padding`, 24 px) is kept so text never touches the edge.
- `overwrite` — an existing destination fails unless this is `true`.

The result text states the size, the page count, whether whitespace was trimmed, and — when a
PDF has more pages than one call renders — that only the first pages were captured.

## Requirements and limits

- HTML capture needs an installed Chromium-based browser. Chrome is preferred,
  then Edge. Set `browserPath` in the plugin configuration to use a specific
  executable.
- PDF rendering needs the Host document renderer (`officeKit`), which the
  Web and Desktop bundles mount. Without it, the PDF path reports that rendering
  is unavailable instead of failing silently.
- PDF pages are stacked exactly as rendered. They are not reflowed into a
  single continuous document.
- One call renders at most 200 PDF pages. A longer document reports that only
  the first 200 pages were captured; pass `pages` for the rest.
- Capture runs at the document's measured full height, so a very tall page
  produces a very tall image. `maxHeight` caps the CSS height that will be
  attempted.
- The tool writes only the destination PNG; intermediate images stay in memory.

## Configuration

Every value below is optional and may be set in the plugin row's `config`.

| Key | Default | Meaning |
|---|---|---|
| `browserPath` | `''` | Chromium executable; empty auto-detects Chrome, then Edge. |
| `width` | `1000` | Default HTML viewport width in CSS pixels. |
| `scale` | `2` | Default HTML device scale factor. |
| `dpi` | `150` | Default PDF render resolution. |
| `settleMs` | `400` | Wait after page load before measuring. |
| `background` | `255,255,255` | Background color used for trimming and canvas fill. |
| `tolerance` | `6` | Per-channel tolerance when deciding a pixel is background. |
| `padding` | `24` | Margin kept around trimmed content, in output pixels. |
| `maxHeight` | `20000` | Tallest HTML document, in CSS pixels, that will be captured. |
