import { degrees, rgb } from 'npm:pdf-lib@1.17.1'
import { dateTimeManila, longDate, money } from '../format.ts'
import { A5, COLORS, DocWriter, embedImage } from './writer.ts'

export async function renderReceiptPdf(r: Record<string, any>, opts: { isVoid: boolean; logo?: Uint8Array | null }) {
  const w = await DocWriter.create(A5, { top: 40, bottom: 40, left: 36, right: 36 })
  w.newPage()
  const c = r.company ?? {}
  const right = w.size.width - w.margin.right

  // header band
  w.page.drawRectangle({ x: 0, y: w.size.height - 8, width: w.size.width, height: 8, color: COLORS.navy })
  let y = w.size.height - 40
  if (opts.logo) {
    try {
      const img = await embedImage(w.pdf, opts.logo)
      if (img) {
        const s = Math.min(48 / img.width, 30 / img.height, 1)
        w.page.drawImage(img, { x: w.margin.left, y: y - img.height * s + 10, width: img.width * s, height: img.height * s })
      }
    } catch (_) { /* ignore */ }
  }
  w.textRight(c.legal_name || c.name || '', right, y, w.fonts.sansBold, 11, COLORS.navy)
  if (c.address) { y -= 11; w.textRight(c.address, right, y, w.fonts.sans, 7, COLORS.muted) }
  const contact = [c.phone, c.email].filter(Boolean).join('  |  ')
  if (contact) { y -= 9; w.textRight(contact, right, y, w.fonts.sans, 7, COLORS.muted) }
  if (c.tin) { y -= 9; w.textRight(`TIN ${c.tin}`, right, y, w.fonts.sans, 7, COLORS.muted) }

  y -= 26
  const renewal = r.method === 'renewal' // settled from a new loan's proceeds: no cash was received
  w.text(renewal ? 'RENEWAL SETTLEMENT' : 'PAYMENT RECEIPT', w.margin.left, y, { font: w.fonts.sansBold, size: 15, color: COLORS.text })
  w.textRight(`No. ${r.receipt_number}`, right, y, w.fonts.sansBold, 10, COLORS.red)
  y -= 14
  w.text(`Issued ${dateTimeManila(r.issued_at)}`, w.margin.left, y, { font: w.fonts.sans, size: 7.5, color: COLORS.muted })
  y -= 10
  w.page.drawLine({ start: { x: w.margin.left, y }, end: { x: right, y }, thickness: 0.8, color: COLORS.rule })
  y -= 22

  const row = (label: string, value: string, bold = false) => {
    w.text(label, w.margin.left, y, { font: w.fonts.sans, size: 8.5, color: COLORS.muted })
    w.textRight(value, right, y, bold ? w.fonts.sansBold : w.fonts.sans, 9, COLORS.text)
    y -= 15
  }
  row('Received from', r.borrower_name, true)
  row('Borrower code', r.borrower_code ?? '')
  if (r.loan_label) row('Loan account', r.loan_label, true)
  row('Loan reference', r.loan_number)
  row('Payment date', longDate(r.payment_date))
  row('Payment method', String(r.method ?? '').replace('_', ' ').replace(/\b\w/g, (m: string) => m.toUpperCase()))
  if (r.reference_no) row('Transaction reference', r.reference_no)
  const inst = (r.installments ?? []) as { installment_no: number }[]
  if (inst.length) row('Installment(s)', inst.map((i) => `#${i.installment_no}`).join(', '))
  if (r.payment_type === 'settlement') row('Payment type', renewal ? 'Settled by renewal (no cash received)' : 'Early full settlement', true)

  y -= 4
  w.page.drawRectangle({ x: w.margin.left, y: y - 26, width: right - w.margin.left, height: 34, color: COLORS.shade })
  w.text(renewal ? 'AMOUNT SETTLED' : 'AMOUNT RECEIVED', w.margin.left + 10, y - 13, { font: w.fonts.sansBold, size: 9, color: COLORS.navy })
  w.textRight(money(r.amount), right - 10, y - 14, w.fonts.sansBold, 15, COLORS.text)
  y -= 48

  if (r.atm_withdrawal != null) {
    // collected from the borrower's ATM: withdrawal - loan payment = cash returned
    w.text('ATM COLLECTION', w.margin.left, y, { font: w.fonts.sansBold, size: 8, color: COLORS.navy })
    y -= 14
    row('ATM withdrawal', money(r.atm_withdrawal))
    row('Loan payment', money(r.amount))
    w.page.drawLine({ start: { x: w.margin.left, y: y + 6 }, end: { x: right, y: y + 6 }, thickness: 0.5, color: COLORS.rule })
    y -= 4
    row('Cash returned to borrower', money(r.cash_returned ?? Number(r.atm_withdrawal) - Number(r.amount)), true)
    y -= 8
  }

  w.text('ALLOCATION',w.margin.left, y, { font: w.fonts.sansBold, size: 8, color: COLORS.navy })
  y -= 14
  row('Principal', money(r.principal_paid))
  row('Interest', money(r.interest_paid))
  // with the ATM block the A5 page is fuller: leave out allocation lines that are zero
  const compact = r.atm_withdrawal != null
  if (!compact || Number(r.charges_paid) > 0) row('Charges', money(r.charges_paid))
  if (!compact || Number(r.penalty_paid) > 0) row('Penalties', money(r.penalty_paid))
  if (Number(r.interest_rebated) > 0) row('Unearned interest rebated', money(r.interest_rebated))
  w.page.drawLine({ start: { x: w.margin.left, y: y + 6 }, end: { x: right, y: y + 6 }, thickness: 0.5, color: COLORS.rule })
  y -= 4
  row('Remaining loan balance', money(r.remaining_balance), true)
  row('Outstanding principal', money(r.outstanding_principal))

  y -= 16
  w.page.drawLine({ start: { x: right - 150, y }, end: { x: right, y }, thickness: 0.6, color: COLORS.text })
  y -= 10
  w.textRight(r.collector_name || r.recorded_by || '', right, y, w.fonts.sansBold, 8.5)
  y -= 9
  w.textRight('Received by', right, y, w.fonts.sans, 7, COLORS.muted)

  if (r.footer_note) {
    const lines = w.wrapRuns([{ text: r.footer_note, bold: false }], w.contentWidth, 6.5, w.fonts.sans, w.fonts.sansBold).lines
    let fy = 30 + lines.length * 8
    for (const l of lines) {
      w.text(l.words.map((x, i) => (i > 0 && x.spaceBefore ? ' ' : '') + x.text).join(''), w.margin.left, fy,
        { font: w.fonts.sans, size: 6.5, color: COLORS.muted })
      fy -= 8
    }
  }
  w.text(`Payment ${r.payment_number}`, w.margin.left, 20, { font: w.fonts.sans, size: 6, color: COLORS.muted })

  if (opts.isVoid) {
    w.page.drawText('VOID', {
      x: 90, y: 200, size: 110, font: w.fonts.sansBold, color: rgb(0.86, 0.15, 0.15), opacity: 0.18, rotate: degrees(35),
    })
  }
  w.pdf.setTitle(`Receipt ${r.receipt_number}`)
  w.pdf.setProducer('LendFlow')
  return await w.save()
}

/** Receipt numbers of one collection: "OR-2026-000012 to OR-2026-000014". */
export function receiptRange(numbers: string[]): string {
  const list = numbers.filter(Boolean)
  return list.length > 1 ? `${list[0]} to ${list[list.length - 1]}` : list[0] ?? ''
}

/**
 * One receipt for several loans collected at the same time (payment_collections.data): each loan with
 * the amount deducted and what is left on it, then the ATM withdrawal, the total deducted and the cash
 * handed back. A line whose payment was reversed later is struck out and left out of the totals.
 */
export async function renderCollectionReceiptPdf(c: Record<string, any>, opts: { voided?: string[]; logo?: Uint8Array | null } = {}) {
  const w = await DocWriter.create(A5, { top: 40, bottom: 40, left: 36, right: 36 })
  w.newPage()
  const co = c.company ?? {}
  const right = w.size.width - w.margin.right
  const voided = new Set(opts.voided ?? [])
  const lines = (c.lines ?? []) as Record<string, any>[]
  const live = lines.filter((l) => !voided.has(l.payment_id))
  const total = live.reduce((a, l) => a + Number(l.amount), 0)
  const allVoid = lines.length > 0 && !live.length

  w.page.drawRectangle({ x: 0, y: w.size.height - 8, width: w.size.width, height: 8, color: COLORS.navy })
  let y = w.size.height - 40
  if (opts.logo) {
    try {
      const img = await embedImage(w.pdf, opts.logo)
      if (img) {
        const s = Math.min(48 / img.width, 30 / img.height, 1)
        w.page.drawImage(img, { x: w.margin.left, y: y - img.height * s + 10, width: img.width * s, height: img.height * s })
      }
    } catch (_) { /* ignore */ }
  }
  w.textRight(co.legal_name || co.name || '', right, y, w.fonts.sansBold, 11, COLORS.navy)
  if (co.address) { y -= 11; w.textRight(co.address, right, y, w.fonts.sans, 7, COLORS.muted) }
  const contact = [co.phone, co.email].filter(Boolean).join('  |  ')
  if (contact) { y -= 9; w.textRight(contact, right, y, w.fonts.sans, 7, COLORS.muted) }
  if (co.tin) { y -= 9; w.textRight(`TIN ${co.tin}`, right, y, w.fonts.sans, 7, COLORS.muted) }

  y -= 26
  w.text('PAYMENT RECEIPT', w.margin.left, y, { font: w.fonts.sansBold, size: 15, color: COLORS.text })
  y -= 14
  w.text(`No. ${receiptRange(lines.map((l) => l.receipt_number))}`, w.margin.left, y, { font: w.fonts.sansBold, size: 9, color: COLORS.red })
  w.textRight(`Issued ${dateTimeManila(c.issued_at)}`, right, y, w.fonts.sans, 7.5, COLORS.muted)
  y -= 10
  w.page.drawLine({ start: { x: w.margin.left, y }, end: { x: right, y }, thickness: 0.8, color: COLORS.rule })
  y -= 20

  const row = (label: string, value: string, bold = false, size = 9) => {
    w.text(label, w.margin.left, y, { font: bold ? w.fonts.sansBold : w.fonts.sans, size: bold ? size : 8.5, color: bold ? COLORS.text : COLORS.muted })
    w.textRight(value, right, y, bold ? w.fonts.sansBold : w.fonts.sans, size, COLORS.text)
    y -= 15
  }
  row('Received from', c.borrower_name ?? '', true)
  if (c.borrower_code) row('Borrower code', c.borrower_code)
  row('Payment date', longDate(c.payment_date))
  row('Payment method', String(c.method ?? '').replace('_', ' ').replace(/\b\w/g, (m: string) => m.toUpperCase()))
  if (c.reference_no) row('Transaction reference', c.reference_no)

  y -= 6
  w.text('LOANS PAID', w.margin.left, y, { font: w.fonts.sansBold, size: 8, color: COLORS.navy })
  w.textRight('AMOUNT DEDUCTED', right, y, w.fonts.sansBold, 8, COLORS.navy)
  y -= 6
  w.page.drawLine({ start: { x: w.margin.left, y }, end: { x: right, y }, thickness: 0.5, color: COLORS.rule })
  y -= 14
  // many loans on one A5 page: tighten the rows
  const step = lines.length > 6 ? 20 : 26
  for (const l of lines) {
    const isVoid = voided.has(l.payment_id)
    const paid = Number(l.remaining_balance) <= 0
    w.text(String(l.label ?? 'Loan'), w.margin.left, y, { font: w.fonts.sansBold, size: 9.5, color: isVoid ? COLORS.muted : COLORS.text })
    w.textRight(money(l.amount), right, y, w.fonts.sansBold, 9.5, isVoid ? COLORS.muted : COLORS.text)
    if (isVoid) {
      const tw = w.width(money(l.amount), w.fonts.sansBold, 9.5)
      w.page.drawLine({ start: { x: right - tw, y: y + 3 }, end: { x: right, y: y + 3 }, thickness: 0.6, color: COLORS.red })
    }
    const detail = isVoid ? `${l.loan_number}  ·  VOID - payment reversed`
      : `${l.loan_number}  ·  ${paid ? 'Fully paid' : `Remaining balance ${money(l.remaining_balance)}`}`
    w.text(detail, w.margin.left, y - 10, { font: w.fonts.sans, size: 7.5, color: isVoid ? COLORS.red : COLORS.muted })
    y -= step
  }
  w.page.drawLine({ start: { x: w.margin.left, y: y + 8 }, end: { x: right, y: y + 8 }, thickness: 0.5, color: COLORS.rule })
  y -= 6

  const atm = c.atm_withdrawal == null ? null : Number(c.atm_withdrawal)
  if (atm != null) row('ATM withdrawal', money(atm))
  w.page.drawRectangle({ x: w.margin.left, y: y - 12, width: right - w.margin.left, height: 26, color: COLORS.shade })
  w.text(atm != null ? 'TOTAL DEDUCTED' : 'TOTAL PAID', w.margin.left + 10, y - 3, { font: w.fonts.sansBold, size: 9, color: COLORS.navy })
  w.textRight(money(total), right - 10, y - 4, w.fonts.sansBold, 13, COLORS.text)
  y -= 30
  if (atm != null) row('Remaining amount returned to borrower', money(Math.round((atm - total) * 100) / 100), true, 10.5)

  y -= 14
  w.page.drawLine({ start: { x: right - 150, y }, end: { x: right, y }, thickness: 0.6, color: COLORS.text })
  y -= 10
  w.textRight(c.collector_name || c.recorded_by || '', right, y, w.fonts.sansBold, 8.5)
  y -= 9
  w.textRight('Received by', right, y, w.fonts.sans, 7, COLORS.muted)

  if (c.footer_note) {
    const wrapped = w.wrapRuns([{ text: c.footer_note, bold: false }], w.contentWidth, 6.5, w.fonts.sans, w.fonts.sansBold).lines
    let fy = 30 + wrapped.length * 8
    for (const l of wrapped) {
      w.text(l.words.map((x, i) => (i > 0 && x.spaceBefore ? ' ' : '') + x.text).join(''), w.margin.left, fy,
        { font: w.fonts.sans, size: 6.5, color: COLORS.muted })
      fy -= 8
    }
  }
  w.text(`Payments ${lines.map((l) => l.payment_number).join(', ')}`, w.margin.left, 20, { font: w.fonts.sans, size: 6, color: COLORS.muted })

  if (allVoid) {
    w.page.drawText('VOID', {
      x: 90, y: 200, size: 110, font: w.fonts.sansBold, color: rgb(0.86, 0.15, 0.15), opacity: 0.18, rotate: degrees(35),
    })
  }
  w.pdf.setTitle(`Receipt ${receiptRange(lines.map((l) => l.receipt_number))}`)
  w.pdf.setProducer('LendFlow')
  return await w.save()
}
