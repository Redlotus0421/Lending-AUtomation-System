// The template file, and reading a filled-in one (.xlsx or .csv).
import { COLUMNS, parseCsv, type Cell } from './rows'

const BLANK_ROWS = 200
const EXAMPLES: Record<string, Cell>[] = [
  { first_name: 'Juan', last_name: 'Dela Cruz', mobile: '09171234567', address: 'Matina, Davao City', loan_type: 'Installment', principal: 15000, rate: 4, loan_date: new Date('2026-10-15'), first_due: new Date('2026-11-15'), frequency: 'Monthly', payments_count: 6, total_paid: 3100, last_paid: new Date('2026-11-15'), reference: 'Notebook 1, p. 12' },
  { first_name: 'Juan', last_name: 'Dela Cruz', mobile: '09171234567', loan_type: 'Cash advance', principal: 4000, rate: 5, loan_date: new Date('2026-12-01'), first_due: new Date('2026-12-30') },
  { first_name: 'Maria', last_name: 'Santos', mobile: '09187654321', employer: 'ABC Trading', loan_type: 'Installment', principal: 6000, rate: 5, loan_date: new Date('2026-10-31'), first_due: new Date('2026-11-15'), frequency: 'Twice a month', payments_count: 6, balance: 4000 },
]
const DATE = 'mmm d, yyyy'

/** The .xlsx template: a "Loans" sheet to fill in, and a second sheet that explains every column. */
export function templateSheets() {
  const head = (value: string, required = false) => ({ value, type: String, fontWeight: 'bold' as const, textColor: '#ffffff', backgroundColor: required ? '#142B4A' : '#64748B', wrap: true, alignVertical: 'center' as const })
  const formatOf = { text: '@', money: '#,##0.00', number: 'General', date: DATE } as const
  const cell = (kind: (typeof COLUMNS)[number]['kind'], value: Cell) =>
    ({ value: value ?? undefined, type: kind === 'text' ? String : kind === 'date' ? Date : Number, format: formatOf[kind] })
  const loans = [
    COLUMNS.map((c) => head(c.required ? `${c.title} *` : c.title, c.required)),
    // formatted blank rows: numbers typed as text keep their leading zero, and dates show the month by name
    ...Array.from({ length: BLANK_ROWS }, () => COLUMNS.map((c) => cell(c.kind, undefined))),
  ]
  const line = (value: string, bold = false) => [{ value, type: String, ...(bold ? { fontWeight: 'bold' as const } : {}) }]
  const help = [
    line('How to fill in the Loans sheet', true),
    line('1. Write one row for each loan. A borrower with two loans gets two rows, with the same name and mobile number.'),
    line('2. Columns marked * are needed. The others can stay blank.'),
    line('3. Only add loans that still have a balance. Fully paid loans are not imported.'),
    line('4. Save the file, then choose it in LendFlow. Nothing is saved until you check the list and press Import.'),
    [],
    [head('Column'), head('What to write')],
    ...COLUMNS.map((c) => [{ value: c.required ? `${c.title} *` : c.title, type: String, fontWeight: 'bold' as const }, { value: c.help, type: String, wrap: true }]),
    [],
    line('Examples (do not type here; they only show how rows look)', true),
    COLUMNS.map((c) => head(c.title)),
    ...EXAMPLES.map((e) => COLUMNS.map((c) => cell(c.kind, e[c.key]))),
  ]
  return [
    { sheet: 'Loans', data: loans, columns: COLUMNS.map((c) => ({ width: c.width })), stickyRowsCount: 1 },
    { sheet: 'How to fill in', data: help, columns: [{ width: 24 }, { width: 90 }, ...COLUMNS.slice(2).map((c) => ({ width: c.width }))] },
  ]
}

export async function downloadTemplate() {
  const { default: writeXlsxFile } = await import('write-excel-file/browser')
  await writeXlsxFile(templateSheets() as never).toFile('LendFlow-existing-loans-template.xlsx')
}

/** The rows of the "Loans" sheet (or the first sheet), or of a CSV file. */
export async function readLoanFile(file: File): Promise<Cell[][]> {
  if (file.size > 5 * 1024 * 1024) throw new Error('The file is larger than 5 MB. Use the template without pictures.')
  if (/\.csv$/i.test(file.name)) return parseCsv(await file.text())
  if (!/\.xlsx$/i.test(file.name)) throw new Error('Choose an Excel (.xlsx) or CSV file. An older .xls file can be saved as .xlsx from Excel.')
  const { default: readXlsxFile } = await import('read-excel-file/universal')
  try {
    const sheets = (await readXlsxFile(file)) as { sheet: string; data: Cell[][] }[]
    return (sheets.find((s) => s.sheet.trim().toLowerCase() === 'loans') ?? sheets[0]).data
  } catch {
    throw new Error('This Excel file could not be read. If it has a password, remove it and save the file again.')
  }
}
