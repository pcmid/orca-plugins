// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1..20).
// Produces a crisp, standards-compliant SVG with 4-module quiet zone for instant phone scanning.

// Error correction codewords per block and block structure for EC level M (Versions 1..20).
// Tuple: [totalCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCodewords, group2Blocks, group2DataCodewords]
const VERSION_EC_M: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
  [0, 0, 0, 0, 0, 0], // dummy 0
  [26, 10, 1, 16, 0, 0], // V1  (21x21)
  [44, 16, 1, 28, 0, 0], // V2  (25x25)
  [70, 26, 1, 44, 0, 0], // V3  (29x29)
  [100, 18, 2, 32, 0, 0], // V4  (33x33)
  [134, 24, 2, 43, 0, 0], // V5  (37x37)
  [172, 16, 4, 27, 0, 0], // V6  (41x41)
  [196, 18, 4, 31, 0, 0], // V7  (45x45)
  [242, 22, 2, 38, 2, 39], // V8  (49x49)
  [292, 22, 3, 36, 2, 37], // V9  (53x53)
  [346, 26, 4, 43, 1, 44], // V10 (57x57)
  [404, 30, 1, 50, 4, 51], // V11 (61x61)
  [466, 22, 6, 36, 2, 37], // V12 (65x65)
  [532, 22, 8, 37, 1, 38], // V13 (69x69)
  [581, 24, 4, 40, 5, 41], // V14 (73x73)
  [655, 24, 5, 41, 5, 42], // V15 (77x77)
  [733, 28, 7, 45, 3, 46], // V16 (81x81)
  [815, 28, 10, 46, 1, 47], // V17 (85x85)
  [901, 26, 9, 43, 4, 44], // V18 (89x89)
  [991, 26, 3, 44, 11, 45], // V19 (93x93)
  [1085, 26, 3, 41, 13, 42] // V20 (97x97)
]

const ALIGNMENT_CENTERS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90]
]

// GF(256) with primitive polynomial 0x11D.
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]!
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor)
      }
    }
  }
  return rem
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1)
  }
}

function chooseVersion(byteLen: number): number {
  for (let v = 1; v < VERSION_EC_M.length; v += 1) {
    const [, , g1Count, g1Data, g2Count, g2Data] = VERSION_EC_M[v]!
    const totalDataCodewords = g1Count * g1Data + g2Count * g2Data
    const charCountBits = v <= 9 ? 8 : 16
    const requiredBits = 4 + charCountBits + byteLen * 8
    if (requiredBits <= totalDataCodewords * 8) {
      return v
    }
  }
  throw new Error(`Payload too large for QR code (${byteLen} bytes)`)
}

function buildCodewords(dataBytes: Uint8Array, version: number): Uint8Array {
  const [, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = VERSION_EC_M[version]!
  const totalDataCodewords = g1Blocks * g1Data + g2Blocks * g2Data
  const totalDataBits = totalDataCodewords * 8

  const bits: number[] = []
  appendBits(bits, 0b0100, 4) // Byte mode
  appendBits(bits, dataBytes.length, version <= 9 ? 8 : 16)
  for (let i = 0; i < dataBytes.length; i += 1) {
    appendBits(bits, dataBytes[i]!, 8)
  }
  // Terminator (up to 4 zero bits)
  appendBits(bits, 0, Math.min(4, totalDataBits - bits.length))
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0)

  const dataCodewords = new Uint8Array(totalDataCodewords)
  const byteCount = bits.length / 8
  for (let i = 0; i < byteCount; i += 1) {
    let b = 0
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i * 8 + j]!
    dataCodewords[i] = b
  }
  // Pad codewords 0xEC, 0x11
  for (let i = byteCount, pad = 0; i < totalDataCodewords; i += 1, pad += 1) {
    dataCodewords[i] = pad % 2 === 0 ? 0xec : 0x11
  }

  // Split into blocks and compute RS error correction
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < g1Blocks; i += 1) {
    const slice = dataCodewords.subarray(offset, offset + g1Data)
    offset += g1Data
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeRemainder(slice, ecPerBlock))
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const slice = dataCodewords.subarray(offset, offset + g2Data)
    offset += g2Data
    dataBlocks.push(slice)
    ecBlocks.push(rsComputeRemainder(slice, ecPerBlock))
  }

  // Interleave data codewords, then EC codewords
  const out: number[] = []
  const maxDataLen = Math.max(g1Data, g2Data)
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]!)
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of ecBlocks) {
      out.push(block[i]!)
    }
  }
  return new Uint8Array(out)
}

function computeFormatBits(mask: number): number {
  // EC level M = 0b00
  const data = (0b00 << 3) | (mask & 0b111)
  let rem = data << 10
  const poly = 0b10100110111
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10)
  }
  return ((data << 10) | rem) ^ 0b101010000010010
}

function computeVersionBits(version: number): number {
  let rem = version << 12
  const poly = 0b1111100100101
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12)
  }
  return (version << 12) | rem
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function penaltyScore(modules: Uint8Array, size: number): number {
  let score = 0
  const at = (r: number, c: number) => modules[r * size + c]!

  // Rule 1: runs of 5+ same-color modules
  for (let r = 0; r < size; r += 1) {
    let runColor = at(r, 0)
    let runLen = 1
    for (let c = 1; c < size; c += 1) {
      const color = at(r, c)
      if (color === runColor) {
        runLen += 1
        if (runLen === 5) score += 3
        else if (runLen > 5) score += 1
      } else {
        runColor = color
        runLen = 1
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = at(0, c)
    let runLen = 1
    for (let r = 1; r < size; r += 1) {
      const color = at(r, c)
      if (color === runColor) {
        runLen += 1
        if (runLen === 5) score += 3
        else if (runLen > 5) score += 1
      } else {
        runColor = color
        runLen = 1
      }
    }
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = at(r, c)
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) {
        score += 3
      }
    }
  }

  // Rule 3: finder-like patterns 10111010000 or 00001011101
  const matchFinderPattern = (get: (i: number) => number, len: number): number => {
    let count = 0
    for (let i = 0; i <= len - 11; i += 1) {
      const p1 =
        get(i) === 1 &&
        get(i + 1) === 0 &&
        get(i + 2) === 1 &&
        get(i + 3) === 1 &&
        get(i + 4) === 1 &&
        get(i + 5) === 0 &&
        get(i + 6) === 1 &&
        get(i + 7) === 0 &&
        get(i + 8) === 0 &&
        get(i + 9) === 0 &&
        get(i + 10) === 0
      const p2 =
        get(i) === 0 &&
        get(i + 1) === 0 &&
        get(i + 2) === 0 &&
        get(i + 3) === 0 &&
        get(i + 4) === 1 &&
        get(i + 5) === 0 &&
        get(i + 6) === 1 &&
        get(i + 7) === 1 &&
        get(i + 8) === 1 &&
        get(i + 9) === 0 &&
        get(i + 10) === 1
      if (p1 || p2) count += 40
    }
    return count
  }
  for (let r = 0; r < size; r += 1) {
    score += matchFinderPattern((c) => at(r, c), size)
  }
  for (let c = 0; c < size; c += 1) {
    score += matchFinderPattern((r) => at(r, c), size)
  }

  // Rule 4: dark ratio balance
  let dark = 0
  for (let i = 0; i < modules.length; i += 1) dark += modules[i]!
  const k = Math.floor(Math.abs((dark * 100) / modules.length - 50) / 5)
  score += k * 10

  return score
}

export type QrMatrix = {
  version: number
  size: number
  modules: Uint8Array
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const version = chooseVersion(bytes.length)
  const size = version * 4 + 17
  const codewords = buildCodewords(bytes, version)

  const base = new Uint8Array(size * size)
  const isFunction = new Uint8Array(size * size)

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    base[r * size + c] = dark ? 1 : 0
    isFunction[r * size + c] = 1
  }

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        setFn(top + dr, left + dc, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version]!
  for (const r of centers) {
    for (const c of centers) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) {
        continue
      }
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i += 1) {
    setFn(8, i, false)
    setFn(i, 8, false)
  }
  for (let i = 0; i < 8; i += 1) {
    setFn(8, size - 1 - i, false)
    setFn(size - 1 - i, 8, false)
  }
  setFn(size - 8, 8, true)

  // Version information (versions >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version)
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, bit)
      setFn(b, a, bit)
    }
  }

  // Place data bits in zigzag columns
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j += 1) {
        const c = right - j
        if (isFunction[r * size + c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1
          bitIndex += 1
        }
        base[r * size + c] = dark ? 1 : 0
      }
    }
  }

  const writeFormat = (grid: Uint8Array, mask: number) => {
    const bits = computeFormatBits(mask)
    for (let i = 0; i <= 5; i += 1) grid[8 * size + i] = (bits >>> (14 - i)) & 1
    grid[8 * size + 7] = (bits >>> 8) & 1
    grid[8 * size + 8] = (bits >>> 7) & 1
    grid[7 * size + 8] = (bits >>> 6) & 1
    for (let i = 9; i < 15; i += 1) grid[(14 - i) * size + 8] = (bits >>> (14 - i)) & 1

    for (let i = 0; i < 8; i += 1) grid[8 * size + (size - 1 - i)] = (bits >>> i) & 1
    for (let i = 0; i < 7; i += 1) grid[(size - 1 - i) * size + 8] = (bits >>> (14 - i)) & 1
    grid[(size - 8) * size + 8] = 1
  }

  // Evaluate all 8 masks and choose lowest penalty
  let bestModules = new Uint8Array(base)
  let bestScore = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(base)
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const idx = r * size + c
        if (!isFunction[idx] && maskCondition(mask, r, c)) {
          candidate[idx] = candidate[idx]! ^ 1
        }
      }
    }
    writeFormat(candidate, mask)
    const score = penaltyScore(candidate, size)
    if (score < bestScore) {
      bestScore = score
      bestModules = candidate
    }
  }

  return { version, size, modules: bestModules }
}

/**
 * Renders a standards-compliant crisp SVG QR code with a 4-module white quiet zone.
 */
export function renderQrSvg(text: string, sizePx = 220): string {
  const { size, modules } = encodeQrMatrix(text)
  const quiet = 4
  const total = size + quiet * 2
  const parts: string[] = []

  for (let r = 0; r < size; r += 1) {
    let runStart = -1
    for (let c = 0; c <= size; c += 1) {
      const dark = c < size && modules[r * size + c] === 1
      if (dark && runStart === -1) {
        runStart = c
      } else if (!dark && runStart !== -1) {
        const len = c - runStart
        parts.push(`M${runStart + quiet},${r + quiet}h${len}v1h-${len}z`)
        runStart = -1
      }
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges" role="img" aria-label="Share code QR">`,
    `<rect width="${total}" height="${total}" fill="#ffffff"/>`,
    `<path d="${parts.join('')}" fill="#0f1115"/>`,
    `</svg>`
  ].join('')
}
