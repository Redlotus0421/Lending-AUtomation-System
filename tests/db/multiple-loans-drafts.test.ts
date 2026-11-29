// Multiple active loans per borrower, per-loan renewal, draft applications with an explicit
// confirmation step, editing before signing, and duplicate-submission protection.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { asService, asUser, createDb, createOrganization, createUser, one, type Db } from './harness'

let db: Db
let owner: string
let superAdmin: string
let org: string
let borrower: string
let loan1: string // first loan (released)
let loan2: string // additional loan (released)
let renewal: string // renews loan1 only

const rpc = async <T = any>(user: string | null, fn: string, args: Record<string, unknown> = {}) => {
  const keys = Object.keys(args)
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`
  return asUser(db, user, async () => (await one<{ r: T }>(db, sql, keys.map((k) => args[k]))).r)
}
const q = async <T = any>(user: string | null, sql: string, params: unknown[] = []) =>
  asUser(db, user, async () => (await db.query<T>(sql, params)).rows)
const svc = async <T = any>(sql: string, params: unknown[] = []) => asService(db, async () => (await one<{ r: T }>(db, sql, params)).r)
const create = (p: Record<string, unknown>) => rpc<any>(owner, 'create_simplified_loan', { p: JSON.stringify({ save_as_draft: true, ...p }) })

/** agreement_begin + the Edge Function's completion step */
async function generate(loan: string) {
  const data = await rpc<any>(owner, 'agreement_begin', { p_loan_id: loan })
  const id = data.agreement.id as string
  await asService(db, () => db.query(`select public.agreement_complete($1, $2, 'h0', '{}'::jsonb, 3, '{}'::jsonb, 'body')`, [id, `${org}/${id}/u.pdf`]))
  return { id, data }
}
const sign = (agreement: string, role: string, extra: Record<string, unknown> = {}) =>
  svc<any>(`select public.signature_commit($1::jsonb) as r`, [JSON.stringify({
    agreement_id: agreement, signer_role: role, signer_name: role, image_path: `${org}/${agreement}/${role}.png`, image_hash: 'h' + role,
    consent_text: 'I agree', ...(role === 'lender' ? { signer_user_id: owner } : { verification_method: 'in_person', witnessed_by: owner }), ...extra })])

/** confirm, then every party signs in person; returns the agreement id */
async function confirmAndSign(loan: string) {
  const { id } = await generate(loan)
  await rpc(owner, 'confirm_simplified_loan', { p_loan_id: loan, p_agreement_id: id })
  await sign(id, 'borrower')
  await svc(`select public.agreement_set_pdf($1, 'p1.pdf', 'h1', 1) as r`, [id])
  await sign(id, 'lender')
  const fin = await svc<any>(`select public.agreement_set_pdf($1, 'p2.pdf', 'h2', 2) as r`, [id])
  expect(fin.finalized).toBe(true)
  return id
}
const status = async (loan: string) => (await q(owner, `select status from public.loans where id = $1`, [loan]))[0].status

beforeAll(async () => {
  db = await createDb()
  owner = await createUser(db, 'owner@multi.ph', 'Maria Santos')
  superAdmin = await createUser(db, 'root@lendflow.ph', 'Platform Admin')
  await asService(db, () => db.query('select public.lf_grant_platform_admin($1)', [superAdmin]))
  org = await createOrganization(db, owner, { name: 'Multi Lending Co.', city: 'Davao' })
  await rpc(superAdmin, 'platform_set_lending_mode', { p_org: org, p_mode: 'simplified' })
  // no co-maker: borrower + lender sign
  borrower = (await q(owner, `insert into public.borrowers (first_name, last_name, date_of_birth, mobile_number)
    values ('Almojid', 'Sucatan', '1991-02-03', '09151854110') returning id`))[0].id
})

describe('draft applications and explicit confirmation', () => {
  it('saves an unfinished application as a draft that nobody can sign', async () => {
    const r = await create({ transaction_type: 'new', borrower_id: borrower, principal: 10000, term_months: 5 })
    loan1 = r.id
    expect(r.status).toBe('draft')
    expect(r.approved).toBe(false)
    const { id } = await generate(loan1)
    // the agreement is a preview: the loan stays a draft
    expect(await status(loan1)).toBe('draft')
    await expect(rpc(owner, 'signing_session_create', { p_agreement_id: id, p_signer_role: 'borrower' })).rejects.toThrow(/Confirm the loan/)
    await expect(sign(id, 'borrower')).rejects.toThrow(/Confirm the loan/)
    // no financial records before release
    expect(await q(owner, `select 1 from public.loan_installments where loan_id = $1`, [loan1])).toHaveLength(0)
    expect(await q(owner, `select 1 from public.financial_ledger where loan_id = $1`, [loan1])).toHaveLength(0)
  })

  it('returns the same loan when the same request is sent twice', async () => {
    const key = randomUUID()
    const a = await create({ transaction_type: 'new', borrower_id: borrower, principal: 5000, term_months: 3, idempotency_key: key })
    const b = await create({ transaction_type: 'new', borrower_id: borrower, principal: 5000, term_months: 3, idempotency_key: key })
    expect(b.id).toBe(a.id)
    expect(b.duplicate).toBe(true)
    expect(await q(owner, `select 1 from public.loans where client_request_id = $1`, [key])).toHaveLength(1)
    // the duplicate draft is discarded (cancelled, kept for the audit trail)
    await rpc(owner, 'discard_loan_draft', { p_loan_id: a.id })
    expect(await status(a.id)).toBe('cancelled')
    await expect(rpc(owner, 'discard_loan_draft', { p_loan_id: loan1, p_reason: 'x' }).then(() => rpc(owner, 'discard_loan_draft', { p_loan_id: a.id })))
      .rejects.toThrow(/Only drafts can be discarded/)
  })

  it('edits a draft: the server recomputes and the old preview is superseded', async () => {
    // loan1 was discarded by the chained call above; start again
    const r = await create({ transaction_type: 'new', borrower_id: borrower, principal: 10000, term_months: 5 })
    loan1 = r.id
    const v1 = await generate(loan1)
    const u = await rpc<any>(owner, 'update_simplified_loan', { p_loan_id: loan1, p: JSON.stringify({ transaction_type: 'new', principal: 12000, term_months: 6 }) })
    expect(u.status).toBe('draft')
    const l = (await q(owner, `select principal, term_months, total_interest from public.loans where id = $1`, [loan1]))[0]
    expect(Number(l.principal)).toBe(12000)
    expect(l.term_months).toBe(6)
    expect(Number(l.total_interest)).toBe(1440) // 2% x 6 months, computed by the server
    const old = (await q(owner, `select status from public.loan_agreements where id = $1`, [v1.id]))[0]
    expect(old.status).toBe('superseded')
    // confirming the stale agreement is refused
    await expect(rpc(owner, 'confirm_simplified_loan', { p_loan_id: loan1, p_agreement_id: v1.id })).rejects.toThrow(/no longer the current version/)
    // direct table edits of the terms are still refused (outside update_simplified_loan)
    await expect(asService(db, () => db.query(`update public.loans set principal = 1 where id = $1`, [loan1])))
      .rejects.toThrow(/cannot be edited after creation/)
    await q(owner, `update public.loans set principal = 1 where id = $1`, [loan1]).catch(() => undefined)
    expect(Number((await q(owner, `select principal from public.loans where id = $1`, [loan1]))[0].principal)).toBe(12000)
  })

  it('confirms explicitly, then awaits signatures; a repeated confirmation is harmless', async () => {
    const { id } = await generate(loan1)
    const c = await rpc<any>(owner, 'confirm_simplified_loan', { p_loan_id: loan1, p_agreement_id: id })
    expect(c.status).toBe('awaiting_borrower_signature')
    expect(c.approved).toBe(true)
    const again = await rpc<any>(owner, 'confirm_simplified_loan', { p_loan_id: loan1, p_agreement_id: id })
    expect(again.duplicate).toBe(true)
    expect(again.status).toBe('awaiting_borrower_signature')
    // the borrower can now sign remotely or in person
    const link = await rpc<any>(owner, 'signing_session_create', { p_agreement_id: id, p_signer_role: 'borrower' })
    expect(link.token).toBeTruthy()
  })

  it('changing signed terms voids the agreement and requires fresh signatures', async () => {
    const a = (await q(owner, `select id from public.loan_agreements where loan_id = $1 and status = 'pending_signatures'`, [loan1]))[0].id
    await sign(a, 'borrower')
    await expect(rpc(owner, 'update_simplified_loan', { p_loan_id: loan1, p: JSON.stringify({ transaction_type: 'new', principal: 10000, term_months: 5 }) }))
      .rejects.toThrow(/SIGNATURES_EXIST/)
    const u = await rpc<any>(owner, 'update_simplified_loan', { p_loan_id: loan1,
      p: JSON.stringify({ transaction_type: 'new', principal: 10000, term_months: 5, confirm_void_signatures: true }) })
    expect(u.status).toBe('draft')
    expect(u.approved).toBe(false)
    const v = (await q(owner, `select status, void_reason from public.loan_agreements where id = $1`, [a]))[0]
    expect(v.status).toBe('voided')
    expect(v.void_reason).toMatch(/terms changed after signing/)
    // the signature is kept for the audit trail
    expect(await q(owner, `select 1 from public.agreement_signatures where agreement_id = $1`, [a])).toHaveLength(1)
    // new version, confirmed and signed by everyone again, then released
    const fresh = await confirmAndSign(loan1)
    expect(fresh).not.toBe(a)
    expect(await status(loan1)).toBe('ready_for_release')
    await expect(rpc(owner, 'update_simplified_loan', { p_loan_id: loan1, p: JSON.stringify({ transaction_type: 'new', principal: 9000, term_months: 5 }) }))
      .rejects.toThrow(/fully signed/)
    await rpc(owner, 'release_loan', { p_loan_id: loan1, p: JSON.stringify({ method: 'cash' }) })
    expect(await status(loan1)).toBe('active')
  })
})

describe('multiple active loans per borrower', () => {
  it('allows one loan per borrower by default', async () => {
    await expect(create({ transaction_type: 'additional', borrower_id: borrower, principal: 15000, term_months: 6 }))
      .rejects.toThrow(/already has an open loan.*allow multiple active loans/)
    const st = await rpc<any>(owner, 'simplified_borrower_status', { p_borrower_id: borrower })
    expect(st.capacity).toMatchObject({ allow_multiple: false, max_active: 1, count: 1, can_add: false })
  })

  it('validates the setting', async () => {
    await expect(rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ max_active_loans: 0 }) })).rejects.toThrow(/1 to 20/)
    await expect(rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ allow_multiple_loans: 'yes' }) })).rejects.toThrow(/true or false/)
    const s = await rpc<any>(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ allow_multiple_loans: true, max_active_loans: 2 }) })
    expect(s.simplified.max_active_loans).toBe(2)
  })

  it('creates an independent additional loan under the same borrower profile', async () => {
    const r = await create({ transaction_type: 'additional', borrower_id: borrower, principal: 15000, term_months: 6 })
    loan2 = r.id
    expect(r.transaction_type).toBe('additional')
    expect(Number(r.renewal_deduction)).toBe(0)
    const app = (await q(owner, `select source from public.loan_applications where loan_id = $1`, [loan2]))[0]
    expect(app.source).toBe('additional')
    // a draft does not count towards the limit; a confirmed one does
    const st = await rpc<any>(owner, 'simplified_borrower_status', { p_borrower_id: borrower })
    expect(st.capacity.count).toBe(1)
    await confirmAndSign(loan2)
    await expect(create({ transaction_type: 'additional', borrower_id: borrower, principal: 10000, term_months: 3 }))
      .rejects.toThrow(/at most 2 per borrower/)
    await rpc(owner, 'release_loan', { p_loan_id: loan2, p: JSON.stringify({ method: 'cash' }) })
    const loans = await q(owner, `select loan_number, principal, total_outstanding, status from public.loans where borrower_id = $1 and status = 'active' order by created_at`, [borrower])
    expect(loans).toHaveLength(2)
    expect(loans[0].loan_number).not.toBe(loans[1].loan_number)
    expect(Number(loans[0].total_outstanding)).toBe(11000)
    expect(Number(loans[1].total_outstanding)).toBe(16800)
  })

  it('allocates payments to the selected loan only', async () => {
    const today = (await q(owner, `select public.lf_today() as d`))[0].d
    await rpc(owner, 'record_payment', { p: JSON.stringify({ loan_id: loan2, amount: 2800, payment_date: today, method: 'cash', idempotency_key: randomUUID() }) })
    const [a, b] = await Promise.all([loan1, loan2].map(async (id) => (await q(owner, `select total_outstanding, total_paid from public.loans where id = $1`, [id]))[0]))
    expect(Number(a.total_outstanding)).toBe(11000)
    expect(Number(a.total_paid)).toBe(0)
    expect(Number(b.total_outstanding)).toBe(14000)
    expect(Number(b.total_paid)).toBe(2800)
  })

  it('renews one loan without touching the others', async () => {
    const pv = await rpc<any>(owner, 'preview_simplified_loan', { p: JSON.stringify({ transaction_type: 'renewal', borrower_id: borrower,
      principal: 20000, term_months: 6, renew_loan_ids: [loan1] }) })
    expect(pv.renewal.loans).toHaveLength(1)
    expect(pv.renewal.loans[0].loan_id).toBe(loan1)
    // a loan of another borrower, or an empty selection, is refused
    await expect(rpc(owner, 'preview_simplified_loan', { p: JSON.stringify({ transaction_type: 'renewal', borrower_id: borrower,
      principal: 20000, term_months: 6, renew_loan_ids: [randomUUID()] }) })).rejects.toThrow(/not an open loan of this borrower/)
    await expect(rpc(owner, 'preview_simplified_loan', { p: JSON.stringify({ transaction_type: 'renewal', borrower_id: borrower,
      principal: 20000, term_months: 6, renew_loan_ids: [] }) })).rejects.toThrow(/at least one loan/)

    // the renewal replaces loan1, so it fits within the limit of 2
    const r = await create({ transaction_type: 'renewal', borrower_id: borrower, principal: 20000, term_months: 6, renew_loan_ids: [loan1] })
    renewal = r.id
    expect(r.renew_loan_ids).toEqual([loan1])
    expect(Number(r.renewal_deduction)).toBe(Number(pv.renewal_deduction))
    const st = await rpc<any>(owner, 'get_simplified_draft', { p_loan_id: renewal })
    expect(st).toMatchObject({ transaction_type: 'renewal', status: 'draft', term_months: 6, agreement_id: null })

    const before2 = (await q(owner, `select total_outstanding from public.loans where id = $1`, [loan2]))[0]
    await confirmAndSign(renewal)
    const rel = await rpc<any>(owner, 'release_loan', { p_loan_id: renewal, p: JSON.stringify({ method: 'cash' }) })
    expect(rel.settled_loans).toBe(1)
    expect(await status(loan1)).toBe('completed')
    const after2 = (await q(owner, `select status, total_outstanding from public.loans where id = $1`, [loan2]))[0]
    expect(after2.status).toBe('active')
    expect(after2.total_outstanding).toBe(before2.total_outstanding)
    expect(await q(owner, `select 1 from public.loan_payments where loan_id = $1 and method = 'renewal'`, [loan2])).toHaveLength(0)
  })

  it('switches a draft renewal to another loan and releases the hold when discarded', async () => {
    const st = await rpc<any>(owner, 'simplified_borrower_status', { p_borrower_id: borrower })
    expect(st.open_loans.map((l: any) => l.loan_id).sort()).toEqual([loan2, renewal].sort())
    const r = await create({ transaction_type: 'renewal', borrower_id: borrower, principal: 30000, term_months: 6, renew_loan_ids: [loan2] })
    let rn = await q(owner, `select old_loan_id, status from public.loan_renewals where new_loan_id = $1`, [r.id])
    expect(rn).toEqual([{ old_loan_id: loan2, status: 'pending' }])
    await rpc(owner, 'update_simplified_loan', { p_loan_id: r.id, p: JSON.stringify({ transaction_type: 'renewal', principal: 30000, term_months: 6, renew_loan_ids: [renewal] }) })
    rn = await q(owner, `select old_loan_id, status from public.loan_renewals where new_loan_id = $1 order by status`, [r.id])
    expect(rn).toEqual([{ old_loan_id: loan2, status: 'cancelled' }, { old_loan_id: renewal, status: 'pending' }])
    // switch to an additional loan: no renewal hold, but the limit (2 active loans) is reached
    await expect(rpc(owner, 'update_simplified_loan', { p_loan_id: r.id, p: JSON.stringify({ transaction_type: 'additional', principal: 30000, term_months: 6 }) }))
      .rejects.toThrow(/at most 2 per borrower/)
    await rpc(owner, 'discard_loan_draft', { p_loan_id: r.id, p_reason: 'Borrower changed their mind' })
    rn = await q(owner, `select status from public.loan_renewals where new_loan_id = $1 and status = 'pending'`, [r.id])
    expect(rn).toHaveLength(0)
  })
})

describe('older app versions', () => {
  it('still submit at creation and renew every open loan when no selection is sent', async () => {
    await rpc(owner, 'update_settings', { p_section: 'simplified', p_values: JSON.stringify({ max_active_loans: 3 }) })
    const r = await rpc<any>(owner, 'create_simplified_loan', { p: JSON.stringify({ transaction_type: 'renewal', borrower_id: borrower, principal: 60000, term_count: 6 }) })
    expect(r.status).toBe('approved')
    expect([...r.renew_loan_ids].sort()).toEqual([loan2, renewal].sort())
    await rpc(owner, 'cancel_loan', { p_loan_id: r.id, p_reason: 'test' })
  })
})
