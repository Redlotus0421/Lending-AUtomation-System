// Importing many existing loans from one file: one row per loan. This module turns the rows of the file
// into the same input the Migrate Existing Loan page sends; it knows nothing about files or the server.
import { normalizePhMobile } from '@/lib/format'
import type { MigrationInput } from '@/services/migration'

export type Cell = string | number | boolean | Date | null | undefined
type Key =
  | 'first_name' | 'middle_name' | 'last_name' | 'mobile' | 'address' | 'employer'
  | 'loan_type' | 'principal' | 'rate' | 'loan_date' | 'first_due' | 'frequency' | 'payments_count'
  | 'total_paid' | 'last_paid' | 'balance' | 'penalties' | 'reference' | 'notes'

export type Column = {
  key: Key; title: string; width: number
  kind: 'text' | 'money' | 'date' | 'number'
  required?: boolean
  help: string
  /** other headings people use for the same thing (compared without spaces, case and punctuation) */
  aliases?: string[]
}

/** The template, left to right. */
export const COLUMNS: Column[] = [
  { key: 'first_name', title: 'First name', width: 16, kind: 'text', required: true, help: 'Borrower’s first name.' },
  { key: 'middle_name', title: 'Middle name', width: 16, kind: 'text', help: 'Optional.' },
  { key: 'last_name', title: 'Last name', width: 16, kind: 'text', required: true, help: 'Borrower’s last name.', aliases: ['surname'] },
  { key: 'mobile', title: 'Mobile number', width: 16, kind: 'text', required: true, help: 'PH mobile number, e.g. 0917 123 4567. Use the same name and number on every row of the same borrower.', aliases: ['mobile', 'contactnumber', 'cellphone', 'phone'] },
  { key: 'address', title: 'Address', width: 28, kind: 'text', help: 'Optional. Used only when the borrower is new.' },
  { key: 'employer', title: 'Company / employer', width: 20, kind: 'text', help: 'Optional. Used only when the borrower is new.', aliases: ['employer', 'company'] },
  { key: 'loan_type', title: 'Loan type', width: 15, kind: 'text', help: 'Installment or Cash advance. Blank means Installment.', aliases: ['type'] },
  { key: 'principal', title: 'Original loan amount', width: 18, kind: 'money', required: true, help: 'The amount first lent, not the balance.', aliases: ['loanamount', 'principal', 'amount'] },
  { key: 'rate', title: 'Interest rate %', width: 14, kind: 'number', required: true, help: 'Installment: percent per month, e.g. 5. Cash advance: one-time percent for the whole period.', aliases: ['interest', 'interestrate', 'rate'] },
  { key: 'loan_date', title: 'Loan date', width: 15, kind: 'date', required: true, help: 'The day the money was given, e.g. Oct 15, 2026.', aliases: ['releasedate', 'dateofloan', 'originalloandate'] },
  { key: 'first_due', title: 'First due date', width: 15, kind: 'date', required: true, help: 'Date of the first payment. Cash advance: the collection date.', aliases: ['firstduedateorcollectiondate', 'collectiondate', 'duedate'] },
  { key: 'frequency', title: 'Payment schedule', width: 17, kind: 'text', help: 'Daily, Weekly, Twice a month or Monthly. Blank means Monthly. Leave blank for a cash advance.', aliases: ['frequency', 'paymentfrequency', 'repaymentfrequency'] },
  { key: 'payments_count', title: 'Number of payments', width: 18, kind: 'number', required: true, help: 'All payments of the loan, paid and unpaid, e.g. 6. Leave blank for a cash advance.', aliases: ['term', 'installments', 'numberofinstallments'] },
  { key: 'total_paid', title: 'Total already paid', width: 17, kind: 'money', help: 'Everything the borrower has paid so far. If you only know the balance, leave this blank and fill in the balance.', aliases: ['totalpaid', 'paid', 'amountpaid'] },
  { key: 'last_paid', title: 'Last payment date', width: 16, kind: 'date', help: 'Optional.', aliases: ['lastpaid'] },
  { key: 'balance', title: 'Outstanding balance', width: 18, kind: 'money', help: 'What the borrower still owes, without penalties. Leave blank to let LendFlow compute it.', aliases: ['balance', 'remainingbalance'] },
  { key: 'penalties', title: 'Unpaid penalties', width: 15, kind: 'money', help: 'Optional. On top of the balance.', aliases: ['penalties', 'penalty'] },
  { key: 'reference', title: 'Old reference no.', width: 17, kind: 'text', help: 'Optional. Your notebook page or old loan number.', aliases: ['reference', 'referenceno', 'oldreference'] },
  { key: 'notes', title: 'Notes', width: 26, kind: 'text', help: 'Optional.', aliases: ['remarks'] },
]
export const MAX_ROWS = 500

export type ImportBorrower = { first_name: string; middle_name: string | null; last_name: string; mobile_number: string; address_line: string | null; employer_name: string | null }
export type ImportRow = {
  /** row number as shown in the spreadsheet */
  line: number
  borrower: ImportBorrower
  name: string
  input: MigrationInput
  /** the file gives a balance but not what was paid: the paid amount follows from the computed total */
  paidFromBalance: boolean
  problems: string[]
}

const squash = (v: Cell) => String(v ?? '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '')
const text = (v: Cell) => (v instanceof Date ? iso(v) : String(v ?? '').trim().replace(/\s+/g, ' '))
const iso = (d: Date) => d.toISOString().slice(0, 10)
const blank = (v: Cell) => v === null || v === undefined || (typeof v === 'string' && !v.trim())

/** Amount or percent: 12,000 · ₱12,000.50 · PHP 500 · 5%. null = not a number */
export function readNumber(v: Cell): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const s = v.replace(/php|₱|%|,|\s/gi, '')
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : null
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const valid = (y: number, m: number, d: number) => {
  const x = new Date(Date.UTC(y, m - 1, d))
  return y >= 1990 && y <= 2100 && x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? iso(x) : null
}
const year = (s: string) => (s.length === 2 ? 2000 + Number(s) : Number(s))

/** Excel dates, 2026-12-15, Dec 15 2026, 15 Dec 2026, 12/15/2026 (month first, unless that cannot be). null = not a date */
export function readDate(v: Cell): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : iso(v)
  // a date cell formatted as a plain number: days since 1900 as Excel counts them
  if (typeof v === 'number') return v > 32000 && v < 75000 ? iso(new Date(Math.round((v - 25569) * 86400000))) : null
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s)
  if (m) return valid(Number(m[1]), Number(m[2]), Number(m[3]))
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(s)
  if (m) return Number(m[1]) > 12 ? valid(year(m[3]), Number(m[2]), Number(m[1])) : valid(year(m[3]), Number(m[1]), Number(m[2]))
  m = /^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(s)
  if (m) return valid(Number(m[3]), MONTHS.indexOf(m[1]) + 1, Number(m[2]))
  m = /^(\d{1,2})[\s-]+([a-z]{3})[a-z]*\.?,?[\s-]+(\d{4}|\d{2})$/.exec(s)
  if (m) return valid(year(m[3]), MONTHS.indexOf(m[2]) + 1, Number(m[1]))
  return null
}

const FREQUENCY: Record<string, string> = {
  daily: 'daily', everyday: 'daily', weekly: 'weekly', everyweek: 'weekly',
  twiceamonth: 'semimonthly', semimonthly: 'semimonthly', '15th30th': 'semimonthly', '1530': 'semimonthly', '15and30': 'semimonthly', kinsenas: 'semimonthly',
  monthly: 'monthly', everymonth: 'monthly',
}
/** The two days of the month a twice-a-month loan is collected, from its first due date. */
const payDays = (firstDue: string): [number, number] => {
  const d = Number(firstDue.slice(8))
  if (d === 15 || d >= 28) return [15, 30]
  return d < 15 ? [d, d + 15] : [d - 15, d]
}

export type Parsed = { rows: ImportRow[]; error?: string }

/** Reads the first table that has the template's headings; text above it and blank rows are skipped. */
export function parseRows(table: Cell[][], today: string): Parsed {
  const keys = new Map<string, Key>()
  for (const c of COLUMNS) for (const n of [c.title, ...(c.aliases ?? [])]) keys.set(squash(n), c.key)
  let head = -1
  let at = new Map<Key, number>()
  for (let i = 0; i < Math.min(table.length, 20) && head < 0; i++) {
    const found = new Map<Key, number>()
    table[i].forEach((c, col) => { const k = keys.get(squash(c)); if (k && !found.has(k)) found.set(k, col) })
    if (found.has('first_name') && found.has('last_name') && found.has('principal')) { head = i; at = found }
  }
  if (head < 0) return { rows: [], error: 'This file does not have the template’s headings. Download the template and copy your records into it.' }
  const missing = COLUMNS.filter((c) => c.required && !at.has(c.key)).map((c) => c.title)
  if (missing.length) return { rows: [], error: `These columns are missing: ${missing.join(', ')}. Download the template again and keep its headings.` }

  const body = table.map((r, i) => ({ r, line: i + 1 })).slice(head + 1).filter(({ r }) => r.some((c) => !blank(c)))
  if (!body.length) return { rows: [], error: 'The file has no loans yet. Fill in one row for each loan below the headings.' }
  if (body.length > MAX_ROWS) return { rows: [], error: `The file has ${body.length} loans. Import at most ${MAX_ROWS} at a time.` }

  const rows = body.map(({ r, line }): ImportRow => {
    const problems: string[] = []
    const cell = (k: Key): Cell => (at.has(k) ? r[at.get(k)!] : undefined)
    const title = (k: Key) => COLUMNS.find((c) => c.key === k)!.title
    const number = (k: Key, o: { min?: number; needed?: boolean } = {}) => {
      const v = cell(k)
      if (blank(v)) { if (o.needed) problems.push(`${title(k)} is missing`); return null }
      const n = readNumber(v)
      if (n === null) { problems.push(`${title(k)} “${text(v)}” is not a number`); return null }
      if (n < (o.min ?? 0)) { problems.push(`${title(k)} must be ${o.min ? 'more than zero' : 'zero or more'}`); return null }
      return n
    }
    const date = (k: Key, needed: boolean) => {
      const v = cell(k)
      if (blank(v)) { if (needed) problems.push(`${title(k)} is missing`); return null }
      const d = readDate(v)
      if (!d) problems.push(`${title(k)} “${text(v)}” is not a date (write it like Dec 15, 2026)`)
      return d
    }

    const borrower: ImportBorrower = {
      first_name: text(cell('first_name')), middle_name: text(cell('middle_name')) || null, last_name: text(cell('last_name')),
      mobile_number: normalizePhMobile(text(cell('mobile'))), address_line: text(cell('address')) || null, employer_name: text(cell('employer')) || null,
    }
    if (!borrower.first_name) problems.push('First name is missing')
    if (!borrower.last_name) problems.push('Last name is missing')
    if (!borrower.mobile_number) problems.push('Mobile number is missing')
    else if (!/^\+639\d{9}$/.test(borrower.mobile_number)) problems.push(`Mobile number “${text(cell('mobile'))}” is not a PH mobile number (e.g. 0917 123 4567)`)

    const type = squash(cell('loan_type'))
    const ca = ['cashadvance', 'ca', 'advance'].includes(type)
    if (type && !ca && !['installment', 'installmentloan', 'loan', 'regular'].includes(type)) problems.push(`Loan type “${text(cell('loan_type'))}” must be Installment or Cash advance`)

    const principal = number('principal', { min: 0.01, needed: true })
    const rate = number('rate', { needed: true })
    const loanDate = date('loan_date', true)
    const firstDue = date('first_due', true)
    if (loanDate && loanDate > today) problems.push('Loan date is in the future')
    if (loanDate && firstDue && firstDue <= loanDate) problems.push('First due date must be after the loan date')

    let frequency = 'monthly'
    let count: number | null = null
    if (!ca) {
      const f = squash(cell('frequency'))
      if (f && !FREQUENCY[f]) problems.push(`Payment schedule “${text(cell('frequency'))}” must be Daily, Weekly, Twice a month or Monthly`)
      frequency = FREQUENCY[f] ?? 'monthly'
      count = number('payments_count', { min: 1, needed: true })
      if (count !== null && !Number.isInteger(count)) problems.push('Number of payments must be a whole number')
    }
    const paid = number('total_paid')
    const lastPaid = date('last_paid', false)
    const balance = number('balance')
    const penalties = number('penalties')
    if (balance === 0) problems.push('The balance is zero: a fully paid loan has nothing left to collect, so it is not imported')

    return {
      line, borrower, name: [borrower.first_name, borrower.middle_name, borrower.last_name].filter(Boolean).join(' '), problems,
      paidFromBalance: balance !== null && paid === null,
      input: {
        loan_type: ca ? 'cash_advance' : 'installment', principal: principal ?? 0, interest_rate: rate ?? 0, loan_date: loanDate ?? '',
        original_reference: text(cell('reference')) || null, notes: text(cell('notes')) || null,
        ...(ca ? { collection_date: firstDue } : {
          rate_period: 'monthly', repayment_frequency: frequency, first_due_date: firstDue, term_count: count ?? undefined,
          ...(frequency === 'semimonthly' && firstDue ? { pay_days: payDays(firstDue) } : {}),
        }),
        ...(paid ? { total_paid: paid, last_payment_date: lastPaid } : {}),
        outstanding_balance: balance, unpaid_penalties: penalties,
      },
    }
  })
  return { rows }
}

// ---------------------------------------------------------------------------
// Matching the rows with the borrowers already registered
// ---------------------------------------------------------------------------
export type KnownBorrower = { id: string; first_name: string; last_name: string; full_name: string; mobile_number: string; status: string }
export type Match = { borrowerId: string | null; problem?: string; warning?: string }

const nameKey = (b: { first_name: string; last_name: string }) => `${squash(b.first_name)}|${squash(b.last_name)}`
/** Rows with the same name and number are the same person. */
export const personKey = (b: ImportBorrower) => `${nameKey(b)}|${b.mobile_number}`

/** The same name and number is the same person. Only one of the two matching is left for the lender to judge. */
export function matchBorrower(b: ImportBorrower, known: KnownBorrower[]): Match {
  const same = known.find((k) => k.mobile_number === b.mobile_number && nameKey(k) === nameKey(b))
  if (same) {
    return same.status === 'archived' ? { borrowerId: null, problem: `${same.full_name} is archived. Restore the borrower first.` } : { borrowerId: same.id }
  }
  const byName = known.find((k) => nameKey(k) === nameKey(b))
  if (byName) return { borrowerId: null, warning: `${byName.full_name} is already registered with another number (${byName.mobile_number}). Tick only if this is a different person; otherwise use that number in the file.` }
  const byMobile = known.find((k) => k.mobile_number === b.mobile_number)
  if (byMobile) return { borrowerId: null, warning: `This number already belongs to ${byMobile.full_name}. Tick only if this is a different person; otherwise use that name in the file.` }
  return { borrowerId: null }
}

/** Lines that repeat an earlier row: same person, amount and loan date. */
export function repeatedLines(rows: ImportRow[]): Map<number, number> {
  const seen = new Map<string, number>()
  const out = new Map<number, number>()
  for (const r of rows) {
    const k = `${personKey(r.borrower)}|${r.input.principal}|${r.input.loan_date}`
    if (seen.has(k)) out.set(r.line, seen.get(k)!)
    else seen.set(k, r.line)
  }
  return out
}

/** Comma, semicolon or tab separated text (Excel and Google Sheets exports), with quoted cells. */
export function parseCsv(src: string): string[][] {
  const s = src.replace(/^﻿/, '')
  const first = s.slice(0, s.search(/\r?\n|$/))
  const sep = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0]
  const rows: string[][] = [[]]
  let cell = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++ }
      else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"') quoted = true
    else if (c === sep) { rows[rows.length - 1].push(cell); cell = '' }
    else if (c === '\n') { rows[rows.length - 1].push(cell); cell = ''; rows.push([]) }
    else if (c !== '\r') cell += c
  }
  rows[rows.length - 1].push(cell)
  return rows
}
