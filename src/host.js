/**
 * Long screenshot service for HTML and PDF documents.
 *
 * Two input families, one output: a single tall PNG written into the session
 * workspace. HTML is captured by a headless Chromium at its measured document
 * height; PDF pages are rendered by the Host Office kit and stacked in reading
 * order. Both paths then trim surrounding whitespace when `trim` is enabled.
 *
 * @module dsh-longshot
 */

import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { assemblePages, trimPage } from './raster.js'
import { captureHtml, findBrowser } from './html.js'
import { decodePng } from './png.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'longshot'

/**
 * Per-image pixel ceiling accepted by the Host document renderer. The renderer
 * rejects a larger value instead of clamping it, so this constant is the
 * largest legal request.
 */
const MAX_IMAGE_PIXELS = 16_777_216

/** Pages one call renders when `pages` is omitted; the result marks the capture incomplete at this ceiling. */
const MAX_PDF_PAGES = 200

/** Services the tool needs; the Office kit is read per PDF call so HTML capture still works without it. */
export const inject = ['tools', 'fs', 'workingDirectory']

/** Defaults for every deployment-tunable value. */
const DEFAULTS = {
  browserPath: '',
  width: 1000,
  scale: 2,
  dpi: 150,
  settleMs: 400,
  background: '255,255,255',
  tolerance: 6,
  padding: 24,
  maxHeight: 20000,
}

/**
 * Parse the `r,g,b` background setting.
 * @param {string} value - configured background color.
 * @returns {number[]} three channel values.
 */
function parseBackground(value) {
  const parts = String(value ?? '').split(',').map(part => Number(part.trim()))
  if (parts.length !== 3 || parts.some(part => !Number.isFinite(part) || part < 0 || part > 255)) {
    throw new Error(`background must be "r,g,b" with values 0-255, received ${JSON.stringify(value)}`)
  }
  return parts.map(part => Math.round(part))
}

/**
 * Resolve a model-supplied path against the session working directory.
 * @param {string} path - relative or absolute path.
 * @param {string} cwd - session working directory.
 * @returns {string} an absolute path.
 */
function absolute(path, cwd) {
  return isAbsolute(path) ? path : resolvePath(cwd, path)
}

/**
 * Detect the input family from its extension.
 * @param {string} path - input path.
 * @returns {'html' | 'pdf' | undefined} the detected family.
 */
function familyOf(path) {
  const extension = extname(path).toLowerCase()
  if (extension === '.html' || extension === '.htm') return 'html'
  if (extension === '.pdf') return 'pdf'
  return undefined
}

/**
 * Register the `longshot_capture` tool.
 * @param {object} ctx - registrant context.
 * @param {object} [rawConfig] - the row's configuration, merged over the defaults.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) }
  const background = parseBackground(config.background)
  const settings = {
    browserPath: String(config.browserPath ?? ''),
    width: Number(config.width),
    scale: Number(config.scale),
    dpi: Number(config.dpi),
    settleMs: Number(config.settleMs),
    background,
    tolerance: Number(config.tolerance),
    padding: Number(config.padding),
    maxHeight: Number(config.maxHeight),
  }

  ctx.tools.register({
    name: 'longshot_capture',
    description: 'Turn an HTML file or a PDF into one long screenshot PNG in the workspace. '
      + 'HTML is captured at its full document height; PDF pages are rendered and stacked top to bottom. '
      + 'Surrounding whitespace is trimmed unless trim is false.',
    parameters: {
      type: 'object',
      required: ['input'],
      properties: {
        input: {
          type: 'string',
          description: 'Path to an .html, .htm, or .pdf file, resolved against the session working directory.',
        },
        output: {
          type: 'string',
          description: 'Destination .png path, resolved against the session working directory. '
            + 'Omit to write "<input name>-longshot.png" beside the input.',
        },
        width: {
          type: 'integer',
          description: 'HTML viewport width in CSS pixels, clamped to 200-10000. Ignored for PDF.',
        },
        scale: {
          type: 'number',
          description: 'HTML pixel density factor, clamped to 0.5-4: 1 for screen size, 2 for print quality. Ignored for PDF.',
        },
        dpi: {
          type: 'integer',
          description: 'PDF render resolution, clamped to 24-600. Ignored for HTML.',
        },
        pages: {
          type: 'array',
          items: { type: 'integer' },
          description: 'PDF pages to include, one-based, in the order given; repeats are ignored. Omit for every page.',
        },
        trim: {
          type: 'boolean',
          description: 'Trim surrounding whitespace from the result and, for PDF, from each page, keeping a small margin. Defaults to true.',
        },
        gap: {
          type: 'integer',
          description: 'Pixel gap inserted between stacked PDF pages, clamped to 0-200. Defaults to 0.',
        },
        overwrite: {
          type: 'boolean',
          description: 'Replace an existing destination file. Defaults to false, which fails instead of overwriting.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['operation', 'file', 'width', 'height', 'bytes', 'pages'],
        properties: {
          operation: { type: 'string', enum: ['html', 'pdf'] },
          file: { type: 'string', description: 'Absolute path of the written PNG.' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          bytes: { type: 'integer' },
          pages: { type: 'integer', description: 'Pages combined into the image.' },
          trimmed: { type: 'boolean', description: 'Whether whitespace trimming was applied.' },
          complete: {
            type: 'boolean',
            description: 'False when the page limit stopped the capture before the document ended.',
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Long screenshot written to ${value.file} (${value.width}x${value.height}px, ${value.bytes} bytes, `
          + `${value.pages} page${value.pages === 1 ? '' : 's'}, ${value.trimmed ? 'trimmed' : 'not trimmed'}).`
          + (value.complete === false
            ? ` Only the first ${value.pages} pages were captured; pass "pages" to include later pages.`
            : ''),
      }],
      presentationMeta: (_args, value) => ({ file: value.file }),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const cwd = await workingDirectoryOf(ctx, exec)
      const inputPath = absolute(String(args.input), cwd)
      const family = familyOf(inputPath)
      if (family === undefined) {
        throw new Error(`cannot capture "${args.input}": expected an .html, .htm, or .pdf file`)
      }
      // Both families resolve and authorize through the filesystem service, so
      // confinement and "not a regular file" reporting are the same for each.
      const input = await readableFile(ctx, inputPath, exec.signal, args.input).catch((error) => {
        throw error
      })
      const outputPath = args.output === undefined || String(args.output).trim() === ''
        ? join(dirname(inputPath), `${basename(inputPath, extname(inputPath))}-longshot.png`)
        : absolute(String(args.output), cwd)
      if (extname(outputPath).toLowerCase() !== '.png') throw new Error('output must end in .png')
      if (args.overwrite !== true && existsSync(outputPath)) {
        throw new Error(`refusing to overwrite the existing file "${outputPath}"; pass overwrite: true to replace it`)
      }
      const trim = args.trim !== false
      const request = { inputPath, outputPath, args, trim, cwd, input }
      return family === 'html'
        ? await captureFromHtml(settings, exec, request)
        : await captureFromPdf(ctx, settings, exec, request)
    },
    presentCall: args => ({
      card: 'generic',
      title: `Long screenshot ${args.input}`,
      kind: 'other',
      locations: [{ path: args.input }],
    }),
  })
}

/**
 * Resolve the session working directory. A failure is reported rather than
 * replaced by the process directory, which would resolve relative paths
 * somewhere the user never mentioned.
 * @param {object} ctx - plugin context.
 * @param {object} exec - tool execution context.
 * @returns {Promise<string>} the directory relative paths resolve against.
 */
async function workingDirectoryOf(ctx, exec) {
  exec.signal?.throwIfAborted()
  if (exec.agent === undefined) return process.cwd()
  try {
    return await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  } catch (error) {
    throw new Error(`cannot resolve the session working directory: ${error?.message ?? String(error)}`)
  }
}

/**
 * Capture an HTML document and write the result.
 * @param {object} settings - resolved configuration.
 * @param {object} exec - tool execution context.
 * @param {object} request - paths, arguments, and trim flag.
 * @returns {Promise<object>} the tool result value.
 */
async function captureFromHtml(settings, exec, request) {
  const { inputPath, outputPath, args, trim } = request
  const executable = findBrowser(settings.browserPath)
  if (executable === undefined) {
    throw new Error('no Chromium-based browser was found. Set the "longshot" plugin row\'s config.browserPath '
      + 'to chrome.exe or msedge.exe in your profile patch, or install Chrome or Edge.')
  }
  const width = Math.max(200, Math.min(Number(args.width ?? settings.width), 10_000))
  const scale = Math.max(0.5, Math.min(Number(args.scale ?? settings.scale), 4))
  const captured = await captureHtml({
    executable,
    htmlPath: inputPath,
    width,
    height: 1200,
    scale,
    background: true,
    settleMs: settings.settleMs,
    maxHeight: settings.maxHeight,
    signal: exec.signal,
  })

  let png = captured.png
  let image = decodePng(png)
  if (trim) {
    const trimmed = trimPage(png, {
      background: settings.background,
      tolerance: settings.tolerance,
      padding: Math.max(0, settings.padding),
    })
    png = trimmed.png
    image = { width: trimmed.width, height: trimmed.height }
  }
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, png)
  return {
    operation: 'html',
    file: outputPath,
    width: image.width,
    height: image.height,
    bytes: png.length,
    pages: 1,
    trimmed: trim,
    complete: true,
  }
}

/**
 * Render PDF pages through the Host Office kit, stack them, and write the result.
 * @param {object} ctx - plugin context.
 * @param {object} settings - resolved configuration.
 * @param {object} exec - tool execution context.
 * @param {object} request - paths, arguments, and trim flag.
 * @returns {Promise<object>} the tool result value.
 */
async function captureFromPdf(ctx, settings, exec, request) {
  const { inputPath, outputPath, args, trim, input } = request
  const kit = ctx.get('officeKit')
  if (kit === undefined) {
    throw new Error('the document renderer is unavailable in this session, so PDF pages cannot be rendered')
  }
  const { target, info } = input
  const version = String(info.version)
  const source = {
    key: `longshot:${inputPath}`,
    version,
    ...(info.size === undefined ? {} : { bytes: info.size }),
    async read(_signal, maxBytes) {
      const content = await ctx.fs.readBytes(target, exec.signal, Math.max(maxBytes, 1))
      return { bytes: content, version }
    },
  }
  const dpi = Math.max(24, Math.min(Number(args.dpi ?? settings.dpi), 600))
  const pages = Array.isArray(args.pages) && args.pages.length > 0
    ? [...new Set(args.pages.map(page => Math.trunc(Number(page))))]
    : undefined
  const requested = pages === undefined ? MAX_PDF_PAGES : pages.length
  let rendered
  try {
    rendered = await kit.renderImages({
      extension: 'pdf',
      source,
      ...(pages === undefined ? {} : { pages }),
      dpi,
      maxImages: requested,
      // The renderer caps per-image pixels at 2^24; a larger value is rejected
      // outright instead of being clamped.
      maxPixels: MAX_IMAGE_PIXELS,
      maxDimension: MAX_IMAGE_PIXELS,
      maxBytes: 512 * 1024 * 1024,
    }, exec.signal)
  } catch (error) {
    throw new Error(`cannot render "${inputPath}" as a PDF: ${error?.message ?? String(error)}`)
  }
  if (!Array.isArray(rendered.images) || rendered.images.length === 0) {
    throw new Error(`cannot render "${inputPath}": the renderer returned no pages`)
  }
  // The renderer stops at `maxImages`; when that ceiling was reached the image
  // may be shorter than the document, which the result states explicitly.
  const complete = pages !== undefined || rendered.images.length < MAX_PDF_PAGES
  const gap = Math.max(0, Math.min(Number(args.gap ?? 0), 200))
  const assembled = assemblePages(rendered.images.map(image => image.png), {
    trim,
    gap,
    background: settings.background,
    tolerance: settings.tolerance,
    padding: Math.max(0, settings.padding),
  })
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, assembled.png)
  return {
    operation: 'pdf',
    file: outputPath,
    width: assembled.width,
    height: assembled.height,
    bytes: assembled.png.length,
    pages: rendered.images.length,
    trimmed: trim,
    complete,
  }
}

/**
 * Resolve and authorize one readable regular file through the filesystem service.
 * @param {object} ctx - plugin context.
 * @param {string} path - absolute path.
 * @param {AbortSignal} signal - cancellation.
 * @param {string} [shown] - path text to echo in a failure, defaults to `path`.
 * @returns {Promise<{ target: object, info: object }>} the resolved target and its metadata.
 */
async function readableFile(ctx, path, signal, shown) {
  const label = shown ?? path
  const where = label === path ? '' : ` at "${path}"`
  let target
  try {
    target = await ctx.fs.resolve(path, { signal })
  } catch (error) {
    throw new Error(`cannot capture "${label}": cannot read${where || ` "${path}"`}: ${error?.message ?? String(error)}`)
  }
  const info = await ctx.fs.stat(target, signal)
  if (info === undefined) throw new Error(`cannot capture "${label}": no such file${where}`)
  if (info.type !== 'file') throw new Error(`cannot capture "${label}": not a regular file${where}`)
  return { target, info }
}
