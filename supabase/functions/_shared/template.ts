// Agreement template engine — shared by the PDF renderer (Edge Functions) and
// the template builder preview (web app). Pure TypeScript, no runtime imports.
//
// Template syntax (a deliberately small, legal-document-friendly subset of Markdown):
//   # Heading / ## Section / ### Sub-section
//   blank line separates paragraphs;  **bold** inline
//   "1. item" numbered list; "- item" bullet list;  "---" horizontal rule
//   {{placeholder}} inline values
//   {{repayment_schedule}}, {{disclosure_table}}, {{signature_block}} on their own line = blocks

import {
  allocationOrderText, amountInWords, durationLabel, FREQUENCY_LABEL, longDate, METHOD_LABEL, money,
  penaltyTerms, PERIOD_LABEL, shortDate, toNumber, trimNumber,
} from './format.ts'

export type Run = { text: string; bold: boolean }
export type Block =
  | { type: 'heading'; level: 1 | 2 | 3; runs: Run[] }
  | { type: 'paragraph'; runs: Run[] }
  | { type: 'list'; ordered: boolean; items: Run[][] }
  | { type: 'rule' }
  | { type: 'schedule' }
  | { type: 'disclosure' }
  | { type: 'signatures' }

export const BLOCK_PLACEHOLDERS = ['repayment_schedule', 'disclosure_table', 'signature_block'] as const

export const PLACEHOLDERS: { key: string; label: string; group: string }[] = [
  { key: 'agreement_number', label: 'Agreement number', group: 'Agreement' },
  { key: 'agreement_date', label: 'Agreement date', group: 'Agreement' },
  { key: 'loan_number', label: 'Loan reference', group: 'Agreement' },
  { key: 'lender_name', label: 'Lender name', group: 'Lender' },
  { key: 'lender_address', label: 'Lender address', group: 'Lender' },
  { key: 'lender_city', label: 'Lender city (venue)', group: 'Lender' },
  { key: 'lender_registration_no', label: 'SEC registration / CA no.', group: 'Lender' },
  { key: 'lender_representative', label: 'Lender representative', group: 'Lender' },
  { key: 'borrower_name', label: 'Borrower name', group: 'Borrower' },
  { key: 'borrower_address', label: 'Borrower address', group: 'Borrower' },
  { key: 'borrower_id_type', label: 'Borrower ID type', group: 'Borrower' },
  { key: 'borrower_id_number', label: 'Borrower ID number', group: 'Borrower' },
  { key: 'borrower_mobile', label: 'Borrower mobile', group: 'Borrower' },
  { key: 'borrower_email', label: 'Borrower email', group: 'Borrower' },
  { key: 'loan_amount', label: 'Loan amount', group: 'Loan terms' },
  { key: 'loan_amount_words', label: 'Loan amount in words', group: 'Loan terms' },
  { key: 'interest_rate', label: 'Interest rate', group: 'Loan terms' },
  { key: 'interest_method', label: 'Interest method', group: 'Loan terms' },
  { key: 'effective_interest_rate', label: 'Effective interest rate', group: 'Loan terms' },
  { key: 'loan_duration', label: 'Loan duration', group: 'Loan terms' },
  { key: 'payment_frequency', label: 'Payment frequency', group: 'Loan terms' },
  { key: 'installment_count', label: 'Number of installments', group: 'Loan terms' },
  { key: 'installment_amount', label: 'Installment amount', group: 'Loan terms' },
  { key: 'total_interest', label: 'Total interest', group: 'Loan terms' },
  { key: 'processing_fee', label: 'Processing fee', group: 'Loan terms' },
  { key: 'total_charges', label: 'Total fees & charges', group: 'Loan terms' },
  { key: 'net_proceeds', label: 'Net proceeds', group: 'Loan terms' },
  { key: 'total_repayment', label: 'Total repayment', group: 'Loan terms' },
  { key: 'release_date', label: 'Release date', group: 'Loan terms' },
  { key: 'first_payment_date', label: 'First payment date', group: 'Loan terms' },
  { key: 'last_payment_date', label: 'Last payment date', group: 'Loan terms' },
  { key: 'penalty_terms', label: 'Late payment terms', group: 'Loan terms' },
  { key: 'allocation_order', label: 'Payment allocation order', group: 'Loan terms' },
  { key: 'co_maker_name', label: 'Co-maker name', group: 'Co-maker' },
  { key: 'co_maker_relationship', label: 'Co-maker relationship', group: 'Co-maker' },
  { key: 'co_maker_mobile', label: 'Co-maker mobile', group: 'Co-maker' },
  { key: 'co_maker_address', label: 'Co-maker address', group: 'Co-maker' },
  { key: 'transaction_type', label: 'Transaction type (new loan / renewal)', group: 'Renewal' },
  { key: 'previous_loan_numbers', label: 'Previous loan reference(s)', group: 'Renewal' },
  { key: 'previous_loan_balance', label: 'Previous loan balance deducted', group: 'Renewal' },
  { key: 'net_release_amount', label: 'Net amount released to borrower', group: 'Renewal' },
  { key: 'renewal_terms', label: 'Renewal / offset clause', group: 'Renewal' },
  { key: 'repayment_schedule', label: 'Repayment schedule (table)', group: 'Blocks' },
  { key: 'disclosure_table', label: 'Disclosure statement (table)', group: 'Blocks' },
  { key: 'cash_advance_terms', label: 'Cash advance terms', group: 'Loan terms' },
  { key: 'signature_block', label: 'Signature section', group: 'Blocks' },
]

export type ScheduleRow = {
  installment_no: number; due_date: string; opening_balance: number | string; principal: number | string
  interest: number | string; charges: number | string; total: number | string; closing_balance: number | string
}

/** Shape returned by public.lf_agreement_render_data / agreement_begin */
export type RenderData = {
  agreement: { id: string; agreement_number: string; version: number; kind: string; generated_at: string; required_signers: string[]; signing_order: string }
  organization: Record<string, any>
  borrower: Record<string, any>
  loan: Record<string, any>
  summary: Record<string, any>
  schedule: ScheduleRow[]
  template: { title: string; body: string; settings: Record<string, any>; version_no?: number }
  officer: { full_name: string | null }
  settings?: Record<string, any>
  signatures?: any[]
  /** Previous loan(s) settled from this loan's proceeds (Reloan / Renew) */
  renewal?: { loans: { loan_number: string; amount: number | string; as_of: string; status: string }[]; total: number | string; as_of: string; net_release: number | string } | null
  /** Most recent co-maker / guarantor on file for the borrower */
  co_maker?: { full_name: string; relationship?: string | null; mobile_number?: string | null; address?: string | null } | null
}

/** Sentence describing the renewal offset (empty when the loan is not a renewal). */
export function renewalTermsText(d: RenderData): string {
  const r = d.renewal
  if (!r || !r.loans?.length) return ''
  const refs = r.loans.map((l) => `${l.loan_number} (${money(l.amount)})`).join(', ')
  return `This loan renews the Borrower's previous loan${r.loans.length > 1 ? 's' : ''} ${refs}. The outstanding balance of ` +
    `${money(r.total)}, computed as of ${longDate(r.as_of)}, is deducted from the net proceeds of this loan and applied as full ` +
    `settlement of the previous loan${r.loans.length > 1 ? 's' : ''} on the release date. The net amount released to the Borrower ` +
    `is ${money(r.net_release)}. If the release takes place on a later date, the balance is recomputed as of the release date ` +
    'from the unpaid principal, the interest then applicable, and any unpaid charges and penalties, and the net amount released is adjusted accordingly.'
}

/**
 * Templates written before Simplified Lending do not mention renewals or co-makers. For simplified
 * loans the matching clauses are inserted automatically before the signature section, so every
 * renewal agreement states the deduction even if the template was never edited.
 */
export function withAutomaticClauses(body: string, d: RenderData): string {
  // the co-maker is optional: without one, the co-maker clause and its details are left out
  if (!d.co_maker?.full_name) body = withoutCoMaker(body)
  const extra: string[] = []
  if (isCashAdvance(d.summary) && !/\{\{\s*cash_advance_terms\s*\}\}/i.test(body)) {
    extra.push('## Cash Advance', '', '{{cash_advance_terms}}', '')
  }
  if (d.renewal?.loans?.length && !/\{\{\s*renewal_terms\s*\}\}/i.test(body)) {
    extra.push('## Renewal and Offset of Previous Loan', '', '{{renewal_terms}}', '')
  }
  if (d.loan?.lending_mode === 'simplified' && d.co_maker?.full_name && !/\{\{\s*co_maker_name\s*\}\}/i.test(body)) {
    extra.push('## Co-Maker', '',
      '**{{co_maker_name}}** ({{co_maker_relationship}}), mobile {{co_maker_mobile}}, residing at {{co_maker_address}}, ' +
      "acknowledges this loan as the Borrower's co-maker.", '')
  }
  if (!extra.length) return body
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const at = lines.findIndex((l) => /^\s*\{\{\s*signature_block\s*\}\}\s*$/i.test(l))
  if (at < 0) return [...lines, '', ...extra].join('\n')
  return [...lines.slice(0, at), ...extra, ...lines.slice(at)].join('\n')
}

const CO_MAKER_PLACEHOLDER = /\{\{\s*co_maker_[a-z_]+\s*\}\}/i
const CO_MAKER_HEADING = /^\s*(#{1,3})\s+.*co-?\s?maker/i

/** Removes co-maker sections (a heading naming the co-maker and its paragraphs) and any line with a co-maker placeholder. */
export function withoutCoMaker(body: string): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let skipLevel = 0
  for (const line of lines) {
    const heading = /^\s*(#{1,3})\s+/.exec(line)
    if (skipLevel) {
      if (heading && heading[1].length <= skipLevel) skipLevel = 0
      else continue
    }
    const co = CO_MAKER_HEADING.exec(line)
    if (co) { skipLevel = co[1].length; continue }
    if (CO_MAKER_PLACEHOLDER.test(line)) continue
    out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n')
}

/** A cash advance: one payment on the collection date, interest charged once for the advance. */
export function isCashAdvance(s: Record<string, any> | null | undefined): boolean {
  return s?.loan_type === 'cash_advance'
}

export function cashAdvanceTermsText(d: RenderData): string {
  const s = d.summary
  if (!isCashAdvance(s)) return 'Not applicable.'
  const days = toNumber(s.term_days)
  return `This is a cash advance of ${money(s.principal)}. The Borrower shall repay ${money(s.total_repayment)} in one payment ` +
    `on ${longDate(s.first_due_date)}, ${days} day${days === 1 ? '' : 's'} after the release date. Interest of ` +
    `${trimNumber(s.interest_rate, 4)}% of the amount advanced (${money(s.total_interest)}) is a one-time charge for the whole ` +
    `${days}-day period; it is not a monthly rate and does not increase with time. ` +
    'Partial payments are accepted and are applied as stated in this Agreement; any amount unpaid after the collection date is overdue ' +
    'and subject to the late payment charges below.'
}

export function orgAddress(o: Record<string, any>): string {
  return [o.address, o.city, o.province, o.zip_code].filter((x) => x && String(x).trim()).join(', ')
}

export function interestRateText(s: Record<string, any>): string {
  const rate = trimNumber(s.interest_rate, 4)
  if (isCashAdvance(s)) return `${rate}% one-time interest for the whole ${toNumber(s.term_days)}-day period (not a monthly rate)`
  const period = PERIOD_LABEL[s.rate_period] ?? s.rate_period
  const annual = toNumber(s.annual_nominal_rate)
  return s.rate_period === 'yearly'
    ? `${rate}% per annum`
    : `${rate}% per ${period} (${trimNumber(annual, 2)}% per annum, nominal)`
}

export function effectiveRateText(s: Record<string, any>): string {
  if (s.eir_monthly_pct === null || s.eir_monthly_pct === undefined) return 'Not applicable'
  if (isCashAdvance(s)) return `${trimNumber(s.eir_periodic_pct, 2)}% for the ${toNumber(s.term_days)}-day period (about ${trimNumber(s.eir_monthly_pct, 2)}% per month, for comparison only)`
  return `${trimNumber(s.eir_monthly_pct, 2)}% per month (${trimNumber(s.effective_annual_rate_pct, 2)}% effective per annum)`
}

const ord = (n: number) => n + ([11, 12, 13].includes(n % 100) ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th')
/** " (every 5th and 20th)" for semi-monthly loans with chosen pay days */
export function payDaysText(s: Record<string, any>): string {
  const d = s?.pay_days
  return Array.isArray(d) && d.length === 2 ? ` (every ${ord(Number(d[0]))} and ${ord(Number(d[1]))})` : ''
}

export function buildPlaceholderValues(d: RenderData): Record<string, string> {
  const s = d.summary
  const o = d.organization
  const b = d.borrower
  return {
    agreement_number: d.agreement.agreement_number,
    agreement_date: longDate(d.agreement.generated_at),
    loan_number: d.loan.loan_number,
    lender_name: o.legal_name || o.name,
    lender_address: orgAddress(o) || 'the Lender\'s principal office',
    lender_city: o.city || 'the city where the Lender\'s principal office is located',
    lender_registration_no: o.registration_no || '—',
    lender_representative: d.officer?.full_name || '',
    borrower_name: b.full_name,
    borrower_address: b.address_full || '—',
    borrower_id_type: b.id_type || 'a valid government-issued ID',
    borrower_id_number: b.id_number || '—',
    borrower_mobile: b.mobile_number || '—',
    borrower_email: b.email || '—',
    loan_amount: money(s.principal),
    loan_amount_words: amountInWords(s.principal).toUpperCase(),
    interest_rate: interestRateText(s),
    interest_method: (METHOD_LABEL[s.interest_method] ?? s.interest_method).toLowerCase(),
    effective_interest_rate: effectiveRateText(s),
    loan_duration: isCashAdvance(s) ? String(s.duration_label) : s.term_months
      ? `${s.term_months} month${Number(s.term_months) === 1 ? '' : 's'} (${s.installment_count} ${FREQUENCY_LABEL[s.repayment_frequency] ?? s.repayment_frequency} installment${Number(s.installment_count) === 1 ? '' : 's'})`
      : durationLabel(toNumber(s.installment_count), s.repayment_frequency),
    payment_frequency: isCashAdvance(s) ? 'single (one-time)' : (FREQUENCY_LABEL[s.repayment_frequency] ?? s.repayment_frequency) + payDaysText(s),
    installment_count: String(s.installment_count),
    installment_amount: money(s.installment_amount),
    total_interest: money(s.total_interest),
    processing_fee: money(s.processing_fee),
    total_charges: money(s.total_charges),
    net_proceeds: money(s.net_proceeds),
    total_repayment: money(s.total_repayment),
    release_date: longDate(s.release_date),
    first_payment_date: longDate(s.first_due_date),
    last_payment_date: longDate(s.last_due_date),
    penalty_terms: penaltyTerms(d.loan),
    allocation_order: allocationOrderText(d.loan.allocation_order),
    co_maker_name: d.co_maker?.full_name || '—',
    co_maker_relationship: d.co_maker?.relationship || '—',
    co_maker_mobile: d.co_maker?.mobile_number || '—',
    co_maker_address: d.co_maker?.address || '—',
    transaction_type: d.renewal?.loans?.length || (d.loan.lending_mode === 'simplified' && /renewal/i.test(d.loan.purpose ?? '')) ? 'Loan renewal' : 'New loan',
    previous_loan_numbers: d.renewal?.loans?.map((l) => l.loan_number).join(', ') || 'Not applicable',
    previous_loan_balance: d.renewal ? money(d.renewal.total) : money(0),
    net_release_amount: money(d.renewal ? d.renewal.net_release : s.net_proceeds),
    renewal_terms: renewalTermsText(d) || 'Not applicable.',
    cash_advance_terms: cashAdvanceTermsText(d),
  }
}

/** Disclosure statement rows (label, value) — Truth in Lending style. */
export function disclosureRows(d: RenderData): [string, string][] {
  const s = d.summary
  const deducted = s.charges_treatment === 'deducted'
  return [
    ['Principal amount of the loan', money(s.principal)],
    [`Fees and charges (${deducted ? 'deducted from proceeds' : 'added to installments'})`, money(s.total_charges)],
    ['Net proceeds to the Borrower', money(s.net_proceeds)],
    ...(d.renewal?.loans?.length ? [
      [`Less: outstanding balance of previous loan${d.renewal.loans.length > 1 ? 's' : ''} ${d.renewal.loans.map((l) => l.loan_number).join(', ')} (as of ${shortDate(d.renewal.as_of)})`, money(d.renewal.total)],
      ['Net amount released to the Borrower', money(d.renewal.net_release)],
    ] as [string, string][] : []),
    ['Total interest', money(s.total_interest)],
    ['Finance charge (interest + fees and charges)', money(s.finance_charge)],
    ['Total amount payable', money(s.total_repayment)],
    ['Nominal interest rate', interestRateText(s)],
    ['Interest computation method', METHOD_LABEL[s.interest_method] ?? s.interest_method],
    ['Effective interest rate (EIR)', effectiveRateText(s)],
    ...(s.term_months ? [['Repayment period', `${s.term_months} month${Number(s.term_months) === 1 ? '' : 's'}`] as [string, string]] : []),
    ...(isCashAdvance(s) ? [
      ['Repayment', `One payment on ${shortDate(s.first_due_date)} (${toNumber(s.term_days)} days after release)`],
      ['Amount due on the collection date', money(s.total_repayment)],
    ] as [string, string][] : [
      ['Number and frequency of installments', `${s.installment_count} ${FREQUENCY_LABEL[s.repayment_frequency] ?? ''} installments${payDaysText(s)}`],
      ['Regular installment amount', money(s.installment_amount) + (toNumber(s.last_installment_amount) !== toNumber(s.installment_amount) ? ` (final: ${money(s.last_installment_amount)})` : '')],
    ] as [string, string][]),
    ['First / last due date', `${shortDate(s.first_due_date)} / ${shortDate(s.last_due_date)}`],
    ['Late payment charges', penaltyTerms(d.loan)],
  ]
}

/** Replace inline placeholders. Block placeholders are preserved for the layout stage. */
export function fillPlaceholders(body: string, values: Record<string, string>): { text: string; missing: string[] } {
  const missing = new Set<string>()
  const text = body.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (m, key: string) => {
    const k = key.toLowerCase()
    if ((BLOCK_PLACEHOLDERS as readonly string[]).includes(k)) return `{{${k}}}`
    if (k in values) return values[k]
    missing.add(k)
    return m
  })
    // "1 single (one-time) installments" → singular (cash advances and other one-payment loans)
    .replace(/\b1 ([A-Za-z()\- ]{0,30}?)installments\b/g, '1 $1installment')
  return { text, missing: [...missing] }
}

export function parseInline(text: string): Run[] {
  const runs: Run[] = []
  const parts = text.split('**')
  parts.forEach((p, i) => {
    if (p) runs.push({ text: p, bold: i % 2 === 1 })
  })
  return runs.length ? runs : [{ text: '', bold: false }]
}

export function parseTemplate(text: string): Block[] {
  const blocks: Block[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let para: string[] = []
  let list: { ordered: boolean; items: Run[][] } | null = null

  const flushPara = () => {
    if (para.length) {
      blocks.push({ type: 'paragraph', runs: parseInline(para.join(' ').replace(/\s+/g, ' ').trim()) })
      para = []
    }
  }
  const flushList = () => {
    if (list) {
      blocks.push({ type: 'list', ordered: list.ordered, items: list.items })
      list = null
    }
  }

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) {
      flushPara()
      flushList()
      continue
    }
    const block = line.match(/^\{\{\s*(repayment_schedule|disclosure_table|signature_block)\s*\}\}$/i)
    if (block) {
      flushPara(); flushList()
      const k = block[1].toLowerCase()
      blocks.push({ type: k === 'repayment_schedule' ? 'schedule' : k === 'disclosure_table' ? 'disclosure' : 'signatures' })
      continue
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/)
    if (h) {
      flushPara(); flushList()
      blocks.push({ type: 'heading', level: h[1].length as 1 | 2 | 3, runs: parseInline(h[2]) })
      continue
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      flushPara(); flushList()
      blocks.push({ type: 'rule' })
      continue
    }
    const ol = line.match(/^(\d+)[.)]\s+(.*)$/)
    const ul = line.match(/^[-*•]\s+(.*)$/)
    if (ol || ul) {
      flushPara()
      const ordered = !!ol
      if (!list || list.ordered !== ordered) {
        flushList()
        list = { ordered, items: [] }
      }
      list.items.push(parseInline((ol ? ol[2] : ul![1]).trim()))
      continue
    }
    if (list) flushList()
    para.push(line)
  }
  flushPara()
  flushList()
  if (!blocks.some((b) => b.type === 'signatures')) blocks.push({ type: 'signatures' })
  return blocks
}

// ---------------------------------------------------------------------------
// Personal Loan Agreement Form: page 1 is a fixed one-page form (template setting layout = 'personal_form').
// The template body prints on the pages after it.
// ---------------------------------------------------------------------------
export const PERSONAL_FORM_LAYOUT = 'personal_form'

export function isPersonalForm(settings: Record<string, any> | null | undefined): boolean {
  return settings?.layout === PERSONAL_FORM_LAYOUT
}

/** What is written on each line of the form. Lines with several wordings list the longest first; the PDF uses the first that fits. */
export type PersonalFormValues = {
  borrower: string; lender: string; date: string; place: string; amount: string[]; final_date: string; schedule: string[]; collateral: string
}

/** "10 semi-monthly payments of PHP 1,200.00 (every 5th and 20th)" / "One payment of PHP 5,500.00 on January 5, 2027" */
export function repaymentSummary(d: RenderData): string[] {
  const s = d.summary
  if (isCashAdvance(s)) return [`One payment of ${money(s.total_repayment)} on ${longDate(s.first_due_date)}`, `One payment of ${money(s.total_repayment)}`]
  const n = toNumber(s.installment_count)
  const freq = FREQUENCY_LABEL[s.repayment_frequency] ?? String(s.repayment_frequency ?? '')
  if (n === 1) return [`One payment of ${money(s.installment_amount)} on ${longDate(s.first_due_date)}`, `One payment of ${money(s.installment_amount)}`]
  const base = `${n} ${freq} payments of ${money(s.installment_amount)}`
  const last = toNumber(s.last_installment_amount) && toNumber(s.last_installment_amount) !== toNumber(s.installment_amount) ? ` (last: ${money(s.last_installment_amount)})` : ''
  return [...new Set([`${base}${payDaysText(s)}${last}`, `${base}${payDaysText(s)}`, base])]
}

export function personalFormValues(d: RenderData): PersonalFormValues {
  const s = d.summary
  const o = d.organization
  const place = String(d.loan?.loan_place ?? '').trim() || String(o.city ?? '').trim() || orgAddress(o)
  return {
    borrower: d.borrower.full_name,
    lender: o.legal_name || o.name,
    date: longDate(s.release_date || d.agreement.generated_at),
    place,
    amount: [`${money(s.principal)} (${amountInWords(s.principal).toUpperCase()})`, money(s.principal)],
    final_date: longDate(s.last_due_date),
    schedule: repaymentSummary(d),
    collateral: String(d.loan?.collateral ?? '').trim() || 'None',
  }
}

/** Sample data for template previews in the builder. */
export function sampleRenderData(org?: Record<string, any>): RenderData {
  const schedule: ScheduleRow[] = Array.from({ length: 10 }, (_, i) => ({
    installment_no: i + 1,
    due_date: `2026-${String(i + 2).padStart(2, '0')}-15`,
    opening_balance: 50000 - i * 5000,
    principal: 5000,
    interest: 1000,
    charges: 0,
    total: 6000,
    closing_balance: 45000 - i * 5000,
  }))
  return {
    agreement: { id: 'sample', agreement_number: 'LA-2026-000123', version: 1, kind: 'original', generated_at: new Date().toISOString(), required_signers: ['borrower', 'co_maker', 'lender'], signing_order: 'borrower_first' },
    organization: org ?? { name: 'Your Lending Company', address: '123 Rizal Avenue', city: 'Quezon City', province: 'Metro Manila', zip_code: '1100' },
    borrower: { full_name: 'Juan Santos Dela Cruz', address_full: '45 Mabini St., Brgy. San Roque, Marikina City, Metro Manila 1801', id_type: 'PhilSys National ID', id_number: '1234-5678-9012-3456', mobile_number: '+639171234567', email: 'juan@example.com' },
    loan: { loan_number: 'LN-2026-000123', collateral: 'ATM card', loan_place: 'Quezon City', penalty_enabled: true, penalty_type: 'percent_monthly', penalty_rate: 3, penalty_grace_days: 3, allocation_order: ['penalty', 'charges', 'interest', 'principal'] },
    summary: {
      principal: 50000, interest_method: 'flat', interest_rate: 2, rate_period: 'monthly', annual_nominal_rate: 24,
      repayment_frequency: 'monthly', installment_count: 10, installment_amount: 6000, last_installment_amount: 6000,
      total_interest: 10000, processing_fee: 0, total_charges: 0, charges_treatment: 'deducted', net_proceeds: 50000,
      total_repayment: 60000, finance_charge: 10000, first_due_date: '2026-02-15', last_due_date: '2026-11-15', release_date: '2026-01-15',
      eir_monthly_pct: 3.46, effective_annual_rate_pct: 50.54,
    },
    schedule,
    template: { title: 'Loan Agreement', body: '', settings: {} },
    officer: { full_name: 'Maria Santos' },
    co_maker: { full_name: 'Rosa Reyes Dela Cruz', relationship: 'Spouse', mobile_number: '+639181234567', address: '45 Mabini St., Brgy. San Roque, Marikina City' },
  }
}
