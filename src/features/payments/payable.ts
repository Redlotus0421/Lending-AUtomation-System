// What the "Record payment" steps show: who has loans to pay, and what is due on each of their loans.
import { toNumber } from '@/lib/format'
import { labelOf } from '@/lib/loanLabel'
import type { LoanView } from '@/types/db'

export type Payable = Pick<LoanView,
  'id' | 'borrower_id' | 'borrower_name' | 'borrower_mobile' | 'loan_number' | 'loan_type' | 'type_seq' | 'loan_label' | 'created_at' | 'total_outstanding' |
  'next_due_date' | 'next_due_amount' | 'overdue_amount' | 'overdue_count' | 'oldest_overdue_date'>

export type Due = { kind: 'overdue' | 'today' | 'upcoming' | 'none'; date: string | null; amount: number }

/**
 * The payment to collect next. For a late loan `next_due_date` is the next *future* date while
 * `next_due_amount` still belongs to the oldest unpaid installment, so late loans show what is overdue.
 */
export function dueOf(l: Payable, today: string): Due {
  if (toNumber(l.overdue_count) > 0 && l.oldest_overdue_date) return { kind: 'overdue', date: l.oldest_overdue_date, amount: toNumber(l.overdue_amount) }
  if (!l.next_due_date) return { kind: 'none', date: null, amount: toNumber(l.total_outstanding) }
  return { kind: l.next_due_date === today ? 'today' : 'upcoming', date: l.next_due_date, amount: toNumber(l.next_due_amount) }
}

const byUrgency = (a: Payable, b: Payable) =>
  (a.oldest_overdue_date ?? a.next_due_date ?? '9999').localeCompare(b.oldest_overdue_date ?? b.next_due_date ?? '9999')

export type Payer<T extends Payable = Payable> = { borrowerId: string; name: string; mobile: string; loans: T[]; mostUrgent: T }

/** One entry per borrower, the most urgent first. */
export function groupPayers<T extends Payable>(rows: T[]): Payer<T>[] {
  const m = new Map<string, T[]>()
  for (const r of rows) m.set(r.borrower_id, [...(m.get(r.borrower_id) ?? []), r])
  return [...m.values()]
    .map((loans) => ({ borrowerId: loans[0].borrower_id, name: loans[0].borrower_name, mobile: loans[0].borrower_mobile, loans, mostUrgent: [...loans].sort(byUrgency)[0] }))
    .sort((a, b) => byUrgency(a.mostUrgent, b.mostUrgent) || a.name.localeCompare(b.name))
}

/**
 * "Regular Loan #1", "Regular Loan #2", "Cash Advance #1 (CA)": each loan's account name, which never changes
 * (regular loans first, then cash advances, each by account number).
 */
export function nameLoans<T extends Payable>(loans: T[]): { loan: T; name: string }[] {
  const order = (a: T, b: T) => (a.type_seq ?? 1e9) - (b.type_seq ?? 1e9) || a.created_at.localeCompare(b.created_at) || a.loan_number.localeCompare(b.loan_number)
  const named = (list: T[]) => [...list].sort(order).map((loan) => ({ loan, name: labelOf(loan) }))
  return [...named(loans.filter((l) => l.loan_type !== 'cash_advance')), ...named(loans.filter((l) => l.loan_type === 'cash_advance'))]
}
