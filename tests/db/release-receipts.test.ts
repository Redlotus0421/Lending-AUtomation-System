// Release receipts (20261218000027_release_receipts.sql)
import { beforeAll, describe, expect, it } from 'vitest'
import { asService, asUser, createDb, createOrganization, createUser, one, type Db } from './harness'

let db: Db
let owner: string
let org: string

const rpc = async <T = any>(user: string | null, fn: string, args: Record<string, unknown> = {}) => {
  const keys = Object.keys(args)
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`
  return asUser(db, user, async () => (await one<{ r: T }>(db, sql, keys.map((k) => args[k]))).r)
}
const q = async <T = any>(user: string | null, sql: string, params: unknown[] = []) =>
  asUser(db, user, async () => (await db.query<T>(sql, params)).rows)
const svc = (sql: string, params: unknown[] = []) => asService(db, () => one<any>(db, sql, params))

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
}

let bn = 0
async function approvedLoan(p: Record<string, unknown>, release: string) {
  bn++
  const b = (await q(owner, `insert into public.borrowers (first_name, last_name, date_of_birth, mobile_number)
    values ($1, 'Release', '1990-01-01', $2) returning id`, [`R${bn}`, `091912345${String(bn).padStart(2, '0')}`]))[0].id as string
  const c = await rpc<any>(owner, 'create_loan', { p: JSON.stringify({
    borrower_id: b, principal: 10000, interest_method: 'flat', interest_rate: 2, rate_period: 'monthly',
    repayment_frequency: 'monthly', term_count: 4, release_date: release, processing_fee_type: 'none', penalty_enabled: false,
    submit: true, ...p,
  }) })
  await rpc(owner, 'approve_loan', { p_loan_id: c.id })
  await signFully(c.id)
  return c.id as string
}
const today = async () => (await q(owner, `select public.lf_today()::text d`))[0].d as string

beforeAll(async () => {
  db = await createDb()
  owner = await createUser(db, 'owner@release.ph', 'Release Owner')
  org = await createOrganization(db, owner, { name: 'Release Lending', contact_phone: '+639305992419' })
}, 60000)

describe('release receipts', () => {
  it('is issued once the loan is released, with the amount, the deductions and the cash released', async () => {
    const day = await today()
    const loan = await approvedLoan({ processing_fee_type: 'percent', processing_fee_value: 2, charges_treatment: 'deducted' }, day)
    await expect(rpc(owner, 'get_release_receipt', { p_loan_id: loan })).rejects.toThrow(/when the loan is released/)

    await rpc(owner, 'release_loan', { p_loan_id: loan, p: JSON.stringify({ release_date: day, method: 'cash' }) })
    const r = await rpc<any>(owner, 'get_release_receipt', { p_loan_id: loan })
    expect(r.receipt_number).toMatch(/^RL-\d{4}-000001$/)
    expect(r.data).toMatchObject({
      receipt_number: r.receipt_number, transaction: 'new', loan_type: 'installment', method: 'cash', release_date: day,
      borrower_name: expect.stringContaining('Release'), released_by: 'Release Owner', previous_loans: [],
      installment_count: 4, repayment_frequency: 'monthly',
    })
    expect(Number(r.data.principal)).toBe(10000)
    expect(Number(r.data.charges_deducted)).toBe(200)
    expect(Number(r.data.cash_released)).toBe(9800)
    expect(Number(r.data.total_interest)).toBe(800)
    expect(Number(r.data.total_repayment)).toBe(10800)
    expect(Number(r.data.installment_amount)).toBe(2700)
    expect(r.data.first_due_date).toBeTruthy()
    expect(r.data.last_due_date).toBeTruthy()
    expect(r.data.company.phone).toBe('+639305992419')

    // asking again returns the same receipt; it is never issued twice or changed
    const again = await rpc<any>(owner, 'get_release_receipt', { p_loan_id: loan })
    expect(again.id).toBe(r.id)
    expect(again.receipt_number).toBe(r.receipt_number)
    expect((await q(owner, `select count(*)::int n from public.loan_release_receipts where loan_id = $1`, [loan]))[0].n).toBe(1)
    await expect(asService(db, () => db.query(`update public.loan_release_receipts set receipt_number = 'X' where loan_id = $1`, [loan])))
      .rejects.toThrow(/immutable/)
    await expect(asService(db, () => db.query(`delete from public.loan_release_receipts where loan_id = $1`, [loan]))).rejects.toThrow(/immutable/)

    // the next released loan gets the next number
    const second = await approvedLoan({}, day)
    await rpc(owner, 'release_loan', { p_loan_id: second, p: JSON.stringify({ release_date: day }) })
    const r2 = await rpc<any>(owner, 'get_release_receipt', { p_loan_id: second })
    expect(r2.receipt_number).toMatch(/^RL-\d{4}-000002$/)
    expect(Number(r2.data.cash_released)).toBe(10000)
    expect(r2.data.method).toBeNull()
  })

  it('is only for loans the caller may see', async () => {
    const other = await createUser(db, 'owner@other-release.ph', 'Other Owner')
    await createOrganization(db, other, { name: 'Other Lending' })
    const day = await today()
    const loan = await approvedLoan({}, day)
    await rpc(owner, 'release_loan', { p_loan_id: loan, p: JSON.stringify({ release_date: day }) })
    await expect(rpc(other, 'get_release_receipt', { p_loan_id: loan })).rejects.toThrow(/Loan not found/)
  })
})
