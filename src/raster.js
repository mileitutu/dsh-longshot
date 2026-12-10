/**
 * Vertical image assembly and whitespace trimming for long screenshots.
 *
 * Both operations work on the decoded RGB model from `./png.js` so that
 * stitching and trimming stay one pass over memory instead of one library call
 * per page.
 *
 * @module dsh-longshot/raster
 */

import { decodePng, encodePng } from './png.js'

/** Maximum pixels of one assembled image; above this browsers struggle to open it. */
const MAX_PIXELS = 200_000_000

/**
 * Stack decoded images top to bottom on a white canvas.
 *
 * Pages keep their own aspect ratio; when widths differ, each page is centred
 * on the width of the widest page so a mixed-size document still reads as one
 * continuous image.
 *
 * @param {{ width: number, height: number, data: Buffer }[]} images - images in reading order.
 * @param {{ background?: number[], gap?: number }} [options] - canvas background and gap between pages.
 * @returns {{ width: number, height: number, data: Buffer }} the assembled image.
 * @throws when the result would exceed the pixel ceiling.
 */
export function stackVertically(images, options = {}) {
  if (images.length === 0) throw new Error('cannot stack an empty image list')
  const { background = [255, 255, 255], gap = 0 } = options
  const width = Math.max(...images.map(image => image.width))
  const height = images.reduce((total, image) => total + image.height, 0) + gap * (images.length - 1)
  if (width * height > MAX_PIXELS) {
    throw new Error(`assembled image would be ${width}x${height} pixels, above the ${MAX_PIXELS}-pixel limit; render at a lower dpi or select fewer pages`)
  }
  const data = Buffer.allocUnsafe(width * height * 3)
  for (let i = 0; i < data.length; i += 3) {
    data[i] = background[0]
    data[i + 1] = background[1]
    data[i + 2] = background[2]
  }
  const rowBytes = width * 3
  let top = 0
  for (const image of images) {
    const left = Math.floor((width - image.width) / 2)
    const sourceRow = image.width * 3
    for (let y = 0; y < image.height; y++) {
      const target = (top + y) * rowBytes + left * 3
      image.data.copy(data, target, y * sourceRow, y * sourceRow + sourceRow)
    }
    top += image.height + gap
  }
  return { width, height, data }
}

/**
 * Whether one pixel is within tolerance of the background color.
 * @param {Buffer} data - RGB pixel buffer.
 * @param {number} offset - byte offset of the pixel.
 * @param {number[]} background - reference color.
 * @param {number} tolerance - per-channel absolute tolerance.
 * @returns {boolean} true when the pixel counts as empty background.
 */
function isEmpty(data, offset, background, tolerance) {
  return Math.abs(data[offset] - background[0]) <= tolerance
    && Math.abs(data[offset + 1] - background[1]) <= tolerance
    && Math.abs(data[offset + 2] - background[2]) <= tolerance
}

/**
 * Detect the content boundaries of an image.
 *
 * Sampling scans every `sampleStep`-th pixel when the image is large, which
 * keeps a tall screenshot cheap while still finding page margins reliably.
 *
 * @param {{ width: number, height: number, data: Buffer }} image - source image.
 * @param {{ background?: number[], tolerance?: number, sampleStep?: number }} [options] - background color and scan coarseness.
 * @returns {{ left: number, top: number, right: number, bottom: number, empty: boolean }} inclusive content bounds; `empty` when no content was found.
 */
export function contentBounds(image, options = {}) {
  const { background = [255, 255, 255], tolerance = 6, sampleStep = 1 } = options
  const { width, height, data } = image
  const step = Math.max(1, Math.min(sampleStep, Math.max(1, Math.floor(Math.min(width, height) / 2))))
  const rowBytes = width * 3
  const columnHasContent = new Uint8Array(width)

  let top = -1
  let bottom = -1
  for (let y = 0; y < height; y += step) {
    const rowStart = y * rowBytes
    let rowContent = false
    for (let x = 0; x < width; x += step) {
      if (!isEmpty(data, rowStart + x * 3, background, tolerance)) {
        columnHasContent[x] = 1
        rowContent = true
      }
    }
    if (rowContent) {
      if (top === -1) top = y
      bottom = y
    }
  }
  if (top === -1) return { left: 0, top: 0, right: width - 1, bottom: height - 1, empty: true }

  // Refine the vertical edges at full resolution: a coarse step can miss the
  // exact first and last content row and leave a visible margin.
  for (let y = top; y >= 0; y--) {
    if (!rowIsEmpty(data, y * rowBytes, width, background, tolerance, 1)) { top = y; break }
    if (y === 0) top = 0
  }
  for (let y = bottom; y < height; y++) {
    if (!rowIsEmpty(data, y * rowBytes, width, background, tolerance, 1)) { bottom = y; break }
  }

  let left = 0
  while (left < width && columnHasContent[left] !== 1) left++
  let right = width - 1
  while (right > left && columnHasContent[right] !== 1) right--
  return { left, top, right, bottom, empty: false }
}

/**
 * Whether a whole row is background within tolerance.
 * @param {Buffer} data - RGB pixel buffer.
 * @param {number} rowStart - byte offset of the row.
 * @param {number} width - pixels per row.
 * @param {number[]} background - reference color.
 * @param {number} tolerance - per-channel absolute tolerance.
 * @param {number} step - pixel stride.
 * @returns {boolean} true when the row holds no content.
 */
function rowIsEmpty(data, rowStart, width, background, tolerance, step) {
  for (let x = 0; x < width; x += step) {
    if (!isEmpty(data, rowStart + x * 3, background, tolerance)) return false
  }
  return true
}

/**
 * Crop an image to a rectangle, keeping the pixel model unchanged.
 * @param {{ width: number, height: number, data: Buffer }} image - source image.
 * @param {{ left: number, top: number, right: number, bottom: number }} bounds - inclusive bounds.
 * @param {{ padding?: number }} [options] - margin added back around the content.
 * @returns {{ width: number, height: number, data: Buffer }} the cropped image.
 */
export function crop(image, bounds, options = {}) {
  const { padding = 0 } = options
  const left = Math.max(0, bounds.left - padding)
  const top = Math.max(0, bounds.top - padding)
  const right = Math.min(image.width - 1, bounds.right + padding)
  const bottom = Math.min(image.height - 1, bounds.bottom + padding)
  const width = right - left + 1
  const height = bottom - top + 1
  if (width <= 0 || height <= 0) throw new Error('cannot crop an image to an empty rectangle')
  const data = Buffer.allocUnsafe(width * height * 3)
  const sourceRow = image.width * 3
  for (let y = 0; y < height; y++) {
    const from = (top + y) * sourceRow + left * 3
    image.data.copy(data, y * width * 3, from, from + width * 3)
  }
  return { width, height, data }
}

/**
 * Trim surrounding background from every given page, then stack the results.
 * @param {Buffer[]} pngs - page images as PNG bytes.
 * @param {{ trim: boolean, gap: number, background: number[], tolerance: number, padding: number }} options - assembly settings.
 * @returns {{ png: Buffer, width: number, height: number, pageSizes: {width: number, height: number}[] }} result image and per-page sizes.
 */
export function assemblePages(pngs, options) {
  const { trim, gap, background, tolerance, padding } = options
  const pageSizes = []
  const images = pngs.map((png) => {
    let image = decodePng(png)
    if (trim) {
      const bounds = contentBounds(image, { background, tolerance })
      if (!bounds.empty) image = crop(image, bounds, { padding })
    }
    pageSizes.push({ width: image.width, height: image.height })
    return image
  })
  const stacked = stackVertically(images, { background, gap })
  return { png: encodePng(stacked), width: stacked.width, height: stacked.height, pageSizes }
}

/**
 * Trim one rendered page in place.
 * @param {Buffer} png - page image bytes.
 * @param {{ background: number[], tolerance: number, padding: number }} options - trim settings.
 * @returns {{ png: Buffer, width: number, height: number, empty: boolean }} trimmed image; `empty` when the page had no content.
 */
export function trimPage(png, options) {
  const { background, tolerance, padding } = options
  const image = decodePng(png)
  const bounds = contentBounds(image, { background, tolerance })
  if (bounds.empty) return { png: encodePng(image), width: image.width, height: image.height, empty: true }
  const cropped = crop(image, bounds, { padding })
  return { png: encodePng(cropped), width: cropped.width, height: cropped.height, empty: false }
}
