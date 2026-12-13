// Migrate an existing borrower / loan: loans released before the business used LendFlow. Separate from
// the new-loan application — nothing is disbursed, approved or signed; the loan continues from its first
// unpaid installment. Same steps, fields and wording as the Android app (MigrateLoanScreen.kt).
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, FileSpreadsheet, ListChecks, Pencil, Plus, RotateCcw, Trash2, UserPlus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { EmptyState, Field, KeyValue, NativeSelect, PageHeader, Panel, SearchInput, Spinner, useDebounced } from '@/components/common'
import { MoneyInput } from '@/components/common/MoneyInput'
import { useAuth } from '@/features/auth/AuthProvider'
import { borrowersService } from '@/services/borrowers'
import { migrationService, type MigratedInstallment, type MigrationInput, type MigrationPreview } from '@/services/migration'
import { FREQUENCIES, INSTALLMENT_STATUS, PAYMENT_METHODS, RATE_PERIODS } from '@/lib/constants'
import { addDays, fmtDate, num, peso, phMobile, todayManila, toNumber } from '@/lib/format'
import { errorMessage } from '@/lib/errors'
import { cn } from '@/lib/utils'
import { clearDraft, loadDraft, saveDraft, useWizardSteps } from '../wizard'

const STEPS = [
  { key: 'borrower', label: 'Borrower' }, { key: 'loan', label: 'Original loan' },
  { key: 'payments', label: 'Payments & balance' }, { key: 'review', label: 'Review' },
] as const
type Step = (typeof STEPS)[number]['key']
const METHODS = { flat: 'Flat interest', diminishing: 'Diminishing balance' } as Record<string, string>

type State = {
  borrowerId: string | null
  loanType: 'installment' | 'cash_advance'
  principal: string; reference: string; loanDate: string; firstDue: string; collectionDate: string
  frequency: string; payDay1: string; payDay2: string; term: string; termUnit: 'months' | 'installments'
  rate: string; ratePeriod: string; method: string
  payMode: 'none' | 'total' | 'itemized'
  payments: { date: string; amount: string; method: string; reference: string }[]
  totalPaid: string; lastPaid: string; asOf: string
  /** blank = the computed balance */
  balance: string; penalties: string; penaltyEnabled: boolean
  /** null = the computed remaining schedule */
  schedule: { due: string; amount: string }[] | null
  notes: string; requestKey: string
}

const amt = (s: string) => Number(s) || 0

function missingLoan(s: State): string | null {
  const ca = s.loanType === 'cash_advance'
  if (amt(s.principal) <= 0) return 'Enter the original loan amount'
  if (!s.loanDate) return 'Enter the original loan date'
  if (ca && !s.collectionDate) return 'Enter the collection date'
  if (!ca && !(Number.isInteger(Number(s.term)) && Number(s.term) > 0)) return 'Enter the loan term'
  if (s.rate === '' || Number.isNaN(Number(s.rate))) return 'Enter the interest rate'
  if (!ca && s.frequency === 'semimonthly' && !(amt(s.payDay1) && amt(s.payDay2))) return 'Enter the two pay days'
  return null
}
function missingPayments(s: State): string | null {
  if (s.payMode === 'itemized' && !s.payments.length) return 'Add the past payments, or choose another option'
  if (s.payMode === 'itemized' && s.payments.some((p) => !p.date || amt(p.amount) <= 0)) return 'Enter the date and amount of every past payment'
  if (s.payMode === 'total' && amt(s.totalPaid) <= 0) return 'Enter the total already paid'
  if (s.schedule && !s.schedule.length) return 'Add the remaining installments'
  if (s.schedule?.some((r) => !r.due || amt(r.amount) <= 0)) return 'Enter the due date and amount of every remaining installment'
  return null
}

function toInput(s: State, withPayments: boolean): MigrationInput | null {
  if (missingLoan(s) || (withPayments && missingPayments(s))) return null
  const ca = s.loanType === 'cash_advance'
  return {
    borrower_id: s.borrowerId ?? undefined, loan_type: s.loanType, principal: amt(s.principal), interest_rate: Number(s.rate), loan_date: s.loanDate,
    original_reference: s.reference.trim() || null, penalty_enabled: s.penaltyEnabled,
    ...(ca ? { collection_date: s.collectionDate } : {
      interest_method: s.method, rate_period: s.ratePeriod, repayment_frequency: s.frequency, first_due_date: s.firstDue || null,
      ...(s.termUnit === 'months' ? { term_months: Number(s.term) } : { term_count: Number(s.term) }),
      ...(s.frequency === 'semimonthly' ? { pay_days: [Number(s.payDay1), Number(s.payDay2)] as [number, number] } : {}),
    }),
    ...(withPayments ? {
      as_of: s.asOf, notes: s.notes.trim() || null, unpaid_penalties: s.penalties ? amt(s.penalties) : null,
      ...(s.payMode === 'itemized' ? { payments: s.payments.map((p) => ({ payment_date: p.date, amount: amt(p.amount), method: p.method, reference_no: p.reference.trim() || null })) } : {}),
      ...(s.payMode === 'total' ? { total_paid: amt(s.totalPaid), last_payment_date: s.lastPaid || null } : {}),
      ...(s.schedule ? { remaining_schedule: s.schedule.map((r) => ({ due_date: r.due, amount: amt(r.amount) })) } : { outstanding_balance: s.balance ? amt(s.balance) : null }),
    } : {}),
  }
}

export default function MigrateLoanPage() {
  const { settings, session } = useAuth()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [params] = useSearchParams()
  const { step, go, back } = useWizardSteps<Step>('borrower')
  const draftKey = `migrate:${session?.user.id ?? 'anon'}`
  const blank = (borrowerId: string | null): State => ({
    borrowerId, loanType: 'installment', principal: '', reference: '', loanDate: '', firstDue: '', collectionDate: '',
    frequency: settings?.repayment.default_frequency ?? 'monthly', payDay1: '15', payDay2: '30', term: '', termUnit: 'months',
    rate: String(settings?.interest.default_rate ?? ''), ratePeriod: settings?.interest.default_rate_period ?? 'monthly', method: settings?.interest.default_method ?? 'flat',
    payMode: 'none', payments: [], totalPaid: '', lastPaid: '', asOf: todayManila(), balance: '', penalties: '', penaltyEnabled: !!settings?.penalty.enabled,
    schedule: null, notes: '', requestKey: crypto.randomUUID(),
  })
  const linked = params.get('borrower')
  const [s, setS] = useState<State>(() => {
    const d = loadDraft<State>(draftKey)
    if (linked) return d && d.borrowerId === linked ? d : blank(linked) // opened for a specific (or just registered) borrower
    return d ?? blank(null)
  })
  const [done, setDone] = useState<{ id: string; loan_number: string; borrower_id: string; total_outstanding: number | string } | null>(null)
  const [confirmDup, setConfirmDup] = useState(false)
  const set = (p: Partial<State>) => setS((x) => ({ ...x, ...p }))
  /** terms that move the due dates: an edited remaining schedule no longer applies */
  const setTerms = (p: Partial<State>) => set({ ...p, schedule: null })

  useEffect(() => { if (!done) saveDraft(draftKey, s) }, [s, done, draftKey])
  const borrower = useQuery({ queryKey: ['borrower', s.borrowerId], queryFn: () => borrowersService.get(s.borrowerId!), enabled: !!s.borrowerId })

  // a link or a reload can point to a step whose data is missing
  useEffect(() => {
    if (done) return
    if (step !== 'borrower' && !s.borrowerId) go('borrower', { replace: true })
    else if (step === 'borrower' && linked && s.borrowerId === linked) go('loan', { replace: true, extra: { borrower: null } })
    else if ((step === 'payments' || step === 'review') && missingLoan(s)) go('loan', { replace: true })
    else if (step === 'review' && missingPayments(s)) go('payments', { replace: true })
  }, [step, s, linked, go, done])

  const input = toInput(s, step === 'payments' || step === 'review')
  const json = input ? JSON.stringify(input) : null
  const debounced = useDebounced(json, 400)
  const preview = useQuery({
    queryKey: ['loan-migration-preview', debounced], queryFn: () => migrationService.preview(JSON.parse(debounced!) as MigrationInput),
    enabled: !!debounced && step !== 'borrower' && !done, retry: false, placeholderData: keepPreviousData, gcTime: 0,
  })
  const fresh = !!json && debounced === json && !preview.isFetching && !preview.error && !preview.isPlaceholderData
  const error = json ? preview.error : null
  const data = preview.data
  const dups = data?.possible_duplicates ?? []

  const save = useMutation({
    mutationFn: () => migrationService.migrate({ ...toInput(s, true)!, idempotency_key: s.requestKey, confirm_duplicate: confirmDup }),
    onSuccess: (r) => {
      setDone(r); clearDraft(draftKey); toast.success(`Loan ${r.loan_number} migrated`)
      for (const k of ['loans', 'loan', 'borrowers', 'borrower', 'payments', 'dashboard', 'installments', 'collections']) void qc.invalidateQueries({ queryKey: [k] })
    },
    onError: (e) => toast.error(errorMessage(e)),
  })
  const restart = (borrowerId: string | null) => { clearDraft(draftKey); setS(blank(borrowerId)); setDone(null); setConfirmDup(false); go(borrowerId ? 'loan' : 'borrower', { replace: true }) }
  const index = STEPS.findIndex((x) => x.key === step)
  const next = (missing: string | null, to: Step) => {
    if (missing) return toast.error(missing)
    if (error) return toast.error(errorMessage(error))
    go(to)
  }

  return (
    <div>
      <PageHeader title="Migrate existing loan"
        description="For loans released before you used LendFlow. The loan continues from its next unpaid installment — nothing is released again."
        actions={!done && s.borrowerId && <Button variant="outline" className="bg-white" onClick={() => restart(null)} disabled={save.isPending}><RotateCcw /> Start over</Button>} />

      {done ? (
        <Panel>
          <div className="flex flex-col items-center gap-2 py-6 text-center">
            <CheckCircle2 className="size-11 text-green-600" />
            <p className="text-lg font-semibold">{done.loan_number} is ready for collection</p>
            <p className="text-sm text-muted-foreground">{borrower.data?.full_name} · balance {peso(done.total_outstanding)}</p>
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              <Button onClick={() => restart(null)}><UserPlus /> Migrate next borrower</Button>
              <Button variant="outline" onClick={() => restart(done.borrower_id)}><Plus /> Another loan of this borrower</Button>
              <Button variant="outline" onClick={() => navigate(`/loans/${done.id}`)}>View loan</Button>
            </div>
          </div>
        </Panel>
      ) : (
        <>
          <ol className="mb-5 grid grid-cols-4 gap-2">
            {STEPS.map((x, i) => (
              <li key={x.key}>
                <button type="button" disabled={i >= index || save.isPending} onClick={() => go(x.key)} className="flex w-full flex-col gap-1.5 text-left disabled:cursor-default">
                  <span className={cn('h-1.5 rounded-full', i <= index ? 'bg-[#2563EB]' : 'bg-slate-200')} />
                  <span className={cn('text-xs font-medium', i === index ? 'text-[#142B4A]' : 'text-muted-foreground')}>{i + 1}<span className="hidden sm:inline">. {x.label}</span></span>
                </button>
              </li>
            ))}
          </ol>

          {step === 'borrower' && (
            <Link to="/loans/migrate/import" className="mb-5 flex items-center gap-4 rounded-2xl border-2 border-slate-200 bg-white p-4 transition hover:border-[#2563EB]">
              <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-teal-50 text-teal-700"><FileSpreadsheet className="size-6" /></span>
              <span className="min-w-0 flex-1"><span className="block font-semibold">Many loans to add? Import them from Excel</span>
                <span className="block text-sm text-muted-foreground">Download the template, fill in one row per loan, and import all borrowers and loans at once.</span></span>
              <ArrowRight className="size-5 shrink-0 text-[#2563EB]" />
            </Link>
          )}

          {step === 'borrower' && <BorrowerStep onPick={(id) => { if (id !== s.borrowerId) setS(blank(id)); go('loan') }} />}

          {step !== 'borrower' && (
            <div className="grid items-start gap-5 xl:grid-cols-[1fr_360px]">
              <div className="min-w-0 space-y-5">
                {step === 'loan' && <LoanFields s={s} set={set} setTerms={setTerms} name={borrower.data?.full_name} />}
                {step === 'payments' && <PaymentFields s={s} set={set} data={data} />}
                {step === 'review' && (
                  <>
                    <Panel title="Check before saving">
                      <KeyValue columns={2} items={[
                        { label: 'Borrower', value: borrower.data?.full_name },
                        { label: 'Old reference', value: s.reference, hidden: !s.reference.trim() },
                        { label: 'Original loan date', value: fmtDate(s.loanDate) },
                        { label: 'Loan', value: `${peso(s.principal)}${s.loanType === 'cash_advance' ? ' · Cash advance' : ''}` },
                        { label: 'Interest', value: s.loanType === 'cash_advance' ? `${s.rate}% one-time` : `${s.rate}% ${RATE_PERIODS.find((r) => r.value === s.ratePeriod)?.label} · ${METHODS[s.method]}` },
                        { label: 'Balance as of', value: fmtDate(s.asOf) },
                        { label: 'Past payments', value: data?.payment_detail === 'itemized' ? `${data.payments.length} listed · ${peso(data.totals.paid)}` : data?.payment_detail === 'total' ? `Total only · ${peso(data.totals.paid)}` : 'None' },
                      ]} />
                      <Field label="Notes" className="mt-4"><Textarea rows={2} value={s.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="Anything staff should know about this loan" /></Field>
                    </Panel>
                    <Panel title="Payment schedule" description="Paid installments stay as history; collection continues with the next one.">
                      {data ? <MigratedSchedule rows={data.schedule} /> : <Spinner />}
                    </Panel>
                    {dups.length > 0 && (
                      <Panel title="Possible duplicate">
                        <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{borrower.data?.full_name} already has {dups.join(', ')} with the same amount and loan date.</p>
                        <label className="mt-3 flex items-center gap-2 text-sm"><Checkbox checked={confirmDup} onCheckedChange={(c) => setConfirmDup(c === true)} /> This is a different loan</label>
                      </Panel>
                    )}
                  </>
                )}
                <div className="flex gap-2 rounded-xl border bg-white p-3">
                  <Button variant="outline" className="h-12" disabled={save.isPending} onClick={() => back(STEPS[Math.max(index - 1, 0)].key)}><ArrowLeft /> Back</Button>
                  {step === 'loan' && <Button className="h-12 flex-1" onClick={() => next(missingLoan(s), 'payments')}>Continue to payments <ArrowRight /></Button>}
                  {step === 'payments' && <Button className="h-12 flex-1" onClick={() => next(missingPayments(s), 'review')}>Review <ArrowRight /></Button>}
                  {step === 'review' && (
                    <Button className="h-12 flex-1" onClick={() => save.mutate()} disabled={!fresh || save.isPending || (dups.length > 0 && !confirmDup)}>
                      {save.isPending ? <Spinner /> : <CheckCircle2 />} Migrate loan
                    </Button>
                  )}
                </div>
              </div>
              <div className="space-y-3 xl:sticky xl:top-20">
                <Panel title={step === 'loan' ? 'Original loan' : 'Balance to bring forward'} actions={preview.isFetching ? <Spinner /> : fresh ? <span className="text-xs text-green-600">Up to date</span> : null}>
                  {error ? <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{errorMessage(error)}</p>
                    : !json ? <p className="py-5 text-center text-sm text-muted-foreground">{(step !== 'loan' && missingPayments(s)) || 'Enter the loan details to see the computation.'}</p>
                    : data ? <div className={cn(!fresh && 'opacity-60')}><Figures data={data} termsOnly={step === 'loan'} /></div> : <Spinner />}
                </Panel>
                {step === 'review' && <p className="text-xs text-muted-foreground">The loan is saved as active with this balance. No money is released, and no receipts are issued for past payments.</p>}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function BorrowerStep({ onPick }: { onPick: (id: string) => void }) {
  const { can } = useAuth()
  const [term, setTerm] = useState('')
  const debounced = useDebounced(term, 250)
  const q = useQuery({ queryKey: ['borrowers', 'search', debounced], queryFn: () => borrowersService.search(debounced, 12) })
  return (
    <Panel title="Whose loan is it?" description="Pick the borrower if they are already in LendFlow, or register them first — only the name and mobile number are required."
      actions={can('borrowers.create') && <Button asChild><Link to="/borrowers/new?return=/loans/migrate"><UserPlus /> Register borrower</Link></Button>}>
      <SearchInput value={term} onChange={setTerm} placeholder="Name, borrower code or mobile number" />
      <div className="mt-3">
        {q.isLoading ? <Spinner /> : !q.data?.length ? <EmptyState title="No matching borrowers" description="Check the spelling, or register the borrower." /> : (
          <ul className="divide-y rounded-lg border">
            {q.data.map((b) => (
              <li key={b.id}>
                <button type="button" onClick={() => onPick(b.id)} className="flex w-full items-center gap-3 px-3 py-3 text-left hover:bg-slate-50">
                  <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{b.full_name}</span><span className="block text-xs text-muted-foreground">{b.borrower_code} · {phMobile(b.mobile_number)}</span></span>
                  <ArrowRight className="size-4 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  )
}

type Setter = (p: Partial<State>) => void

function LoanFields({ s, set, setTerms, name }: { s: State; set: Setter; setTerms: Setter; name?: string }) {
  const ca = s.loanType === 'cash_advance'
  const today = todayManila()
  const afterLoan = s.loanDate ? addDays(s.loanDate, 1) : undefined
  return (
    <Panel title="Original loan" description={`${name ? `For ${name} — copy` : 'Copy'} the terms from your records`}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Loan type" className="sm:col-span-2">
          <div className="grid grid-cols-2 gap-2">
            {([['installment', 'Installment loan', 'Paid in installments over months'], ['cash_advance', 'Cash advance (CA)', 'One payment on a collection date']] as const).map(([v, label, sub]) => (
              <button key={v} type="button" onClick={() => setTerms({ loanType: v })}
                className={cn('rounded-lg border-2 px-3 py-2 text-left', s.loanType === v ? 'border-[#2563EB] bg-blue-50' : 'border-slate-200 bg-white')}>
                <span className="block text-sm font-semibold">{label}</span><span className="block text-xs text-muted-foreground">{sub}</span>
              </button>
            ))}
          </div>
        </Field>
        <Field label="Original loan amount (₱)" required><MoneyInput className="h-11" value={s.principal} onValueChange={(v) => set({ principal: v })} placeholder="20,000.00" aria-label="Original loan amount" /></Field>
        <Field label="Old loan no. / reference" hint="Optional — e.g. notebook page or contract number"><Input className="h-11" value={s.reference} onChange={(e) => set({ reference: e.target.value })} /></Field>
        <Field label="Original loan date" required><Input type="date" className="h-11" max={today} value={s.loanDate} onChange={(e) => setTerms({ loanDate: e.target.value })} aria-label="Original loan date" /></Field>
        {ca
          ? <Field label="Collection date" required><Input type="date" className="h-11" min={afterLoan} value={s.collectionDate} onChange={(e) => setTerms({ collectionDate: e.target.value })} /></Field>
          : <Field label="First due date" hint="Leave blank for one period after the loan date"><Input type="date" className="h-11" min={afterLoan} value={s.firstDue} onChange={(e) => setTerms({ firstDue: e.target.value })} aria-label="First due date" /></Field>}
        {!ca && (
          <>
            <Field label="Payment frequency"><NativeSelect className="h-11" value={s.frequency} onChange={(e) => setTerms({ frequency: e.target.value })}>{FREQUENCIES.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}</NativeSelect></Field>
            <Field label="Loan term" required>
              <div className="flex gap-2">
                <Input className="h-11" inputMode="numeric" value={s.term} onChange={(e) => setTerms({ term: e.target.value.replace(/\D/g, '').slice(0, 4) })} placeholder="6" aria-label="Loan term" />
                <NativeSelect className="h-11" value={s.termUnit} onChange={(e) => setTerms({ termUnit: e.target.value as State['termUnit'] })}><option value="months">months</option><option value="installments">payments</option></NativeSelect>
              </div>
            </Field>
            {s.frequency === 'semimonthly' && (
              <>
                <Field label="First pay day of the month"><Input className="h-11" inputMode="numeric" value={s.payDay1} onChange={(e) => setTerms({ payDay1: e.target.value.replace(/\D/g, '').slice(0, 2) })} /></Field>
                <Field label="Second pay day of the month"><Input className="h-11" inputMode="numeric" value={s.payDay2} onChange={(e) => setTerms({ payDay2: e.target.value.replace(/\D/g, '').slice(0, 2) })} /></Field>
              </>
            )}
          </>
        )}
        <Field label={ca ? 'Interest (%) — one-time' : 'Interest rate (%)'} required>
          <div className="flex gap-2">
            <Input className="h-11" inputMode="decimal" value={s.rate} onChange={(e) => set({ rate: e.target.value.replace(/[^\d.]/g, '') })} aria-label="Interest rate" />
            {!ca && <NativeSelect className="h-11" value={s.ratePeriod} onChange={(e) => set({ ratePeriod: e.target.value })}>{RATE_PERIODS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}</NativeSelect>}
          </div>
        </Field>
        {!ca && <Field label="Interest method"><NativeSelect className="h-11" value={s.method} onChange={(e) => set({ method: e.target.value })}>{Object.entries(METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</NativeSelect></Field>}
      </div>
    </Panel>
  )
}

function PaymentFields({ s, set, data }: { s: State; set: Setter; data?: MigrationPreview }) {
  const today = todayManila()
  const open = useMemo(() => (data?.schedule ?? []).filter((r) => toNumber(r.remaining) > 0), [data])
  const due = (data?.schedule ?? []).filter((r) => r.due_date <= s.asOf)
  const upPay = (i: number, p: Partial<State['payments'][number]>) => set({ payments: s.payments.map((x, k) => (k === i ? { ...x, ...p } : x)) })
  const upRow = (i: number, p: Partial<{ due: string; amount: string }>) => set({ schedule: s.schedule!.map((x, k) => (k === i ? { ...x, ...p } : x)) })
  const plain = (v: number | string) => toNumber(v).toFixed(2)
  return (
    <>
      <Panel title="Payments already made" description="Recorded as history. They are not counted as collections in your reports.">
        <div className="flex flex-wrap gap-x-6 gap-y-2" role="radiogroup" aria-label="Payments already made">
          {([['none', 'None yet'], ['total', 'I only know the total'], ['itemized', 'List each payment']] as const).map(([v, label]) => (
            <label key={v} className="flex items-center gap-2 text-sm"><input type="radio" name="paymode" className="size-4" checked={s.payMode === v} onChange={() => set({ payMode: v, schedule: null })} /> {label}</label>
          ))}
        </div>
        {s.payMode === 'total' && (
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field label="Total already paid (₱)" required><MoneyInput className="h-11" value={s.totalPaid} onValueChange={(v) => set({ totalPaid: v })} aria-label="Total already paid" /></Field>
            <Field label="Date of the last payment" hint="Optional"><Input type="date" className="h-11" min={s.loanDate} max={s.asOf} value={s.lastPaid} onChange={(e) => set({ lastPaid: e.target.value })} /></Field>
          </div>
        )}
        {s.payMode === 'itemized' && (
          <div className="mt-4 space-y-2">
            {s.payments.map((p, i) => (
              <div key={i} className="grid grid-cols-2 gap-2 rounded-lg border bg-slate-50 p-2 md:grid-cols-[150px_120px_minmax(0,1fr)_minmax(0,1fr)_40px]">
                <Input type="date" aria-label={`Payment ${i + 1} date`} className="h-10 bg-white" min={s.loanDate} max={s.asOf} value={p.date} onChange={(e) => upPay(i, { date: e.target.value })} />
                <MoneyInput aria-label={`Payment ${i + 1} amount`} className="h-10 bg-white" value={p.amount} onValueChange={(v) => upPay(i, { amount: v })} />
                <NativeSelect value={p.method} onChange={(e) => upPay(i, { method: e.target.value })}>{PAYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</NativeSelect>
                <Input className="h-10 bg-white" placeholder="Old receipt no. (optional)" value={p.reference} onChange={(e) => upPay(i, { reference: e.target.value })} />
                <Button type="button" size="icon" variant="ghost" aria-label={`Remove payment ${i + 1}`} onClick={() => set({ payments: s.payments.filter((_, k) => k !== i) })}><Trash2 className="text-red-600" /></Button>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" onClick={() => set({ payments: [...s.payments, { date: '', amount: '', method: 'cash', reference: '' }] })}><Plus /> Add payment</Button>
              {!s.payments.length && due.length > 0 && (
                <Button type="button" variant="outline" onClick={() => set({ payments: due.map((r) => ({ date: r.due_date, amount: plain(r.total), method: 'cash', reference: '' })) })}><ListChecks /> Fill from schedule ({due.length})</Button>
              )}
              {s.payments.length > 0 && <span className="ml-auto text-sm font-semibold">{s.payments.length} payment{s.payments.length === 1 ? '' : 's'} · {peso(s.payments.reduce((a, p) => a + amt(p.amount), 0))}</span>}
            </div>
          </div>
        )}
      </Panel>

      <Panel title="Outstanding balance">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Balance as of" required hint="Later payments are recorded normally in LendFlow"><Input type="date" className="h-11" min={s.loanDate} max={today} value={s.asOf} onChange={(e) => e.target.value && set({ asOf: e.target.value })} /></Field>
          <Field label="Balance in your records (₱)" hint={s.schedule ? 'Follows the remaining schedule you entered below' : `Leave blank to use the computed ${data ? peso(data.computed.balance) : 'balance'}`}>
            <MoneyInput className="h-11" disabled={!!s.schedule} value={s.schedule ? '' : s.balance} onValueChange={(v) => set({ balance: v })} placeholder={data ? num(data.computed.balance, 2) : '0.00'} aria-label="Balance in your records" />
          </Field>
          <Field label="Unpaid penalties (₱)" hint="On top of the balance, if any"><MoneyInput className="h-11" value={s.penalties} onValueChange={(v) => set({ penalties: v })} /></Field>
          <label className="flex items-start gap-3 text-sm">
            <Switch checked={s.penaltyEnabled} onCheckedChange={(v) => set({ penaltyEnabled: v })} className="mt-0.5" />
            <span><span className="block font-medium">Charge late-payment penalties from now on</span><span className="block text-xs text-muted-foreground">Uses your business's penalty rule. Nothing is charged for days before the balance date.</span></span>
          </label>
        </div>
      </Panel>

      <Panel title="Remaining payment schedule"
        description={s.schedule ? 'The amounts are what the borrower still has to pay on each date.' : 'Computed from the loan terms. Edit it if the borrower follows different dates or amounts.'}
        actions={s.schedule
          ? <Button size="sm" variant="outline" onClick={() => set({ schedule: null })}><RotateCcw /> Use computed</Button>
          : <Button size="sm" variant="outline" disabled={!open.length} onClick={() => set({ schedule: open.map((r) => ({ due: r.due_date, amount: plain(r.remaining) })) })}><Pencil /> Edit</Button>}>
        {s.schedule ? (
          <div className="space-y-2">
            {s.schedule.map((r, i) => (
              <div key={i} className="flex gap-2">
                <Input type="date" aria-label={`Installment ${i + 1} due date`} className="h-10" min={s.loanDate} value={r.due} onChange={(e) => upRow(i, { due: e.target.value })} />
                <MoneyInput aria-label={`Installment ${i + 1} amount`} className="h-10" value={r.amount} onValueChange={(v) => upRow(i, { amount: v })} />
                <Button type="button" size="icon" variant="ghost" aria-label={`Remove installment ${i + 1}`} onClick={() => set({ schedule: s.schedule!.filter((_, k) => k !== i) })}><Trash2 className="text-red-600" /></Button>
              </div>
            ))}
            <div className="flex items-center justify-between">
              <Button type="button" variant="outline" onClick={() => set({ schedule: [...s.schedule!, { due: '', amount: '' }] })}><Plus /> Add installment</Button>
              <span className="text-sm font-semibold">{s.schedule.length} left · {peso(s.schedule.reduce((a, r) => a + amt(r.amount), 0))}</span>
            </div>
          </div>
        ) : open.length ? <MigratedSchedule rows={open} /> : <p className="text-sm text-muted-foreground">Complete the payments above to see the remaining installments.</p>}
      </Panel>
    </>
  )
}

/** Installments with what was paid before LendFlow and what remains. */
function MigratedSchedule({ rows }: { rows: MigratedInstallment[] }) {
  return (
    <div className="max-h-[420px] overflow-auto rounded-lg border">
      <table className="w-full min-w-[480px] text-sm">
        <thead className="sticky top-0 bg-slate-50 text-xs uppercase tracking-wide text-muted-foreground">
          <tr>{['#', 'Due date', 'Amount', 'Paid', 'Remaining', 'Status'].map((h, i) => <th key={h} className={cn('px-3 py-2 font-medium', i >= 2 && i <= 4 ? 'text-right' : 'text-left')}>{h}</th>)}</tr>
        </thead>
        <tbody className="tabular">
          {rows.map((r) => {
            const st = r.overdue ? 'overdue' : r.status
            return (
              <tr key={r.installment_no} className="border-t">
                <td className="px-3 py-1.5 text-muted-foreground">{r.installment_no}</td><td className="px-3 py-1.5">{fmtDate(r.due_date)}</td>
                <td className="px-3 py-1.5 text-right">{num(r.total, 2)}</td><td className="px-3 py-1.5 text-right text-muted-foreground">{num(r.amount_paid, 2)}</td>
                <td className="px-3 py-1.5 text-right font-semibold">{num(r.remaining, 2)}</td>
                <td className={cn('px-3 py-1.5', st === 'overdue' ? 'text-red-600' : 'text-muted-foreground')}>{(INSTALLMENT_STATUS as Record<string, { label: string }>)[st]?.label ?? st}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function Figures({ data, termsOnly }: { data: MigrationPreview; termsOnly: boolean }) {
  const t = data.totals
  const rows: [string, string, string?][] = [['Original loan amount', peso(t.principal)], ['Total interest', peso(t.total_interest)]]
  if (termsOnly) rows.push(['Installments', `${data.summary.installment_count} × ${peso(data.summary.installment_amount)}`], ['First – last due', `${fmtDate(data.summary.first_due_date)} – ${fmtDate(data.summary.last_due_date)}`])
  else {
    rows.push(['Total repayment', peso(t.total_repayment)], ['Paid before LendFlow', `− ${peso(t.paid)}`, 'text-green-600'])
    if (toNumber(t.unpaid_penalties) > 0) rows.push(['Unpaid penalties', peso(t.unpaid_penalties)])
    rows.push(['Principal still owed', peso(t.outstanding_principal)], ['Interest still owed', peso(t.outstanding_interest)], ['Installments', `${t.installments_paid} settled · ${t.installments_remaining} left`])
    if (toNumber(t.overdue_amount) > 0) rows.push(['Already overdue', peso(t.overdue_amount), 'text-red-600'])
  }
  return (
    <div className="space-y-3">
      <div className="rounded-xl bg-[#142B4A] p-4 text-white">
        <p className="text-xs uppercase tracking-wide text-white/60">{termsOnly ? 'Total to repay' : 'Outstanding balance'}</p>
        <p className="tabular text-3xl font-semibold">{peso(termsOnly ? t.total_repayment : t.total_outstanding)}</p>
        {!termsOnly && t.next_due && <p className="text-xs text-white/70">Next: {peso(t.next_due.amount)} due {fmtDate(t.next_due.due_date)}</p>}
      </div>
      <dl className="space-y-1.5 text-sm">
        {rows.map(([k, v, c]) => <div key={k} className="flex justify-between gap-3"><dt className="text-muted-foreground">{k}</dt><dd className={cn('tabular text-right font-medium', c)}>{v}</dd></div>)}
      </dl>
      {!termsOnly && data.warnings.map((w) => <p key={w} className="flex gap-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-900"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> {w}</p>)}
    </div>
  )
}
