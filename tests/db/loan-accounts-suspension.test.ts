// Loan account names and borrower suspension (20261221000030_loan_accounts_suspension.sql)
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { asService, asUser, createDb, createOrganization, createUser, one, type Db } from './harness'

let db: Db
let owner: string
let collector: string
let org: string
let admin: string

const rpc = async <T = any>(user: string | null, fn: string, args: Record<string, unknown> = {}) => {
  const keys = Object.keys(args)
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`
  return asUser(db, user, async () => (await one<{ r: T }>(db, sql, keys.map((k) => args[k]))).r)
}
const q = async <T = any>(user: string | null, sql: string, params: unknown[] = []) =>
  asUser(db, user, async () => (await db.query<T>(sql, params)).rows)
const svc = (sql: string, params: unknown[] = []) => asService(db, () => one<any>(db, sql, params))
const today = async () => (await q(owner, `select public.lf_today()::text d`))[0].d as string
const plusDays = async (n: number) => (await q(owner, `select (public.lf_today() + $1::int)::text d`, [n]))[0].d as string

async function signFully(loan: string) {
  const data = await rpc<any>(owner, 'agreement_begin', { p_loan_id: loan })
  const id = data.agreement.id
  await svc(`select public.agreement_complete($1, $2, 'h', '{}'::jsonb, 3, '{}'::jsonb, 'body')`, [id, `${org}/${id}/u.pdf`])
  for (const role of data.agreement.required_signers) {
    await svc(`select public.signature_commit($1::jsonb)`, [JSON.stringify({
      agreement_id: id, signer_role: role, signer_name: 'X', signer_user_id: owner,
      verification_method: role === 'borrower' ? 'in_person' : 'none', witnessed_by: owner, image_path: 'x', image_hash: 'y', consent_text: 'ok',
    })])
  }
  await svc(`select public.agreement_set_pdf($1, 'f.pdf', 'hf', $2)`, [id, data.agreement.required_signers.length])
  return id as string
}

let bn = 0
async function borrower(name = 'Account') {
  bn++
  const r = await q(owner, `insert into public.borrowers (first_name, last_name, date_of_birth, mobile_number)
    values ($1, $2, '1990-01-01', $3) returning id`, [`B${bn}`, name, `091712345${String(bn).padStart(2, '0')}`])
  return r[0].id as string
}
async function readyLoan(b: string, p: Record<string, unknown> = {}) {
  const c = await rpc<any>(owner, 'create_loan', { p: JSON.stringify({
    borrower_id: b, principal: 6000, interest_method: 'flat', interest_rate: 2, rate_period: 'monthly',
    repayment_frequency: 'monthly', term_count: 3, release_date: await today(), processing_fee_type: 'none', penalty_enabled: false,
    collector_id: collector, submit: true, ...p,
  }) })
  await rpc(owner, 'approve_loan', { p_loan_id: c.id })
  await signFully(c.id)
  return c.id as string
}
const release = (loan: string) => rpc(owner, 'release_loan', { p_loan_id: loan, p: JSON.stringify({ release_date: '' , method: 'cash' }) })
async function activeLoan(b: string, p: Record<string, unknown> = {}) {
  const id = await readyLoan(b, p)
  await release(id)
  return id
}
const mode = (m: 'simplified' | 'complete') => rpc(admin, 'platform_set_lending_mode', { p_org: org, p_mode: m })
async function cashAdvance(b: string) {
  await mode('simplified')
  try { return await simplifiedCashAdvance(b) } finally { await mode('complete') }
}
async function simplifiedCashAdvance(b: string) {
  const r = await rpc<any>(owner, 'create_simplified_loan', { p: JSON.stringify({
    save_as_draft: true, idempotency_key: randomUUID(), transaction_type: 'additional', borrower_id: b, loan_type: 'cash_advance',
    principal: 3000, collection_date: await plusDays(15), interest_rate: 5, include_co_maker: false }) })
  const data = await rpc<any>(owner, 'agreement_begin', { p_loan_id: r.id })
  const id = data.agreement.id
  await svc(`select public.agreement_complete($1, $2, 'h', '{}'::jsonb, 3, '{}'::jsonb, 'body')`, [id, `${org}/${id}/u.pdf`])
  await rpc(owner, 'confirm_simplified_loan', { p_loan_id: r.id, p_agreement_id: id })
  let n = 0
  for (const role of data.agreement.required_signers as string[]) {
    await svc(`select public.signature_commit($1::jsonb)`, [JSON.stringify({
      agreement_id: id, signer_role: role, signer_name: role, image_path: `${org}/${id}/${role}.png`, image_hash: 'h' + role, consent_text: 'ok',
      ...(role === 'lender' ? { signer_user_id: owner } : { verification_method: 'in_person', witnessed_by: owner }) })])
    n++
    await svc(`select public.agreement_set_pdf($1, $2, $3, $4)`, [id, `p${n}.pdf`, `h${n}`, n])
  }
  await rpc(owner, 'release_loan', { p_loan_id: r.id, p: JSON.stringify({ method: 'cash' }) })
  return r.id as string
}
const loanRow = async (id: string) => (await q(owner, `select type_seq, loan_label, borrower_suspended, total_outstanding::numeric t from public.v_loans where id = $1`, [id]))[0]
const pay = (loan: string, amount: number) => rpc<any>(owner, 'record_payment', { p: JSON.stringify({
  loan_id: loan, amount, payment_date: undefined, method: 'cash', idempotency_key: randomUUID() }) })

beforeAll(async () => {
  db = await createDb()
  owner = await createUser(db, 'owner@accounts.ph', 'Accounts Owner')
  org = await createOrganization(db, owner, { name: 'Accounts Lending' })
  collector = await createUser(db, 'collector@accounts.ph', 'Cora Collector', { organization_id: org, role: 'collector' })
  admin = await createUser(db, 'root@accounts.ph', 'Platform Admin')
  await asService(db, () => db.query('select public.lf_grant_platform_admin($1)', [admin]))
  await rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ allow_multiple_loans: true, max_active_loans: 5 }) })
}, 60000)

describe('loan account names', () => {
  it('numbers regular loans and cash advances separately, in release order, and only once released', async () => {
    expect((await one<{ a: string; b: string; c: string }>(db,
      `select public.lf_loan_label('installment', 2) a, public.lf_loan_label('cash_advance', 1) b, public.lf_loan_label('installment', null) c`)))
      .toEqual({ a: 'Regular Loan #2', b: 'Cash Advance #1 (CA)', c: 'Regular Loan' })

    const b = await borrower()
    const first = await activeLoan(b)
    // a draft that is cancelled never takes a number
    const dropped = await readyLoan(b)
    expect(await loanRow(dropped)).toMatchObject({ type_seq: null, loan_label: 'Regular Loan' })
    await rpc(owner, 'cancel_loan', { p_loan_id: dropped, p_reason: 'Changed mind' })
    const ca = await cashAdvance(b)
    const second = await activeLoan(b)
    expect(await loanRow(first)).toMatchObject({ type_seq: 1, loan_label: 'Regular Loan #1' })
    expect(await loanRow(second)).toMatchObject({ type_seq: 2, loan_label: 'Regular Loan #2' })
    expect(await loanRow(ca)).toMatchObject({ type_seq: 1, loan_label: 'Cash Advance #1 (CA)' })
    expect(await loanRow(dropped)).toMatchObject({ type_seq: null })

    // another borrower starts again at #1
    const other = await activeLoan(await borrower())
    expect((await loanRow(other)).loan_label).toBe('Regular Loan #1')

    // the number never changes, whoever tries
    await svc(`update public.loans set type_seq = 9 where id = $1`, [first])
    expect((await loanRow(first)).type_seq).toBe(1)
    const inst = (await q(owner, `select loan_label, loan_type, type_seq from public.v_installments where loan_id = $1 limit 1`, [ca]))[0]
    expect(inst).toEqual({ loan_label: 'Cash Advance #1 (CA)', loan_type: 'cash_advance', type_seq: 1 })
  })

  it('is on payment, collection and release receipts', async () => {
    const b = await borrower()
    const l1 = await activeLoan(b)
    const ca = await cashAdvance(b)
    const p = await pay(l1, 500)
    const receipt = (await q(owner, `select data from public.payment_receipts where payment_id = $1`, [p.payment_id]))[0].data
    expect(receipt).toMatchObject({ loan_label: 'Regular Loan #1', type_seq: 1, loan_type: 'installment' })

    const quote = await rpc<any>(owner, 'get_collection_quote', { p_borrower_id: b })
    expect(quote.loans.map((x: any) => x.label)).toEqual(['Regular Loan #1', 'Cash Advance #1 (CA)'])
    const c = await rpc<any>(owner, 'record_collection', { p: JSON.stringify({
      idempotency_key: randomUUID(), method: 'cash', items: [{ loan_id: l1, amount: 100 }, { loan_id: ca, amount: 100 }] }) })
    const data = (await q(owner, `select data from public.payment_collections where id = $1`, [c.collection_id]))[0].data
    expect(data.lines.map((x: any) => x.label)).toEqual(['Regular Loan #1', 'Cash Advance #1 (CA)'])

    const rr = await rpc<any>(owner, 'get_release_receipt', { p_loan_id: ca })
    expect(rr.data).toMatchObject({ loan_label: 'Cash Advance #1 (CA)', type_seq: 1 })

    const status = await rpc<any>(owner, 'simplified_borrower_status', { p_borrower_id: b })
    expect(status.open_loans.map((x: any) => x.loan_label).sort()).toEqual(['Cash Advance #1 (CA)', 'Regular Loan #1'])
    expect(status.history.every((h: any) => typeof h.loan_label === 'string')).toBe(true)
  })
})

describe('borrower suspension', () => {
  let b: string
  let loan: string
  let pending: string

  it('needs a reason and the right permission, and only goes through the function', async () => {
    b = await borrower('Suspend')
    loan = await activeLoan(b)
    pending = await readyLoan(b)
    await expect(rpc(owner, 'set_borrower_suspension', { p_borrower_id: b, p_suspend: true, p_reason: ' ' })).rejects.toThrow(/reason/)
    await expect(rpc(collector, 'set_borrower_suspension', { p_borrower_id: b, p_suspend: true, p_reason: 'Stopped paying' }))
      .rejects.toThrow(/permission/)
    await expect(q(owner, `update public.borrowers set suspended_at = now() where id = $1`, [b])).rejects.toThrow(/Suspend or Reactivate/)
    await expect(rpc(owner, 'set_borrower_suspension', { p_borrower_id: b, p_suspend: false })).rejects.toThrow(/not suspended/)
  })

  it('keeps every balance and record, and still accepts payments', async () => {
    const before = await rpc<any>(owner, 'dashboard_summary')
    const owed = Number((await loanRow(loan)).t)
    const r = await rpc<any>(owner, 'set_borrower_suspension', { p_borrower_id: b, p_suspend: true, p_reason: 'Moved away, not answering' })
    expect(r).toMatchObject({ suspended: true, suspension_reason: 'Moved away, not answering' })
    expect(await loanRow(loan)).toMatchObject({ borrower_suspended: true })
    expect(Number((await loanRow(loan)).t)).toBe(owed)
    await expect(rpc(owner, 'set_borrower_suspension', { p_borrower_id: b, p_suspend: true, p_reason: 'again' })).rejects.toThrow(/already/)

    // a repayment is recorded as usual and reduces the debt
    await pay(loan, 1000)
    expect(Number((await loanRow(loan)).t)).toBe(owed - 1000)

    // left out of the active figures, shown in their own summary
    const d = await rpc<any>(owner, 'dashboard_summary')
    expect(Number(d.financial.remaining_receivables)).toBeCloseTo(Number(before.financial.remaining_receivables) - owed, 2)
    expect(d.suspended).toMatchObject({ borrowers: 1, loans: 1 })
    expect(Number(d.suspended.outstanding)).toBe(owed - 1000)
    expect(d.operational.active_loans).toBe(before.operational.active_loans - 1)
    expect(d.operational.suspended_borrowers).toBe(1)
    expect(d.upcoming_payments.some((u: any) => u.loan_id === loan)).toBe(false)
    // the payment of a suspended borrower is still money collected
    expect(Number(d.collected_today.amount)).toBeGreaterThanOrEqual(1000)

    const cs = await rpc<any>(owner, 'collections_summary')
    expect(Number(cs.suspended_outstanding)).toBe(owed - 1000)
    const s = await rpc<any>(owner, 'suspended_borrowers_summary')
    expect(s.borrowers).toBe(1)
    expect(s.rows[0]).toMatchObject({ borrower_id: b, suspension_reason: 'Moved away, not answering', suspended_by: 'Accounts Owner', loans: 1 })
    expect(Number(s.outstanding)).toBe(owed - 1000)
    // the collector can still see the borrower's loans to take a payment
    expect((await q(collector, `select id from public.v_loans where id = $1`, [loan]))).toHaveLength(1)
    const audit = await q(owner, `select action, new_data->>'reason' reason from public.audit_logs where record_id = $1 and action = 'borrower_suspended'`, [b])
    expect(audit).toEqual([{ action: 'borrower_suspended', reason: 'Moved away, not answering' }])
  })

  it('blocks new loans, cash advances, renewals and releases', async () => {
    await expect(readyLoan(b)).rejects.toThrow(/BORROWER_SUSPENDED/)
    await expect(cashAdvance(b)).rejects.toThrow(/BORROWER_SUSPENDED/)
    await mode('simplified')
    await expect(rpc(owner, 'create_simplified_loan', { p: JSON.stringify({
      save_as_draft: true, idempotency_key: randomUUID(), transaction_type: 'renewal', borrower_id: b, renew_loan_ids: [loan],
      principal: 20000, term_months: 3, interest_rate: 3 }) })).rejects.toThrow(/BORROWER_SUSPENDED/)
    await mode('complete')
    // a loan that was ready before the suspension is not released
    await expect(release(pending)).rejects.toThrow(/BORROWER_SUSPENDED/)
    expect((await q(owner, `select status from public.loans where id = $1`, [pending]))[0].status).toBe('ready_for_release')
  })

  it('reactivating puts the borrower back in every figure', async () => {
    const r = await rpc<any>(owner, 'set_borrower_suspension', { p_borrower_id: b, p_suspend: false, p_reason: 'Paid arrears' })
    expect(r).toMatchObject({ suspended: false, suspension_reason: null })
    const d = await rpc<any>(owner, 'dashboard_summary')
    expect(d.suspended.borrowers).toBe(0)
    expect(Number(d.suspended.outstanding)).toBe(0)
    expect(await loanRow(loan)).toMatchObject({ borrower_suspended: false })
    await release(pending)
    expect(await loanRow(pending)).toMatchObject({ loan_label: 'Regular Loan #2' })
    const audit = await q(owner, `select action from public.audit_logs where record_id = $1 and action like 'borrower_%' order by id`, [b])
    expect(audit.map((a: any) => a.action)).toEqual(['borrower_suspended', 'borrower_reactivated'])
  })

})
