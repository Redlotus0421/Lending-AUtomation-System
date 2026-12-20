// Simplified Lending API. Rates, fees, outstanding balances and renewal deductions are all
// computed by the database (preview_simplified_loan / create_simplified_loan); the client only
// sends the borrower, the amount, the duration and — if the business allows it — a rate override.
import { supabase } from '@/lib/supabase'
import type { LoanRenewal, LoanStatus, LoanType, Money, SimplifiedBorrowerStatus, SimplifiedPreview } from '@/types/db'
import { must, rpc } from './api'

/** The two wizard flows: register a new borrower, or start from an existing borrower. */
export type TransactionType = 'new' | 'renewal'
/** What the server creates: a first loan, an independent additional loan, or a renewal of selected loans. */
export type LoanTransaction = 'new' | 'additional' | 'renewal'

export type SimplifiedLoanInput = {
  transaction_type: LoanTransaction
  borrower_id?: string
  /** renewal only: the open loans this loan settles (the borrower's other loans are not touched) */
  renew_loan_ids?: string[]
  /** 'cash_advance': one payment on collection_date; otherwise an installment loan */
  loan_type?: LoanType
  /** cash advance only: the day the whole amount is collected */
  collection_date?: string | null
  /** false: the loan is made without the borrower's co-maker */
  include_co_maker?: boolean
  principal: number
  /** repayment period in months; the server derives the installments from the frequency */
  term_months?: number
  /** legacy: number of installments */
  term_count?: number
  /** one of the frequencies enabled in the business settings; defaults to the business default */
  repayment_frequency?: string
  /** semi-monthly only: the two pay days of the month, e.g. [5, 20] */
  pay_days?: [number, number]
  /** semi-monthly only: a later pay date for the first payment (null = earliest) */
  first_due_date?: string | null
  interest_rate?: number | null
  purpose?: string | null
}

export type SimplifiedLoanResult = {
  id: string
  loan_number: string
  status: LoanStatus
  approved: boolean
  transaction_type: LoanTransaction
  renewal_deduction: Money
  /** what renewal_deduction is made of (charges include late penalties) */
  settlement?: { principal: Money | null; interest: Money | null; charges: Money | null; total: Money } | null
  net_release: Money
  net_proceeds: Money
  borrower_id?: string
  renew_loan_ids?: string[]
  /** true when the request had already been processed (repeated tap / retry) */
  duplicate?: boolean
  loan_type?: LoanType
  include_co_maker?: boolean
}

/** A saved draft (or unsigned application) to resume in the wizard. */
export type SimplifiedDraftState = SimplifiedLoanResult & {
  borrower_id: string
  principal: Money
  term_months: number | null
  term_count: number
  interest_rate: Money
  repayment_frequency: string
  pay_days: [number, number] | null
  first_due_date: string | null
  /** printed on the agreement form */
  collateral?: string | null
  loan_place?: string | null
  agreement_id: string | null
}

/** Raised by update_simplified_loan when the current agreement already has signatures. */
export const SIGNATURES_EXIST = 'SIGNATURES_EXIST'

export type RenewalWithLoans = LoanRenewal & {
  old_loan: { loan_number: string; status: LoanStatus } | null
  new_loan: { loan_number: string; status: LoanStatus } | null
}

export const simplifiedService = {
  borrowerStatus: (borrowerId: string) =>
    rpc<SimplifiedBorrowerStatus>('simplified_borrower_status', { p_borrower_id: borrowerId }),
  preview: (p: SimplifiedLoanInput) => rpc<SimplifiedPreview>('preview_simplified_loan', { p }),
  /** Saves the application as a draft; the same idempotency key always returns the same loan. */
  create: (p: SimplifiedLoanInput & { idempotency_key: string }) =>
    rpc<SimplifiedLoanResult>('create_simplified_loan', { p: { ...p, save_as_draft: true } }),
  /** Changes the terms of a loan that is not fully signed; the server recomputes everything. */
  update: (loanId: string, p: SimplifiedLoanInput & { confirm_void_signatures?: boolean }) =>
    rpc<SimplifiedLoanResult>('update_simplified_loan', { p_loan_id: loanId, p }),
  /** The explicit confirmation of the loan details and the agreement shown: signing starts after this. */
  confirm: (loanId: string, agreementId: string) =>
    rpc<SimplifiedLoanResult>('confirm_simplified_loan', { p_loan_id: loanId, p_agreement_id: agreementId }),
  draft: (loanId: string) => rpc<SimplifiedDraftState>('get_simplified_draft', { p_loan_id: loanId }),
  discard: (loanId: string, reason?: string) => rpc<void>('discard_loan_draft', { p_loan_id: loanId, p_reason: reason ?? null }),

  /** Renewal settlements in which this loan is the new loan or one of the settled previous loans. */
  async renewals(loanId: string): Promise<RenewalWithLoans[]> {
    return must(await supabase.from('loan_renewals')
      .select('*, old_loan:loans!loan_renewals_old_loan_id_fkey(loan_number, status), new_loan:loans!loan_renewals_new_loan_id_fkey(loan_number, status)')
      .or(`new_loan_id.eq.${loanId},old_loan_id.eq.${loanId}`)
      .order('created_at')) as RenewalWithLoans[]
  },
}
