import { describe, expect, it } from 'vitest'
import { dueOf, groupPayers, nameLoans, type Payable } from './payable'

const loan = (p: Partial<Payable>): Payable => ({
  id: 'x', borrower_id: 'b1', borrower_name: 'Juan', borrower_mobile: '', loan_number: 'LN-1', loan_type: 'installment', created_at: '2026-01-01',
  total_outstanding: 9000, next_due_date: null, next_due_amount: null, overdue_amount: 0, overdue_count: 0, oldest_overdue_date: null, ...p,
})
const T = '2026-12-13'

describe('what is due on a loan', () => {
  it('shows the next date and amount of a loan that is on time', () => {
    expect(dueOf(loan({ next_due_date: '2026-12-15', next_due_amount: 3000 }), T)).toEqual({ kind: 'upcoming', date: '2026-12-15', amount: 3000 })
    expect(dueOf(loan({ next_due_date: T, next_due_amount: 3000 }), T).kind).toBe('today')
  })
  it('shows the late date and the whole overdue amount, never the future date with the late amount', () => {
    const l = loan({ next_due_date: '2026-12-30', next_due_amount: 500, overdue_count: 2, overdue_amount: 1500, oldest_overdue_date: '2026-10-30' })
    expect(dueOf(l, T)).toEqual({ kind: 'overdue', date: '2026-10-30', amount: 1500 })
  })
})

describe('people to collect from', () => {
  it('lists a borrower once, with the most urgent first, including a loan whose dates have all passed', () => {
    const rows = [
      loan({ id: 'a', borrower_id: 'b1', next_due_date: '2026-12-15' }),
      loan({ id: 'b', borrower_id: 'b2', borrower_name: 'Ana', overdue_count: 1, oldest_overdue_date: '2026-11-01' }),
      loan({ id: 'c', borrower_id: 'b1', next_due_date: '2026-12-30' }),
    ]
    const p = groupPayers(rows)
    expect(p.map((x) => [x.name, x.loans.length, x.mostUrgent.id])).toEqual([['Ana', 1, 'b'], ['Juan', 2, 'a']])
  })
})

describe('loan names', () => {
  it('numbers loans by when they were made and names the cash advance', () => {
    const names = nameLoans([
      loan({ id: 'ca', loan_type: 'cash_advance', created_at: '2026-02-01' }),
      loan({ id: 'second', created_at: '2026-03-01', next_due_date: '2026-12-14' }),
      loan({ id: 'first', created_at: '2026-01-01', next_due_date: '2026-12-30' }),
    ])
    expect(names.map((n) => [n.loan.id, n.name])).toEqual([['first', 'Loan 1'], ['second', 'Loan 2'], ['ca', 'Cash advance']])
  })
  it('leaves out the number when there is only one of a kind', () => {
    expect(nameLoans([loan({})])[0].name).toBe('Loan')
  })
})
