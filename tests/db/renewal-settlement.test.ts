// What a renewal deducts for the previous loan (20261220000028_renewal_settlement_balance.sql):
// flat interest in full, diminishing interest only as far as earned, the shortfall, and the records it leaves.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { asService, asUser, createDb, createOrganization, createUser, one, type Db } from './harness'

let db: Db
let owner: string
let org: string

const rpc = async <T = any>(fn: string, args: Record<string, unknown> = {}) => {
  const keys = Object.keys(args)
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`
  return asUser(db, owner, async () => (await one<{ r: T }>(db, sql, keys.map((k) => args[k]))).r)
}
const q = async <T = any>(sql: string, params: unknown[] = []) => asUser(db, owner, async () => (await db.query<T>(sql, params)).rows)
const svc = async <T = any>(sql: string, params: unknown[] = []) => asService(db, async () => (await one<{ r: T }>(db, sql, params)).r)
const n = (v: unknown) => Math.round(Number(v) * 100) / 100
const daysAgo = async (d: number) => (await q(`select (public.lf_today() - $1::int)::text d`, [d]))[0].d as string

async function signAll(loan: string, confirm: boolean) {
  const data = await rpc<any>('agreement_begin', { p_loan_id: loan })
  const id = data.agreement.id as string
  await asService(db, () => db.query(`select public.agreement_complete($1, $2, 'h0', '{}'::jsonb, 3, '{}'::jsonb, 'body')`, [id, `${org}/${id}/u.pdf`]))
  if (confirm) await rpc('confirm_simplified_loan', { p_loan_id: loan, p_agreement_id: id })
  for (const role of ['borrower', 'lender']) {
    await svc(`select public.signature_commit($1::jsonb) as r`, [JSON.stringify({ agreement_id: id, signer_role: role, signer_name: role,
      image_path: `${id}/${role}.png`, image_hash: 'h' + role, consent_text: 'ok',
      ...(role === 'lender' ? { signer_user_id: owner } : { verification_method: 'in_person', witnessed_by: owner }) })])
  }
  await svc(`select public.agreement_set_pdf($1, 'final.pdf', 'hf', 2) as r`, [id])
  return { id, data }
}
let bn = 0
const borrower = async () => {
  bn++
  return (await q(`insert into public.borrowers (first_name, last_name, date_of_birth, mobile_number) values ($1, 'Renew', '1990-01-01', $2) returning id`,
    [`B${bn}`, `091812345${String(bn).padStart(2, '0')}`]))[0].id as string
}
/** 10,000 at 4% a month for 10 months, released `ago` days before today */
async function oldLoan(b: string, method: 'flat' | 'diminishing', ago: number, extra: Record<string, unknown> = {}) {
  await asService(db, () => db.query(`update public.organizations set lending_mode = 'complete' where id = $1`, [org]))
  const c = await rpc<any>('create_loan', { p: JSON.stringify({ borrower_id: b, principal: 10000, interest_method: method, interest_rate: 4, rate_period: 'monthly',
    repayment_frequency: 'monthly', term_count: 10, release_date: await daysAgo(ago), processing_fee_type: 'none', penalty_enabled: false, submit: true, ...extra }) })
  await rpc('approve_loan', { p_loan_id: c.id })
  await signAll(c.id, false)
  await rpc('release_loan', { p_loan_id: c.id, p: JSON.stringify({ release_date: await daysAgo(ago) }) })
  await asService(db, () => db.query(`update public.organizations set lending_mode = 'simplified' where id = $1`, [org]))
  return c.id as string
}
const pay = async (loan: string, amount: number, ago: number) => rpc<any>('record_payment', { p: JSON.stringify({ loan_id: loan, amount,
  payment_date: await daysAgo(ago), method: 'cash', idempotency_key: randomUUID() }) })
const renew = (b: string, loans: string[], principal: number) => ({ p: JSON.stringify({ save_as_draft: true, transaction_type: 'renewal', borrower_id: b,
  principal, term_months: 5, renew_loan_ids: loans }) })
const loanRow = async (id: string) => (await q(`select * from public.loans where id = $1`, [id]))[0]

beforeAll(async () => {
  db = await createDb()
  owner = await createUser(db, 'owner@renew.ph', 'Owner')
  org = await createOrganization(db, owner, { name: 'Renewal Lending' })
  await rpc('update_settings', { p_section: 'simplified', p_values: JSON.stringify({ allow_multiple_loans: true, max_active_loans: 10 }) })
}, 60000)

describe('flat loan: 10,000 + 4,000 interest, 2,800 paid', () => {
  let b: string
  let loan: string
  let other: string
  let renewal: string
  beforeAll(async () => {
    b = await borrower()
    loan = await oldLoan(b, 'flat', 65)
    other = await oldLoan(b, 'flat', 65, { principal: 5000 })
    await pay(loan, 1400, 35)
    await pay(loan, 1400, 4)
  })

  it('settles the remaining 11,200 and reports a shortfall of 1,200 on a 10,000 renewal', async () => {
    const l = await loanRow(loan)
    expect([n(l.total_interest), n(l.total_repayment), n(l.total_paid), n(l.total_outstanding)]).toEqual([4000, 14000, 2800, 11200])
    const pv = await rpc<any>('preview_simplified_loan', renew(b, [loan], 10000))
    const r = pv.renewal
    expect([n(r.principal), n(r.interest), n(r.charges), n(r.penalties), n(r.total)]).toEqual([8000, 3200, 0, 0, 11200])
    expect(r.loans[0]).toMatchObject({ interest_basis: 'contract', interest_method: 'flat' })
    expect([n(pv.net_release), n(pv.shortfall)]).toEqual([-1200, 1200])
    await expect(rpc('create_simplified_loan', renew(b, [loan], 10000))).rejects.toThrow(/short by PHP 1,200\.00.*needs PHP 11,200\.00/)
    expect(await q(`select 1 from public.loan_renewals where old_loan_id = $1`, [loan])).toHaveLength(0)
  })

  it('allows a renewal that covers it exactly, with nothing to release', async () => {
    const r = await rpc<any>('create_simplified_loan', renew(b, [loan], 11200))
    expect([n(r.renewal_deduction), n(r.net_release)]).toEqual([11200, 0])
    expect(Object.values(r.settlement).map(n).sort()).toEqual([0, 11200, 3200, 8000].sort())
    // lowering it afterwards is refused too
    await expect(rpc('update_simplified_loan', { p_loan_id: r.id, p: JSON.stringify({ transaction_type: 'renewal', principal: 11199, term_months: 5, renew_loan_ids: [loan] }) }))
      .rejects.toThrow(/short by PHP 1\.00/)
    await rpc('discard_loan_draft', { p_loan_id: r.id })
  })

  it('leaves the old loan untouched until the release, then settles it in full and releases the difference', async () => {
    const r = await rpc<any>('create_simplified_loan', renew(b, [loan], 15000))
    renewal = r.id
    expect(n(r.net_release)).toBe(3800)
    const { data } = await signAll(renewal, true)
    expect(n(data.renewal.total)).toBe(11200)
    expect((await loanRow(loan)).status).toBe('active')
    expect(n((await loanRow(loan)).total_outstanding)).toBe(11200)

    const signed = await q(`select id, status, signed_pdf_path, signed_pdf_hash from public.loan_agreements where loan_id = $1`, [loan])
    const history = await q(`select id, amount, status, payment_date, principal_applied, interest_applied from public.loan_payments where loan_id = $1 order by created_at`, [loan])
    const ledger = await q(`select entry_no, amount, balance_total from public.financial_ledger where loan_id = $1 order by entry_no`, [loan])
    const otherBefore = await loanRow(other)
    const otherInst = await q(`select * from public.loan_installments where loan_id = $1 order by installment_no`, [other])
    const cashBefore = await rpc<any>('collections_summary')

    const rel = await rpc<any>('release_loan', { p_loan_id: renewal, p: JSON.stringify({ method: 'cash' }) })
    expect([n(rel.renewal_deduction), n(rel.net_release), rel.settled_loans]).toEqual([11200, 3800, 1])
    const old = await loanRow(loan)
    expect([old.status, n(old.total_outstanding), n(old.interest_waived), n(old.interest_paid), n(old.principal_paid)]).toEqual(['completed', 0, 0, 4000, 10000])

    // a renewal transaction, not a cash collection
    const p = (await q(`select * from public.loan_payments where loan_id = $1 and method = 'renewal'`, [loan]))
    expect(p).toHaveLength(1)
    expect([n(p[0].amount), n(p[0].principal_applied), n(p[0].interest_applied), p[0].payment_type]).toEqual([11200, 8000, 3200, 'settlement'])
    expect((await q(`select entry_type from public.financial_ledger where payment_id = $1`, [p[0].id])).map((x: any) => x.entry_type)).toEqual(['renewal_settlement'])
    const cash = await rpc<any>('collections_summary')
    expect([n(cash.collected_today), n(cash.collected_month), cash.count_today]).toEqual([n(cashBefore.collected_today), n(cashBefore.collected_month), cashBefore.count_today])

    // nothing earlier changed: payments, ledger, the signed agreement, the borrower's other loan
    const after = await q(`select id, amount, status, payment_date, principal_applied, interest_applied from public.loan_payments where loan_id = $1 order by created_at`, [loan])
    expect(after.slice(0, 2)).toEqual(history)
    expect((await q(`select entry_no, amount, balance_total from public.financial_ledger where loan_id = $1 order by entry_no`, [loan])).slice(0, ledger.length)).toEqual(ledger)
    expect(await q(`select id, status, signed_pdf_path, signed_pdf_hash from public.loan_agreements where loan_id = $1`, [loan])).toEqual(signed)
    expect(await loanRow(other)).toEqual(otherBefore)
    expect(await q(`select * from public.loan_installments where loan_id = $1 order by installment_no`, [other])).toEqual(otherInst)
  })

  it('reports only the cash that moved', async () => {
    const today = await daysAgo(0)
    const day = (await rpc<any>('get_report', { p_report: 'daily_cash', p_from: today, p_to: today })).rows[0]
    expect([n(day.collected), n(day.released), n(day.net), Number(day.payments)]).toEqual([0, 3800, -3800, 0])
    const list = (await rpc<any>('get_report', { p_report: 'total_collections', p_from: today, p_to: today })).rows
    expect(list).toHaveLength(0)
    const d = await rpc<any>('dashboard_summary', { p_from: today, p_to: today })
    expect([n(d.collections.total), n(d.collections.interest), n(d.renewals_settled.total), d.renewals_settled.count]).toEqual([0, 0, 11200, 1])
    const receipt = (await rpc<any>('get_release_receipt', { p_loan_id: renewal })).data
    expect([n(receipt.principal), n(receipt.renewal_deduction), n(receipt.cash_released)]).toEqual([15000, 11200, 3800])
  })
})

describe('diminishing loan', () => {
  it('settles the principal and only the interest earned so far, whatever was paid', async () => {
    const b = await borrower()
    const loan = await oldLoan(b, 'diminishing', 65)
    const inst = await q(`select installment_no, due_date::text d, (principal_due + interest_due)::numeric total, interest_due::numeric i from public.loan_installments where loan_id = $1 order by 1`, [loan])
    await pay(loan, n(inst[0].total), 34)
    await pay(loan, n(inst[1].total), 3)
    const l = await loanRow(loan)
    // the current period's share by days; every later period is unearned
    const share = (await q(`select round($1::numeric * greatest(public.lf_today() - $2::date, 0) / ($3::date - $2::date), 2) s`, [inst[2].i, inst[1].d, inst[2].d]))[0].s
    const pv = await rpc<any>('preview_simplified_loan', renew(b, [loan], 9000))
    expect(pv.renewal.loans[0].interest_basis).toBe('earned')
    expect(n(pv.renewal.principal)).toBe(n(l.outstanding_principal))
    expect(n(pv.renewal.interest)).toBe(n(share))
    expect(n(pv.renewal.loans[0].interest_rebate)).toBe(n(n(l.outstanding_interest) - n(share)))
    expect(n(pv.renewal.total)).toBeLessThan(n(l.total_outstanding))

    const r = await rpc<any>('create_simplified_loan', renew(b, [loan], 9000))
    await signAll(r.id, true)
    await rpc('release_loan', { p_loan_id: r.id, p: JSON.stringify({ method: 'cash' }) })
    const done = await loanRow(loan)
    expect([done.status, n(done.total_outstanding), n(done.interest_waived)]).toEqual(['completed', 0, n(n(l.outstanding_interest) - n(share))])
  })

  it('includes overdue interest in full', async () => {
    const b = await borrower()
    const loan = await oldLoan(b, 'diminishing', 65) // nothing paid: two installments overdue
    const due = (await q(`select sum(interest_due)::numeric s from public.loan_installments where loan_id = $1 and due_date <= public.lf_today()`, [loan]))[0].s
    const pv = await rpc<any>('preview_simplified_loan', renew(b, [loan], 15000))
    expect(n(pv.renewal.principal)).toBe(10000)
    expect(n(pv.renewal.interest)).toBeGreaterThanOrEqual(n(due))
    expect(n(pv.renewal.interest)).toBeLessThan(n((await loanRow(loan)).total_interest))
  })
})

describe('what can change before the release', () => {
  const PENALTY = { penalty_enabled: true, penalty_type: 'percent_monthly', penalty_rate: 3, penalty_grace_days: 3 }

  it('adds charges and late penalties to the settlement balance', async () => {
    const b = await borrower()
    const loan = await oldLoan(b, 'flat', 65, { ...PENALTY, other_charges: 500, charges_treatment: 'added' })
    const pv = await rpc<any>('preview_simplified_loan', renew(b, [loan], 20000))
    const pen = n((await q(`select sum(public.get_projected_penalty(id, public.lf_today())) s from public.loan_installments where loan_id = $1 and due_date < public.lf_today()`, [loan]))[0].s)
    expect(pen).toBeGreaterThan(0)
    expect([n(pv.renewal.principal), n(pv.renewal.interest), n(pv.renewal.charges), n(pv.renewal.penalties)]).toEqual([10000, 4000, 500, pen])
    expect(n(pv.renewal.total)).toBe(n(14500 + pen))
    expect(n(pv.net_release)).toBe(n(20000 - 14500 - pen))
  })

  it('counts a payment recorded after the renewal was signed', async () => {
    const b = await borrower()
    const loan = await oldLoan(b, 'flat', 65)
    const r = await rpc<any>('create_simplified_loan', renew(b, [loan], 15000))
    expect(n(r.renewal_deduction)).toBe(14000)
    await signAll(r.id, true)
    await pay(loan, 1400, 0)
    const rel = await rpc<any>('release_loan', { p_loan_id: r.id, p: JSON.stringify({ method: 'cash' }) })
    expect([n(rel.renewal_deduction), n(rel.net_release)]).toEqual([12600, 2400])
  })

  it('refuses a release that no longer covers the balance, and changes nothing', async () => {
    const b = await borrower()
    const loan = await oldLoan(b, 'flat', 65)
    const p = await pay(loan, 1400, 0)
    const r = await rpc<any>('create_simplified_loan', renew(b, [loan], 12600)) // exactly what is left
    await signAll(r.id, true)
    await rpc('reverse_payment', { p_payment_id: p.payment_id, p_reason: 'wrong borrower' })
    await expect(rpc('release_loan', { p_loan_id: r.id, p: JSON.stringify({ method: 'cash' }) })).rejects.toThrow(/short by PHP 1,400\.00/)
    const l = await loanRow(loan)
    expect([l.status, n(l.total_outstanding)]).toEqual(['active', 14000])
    expect((await loanRow(r.id)).status).toBe('ready_for_release')
    expect(await q(`select 1 from public.loan_payments where loan_id = $1 and method = 'renewal'`, [loan])).toHaveLength(0)
    expect((await q(`select status from public.loan_renewals where new_loan_id = $1`, [r.id]))[0].status).toBe('pending')
  })

  it('settles several selected loans together and leaves the rest', async () => {
    const b = await borrower()
    const [x, y, z] = [await oldLoan(b, 'flat', 65), await oldLoan(b, 'diminishing', 65), await oldLoan(b, 'flat', 65)]
    const pv = await rpc<any>('preview_simplified_loan', renew(b, [x, y], 30000))
    expect(pv.renewal.loans.map((l: any) => l.interest_basis).sort()).toEqual(['contract', 'earned'])
    expect(n(pv.renewal.total)).toBe(n(pv.renewal.loans.reduce((a: number, l: any) => a + Number(l.payoff), 0)))
    const r = await rpc<any>('create_simplified_loan', renew(b, [x, y], 30000))
    await signAll(r.id, true)
    expect((await rpc<any>('release_loan', { p_loan_id: r.id, p: JSON.stringify({ method: 'cash' }) })).settled_loans).toBe(2)
    expect([(await loanRow(x)).status, (await loanRow(y)).status, (await loanRow(z)).status]).toEqual(['completed', 'completed', 'active'])
    expect(n((await loanRow(z)).total_outstanding)).toBe(14000)
  })

  it('does not change an early settlement paid in cash', async () => {
    const b = await borrower()
    const loan = await oldLoan(b, 'flat', 65)
    const s = await rpc<any>('get_settlement_quote', { p_loan_id: loan })
    expect(s.interest_basis).toBe('earned')
    expect(n(s.total)).toBeLessThan(14000)
    const r = await rpc<any>('record_payment', { p: JSON.stringify({ loan_id: loan, amount: n(s.total), payment_type: 'settlement', method: 'cash', idempotency_key: randomUUID() }) })
    expect(n(r.total_outstanding)).toBe(0)
  })
})
