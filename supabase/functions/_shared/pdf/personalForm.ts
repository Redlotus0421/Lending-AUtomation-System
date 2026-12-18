// Page 1 of the Personal Loan Agreement Form: the lender's one-page form, drawn at the positions of
// the original document, with the loan details written on its lines. The three signature lines are
// returned as signature fields, so each signature is later placed on its own line.
import { rgb } from 'npm:pdf-lib@1.17.1'
import { personalFormValues, type RenderData } from '../template.ts'
import type { SignatureField } from './agreement.ts'
import type { DocWriter } from './writer.ts'

const LEFT = 48
const RIGHT = 547.2756
const LABEL_SIZE = 12.3
const INK = rgb(0, 0, 0)

/** label, its baseline, and where its line starts */
const LINES = [
  ['borrower', 'BORROWER', 723.8898, 132.4765],
  ['lender', 'LENDER', 685.8898, 108.5653],
  ['date', 'DATE LOAN IS MADE', 647.8898, 184.4194],
  ['place', 'PLACE WHERE LOAN IS MADE', 609.8898, 241.8235],
  ['amount', 'AMOUNT OF LOAN', 571.8898, 170.7418],
  ['final_date', 'FINAL LOAN REPAYMENT DATE', 533.8898, 250.0153],
  ['schedule', 'LOAN REPAYMENT SCHEDULE', 495.8898, 244.5541],
  ['collateral', 'COLLATERAL', 186.8898, 141.3571],
] as const

const SIGNATURES = [
  ['borrower', 'SIGNATURE OF BORROWER', 351.8898, 228.8347, 'BORROWER'],
  ['lender', 'SIGNATURE OF LENDER', 296.8898, 204.9235, 'LENDER'],
  ['co_maker', 'SIGNATURE OF CO-MAKER', 241.8898, 221.9959, 'CO-MAKER'],
] as const

/** Signer roles that have a line on the form. */
export const PERSONAL_FORM_SIGNERS: readonly string[] = SIGNATURES.map((s) => s[0])

export function drawPersonalForm(w: DocWriter, data: RenderData): Record<string, SignatureField> {
  const page = w.page
  const bold = w.fonts.sansBold
  const plain = w.fonts.sans
  const values = personalFormValues(data)
  const line = (x: number, y: number) => page.drawLine({ start: { x, y }, end: { x: RIGHT, y }, thickness: 0.75, color: INK })
  const centered = (t: string, y: number, size: number) => w.text(t, (w.size.width - w.width(t, bold, size)) / 2, y, { font: bold, size, color: INK })

  /** The first wording that fits on the line, at the largest size from 12pt down; the last one is cut short if none fits. */
  const fit = (options: string[], maxWidth: number) => {
    const list = options.map((o) => String(o ?? '').trim()).filter(Boolean)
    if (!list.length) return null
    for (const text of list) {
      for (let size = 12; size >= 8; size -= 0.5) {
        if (w.width(text, plain, size) <= maxWidth) return { text, size }
      }
    }
    let text = list[list.length - 1]
    while (text.length > 1 && w.width(`${text}...`, plain, 8) > maxWidth) text = text.slice(0, -1)
    return { text: `${text.trimEnd()}...`, size: 8 }
  }
  const write = (options: string[], x: number, y: number) => {
    const f = fit(options, RIGHT - x - 8)
    if (f) w.text(f.text, x + 6, y, { font: plain, size: f.size, color: INK })
  }

  centered('PERSONAL LOAN AGREEMENT FORM', 776.8898, 21)
  for (const [key, label, y, x] of LINES) {
    w.text(label, LEFT, y, { font: bold, size: LABEL_SIZE, color: INK })
    line(x, y - 3)
    const v = values[key]
    write(Array.isArray(v) ? v : [v], x, y)
  }
  page.drawLine({ start: { x: LEFT, y: 461.8898 }, end: { x: RIGHT, y: 461.8898 }, thickness: 0.75, color: INK })
  centered('AGREEMENT: BORROWER AND LENDER BOTH', 429.8898, LABEL_SIZE)
  centered('AGREE TO THE TERMS AS DESCRIBED ABOVE.', 410.8898, LABEL_SIZE)

  const fields: Record<string, SignatureField> = {}
  const signers = data.agreement.required_signers ?? []
  for (const [role, label, y, x, name] of SIGNATURES) {
    w.text(label, LEFT, y, { font: bold, size: LABEL_SIZE, color: INK })
    line(x, y - 3)
    if (signers.includes(role)) {
      // the signature sits on the line; the signer's name and the date signed are printed under it
      fields[role] = { page: w.pages.length - 1, x, y: y - 1, width: RIGHT - x, height: 36, textY: y - 12, label: name }
    } else if (role === 'co_maker') {
      write(['None'], x, y)
    }
  }

  w.text('No online banking. Payments must be made on the agreed repayment date.', LEFT, 146.8898, { font: plain, size: 11.5, color: INK })
  w.text('Penalties apply to incomplete or unpaid payments.', LEFT, 127.8898, { font: plain, size: 11.5, color: INK })
  centered('THE AGREEMENT IS NOW IN FORCE', 68.88976, 19)
  return fields
}
