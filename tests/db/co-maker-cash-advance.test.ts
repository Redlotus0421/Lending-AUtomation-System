// Optional co-maker, Cash Advance loans and per-loan interest rates (Simplified Lending).
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { asService, asUser, createDb, createOrganization, createUser, one, type Db } from './harness'

let db: Db
let owner: string
let org: string
let solo: string // borrower without a co-maker
let withCo: string // borrower with a co-maker on file
let ca: string

const rpc = async <T = any>(user: string | null, fn: string, args: Record<string, unknown> = {}) => {
  const keys = Object.keys(args)
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`
  return asUser(db, user, async () => (await one<{ r: T }>(db, sql, keys.map((k) => args[k]))).r)
}
const q = async <T = any>(user: string | null, sql: string, params: unknown[] = []) =>
  asUser(db, user, async () => (await db.query<T>(sql, params)).rows)
const svc = async <T = any>(sql: string, params: unknown[] = []) => asService(db, async () => (await one<{ r: T }>(db, sql, params)).r)
const create = (p: Record<string, unknown>) => rpc<any>(owner, 'create_simplified_loan', { p: JSON.stringify({ save_as_draft: true, idempotency_key: randomUUID(), ...p }) })
const today = async () => (await q(owner, `select public.lf_today() as d`))[0].d as string
const plusDays = async (n: number) => (await q(owner, `select (public.lf_today() + $1::int)::text as d`, [n]))[0].d as string

async function generate(loan: string) {
  const data = await rpc<any>(owner, 'agreement_begin', { p_loan_id: loan })
  const id = data.agreement.id as string
  await asService(db, () => db.query(`select public.agreement_complete($1, $2, 'h0', '{}'::jsonb, 3, '{}'::jsonb, 'body')`, [id, `${org}/${id}/u.pdf`]))
  return { id, data }
}
const sign = (agreement: string, role: string) =>
  svc<any>(`select public.signature_commit($1::jsonb) as r`, [JSON.stringify({
    agreement_id: agreement, signer_role: role, signer_name: role, image_path: `${org}/${agreement}/${role}.png`, image_hash: 'h' + role,
    consent_text: 'I agree', ...(role === 'lender' ? { signer_user_id: owner } : { verification_method: 'in_person', witnessed_by: owner }) })])

/** confirm + every required party signs + release */
async function signAndRelease(loan: string) {
  const { id, data } = await generate(loan)
  await rpc(owner, 'confirm_simplified_loan', { p_loan_id: loan, p_agreement_id: id })
  const roles = data.agreement.required_signers as string[]
  let n = 0
  for (const role of ['borrower', 'co_maker', 'lender'].filter((r) => roles.includes(r))) {
    await sign(id, role)
    n++
    await svc(`select public.agreement_set_pdf($1, $2, $3, $4) as r`, [id, `p${n}.pdf`, `h${n}`, n])
  }
  await rpc(owner, 'release_loan', { p_loan_id: loan, p: JSON.stringify({ method: 'cash' }) })
  return { id, data }
}

beforeAll(async () => {
  db = await createDb()
  owner = await createUser(db, 'owner@ca.ph', 'Maria Santos')
  const admin = await createUser(db, 'root@lendflow.ph', 'Platform Admin')
  await asService(db, () => db.query('select public.lf_grant_platform_admin($1)', [admin]))
  org = await createOrganization(db, owner, { name: 'CA Lending', city: 'Davao' })
  await rpc(admin, 'platform_set_lending_mode', { p_org: org, p_mode: 'simplified' })
  await rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ allow_multiple_loans: true, max_active_loans: 5 }) })
  solo = (await q(owner, `insert into public.borrowers (first_name, last_name, mobile_number) values ('Solo', 'Borrower', '09171112222') returning id`))[0].id
  withCo = (await q(owner, `insert into public.borrowers (first_name, last_name, mobile_number) values ('Ana', 'Cruz', '09173334444') returning id`))[0].id
  await q(owner, `insert into public.guarantors (borrower_id, full_name, relationship, mobile_number) values ($1, 'Ben Cruz', 'Spouse', '09175556666')`, [withCo])
})

describe('optional co-maker', () => {
  it('completes a loan for a borrower without a co-maker', async () => {
    const r = await create({ transaction_type: 'new', borrower_id: solo, principal: 10000, term_months: 3 })
    const { data } = await signAndRelease(r.id)
    expect(data.agreement.required_signers).toEqual(['borrower', 'lender'])
    expect(data.co_maker).toBeNull()
    expect((await q(owner, `select status from public.loans where id = $1`, [r.id]))[0].status).toBe('active')
  })

  it('leaves out a co-maker on file when the loan is made without one, and can add it back before signing', async () => {
    const r = await create({ transaction_type: 'new', borrower_id: withCo, principal: 8000, term_months: 2, include_co_maker: false })
    expect(r.include_co_maker).toBe(false)
    let g = await generate(r.id)
    expect(g.data.agreement.required_signers).toEqual(['borrower', 'lender'])
    expect(g.data.co_maker).toBeNull()
    // switching it back on regenerates the terms; the new agreement asks for the co-maker
    const u = await rpc<any>(owner, 'update_simplified_loan', { p_loan_id: r.id, p: JSON.stringify({ transaction_type: 'new', principal: 8000, term_months: 2, include_co_maker: true }) })
    expect(u.include_co_maker).toBe(true)
    g = await generate(r.id)
    expect(g.data.agreement.required_signers).toEqual(['borrower', 'co_maker', 'lender'])
    expect(g.data.co_maker.full_name).toBe('Ben Cruz')
    const st = await rpc<any>(owner, 'get_simplified_draft', { p_loan_id: r.id })
    expect(st.include_co_maker).toBe(true)
  })
})

describe('cash advance', () => {
  it('computes one payment on the collection date: amount + amount × rate', async () => {
    const due = await plusDays(15)
    const pv = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify({ transaction_type: 'new', borrower_id: solo, loan_type: 'cash_advance', principal: 5000, collection_date: due }) })
    // default cash advance rate 5% for the advance
    expect(Number(pv.summary.interest_rate)).toBe(5)
    expect(Number(pv.summary.total_interest)).toBe(250)
    expect(Number(pv.summary.total_repayment)).toBe(5250)
    expect(pv.summary.installment_count).toBe(1)
    expect(pv.summary.term_days).toBe(15)
    expect(pv.summary.loan_type).toBe('cash_advance')
    expect(pv.summary.duration_label).toMatch(/^15 days \(one payment on /)
    expect(pv.schedule).toHaveLength(1)
    expect(pv.schedule[0].due_date).toBe(due)
    expect(Number(pv.summary.eir_monthly_pct)).toBeCloseTo(10, 4) // 5% for 15 days ≈ 10% a month
    expect(pv.disclosures[0]).toMatch(/one payment of PHP 5,250\.00/)
    expect(pv.rate_overridden).toBe(false) // the cash advance default rate is not an override
  })

  it('accepts a lender-entered rate and validates the collection date', async () => {
    const due = await plusDays(30)
    const pv = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify({ transaction_type: 'new', borrower_id: solo, loan_type: 'cash_advance', principal: 5000, collection_date: due, interest_rate: 8 }) })
    expect(Number(pv.summary.total_interest)).toBe(400)
    expect(pv.rate_overridden).toBe(true)
    await expect(rpc(owner, 'preview_simplified_loan', { p: JSON.stringify({ loan_type: 'cash_advance', principal: 5000, collection_date: await today() }) }))
      .rejects.toThrow(/after today/)
    await expect(rpc(owner, 'preview_simplified_loan', { p: JSON.stringify({ loan_type: 'cash_advance', principal: 5000, collection_date: await plusDays(61) }) }))
      .rejects.toThrow(/within 60 days/)
    await expect(rpc(owner, 'preview_simplified_loan', { p: JSON.stringify({ loan_type: 'cash_advance', principal: 5000 }) }))
      .rejects.toThrow(/collection date/)
    await expect(rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ cash_advance_max_days: 0 }) })).rejects.toThrow(/1 to 365/)
    await rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ cash_advance_enabled: false }) })
    await expect(rpc(owner, 'preview_simplified_loan', { p: JSON.stringify({ loan_type: 'cash_advance', principal: 5000, collection_date: due }) }))
      .rejects.toThrow(/turned off/)
    await rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ cash_advance_enabled: true }) })
  })

  it('goes through agreement, signing and release, then tracks full or partial payments and overdue balances', async () => {
    const due = await plusDays(20)
    const r = await create({ transaction_type: 'additional', borrower_id: withCo, loan_type: 'cash_advance', principal: 6000, collection_date: due, interest_rate: 6, include_co_maker: false })
    ca = r.id
    expect(r.loan_type).toBe('cash_advance')
    const { data } = await signAndRelease(ca)
    // the frozen agreement terms recompute the cash advance exactly
    expect(data.summary.loan_type).toBe('cash_advance')
    expect(data.summary.term_days).toBe(20)
    expect(data.schedule).toHaveLength(1)
    expect(data.loan.loan_type).toBe('cash_advance')
    const l = (await q(owner, `select status, loan_type, total_outstanding, next_due_date::text as next_due_date, next_due_amount, purpose from public.v_loans where id = $1`, [ca]))[0]
    expect(l).toMatchObject({ status: 'active', loan_type: 'cash_advance', purpose: 'Cash advance' })
    expect(Number(l.total_outstanding)).toBe(6360)
    expect(l.next_due_date).toBe(due)

    // partial payment
    await rpc(owner, 'record_payment', { p: JSON.stringify({ loan_id: ca, amount: 2000, payment_date: await today(), method: 'cash', idempotency_key: randomUUID() }) })
    expect(Number((await q(owner, `select total_outstanding from public.loans where id = $1`, [ca]))[0].total_outstanding)).toBe(4360)

    // past the collection date it is overdue (the one installment, moved back for the test)
    await asService(db, () => db.query(`update public.loan_installments set due_date = public.lf_today() - 10 where loan_id = $1`, [ca]))
    const od = (await q(owner, `select overdue_amount, overdue_count, days_overdue from public.v_loans where id = $1`, [ca]))[0]
    expect(Number(od.overdue_amount)).toBe(4360)
    expect(od.overdue_count).toBe(1)
    expect(od.days_overdue).toBe(10)

    // pay the rest (penalties assessed on overdue amounts are collected first)
    const quote = await rpc<any>(owner, 'get_settlement_quote', { p_loan_id: ca })
    await rpc(owner, 'record_payment', { p: JSON.stringify({ loan_id: ca, amount: Number(quote.total), payment_date: await today(), method: 'cash', payment_type: 'settlement', idempotency_key: randomUUID() }) })
    const fin = (await q(owner, `select status, total_outstanding from public.loans where id = $1`, [ca]))[0]
    expect(Number(fin.total_outstanding)).toBe(0)
    expect(fin.status).toBe('completed')
  })

  it('keeps installment loans unchanged', async () => {
    const pv = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify({ principal: 20000, term_count: 4 }) })
    expect(pv.summary.loan_type).toBeUndefined()
    expect(Number(pv.summary.total_interest)).toBe(1600)
    const direct = await svc<any>(`select public.compute_loan_schedule($1::jsonb) as r`, [JSON.stringify({ principal: 1000, term_count: 2, interest_rate: 2, loan_type: 'cash_advance', first_due_date: await plusDays(10) })])
      .catch((e: Error) => e.message)
    expect(direct).toMatch(/one payment/)
  })
})

describe('per-loan interest rate', () => {
  it('uses the default, accepts another rate for one loan, and leaves settings and other loans alone', async () => {
    const def = await create({ transaction_type: 'new', borrower_id: solo, principal: 10000, term_months: 5 })
    const custom = await create({ transaction_type: 'new', borrower_id: solo, principal: 10000, term_months: 5, interest_rate: 3.5 })
    const rows = await q(owner, `select id, interest_rate, total_interest from public.loans where id in ($1, $2)`, [def.id, custom.id])
    const byId = Object.fromEntries(rows.map((x: any) => [x.id, x]))
    expect(Number(byId[def.id].interest_rate)).toBe(2)
    expect(Number(byId[def.id].total_interest)).toBe(1000)
    expect(Number(byId[custom.id].interest_rate)).toBe(3.5)
    expect(Number(byId[custom.id].total_interest)).toBe(1750)
    const s = await rpc<any>(owner, 'get_settings')
    expect(Number(s.interest.default_rate)).toBe(2)

    // changing the rate after a signature voids the agreement; a fully signed rate is locked
    const { id } = await generate(custom.id)
    await rpc(owner, 'confirm_simplified_loan', { p_loan_id: custom.id, p_agreement_id: id })
    await sign(id, 'borrower')
    await expect(rpc(owner, 'update_simplified_loan', { p_loan_id: custom.id, p: JSON.stringify({ transaction_type: 'new', principal: 10000, term_months: 5, interest_rate: 3 }) }))
      .rejects.toThrow(/SIGNATURES_EXIST/)
    const u = await rpc<any>(owner, 'update_simplified_loan', { p_loan_id: custom.id, p: JSON.stringify({ transaction_type: 'new', principal: 10000, term_months: 5, interest_rate: 3, confirm_void_signatures: true }) })
    expect(u.status).toBe('draft')
    expect(Number((await q(owner, `select interest_rate from public.loans where id = $1`, [custom.id]))[0].interest_rate)).toBe(3)
    await signAndRelease(custom.id)
    await expect(rpc(owner, 'update_simplified_loan', { p_loan_id: custom.id, p: JSON.stringify({ transaction_type: 'new', principal: 10000, term_months: 5, interest_rate: 2 }) }))
      .rejects.toThrow(/can no longer be edited/)
    await expect(asService(db, () => db.query(`update public.loans set interest_rate = 1 where id = $1`, [custom.id]))).rejects.toThrow()
  })
})

describe('rate permission, cash advance fee and renewals', () => {
  let officer: string
  beforeAll(async () => {
    officer = await createUser(db, 'officer@ca.ph', 'Lea Bautista', { organization_id: org, role: 'loan_officer' })
  })

  it('lets the owner always change the rate; staff need loans.override_rate', async () => {
    const base = { transaction_type: 'new', borrower_id: solo, principal: 4000, term_months: 2 }
    // staff without the permission: the business rate is fine, another rate is refused
    await rpc(officer, 'preview_simplified_loan', { p: JSON.stringify({ ...base, interest_rate: 2 }) })
    await expect(rpc(officer, 'preview_simplified_loan', { p: JSON.stringify({ ...base, interest_rate: 3 }) })).rejects.toThrow(/Your role cannot change the interest rate/)
    await expect(rpc(officer, 'preview_simplified_loan', { p: JSON.stringify({ loan_type: 'cash_advance', principal: 4000, collection_date: await plusDays(10), interest_rate: 9 }) }))
      .rejects.toThrow(/Your role cannot change/)
    // the owner always can (no permission row needed)
    const pv = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify({ ...base, interest_rate: 3 }) })
    expect(Number(pv.summary.interest_rate)).toBe(3)
    // admins get it by default; the owner can grant it to loan officers
    const perms = await q(owner, `select role, permission from public.role_permissions where permission = 'loans.override_rate'`)
    expect(perms.map((x: any) => x.role)).toContain('admin')
    await asUser(db, owner, () => db.query(`select public.set_role_permissions('loan_officer',
      public.lf_default_role_permissions('loan_officer') || array['loans.override_rate'])`))
    const pv2 = await rpc<any>(officer, 'preview_simplified_loan', { p: JSON.stringify({ ...base, interest_rate: 3 }) })
    expect(Number(pv2.summary.interest_rate)).toBe(3)
  })

  it('charges the cash advance its own processing fee (none by default)', async () => {
    const p = { loan_type: 'cash_advance', principal: 5000, collection_date: await plusDays(15) }
    let pv = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify(p) })
    expect(Number(pv.summary.processing_fee)).toBe(0)
    await expect(rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ cash_advance_fee_type: 'percent', cash_advance_fee_value: 60 }) })).rejects.toThrow(/at most 50%/)
    await rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ cash_advance_fee_type: 'fixed', cash_advance_fee_value: 100 }) })
    pv = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify(p) })
    expect(Number(pv.summary.processing_fee)).toBe(100)
    expect(Number(pv.net_release)).toBe(4900) // deducted from the amount released
    expect(Number(pv.summary.total_repayment)).toBe(5250) // one-time interest is still 5% of 5,000
    // installment loans keep the simplified processing fee setting (none here)
    const inst = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify({ principal: 5000, term_months: 2 }) })
    expect(Number(inst.summary.processing_fee)).toBe(0)
    // turning the fee off
    await rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ cash_advance_fee_type: 'none' }) })
    pv = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify(p) })
    expect(Number(pv.summary.processing_fee)).toBe(0)
  })

  it('renews a loan as a cash advance, without the co-maker and at an agreed rate', async () => {
    const open = await q(owner, `select id from public.loans where borrower_id = $1 and status = 'active' order by created_at limit 1`, [solo])
    const old = open[0].id
    const r = await create({ transaction_type: 'renewal', borrower_id: solo, renew_loan_ids: [old], loan_type: 'cash_advance',
      principal: 15000, collection_date: await plusDays(30), interest_rate: 4, include_co_maker: false })
    expect(r.transaction_type).toBe('renewal')
    expect(r.loan_type).toBe('cash_advance')
    expect(Number(r.renewal_deduction)).toBeGreaterThan(0)
    const { data } = await signAndRelease(r.id)
    expect(data.agreement.required_signers).toEqual(['borrower', 'lender'])
    expect(data.renewal.loans).toHaveLength(1)
    expect((await q(owner, `select status from public.loans where id = $1`, [old]))[0].status).toBe('completed')
    const l = (await q(owner, `select interest_rate, total_interest, loan_type from public.loans where id = $1`, [r.id]))[0]
    expect(Number(l.interest_rate)).toBe(4)
    expect(Number(l.total_interest)).toBe(600)
  })

  it('makes an additional installment loan with a co-maker on file but excluded', async () => {
    const r = await create({ transaction_type: 'additional', borrower_id: withCo, principal: 9000, term_months: 3, interest_rate: 2.5, include_co_maker: false })
    const { data } = await signAndRelease(r.id)
    expect(data.agreement.required_signers).toEqual(['borrower', 'lender'])
    expect(Number(data.loan.interest_rate)).toBe(2.5)
  })
})
