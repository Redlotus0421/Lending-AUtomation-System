// Page 1 of the Personal Loan Agreement Form: the lender's one-page form, with the borrower's photo in the
// upper-left corner and the loan details written in bold on its lines. The three signature lines are
// returned as signature fields, so each signature is later placed on its own line, large enough to read.
import { rgb } from 'npm:pdf-lib@1.17.1'
import { personalFormValues, type RenderData } from '../template.ts'
import type { SignatureField } from './agreement.ts'
import { drawPhoto, type DocWriter } from './writer.ts'

const LEFT = 48
const RIGHT = 547.2756
const LABEL_SIZE = 12.3
const INK = rgb(0, 0, 0)
const FAINT = rgb(0.55, 0.58, 0.62)

/** The borrower's photo: upper-left, passport proportions. */
export const PHOTO_BOX = { x: LEFT, y: 730, width: 72, height: 88 }

/** What was entered for the loan is printed at up to twice the size of the original form (12 pt), never below the labels when it fits. */
export const VALUE_MAX_SIZE = 24

/** label, its baseline, and where its line starts */
const LINES = [
  ['borrower', 'BORROWER', 708, 132.4765],
  ['lender', 'LENDER', 676, 108.5653],
  ['date', 'DATE LOAN IS MADE', 644, 184.4194],
  ['place', 'PLACE WHERE LOAN IS MADE', 612, 241.8235],
  ['amount', 'AMOUNT OF LOAN', 580, 170.7418],
  ['final_date', 'FINAL LOAN REPAYMENT DATE', 548, 250.0153],
  ['schedule', 'LOAN REPAYMENT SCHEDULE', 516, 244.5541],
  ['collateral', 'COLLATERAL', 146, 141.3571],
] as const

/** Signature lines 90 pt apart, so each signature can be drawn 64 pt tall (twice the original 32). */
const SIGNATURES = [
  ['borrower', 'SIGNATURE OF BORROWER', 372, 228.8347, 'BORROWER'],
  ['lender', 'SIGNATURE OF LENDER', 282, 204.9235, 'LENDER'],
  ['co_maker', 'SIGNATURE OF CO-MAKER', 192, 221.9959, 'CO-MAKER'],
] as const
const SIGNATURE_HEIGHT = 68

/** Signer roles that have a line on the form. */
export const PERSONAL_FORM_SIGNERS: readonly string[] = SIGNATURES.map((s) => s[0])

export async function drawPersonalForm(w: DocWriter, data: RenderData, photo?: Uint8Array | null): Promise<Record<string, SignatureField>> {
  const page = w.page
  const bold = w.fonts.sansBold
  const values = personalFormValues(data)
  const line = (x: number, y: number) => page.drawLine({ start: { x, y }, end: { x: RIGHT, y }, thickness: 0.75, color: INK })
  const centered = (t: string, y: number, size: number) => w.text(t, (w.size.width - w.width(t, bold, size)) / 2, y, { font: bold, size, color: INK })

  /**
   * The wording and size for a line: each wording at the largest size that fits (24 pt down to 8 pt). The fullest
   * wording is kept when it is still at least 16 pt (or as large as any shorter one); otherwise a shorter wording is
   * printed larger. The last one is cut short if none fits.
   */
  const fit = (options: string[], maxWidth: number) => {
    const list = options.map((o) => String(o ?? '').trim()).filter(Boolean)
    if (!list.length) return null
    const largest = (text: string) => {
      for (let size = VALUE_MAX_SIZE; size >= 8; size -= 0.5) if (w.width(text, bold, size) <= maxWidth) return size
      return 0
    }
    const sizes = list.map(largest)
    const best = Math.max(...sizes)
    if (best > 0) {
      const enough = Math.min(best, 16) - 0.5
      const i = sizes.findIndex((z) => z >= enough)
      return { text: list[i], size: sizes[i] }
    }
    let text = list[list.length - 1]
    while (text.length > 1 && w.width(`${text}...`, bold, 8) > maxWidth) text = text.slice(0, -1)
    return { text: `${text.trimEnd()}...`, size: 8 }
  }
  /** what was entered for this loan is printed in bold, larger than the printed labels */
  const write = (options: string[], x: number, y: number) => {
    const f = fit(options, RIGHT - x - 8)
    if (f) w.text(f.text, x + 6, y, { font: bold, size: f.size, color: INK })
  }

  /**
   * The repayment schedule keeps all its words (pay days, last payment) on two lines when one line would make it
   * smaller than 14 pt: "12 semi-monthly payments of PHP 2,166.67" / "(every 15th and 30th)".
   */
  const writeTwoLines = (text: string | undefined, x: number, y: number) => {
    if (!text) return false
    const maxWidth = RIGHT - x - 8
    const one = fit([text], maxWidth)
    const cut = text.indexOf(' (')
    if (!one || one.size >= 14 || cut < 0) return false
    const parts = [text.slice(0, cut), text.slice(cut + 1)]
    let size = 18
    while (size > 12 && parts.some((t) => w.width(t, bold, size) > maxWidth)) size -= 0.5
    if (parts.some((t) => w.width(t, bold, size) > maxWidth)) return false
    w.text(parts[0], x + 6, y, { font: bold, size, color: INK })
    w.text(parts[1], x + 6, y - 17, { font: bold, size, color: INK })
    return true
  }

  // the borrower's photo in the upper-left corner, the title beside it
  const b = PHOTO_BOX
  let drawn = false
  if (photo?.length) {
    try {
      drawn = await drawPhoto(w.pdf, page, photo, b)
    } catch (_) {
      drawn = false // an unreadable picture leaves the box empty
    }
  }
  if (!drawn) {
    page.drawRectangle({ x: b.x, y: b.y, width: b.width, height: b.height, color: rgb(0.965, 0.97, 0.975) })
    const t = 'PHOTO'
    w.text(t, b.x + (b.width - w.width(t, w.fonts.sans, 8)) / 2, b.y + b.height / 2 - 3, { font: w.fonts.sans, size: 8, color: FAINT })
  }
  page.drawRectangle({ x: b.x, y: b.y, width: b.width, height: b.height, borderColor: INK, borderWidth: 0.75 })
  const title = 'PERSONAL LOAN AGREEMENT FORM'
  const titleLeft = b.x + b.width + 14
  let titleSize = 19
  while (titleSize > 14 && w.width(title, bold, titleSize) > RIGHT - titleLeft) titleSize -= 0.5
  w.text(title, titleLeft + (RIGHT - titleLeft - w.width(title, bold, titleSize)) / 2, 767, { font: bold, size: titleSize, color: INK })

  for (const [key, label, y, x] of LINES) {
    w.text(label, LEFT, y, { font: bold, size: LABEL_SIZE, color: INK })
    line(x, y - 3)
    const v = values[key]
    const options = (Array.isArray(v) ? v : [v]).map((o) => String(o ?? '').trim()).filter(Boolean)
    if (key === 'schedule' && writeTwoLines(options[0], x, y)) continue
    write(options, x, y)
  }
  page.drawLine({ start: { x: LEFT, y: 487 }, end: { x: RIGHT, y: 487 }, thickness: 0.75, color: INK })
  centered('AGREEMENT: BORROWER AND LENDER BOTH', 466, LABEL_SIZE)
  centered('AGREE TO THE TERMS AS DESCRIBED ABOVE.', 449, LABEL_SIZE)

  const fields: Record<string, SignatureField> = {}
  const signers = data.agreement.required_signers ?? []
  for (const [role, label, y, x, name] of SIGNATURES) {
    w.text(label, LEFT, y, { font: bold, size: LABEL_SIZE, color: INK })
    line(x, y - 3)
    if (signers.includes(role)) {
      // the signature sits on the line; the signer's name and the date signed are printed under it
      fields[role] = { page: w.pages.length - 1, x, y: y - 1, width: RIGHT - x, height: SIGNATURE_HEIGHT, textY: y - 12, label: name }
    } else if (role === 'co_maker') {
      write(['None'], x, y)
    }
  }

  w.text('No online banking. Payments must be made on the agreed repayment date.', LEFT, 114, { font: w.fonts.sans, size: 11.5, color: INK })
  w.text('Penalties apply to incomplete or unpaid payments.', LEFT, 97, { font: w.fonts.sans, size: 11.5, color: INK })
  centered('THE AGREEMENT IS NOW IN FORCE', 68.88976, 19)
  return fields
}
