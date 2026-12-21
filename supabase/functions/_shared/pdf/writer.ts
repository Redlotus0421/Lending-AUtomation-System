// Minimal document layout engine on top of pdf-lib: wrapping (with bold runs),
// justification, pagination, running headers, tables with repeated headers.
import {
  clip, degrees, endPath, PDFDocument, PDFFont, PDFPage, popGraphicsState, pushGraphicsState, rectangle, rgb, StandardFonts, type RGB,
} from 'npm:pdf-lib@1.17.1'
import type { Run } from '../template.ts'

export const A4 = { width: 595.28, height: 841.89 }
export const A5 = { width: 419.53, height: 595.28 }

export const COLORS = {
  text: rgb(0.07, 0.09, 0.13),
  muted: rgb(0.38, 0.43, 0.5),
  rule: rgb(0.8, 0.84, 0.88),
  navy: rgb(0.078, 0.169, 0.29),
  teal: rgb(0.078, 0.722, 0.651),
  shade: rgb(0.945, 0.957, 0.973),
  white: rgb(1, 1, 1),
  red: rgb(0.86, 0.15, 0.15),
}

const REPLACEMENTS: Record<string, string> = {
  '₱': 'PHP ', ' ': ' ', ' ': ' ', ' ': ' ', '​': '', '≤': '<=', '≥': '>=', '→': '->', '✓': 'v',
}

export type Fonts = { serif: PDFFont; serifBold: PDFFont; sans: PDFFont; sansBold: PDFFont }

export class DocWriter {
  pdf!: PDFDocument
  fonts!: Fonts
  page!: PDFPage
  pages: PDFPage[] = []
  y = 0
  size = A4
  margin = { top: 64, bottom: 64, left: 62, right: 62 }
  onNewPage?: (w: DocWriter, pageIndex: number) => void
  private encodable = new Map<string, boolean>()

  static async create(size = A4, margin?: Partial<DocWriter['margin']>) {
    const w = new DocWriter()
    w.size = size
    if (margin) w.margin = { ...w.margin, ...margin }
    w.pdf = await PDFDocument.create()
    w.fonts = {
      serif: await w.pdf.embedFont(StandardFonts.TimesRoman),
      serifBold: await w.pdf.embedFont(StandardFonts.TimesRomanBold),
      sans: await w.pdf.embedFont(StandardFonts.Helvetica),
      sansBold: await w.pdf.embedFont(StandardFonts.HelveticaBold),
    }
    return w
  }

  get contentWidth() {
    return this.size.width - this.margin.left - this.margin.right
  }

  /** Make text safe for the WinAnsi-encoded standard fonts. */
  clean(text: string): string {
    let out = ''
    for (const ch of String(text ?? '')) {
      const r = REPLACEMENTS[ch]
      if (r !== undefined) {
        out += r
        continue
      }
      let ok = this.encodable.get(ch)
      if (ok === undefined) {
        try {
          this.fonts.sans.encodeText(ch)
          ok = true
        } catch {
          ok = false
        }
        this.encodable.set(ch, ok)
      }
      out += ok ? ch : '?'
    }
    return out
  }

  newPage() {
    this.page = this.pdf.addPage([this.size.width, this.size.height])
    this.pages.push(this.page)
    this.y = this.size.height - this.margin.top
    this.onNewPage?.(this, this.pages.length - 1)
    return this.page
  }

  ensure(height: number) {
    if (this.y - height < this.margin.bottom) this.newPage()
  }

  space(h: number) {
    this.y -= h
  }

  text(t: string, x: number, y: number, opts: { font?: PDFFont; size?: number; color?: RGB; page?: PDFPage } = {}) {
    const font = opts.font ?? this.fonts.serif
    ;(opts.page ?? this.page).drawText(this.clean(t), { x, y, size: opts.size ?? 10, font, color: opts.color ?? COLORS.text })
  }

  width(t: string, font: PDFFont, size: number) {
    return font.widthOfTextAtSize(this.clean(t), size)
  }

  textCentered(t: string, y: number, font: PDFFont, size: number, color: RGB = COLORS.text) {
    const w = this.width(t, font, size)
    this.text(t, (this.size.width - w) / 2, y, { font, size, color })
  }

  textRight(t: string, xRight: number, y: number, font: PDFFont, size: number, color: RGB = COLORS.text, page?: PDFPage) {
    const w = this.width(t, font, size)
    this.text(t, xRight - w, y, { font, size, color, page })
  }

  rule(opts: { color?: RGB; thickness?: number; gapBefore?: number; gapAfter?: number } = {}) {
    this.y -= opts.gapBefore ?? 4
    this.page.drawLine({
      start: { x: this.margin.left, y: this.y },
      end: { x: this.size.width - this.margin.right, y: this.y },
      thickness: opts.thickness ?? 0.6,
      color: opts.color ?? COLORS.rule,
    })
    this.y -= opts.gapAfter ?? 8
  }

  /** Wrap mixed bold/regular runs into lines. */
  wrapRuns(runs: Run[], maxWidth: number, size: number, regular: PDFFont, bold: PDFFont) {
    type Word = { text: string; font: PDFFont; width: number }
    const words: (Word & { spaceBefore: boolean })[] = []
    // whitespace at the end of one run must separate it from the next run
    let pendingSpace = false
    for (const r of runs) {
      const font = r.bold ? bold : regular
      const t = this.clean(r.text)
      const tokens = t.split(/(\s+)/)
      for (const tok of tokens) {
        if (!tok) continue
        if (/^\s+$/.test(tok)) {
          pendingSpace = true
          continue
        }
        // break very long tokens
        let rest = tok
        while (font.widthOfTextAtSize(rest, size) > maxWidth) {
          let cut = rest.length - 1
          while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut--
          words.push({ text: rest.slice(0, cut), font, width: font.widthOfTextAtSize(rest.slice(0, cut), size), spaceBefore: pendingSpace })
          pendingSpace = false
          rest = rest.slice(cut)
        }
        words.push({ text: rest, font, width: font.widthOfTextAtSize(rest, size), spaceBefore: pendingSpace || false })
        pendingSpace = false
      }
    }
    const spaceW = regular.widthOfTextAtSize(' ', size)
    // Words not preceded by whitespace (e.g. punctuation after a bold run) are glued
    // to the previous word so a line never starts with a stray quote or period.
    type W = Word & { spaceBefore: boolean }
    const units: { parts: W[]; width: number; spaceBefore: boolean }[] = []
    for (const w of words) {
      const last = units[units.length - 1]
      if (last && !w.spaceBefore) {
        last.parts.push(w)
        last.width += w.width
      } else {
        units.push({ parts: [w], width: w.width, spaceBefore: w.spaceBefore })
      }
    }
    const lines: { words: W[]; width: number }[] = []
    let cur: W[] = []
    let curW = 0
    for (const u of units) {
      const add = (cur.length && u.spaceBefore ? spaceW : 0) + u.width
      if (cur.length && curW + add > maxWidth) {
        lines.push({ words: cur, width: curW })
        cur = u.parts.map((p, i) => (i === 0 ? { ...p, spaceBefore: false } : p))
        curW = u.width
      } else {
        cur.push(...u.parts.map((p, i) => (i === 0 && !cur.length ? { ...p, spaceBefore: false } : p)))
        curW += add
      }
    }
    if (cur.length) lines.push({ words: cur, width: curW })
    return { lines, spaceW }
  }

  paragraph(runs: Run[], opts: {
    size?: number; lineHeight?: number; indent?: number; firstLinePrefix?: string; align?: 'left' | 'justify' | 'center'
    regular?: PDFFont; bold?: PDFFont; color?: RGB; spaceAfter?: number
  } = {}) {
    const size = opts.size ?? 10.5
    const lh = opts.lineHeight ?? size * 1.38
    const indent = opts.indent ?? 0
    const regular = opts.regular ?? this.fonts.serif
    const bold = opts.bold ?? this.fonts.serifBold
    const maxWidth = this.contentWidth - indent
    const { lines, spaceW } = this.wrapRuns(runs, maxWidth, size, regular, bold)
    lines.forEach((line, idx) => {
      this.ensure(lh)
      this.y -= lh
      const isLast = idx === lines.length - 1
      let x = this.margin.left + indent
      if (idx === 0 && opts.firstLinePrefix) {
        this.text(opts.firstLinePrefix, this.margin.left + indent - 16, this.y, { font: regular, size, color: opts.color })
      }
      let gap = spaceW
      const gaps = line.words.filter((w, i) => i > 0 && w.spaceBefore).length
      if (opts.align === 'center') x += (maxWidth - line.width) / 2
      else if ((opts.align ?? 'justify') === 'justify' && !isLast && gaps > 0) {
        const extra = (maxWidth - line.width) / gaps
        if (extra < spaceW * 3) gap = spaceW + extra
      }
      line.words.forEach((w, i) => {
        if (i > 0 && w.spaceBefore) x += gap
        this.page.drawText(w.text, { x, y: this.y, size, font: w.font, color: opts.color ?? COLORS.text })
        x += w.width
      })
    })
    this.y -= opts.spaceAfter ?? 5
  }

  /** Table with repeated header rows on page breaks. */
  table(opts: {
    columns: { label: string; width: number; align?: 'left' | 'right' | 'center' }[]
    rows: string[][]
    totals?: string[]
    size?: number
    rowHeight?: number
    headerFill?: RGB
    zebra?: boolean
    wrap?: boolean
  }) {
    const size = opts.size ?? 8
    const pad = 3.5
    const totalW = opts.columns.reduce((a, c) => a + c.width, 0)
    const scale = this.contentWidth / totalW
    const cols = opts.columns.map((c) => ({ ...c, width: c.width * scale }))
    const baseH = opts.rowHeight ?? size + 6
    const font = this.fonts.sans
    const bold = this.fonts.sansBold

    const cellLines = (text: string, w: number, f: PDFFont) => {
      if (!opts.wrap) return [this.clean(text)]
      return this.wrapRuns([{ text, bold: f === bold }], w - pad * 2, size, font, bold).lines.map((l) =>
        l.words.map((x, i) => (i > 0 && x.spaceBefore ? ' ' : '') + x.text).join(''))
    }

    let drawingHeader = false
    const drawRow = (cells: string[], f: PDFFont, fill?: RGB) => {
      const linesPer = cells.map((c, i) => cellLines(c ?? '', cols[i].width, f))
      const h = Math.max(baseH, Math.max(...linesPer.map((l) => l.length)) * (size + 2.5) + 4)
      if (this.y - h < this.margin.bottom) {
        this.newPage()
        if (!drawingHeader) drawHeader()
      }
      const top = this.y
      if (fill) {
        this.page.drawRectangle({ x: this.margin.left, y: top - h, width: this.contentWidth, height: h, color: fill })
      }
      let x = this.margin.left
      cells.forEach((_, i) => {
        const c = cols[i]
        linesPer[i].forEach((ln, li) => {
          const ty = top - pad - size - li * (size + 2.5) + 1
          const tw = f.widthOfTextAtSize(ln, size)
          const tx = c.align === 'right' ? x + c.width - pad - tw : c.align === 'center' ? x + (c.width - tw) / 2 : x + pad
          this.page.drawText(ln, { x: tx, y: ty, size, font: f, color: COLORS.text })
        })
        x += c.width
      })
      this.page.drawLine({ start: { x: this.margin.left, y: top - h }, end: { x: this.margin.left + this.contentWidth, y: top - h }, thickness: 0.4, color: COLORS.rule })
      this.y -= h
      return h
    }

    function drawHeader(this: void) {
      drawingHeader = true
      self.ensure(baseH * 2.2)
      self.page.drawLine({ start: { x: self.margin.left, y: self.y }, end: { x: self.margin.left + self.contentWidth, y: self.y }, thickness: 0.6, color: COLORS.rule })
      drawRow(cols.map((c) => c.label), bold, opts.headerFill ?? COLORS.shade)
      drawingHeader = false
    }
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this

    drawHeader()
    opts.rows.forEach((r, idx) => {
      drawRow(r, font, opts.zebra && idx % 2 === 1 ? rgb(0.98, 0.985, 0.99) : undefined)
    })
    if (opts.totals) drawRow(opts.totals, bold, COLORS.shade)
    this.y -= 6
  }

  /** Draw footers on all pages once the page count is known. */
  footer(draw: (page: PDFPage, index: number, total: number) => void) {
    const total = this.pages.length
    this.pages.forEach((p, i) => draw(p, i, total))
  }

  async save() {
    return await this.pdf.save({ useObjectStreams: false })
  }
}

export async function embedImage(pdf: PDFDocument, bytes: Uint8Array) {
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8
  if (isPng) return await pdf.embedPng(bytes)
  if (isJpg) return await pdf.embedJpg(bytes)
  return null
}

/** The EXIF orientation of a JPEG (1 = upright), so phone photos taken sideways are drawn upright. */
export function jpegOrientation(bytes: Uint8Array): number {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return 1
    const marker = bytes[at + 1]
    const len = view.getUint16(at + 2)
    if (marker === 0xda || marker === 0xd9) return 1 // image data starts: no EXIF
    if (marker === 0xe1 && at + 10 <= bytes.length && view.getUint32(at + 4) === 0x45786966) { // "Exif"
      const tiff = at + 10
      if (tiff + 8 > bytes.length) return 1
      const little = view.getUint16(tiff) === 0x4949
      const u16 = (o: number) => view.getUint16(o, little)
      const u32 = (o: number) => view.getUint32(o, little)
      const ifd = tiff + u32(tiff + 4)
      if (ifd + 2 > bytes.length) return 1
      const count = u16(ifd)
      for (let i = 0; i < count; i++) {
        const e = ifd + 2 + i * 12
        if (e + 12 > bytes.length) return 1
        if (u16(e) === 0x0112) {
          const v = u16(e + 8)
          return v >= 1 && v <= 8 ? v : 1
        }
      }
      return 1
    }
    at += 2 + len
  }
  return 1
}

/**
 * Draw a photo filling a box (cropped to the box, like a passport photo), upright whatever the phone's
 * EXIF orientation. Returns false when the bytes are not a PNG or JPEG.
 */
export async function drawPhoto(pdf: PDFDocument, page: PDFPage, bytes: Uint8Array, box: { x: number; y: number; width: number; height: number }) {
  const img = await embedImage(pdf, bytes)
  if (!img) return false
  // mirrored orientations are drawn like their unmirrored rotation
  const o = ({ 2: 1, 4: 3, 5: 8, 7: 6 } as Record<number, number>)[jpegOrientation(bytes)] ?? jpegOrientation(bytes)
  const sideways = o === 6 || o === 8
  const dw = sideways ? img.height : img.width
  const dh = sideways ? img.width : img.height
  const s = Math.max(box.width / dw, box.height / dh)
  const DW = dw * s, DH = dh * s
  const L = box.x + (box.width - DW) / 2
  const B = box.y + (box.height - DH) / 2
  const w = img.width * s, h = img.height * s
  page.pushOperators(pushGraphicsState(), rectangle(box.x, box.y, box.width, box.height), clip(), endPath())
  if (o === 3) page.drawImage(img, { x: L + DW, y: B + DH, width: w, height: h, rotate: degrees(180) })
  else if (o === 6) page.drawImage(img, { x: L, y: B + DH, width: w, height: h, rotate: degrees(-90) })
  else if (o === 8) page.drawImage(img, { x: L + DW, y: B, width: w, height: h, rotate: degrees(90) })
  else page.drawImage(img, { x: L, y: B, width: w, height: h })
  page.pushOperators(popGraphicsState())
  return true
}
