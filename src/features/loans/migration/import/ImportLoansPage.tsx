// Import many existing loans from one Excel or CSV file. The file is only read in the browser; every row is
// checked by the database (same rules as the Migrate Existing Loan page) and nothing is saved until Import.
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { AlertTriangle, ArrowLeft, CheckCircle2, CircleX, Download, FileSpreadsheet, RotateCcw, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { FileDrop } from '@/components/common/FileDrop'
import { PageHeader, Panel, Pill, Spinner } from '@/components/common'
import { useAuth } from '@/features/auth/AuthProvider'
import { borrowersService } from '@/services/borrowers'
import { migrationService, type MigrationInput, type MigrationPreview } from '@/services/migration'
import { errorMessage } from '@/lib/errors'
import { fmtDate, peso, phMobile, todayManila, toNumber } from '@/lib/format'
import { cn } from '@/lib/utils'
import { downloadTemplate, readLoanFile } from './files'
import { matchBorrower, parseRows, personKey, repeatedLines, type ImportRow, type KnownBorrower } from './rows'

type Item = {
  row: ImportRow
  /** the same key on every retry: a loan is never saved twice */
  key: string
  borrowerId: string | null
  status: 'checking' | 'ready' | 'error' | 'saving' | 'done'
  /** reasons to look at the row before importing it; such rows start unticked */
  warnings: string[]
  notes: string[]
  problems: string[]
  picked: boolean
  input: MigrationInput
  preview?: MigrationPreview
  loan?: { id: string; loan_number: string }
}

/** Run `work` on every item, a few at a time. */
async function inBatches<T>(list: T[], size: number, work: (t: T) => Promise<void>) {
  const queue = [...list]
  await Promise.all(Array.from({ length: size }, async () => { for (let x = queue.shift(); x; x = queue.shift()) await work(x) }))
}

async function check(row: ImportRow, borrowerId: string | null): Promise<{ input: MigrationInput; preview: MigrationPreview; notes: string[] }> {
  const input: MigrationInput = { ...row.input, borrower_id: borrowerId ?? undefined, as_of: todayManila() }
  const notes: string[] = []
  if (row.paidFromBalance) {
    // only the balance is known: what was paid is the computed total less that balance
    const plain = await migrationService.preview({ ...input, outstanding_balance: null })
    const paid = Math.round((toNumber(plain.computed.total_repayment) - Number(input.outstanding_balance)) * 100) / 100
    if (paid > 0) {
      input.total_paid = paid
      notes.push(`Paid amount worked out from the balance: ${peso(paid)}.`)
    }
  }
  const preview = await migrationService.preview(input)
  return { input, preview, notes: [...notes, ...preview.warnings] }
}

export default function ImportLoansPage() {
  const { can } = useAuth()
  const qc = useQueryClient()
  const [items, setItems] = useState<Item[]>([])
  const [fileName, setFileName] = useState('')
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [templateBusy, setTemplateBusy] = useState(false)
  const run = useRef(0) // a newly chosen file stops the checks of the previous one
  // borrowers registered during this import, so their other loans and any retry use the same record
  const registered = useRef(new Map<string, string>())
  const canRegister = can('borrowers.create')

  const patch = (line: number, p: Partial<Item>) => setItems((all) => all.map((i) => (i.row.line === line ? { ...i, ...p } : i)))

  useEffect(() => {
    if (!saving) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [saving])

  const choose = async (file: File) => {
    const id = ++run.current
    setError(''); setItems([]); setFileName(file.name); setReading(true)
    registered.current = new Map()
    try {
      const parsed = parseRows(await readLoanFile(file), todayManila())
      if (parsed.error) throw new Error(parsed.error)
      const known: KnownBorrower[] = await borrowersService.allForMatching()
      if (id !== run.current) return
      const repeats = repeatedLines(parsed.rows)
      const list = parsed.rows.map((row): Item => {
        const m = matchBorrower(row.borrower, known)
        const problems = [...row.problems]
        if (!problems.length && m.problem) problems.push(m.problem)
        if (!problems.length && !m.borrowerId && !canRegister) problems.push('This borrower is not registered, and your account may not register borrowers.')
        const warnings = m.warning ? [m.warning] : []
        if (repeats.has(row.line)) warnings.push(`Same borrower, amount and loan date as row ${repeats.get(row.line)}. Tick only if it is a different loan.`)
        return { row, key: crypto.randomUUID(), borrowerId: m.borrowerId, status: problems.length ? 'error' : 'checking', warnings, notes: [], problems, picked: false, input: row.input }
      })
      setItems(list)
      setReading(false)
      await inBatches(list.filter((i) => i.status === 'checking'), 5, async (i) => {
        if (id !== run.current) return
        try {
          const r = await check(i.row, i.borrowerId)
          const warnings = [...i.warnings, ...(r.preview.possible_duplicates.length
            ? [`Already in LendFlow as ${r.preview.possible_duplicates.join(', ')} (same amount and loan date). Tick only if it is a different loan.`] : [])]
          if (id === run.current) patch(i.row.line, { ...r, warnings, status: 'ready', picked: !warnings.length })
        } catch (e) {
          if (id === run.current) patch(i.row.line, { status: 'error', problems: [errorMessage(e)] })
        }
      })
    } catch (e) {
      if (id === run.current) setError(errorMessage(e))
    } finally {
      if (id === run.current) setReading(false)
    }
  }

  const picked = items.filter((i) => i.picked && i.status === 'ready')
  const done = items.filter((i) => i.status === 'done')
  const errors = items.filter((i) => i.status === 'error')
  const review = items.filter((i) => i.status === 'ready' && i.warnings.length)
  const checking = items.some((i) => i.status === 'checking')
  const total = (list: Item[]) => list.reduce((t, i) => t + toNumber(i.preview?.totals.total_outstanding), 0)
  const people = useMemo(() => new Set(items.map((i) => personKey(i.row.borrower))).size, [items])

  const importAll = async () => {
    if (saving || !picked.length) return
    setSaving(true)
    let ok = 0
    // one at a time, in file order: a borrower is registered once, then their loans are added
    for (const i of picked) {
      patch(i.row.line, { status: 'saving', problems: [] })
      const person = personKey(i.row.borrower)
      try {
        let borrowerId = i.borrowerId ?? registered.current.get(person) ?? null
        if (!borrowerId) {
          borrowerId = (await borrowersService.create(i.row.borrower)).id
          registered.current.set(person, borrowerId)
        }
        const loan = await migrationService.migrate({ ...i.input, borrower_id: borrowerId, idempotency_key: i.key, confirm_duplicate: i.warnings.length > 0 })
        patch(i.row.line, { status: 'done', borrowerId, loan })
        ok++
      } catch (e) {
        // stays ticked, so Import can be pressed again for what is left
        patch(i.row.line, { status: 'ready', problems: [errorMessage(e)] })
      }
    }
    setSaving(false)
    for (const k of ['loans', 'loan', 'borrowers', 'borrower', 'payments', 'dashboard', 'installments', 'collections', 'report']) void qc.invalidateQueries({ queryKey: [k] })
    if (ok) toast.success(`${ok} loan${ok === 1 ? '' : 's'} imported`)
    if (ok < picked.length) toast.error(`${picked.length - ok} could not be imported. See the rows in red.`)
  }

  const template = async () => {
    setTemplateBusy(true)
    try { await downloadTemplate() } catch (e) { toast.error(errorMessage(e)) } finally { setTemplateBusy(false) }
  }
  const reset = () => { run.current++; setItems([]); setFileName(''); setError(''); setReading(false) }

  return (
    <div>
      <PageHeader title="Import existing loans"
        description="Add many borrowers and loans from one file. They continue from their next unpaid installment — nothing is released again."
        back={<Link to="/loans/migrate" className="mb-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="size-3.5" /> Add one loan by hand</Link>}
        actions={!!items.length && <Button variant="outline" className="bg-white" disabled={saving} onClick={reset}><RotateCcw /> Choose another file</Button>} />

      {!items.length && (
        <div className="grid gap-5 lg:grid-cols-2">
          <Panel title="1. Download the template" description="An Excel file with one row per loan. The second sheet explains every column and shows examples.">
            <Button className="h-12 w-full text-base sm:w-auto" onClick={() => void template()} disabled={templateBusy}>{templateBusy ? <Spinner /> : <Download />} Download template</Button>
            <ul className="mt-4 space-y-1.5 text-sm text-muted-foreground">
              <li>• A borrower with two loans gets two rows, with the same name and mobile number.</li>
              <li>• Only add loans that still have a balance.</li>
              <li>• Works in Excel and Google Sheets.</li>
            </ul>
          </Panel>
          <Panel title="2. Import your file" description="You will see every loan and can check it before anything is saved.">
            {reading
              ? <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><Spinner /> Reading {fileName}…</div>
              : <FileDrop accept=".xlsx,.csv" onFile={(f) => void choose(f)} label="Choose your filled-in file" hint="Excel (.xlsx) or CSV, up to 500 loans" />}
            {error && <p role="alert" className="mt-3 flex gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"><CircleX className="mt-0.5 size-4 shrink-0" /><span>{fileName && <b>{fileName}: </b>}{error}</span></p>}
          </Panel>
        </div>
      )}

      {!!items.length && (
        <div className="space-y-5">
          <Panel>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
              <FileSpreadsheet className="size-8 text-teal-600" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold">{fileName}</p>
                <p className="text-sm text-muted-foreground">{items.length} loan{items.length === 1 ? '' : 's'} of {people} borrower{people === 1 ? '' : 's'}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {checking && <Pill tone="slate" dot={false}><Spinner className="size-3" /> Checking…</Pill>}
                {!!done.length && <Pill tone="green">{done.length} imported · {peso(total(done))}</Pill>}
                {!!picked.length && <Pill tone="blue">{picked.length} ready · {peso(total(picked))}</Pill>}
                {!!review.length && <Pill tone="amber">{review.length} to check</Pill>}
                {!!errors.length && <Pill tone="red">{errors.length} to fix</Pill>}
              </div>
            </div>
            {!!errors.length && !checking && (
              <p className="mt-3 text-sm text-muted-foreground">Rows in red are not imported. Correct them in your file and choose it again: loans already imported are recognized and left unticked.</p>
            )}
            {(!!picked.length || saving) && (
              <Button className="mt-4 h-12 w-full text-base sm:w-auto" disabled={checking || saving} onClick={() => void importAll()}>
                {saving ? <Spinner /> : <Upload />} {saving ? `Importing… ${done.length} done` : `Import ${picked.length} loan${picked.length === 1 ? '' : 's'}`}
              </Button>
            )}
            {!!done.length && !picked.length && !saving && (
              <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
                <CheckCircle2 className="size-5 text-green-600" /> <span className="mr-2 font-medium">Finished. The imported loans are ready for collection.</span>
                <Button variant="outline" asChild><Link to="/loans">View active loans</Link></Button>
              </div>
            )}
          </Panel>

          <ul className="space-y-2.5">
            {items.map((i) => <LoanRow key={i.row.line} item={i} disabled={saving} onPick={(v) => patch(i.row.line, { picked: v })} />)}
          </ul>
        </div>
      )}
    </div>
  )
}

function LoanRow({ item: i, disabled, onPick }: { item: Item; disabled: boolean; onPick: (v: boolean) => void }) {
  const t = i.preview?.totals
  const s = i.preview?.summary
  const ca = i.row.input.loan_type === 'cash_advance'
  const bad = i.status === 'error' || !!i.problems.length
  const figures: [string, string][] = t && s ? [
    ['Loan', `${peso(t.principal)} on ${fmtDate(i.row.input.loan_date)}`],
    ['Terms', ca ? `${toNumber(s.interest_rate)}% one-time` : `${toNumber(s.interest_rate)}% · ${s.installment_count} × ${peso(s.installment_amount)}`],
    ['Paid', peso(t.paid)],
    ['Next due', t.next_due ? `${fmtDate(t.next_due.due_date)} · ${peso(t.next_due.amount)}` : '—'],
  ] : []
  return (
    <li className={cn('rounded-xl border bg-white p-4', bad ? 'border-red-200' : i.status === 'done' ? 'border-green-200' : i.warnings.length ? 'border-amber-200' : '')}>
      <div className="flex items-start gap-3">
        <span className="mt-0.5 grid size-5 shrink-0 place-items-center">
          {i.status === 'done' ? <CheckCircle2 className="size-5 text-green-600" />
            : i.status === 'error' ? <CircleX className="size-5 text-red-600" />
            : i.status === 'ready' ? <Checkbox className="size-5" checked={i.picked} disabled={disabled} onCheckedChange={(v) => onPick(!!v)} aria-label={`Import the loan of ${i.row.name}, row ${i.row.line}`} />
            : <Spinner />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="font-semibold">{i.row.name || 'No name'}</p>
            <Pill tone={ca ? 'violet' : 'slate'} dot={false}>{ca ? 'Cash advance' : 'Installment'}</Pill>
            {i.status !== 'error' && <Pill tone={i.borrowerId ? 'teal' : 'blue'} dot={false}>{i.borrowerId ? 'Registered borrower' : 'New borrower'}</Pill>}
            {i.loan && <Link to={`/loans/${i.loan.id}`} className="text-sm font-medium text-[#2563EB] hover:underline">{i.loan.loan_number}</Link>}
          </div>
          <p className="text-xs text-muted-foreground">Row {i.row.line}{i.row.borrower.mobile_number && ` · ${phMobile(i.row.borrower.mobile_number)}`}{i.row.input.original_reference && ` · ${i.row.input.original_reference}`}</p>
          {!!figures.length && (
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm lg:grid-cols-4">
              {figures.map(([l, v]) => <div key={l}><dt className="text-xs text-muted-foreground">{l}</dt><dd className="tabular">{v}</dd></div>)}
            </dl>
          )}
          {i.problems.map((p) => <p key={p} className="mt-2 text-sm text-red-700">{p}</p>)}
          {i.status !== 'done' && i.warnings.map((w) => <p key={w} className="mt-2 flex gap-1.5 text-sm text-amber-800"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> {w}</p>)}
          {i.status !== 'done' && i.notes.map((n) => <p key={n} className="mt-1.5 text-xs text-muted-foreground">{n}</p>)}
        </div>
        {t && <div className="shrink-0 text-right"><p className="text-xs text-muted-foreground">Balance</p><p className="tabular font-bold text-[#142B4A]">{peso(t.total_outstanding)}</p></div>}
      </div>
    </li>
  )
}
