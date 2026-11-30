// Agreement template engine (shared by the Edge Functions and the template preview).
import { describe, expect, it } from 'vitest'
import {
  buildPlaceholderValues, disclosureRows, fillPlaceholders, sampleRenderData, withAutomaticClauses, withoutCoMaker,
} from '../supabase/functions/_shared/template.ts'

const body = [
  '# LOAN AGREEMENT', '',
  'Between {{lender_name}} and {{borrower_name}}.', '',
  '## Co-Maker', '',
  '{{co_maker_name}} ({{co_maker_relationship}}) binds themself jointly with the Borrower.', '',
  'The co-maker waives the benefit of excussion.', '',
  '## Payment', '',
  'The BORROWER shall pay **{{installment_count}} {{payment_frequency}} installments** of {{installment_amount}}.', '',
  'Co-maker contact: {{co_maker_mobile}}', '',
  '{{signature_block}}',
].join('\n')

describe('optional co-maker in agreements', () => {
  it('removes the co-maker section and lines with co-maker details', () => {
    const out = withoutCoMaker(body)
    expect(out).not.toMatch(/co-?maker/i)
    expect(out).toContain('## Payment')
    expect(out).toContain('{{signature_block}}')
  })

  it('keeps everything when the loan has a co-maker and drops it when it has none', () => {
    const d = sampleRenderData()
    expect(withAutomaticClauses(body, d)).toContain('## Co-Maker')
    const none = { ...d, co_maker: null }
    expect(withAutomaticClauses(body, none)).not.toMatch(/co-?maker/i)
  })
})

describe('cash advance agreements', () => {
  const d = sampleRenderData()
  const ca = {
    ...d,
    co_maker: null,
    summary: {
      ...d.summary, loan_type: 'cash_advance', term_days: 15, principal: 5000, interest_rate: 5, total_interest: 250,
      total_repayment: 5250, installment_count: 1, installment_amount: 5250, last_installment_amount: 5250,
      first_due_date: '2026-12-15', last_due_date: '2026-12-15', duration_label: '15 days (one payment on December 15, 2026)',
      eir_periodic_pct: 5, eir_monthly_pct: 10, effective_annual_rate_pct: 227.8,
    },
  }

  it('states one payment on the collection date and the flat rate for the advance', () => {
    const v = buildPlaceholderValues(ca as any)
    expect(v.interest_rate).toBe('5% one-time interest for the whole 15-day period (not a monthly rate)')
    expect(v.loan_duration).toBe('15 days (one payment on December 15, 2026)')
    expect(v.effective_interest_rate).toBe('5% for the 15-day period (about 10% per month, for comparison only)')
    expect(v.cash_advance_terms).toMatch(/one-time charge for the whole 15-day period; it is not a monthly rate/)
    expect(v.cash_advance_terms).toMatch(/one payment on December 15, 2026, 15 days after the release date/)
    const { text } = fillPlaceholders(withAutomaticClauses(body, ca as any), v)
    expect(text).toContain('## Cash Advance')
    expect(text).toContain('**1 single (one-time) installment**')
    const rows = Object.fromEntries(disclosureRows(ca as any))
    expect(rows.Repayment).toMatch(/One payment on .* \(15 days after release\)/)
    expect(rows['Number and frequency of installments']).toBeUndefined()
  })

  it('leaves installment loans unchanged', () => {
    const v = buildPlaceholderValues(d)
    expect(v.cash_advance_terms).toBe('Not applicable.')
    expect(withAutomaticClauses(body, d)).not.toContain('## Cash Advance')
  })
})
