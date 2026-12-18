import { expect, it } from 'vitest'
import { buildCollectionReceiptModel, buildReceiptModel, columnsFor, lr, receiptLines, receiptRange, receiptStatus } from './model'
import { receiptBodyHtml } from './html'
import { escposBytes } from './print'

const DATA = {
  receipt_number: 'OR-2026-000010', payment_number: 'PAY-2026-000010', payment_date: '2026-11-25',
  recorded_at: '2026-11-25T05:30:00Z', amount: 2500, atm_withdrawal: 7500, cash_returned: 5000, method: 'cash',
  installments: [{ installment_no: 3, due_date: '2026-11-30', status: 'paid' }],
  remaining_balance: 7500, loan_number: 'LN-2026-000002', borrower_name: 'Juan Dela Cruz Ñoño', borrower_code: 'BRW-000002',
  collector_name: 'Maria Collector', company: { name: 'Pautang ni Cris', phone: '+639305992419' }, footer_note: 'Keep this receipt.',
}

it('computes the cash returned from the withdrawal and the payment', () => {
  const m = buildReceiptModel(DATA)
  expect(m.atm).toEqual({ withdrawal: 7500, payment: 2500, cashReturned: 5000 })
  expect(m.time).toBe('1:30 PM')
  expect(m.dueDates).toEqual([{ no: 3, date: '2026-11-30' }])
  expect(buildReceiptModel({ ...DATA, atm_withdrawal: null }).atm).toBeNull()
})

it('describes the payment status', () => {
  expect(receiptStatus(DATA, false)).toBe('Paid - installment #3')
  expect(receiptStatus({ ...DATA, installments: [{ installment_no: 3, due_date: 'x', status: 'partially_paid' }] }, false)).toBe('Partial payment - installment #3')
  expect(receiptStatus({ ...DATA, remaining_balance: 0 }, false)).toBe('Loan fully paid')
  expect(receiptStatus(DATA, true)).toBe('VOID - payment reversed')
  expect(receiptStatus({ ...DATA, installments: [{ installment_no: 1, due_date: 'x' }] }, false)).toBe('Posted')
})

it('fits every line on 58mm and 80mm rolls, in plain ASCII', () => {
  for (const paper of [58, 80] as const) {
    const lines = receiptLines(buildReceiptModel(DATA, { reprint: true }), paper)
    const W = columnsFor(paper)
    for (const l of lines) {
      expect(l.text.length).toBeLessThanOrEqual(l.big ? W / 2 : W)
      expect(l.text).toMatch(/^[\x20-\x7E]*$/)
    }
    const text = lines.map((l) => l.text).join('\n')
    expect(text).toContain('ATM Withdrawal')
    expect(text).toMatch(/Cash Returned\s+P5,000\.00/)
    expect(text).toContain('REPRINT')
    expect(text).toContain('Juan Dela Cruz Nono')
  }
  expect(lr('Borrower', 'A very long borrower name that will not fit', 32).every((x) => x.length <= 32)).toBe(true)
})

it('produces ESC/POS bytes that start with init and end with a cut', () => {
  const b = escposBytes(buildReceiptModel(DATA), 58)
  expect([...b.slice(0, 2)]).toEqual([0x1b, 0x40])
  expect([...b.slice(-4)]).toEqual([0x1d, 0x56, 0x42, 0x00])
})

// Mike has Loan 1, Loan 2 and a cash advance; 10,000 is withdrawn and 9,000 is deducted
const COLLECTION = {
  collection_id: 'c1', payment_date: '2026-12-18', recorded_at: '2026-12-18T07:05:00Z', method: 'cash', reference_no: null,
  atm_withdrawal: 10000, total_amount: 9000, cash_returned: 1000,
  lines: [
    { payment_id: 'p1', payment_number: 'PAY-2026-000021', receipt_number: 'OR-2026-000021', loan_number: 'LN-2026-000007', loan_type: 'installment', label: 'Loan 1', amount: 2500, remaining_balance: 7500 },
    { payment_id: 'p2', payment_number: 'PAY-2026-000022', receipt_number: 'OR-2026-000022', loan_number: 'LN-2026-000009', loan_type: 'installment', label: 'Loan 2', amount: 1500, remaining_balance: 4500 },
    { payment_id: 'p3', payment_number: 'PAY-2026-000023', receipt_number: 'OR-2026-000023', loan_number: 'LN-2026-000011', loan_type: 'cash_advance', label: 'Cash advance', amount: 5000, remaining_balance: 0 },
  ],
  borrower_name: 'Mike Santos', borrower_code: 'BRW-000004', collector_name: 'Maria Collector',
  company: { name: 'Pautang ni Cris' }, footer_note: null,
}

it('lists every loan of a collection with the amount deducted and the amount left', () => {
  const m = buildCollectionReceiptModel(COLLECTION)
  expect(m.receiptNo).toBe('OR-2026-000021 to 000023')
  expect(receiptRange(['OR-1'])).toBe('OR-1')
  expect(receiptRange(['OR-2026-000999', 'A-1'])).toBe('OR-2026-000999 to A-1')
  expect(m.loans).toEqual([
    { label: 'Loan 1', loanNo: 'LN-2026-000007', amount: 2500, remaining: 7500, isVoid: false },
    { label: 'Loan 2', loanNo: 'LN-2026-000009', amount: 1500, remaining: 4500, isVoid: false },
    { label: 'Cash advance', loanNo: 'LN-2026-000011', amount: 5000, remaining: 0, isVoid: false },
  ])
  expect(m.amount).toBe(9000)
  expect(m.atm).toEqual({ withdrawal: 10000, payment: 9000, cashReturned: 1000 })
  expect(m.isVoid).toBe(false)

  for (const paper of [58, 80] as const) {
    const lines = receiptLines(m, paper)
    const W = columnsFor(paper)
    for (const l of lines) {
      expect(l.text.length).toBeLessThanOrEqual(l.big ? W / 2 : W)
      expect(l.text).toMatch(/^[\x20-\x7E]*$/)
    }
    const text = lines.map((l) => l.text).join('\n')
    expect(text).toMatch(/ATM Withdrawal\s+P10,000\.00/)
    expect(text).toMatch(/Loan 1\s+P2,500\.00/)
    expect(text).toMatch(/Loan 2\s+P1,500\.00/)
    expect(text).toMatch(/Cash advance\s+P5,000\.00/)
    expect(text).toMatch(/ Balance\s+P7,500\.00/)
    expect(text).toContain(' Fully paid')
    expect(text).toMatch(/Total Deducted\s+P9,000\.00/)
    expect(text).toMatch(/Remaining Amount\s+P1,000\.00/)
    expect(text).not.toContain('Payment No.')
    // the order on paper: withdrawal, the loans, the total, what is handed back
    expect(text.indexOf('ATM Withdrawal')).toBeLessThan(text.indexOf('Loan 1'))
    expect(text.indexOf('Cash advance')).toBeLessThan(text.indexOf('Total Deducted'))
    expect(text.indexOf('Total Deducted')).toBeLessThan(text.indexOf('Remaining Amount'))
  }
  const html = receiptBodyHtml(m)
  for (const t of ['Loan 1', 'Loan 2', 'Cash advance', 'Total Deducted', 'Remaining Amount', 'Fully paid', 'LN-2026-000009']) expect(html).toContain(t)
})

it('collection without an ATM withdrawal, and with a payment reversed later', () => {
  const cash = buildCollectionReceiptModel({ ...COLLECTION, atm_withdrawal: null, cash_returned: null })
  expect(cash.atm).toBeNull()
  const text = receiptLines(cash, 58).map((l) => l.text).join('\n')
  expect(text).toMatch(/Total Paid\s+P9,000\.00/)
  expect(text).not.toContain('Remaining Amount')
  expect(text).not.toContain('ATM Withdrawal')

  // Loan 2 was reversed afterwards: it is marked, and the totals no longer count it
  const m = buildCollectionReceiptModel(COLLECTION, { voided: ['p2'], reprint: true })
  expect(m.amount).toBe(7500)
  expect(m.atm?.cashReturned).toBe(2500)
  expect(m.isVoid).toBe(false)
  const t2 = receiptLines(m, 58).map((l) => l.text).join('\n')
  expect(t2).toMatch(/Loan 2\s+VOID/)
  expect(t2).toContain(' Payment reversed')
  expect(t2).toMatch(/Total Deducted\s+P7,500\.00/)
  expect(t2).not.toContain('*** VOID ***')
  // every payment reversed: the whole receipt is void
  const all = buildCollectionReceiptModel(COLLECTION, { voided: ['p1', 'p2', 'p3'] })
  expect(all.isVoid).toBe(true)
  expect(receiptLines(all, 58).map((l) => l.text).join('\n')).toContain('VOID')
})
