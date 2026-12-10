/**
 * Minimal, dependency-free PNG codec.
 *
 * Only what long-screenshot assembly needs: decode the 8-bit non-interlaced
 * PNGs produced by Chromium and by the Office kit into RGB pixels, and encode
 * the stitched/trimmed result back to PNG. Alpha is composited over white so
 * every downstream row scan and trim decision sees one pixel model.
 *
 * @module dsh-longshot/png
 */

import zlib from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Empty CRC table, filled on first use. */
let crcTable = null

/** Build (once) the standard CRC-32 lookup table. */
function getCrcTable() {
  if (crcTable !== null) return crcTable
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c
  }
  crcTable = table
  return table
}

/** CRC-32 over one chunk payload, as PNG requires (type bytes included). */
function crc32(...buffers) {
  const table = getCrcTable()
  let crc = 0xffffffff
  for (const buffer of buffers) {
    for (let i = 0; i < buffer.length; i++) crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Channel count of each supported PNG color type. */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

/**
 * Decode a PNG into tightly packed 8-bit RGB pixels.
 * @param {Buffer | Uint8Array} input - PNG bytes.
 * @returns {{ width: number, height: number, data: Buffer }} RGB pixels, 3 bytes each.
 * @throws when the image is not an 8-bit, non-interlaced PNG of a supported color type.
 */
export function decodePng(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG image')
  let offset = 8
  let header = null
  let palette = null
  const idat = []
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('latin1', offset + 4, offset + 8)
    const data = buf.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      }
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'PLTE') {
      palette = data
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  if (header === null) throw new Error('PNG has no IHDR chunk')
  const { width, height, bitDepth, colorType, interlace } = header
  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth}`)
  if (interlace !== 0) throw new Error('interlaced PNG is not supported')
  const channels = CHANNELS[colorType]
  if (channels === undefined) throw new Error(`unsupported PNG color type ${colorType}`)
  if (colorType === 3 && palette === null) throw new Error('palette PNG has no PLTE chunk')
  if (idat.length === 0) throw new Error('PNG has no IDAT chunk')

  const inflated = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const expected = height * (stride + 1)
  if (inflated.length < expected) {
    throw new Error(`PNG image data is truncated (${inflated.length} of ${expected} bytes)`)
  }
  unfilter(inflated, width, height, channels, stride)

  const data = Buffer.allocUnsafe(width * height * 3)
  const pixels = width * height
  if (colorType === 6) {
    for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 4, d += 3) {
      const alpha = inflated[s + 3]
      if (alpha === 255) {
        data[d] = inflated[s]; data[d + 1] = inflated[s + 1]; data[d + 2] = inflated[s + 2]
      } else {
        const inverse = 255 - alpha
        data[d] = (inflated[s] * alpha + 255 * inverse + 127) / 255
        data[d + 1] = (inflated[s + 1] * alpha + 255 * inverse + 127) / 255
        data[d + 2] = (inflated[s + 2] * alpha + 255 * inverse + 127) / 255
      }
    }
  } else if (colorType === 2) {
    for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 3, d += 3) {
      data[d] = inflated[s]; data[d + 1] = inflated[s + 1]; data[d + 2] = inflated[s + 2]
    }
  } else if (colorType === 0) {
    for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 1, d += 3) {
      data[d] = data[d + 1] = data[d + 2] = inflated[s]
    }
  } else if (colorType === 4) {
    for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 2, d += 3) {
      const gray = inflated[s]
      const alpha = inflated[s + 1]
      data[d] = data[d + 1] = data[d + 2] = (gray * alpha + 255 * (255 - alpha) + 127) / 255
    }
  } else {
    for (let p = 0, s = 0, d = 0; p < pixels; p++, s += 1, d += 3) {
      const index = inflated[s] * 3
      data[d] = palette[index]; data[d + 1] = palette[index + 1]; data[d + 2] = palette[index + 2]
    }
  }
  return { width, height, data }
}

/**
 * Reverse PNG row filters in place, leaving unfiltered scanlines.
 * @param {Buffer} raw - inflated image data including one filter byte per row.
 * @param {number} width - pixel width.
 * @param {number} height - pixel height.
 * @param {number} channels - bytes per pixel.
 * @param {number} stride - pixel bytes per row.
 */
function unfilter(raw, width, height, channels, stride) {
  const previous = Buffer.alloc(stride)
  const current = Buffer.alloc(stride)
  let position = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[position++]
    raw.copy(current, 0, position, position + stride)
    position += stride
    if (filter === 1) {
      for (let i = channels; i < stride; i++) current[i] = (current[i] + current[i - channels]) & 0xff
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++) current[i] = (current[i] + previous[i]) & 0xff
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? current[i - channels] : 0
        current[i] = (current[i] + ((left + previous[i]) >> 1)) & 0xff
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? current[i - channels] : 0
        const upperLeft = i >= channels ? previous[i - channels] : 0
        current[i] = (current[i] + paeth(left, previous[i], upperLeft)) & 0xff
      }
    } else if (filter !== 0) {
      throw new Error(`unsupported PNG row filter ${filter}`)
    }
    current.copy(raw, y * stride)
    current.copy(previous)
  }
}

/** PNG Paeth predictor. */
function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

/**
 * Encode 8-bit RGB pixels as a PNG.
 * @param {{ width: number, height: number, data: Buffer }} image - RGB pixels, 3 bytes each.
 * @returns {Buffer} PNG bytes.
 */
export function encodePng(image) {
  const { width, height, data } = image
  const stride = width * 3
  // Filter type 0 ("none") per row keeps the writer simple; the PNG stream is
  // still deflated, so file size stays reasonable for screenshot content.
  const raw = Buffer.allocUnsafe(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Build one length/type/data/CRC PNG chunk.
 * @param {string} type - four-character chunk type.
 * @param {Buffer} data - chunk payload.
 * @returns {Buffer} the complete chunk.
 */
function chunk(type, data) {
  const typeBytes = Buffer.from(type, 'latin1')
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBytes.copy(out, 4)
  data.copy(out, 8)
  out.writeUInt32BE(crc32(typeBytes, data), 8 + data.length)
  return out
}
