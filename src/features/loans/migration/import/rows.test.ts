import { describe, expect, it } from 'vitest'
import writeXlsxFile from 'write-excel-file/node'
import { readLoanFile, templateSheets } from './files'
import { COLUMNS, matchBorrower, parseCsv, parseRows, readDate, readNumber, repeatedLines, type Cell, type KnownBorrower } from './rows'

const TODAY = '2026-12-13'
const HEAD = COLUMNS.map((c) => (c.required ? `${c.title} *` : c.title))
const row = (o: Record<string, Cell>) => COLUMNS.map((c) => o[c.key])
const ok = { first_name: 'Juan', last_name: 'Dela Cruz', mobile: '0917 123 4567', principal: 15000, rate: 4, loan_date: new Date('2026-10-15'), first_due: new Date('2026-11-15'), payments_count: 6 }
const one = (o: Record<string, Cell> = {}) => parseRows([HEAD, row({ ...ok, ...o })], TODAY).rows[0]

describe('dates and amounts as people write them', () => {
  it('reads the usual date styles, month first', () => {
    for (const d of ['2026-12-05', '12/05/2026', '12/5/26', 'Dec 5, 2026', 'December 5 2026', '5 Dec 2026', '5-Dec-26', new Date('2026-12-05'), 46361]) expect(readDate(d), String(d)).toBe('2026-12-05')
    expect(readDate('25/12/2026')).toBe('2026-12-25') // 25 cannot be a month
    for (const d of ['31/02/2026', '02/30/2026', 'next week', 12, '']) expect(readDate(d), String(d)).toBeNull()
  })
  it('reads amounts with a peso sign or commas', () => {
    expect(['₱12,000.50', 'PHP 500', '5%', ' 1 200 ', 7].map(readNumber)).toEqual([12000.5, 500, 5, 1200, 7])
    expect(readNumber('abc')).toBeNull()
  })
})

describe('one row', () => {
  it('becomes the same input as the migration page', () => {
    const r = one({ total_paid: 3100 })
    expect(r.problems).toEqual([])
    expect(r.borrower).toMatchObject({ first_name: 'Juan', last_name: 'Dela Cruz', mobile_number: '+639171234567' })
    expect(r.input).toMatchObject({ loan_type: 'installment', principal: 15000, interest_rate: 4, rate_period: 'monthly', repayment_frequency: 'monthly', term_count: 6, loan_date: '2026-10-15', first_due_date: '2026-11-15', total_paid: 3100 })
    expect(r.line).toBe(2)
  })
  it('keeps a number that lost its leading zero in Excel', () => expect(one({ mobile: 9171234567 }).borrower.mobile_number).toBe('+639171234567'))
  it('reads a cash advance without a schedule or number of payments', () => {
    const r = one({ loan_type: 'CA', payments_count: null, rate: 5 })
    expect(r.problems).toEqual([])
    expect(r.input).toMatchObject({ loan_type: 'cash_advance', collection_date: '2026-11-15' })
    expect(r.input.term_count).toBeUndefined()
  })
  it('takes the two pay days from the first due date', () => {
    expect(one({ frequency: 'Twice a month' }).input.pay_days).toEqual([15, 30])
    expect(one({ frequency: 'twice a month', first_due: '11/10/2026' }).input.pay_days).toEqual([10, 25])
  })
  it('knows when only the balance is given', () => {
    expect(one({ balance: 9000 }).paidFromBalance).toBe(true)
    expect(one({ balance: 9000, total_paid: 0 }).paidFromBalance).toBe(false)
  })
  it('names every problem in plain words', () => {
    const r = one({ last_name: '', mobile: '123', principal: 'many', loan_date: '2027-01-01', frequency: 'sometimes', payments_count: 2.5, balance: 0 })
    expect(r.problems).toHaveLength(8)
    expect(r.problems.join(' | ')).toMatch(/Last name is missing.*not a PH mobile number.*“many” is not a number.*in the future.*after the loan date.*“sometimes”.*whole number.*balance is zero/)
  })
})

describe('the file', () => {
  it('skips titles above the headings and blank rows, in any column order', () => {
    const p = parseRows([['My records'], [], [...HEAD].reverse(), [...row(ok)].reverse(), [null, ''], [...row({ ...ok, first_name: 'Ana' })].reverse()], TODAY)
    expect(p.rows.map((r) => [r.line, r.name])).toEqual([[4, 'Juan Dela Cruz'], [6, 'Ana Dela Cruz']])
  })
  it('explains a file that is not the template', () => {
    expect(parseRows([['Name', 'Amount'], ['Juan', 5]], TODAY).error).toMatch(/Download the template/)
    expect(parseRows([HEAD.filter((h) => !h.startsWith('Loan date')), []], TODAY).error).toMatch(/missing: Loan date/)
    expect(parseRows([HEAD], TODAY).error).toMatch(/no loans yet/)
  })
  it('reads CSV with quotes, commas and semicolons', () => {
    expect(parseCsv('﻿a,b\r\n"x, ""y""",2\n')).toEqual([['a', 'b'], ['x, "y"', '2'], ['']])
    expect(parseCsv('a;b\n1;2')).toEqual([['a', 'b'], ['1', '2']])
  })
  it('reads back the real template: empty as downloaded, and with rows filled in', async () => {
    const asFile = async (sheets: unknown) => new File([new Uint8Array(await writeXlsxFile(sheets as never).toBuffer())], 'loans.xlsx')
    expect(parseRows(await readLoanFile(await asFile(templateSheets())), TODAY).error).toMatch(/no loans yet/)
    const sheets = templateSheets()
    const filled = row({ ...ok, mobile: '09171234567' })
    sheets[0].data[1] = (sheets[0].data[1] as { value: unknown }[]).map((c, i) => ({ ...c, value: filled[i] ?? undefined })) as never
    const { rows } = parseRows(await readLoanFile(await asFile(sheets)), TODAY)
    expect(rows).toHaveLength(1)
    expect(rows[0].problems).toEqual([])
    expect(rows[0].input.loan_date).toBe('2026-10-15')
  })
})

describe('who the borrower is', () => {
  const known: KnownBorrower[] = [{ id: 'b1', first_name: 'JUAN', last_name: 'dela cruz', full_name: 'Juan Dela Cruz', mobile_number: '+639171234567', status: 'active' }]
  const b = one().borrower
  it('uses the registered borrower when name and number match', () => expect(matchBorrower(b, known)).toEqual({ borrowerId: 'b1' }))
  it('asks when only one of them matches', () => {
    expect(matchBorrower({ ...b, mobile_number: '+639170000000' }, known).warning).toMatch(/another number/)
    expect(matchBorrower({ ...b, first_name: 'Pedro' }, known).warning).toMatch(/belongs to Juan/)
  })
  it('does not import into an archived borrower', () => expect(matchBorrower(b, [{ ...known[0], status: 'archived' }]).problem).toMatch(/archived/))
  it('finds a row entered twice', () => {
    const { rows } = parseRows([HEAD, row(ok), row({ ...ok, principal: 900 }), row(ok)], TODAY)
    expect([...repeatedLines(rows)]).toEqual([[4, 2]])
  })
})
