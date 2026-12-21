// Personal Loan Agreement Form and multi-loan collections (20261218000026_personal_form_collections.sql)
import { randomUUID } from 'node:crypto'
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
async function borrower() {
  bn++
  const r = await q(owner, `insert into public.borrowers (first_name, last_name, date_of_birth, mobile_number)
    values ($1, 'Collect', '1990-01-01', $2) returning id`, [`C${bn}`, `091812345${String(bn).padStart(2, '0')}`])
  return r[0].id as string
}
async function draftLoan(borrowerId: string, p: Record<string, unknown>, release: string) {
  const c = await rpc<any>(owner, 'create_loan', { p: JSON.stringify({
    borrower_id: borrowerId, principal: 5000, interest_method: 'flat', interest_rate: 2, rate_period: 'monthly',
    repayment_frequency: 'monthly', term_count: 2, release_date: release, processing_fee_type: 'none', penalty_enabled: false,
    submit: true, ...p,
  }) })
  return c.id as string
}
async function activeLoan(borrowerId: string, p: Record<string, unknown>, release: string) {
  const id = await draftLoan(borrowerId, p, release)
  await rpc(owner, 'approve_loan', { p_loan_id: id })
  await signFully(id)
  await rpc(owner, 'release_loan', { p_loan_id: id, p: JSON.stringify({ release_date: release }) })
  return id
}
const daysAgo = async (n: number) => (await q(owner, `select (public.lf_today() - $1::int)::text d`, [n]))[0].d as string
const today = async () => (await q(owner, `select public.lf_today()::text d`))[0].d as string
const outstanding = async (loan: string) => Number((await q(owner, `select total_outstanding::numeric t from public.loans where id = $1`, [loan]))[0].t)
const collect = (p: Record<string, unknown>) => rpc<any>(owner, 'record_collection', { p: JSON.stringify(p) })

beforeAll(async () => {
  db = await createDb()
  owner = await createUser(db, 'owner@collect.ph', 'Collect Owner')
  org = await createOrganization(db, owner, { name: 'Collect Lending', city: 'Davao City' })
}, 60000)

describe('Personal Loan Agreement Form', () => {
  it('is the default template of a new account, next to the earlier one', async () => {
    const rows = await q(owner, `select t.name, t.is_default, v.title, v.settings from public.loan_agreement_templates t
      join public.loan_agreement_template_versions v on v.id = t.current_version_id order by t.is_default desc`)
    expect(rows).toHaveLength(2)
    expect(rows[0].name).toBe('Personal Loan Agreement Form')
    expect(rows[0].is_default).toBe(true)
    expect(rows[0].settings.layout).toBe('personal_form')
    expect(rows[1].name).toBe('Standard Loan Agreement')
    expect(rows[1].is_default).toBe(false)
    // installing again changes nothing
    await svc(`select public.lf_install_personal_form($1)`, [org])
    expect((await q(owner, `select count(*)::int n from public.loan_agreement_templates`))[0].n).toBe(2)
  })

  it('prints the collateral and place saved on the loan, and locks them once signed', async () => {
    const b = await borrower()
    const loan = await draftLoan(b, {}, await today())
    const set = await rpc<any>(owner, 'set_loan_agreement_details', { p_loan_id: loan, p: JSON.stringify({ collateral: '  ATM card (BDO)  ', loan_place: 'Tagum City' }) })
    expect(set).toMatchObject({ collateral: 'ATM card (BDO)', loan_place: 'Tagum City', changed: true })
    await rpc(owner, 'approve_loan', { p_loan_id: loan })

    const data = await rpc<any>(owner, 'agreement_begin', { p_loan_id: loan })
    expect(data.template.settings.layout).toBe('personal_form')
    expect(data.template.title).toBe('Personal Loan Agreement Form')
    expect(data.loan.collateral).toBe('ATM card (BDO)')
    expect(data.loan.loan_place).toBe('Tagum City')

    // an empty value clears the field; a field that is not sent is left alone
    const cleared = await rpc<any>(owner, 'set_loan_agreement_details', { p_loan_id: loan, p: JSON.stringify({ collateral: '' }) })
    expect(cleared).toMatchObject({ collateral: null, loan_place: 'Tagum City' })

    const id = data.agreement.id
    await svc(`select public.agreement_complete($1, $2, 'h', '{}'::jsonb, 3, '{}'::jsonb, 'body')`, [id, `${org}/${id}/u.pdf`])
    await svc(`select public.signature_commit($1::jsonb)`, [JSON.stringify({
      agreement_id: id, signer_role: 'borrower', signer_name: 'X', signer_user_id: owner, verification_method: 'in_person',
      witnessed_by: owner, image_path: 'x', image_hash: 'y', consent_text: 'ok',
    })])
    await expect(rpc(owner, 'set_loan_agreement_details', { p_loan_id: loan, p: JSON.stringify({ collateral: 'Motorcycle' }) }))
      .rejects.toThrow(/already has signatures/)
    // saving the same values again is not a change, so it is allowed
    expect((await rpc<any>(owner, 'set_loan_agreement_details', { p_loan_id: loan, p: JSON.stringify({ loan_place: 'Tagum City' }) })).changed).toBe(false)
  })
})

describe('Collecting several loans at once', () => {
  it('quotes every payable loan of the borrower with its name and the amount due', async () => {
    const b = await borrower()
    const release = await daysAgo(40)
    const l1 = await activeLoan(b, { principal: 5000, term_count: 2 }, release)
    const l2 = await activeLoan(b, { principal: 3000, term_count: 3 }, release)
    const quote = await rpc<any>(owner, 'get_collection_quote', { p_borrower_id: b })
    expect(quote.loans.map((l: any) => l.label)).toEqual(['Regular Loan #1', 'Regular Loan #2'])
    expect(quote.loans.map((l: any) => l.loan_id)).toEqual([l1, l2])
    // the first installment of each is overdue (released 40 days ago, monthly)
    expect(quote.loans[0].due_kind).toBe('overdue')
    expect(Number(quote.loans[0].due_amount)).toBeCloseTo(2600, 2) // 2,500 principal + 100 interest
    expect(Number(quote.loans[1].due_amount)).toBeCloseTo(1060, 2) // 1,000 principal + 60 interest
    expect(Number(quote.loans[0].balance)).toBeCloseTo(5200, 2)
    // a single loan still has its account number
    const solo = await borrower()
    await activeLoan(solo, {}, release)
    expect((await rpc<any>(owner, 'get_collection_quote', { p_borrower_id: solo })).loans[0].label).toBe('Regular Loan #1')
  })

  it('posts one payment per loan, deducts the total from the ATM withdrawal and issues one receipt', async () => {
    const b = await borrower()
    const release = await daysAgo(40)
    const l1 = await activeLoan(b, { principal: 5000, term_count: 2 }, release)
    const l2 = await activeLoan(b, { principal: 3000, term_count: 3 }, release)
    const l3 = await activeLoan(b, { principal: 1000, term_count: 1 }, release)
    const day = await today()
    const before = [await outstanding(l1), await outstanding(l2), await outstanding(l3)]
    const key = randomUUID()
    const input = {
      idempotency_key: key, payment_date: day, method: 'cash', atm_withdrawal: 10000,
      items: [{ loan_id: l1, amount: 2600 }, { loan_id: l2, amount: 1060 }, { loan_id: l3, amount: 1020 }],
    }
    const res = await collect(input)
    expect(res.duplicate).toBe(false)
    expect(Number(res.total_amount)).toBe(4680)
    expect(Number(res.atm_withdrawal)).toBe(10000)
    expect(Number(res.cash_returned)).toBe(5320)
    expect(res.payments.map((p: any) => p.label)).toEqual(['Regular Loan #1', 'Regular Loan #2', 'Regular Loan #3'])
    expect(res.payments.map((p: any) => Number(p.amount))).toEqual([2600, 1060, 1020])

    // each loan went down by its own amount; the third one is fully paid
    expect(before[0] - await outstanding(l1)).toBeCloseTo(2600, 2)
    expect(before[1] - await outstanding(l2)).toBeCloseTo(1060, 2)
    expect(await outstanding(l3)).toBe(0)
    expect((await q(owner, `select status from public.loans where id = $1`, [l3]))[0].status).toBe('completed')

    const pays = await q(owner, `select p.collection_id, p.atm_withdrawal, r.data from public.loan_payments p
      join public.payment_receipts r on r.payment_id = p.id where p.collection_id = $1`, [res.collection_id])
    expect(pays).toHaveLength(3)
    // the withdrawal belongs to the collection, not to any single payment
    expect(pays.every((p: any) => p.atm_withdrawal === null && p.data.collection_id === res.collection_id)).toBe(true)

    const col = (await q(owner, `select * from public.payment_collections where id = $1`, [res.collection_id]))[0]
    expect(Number(col.total_amount)).toBe(4680)
    expect(Number(col.data.atm_withdrawal)).toBe(10000)
    expect(Number(col.data.cash_returned)).toBe(5320)
    expect(col.data.lines.map((l: any) => [l.label, Number(l.amount), Number(l.remaining_balance)])).toEqual([
      ['Regular Loan #1', 2600, 2600], ['Regular Loan #2', 1060, 2120], ['Regular Loan #3', 1020, 0],
    ])
    expect(col.data.lines.every((l: any) => l.receipt_number && l.loan_number)).toBe(true)
    expect(col.data.borrower_name).toContain('Collect')

    // submitting the same collection again changes nothing
    const again = await collect(input)
    expect(again.duplicate).toBe(true)
    expect(again.collection_id).toBe(res.collection_id)
    expect((await q(owner, `select count(*)::int n from public.loan_payments where loan_id = any($1)`, [[l1, l2, l3]]))[0].n).toBe(3)

    // nothing about a posted collection can be edited or deleted
    await expect(asService(db, () => db.query(`update public.payment_collections set atm_withdrawal = 20000 where id = $1`, [res.collection_id])))
      .rejects.toThrow(/cannot be edited/)
    await expect(asService(db, () => db.query(`update public.payment_collections set data = '{}'::jsonb where id = $1`, [res.collection_id])))
      .rejects.toThrow(/cannot be edited/)
    await expect(asService(db, () => db.query(`delete from public.payment_collections where id = $1`, [res.collection_id])))
      .rejects.toThrow(/immutable/)
    await expect(asService(db, () => db.query(`update public.loan_payments set collection_id = null where collection_id = $1`, [res.collection_id])))
      .rejects.toThrow(/cannot be edited/)
  })

  it('posts all of it or none of it', async () => {
    const b = await borrower()
    const other = await borrower()
    const release = await daysAgo(10)
    const l1 = await activeLoan(b, { principal: 5000, term_count: 2 }, release)
    const l2 = await activeLoan(b, { principal: 3000, term_count: 3 }, release)
    const foreign = await activeLoan(other, {}, release)
    const day = await today()
    const count = async () => (await q(owner, `select count(*)::int n from public.loan_payments where loan_id = any($1)`, [[l1, l2, foreign]]))[0].n
    const base = { payment_date: day, method: 'cash' }

    // the second loan is overpaid: the first one is not posted either, and the message names the loan
    await expect(collect({ ...base, idempotency_key: randomUUID(), items: [{ loan_id: l1, amount: 1000 }, { loan_id: l2, amount: 99999 }] }))
      .rejects.toThrow(/Regular Loan #2 \(LN-.*\): Amount exceeds/)
    expect(await count()).toBe(0)
    expect((await q(owner, `select count(*)::int n from public.payment_collections where borrower_id = $1`, [b]))[0].n).toBe(0)

    await expect(collect({ ...base, idempotency_key: randomUUID(), atm_withdrawal: 1500, items: [{ loan_id: l1, amount: 1000 }, { loan_id: l2, amount: 1000 }] }))
      .rejects.toThrow(/cannot be less than the total deducted \(PHP 2,000\.00\)/)
    await expect(collect({ ...base, idempotency_key: randomUUID(), items: [{ loan_id: l1, amount: 1000 }, { loan_id: foreign, amount: 1000 }] }))
      .rejects.toThrow(/same borrower/)
    await expect(collect({ ...base, idempotency_key: randomUUID(), items: [{ loan_id: l1, amount: 1000 }, { loan_id: l1, amount: 500 }] }))
      .rejects.toThrow(/listed twice/)
    await expect(collect({ ...base, idempotency_key: randomUUID(), items: [{ loan_id: l1, amount: 0 }] })).rejects.toThrow(/greater than zero/)
    await expect(collect({ ...base, idempotency_key: randomUUID(), items: [] })).rejects.toThrow(/at least one loan/)
    expect(await count()).toBe(0)

    // one transfer pays both loans: the reference is on the collection and carried by the first payment
    const res = await collect({ ...base, method: 'e_wallet', reference_no: 'GC-777', idempotency_key: randomUUID(),
      items: [{ loan_id: l1, amount: 1000 }, { loan_id: l2, amount: 500 }] })
    expect(res.payments).toHaveLength(2)
    expect(res.cash_returned).toBeNull()
    const refs = await q(owner, `select reference_no from public.loan_payments where collection_id = $1 order by created_at, payment_number`, [res.collection_id])
    expect(refs.map((r: any) => r.reference_no)).toEqual(['GC-777', null])
    // the same reference cannot be collected twice
    await expect(collect({ ...base, method: 'e_wallet', reference_no: 'gc-777', idempotency_key: randomUUID(), items: [{ loan_id: l1, amount: 100 }] }))
      .rejects.toThrow(/already exists/)
    // a plain single payment afterwards is not part of any collection
    const single = await rpc<any>(owner, 'record_payment', { p: JSON.stringify({ loan_id: l1, amount: 100, payment_date: day, method: 'cash', idempotency_key: randomUUID() }) })
    expect((await q(owner, `select collection_id from public.loan_payments where id = $1`, [single.payment_id]))[0].collection_id).toBeNull()
  })

  it('reversing one payment of a collection leaves the others posted', async () => {
    const b = await borrower()
    const release = await daysAgo(10)
    const l1 = await activeLoan(b, { principal: 5000, term_count: 2 }, release)
    const l2 = await activeLoan(b, { principal: 3000, term_count: 3 }, release)
    const res = await collect({ idempotency_key: randomUUID(), payment_date: await today(), method: 'cash', atm_withdrawal: 5000,
      items: [{ loan_id: l1, amount: 1000 }, { loan_id: l2, amount: 500 }] })
    await rpc(owner, 'reverse_payment', { p_payment_id: res.payments[1].payment_id, p_reason: 'Collected by mistake' })
    const rows = await q(owner, `select p.loan_id, p.status, r.is_void from public.loan_payments p join public.payment_receipts r on r.payment_id = p.id
      where p.collection_id = $1 order by p.payment_number`, [res.collection_id])
    expect(rows.map((r: any) => [r.status, r.is_void])).toEqual([['posted', false], ['reversed', true]])
  })
})
