// Existing borrower / loan migration: loans released before LendFlow continue their schedule.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { asService, asUser, createDb, createOrganization, createUser, one, type Db } from './harness'

let db: Db
let owner: string
let officer: string
let org: string
let today: string

const rpc = async <T = any>(user: string | null, fn: string, args: Record<string, unknown> = {}) => {
  const keys = Object.keys(args)
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`
  return asUser(db, user, async () => (await one<{ r: T }>(db, sql, keys.map((k) => args[k]))).r)
}
const q = async <T = any>(sql: string, params: unknown[] = []) => asUser(db, owner, async () => (await db.query<T>(sql, params)).rows)
const day = (n: number) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const monthsAgo = (n: number, dom = 10) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - n); d.setUTCDate(dom); return d.toISOString().slice(0, 10) }
const borrower = async (name: string) =>
  (await q<{ id: string }>(`insert into public.borrowers (first_name, last_name, mobile_number) values ($1, 'Lumang', $2) returning id`,
    [name, '0917' + String(Math.floor(Math.random() * 1e7)).padStart(7, '0')]))[0].id
const preview = (p: Record<string, unknown>) => rpc<any>(owner, 'preview_loan_migration', { p: JSON.stringify(p) })
const migrate = (p: Record<string, unknown>, user = owner) => rpc<any>(user, 'migrate_existing_loan', { p: JSON.stringify({ idempotency_key: randomUUID(), ...p }) })
const loan = async (id: string) => (await q(`select *, migration_as_of::text as as_of_txt, actual_release_date::text as rel, next_due_date::text as next_due from public.v_loans where id = $1`, [id]))[0]
const inst = (id: string) => q(`select *, due_date::text as due, paid_at::text as paid_on from public.v_installments where loan_id = $1 order by installment_no`, [id])
const pay = (loanId: string, amount: number, extra: Record<string, unknown> = {}) =>
  rpc<any>(owner, 'record_payment', { p: JSON.stringify({ loan_id: loanId, amount, method: 'cash', idempotency_key: randomUUID(), ...extra }) })
const report = (name: string, from = '2020-01-01', to = today) => rpc<any>(owner, 'get_report', { p_report: name, p_from: from, p_to: to })
const n = (v: unknown) => Number(v)

/** every balance must agree: loan totals, installments, ledger and history */
async function assertBooks(id: string) {
  const l = await loan(id)
  const x = (await q(`select
      (select coalesce(sum(principal_due - principal_paid), 0) from public.loan_installments where loan_id = $1 and status <> 'rescheduled') as op,
      (select coalesce(sum(interest_due - interest_paid - interest_waived), 0) from public.loan_installments where loan_id = $1 and status <> 'rescheduled') as oi,
      (select coalesce(sum(penalty_due - penalty_paid - penalty_waived), 0) from public.loan_installments where loan_id = $1 and status <> 'rescheduled') as pen,
      (select sum(principal_due) from public.loan_installments where loan_id = $1) as p,
      (select balance_total from public.financial_ledger where loan_id = $1 order by entry_no desc limit 1) as led,
      (select coalesce(sum(amount), 0) from public.loan_payments where loan_id = $1 and status = 'posted') as paid,
      (select coalesce(sum(principal_amount + interest_amount + penalty_amount), 0) from public.payment_allocations where loan_id = $1) as alloc,
      (select coalesce(sum(cash_delta), 0) from public.financial_ledger where loan_id = $1 and entry_type in ('opening_balance', 'disbursement', 'loan_booked')) as cash`, [id]))[0]
  expect(n(x.op)).toBe(n(l.outstanding_principal))
  expect(n(x.oi)).toBe(n(l.outstanding_interest))
  expect(n(x.pen)).toBe(n(l.outstanding_penalties))
  expect(n(x.p)).toBe(n(l.principal))
  expect(n(x.led)).toBe(n(l.total_outstanding))
  expect(n(x.paid)).toBe(n(l.total_paid))
  expect(n(x.alloc)).toBe(n(l.total_paid))
  expect(n(x.cash)).toBe(0)
  return l
}

beforeAll(async () => {
  db = await createDb()
  owner = await createUser(db, 'owner@mig.ph', 'Maria Santos')
  const admin = await createUser(db, 'root@lendflow.ph', 'Platform Admin')
  await asService(db, () => db.query('select public.lf_grant_platform_admin($1)', [admin]))
  org = await createOrganization(db, owner, { name: 'Migration Lending', city: 'Davao' })
  await rpc(admin, 'platform_set_lending_mode', { p_org: org, p_mode: 'simplified' })
  officer = await createUser(db, 'officer@mig.ph', 'Lea Bautista', { organization_id: org, role: 'loan_officer' })
  today = (await q<{ d: string }>(`select public.lf_today()::text as d`))[0].d
})

describe('migrating an active loan with its payment history', () => {
  let id: string
  const terms = () => ({
    principal: 12000, interest_rate: 2, loan_date: monthsAgo(4), first_due_date: monthsAgo(3), repayment_frequency: 'monthly', term_months: 6,
    original_reference: 'Notebook 3, p. 14',
    payments: [
      { payment_date: monthsAgo(3), amount: 2240, method: 'cash' },
      { payment_date: monthsAgo(2, 12), amount: 2240, method: 'e_wallet', reference_no: 'GC-1' },
      { payment_date: monthsAgo(1), amount: 1000, method: 'cash' },
    ],
  })

  it('previews the balance and the remaining schedule without saving anything', async () => {
    const pv = await preview(terms())
    expect(n(pv.totals.total_repayment)).toBe(13440) // 12,000 + 2% x 6 months
    expect(n(pv.totals.paid)).toBe(5480)
    expect(n(pv.totals.outstanding_balance)).toBe(7960)
    expect(pv.totals.installments_paid).toBe(2)
    expect(pv.totals.installments_remaining).toBe(4)
    expect(pv.schedule[2]).toMatchObject({ status: 'partially_paid', amount_paid: 1000, remaining: 1240 })
    expect(pv.schedule_adjusted).toBe(false)
    expect(n((await q(`select count(*) as c from public.loans`))[0].c)).toBe(0)
  })

  it('records it as an active loan with its original date and no disbursement', async () => {
    const b = await borrower('Ana')
    const r = await migrate({ ...terms(), borrower_id: b })
    id = r.id
    const l = await assertBooks(id)
    expect(l).toMatchObject({ status: 'active', is_migrated: true, rel: monthsAgo(4) })
    expect(n(l.total_installments)).toBe(6)
    expect(n(l.paid_installments)).toBe(2)
    expect(n(l.total_outstanding)).toBe(7960)
    const led = await q(`select entry_type, cash_delta, balance_total from public.financial_ledger where loan_id = $1`, [id])
    expect(led).toHaveLength(1)
    expect(led[0].entry_type).toBe('opening_balance')
    expect(n(led[0].cash_delta)).toBe(0)
    // history is visible but has no LendFlow receipt
    expect(n((await q(`select count(*) as c from public.loan_payments where loan_id = $1 and is_migrated`, [id]))[0].c)).toBe(3)
    expect(n((await q(`select count(*) as c from public.payment_receipts r join public.loan_payments p on p.id = r.payment_id where p.loan_id = $1`, [id]))[0].c)).toBe(0)
    const rows = await inst(id)
    expect(rows[0].paid_on).toBe(monthsAgo(3))
    expect(rows[1].paid_on).toBe(monthsAgo(2, 12))
  })

  it('returns the same loan when the request is repeated, and stops a second entry of the same loan', async () => {
    const b = await borrower('Berto')
    const key = randomUUID()
    const a = await migrate({ ...terms(), payments: [], borrower_id: b, idempotency_key: key })
    const again = await migrate({ ...terms(), payments: [], borrower_id: b, idempotency_key: key })
    expect(again).toMatchObject({ id: a.id, duplicate: true })
    await expect(migrate({ ...terms(), payments: [], borrower_id: b })).rejects.toThrow(/POSSIBLE_DUPLICATE/)
    const other = await migrate({ ...terms(), payments: [], borrower_id: b, confirm_duplicate: true })
    expect(other.id).not.toBe(a.id)
    for (const x of [a.id, other.id]) await rpc(owner, 'void_loan_migration', { p_loan_id: x, p_reason: 'test' })
  })

  it('continues the original schedule: the next payment goes to the partly paid installment', async () => {
    const before = await inst(id)
    const r = await pay(id, 1240)
    expect(r.receipt_number).toMatch(/^OR-/)
    const rows = await inst(id)
    expect(rows[2].status).toBe('paid')
    expect(rows[3].status).toBe(before[3].status)
    expect(rows.map((x: any) => x.due)).toEqual(before.map((x: any) => x.due))
    const l = await assertBooks(id)
    expect(n(l.total_paid)).toBe(6720)
  })

  it('counts only money collected in LendFlow as collections, and the whole balance as receivable', async () => {
    const col = await report('total_collections')
    expect(col.rows.map((x: any) => n(x.amount))).toEqual([1240])
    expect((await report('loans_released')).rows).toHaveLength(0)
    const cash = await report('monthly_cash', day(-200), today)
    expect(n(cash.totals.released)).toBe(0)
    expect(n(cash.totals.collected)).toBe(1240)
    const rec = await report('outstanding_receivables')
    expect(n(rec.totals.total_outstanding)).toBe(6720)
    const mig = await report('migrated_loans')
    expect(mig.rows).toHaveLength(1)
    expect(mig.rows[0]).toMatchObject({ reference: 'Notebook 3, p. 14' })
    expect(n(mig.rows[0].opening_balance) - n(mig.rows[0].collected_since)).toBe(n(mig.rows[0].total_outstanding))
    const d = await rpc<any>(owner, 'dashboard_summary', { p_from: day(-300), p_to: today })
    expect(n(d.financial.capital_released_all_time)).toBe(0)
    expect(n(d.financial.remaining_receivables)).toBe(6720)
    expect(n(d.financial.migrated_opening_balance)).toBe(7960)
    expect(n(d.collections.total)).toBe(1240)
    const c = await rpc<any>(owner, 'collections_summary')
    expect(n(c.collected_today)).toBe(1240)
    expect(n(c.receivables)).toBe(6720)
    const perf = await report('borrower_performance')
    expect(perf.rows.find((x: any) => x.borrower_name.startsWith('Ana'))).toMatchObject({ on_time: 1 }) // the first was paid on its due date
  })

  it('refuses payments that are already part of the balance, and reversing the history', async () => {
    await expect(pay(id, 100, { payment_date: day(-1) })).rejects.toThrow(/already included in the balance|date order/)
    const h = (await q(`select id from public.loan_payments where loan_id = $1 and is_migrated order by payment_date desc limit 1`, [id]))[0].id
    await expect(rpc(owner, 'reverse_payment', { p_payment_id: h, p_reason: 'x' })).rejects.toThrow()
    await expect(rpc(owner, 'void_loan_migration', { p_loan_id: id, p_reason: 'typo' })).rejects.toThrow(/already recorded/)
  })

  it('can be paid off and completed', async () => {
    const l = await loan(id)
    await pay(id, n(l.total_outstanding))
    const done = await assertBooks(id)
    expect(done.status).toBe('completed')
    expect((await report('completed_loans')).rows).toHaveLength(1)
  })
})

describe('when the manual records differ from the computed schedule', () => {
  it('accepts only a total paid and spreads the stated balance over the remaining installments', async () => {
    const b = await borrower('Carlo')
    const p = { borrower_id: b, principal: 10000, interest_rate: 3, loan_date: monthsAgo(3), first_due_date: monthsAgo(2), repayment_frequency: 'monthly',
      term_months: 5, total_paid: 4700, outstanding_balance: 7000 }
    const pv = await preview(p)
    expect(n(pv.computed.total_repayment)).toBe(11500)
    expect(n(pv.totals.total_interest)).toBe(1700) // 4,700 + 7,000 - 10,000
    expect(pv.warnings.join(' ')).toMatch(/Your records give a total of PHP 11,700\.00/)
    const r = await migrate(p)
    const l = await assertBooks(r.id)
    expect(n(l.total_outstanding)).toBe(7000)
    // the dates of the settled installments are unknown: neither on time nor late
    const perf = (await report('borrower_performance')).rows.find((x: any) => x.borrower_name.startsWith('Carlo'))
    expect(perf).toMatchObject({ on_time: 0, late: 0 })
    const quote = await rpc<any>(owner, 'get_settlement_quote', { p_loan_id: r.id })
    expect(n(quote.total)).toBeLessThanOrEqual(7000)
    expect(n(quote.principal)).toBe(n(l.outstanding_principal))
    await pay(r.id, n(quote.total), { payment_type: 'settlement' })
    expect((await assertBooks(r.id)).status).toBe('completed')
  })

  it('uses the remaining installments typed by the lender', async () => {
    const b = await borrower('Dina')
    const p = { borrower_id: b, principal: 6000, interest_rate: 5, loan_date: monthsAgo(2), repayment_frequency: 'weekly', term_count: 12, total_paid: 2000,
      remaining_schedule: [{ due_date: day(3), amount: 1500 }, { due_date: day(10), amount: 1500 }, { due_date: day(17), amount: 2000.55 }] }
    const r = await migrate(p)
    const l = await assertBooks(r.id)
    expect(n(l.total_outstanding)).toBe(5000.55)
    expect(l.next_due).toBe(day(3))
    expect(n(l.next_due_amount)).toBe(1500)
    const open = (await inst(r.id)).filter((x: any) => x.status !== 'paid')
    expect(open.map((x: any) => [x.due, n(x.amount_remaining)])).toEqual([[day(3), 1500], [day(10), 1500], [day(17), 2000.55]])
    await expect(preview({ ...p, outstanding_balance: 4000 })).rejects.toThrow(/add up to PHP 5,000\.55/)
  })

  it('explains impossible figures', async () => {
    const base = { principal: 10000, interest_rate: 2, loan_date: monthsAgo(3), repayment_frequency: 'monthly', term_months: 5 }
    await expect(preview({ ...base, total_paid: 3000, outstanding_balance: 2000 })).rejects.toThrow(/less than the original loan amount/)
    await expect(preview({ ...base, total_paid: 11000 })).rejects.toThrow(/no outstanding balance/)
    await expect(preview({ ...base, total_paid: 20000 })).rejects.toThrow(/more than the total to repay/)
    await expect(preview({ ...base, loan_date: day(5) })).rejects.toThrow(/cannot be after the balance date/)
    await expect(preview({ ...base, loan_date: '' })).rejects.toThrow(/original loan date/)
    await expect(preview({ ...base, as_of: day(1) })).rejects.toThrow(/cannot be in the future/)
    await expect(preview({ ...base, payments: [{ payment_date: monthsAgo(5), amount: 10 }] })).rejects.toThrow(/between the loan date/)
    await expect(preview({ ...base, payments: [{ payment_date: '', amount: 10 }] })).rejects.toThrow(/date of each past payment/)
    await expect(preview({ ...base, interest_rate: '' })).rejects.toThrow(/interest rate/)
  })
})

describe('overdue installments and penalties', () => {
  it('keeps the original due dates and charges new penalties only after the balance date', async () => {
    const b = await borrower('Elmo')
    const r = await migrate({ borrower_id: b, principal: 10000, interest_rate: 2, loan_date: monthsAgo(6), first_due_date: monthsAgo(5), repayment_frequency: 'monthly',
      term_months: 10, total_paid: 2400, unpaid_penalties: 150 })
    const l = await assertBooks(r.id)
    expect(n(l.outstanding_penalties)).toBe(150)
    expect(n(l.overdue_count)).toBeGreaterThanOrEqual(2)
    expect(l.days_overdue).toBeGreaterThan(60)
    const od = (await report('overdue_accounts')).rows.find((x: any) => x.borrower_name.startsWith('Elmo'))
    expect(n(od.penalties)).toBe(150) // nothing is charged again for the months before the migration
    // the penalty already owed is collected first, like on any other loan
    const p = await pay(r.id, 150)
    expect(n(p.penalty_applied)).toBe(150)
    await assertBooks(r.id)
    const future = (await one<{ r: string }>(db, `select public.lf_projected_penalty(i.id, $2::date + 30)::text as r from public.loan_installments i
      where i.loan_id = $1 and i.status = 'pending' order by i.installment_no limit 1`, [r.id, today])).r
    expect(n(future)).toBe(36) // 1,200 x 3% x 30 days, from the balance date
  })

  it('can turn penalties off for a loan whose agreement has none', async () => {
    const b = await borrower('Fe')
    const r = await migrate({ borrower_id: b, principal: 5000, interest_rate: 2, loan_date: monthsAgo(4), repayment_frequency: 'monthly', term_months: 4, penalty_enabled: false })
    expect((await loan(r.id)).penalty_enabled).toBe(false)
  })
})

describe('other loan types, renewal and permissions', () => {
  it('supports cash advances, diminishing balance and semi-monthly pay days', async () => {
    const b = await borrower('Gina')
    const ca = await migrate({ borrower_id: b, loan_type: 'cash_advance', principal: 5000, interest_rate: 5, loan_date: day(-20), collection_date: day(5), total_paid: 1000 })
    const l = await assertBooks(ca.id)
    expect(l).toMatchObject({ loan_type: 'cash_advance', next_due: day(5) })
    expect(n(l.total_outstanding)).toBe(4250)
    const dim = await migrate({ borrower_id: b, principal: 20000, interest_rate: 3, interest_method: 'diminishing', loan_date: monthsAgo(3), repayment_frequency: 'monthly', term_months: 12, total_paid: 4018.48 })
    await assertBooks(dim.id)
    const semi = await migrate({ borrower_id: b, principal: 9000, interest_rate: 2, loan_date: monthsAgo(2, 1), repayment_frequency: 'semimonthly', pay_days: [15, 30], term_months: 4, total_paid: 2430 })
    await assertBooks(semi.id)
  })

  it('can be renewed like any other loan', async () => {
    const b = await borrower('Hilda')
    const r = await migrate({ borrower_id: b, principal: 10000, interest_rate: 2, loan_date: monthsAgo(3), first_due_date: monthsAgo(2), repayment_frequency: 'monthly', term_months: 5, total_paid: 4400 })
    const st = await rpc<any>(owner, 'simplified_borrower_status', { p_borrower_id: b })
    expect(JSON.stringify(st)).toContain(r.loan_number)
    const ren = await rpc<any>(owner, 'create_simplified_loan', { p: JSON.stringify({ transaction_type: 'renewal', borrower_id: b, renew_loan_ids: [r.id], principal: 20000, term_months: 6, save_as_draft: true, idempotency_key: randomUUID() }) })
    expect(n(ren.renewal_deduction)).toBeGreaterThan(5999)
    await expect(rpc(owner, 'void_loan_migration', { p_loan_id: r.id, p_reason: 'x' })).rejects.toThrow(/being renewed/)
  })

  it('undoes a migration entered by mistake and leaves no balance behind', async () => {
    const before = n((await report('outstanding_receivables')).totals.total_outstanding)
    const b = await borrower('Ivy')
    const p = { borrower_id: b, principal: 8000, interest_rate: 2, loan_date: monthsAgo(3), repayment_frequency: 'monthly', term_months: 4,
      payments: [{ payment_date: monthsAgo(2), amount: 2160, method: 'bank_transfer', reference_no: 'BPI-77' }] }
    const r = await migrate(p)
    await rpc(owner, 'void_loan_migration', { p_loan_id: r.id, p_reason: 'Wrong amount' })
    const l = await loan(r.id)
    expect(l.status).toBe('cancelled')
    expect(n(l.total_outstanding)).toBe(0)
    expect(n((await report('outstanding_receivables')).totals.total_outstanding)).toBe(before)
    expect((await report('migrated_loans')).rows.some((x: any) => x.loan_number === r.loan_number)).toBe(false)
    expect(n((await q(`select count(*) as c from public.v_installments where loan_id = $1 and display_status <> 'rescheduled'`, [r.id]))[0].c)).toBe(0)
    // the corrected entry is accepted, including the same reference number
    const ok = await migrate(p)
    await assertBooks(ok.id)
  })

  it('is limited to the owner, admins and staff the owner allows', async () => {
    const p = { principal: 5000, interest_rate: 2, loan_date: monthsAgo(2), repayment_frequency: 'monthly', term_months: 4 }
    await expect(rpc(officer, 'preview_loan_migration', { p: JSON.stringify(p) })).rejects.toThrow(/permission/)
    await expect(rpc(null, 'migrate_existing_loan', { p: JSON.stringify(p) })).rejects.toThrow()
    await expect(asUser(db, owner, () => db.query(`insert into public.loan_migrations (loan_id) values (gen_random_uuid())`))).rejects.toThrow()
    const admins = await q(`select role from public.role_permissions where permission = 'loans.migrate'`)
    expect(admins.map((x: any) => x.role).sort()).toEqual(['admin', 'owner'])
  })
})

describe('any plausible record keeps the books balanced', () => {
  it('holds for 60 random loans', async () => {
    let seed = 7
    const rnd = (a: number, b: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return a + Math.floor((seed / 2147483648) * (b - a + 1)) }
    const b = await borrower('Random')
    for (let i = 0; i < 60; i++) {
      const principal = rnd(10, 900) * 100 + rnd(0, 99) / 100
      const p: Record<string, unknown> = {
        borrower_id: b, confirm_duplicate: true, principal, interest_rate: rnd(0, 60) / 10, interest_method: rnd(0, 1) ? 'flat' : 'diminishing',
        loan_date: day(-rnd(20, 400)), repayment_frequency: ['monthly', 'semimonthly', 'weekly', 'daily'][rnd(0, 3)], term_months: rnd(1, 14),
      }
      const total = n((await preview({ ...p, total_paid: 0 })).totals.total_repayment)
      const paid = Math.round(total * rnd(0, 97)) / 100
      const kind = rnd(0, 2)
      if (kind === 0 || paid < 1) p.total_paid = paid
      else {
        const a = Math.round(paid * rnd(1, 99)) / 100
        p.payments = [a, Math.round((paid - a) * 100) / 100].filter((x) => x > 0).map((amount, k) => ({ payment_date: day(k - 10), amount }))
      }
      if (rnd(0, 1)) p.outstanding_balance = Math.max(Math.round((principal - paid) * 100) / 100, 1) + rnd(0, 50000) / 100
      const r = await migrate(p)
      const l = await assertBooks(r.id)
      if (p.outstanding_balance) expect(n(l.total_outstanding)).toBeCloseTo(n(p.outstanding_balance), 2)
      for (const x of await inst(r.id)) {
        expect(n(x.principal_due)).toBeGreaterThanOrEqual(0)
        expect(n(x.interest_due)).toBeGreaterThanOrEqual(0)
      }
    }
  }, 60000)
})
