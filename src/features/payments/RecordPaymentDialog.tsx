import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useForm, useWatch } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { toast } from 'sonner'
import {
  AlertTriangle, ArrowLeft, ArrowRight, Banknote, CheckCircle2, FileText, Info, Paperclip, Plus, Receipt, Search, X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Field, LoanStatusBadge, NativeSelect, Pill, Spinner, useDebounced } from '@/components/common'
import { FileDrop } from '@/components/common/FileDrop'
import { useAuth } from '@/features/auth/AuthProvider'
import { loansService } from '@/services/loans'
import { paymentsService } from '@/services/payments'
import { usersService } from '@/services/org'
import { newIdempotencyKey } from '@/services/api'
import { PAYMENT_METHODS } from '@/lib/constants'
import { errorMessage } from '@/lib/errors'
import { fmtDate, initials, peso, todayManila, toNumber } from '@/lib/format'
import { cn } from '@/lib/utils'
import { labelOf } from '@/lib/loanLabel'
import type { CollectionLoan, CollectionQuote, CollectionResult, InstallmentView, LoanView, PaymentResult } from '@/types/db'
import { dueOf, groupPayers, type Due, type Payer } from './payable'
import { penaltyNote, shareWithdrawal, unpaidAfter, type PenaltyTerms } from './shortfall'
import { receiptRange } from './receipt/model'
import { useIsMobile } from './useIsMobile'
import { ReceiptCard } from './receipt/ReceiptCard'

export type RecordPaymentDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Pre-selected loan. When omitted the dialog asks who is paying, then which of their loans. */
  loanId?: string
  /** Pre-selected installment to allocate first */
  installmentId?: string
  defaultType?: 'regular' | 'settlement'
  onRecorded?: (result: PaymentResult) => void
}

export function RecordPaymentDialog(props: RecordPaymentDialogProps) {
  const { open, onOpenChange } = props
  const isMobile = useIsMobile()
  // Remount the body every time the dialog opens so each open gets ONE fresh idempotency key.
  const [session, setSession] = useState(0)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) setSession((s) => s + 1)
    wasOpen.current = open
  }, [open])

  const title = 'Record payment'
  const description = props.loanId ? 'Enter the amount received.' : 'Choose the person, then enter what was collected.'
  const body = open ? <PaymentFlow key={session} {...props} /> : null

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="bottom" className="h-[94dvh] gap-0 rounded-t-2xl p-0">
          <SheetHeader className="border-b px-4 py-3 text-left">
            <SheetTitle>{title}</SheetTitle>
            <SheetDescription className="text-xs">{description}</SheetDescription>
          </SheetHeader>
          <div className="flex-1 overflow-y-auto px-4 pb-6 pt-4">{body}</div>
        </SheetContent>
      </Sheet>
    )
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92dvh] gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="text-xs">{description}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[calc(92dvh-5rem)] overflow-y-auto px-6 pb-6 pt-4">{body}</div>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------

/** What was just posted: one payment, or several loans collected together. */
type Posted = { kind: 'payment'; result: PaymentResult } | { kind: 'collection'; result: CollectionResult }

function PaymentFlow({ loanId: initialLoan, installmentId, defaultType, onRecorded, onOpenChange }: RecordPaymentDialogProps) {
  const [person, setPerson] = useState<{ id: string; name: string } | null>(null)
  const [posted, setPosted] = useState<Posted | null>(null)
  // after a payment on one of several loans, "another" stays with the same person
  const [stay, setStay] = useState(false)
  const [round, setRound] = useState(0)
  // opened for an early settlement: that is always one loan
  const direct = !!initialLoan && defaultType === 'settlement'
  // opened from a loan: the person is the loan's borrower, and their other loans are collected with it
  const loanQ = useQuery({ queryKey: ['loan', initialLoan], queryFn: () => loansService.get(initialLoan!), enabled: !!initialLoan && !direct })
  const who = person ?? (loanQ.data ? { id: loanQ.data.borrower_id, name: loanQ.data.borrower_name } : null)

  const done = (p: Posted, keepPerson: boolean) => {
    setPosted(p)
    setStay(keepPerson)
    const first = p.kind === 'payment' ? p.result : p.result.payments[0]
    if (first) onRecorded?.(first)
  }

  if (posted) {
    return (
      <SuccessView
        posted={posted}
        anotherLabel={!initialLoan && who && stay ? `Another payment from ${who.name}` : 'Record another'}
        onClose={() => onOpenChange(false)}
        onAnother={() => {
          setPosted(null)
          setRound((r) => r + 1)
          if (!initialLoan && !stay) setPerson(null)
        }}
      />
    )
  }
  if (direct) {
    return (
      <PaymentForm key={`${initialLoan}-${round}`} loanId={initialLoan!} loanName="" installmentId={round === 0 ? installmentId : undefined}
        defaultType={defaultType} canChangeLoan={false} onChangeLoan={() => {}} onDone={(r) => done({ kind: 'payment', result: r }, false)} />
    )
  }
  if (initialLoan && !who) {
    if (loanQ.error) return <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{errorMessage(loanQ.error, 'Loan not found')}</p>
    return <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground"><Spinner /> Loading loan…</div>
  }
  if (!who) return <PersonPicker onPick={(p) => setPerson({ id: p.borrowerId, name: p.name })} />
  return (
    <BorrowerPayment key={`${who.id}-${round}`} borrowerId={who.id} name={who.name} preferLoanId={initialLoan}
      installmentId={round === 0 ? installmentId : undefined} canChangePerson={!initialLoan} onBack={() => setPerson(null)} onDone={done} />
  )
}

// ---------------------------------------------------------------------------
// Step 1: who is paying?
// ---------------------------------------------------------------------------
const DUE_TEXT = { overdue: 'Overdue since', today: 'Due today', upcoming: 'Upcoming', none: 'No date' } as const
const DUE_COLOR = { overdue: 'text-red-600', today: 'text-amber-700', upcoming: 'text-slate-600', none: 'text-slate-600' } as const
const dueLabel = (d: Due) => (d.kind === 'today' ? `Due today, ${fmtDate(d.date)}` : `${DUE_TEXT[d.kind]}${d.date ? ` ${fmtDate(d.date)}` : ''}`)
const quotedDue = (l: CollectionLoan): Due => ({ kind: l.due_kind, date: l.due_date, amount: toNumber(l.due_amount) })

const PEOPLE_LIMIT = 500

function PersonPicker({ onPick }: { onPick: (p: Payer<LoanView>) => void }) {
  const [search, setSearch] = useState('')
  const term = useDebounced(search, 250)
  const q = useQuery({
    queryKey: ['loans', 'payable', term],
    queryFn: () => loansService.list({ statuses: ['active', 'defaulted'], search: term, pageSize: PEOPLE_LIMIT, order: 'next_due' }),
    placeholderData: keepPreviousData,
  })
  const people = useMemo(() => groupPayers(q.data?.rows ?? []), [q.data])
  const today = todayManila()
  return (
    <div className="space-y-3">
      <p className="text-base font-semibold">Who is paying?</p>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name or loan number" aria-label="Search borrower"
          className="h-12 pl-9 text-base sm:text-sm" />
      </div>
      {q.isLoading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground"><Spinner /> Searching…</div>
      ) : q.error ? (
        <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{errorMessage(q.error)}</p>
      ) : !people.length ? (
        <p className="py-10 text-center text-sm text-muted-foreground">No one with an active loan{term ? ` matches “${term}”` : ''}.</p>
      ) : (
        <ul className="space-y-2">
          {people.map((p) => {
            const due = dueOf(p.mostUrgent, today)
            return (
              <li key={p.borrowerId}>
                <button type="button" onClick={() => onPick(p)}
                  className="flex w-full items-center gap-3 rounded-xl border bg-white p-3 text-left transition hover:border-blue-300 hover:bg-blue-50/40 active:bg-blue-50">
                  <span className="grid size-10 shrink-0 place-items-center rounded-full bg-slate-100 text-sm font-semibold text-slate-700">{initials(p.name)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-base font-medium">{p.name}{p.mostUrgent.borrower_suspended && <span className="ml-1.5 align-middle text-xs font-medium text-amber-700">Suspended</span>}</span>
                    <span className={cn('block text-xs font-medium', DUE_COLOR[due.kind])}>{dueLabel(due)} · {peso(due.amount)}</span>
                  </span>
                  {p.loans.length > 1 && <Pill tone="blue" dot={false}>{p.loans.length} loans</Pill>}
                  <ArrowRight className="size-5 shrink-0 text-[#2563EB]" />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {(q.data?.count ?? 0) > PEOPLE_LIMIT && <p className="text-xs text-muted-foreground">Not everyone is shown. Type a name to find others.</p>}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Step 2: what is this person paying?
// One loan: its payment form. Several: all of them are collected together, and any can be unticked.
// ---------------------------------------------------------------------------
function BorrowerPayment({ borrowerId, name, preferLoanId, installmentId, canChangePerson, onBack, onDone }: {
  borrowerId: string
  name: string
  /** the loan the dialog was opened from, if any */
  preferLoanId?: string
  installmentId?: string
  canChangePerson: boolean
  onBack: () => void
  onDone: (p: Posted, keepPerson: boolean) => void
}) {
  const q = useQuery({ queryKey: ['collections', 'quote', borrowerId], queryFn: () => paymentsService.collectionQuote(borrowerId), staleTime: 0, gcTime: 0 })
  // paying one loan only, with every option of the single-loan form (early settlement, a chosen installment, proof)
  const [single, setSingle] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)

  if (q.isLoading) return <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground"><Spinner /> Loading loans…</div>
  if (q.error || !q.data) return <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{errorMessage(q.error, 'Loans could not be loaded')}</p>
  const loans = q.data.loans
  if (!loans.length) {
    return (
      <div className="space-y-3">
        <p className="py-8 text-center text-sm text-muted-foreground">{name} has no more loans to pay.</p>
        {canChangePerson && <Button type="button" variant="outline" className="h-11" onClick={onBack}><ArrowLeft /> Choose another person</Button>}
      </div>
    )
  }
  const several = loans.length > 1
  if (!several || single) {
    const l = loans.find((x) => x.loan_id === single) ?? loans[0]
    return (
      <PaymentForm loanId={l.loan_id} loanName={l.label}
        installmentId={l.loan_id === preferLoanId ? installmentId : undefined} canChangeLoan={several || canChangePerson}
        onChangeLoan={() => (several ? setSingle(null) : onBack())} onDone={(r) => onDone({ kind: 'payment', result: r }, several)} />
    )
  }
  if (picking) return <LoanCards name={name} loans={loans} onPick={(id) => { setSingle(id); setPicking(false) }} onBack={() => setPicking(false)} />
  return (
    <CollectionForm quote={q.data} canChangePerson={canChangePerson} onBack={onBack} onPayOne={() => setPicking(true)}
      onDone={(r) => onDone({ kind: 'collection', result: r }, false)} />
  )
}

function LoanCards({ name, loans, onPick, onBack }: { name: string; loans: CollectionLoan[]; onPick: (loanId: string) => void; onBack: () => void }) {
  return (
    <div className="space-y-3">
      <div className="rounded-2xl border bg-slate-50/70 p-3 sm:p-4">
        <div className="mb-3 flex items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-full bg-[#142B4A] text-sm font-semibold text-white">{initials(name)}</span>
          <div className="min-w-0">
            <p className="truncate text-base font-semibold">{name}</p>
            <p className="text-sm text-muted-foreground">Tap the one loan being paid. Early settlement is on the next screen.</p>
          </div>
        </div>
        <ul className="space-y-2.5">
          {loans.map((l) => {
            const due = quotedDue(l)
            return (
              <li key={l.loan_id}>
                <button type="button" onClick={() => onPick(l.loan_id)}
                  className={cn('flex w-full items-center gap-3 rounded-xl border-2 bg-white p-4 text-left transition hover:border-[#2563EB] focus-visible:border-[#2563EB] focus-visible:outline-none active:bg-blue-50',
                    due.kind === 'overdue' ? 'border-red-200' : 'border-slate-200')}>
                  <span className="min-w-0 flex-1">
                    <span className="block text-base font-semibold">{l.label}</span>
                    <span className={cn('block text-sm font-medium', DUE_COLOR[due.kind])}>{dueLabel(due)}</span>
                    <span className="mt-1 block text-xs text-muted-foreground">{l.loan_number} · balance {peso(l.balance)}</span>
                  </span>
                  <span className={cn('tabular shrink-0 text-lg font-bold', due.kind === 'overdue' ? 'text-red-600' : 'text-[#142B4A]')}>{peso(due.amount)}</span>
                  <ArrowRight className="size-5 shrink-0 text-[#2563EB]" />
                </button>
              </li>
            )
          })}
        </ul>
      </div>
      <Button type="button" variant="outline" className="h-11" onClick={onBack}><ArrowLeft /> Back to all loans</Button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Several loans collected at the same time. Every active loan and cash advance is ticked to start with;
// the total of the ticked ones is deducted from the ATM withdrawal and the rest goes back to the borrower.
// ---------------------------------------------------------------------------
const MONEY_2 = /^\d+(\.\d{1,2})?$/
const cleanMoney = (v: string) => v.replace(/[,\s₱]/g, '')
type CollectRow = { on: boolean; amount: string; typed: boolean }

function CollectionForm({ quote, canChangePerson, onBack, onPayOne, onDone }: {
  quote: CollectionQuote
  canChangePerson: boolean
  onBack: () => void
  onPayOne: () => void
  onDone: (r: CollectionResult) => void
}) {
  const qc = useQueryClient()
  const { can, access } = useAuth()
  // ONE idempotency key for this form instance — reused on every retry/double-click.
  const idemKey = useRef(newIdempotencyKey())
  const today = todayManila()
  const [paymentDate, setPaymentDate] = useState(today)
  const [method, setMethod] = useState('cash')
  const [reference, setReference] = useState('')
  const [notes, setNotes] = useState('')
  const [receivedBy, setReceivedBy] = useState(access?.user_id ?? '')
  const [fromAtm, setFromAtm] = useState(false)
  const [atm, setAtm] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const staffQ = useQuery({ queryKey: ['staff'], queryFn: usersService.list, enabled: can('collections.assign') })

  // what is due depends on the payment date (late penalties grow with it): quote again when it changes
  const dateOk = !!paymentDate && paymentDate <= today
  const requote = dateOk && paymentDate !== quote.as_of
  const dateQ = useQuery({
    queryKey: ['collections', 'quote', quote.borrower_id, paymentDate], enabled: requote, placeholderData: keepPreviousData,
    queryFn: () => paymentsService.collectionQuote(quote.borrower_id, paymentDate),
  })
  const loans = useMemo(() => (requote ? dateQ.data ?? quote : quote).loans, [requote, dateQ.data, quote])

  const [rows, setRows] = useState<Record<string, CollectRow>>(() =>
    Object.fromEntries(quote.loans.map((l) => [l.loan_id, { on: true, amount: toNumber(l.due_amount).toFixed(2), typed: false }])))
  // amounts that were not typed follow the amount due on the chosen date
  useEffect(() => {
    setRows((prev) => Object.fromEntries(loans.map((l) => {
      const r = prev[l.loan_id] ?? { on: true, amount: '', typed: false }
      return [l.loan_id, r.typed ? r : { ...r, amount: toNumber(l.due_amount).toFixed(2) }]
    })))
  }, [loans])
  const setRow = (id: string, patch: Partial<CollectRow>) => setRows((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }))

  const chosen = loans.filter((l) => rows[l.loan_id]?.on)
  const amountOf = (l: CollectionLoan) => Number(rows[l.loan_id]?.amount) || 0
  const total = Math.round(chosen.reduce((a, l) => a + amountOf(l), 0) * 100) / 100
  const withdrawn = Number(atm) || 0
  // the ATM did not give enough: all of it is deducted, the oldest due loan first, and the rest stays unpaid
  const notEnough = fromAtm && withdrawn > 0 && withdrawn < total
  const shares = notEnough ? shareWithdrawal(withdrawn, chosen.map((l) => ({ id: l.loan_id, due: amountOf(l), date: l.due_date }))) : null
  const payOf = (l: CollectionLoan) => (shares ? shares[l.loan_id] ?? 0 : amountOf(l))
  const paying = chosen.filter((l) => payOf(l) > 0)
  const paid = Math.round(paying.reduce((a, l) => a + payOf(l), 0) * 100) / 100
  const change = Math.round((withdrawn - paid) * 100) / 100
  // loans that keep an unpaid balance on this cutoff
  const asOf = dateOk ? paymentDate : today
  const shortOf = (l: CollectionLoan) => Math.round((toNumber(l.due_amount) - payOf(l)) * 100) / 100
  const shortLoans = paid > 0 ? chosen.filter((l) => l.due_date && shortOf(l) > 0) : []
  const termsQ = useQuery({
    queryKey: ['loan', 'penalty-terms', shortLoans.map((l) => l.loan_id).join(',')], enabled: shortLoans.length > 0, placeholderData: keepPreviousData,
    queryFn: () => Promise.all(shortLoans.map(async (l) => {
      const [loan, open] = await Promise.all([loansService.get(l.loan_id), paymentsService.openInstallments(l.loan_id)])
      return { id: l.loan_id, terms: loan as PenaltyTerms, open }
    })),
  })
  const unpaid: Unpaid[] = shortLoans.flatMap((l) => {
    const x = termsQ.data?.find((t) => t.id === l.loan_id)
    if (!x) return []
    const due = x.open.filter((i) => i.due_date <= asOf).map((i, n) => ({ id: i.id, date: i.due_date, due: toNumber(i.amount_remaining) + (n === 0 ? toNumber(l.projected_penalty) : 0) }))
    return [{ label: l.label, short: shortOf(l), date: unpaidAfter(payOf(l), due).date ?? l.due_date!, terms: x.terms }]
  })

  const rowError = (l: CollectionLoan): string | null => {
    const r = rows[l.loan_id]
    if (!r?.on) return null
    const a = r.amount.trim()
    if (!a) return 'Enter the amount'
    if (!(Number(a) > 0)) return 'Must be more than zero'
    if (!MONEY_2.test(a)) return 'Use at most 2 decimal places'
    if (Number(a) > toNumber(l.balance) + 0.004) return `More than the balance of ${peso(l.balance)}`
    return null
  }
  const errors: Record<string, string> = {}
  if (!chosen.length) errors.items = 'Tick at least one loan to collect'
  if (!paymentDate) errors.payment_date = 'Select the payment date'
  else if (paymentDate > today) errors.payment_date = 'Payment date cannot be in the future'
  if (reference.length > 80) errors.reference_no = 'At most 80 characters'
  else if (method !== 'cash' && !reference.trim()) errors.reference_no = 'A transaction reference is required for non-cash payments'
  if (notes.length > 500) errors.notes = 'At most 500 characters'
  if (fromAtm) {
    const w = atm.trim()
    if (!w) errors.atm_withdrawal = 'Enter the amount withdrawn from the ATM'
    else if (!MONEY_2.test(w)) errors.atm_withdrawal = 'Use at most 2 decimal places'
    else if (!(Number(w) > 0)) errors.atm_withdrawal = 'Must be more than zero'
  }
  const invalid = Object.keys(errors).length > 0 || chosen.some((l) => rowError(l))
  const err = (k: string) => (submitted ? errors[k] : undefined)

  const mutation = useMutation({
    mutationFn: () => paymentsService.recordCollection({
      items: paying.map((l) => ({ loan_id: l.loan_id, amount: Number(payOf(l).toFixed(2)) })),
      payment_date: paymentDate,
      method,
      reference_no: reference.trim() || null,
      notes: notes.trim() || null,
      received_by: receivedBy || null,
      atm_withdrawal: fromAtm && atm ? Number(Number(atm).toFixed(2)) : null,
      idempotency_key: idemKey.current,
    }),
    onSuccess: (r) => {
      for (const key of ['loan', 'loans', 'payments', 'installments', 'dashboard', 'collections', 'borrower', 'report', 'penalties', 'settlement']) {
        void qc.invalidateQueries({ queryKey: [key] })
      }
      if (r.duplicate) toast.info('This collection was already recorded — showing the original receipt.')
      else toast.success(`${peso(r.total_amount)} collected · ${r.payments.length} loans`)
      onDone(r)
    },
    onError: (e) => toast.error(errorMessage(e)),
  })
  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (mutation.isPending) return
    setSubmitted(true)
    if (invalid) return
    mutation.mutate()
  }
  const collectors = (staffQ.data ?? []).filter((s) => s.is_active)
  const allOn = chosen.length === loans.length

  return (
    <form onSubmit={submit} className="space-y-5">
      <div className="rounded-2xl border bg-slate-50/70 p-3 sm:p-4">
        <div className="mb-3 flex items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-full bg-[#142B4A] text-sm font-semibold text-white">{initials(quote.borrower_name)}</span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-base font-semibold">{quote.borrower_name}</p>
            <p className="text-sm text-muted-foreground">{loans.length} active accounts, collected together. Untick any that is not being paid.</p>
          </div>
          {canChangePerson && <Button type="button" variant="ghost" size="sm" className="h-8 shrink-0" onClick={onBack}><ArrowLeft /> Change</Button>}
        </div>
        <ul className="space-y-2.5">
          {loans.map((l) => {
            const r = rows[l.loan_id] ?? { on: true, amount: '', typed: false }
            const due = quotedDue(l)
            const problem = submitted || r.typed ? rowError(l) : null
            return (
              <li key={l.loan_id} className={cn('rounded-xl border-2 bg-white p-3 transition', !r.on ? 'border-slate-200 opacity-60' : due.kind === 'overdue' ? 'border-red-200' : 'border-blue-200')}>
                <div className="flex items-center gap-3">
                  <input type="checkbox" className="size-6 shrink-0 accent-[#2563EB]" checked={r.on} aria-label={`Collect ${l.label}`}
                    onChange={(e) => setRow(l.loan_id, { on: e.target.checked })} />
                  <div className="min-w-0 flex-1">
                    <p className="text-base font-semibold">{l.label}</p>
                    <p className={cn('text-sm font-medium', DUE_COLOR[due.kind])}>{dueLabel(due)}</p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">{l.loan_number} · balance {peso(l.balance)}</p>
                  </div>
                  <div className="relative w-32 shrink-0 sm:w-36">
                    <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 font-semibold text-muted-foreground">₱</span>
                    <Input inputMode="decimal" autoComplete="off" placeholder="0.00" disabled={!r.on} aria-label={`Amount for ${l.label}`}
                      aria-invalid={!!problem} value={r.amount}
                      onChange={(e) => setRow(l.loan_id, { amount: cleanMoney(e.target.value), typed: true })}
                      className={cn('tabular h-12 pl-7 text-right text-lg font-semibold', problem && 'border-red-400')} />
                  </div>
                </div>
                {problem && <p className="mt-1.5 text-right text-xs text-red-600">{problem}</p>}
                {toNumber(l.projected_penalty) > 0 && r.on && (
                  <p className="mt-1.5 text-[11px] text-amber-800">Includes {peso(l.projected_penalty)} of late penalties up to the payment date.</p>
                )}
              </li>
            )
          })}
        </ul>
        {submitted && errors.items && <p className="mt-2 text-sm text-red-600">{errors.items}</p>}
        <div className="mt-3 flex items-center justify-between rounded-lg bg-[#142B4A] px-3 py-2.5 text-white">
          <span className="text-sm">{allOn ? `Total of all ${loans.length}` : `Total of ${chosen.length} of ${loans.length}`}</span>
          <span className="tabular text-lg font-bold">{peso(total)}</span>
        </div>
      </div>

      {/* ATM collection: one withdrawal pays every ticked loan; the rest goes back to the borrower */}
      <div className={cn('rounded-xl border p-3 transition', fromAtm ? 'border-blue-200 bg-blue-50/50' : 'bg-white')}>
        <label className="flex cursor-pointer items-center gap-3">
          <input type="checkbox" className="size-5 accent-[#2563EB]" checked={fromAtm} onChange={(e) => setFromAtm(e.target.checked)} />
          <span className="min-w-0">
            <span className="block text-sm font-medium">Collected from the borrower's ATM</span>
            <span className="block text-xs text-muted-foreground">Enter the amount withdrawn. The payment is deducted and the rest is returned. If it is not enough, all of it is deducted.</span>
          </span>
        </label>
        {fromAtm && (
          <div className="mt-3 space-y-2">
            <Field label="ATM withdrawal (₱)" required error={err('atm_withdrawal')}>
              <div className="relative">
                <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 font-semibold text-muted-foreground">₱</span>
                <Input inputMode="decimal" autoComplete="off" placeholder="0.00" className="tabular h-12 pl-8 text-lg font-semibold"
                  value={atm} onChange={(e) => setAtm(cleanMoney(e.target.value))} />
              </div>
            </Field>
            <dl className="tabular space-y-1 rounded-lg bg-white px-3 py-2 text-sm ring-1 ring-slate-200">
              <div className="flex justify-between"><dt className="text-muted-foreground">ATM withdrawal</dt><dd>{peso(withdrawn)}</dd></div>
              {chosen.map((l) => (
                <div key={l.loan_id} className="flex justify-between gap-3"><dt className="text-muted-foreground">{l.label}{notEnough ? ` (${peso(amountOf(l))} due)` : ''}</dt><dd>− {peso(withdrawn > 0 ? payOf(l) : amountOf(l))}</dd></div>
              ))}
              <div className="flex justify-between border-t pt-1 font-medium"><dt>Total deducted</dt><dd>{peso(withdrawn > 0 ? paid : total)}</dd></div>
              {notEnough
                ? <div className="flex justify-between font-semibold text-red-600"><dt>Not enough by</dt><dd>{peso(total - withdrawn)}</dd></div>
                : <div className="flex justify-between font-semibold"><dt>Returned to borrower</dt><dd>{peso(withdrawn > 0 ? change : 0)}</dd></div>}
            </dl>
          </div>
        )}
      </div>

      <UnpaidNote items={unpaid} asOf={asOf} />

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Payment date" required error={err('payment_date')}>
          <Input type="date" max={today} className="h-12" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} />
        </Field>
        <Field label="Payment method" required>
          <NativeSelect className="h-12" value={method} onChange={(e) => setMethod(e.target.value)}>
            {PAYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Transaction reference" required={method !== 'cash'} error={err('reference_no')} className="sm:col-span-2">
          <Input className="h-12" autoComplete="off" placeholder={REF_PLACEHOLDER[method] ?? 'Reference no.'} value={reference} onChange={(e) => setReference(e.target.value)} />
        </Field>
        {can('collections.assign') && collectors.length > 0 && (
          <Field label="Received by" className="sm:col-span-2">
            <NativeSelect className="h-12" value={receivedBy} onChange={(e) => setReceivedBy(e.target.value)}>
              {collectors.map((s) => <option key={s.id} value={s.id}>{s.full_name}{s.id === access?.user_id ? ' (me)' : ''}</option>)}
            </NativeSelect>
          </Field>
        )}
      </div>

      <Field label="Notes" error={err('notes')}>
        <Textarea rows={2} placeholder="Optional remarks (e.g. paid at branch, promise for balance)" value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>

      <button type="button" className="text-left text-sm font-medium text-[#2563EB] hover:underline" onClick={onPayOne}>
        Early settlement, a chosen installment or proof of payment? Pay one loan only
      </button>

      <div className="sticky -bottom-6 -mx-1 -mb-6 flex flex-col gap-2 border-t bg-background/95 px-1 pb-6 pt-3 backdrop-blur sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted-foreground">
          {paid > 0
            ? <>Recording <b className="tabular text-foreground">{peso(paid)}</b> on {paying.length} {paying.length === 1 ? 'loan' : 'loans'} · {fmtDate(paymentDate)}{fromAtm && withdrawn > paid ? <> · return <b className="tabular text-foreground">{peso(change)}</b></> : null}</>
            : 'Duplicate submissions are blocked automatically.'}
        </p>
        <Button type="submit" className="h-12 w-full text-base sm:w-auto sm:px-8" disabled={mutation.isPending || (requote && dateQ.isFetching)}>
          {mutation.isPending ? <Spinner /> : <Banknote />} {mutation.isPending ? 'Posting…' : 'Post payment'}
        </Button>
      </div>
    </form>
  )
}

// ---------------------------------------------------------------------------
// Step 3: payment form
// ---------------------------------------------------------------------------
const schema = z.object({
  payment_type: z.enum(['regular', 'settlement']),
  installment_id: z.string().optional(),
  amount: z.string().min(1, 'Enter the amount received')
    .refine((v) => Number(v) > 0, 'Amount must be greater than zero')
    .refine((v) => /^\d+(\.\d{1,2})?$/.test(v.trim()), 'Use at most 2 decimal places'),
  payment_date: z.string().min(1, 'Select the payment date').refine((v) => v <= todayManila(), 'Payment date cannot be in the future'),
  method: z.string().min(1),
  reference_no: z.string().max(80).optional(),
  notes: z.string().max(500).optional(),
  received_by: z.string().optional(),
  from_atm: z.boolean(),
  atm_withdrawal: z.string().optional(),
}).superRefine((v, ctx) => {
  if (v.method !== 'cash' && !v.reference_no?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['reference_no'], message: 'A transaction reference is required for non-cash payments' })
  }
  if (v.from_atm) {
    const w = v.atm_withdrawal?.trim() ?? ''
    if (!w) ctx.addIssue({ code: 'custom', path: ['atm_withdrawal'], message: 'Enter the amount withdrawn from the ATM' })
    else if (!/^\d+(\.\d{1,2})?$/.test(w)) ctx.addIssue({ code: 'custom', path: ['atm_withdrawal'], message: 'Use at most 2 decimal places' })
    else if (!(Number(w) > 0)) ctx.addIssue({ code: 'custom', path: ['atm_withdrawal'], message: 'Must be more than zero' })
    // an installment can be paid in part, a settlement cannot
    else if (v.payment_type === 'settlement' && Number(w) < Number(v.amount || 0)) {
      ctx.addIssue({ code: 'custom', path: ['atm_withdrawal'], message: 'Not enough to pay off the loan. Choose Regular payment to record what was withdrawn.' })
    }
  }
})
type FormValues = z.infer<typeof schema>

/** What is really posted: a withdrawal smaller than the amount due is deducted whole. */
const postedAmount = (v: Pick<FormValues, 'payment_type' | 'amount' | 'from_atm' | 'atm_withdrawal'>) => {
  const amt = Number(v.amount) || 0
  const w = Number(v.atm_withdrawal) || 0
  return v.payment_type === 'regular' && v.from_atm && w > 0 ? Math.min(amt, w) : amt
}

type Unpaid = { label?: string; short: number; date: string; terms: PenaltyTerms }

/** The payment does not cover the cutoff: what stays unpaid, and the penalty that follows. */
function UnpaidNote({ items, asOf }: { items: Unpaid[]; asOf: string }) {
  if (!items.length) return null
  return (
    <div role="status" className="space-y-1.5 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
      <p className="flex items-center gap-2 font-semibold"><AlertTriangle className="size-4 shrink-0" /> {peso(items.reduce((a, x) => a + x.short, 0))} will stay unpaid</p>
      {items.map((x, i) => (
        <p key={x.label ?? i}>{x.label && <b>{x.label}: </b>}{items.length > 1 && `${peso(x.short)} `}{items.length > 1 ? 'of' : 'From'} the payment due {fmtDate(x.date)}. {penaltyNote(x.short, x.date, x.terms, asOf)}</p>
      ))}
    </div>
  )
}

const REF_PLACEHOLDER: Record<string, string> = {
  bank_transfer: 'Bank reference / transaction no.',
  e_wallet: 'GCash / Maya reference no.',
  check: 'Check number and bank',
  other: 'Reference no.',
  cash: 'Optional (e.g. collector slip no.)',
}

function PaymentForm({ loanId, loanName, installmentId, defaultType, canChangeLoan, onChangeLoan, onDone }: {
  loanId: string
  /** the name on the card that was tapped ("Loan 1", "Cash advance") */
  loanName: string
  installmentId?: string
  defaultType?: 'regular' | 'settlement'
  canChangeLoan: boolean
  onChangeLoan: () => void
  onDone: (r: PaymentResult) => void
}) {
  const qc = useQueryClient()
  const { organization, can, access } = useAuth()
  // ONE idempotency key for this form instance — reused on every retry/double-click.
  const idemKey = useRef(newIdempotencyKey())
  const proofPath = useRef<string | null>(null)
  const [proof, setProof] = useState<File | null>(null)
  const [proofPreview, setProofPreview] = useState<string | null>(null)

  const loanQ = useQuery({ queryKey: ['loan', loanId], queryFn: () => loansService.get(loanId) })
  const instQ = useQuery({ queryKey: ['installments', 'open', loanId], queryFn: () => paymentsService.openInstallments(loanId) })
  const staffQ = useQuery({ queryKey: ['staff'], queryFn: usersService.list, enabled: can('collections.assign') })

  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: {
      payment_type: defaultType ?? 'regular',
      installment_id: installmentId ?? '',
      amount: '',
      payment_date: todayManila(),
      method: 'cash',
      reference_no: '',
      notes: '',
      received_by: access?.user_id ?? '',
      from_atm: false,
      atm_withdrawal: '',
    },
  })
  const [type, paymentDate, method, targetId, amount, fromAtm, atmWithdrawal] = useWatch({
    control: form.control, name: ['payment_type', 'payment_date', 'method', 'installment_id', 'amount', 'from_atm', 'atm_withdrawal'],
  })
  const loan = loanQ.data
  const installments = useMemo(() => instQ.data ?? [], [instQ.data])

  // projected (not yet posted) penalties as of the payment date — the server posts them before allocating
  const overdueIds = installments.filter((i) => i.due_date < (paymentDate || todayManila())).map((i) => i.id).slice(0, 24)
  const penQ = useQuery({
    queryKey: ['penalties', loanId, paymentDate, overdueIds.join(',')],
    enabled: !!loan?.penalty_enabled && overdueIds.length > 0 && !!paymentDate,
    queryFn: async () => {
      const entries = await Promise.all(overdueIds.map(async (id) => [id, toNumber(await paymentsService.projectedPenalty(id, paymentDate))] as const))
      return Object.fromEntries(entries) as Record<string, number>
    },
  })
  const projected = useMemo(() => penQ.data ?? {}, [penQ.data])
  const projectedTotal = Object.values(projected).reduce((a, b) => a + b, 0)

  const settleQ = useQuery({
    queryKey: ['settlement', loanId, paymentDate],
    enabled: type === 'settlement' && !!paymentDate && paymentDate <= todayManila(),
    queryFn: () => loansService.settlementQuote(loanId, paymentDate),
  })

  // lock the amount to the payoff quote in settlement mode
  useEffect(() => {
    if (type === 'settlement' && settleQ.data) {
      form.setValue('amount', toNumber(settleQ.data.total).toFixed(2), { shouldValidate: true })
      form.setValue('installment_id', '')
    }
  }, [type, settleQ.data, form])

  // default target: the requested installment, otherwise the oldest open one
  useEffect(() => {
    if (!installmentId && installments.length && !form.getValues('installment_id') && type === 'regular') {
      form.setValue('installment_id', installments[0].id)
    }
  }, [installments, installmentId, form, type])

  const remainingOf = (i: InstallmentView) => toNumber(i.amount_remaining) + (projected[i.id] ?? 0)
  const target = installments.find((i) => i.id === targetId)
  const overdueTotal = installments.filter((i) => i.due_date < (paymentDate || todayManila())).reduce((a, i) => a + remainingOf(i), 0)
  const fullBalance = toNumber(loan?.total_outstanding) + projectedTotal
  const amt = Number(amount) || 0
  const withdrawn = Number(atmWithdrawal) || 0
  const pay = postedAmount({ payment_type: type, amount, from_atm: fromAtm, atm_withdrawal: atmWithdrawal })
  const notEnough = pay < amt
  // what is due on the payment date (or the chosen installment) is filled in until another amount is typed
  const [typed, setTyped] = useState(false)
  const [picked, setPicked] = useState(!!installmentId)
  const asOf = paymentDate || todayManila()
  const dueNow = installments.filter((i) => i.due_date <= asOf)
  const dueTotal = dueNow.reduce((a, i) => a + remainingOf(i), 0)
  const suggested = target && (picked || !dueNow.length) ? remainingOf(target) : dueTotal
  useEffect(() => {
    if (type === 'regular' && !typed && suggested > 0) form.setValue('amount', suggested.toFixed(2))
  }, [type, typed, suggested, form])
  const cutoff = target && !dueNow.includes(target) && (picked || !dueNow.length) ? [...dueNow, target] : dueNow
  const left = unpaidAfter(pay, cutoff.map((i) => ({ id: i.id, due: remainingOf(i), date: i.due_date })), targetId || undefined)
  const exceeds = type === 'regular' && amt > fullBalance + 0.004

  const chips: { label: string; value: number }[] = []
  if (target) chips.push({ label: `Installment #${target.installment_no}`, value: remainingOf(target) })
  if (overdueTotal > 0 && (!target || Math.abs(overdueTotal - remainingOf(target)) > 0.004)) chips.push({ label: 'All overdue', value: overdueTotal })
  if (fullBalance > 0) chips.push({ label: 'Full contract balance', value: fullBalance })

  const mutation = useMutation({
    mutationFn: async (v: FormValues) => {
      if (proof && !proofPath.current && organization) {
        proofPath.current = await paymentsService.uploadProof(organization.id, loanId, proof)
      }
      return paymentsService.record({
        loan_id: loanId,
        amount: Number(postedAmount(v).toFixed(2)),
        payment_date: v.payment_date,
        method: v.method,
        reference_no: v.reference_no?.trim() || null,
        notes: v.notes?.trim() || null,
        proof_path: proofPath.current,
        payment_type: v.payment_type,
        installment_id: v.payment_type === 'regular' ? v.installment_id || null : null,
        received_by: v.received_by || null,
        atm_withdrawal: v.from_atm && v.atm_withdrawal ? Number(Number(v.atm_withdrawal).toFixed(2)) : null,
        idempotency_key: idemKey.current,
      })
    },
    onSuccess: (r) => {
      for (const key of ['loan', 'loans', 'payments', 'installments', 'dashboard', 'collections', 'borrower', 'report', 'penalties', 'settlement']) {
        void qc.invalidateQueries({ queryKey: [key] })
      }
      if (r.duplicate) toast.info('This payment was already recorded — showing the original receipt.')
      else toast.success(`Payment ${r.payment_number} recorded · Receipt ${r.receipt_number}`)
      onDone(r)
    },
    onError: (e) => toast.error(errorMessage(e)),
  })

  const onSubmit = form.handleSubmit((v) => {
    if (mutation.isPending) return
    if (v.payment_type === 'settlement' && !settleQ.data) return toast.error('The settlement quote is still loading')
    mutation.mutate(v)
  })

  if (loanQ.isLoading) return <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground"><Spinner /> Loading loan…</div>
  if (loanQ.error || !loan) return <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{errorMessage(loanQ.error, 'Loan not found')}</p>

  const payable = loan.status === 'active' || loan.status === 'defaulted'
  const e = form.formState.errors
  const collectors = (staffQ.data ?? []).filter((s) => s.is_active)

  return (
    <form onSubmit={onSubmit} className="space-y-5">
      <LoanHeader loan={loan} name={loanName || labelOf(loan)} projectedPenalty={projectedTotal} canChange={canChangeLoan} onChange={onChangeLoan} />

      {!payable ? (
        <div className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" /> Payments can only be recorded on active loans. This loan is <LoanStatusBadge status={loan.status} />.
        </div>
      ) : (
        <>
          {/* payment type */}
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Payment type">
            {(['regular', 'settlement'] as const).map((t) => (
              <button key={t} type="button" role="radio" aria-checked={type === t}
                onClick={() => {
                  form.setValue('payment_type', t)
                  if (t === 'regular') { form.setValue('amount', ''); setTyped(false) }
                }}
                className={cn('rounded-xl border-2 p-3 text-left transition',
                  type === t ? 'border-blue-600 bg-blue-50/60' : 'border-slate-200 bg-white hover:border-slate-300')}>
                <p className="text-sm font-semibold">{t === 'regular' ? 'Regular payment' : 'Early settlement'}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{t === 'regular' ? 'Installments, partial or advance payment' : 'Pay off the loan today — no unearned interest'}</p>
              </button>
            ))}
          </div>

          {type === 'settlement' ? (
            <SettlementQuoteBox loading={settleQ.isLoading} error={settleQ.error} quote={settleQ.data} paymentDate={paymentDate} />
          ) : (
            <Field label="Apply first to installment" hint="Any excess continues to the next installments (advance payment).">
              {instQ.isLoading ? (
                <div className="h-12 animate-pulse rounded-md bg-muted" />
              ) : (
                <NativeSelect className="h-12 text-base sm:text-sm" {...form.register('installment_id', { onChange: () => { setPicked(true); setTyped(false) } })}>
                  <option value="">Oldest unpaid installment first</option>
                  {installments.map((i) => {
                    const overdue = i.due_date < (paymentDate || todayManila())
                    const pen = projected[i.id] ?? 0
                    return (
                      <option key={i.id} value={i.id}>
                        #{i.installment_no} · due {fmtDate(i.due_date)} · {peso(remainingOf(i))}{overdue ? ' · OVERDUE' : ''}{pen > 0 ? ` (incl. ${peso(pen)} penalty)` : ''}{i.status === 'partially_paid' ? ' · partial' : ''}
                      </option>
                    )
                  })}
                </NativeSelect>
              )}
            </Field>
          )}

          {/* amount */}
          <Field label={fromAtm ? 'Amount to deduct (₱)' : 'Amount received (₱)'} required error={e.amount?.message}>
            <div className="relative">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-lg font-semibold text-muted-foreground">₱</span>
              <Input inputMode="decimal" autoComplete="off" readOnly={type === 'settlement'} placeholder="0.00"
                className={cn('tabular h-14 pl-8 text-2xl font-semibold', type === 'settlement' && 'bg-slate-50')}
                {...form.register('amount', { onChange: () => setTyped(true), setValueAs: (v: string) => String(v ?? '').replace(/[,\s₱]/g, '') })} />
            </div>
          </Field>
          {type === 'regular' && chips.length > 0 && (
            <div className="-mt-2 flex flex-wrap gap-2">
              {chips.map((c) => (
                <button key={c.label} type="button" onClick={() => { setTyped(true); form.setValue('amount', c.value.toFixed(2), { shouldValidate: true }) }}
                  className="rounded-full border bg-white px-3 py-2 text-xs font-medium transition hover:border-blue-300 hover:bg-blue-50 active:bg-blue-100">
                  {c.label} · <span className="tabular">{peso(c.value)}</span>
                </button>
              ))}
            </div>
          )}
          {exceeds && (
            <p className="-mt-2 flex items-start gap-1.5 rounded-md bg-red-50 px-3 py-2 text-xs text-red-700">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> The amount exceeds the total balance of {peso(fullBalance)}.
            </p>
          )}
          {type === 'regular' && amt > 0 && !exceeds && Math.abs(amt - fullBalance) < 0.005 && (
            <p className="-mt-2 flex items-start gap-1.5 rounded-md bg-blue-50 px-3 py-2 text-xs text-blue-800">
              <Info className="mt-0.5 size-3.5 shrink-0" /> This pays every remaining installment including future interest. If the borrower is paying off early, use <b>Early settlement</b> instead so unearned interest is not charged.
            </p>
          )}

          {/* ATM collection: the collector withdraws from the borrower's ATM, keeps the payment, returns the rest */}
          <div className={cn('rounded-xl border p-3 transition', fromAtm ? 'border-blue-200 bg-blue-50/50' : 'bg-white')}>
            <label className="flex cursor-pointer items-center gap-3">
              <input type="checkbox" className="size-5 accent-[#2563EB]" {...form.register('from_atm')} />
              <span className="min-w-0">
                <span className="block text-sm font-medium">Collected from the borrower's ATM</span>
                <span className="block text-xs text-muted-foreground">Enter the amount withdrawn. The payment is deducted and the rest is returned. If it is not enough, all of it is deducted.</span>
              </span>
            </label>
            {fromAtm && (
              <div className="mt-3 space-y-2">
                <Field label="ATM withdrawal (₱)" required error={e.atm_withdrawal?.message}>
                  <div className="relative">
                    <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 font-semibold text-muted-foreground">₱</span>
                    <Input inputMode="decimal" autoComplete="off" placeholder="0.00" className="tabular h-12 pl-8 text-lg font-semibold"
                      {...form.register('atm_withdrawal', { setValueAs: (v: string) => String(v ?? '').replace(/[,\s₱]/g, '') })} />
                  </div>
                </Field>
                <dl className="tabular space-y-1 rounded-lg bg-white px-3 py-2 text-sm ring-1 ring-slate-200">
                  <div className="flex justify-between"><dt className="text-muted-foreground">ATM withdrawal</dt><dd>{peso(withdrawn)}</dd></div>
                  <div className="flex justify-between"><dt className="text-muted-foreground">Loan payment{notEnough ? ` (${peso(amt)} due)` : ''}</dt><dd>− {peso(pay)}</dd></div>
                  {notEnough
                    ? <div className="flex justify-between border-t pt-1 font-semibold text-red-600"><dt>Not enough by</dt><dd>{peso(amt - pay)}</dd></div>
                    : <div className="flex justify-between border-t pt-1 font-semibold"><dt>Returned to borrower</dt><dd>{peso(Math.max(0, withdrawn - pay))}</dd></div>}
                </dl>
              </div>
            )}
          </div>

          {type === 'regular' && pay > 0 && !exceeds && left.short > 0 && left.date && (
            <UnpaidNote items={[{ short: left.short, date: left.date, terms: loan }]} asOf={asOf} />
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Payment date" required error={e.payment_date?.message}>
              <Input type="date" max={todayManila()} className="h-12" {...form.register('payment_date')} />
            </Field>
            <Field label="Payment method" required>
              <NativeSelect className="h-12" {...form.register('method')}>
                {PAYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Transaction reference" required={method !== 'cash'} error={e.reference_no?.message} className="sm:col-span-2">
              <Input className="h-12" autoComplete="off" placeholder={REF_PLACEHOLDER[method] ?? 'Reference no.'} {...form.register('reference_no')} />
            </Field>
            {can('collections.assign') && collectors.length > 0 && (
              <Field label="Received by" className="sm:col-span-2">
                <NativeSelect className="h-12" {...form.register('received_by')}>
                  {collectors.map((s) => <option key={s.id} value={s.id}>{s.full_name}{s.id === access?.user_id ? ' (me)' : ''}</option>)}
                </NativeSelect>
              </Field>
            )}
          </div>

          <Field label="Proof of payment" hint="Photo of the deposit slip, e-wallet screenshot or signed collection slip (optional)">
            {proof ? (
              <div className="flex items-center gap-3 rounded-lg border bg-slate-50 p-3">
                {proofPreview ? <img src={proofPreview} alt="" className="size-14 rounded object-cover" /> : <FileText className="size-8 text-slate-400" />}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{proof.name}</p>
                  <p className="text-xs text-muted-foreground">{(proof.size / 1024).toFixed(0)} KB</p>
                </div>
                <Button type="button" variant="ghost" size="icon" onClick={() => { setProof(null); setProofPreview(null); proofPath.current = null }} aria-label="Remove file"><X /></Button>
              </div>
            ) : (
              <FileDrop accept="image/*,application/pdf" label={<span className="inline-flex items-center gap-1.5"><Paperclip className="size-3.5" /> Attach photo or PDF</span>}
                hint="Max 10 MB" onFile={(f) => {
                  if (f.size > 10 * 1024 * 1024) return toast.error('File is larger than 10 MB')
                  setProof(f)
                  proofPath.current = null
                  setProofPreview(f.type.startsWith('image/') ? URL.createObjectURL(f) : null)
                }} />
            )}
          </Field>

          <Field label="Notes">
            <Textarea rows={2} placeholder="Optional remarks (e.g. paid at branch, promise for balance)" {...form.register('notes')} />
          </Field>

          <div className="sticky -bottom-6 -mx-1 -mb-6 flex flex-col gap-2 border-t bg-background/95 px-1 pb-6 pt-3 backdrop-blur sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-muted-foreground">
              {pay > 0 ? <>Recording <b className="tabular text-foreground">{peso(pay)}</b> · {fmtDate(paymentDate)}{fromAtm && withdrawn > pay ? <> · return <b className="tabular text-foreground">{peso(withdrawn - pay)}</b></> : null}</> : 'Duplicate submissions are blocked automatically.'}
            </p>
            <Button type="submit" className="h-12 w-full text-base sm:w-auto sm:px-8"
              disabled={mutation.isPending || exceeds || (type === 'settlement' && !settleQ.data)}>
              {mutation.isPending ? <Spinner /> : <Banknote />} {mutation.isPending ? 'Posting…' : type === 'settlement' ? 'Post settlement' : 'Post payment'}
            </Button>
          </div>
        </>
      )}
    </form>
  )
}

function LoanHeader({ loan, name, projectedPenalty, canChange, onChange }: { loan: LoanView; name: string; projectedPenalty: number; canChange: boolean; onChange: () => void }) {
  const items: [string, number][] = [
    ['Principal', toNumber(loan.outstanding_principal)],
    ['Interest', toNumber(loan.outstanding_interest)],
    ['Charges', toNumber(loan.outstanding_charges)],
    ['Penalties', toNumber(loan.outstanding_penalties) + projectedPenalty],
  ]
  return (
    <div className="rounded-xl border bg-slate-50/70 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-semibold">{loan.borrower_name}{name && <span className="text-[#2563EB]"> · {name}</span>}</p>
          {loan.borrower_suspended && <p className="text-xs font-medium text-amber-700">Suspended borrower — repayments are still recorded.</p>}
          <p className="truncate text-xs text-muted-foreground">{loan.loan_number} · {loan.borrower_code} · {loan.borrower_mobile}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <LoanStatusBadge status={loan.status} />
          {canChange && (
            <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onChange}><ArrowLeft /> Change</Button>
          )}
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
        {items.map(([label, v]) => (
          <div key={label} className="rounded-lg bg-white px-2.5 py-2 ring-1 ring-slate-200">
            <p className="text-[11px] text-muted-foreground">{label}</p>
            <p className="tabular text-sm font-semibold">{peso(v)}</p>
          </div>
        ))}
        <div className="col-span-2 rounded-lg bg-[#142B4A] px-2.5 py-2 text-white sm:col-span-1">
          <p className="text-[11px] text-white/70">Total balance</p>
          <p className="tabular text-sm font-semibold">{peso(toNumber(loan.total_outstanding) + projectedPenalty)}</p>
        </div>
      </div>
      {projectedPenalty > 0 && (
        <p className="mt-2 text-[11px] text-amber-800">Includes {peso(projectedPenalty)} of late penalties accrued up to the payment date (posted automatically when the payment is saved).</p>
      )}
      {toNumber(loan.overdue_amount) > 0 && (
        <p className="mt-1 text-[11px] font-medium text-red-600">{loan.overdue_count} installment(s) overdue · {peso(loan.overdue_amount)} · {loan.days_overdue} days</p>
      )}
    </div>
  )
}

function SettlementQuoteBox({ loading, error, quote, paymentDate }: {
  loading: boolean; error: unknown; quote?: import('@/types/db').SettlementQuote; paymentDate: string
}) {
  if (loading) return <div className="flex items-center gap-2 rounded-xl border p-4 text-sm text-muted-foreground"><Spinner /> Computing the payoff amount…</div>
  if (error) return <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{errorMessage(error)}</p>
  if (!quote) return null
  const rows: [string, unknown][] = [
    ['Outstanding principal', quote.principal],
    ['Interest earned to date', quote.interest],
    ['Unpaid charges', quote.charges],
    ['Penalties', quote.penalties],
  ]
  return (
    <div className="rounded-xl border border-teal-200 bg-teal-50/50 p-4">
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold">Payoff as of {fmtDate(paymentDate)}</p>
        <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-teal-700 ring-1 ring-teal-200">
          {quote.rule === 'prorated' ? 'Interest prorated to date' : quote.rule === 'full_period' ? 'Current period interest' : 'Due interest only'}
        </span>
      </div>
      <dl className="mt-3 space-y-1.5 text-sm">
        {rows.map(([l, v]) => (
          <div key={l} className="flex justify-between"><dt className="text-muted-foreground">{l}</dt><dd className="tabular font-medium">{peso(v)}</dd></div>
        ))}
        <div className="flex justify-between border-t pt-1.5 text-base font-semibold"><dt>Settlement amount</dt><dd className="tabular">{peso(quote.total)}</dd></div>
      </dl>
      <div className="mt-3 flex items-start gap-2 rounded-lg bg-white p-2.5 text-xs text-teal-900 ring-1 ring-teal-100">
        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-teal-600" />
        <span>Unearned future interest of <b>{peso(quote.interest_rebate)}</b> is rebated. Remaining contract balance was {peso(quote.contract_remaining)}.</span>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Step 4: success
// ---------------------------------------------------------------------------
function SuccessView({ posted, anotherLabel, onClose, onAnother }: { posted: Posted; anotherLabel: string; onClose: () => void; onAnother: () => void }) {
  const navigate = useNavigate()
  const first = posted.kind === 'payment' ? posted.result : posted.result.payments[0]
  const duplicate = posted.result.duplicate
  const c = posted.kind === 'collection' ? posted.result : null
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 rounded-xl bg-green-50 p-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-green-100 text-green-600"><CheckCircle2 className="size-6" /></span>
        <div className="min-w-0">
          <p className="font-semibold">{duplicate ? 'Payment already recorded' : 'Payment posted'} · <span className="tabular">{peso(c ? c.total_amount : first.amount)}</span></p>
          {c ? (
            <p className="truncate text-xs text-muted-foreground">
              {c.payments.length} loans · Receipt {receiptRange(c.payments.map((p) => p.receipt_number))}{c.cash_returned != null ? ` · Returned ${peso(c.cash_returned)}` : ''}
            </p>
          ) : (
            <p className="truncate text-xs text-muted-foreground">{first.payment_number} · Receipt {first.receipt_number} · Balance {peso(first.total_outstanding)}</p>
          )}
        </div>
      </div>
      {duplicate && (
        <p className="rounded-md bg-blue-50 px-3 py-1.5 text-xs text-blue-800">A payment with this submission ID already exists — no duplicate was created.</p>
      )}
      <ReceiptCard paymentId={first.payment_id} onClose={onClose} />
      <div className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm">
        <button type="button" className="font-medium text-[#2563EB] hover:underline" onClick={onAnother}><Plus className="mr-1 inline size-4" />{anotherLabel}</button>
        <button type="button" className="font-medium text-[#2563EB] hover:underline" onClick={() => { onClose(); navigate(`/payments/${first.payment_id}`) }}>
          <Receipt className="mr-1 inline size-4" />Payment details
        </button>
      </div>
    </div>
  )
}
