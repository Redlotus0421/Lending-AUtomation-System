import { expect, it } from 'vitest'
import {
  buildCollectionReceiptModel, buildReceiptModel, columnsFor, fieldLines, lr, paymentSlip, receiptLines, receiptRange, releaseSlip, type Slip,
} from './model'
import { receiptBodyHtml } from './html'
import { escposBytes, receiptPdf } from './print'

const DATA = {
  receipt_number: 'OR-2026-000010', payment_number: 'PAY-2026-000010', payment_date: '2026-11-25',
  recorded_at: '2026-11-25T05:30:00Z', amount: 2500, atm_withdrawal: 7500, cash_returned: 5000, method: 'cash',
  installments: [{ installment_no: 3, due_date: '2026-11-30', status: 'paid' }],
  remaining_balance: 7500, loan_number: 'LN-2026-000002', borrower_name: 'Juan Dela Cruz Ñoño', borrower_code: 'BRW-000002',
  collector_name: 'Maria Collector', company: { name: 'Pautang ni Cris', phone: '+639305992419' }, footer_note: 'Keep this receipt.',
}

// the lender's reference receipt: 8,000 withdrawn, two loans paid, 4,520.67 deducted
const REFERENCE = {
  collection_id: 'c1', payment_date: '2026-12-18', recorded_at: '2026-12-18T12:24:00Z', method: 'cash', reference_no: null,
  atm_withdrawal: 8000, total_amount: 4520.67, cash_returned: 3479.33,
  lines: [
    { payment_id: 'p1', payment_number: 'PAY-2026-000009', receipt_number: 'OR-2026-000009', loan_number: 'LN-2026-000001', loan_type: 'installment', label: 'Loan 1', amount: 4004, remaining_balance: 88000 },
    { payment_id: 'p2', payment_number: 'PAY-2026-000010', receipt_number: 'OR-2026-000010', loan_number: 'LN-2026-000011', loan_type: 'installment', label: 'Loan 2', amount: 516.67, remaining_balance: 5166.66 },
  ],
  borrower_name: 'Almojid Asa Sucatan', borrower_code: 'BRW-000001', collector_name: 'Crisanto nang Tondo',
  company: { name: 'Crisanto nang Tondo', phone: '+639305992419' }, footer_note: 'This is a system-generated acknowledgement receipt.',
}

const text = (s: Slip, paper: 58 | 80) => receiptLines(s, paper).map((l) => l.text).join('\n')
const fits = (s: Slip) => {
  for (const paper of [58, 80] as const) {
    const W = columnsFor(paper)
    for (const l of receiptLines(s, paper)) {
      expect(l.text.length, l.text).toBeLessThanOrEqual(l.big ? W / 2 : W)
      expect(l.text).toMatch(/^[\x20-\x7E]*$/)
    }
  }
}

it('computes the cash returned from the withdrawal and the payment', () => {
  const m = buildReceiptModel(DATA)
  expect(m.atm).toEqual({ withdrawal: 7500, payment: 2500, cashReturned: 5000 })
  expect(m.time).toBe('1:30 PM')
  expect(m.loans).toEqual([{ label: 'Regular Loan', loanNo: 'LN-2026-000002', amount: 2500, remaining: 7500, isVoid: false }])
  expect(buildReceiptModel({ ...DATA, atm_withdrawal: null }).atm).toBeNull()
  expect(buildReceiptModel({ ...DATA, loan_type: 'cash_advance' }).loans[0].label).toBe('Cash Advance (CA)')
  // receipts issued now carry the loan's account name
  expect(buildReceiptModel({ ...DATA, loan_type: 'cash_advance', type_seq: 2 }).loans[0].label).toBe('Cash Advance #2 (CA)')
  expect(buildReceiptModel({ ...DATA, loan_label: 'Regular Loan #3' }).loans[0].label).toBe('Regular Loan #3')
})

it('prints the payment receipt exactly as the reference, line by line', () => {
  const m = buildCollectionReceiptModel(REFERENCE)
  expect(m.receiptNo).toBe('OR-2026-000009 to OR-2026-000010')
  expect(receiptRange(['OR-1'])).toBe('OR-1')
  expect(m.amount).toBe(4520.67)
  expect(m.atm).toEqual({ withdrawal: 8000, payment: 4520.67, cashReturned: 3479.33 })
  expect(m.remaining).toBe(93166.66)

  const lines = receiptLines(paymentSlip(m), 80)
  const rule = '-'.repeat(48)
  const row = (l: string, v: string) => l + ' '.repeat(48 - l.length - v.length) + v
  expect(lines.map((l) => l.text)).toEqual([
    'PAYMENT RECEIPT',
    'Crisanto nang Tondo',
    '+639305992419',
    rule,
    'Receipt No.: OR-2026-000009 to OR-2026-000010',
    'Date: Dec 18, 2026 8:24 PM',
    'Borrower: Almojid Asa Sucatan',
    'Borrower Code: BRW-000001',
    'Method: Cash',
    rule,
    'TRANSACTION SUMMARY',
    row('ATM Withdrawal', 'P8,000.00'),
    row('Loan Payment Deduction', '-P4,520.67'),
    row('Cash Returned to Borrower', 'P3,479.33'),
    rule,
    'LOAN PAYMENT BREAKDOWN',
    'Loan 1',
    'LN-2026-000001',
    row('Payment Deducted', 'P4,004.00'),
    row('Outstanding Balance', 'P88,000.00'),
    '',
    'Loan 2',
    'LN-2026-000011',
    row('Payment Deducted', 'P516.67'),
    row('Outstanding Balance', 'P5,166.66'),
    rule,
    row('Total Loan Payment', 'P4,520.67'),
    row('Total Outstanding Balance', 'P93,166.66'),
    rule,
    'Received by',
    'Crisanto nang Tondo',
  ])
  // what is bold or large on the reference: the title, the section headings, the loan names, the cash returned
  const bold = lines.filter((l) => l.bold).map((l) => l.text.trim().replace(/\s{2,}.*/, ''))
  expect(bold).toEqual(['PAYMENT RECEIPT', 'TRANSACTION SUMMARY', 'Cash Returned to Borrower', 'LOAN PAYMENT BREAKDOWN', 'Loan 1', 'Loan 2', 'Received by'])
  expect(lines[0]).toMatchObject({ align: 'center', big: true })
  expect(lines.filter((l) => l.align === 'center').map((l) => l.text)).toEqual(['PAYMENT RECEIPT', 'Crisanto nang Tondo', '+639305992419', 'Received by', 'Crisanto nang Tondo'])
  // nothing the reference does not have
  const all = text(paymentSlip(m), 80)
  for (const gone of ['Thank you', 'Payment No.', 'Status', 'system-generated', 'Due date', 'REPRINT']) expect(all).not.toContain(gone)
  fits(paymentSlip(m))

  // on the narrow roll the receipt numbers continue under the first one, as on the reference
  expect(fieldLines('Receipt No.', m.receiptNo, 32)).toEqual(['Receipt No.: OR-2026-000009 to', '             OR-2026-000010'])

  const html = receiptBodyHtml(paymentSlip(m))
  for (const t of ['PAYMENT RECEIPT', 'TRANSACTION SUMMARY', 'Loan Payment Deduction', '-₱4,520.67', 'Cash Returned to Borrower', 'LOAN PAYMENT BREAKDOWN',
    'Payment Deducted', 'Outstanding Balance', 'Total Loan Payment', 'Total Outstanding Balance', '₱93,166.66', 'Received by']) expect(html).toContain(t)
  expect(html.indexOf('PAYMENT RECEIPT')).toBeLessThan(html.indexOf('Crisanto nang Tondo'))
})

it('uses the same layout for one loan, with or without an ATM withdrawal', () => {
  const atm = text(paymentSlip(buildReceiptModel(DATA)), 58)
  expect(atm).toMatch(/ATM Withdrawal\s+P7,500\.00/)
  expect(atm).toMatch(/Loan Payment Deduction\s+-P2,500\.00/)
  expect(atm).toMatch(/Cash Returned to Borrower\s+P5,000\.00/)
  expect(atm).toMatch(/Payment Deducted\s+P2,500\.00/)
  expect(atm).toMatch(/Total Outstanding Balance\s+P7,500\.00/)
  expect(atm).not.toContain('REPRINT')
  expect(atm).toContain('Borrower: Juan Dela Cruz Nono')
  expect(atm).toContain('LN-2026-000002')
  fits(paymentSlip(buildReceiptModel(DATA)))

  const cash = text(paymentSlip(buildReceiptModel({ ...DATA, atm_withdrawal: null, method: 'e_wallet', reference_no: 'GC-777' })), 80)
  expect(cash).not.toContain('ATM Withdrawal')
  expect(cash).not.toContain('Cash Returned')
  expect(cash).toMatch(/Amount Paid\s+P2,500\.00/)
  expect(cash).toContain('Method: E-wallet')
  expect(cash).toContain('Reference: GC-777')
  expect(cash).toMatch(/Total Loan Payment\s+P2,500\.00/)
  expect(lr('Borrower', 'A very long borrower name that will not fit', 32).every((x) => x.length <= 32)).toBe(true)
})

it('marks reversed payments and leaves them out of the totals', () => {
  const single = text(paymentSlip(buildReceiptModel(DATA, { isVoid: true })), 58)
  expect(single).toContain('*** VOID ***')
  expect(single).toContain('VOID - payment reversed')

  // Loan 2 was reversed afterwards: it is marked, and the totals no longer count it
  const m = buildCollectionReceiptModel(REFERENCE, { voided: ['p2'] })
  expect(m.amount).toBe(4004)
  expect(m.atm?.cashReturned).toBe(3996)
  expect(m.remaining).toBe(88000)
  expect(m.isVoid).toBe(false)
  const t = text(paymentSlip(m), 80)
  expect(t).toMatch(/Loan 2\nLN-2026-000011\nVOID - payment reversed/)
  expect(t).toMatch(/Total Loan Payment\s+P4,004\.00/)
  expect(t).not.toContain('*** VOID ***')
  expect(buildCollectionReceiptModel(REFERENCE, { voided: ['p1', 'p2'] }).isVoid).toBe(true)
})

const RELEASE = {
  receipt_number: 'RL-2026-000003', transaction: 'renewal', loan_type: 'installment', loan_number: 'LN-2026-000012',
  release_date: '2026-12-18', released_at: '2026-12-18T12:40:00Z', method: 'cash', reference_no: null,
  principal: 20000, charges_deducted: 400, net_proceeds: 19600, renewal_deduction: 5166.66, cash_released: 14433.34,
  previous_loans: [{ loan_number: 'LN-2026-000011', amount: 5166.66 }],
  interest_rate: 3, rate_period: 'monthly', total_interest: 3600, total_repayment: 23600,
  repayment_frequency: 'semimonthly', pay_days: [5, 20], installment_count: 12, installment_amount: 1966.67, last_installment_amount: 1966.63,
  first_due_date: '2027-01-05', last_due_date: '2027-06-20',
  borrower_name: 'Almojid Asa Sucatan', borrower_code: 'BRW-000001', released_by: 'Crisanto nang Tondo',
  company: { name: 'Crisanto nang Tondo', phone: '+639305992419' },
}

it('prints a release receipt for a renewal: amount, deductions, cash released, the settled loan and the new terms', () => {
  const s = releaseSlip(RELEASE)
  const lines = receiptLines(s, 80).map((l) => l.text)
  const row = (l: string, v: string) => l + ' '.repeat(48 - l.length - v.length) + v
  const rule = '-'.repeat(48)
  expect(lines).toEqual([
    'LOAN RENEWAL RECEIPT',
    'Crisanto nang Tondo',
    '+639305992419',
    rule,
    'Receipt No.: RL-2026-000003',
    'Date: Dec 18, 2026 8:40 PM',
    'Borrower: Almojid Asa Sucatan',
    'Borrower Code: BRW-000001',
    'Type: Loan renewal',
    'Method: Cash',
    rule,
    'TRANSACTION SUMMARY',
    row('Loan Amount', 'P20,000.00'),
    row('Fees Deducted', '-P400.00'),
    row('Previous Loan Balance', '-P5,166.66'),
    row('Cash Released to Borrower', 'P14,433.34'),
    rule,
    'PREVIOUS LOAN SETTLED',
    'LN-2026-000011',
    row('Balance Settled', 'P5,166.66'),
    row('Outstanding Balance', 'P0.00'),
    rule,
    'NEW LOAN DETAILS',
    'Regular Loan',
    'LN-2026-000012',
    row('Interest Rate', '3% per month'),
    row('Total Interest', 'P3,600.00'),
    row('Total Repayment', 'P23,600.00'),
    row('12 Payments of', 'P1,966.67'),
    row('Last Payment', 'P1,966.63'),
    row('Frequency', 'Semi-monthly (5th and 20th)'),
    row('First Due Date', 'Jan 5, 2027'),
    row('Final Due Date', 'Jun 20, 2027'),
    rule,
    'Released by',
    'Crisanto nang Tondo',
    '',
    'Received by',
    '',
    '',
    '_'.repeat(28),
    'Almojid Asa Sucatan',
  ])
  fits(s)
  expect(receiptBodyHtml(s)).toContain('Cash Released to Borrower')
})

it('prints a release receipt for a new loan and for a cash advance', () => {
  const plain = { ...RELEASE, transaction: 'new', charges_deducted: 0, renewal_deduction: 0, cash_released: 20000, previous_loans: [], method: null,
    repayment_frequency: 'monthly', pay_days: null, installment_count: 4, installment_amount: 5900, last_installment_amount: 5900 }
  const t = text(releaseSlip(plain), 58)
  expect(t).toContain('LOAN RELEASE')
  expect(t).toContain('Type: New loan')
  expect(t).not.toContain('Fees Deducted')
  expect(t).not.toContain('PREVIOUS LOAN SETTLED')
  expect(t).not.toContain('Method:')
  expect(t).not.toContain('Last Payment')
  expect(t).toMatch(/Cash Released to Borrower\s+P20,000\.00/)
  expect(t).toMatch(/4 Payments of\s+P5,900\.00/)
  expect(t).toMatch(/Frequency\s+Monthly/)
  fits(releaseSlip(plain))

  const ca = { ...plain, transaction: 'cash_advance', loan_type: 'cash_advance', principal: 5000, cash_released: 5000, interest_rate: 5,
    total_interest: 250, total_repayment: 5250, installment_count: 1, installment_amount: 5250, first_due_date: '2027-01-02', last_due_date: '2027-01-02' }
  const c = text(releaseSlip(ca), 80)
  expect(c).toContain('CASH ADVANCE RECEIPT')
  expect(c).toContain('Type: Cash advance')
  expect(c).toMatch(/Interest \(5%, one time\)\s+P250\.00/)
  expect(c).toMatch(/Collection Date\s+Jan 2, 2027/)
  expect(c).not.toContain('Frequency')
  expect(c).not.toContain('REPRINT')
  fits(releaseSlip(ca))
})

it('produces ESC/POS bytes that start with init and end with a cut', () => {
  const b = escposBytes(paymentSlip(buildReceiptModel(DATA)), 58)
  expect([...b.slice(0, 2)]).toEqual([0x1b, 0x40])
  expect([...b.slice(-4)]).toEqual([0x1d, 0x56, 0x42, 0x00])
})

it('saves the same receipt as a PDF: one page as wide as the roll', async () => {
  const slip = paymentSlip(buildCollectionReceiptModel(REFERENCE))
  for (const paper of [58, 80] as const) {
    const doc = await receiptPdf(slip, paper)
    expect(doc.getNumberOfPages()).toBe(1)
    expect(doc.internal.pageSize.getWidth()).toBeCloseTo(paper, 3)
    expect(doc.internal.pageSize.getHeight()).toBeGreaterThan(paper)
    const pdf = new TextDecoder('latin1').decode(doc.output('arraybuffer'))
    expect(pdf.startsWith('%PDF')).toBe(true)
    // the lines of the printout, in Courier
    expect(pdf).toContain('Courier')
    for (const t of ['PAYMENT RECEIPT', 'TRANSACTION SUMMARY', 'LOAN PAYMENT BREAKDOWN', 'Received by']) expect(pdf).toContain(t)
  }
})
