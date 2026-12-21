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

/** label, its baseline, and where its line starts */
const LINES = [
  ['borrower', 'BORROWER', 706, 132.4765],
  ['lender', 'LENDER', 672, 108.5653],
  ['date', 'DATE LOAN IS MADE', 638, 184.4194],
  ['place', 'PLACE WHERE LOAN IS MADE', 604, 241.8235],
  ['amount', 'AMOUNT OF LOAN', 570, 170.7418],
  ['final_date', 'FINAL LOAN REPAYMENT DATE', 536, 250.0153],
  ['schedule', 'LOAN REPAYMENT SCHEDULE', 502, 244.5541],
  ['collateral', 'COLLATERAL', 186.8898, 141.3571],
] as const

/** Signature lines 74 pt apart, so each signature can be drawn 48 pt tall (it was 32). */
const SIGNATURES = [
  ['borrower', 'SIGNATURE OF BORROWER', 382, 228.8347, 'BORROWER'],
  ['lender', 'SIGNATURE OF LENDER', 308, 204.9235, 'LENDER'],
  ['co_maker', 'SIGNATURE OF CO-MAKER', 234, 221.9959, 'CO-MAKER'],
] as const
const SIGNATURE_HEIGHT = 52

/** Signer roles that have a line on the form. */
export const PERSONAL_FORM_SIGNERS: readonly string[] = SIGNATURES.map((s) => s[0])

export async function drawPersonalForm(w: DocWriter, data: RenderData, photo?: Uint8Array | null): Promise<Record<string, SignatureField>> {
  const page = w.page
  const bold = w.fonts.sansBold
  const values = personalFormValues(data)
  const line = (x: number, y: number) => page.drawLine({ start: { x, y }, end: { x: RIGHT, y }, thickness: 0.75, color: INK })
  const centered = (t: string, y: number, size: number) => w.text(t, (w.size.width - w.width(t, bold, size)) / 2, y, { font: bold, size, color: INK })

  /** The first wording that fits on the line, at the largest size from 14pt down; the last one is cut short if none fits. */
  const fit = (options: string[], maxWidth: number) => {
    const list = options.map((o) => String(o ?? '').trim()).filter(Boolean)
    if (!list.length) return null
    for (const text of list) {
      for (let size = 14; size >= 8; size -= 0.5) {
        if (w.width(text, bold, size) <= maxWidth) return { text, size }
      }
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
    write(Array.isArray(v) ? v : [v], x, y)
  }
  page.drawLine({ start: { x: LEFT, y: 476 }, end: { x: RIGHT, y: 476 }, thickness: 0.75, color: INK })
  centered('AGREEMENT: BORROWER AND LENDER BOTH', 454, LABEL_SIZE)
  centered('AGREE TO THE TERMS AS DESCRIBED ABOVE.', 436, LABEL_SIZE)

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

  w.text('No online banking. Payments must be made on the agreed repayment date.', LEFT, 146.8898, { font: w.fonts.sans, size: 11.5, color: INK })
  w.text('Penalties apply to incomplete or unpaid payments.', LEFT, 127.8898, { font: w.fonts.sans, size: 11.5, color: INK })
  centered('THE AGREEMENT IS NOW IN FORCE', 68.88976, 19)
  return fields
}
