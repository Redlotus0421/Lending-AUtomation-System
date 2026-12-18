// Thermal receipt content, built from frozen receipt snapshots (payment_receipts.data,
// payment_collections.data, loan_release_receipts.data). Printing or reprinting only reads them:
// no payment or receipt is ever created here.
//
// Every receipt is a Slip: a title, the business, "Label: value" fields, sections of rows between
// dashed rules, and who received / released the money. The payment receipt follows the lender's
// reference layout: TRANSACTION SUMMARY, LOAN PAYMENT BREAKDOWN, the totals, then Received by.
import { fmtDate, peso, toNumber } from '@/lib/format'

export type PaperWidth = 58 | 80

/** One loan on a payment receipt: what was deducted for it and what is left on it. */
export type ReceiptLoan = { label: string; loanNo: string; amount: number; remaining: number; isVoid: boolean }

export type ReceiptModel = {
  company: { name: string; address: string | null; phone: string | null; tin: string | null }
  receiptNo: string
  paymentNo: string
  /** payment date (YYYY-MM-DD) and the time it was recorded */
  date: string
  time: string | null
  borrower: string
  borrowerCode: string | null
  method: string
  reference: string | null
  /** total paid on this receipt (reversed lines left out) */
  amount: number
  atm: { withdrawal: number; payment: number; cashReturned: number } | null
  /** the loans paid: one for a single payment, several for a collection */
  loans: ReceiptLoan[]
  /** what is still owed on the loans of this receipt */
  remaining: number
  receivedBy: string | null
  isVoid: boolean
  /** set when the receipt is printed again later */
  reprintedAt: string | null
}

const METHOD: Record<string, string> = { cash: 'Cash', bank_transfer: 'Bank transfer', e_wallet: 'E-wallet', check: 'Check', other: 'Other', renewal: 'Renewal offset' }

const timeManila = (iso: string) => new Date(iso).toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' })
const dateTimeManila = (iso: string) => new Date(iso).toLocaleString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
const round2 = (n: number) => Math.round(n * 100) / 100
const company = (c: Record<string, any>) => ({ name: c.legal_name || c.name || '', address: c.address || null, phone: c.phone || null, tin: c.tin || null })

/** "OR-2026-000009 to OR-2026-000010": the receipt numbers of the payments in one collection. */
export function receiptRange(numbers: string[]): string {
  const list = numbers.filter(Boolean)
  return list.length > 1 ? `${list[0]} to ${list[list.length - 1]}` : list[0] ?? ''
}

/** A single payment (payment_receipts.data). */
export function buildReceiptModel(d: Record<string, any>, opts: { isVoid?: boolean; reprint?: boolean } = {}): ReceiptModel {
  const isVoid = !!opts.isVoid
  const amount = toNumber(d.amount)
  const atmW = d.atm_withdrawal == null ? null : toNumber(d.atm_withdrawal)
  const recordedAt = d.recorded_at ?? d.issued_at ?? null
  return {
    company: company(d.company ?? {}),
    receiptNo: d.receipt_number,
    paymentNo: d.payment_number,
    date: d.payment_date,
    time: recordedAt ? timeManila(recordedAt) : null,
    borrower: d.borrower_name,
    borrowerCode: d.borrower_code ?? null,
    method: METHOD[d.method] ?? String(d.method ?? ''),
    reference: d.reference_no || null,
    amount,
    // cash returned is always withdrawal - payment, never typed in
    atm: atmW == null ? null : { withdrawal: atmW, payment: amount, cashReturned: round2(atmW - amount) },
    loans: [{ label: d.loan_type === 'cash_advance' ? 'Cash advance' : 'Loan', loanNo: d.loan_number ?? '', amount, remaining: toNumber(d.remaining_balance), isVoid }],
    remaining: toNumber(d.remaining_balance),
    receivedBy: d.collector_name || d.recorded_by || null,
    isVoid,
    reprintedAt: opts.reprint ? dateTimeManila(new Date().toISOString()) : null,
  }
}

/**
 * Several loans collected together (payment_collections.data). `voided` lists payments reversed since:
 * their lines are marked and left out of the totals, so a reprint shows where the money stands now.
 */
export function buildCollectionReceiptModel(d: Record<string, any>, opts: { voided?: string[]; reprint?: boolean } = {}): ReceiptModel {
  const voided = new Set(opts.voided ?? [])
  const lines = (d.lines ?? []) as Record<string, any>[]
  const loans: ReceiptLoan[] = lines.map((l) => ({
    label: l.label || (l.loan_type === 'cash_advance' ? 'Cash advance' : 'Loan'),
    loanNo: l.loan_number ?? '',
    amount: toNumber(l.amount),
    remaining: toNumber(l.remaining_balance),
    isVoid: voided.has(l.payment_id),
  }))
  const live = loans.filter((l) => !l.isVoid)
  const total = round2(live.reduce((a, l) => a + l.amount, 0))
  const atmW = d.atm_withdrawal == null ? null : toNumber(d.atm_withdrawal)
  const recordedAt = d.recorded_at ?? d.issued_at ?? null
  return {
    company: company(d.company ?? {}),
    receiptNo: receiptRange(lines.map((l) => l.receipt_number)),
    paymentNo: '',
    date: d.payment_date,
    time: recordedAt ? timeManila(recordedAt) : null,
    borrower: d.borrower_name,
    borrowerCode: d.borrower_code ?? null,
    method: METHOD[d.method] ?? String(d.method ?? ''),
    reference: d.reference_no || null,
    amount: total,
    // what is handed back is always withdrawal - total deducted, never typed in
    atm: atmW == null ? null : { withdrawal: atmW, payment: total, cashReturned: round2(atmW - total) },
    loans,
    remaining: round2(live.reduce((a, l) => a + l.remaining, 0)),
    receivedBy: d.collector_name || d.recorded_by || null,
    isVoid: loans.length > 0 && !live.length,
    reprintedAt: opts.reprint ? dateTimeManila(new Date().toISOString()) : null,
  }
}

// ---------------------------------------------------------------------------
// Slip: what is printed, for any kind of receipt
// ---------------------------------------------------------------------------
export type SlipRow =
  /** label on the left, amount on the right */
  | { t: 'pair'; label: string; value: string; bold?: boolean; large?: boolean }
  /** a line of its own: a loan's name, its number */
  | { t: 'text'; text: string; bold?: boolean }
  | { t: 'gap' }

export type Slip = {
  /** document number, for the print job title */
  docNo: string
  title: string
  company: { name: string; address: string | null; phone: string | null; tin: string | null }
  isVoid: boolean
  reprintedAt: string | null
  /** "Receipt No.: OR-..." lines under the header */
  fields: { label: string; value: string }[]
  /** blocks between dashed rules; a block may start with a heading */
  sections: { heading?: string; rows: SlipRow[] }[]
  /** centered at the end: "Received by" and the name; `sign` leaves a line to sign on */
  signoff: { label: string; name: string; sign?: boolean }[]
}

const pair = (label: string, value: string, o: { bold?: boolean; large?: boolean } = {}): SlipRow => ({ t: 'pair', label, value, ...o })
const text = (t: string, bold = false): SlipRow => ({ t: 'text', text: t, bold })
const minus = (n: number) => `-${peso(n)}`

/** The payment receipt, laid out as in the lender's reference. */
export function paymentSlip(m: ReceiptModel): Slip {
  const breakdown: SlipRow[] = []
  m.loans.forEach((l, i) => {
    if (i > 0) breakdown.push({ t: 'gap' })
    breakdown.push(text(l.label, true))
    if (l.loanNo) breakdown.push(text(l.loanNo))
    if (l.isVoid) breakdown.push(text('VOID - payment reversed'))
    else breakdown.push(pair(m.atm ? 'Payment Deducted' : 'Amount Paid', peso(l.amount)), pair('Outstanding Balance', peso(l.remaining)))
  })
  return {
    docNo: m.receiptNo,
    title: 'PAYMENT RECEIPT',
    company: m.company,
    isVoid: m.isVoid,
    reprintedAt: m.reprintedAt,
    fields: [
      { label: 'Receipt No.', value: m.receiptNo },
      { label: 'Date', value: `${fmtDate(m.date)}${m.time ? ` ${m.time}` : ''}` },
      { label: 'Borrower', value: m.borrower },
      ...(m.borrowerCode ? [{ label: 'Borrower Code', value: m.borrowerCode }] : []),
      { label: 'Method', value: m.method },
      ...(m.reference ? [{ label: 'Reference', value: m.reference }] : []),
    ],
    sections: [
      {
        heading: 'TRANSACTION SUMMARY',
        rows: m.atm
          ? [pair('ATM Withdrawal', peso(m.atm.withdrawal)), pair('Loan Payment Deduction', minus(m.atm.payment)),
            pair('Cash Returned to Borrower', peso(m.atm.cashReturned), { bold: true, large: true })]
          : [pair('Amount Paid', peso(m.amount), { bold: true, large: true })],
      },
      { heading: 'LOAN PAYMENT BREAKDOWN', rows: breakdown },
      { rows: [pair('Total Loan Payment', peso(m.amount)), pair('Total Outstanding Balance', peso(m.remaining))] },
    ],
    signoff: m.receivedBy ? [{ label: 'Received by', name: m.receivedBy }] : [],
  }
}

const FREQUENCY: Record<string, string> = { daily: 'Daily', weekly: 'Weekly', semimonthly: 'Semi-monthly', monthly: 'Monthly' }
const PERIOD: Record<string, string> = { daily: 'day', weekly: 'week', semimonthly: 'half-month', monthly: 'month', yearly: 'year' }
const RELEASE_TITLE: Record<string, string> = { renewal: 'LOAN RENEWAL RECEIPT', cash_advance: 'CASH ADVANCE RECEIPT', new: 'LOAN RELEASE RECEIPT' }
const RELEASE_TYPE: Record<string, string> = { renewal: 'Loan renewal', cash_advance: 'Cash advance', new: 'New loan' }
const trimRate = (v: unknown) => String(Number(toNumber(v).toFixed(4)))
const ordinal = (n: number) => n + ([11, 12, 13].includes(n % 100) ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th')

/**
 * The receipt for a released loan (loan_release_receipts.data): the loan amount, what was deducted
 * from it (fees, and for a renewal the previous loan's balance), the cash released, and the terms.
 */
export function releaseSlip(d: Record<string, any>, opts: { reprint?: boolean } = {}): Slip {
  const kind = RELEASE_TITLE[d.transaction] ? String(d.transaction) : 'new'
  const ca = d.loan_type === 'cash_advance'
  const fees = toNumber(d.charges_deducted)
  const previous = ((d.previous_loans ?? []) as { loan_number: string; amount: unknown }[]).filter((p) => toNumber(p.amount) > 0)
  const deduction = toNumber(d.renewal_deduction)
  const count = toNumber(d.installment_count)
  const each = toNumber(d.installment_amount)
  const last = toNumber(d.last_installment_amount)
  const days = Array.isArray(d.pay_days) && d.pay_days.length === 2 ? ` (${ordinal(Number(d.pay_days[0]))} and ${ordinal(Number(d.pay_days[1]))})` : ''
  const time = d.released_at ? ` ${timeManila(d.released_at)}` : ''

  const summary: SlipRow[] = [pair('Loan Amount', peso(d.principal))]
  if (fees > 0) summary.push(pair('Fees Deducted', minus(fees)))
  if (deduction > 0) summary.push(pair('Previous Loan Balance', minus(deduction)))
  summary.push(pair('Cash Released to Borrower', peso(d.cash_released), { bold: true, large: true }))

  const terms: SlipRow[] = [text(ca ? 'Cash advance' : 'Loan', true), text(d.loan_number ?? '')]
  if (ca) {
    terms.push(pair(`Interest (${trimRate(d.interest_rate)}%, one time)`, peso(d.total_interest)))
    terms.push(pair('Total Repayment', peso(d.total_repayment)))
    if (d.first_due_date) terms.push(pair('Collection Date', fmtDate(d.first_due_date)))
  } else {
    terms.push(pair('Interest Rate', `${trimRate(d.interest_rate)}% per ${PERIOD[d.rate_period] ?? d.rate_period ?? 'month'}`))
    terms.push(pair('Total Interest', peso(d.total_interest)))
    terms.push(pair('Total Repayment', peso(d.total_repayment)))
    if (count > 0 && each > 0) terms.push(pair(count === 1 ? 'Payment' : `${count} Payments of`, peso(each)))
    if (count > 1 && last > 0 && Math.abs(last - each) > 0.004) terms.push(pair('Last Payment', peso(last)))
    if (count > 1 && d.repayment_frequency) terms.push(pair('Frequency', `${FREQUENCY[d.repayment_frequency] ?? d.repayment_frequency}${days}`))
    if (d.first_due_date) terms.push(pair(count === 1 ? 'Due Date' : 'First Due Date', fmtDate(d.first_due_date)))
    if (count > 1 && d.last_due_date) terms.push(pair('Final Due Date', fmtDate(d.last_due_date)))
  }

  const sections: Slip['sections'] = [{ heading: 'TRANSACTION SUMMARY', rows: summary }]
  if (previous.length) {
    const rows: SlipRow[] = []
    previous.forEach((p, i) => {
      if (i > 0) rows.push({ t: 'gap' })
      rows.push(text(p.loan_number, true), pair('Balance Settled', peso(p.amount)), pair('Outstanding Balance', peso(0)))
    })
    sections.push({ heading: 'PREVIOUS LOAN SETTLED', rows })
  }
  sections.push({ heading: 'NEW LOAN DETAILS', rows: terms })

  return {
    docNo: d.receipt_number ?? '',
    title: RELEASE_TITLE[kind],
    company: company(d.company ?? {}),
    isVoid: false,
    reprintedAt: opts.reprint ? dateTimeManila(new Date().toISOString()) : null,
    fields: [
      { label: 'Receipt No.', value: d.receipt_number ?? '' },
      { label: 'Date', value: `${fmtDate(d.release_date)}${time}` },
      { label: 'Borrower', value: d.borrower_name ?? '' },
      ...(d.borrower_code ? [{ label: 'Borrower Code', value: d.borrower_code }] : []),
      { label: 'Type', value: RELEASE_TYPE[kind] },
      ...(d.method ? [{ label: 'Method', value: METHOD[d.method] ?? String(d.method) }] : []),
      ...(d.reference_no ? [{ label: 'Reference', value: d.reference_no }] : []),
    ],
    sections,
    signoff: [
      ...(d.released_by ? [{ label: 'Released by', name: d.released_by as string }] : []),
      { label: 'Received by', name: d.borrower_name ?? '', sign: true },
    ],
  }
}

// ---------------------------------------------------------------------------
// Plain-text layout shared by the Bluetooth (ESC/POS) printout: 32 columns on 58mm, 48 on 80mm.
// ---------------------------------------------------------------------------
export type ReceiptLine = { text: string; align?: 'left' | 'center'; bold?: boolean; big?: boolean }

export const columnsFor = (w: PaperWidth) => (w === 58 ? 32 : 48)

/** ASCII only: thermal printers' default code page has no peso sign or curly punctuation. */
export const ascii = (s: string) => s
  .replace(/₱\s?/g, 'P').replace(/[–—]/g, '-').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/…/g, '...')
  .replace(/ñ/g, 'n').replace(/Ñ/g, 'N').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7E]/g, '')

function wrap(s: string, width: number): string[] {
  const out: string[] = []
  for (const para of ascii(s).split('\n')) {
    let line = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (!line) line = word
      else if (line.length + 1 + word.length <= width) line += ` ${word}`
      else { out.push(line); line = word }
      while (line.length > width) { out.push(line.slice(0, width)); line = line.slice(width) }
    }
    out.push(line)
  }
  return out
}

/** Label on the left, value on the right; wraps the label when both do not fit. */
export function lr(label: string, value: string, width: number): string[] {
  const l = ascii(label), v = ascii(value)
  if (l.length + 1 + v.length <= width) return [l + ' '.repeat(width - l.length - v.length) + v]
  return [...wrap(l, width), ' '.repeat(Math.max(width - v.length, 0)) + v.slice(-width)]
}

/** "Label: value"; a long value continues on the next line, under where the value started. */
export function fieldLines(label: string, value: string, width: number): string[] {
  const head = `${ascii(label)}: `
  const room = width - head.length
  if (room < 8) return wrap(`${head}${value}`, width)
  const parts = wrap(value, room)
  return parts.map((p, i) => (i === 0 ? head : ' '.repeat(head.length)) + p)
}

export function receiptLines(s: Slip, paper: PaperWidth): ReceiptLine[] {
  const W = columnsFor(paper)
  const rule = '-'.repeat(W)
  const out: ReceiptLine[] = []
  const center = (t: string, o: Partial<ReceiptLine> = {}) => wrap(t, o.big ? Math.floor(W / 2) : W).forEach((x) => out.push({ text: x, align: 'center', ...o }))

  center(s.title, { bold: true, big: true })
  if (s.company.name) center(s.company.name)
  if (s.company.address) center(s.company.address)
  if (s.company.phone) center(s.company.phone)
  if (s.company.tin) center(`TIN ${s.company.tin}`)
  if (s.isVoid) center('*** VOID ***', { bold: true, big: true })
  if (s.reprintedAt) center(`REPRINT ${s.reprintedAt}`)
  out.push({ text: rule })
  for (const f of s.fields) fieldLines(f.label, f.value, W).forEach((x) => out.push({ text: x }))
  for (const sec of s.sections) {
    out.push({ text: rule })
    if (sec.heading) wrap(sec.heading, W).forEach((x) => out.push({ text: x, bold: true }))
    for (const r of sec.rows) {
      if (r.t === 'gap') out.push({ text: '' })
      else if (r.t === 'text') wrap(r.text, W).forEach((x) => out.push({ text: x, bold: r.bold }))
      else lr(r.label, r.value, W).forEach((x) => out.push({ text: x, bold: r.bold }))
    }
  }
  out.push({ text: rule })
  s.signoff.forEach((g, i) => {
    if (i > 0) out.push({ text: '' })
    center(g.label, { bold: true })
    if (g.sign) {
      out.push({ text: '' }, { text: '' })
      center('_'.repeat(Math.min(W - 8, 28)))
    }
    if (g.name) center(g.name)
  })
  return out
}
