// Full documents (agreements, payment records, reports) on a Bluetooth thermal printer: each PDF page is drawn,
// cropped to its content, fitted to the roll width and sent as an ESC/POS raster image (GS v 0).
// The same rule as PrintRaster.kt on Android.
import type { PaperWidth } from '@/features/payments/receipt/model'

/** Printable dots across the roll at 203 dpi: 384 on 58 mm paper, 576 on 80 mm paper. */
export const rollDots = (paper: PaperWidth) => (paper === 80 ? 576 : 384)

/**
 * ESC/POS bytes for one grey image (0 = black … 255 = white, row by row), already as wide as the roll.
 * Floyd–Steinberg dithering keeps photos and signatures recognisable; sent in bands of at most 128 rows.
 */
export function escposRaster(gray: ArrayLike<number>, width: number, height: number): Uint8Array {
  const bytesPerRow = Math.ceil(width / 8)
  const err = Float32Array.from(gray as ArrayLike<number>)
  const bits = new Uint8Array(bytesPerRow * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const old = err[i]
      const black = old < 128
      if (black) bits[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7)
      const e = old - (black ? 0 : 255)
      if (x + 1 < width) err[i + 1] += (e * 7) / 16
      if (y + 1 < height) {
        if (x > 0) err[i + width - 1] += (e * 3) / 16
        err[i + width] += (e * 5) / 16
        if (x + 1 < width) err[i + width + 1] += e / 16
      }
    }
  }
  const out: number[] = []
  for (let y = 0; y < height; y += 128) {
    const rows = Math.min(128, height - y)
    out.push(0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, rows & 0xff, rows >> 8)
    for (let k = y * bytesPerRow; k < (y + rows) * bytesPerRow; k++) out.push(bits[k])
  }
  return new Uint8Array(out)
}

/** The box of non-white pixels [left, top, right, bottom] with a small margin; the whole image when blank. */
export function contentBounds(gray: ArrayLike<number>, width: number, height: number, threshold = 235, margin = 6): [number, number, number, number] {
  let l = width, t = height, r = -1, b = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (gray[y * width + x] < threshold) {
        if (x < l) l = x
        if (x > r) r = x
        if (y < t) t = y
        if (y > b) b = y
      }
    }
  }
  if (r < 0) return [0, 0, width, height]
  return [Math.max(0, l - margin), Math.max(0, t - margin), Math.min(width, r + 1 + margin), Math.min(height, b + 1 + margin)]
}

function grayOf(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const d = ctx.getImageData(0, 0, w, h).data
  const g = new Uint8ClampedArray(w * h)
  for (let i = 0; i < g.length; i++) {
    const a = d[i * 4 + 3]
    const lum = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000
    g[i] = (lum * a + 255 * (255 - a)) / 255 // transparent counts as white paper
  }
  return g
}

/** ESC/POS bytes that print every page of a PDF on the roll, one after the other, then feed and cut. */
export async function pdfEscPos(pdf: Uint8Array, paper: PaperWidth): Promise<Uint8Array> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const { default: workerSrc } = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')
  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc
  const dots = rollDots(paper)
  const doc = await pdfjs.getDocument({ data: pdf.slice() }).promise
  const parts: Uint8Array[] = [new Uint8Array([0x1b, 0x40, 0x1b, 0x61, 0x00])]
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n)
    const base = page.getViewport({ scale: 1 })
    // drawn at about 2.5x the roll width, so cropping the margins still leaves enough detail
    const vp = page.getViewport({ scale: (dots * 2.5) / base.width })
    const c = document.createElement('canvas')
    c.width = Math.ceil(vp.width)
    c.height = Math.ceil(vp.height)
    const ctx = c.getContext('2d', { willReadFrequently: true })!
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, c.width, c.height)
    await page.render({ canvasContext: ctx, viewport: vp, canvas: c } as Parameters<typeof page.render>[0]).promise
    const [l, t, r, b] = contentBounds(grayOf(ctx, c.width, c.height), c.width, c.height)
    const h = Math.max(1, Math.round(((b - t) * dots) / (r - l)))
    const out = document.createElement('canvas')
    out.width = dots
    out.height = h
    const octx = out.getContext('2d', { willReadFrequently: true })!
    octx.fillStyle = '#fff'
    octx.fillRect(0, 0, dots, h)
    octx.imageSmoothingQuality = 'high'
    octx.drawImage(c, l, t, r - l, b - t, 0, 0, dots, h)
    parts.push(escposRaster(grayOf(octx, dots, h), dots, h))
    if (n < doc.numPages) parts.push(new Uint8Array([0x1b, 0x64, 0x03])) // a little paper between pages
  }
  parts.push(new Uint8Array([0x1b, 0x64, 0x04, 0x1d, 0x56, 0x42, 0x00])) // feed, then partial cut
  const total = parts.reduce((a, p) => a + p.length, 0)
  const all = new Uint8Array(total)
  let at = 0
  for (const p of parts) { all.set(p, at); at += p.length }
  return all
}
