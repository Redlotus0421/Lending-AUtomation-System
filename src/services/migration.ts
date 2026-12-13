// Existing loans brought in from manual records (database migration 025). Every figure — balance,
// allocation of past payments, remaining schedule — is computed by the database.
import { supabase } from '@/lib/supabase'
import type { Money } from '@/types/db'
import { must, rpc } from './api'

export type MigrationInput = {
  borrower_id?: string
  loan_type: 'installment' | 'cash_advance'
  principal: number
  interest_rate: number
  interest_method?: string
  rate_period?: string
  loan_date: string
  first_due_date?: string | null
  collection_date?: string | null
  repayment_frequency?: string
  pay_days?: [number, number]
  term_months?: number
  term_count?: number
  original_reference?: string | null
  penalty_enabled?: boolean
  as_of?: string
  notes?: string | null
  payments?: { payment_date: string; amount: number; method: string; reference_no: string | null }[]
  total_paid?: number
  last_payment_date?: string | null
  outstanding_balance?: number | null
  unpaid_penalties?: number | null
  remaining_schedule?: { due_date: string; amount: number }[]
}

export type MigratedInstallment = {
  installment_no: number; due_date: string; total: Money; amount_paid: Money; remaining: Money
  status: 'paid' | 'partially_paid' | 'pending'; overdue: boolean
}

export type MigrationPreview = {
  summary: { installment_count: number; installment_amount: Money; first_due_date: string; last_due_date: string; interest_rate: Money; rate_period: string; interest_method: string }
  schedule: MigratedInstallment[]
  payments: unknown[]
  computed: { total_interest: Money; total_repayment: Money; balance: Money }
  totals: {
    principal: Money; total_interest: Money; total_repayment: Money; paid: Money; outstanding_principal: Money; outstanding_interest: Money
    unpaid_penalties: Money; outstanding_balance: Money; total_outstanding: Money; installments_paid: number; installments_remaining: number
    overdue_amount: Money; overdue_count: number; next_due: { due_date: string; amount: Money } | null
  }
  payment_detail: 'none' | 'total' | 'itemized'
  warnings: string[]
  possible_duplicates: string[]
}

export type LoanMigration = {
  loan_id: string; as_of: string; original_reference: string | null; paid_before: Money; opening_balance: Money; created_at: string; voided_at: string | null
}

export const migrationService = {
  preview: (p: MigrationInput) => rpc<MigrationPreview>('preview_loan_migration', { p }),
  /** Records the loan as already active: no disbursement, the schedule continues. Safe to retry (same key). */
  migrate: (p: MigrationInput & { idempotency_key: string; confirm_duplicate?: boolean }) =>
    rpc<{ id: string; loan_number: string; borrower_id: string; total_outstanding: Money; duplicate: boolean }>('migrate_existing_loan', { p }),
  undo: (loanId: string, reason: string) => rpc('void_loan_migration', { p_loan_id: loanId, p_reason: reason }),
  async get(loanId: string): Promise<LoanMigration | null> {
    return must(await supabase.from('loan_migrations').select('*').eq('loan_id', loanId).maybeSingle()) as LoanMigration | null
  },
}
