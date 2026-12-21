// The name of a loan account everywhere in the app: "Regular Loan #2", "Cash Advance #1 (CA)".
// The number is the loan's place among the borrower's loans of the same type, given by the server
// when the loan is released (loans.type_seq); before release the name has no number.
import type { LoanType } from '@/types/db'

export function loanLabel(loanType?: LoanType | string | null, seq?: number | null): string {
  const n = seq ? ` #${seq}` : ''
  return loanType === 'cash_advance' ? `Cash Advance${n} (CA)` : `Regular Loan${n}`
}

type Labelled = { loan_label?: string | null; loan_type?: LoanType | string | null; type_seq?: number | null }

/** The server's label when the row has one, else the same rule here. */
export function labelOf(l: Labelled | null | undefined): string {
  if (!l) return ''
  return l.loan_label || loanLabel(l.loan_type, l.type_seq)
}

/** "Regular Loan #2 · LN-2026-000024" */
export function labelWithNumber(l: (Labelled & { loan_number?: string | null }) | null | undefined): string {
  if (!l) return ''
  return [labelOf(l), l.loan_number].filter(Boolean).join(' · ')
}
