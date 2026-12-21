// Simplified Lending: New Loan / Reloan-Renew in a few guided steps. The business's lending mode
// (set by the platform administrator) decides that this page is used; staff never pick the mode.
// Every figure — rate, fees, outstanding balances, deductions — is computed by the database.
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useForm, useWatch, type UseFormReturn } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AlertTriangle, ArrowLeft, ArrowRight, Banknote, Check, CheckCircle2, ChevronDown, ClipboardCheck, CreditCard, FileSignature, History, IdCard,
  Info, Lock, PenLine, RefreshCw, RotateCcw, Search, ShieldCheck, Smartphone, Users,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  EmptyState, ErrorState, Field, KeyValue, LoanStatusBadge, NativeSelect, PageHeader, PageLoader, Panel, Pill, Spinner, useDebounced,
} from '@/components/common'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { MoneyInput } from '@/components/common/MoneyInput'
import { PdfViewer, preparePdfViewer } from '@/components/common/PdfViewer'
import { SignaturePad, type SignaturePadHandle } from '@/components/common/SignaturePad'
import { useAuth } from '@/features/auth/AuthProvider'
import { borrowersService } from '@/services/borrowers'
import { agreementsService } from '@/services/agreements'
import { loansService } from '@/services/loans'
import { SIGNATURES_EXIST, simplifiedService, type LoanTransaction, type SimplifiedLoanInput, type SimplifiedLoanResult, type TransactionType } from '@/services/simplified'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { SigningLinkDialog } from '@/features/agreements/AgreementPanel'
import { PH_ID_TYPES, RELATIONSHIPS } from '@/lib/constants'
import { fmtDate, FREQUENCY_LABEL, initials, METHOD_LABEL, normalizePhMobile, peso, phMobile, toNumber, trimNumber } from '@/lib/format'
import { FREQUENCIES } from '@/lib/constants'
import { errorMessage } from '@/lib/errors'
import { shrinkPhoto } from '@/lib/image'
import { cn } from '@/lib/utils'
import { PhotoSlot } from '@/components/common/PhotoSlot'
import { labelOf } from '@/lib/loanLabel'
import type { Agreement, AgreementSignature, Borrower, LoanType, LoanView, Money, SimplifiedBorrowerStatus, SimplifiedPreview } from '@/types/db'
import { addDays, differenceInCalendarDays, format, parseISO } from 'date-fns'
import { ScheduleTable } from '../LoanPreview'
import { ReleaseReceiptCard } from '@/features/payments/receipt/ReceiptCard'
import { ApproveDialog, ReleaseForm } from '../LoanActions'
import { useNewLoan } from '../NewLoanChooser'
import { clearDraft, draftFiles, loadDraft, saveDraft, useAutosave, useWizardSteps } from '../wizard'
import { interestNote, LoanCountPills, paymentLabel, RenewalBreakdown } from './shared'
import { TransactionOptions } from './TransactionOptions'
import { DEFAULT_PAY_DAYS, nextPayDates, PayDaysPicker, type PayDays } from '../PayDaysPicker'
import { CollectionDatePicker, validFirstDue } from '../CollectionDatePicker'

type StepKey = 'type' | 'borrower' | 'search' | 'balance' | 'loan' | 'agreement' | 'release'
/** What staff see: Borrower → Loan details → Agreement & signature → Release. A stage may have two screens. */
type Stage = { label: string; keys: StepKey[] }
const LAST_STAGES: Stage[] = [{ label: 'Agreement & signature', keys: ['agreement'] }, { label: 'Release', keys: ['release'] }]
const STAGES: Record<TransactionType, Stage[]> = {
  new: [{ label: 'Borrower', keys: ['borrower'] }, { label: 'Loan details', keys: ['loan'] }, ...LAST_STAGES],
  renewal: [{ label: 'Borrower', keys: ['search', 'balance'] }, { label: 'Loan details', keys: ['loan'] }, ...LAST_STAGES],
}

const mobile = (msg: string) => z.string().trim().refine((v) => /^\+639\d{9}$/.test(normalizePhMobile(v)), msg)
const borrowerSchema = z.object({
  first_name: z.string().trim().min(1, 'Enter the first name'),
  middle_name: z.string().trim(),
  last_name: z.string().trim().min(1, 'Enter the last name'),
  address: z.string().trim().min(8, 'Enter the complete address'),
  mobile: mobile('Use a PH mobile number, e.g. 0917 123 4567'),
  employer: z.string().trim().min(2, 'Enter the company or employer'),
  id_type: z.string().min(1, 'Select the ID type'),
  id_number: z.string().trim().min(3, 'Enter the ID number'),
  // the co-maker is optional: checked only when the lender turned it on for this borrower
  co_on: z.boolean(),
  co_name: z.string().trim(),
  co_relationship: z.string(),
  co_mobile: z.string().trim(),
  co_address: z.string().trim(),
}).superRefine((v, ctx) => {
  if (!v.co_on) return
  if (v.co_name.trim().length < 3) ctx.addIssue({ code: 'custom', path: ['co_name'], message: "Enter the co-maker's full name, or turn the co-maker off" })
  if (!v.co_relationship) ctx.addIssue({ code: 'custom', path: ['co_relationship'], message: 'Select the relationship' })
  if (!/^\+639\d{9}$/.test(normalizePhMobile(v.co_mobile))) ctx.addIssue({ code: 'custom', path: ['co_mobile'], message: "Enter the co-maker's PH mobile number" })
})
const hasCoMaker = (v: { co_on?: boolean; co_name?: string }) => !!v.co_on && !!v.co_name?.trim()
type BorrowerDraft = z.infer<typeof borrowerSchema>
/** id / atm: the front (required); id_back / atm_back: the back (optional) */
type Files = { photo: File | null; id: File | null; id_back: File | null; atm: File | null; atm_back: File | null }

/** Cash advance card: the borrower was chosen in the popup, so the loan itself comes first. */
const CASH_ADVANCE_STAGES: Stage[] = [{ label: 'Loan details', keys: ['loan'] }, ...LAST_STAGES]

/** Preview URL for a picked file; created and revoked in the same effect so it survives remounts. */
function useObjectUrl(file: File | null) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!file) { setUrl(null); return }
    const u = URL.createObjectURL(file)
    setUrl(u)
    return () => URL.revokeObjectURL(u)
  }, [file])
  return url
}

/** Existing-borrower flow: renew selected loans, add an independent loan, or a first loan for a borrower with none open. */
type ExistingMode = 'renewal' | 'additional' | 'new'

type SimplifiedDraft = {
  v: 1
  step: StepKey
  type: TransactionType | null
  borrower: BorrowerDraft
  borrowerId: string | null
  mode?: ExistingMode | null
  /** started from the Cash advance card (short steps, no loan type question) */
  quickCa?: boolean
  renewIds?: string[]
  loanType?: LoanType
  collectionDate?: string | null
  includeCoMaker?: boolean
  /** written on the agreement form */
  collateral?: string
  loanPlace?: string
  savedDetails?: string | null
  principal: string
  term: string
  rate: string
  frequency?: string
  payDays?: PayDays
  firstDue?: string | null
  createdBorrowerId: string | null
  uploadsDone: boolean
  created: SimplifiedLoanResult | null
  agreementId: string | null
  /** one key per application: repeated taps and retries return the same loan */
  requestKey?: string
  /** the loan inputs / borrower details last saved to the server (to detect edits made after going back) */
  savedInput?: string | null
  savedBorrower?: string | null
}
const EMPTY_BORROWER: BorrowerDraft = {
  first_name: '', middle_name: '', last_name: '', address: '', mobile: '', employer: '', id_type: '', id_number: '',
  co_on: false, co_name: '', co_relationship: '', co_mobile: '', co_address: '',
}
const NO_FILES: Files = { photo: null, id: null, id_back: null, atm: null, atm_back: null }
/** Loan statuses in which the wizard may still change the terms (a new agreement version is then signed). */
const EDITABLE: string[] = ['draft', 'pending_review', 'approved', 'awaiting_borrower_signature', 'awaiting_lender_signature']
/** yyyy-mm-dd of today + n days (device clock; the server checks the business date) */
const addDaysIso = (n: number) => format(addDays(new Date(), n), 'yyyy-MM-dd')
const daysUntil = (iso: string) => differenceInCalendarDays(parseISO(iso), new Date())
const newKey = () => (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`.replace('.', ''))

export default function SimplifiedLoanPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { settings, can, access } = useAuth()
  const { step, go, back, params } = useWizardSteps<StepKey>('type')
  const type = (params.get('type') as TransactionType | null) ?? null
  const draftKey = `simplified:${access?.user_id ?? 'anon'}`
  const resumeId = params.get('resume')
  const { openCashAdvance } = useNewLoan()
  // picked Cash advance in the New loan popup: 'new' | 'additional' = the kind of loan for that borrower
  const [caPick] = useState(() => (params.get('step') ? null : params.get('ca')))

  // Restore saved entries once. A "Reloan" link for a specific borrower starts fresh unless the
  // saved draft is for that same borrower; resuming a saved application replaces the local entries.
  const [initial] = useState<SimplifiedDraft | null>(() => {
    const d = loadDraft<SimplifiedDraft>(draftKey)
    if (!d || d.v !== 1) return null
    if (resumeId && d.created?.id !== resumeId) {
      clearDraft(draftKey)
      return null
    }
    // a cash advance from the popup always starts clean (a saved application stays in Loan Applications)
    if (caPick && params.get('type') === 'renewal') {
      clearDraft(draftKey)
      return null
    }
    const linked = params.get('borrower')
    if (linked && d.borrowerId && d.borrowerId !== linked && !params.get('step')) {
      clearDraft(draftKey)
      return null
    }
    // Picked a transaction in the New loan popup: a draft of the other kind is discarded, unless
    // its loan was already created (that one must be finished first).
    const wanted = params.get('type')
    if (wanted && !params.get('step') && d.type && (d.type !== wanted || d.quickCa) && !d.created) {
      clearDraft(draftKey)
      return null
    }
    // New loan picked after "Register" in the cash advance popup: back to the usual loan type
    if (wanted === 'new' && !params.get('step') && !caPick && !d.created && d.principal === '') {
      return { ...d, loanType: 'installment', rate: String(settings?.interest.default_rate ?? ''), collectionDate: null }
    }
    // the Review step no longer exists: its figures are on the loan details
    return (d.step as string) === 'review' ? { ...d, step: 'loan' } : d
  })
  // only announce a restore when something was actually entered
  const [restored, setRestored] = useState(!!initial && initial.step !== 'type' && (
    !!initial.created || !!initial.borrowerId || initial.principal !== '' || Object.values(initial.borrower).some((v) => typeof v === 'string' && v.trim() !== '')
  ))

  // new borrower
  const form = useForm<BorrowerDraft>({
    resolver: zodResolver(borrowerSchema),
    mode: 'onTouched',
    defaultValues: initial ? { ...initial.borrower, co_on: initial.borrower.co_on ?? !!initial.borrower.co_name?.trim() } : EMPTY_BORROWER,
  })
  const [files, setFilesState] = useState<Files>(() => draftFiles.get<Files>(draftKey) ?? NO_FILES)
  const setFiles: React.Dispatch<React.SetStateAction<Files>> = (u) => setFilesState((prev) => {
    const next = typeof u === 'function' ? u(prev) : u
    draftFiles.set(draftKey, next)
    return next
  })
  const [fileErrors, setFileErrors] = useState<Partial<Record<keyof Files, string>>>({})
  const [createdBorrowerId, setCreatedBorrowerId] = useState<string | null>(initial?.createdBorrowerId ?? null)
  const [uploadsDone, setUploadsDone] = useState(initial?.uploadsDone ?? false)

  // existing borrower
  const [borrowerId, setBorrowerId] = useState<string | null>(initial?.borrowerId ?? params.get('borrower'))
  const [mode, setMode] = useState<ExistingMode | null>(initial?.mode ?? (caPick && type === 'renewal' ? (caPick === 'additional' ? 'additional' : 'new') : null))
  const [quickCa, setQuickCa] = useState(initial?.quickCa ?? (!!caPick && type === 'renewal' && !!params.get('borrower')))
  const [renewIds, setRenewIds] = useState<string[]>(initial?.renewIds ?? [])
  const [includeCoMaker, setIncludeCoMaker] = useState<boolean>(initial?.includeCoMaker ?? false) // always the lender's choice, so never assumed
  // written on the agreement form; they are not loan terms, so changing them only remakes the agreement
  const [collateral, setCollateral] = useState(initial?.collateral ?? '')
  const [loanPlace, setLoanPlace] = useState(initial?.loanPlace ?? '')
  const [savedDetails, setSavedDetails] = useState<string | null>(initial?.savedDetails ?? null)
  const details = { collateral: collateral.trim(), loan_place: loanPlace.trim() }
  const detailsJson = JSON.stringify(details)
  // what the current agreement was made with (nothing typed, for drafts saved before these fields existed)
  const detailsDirty = detailsJson !== (savedDetails ?? JSON.stringify({ collateral: '', loan_place: '' }))

  // loan
  const [principal, setPrincipal] = useState(initial?.principal ?? '')
  const [term, setTerm] = useState(initial?.term ?? String(settings?.simplified?.default_term ?? 6))
  const startCa = !!caPick && !initial?.created && initial?.loanType !== 'cash_advance'
  const [loanType, setLoanTypeState] = useState<LoanType>(startCa ? 'cash_advance' : initial?.loanType ?? 'installment')
  const [collectionDate, setCollectionDate] = useState<string | null>(initial?.collectionDate ?? (startCa ? addDaysIso(settings?.simplified?.cash_advance_default_days ?? 15) : null))
  const [rate, setRate] = useState(startCa ? String(settings?.simplified?.cash_advance_rate ?? 5) : initial?.rate ?? String(settings?.interest.default_rate ?? ''))
  // each loan type starts from its own default rate; staff may change it for this loan
  const defaultRate = (t: LoanType) => String(t === 'cash_advance' ? settings?.simplified?.cash_advance_rate ?? 5 : settings?.interest.default_rate ?? '')
  const setLoanType = (t: LoanType) => {
    if (t === loanType) return
    setLoanTypeState(t)
    setRate(defaultRate(t))
    if (t === 'cash_advance' && !collectionDate) setCollectionDate(addDaysIso(settings?.simplified?.cash_advance_default_days ?? 15))
  }
  const [frequency, setFrequency] = useState<string>(initial?.frequency ?? settings?.repayment.default_frequency ?? 'monthly')
  const [payDays, setPayDays] = useState<PayDays>(initial?.payDays ?? DEFAULT_PAY_DAYS)
  const [firstDue, setFirstDue] = useState<string | null>(initial?.firstDue ?? null)
  const [created, setCreated] = useState<SimplifiedLoanResult | null>(initial?.created ?? null)
  const [agreementId, setAgreementId] = useState<string | null>(initial?.agreementId ?? null)
  const [requestKey, setRequestKey] = useState<string>(initial?.requestKey ?? newKey)
  const [savedInput, setSavedInput] = useState<string | null>(initial?.savedInput ?? null)
  const [savedBorrower, setSavedBorrower] = useState<string | null>(initial?.savedBorrower ?? null)
  const [busy, setBusy] = useState(false)
  /** what is being done while busy, shown on the button */
  const [progress, setProgress] = useState('')
  /** files already uploaded for this borrower: a retry sends only what is missing */
  const sent = useRef<Partial<Record<keyof Files, File>>>({})
  const busyRef = useRef(false)
  // asked before changing terms that were already signed
  const [voidAsk, setVoidAsk] = useState<((ok: boolean) => void) | null>(null)

  /** out of the wizard, to the page it was opened from (what was typed is kept) */
  const leave = () => ((window.history.state?.idx ?? 0) > 0 ? navigate(-1) : navigate('/loans'))

  const startType = (t: TransactionType, replace = false) => {
    if (t === 'new' && !(can('borrowers.create') && can('borrowers.view_sensitive'))) {
      toast.error('Registering a new borrower needs permission to create borrowers and handle identity documents.')
      if (replace) go('type', { replace: true, extra: { type: null } })
      return
    }
    go(t === 'new' ? 'borrower' : borrowerId ? 'balance' : 'search', { replace, extra: { type: t } })
  }

  // Resume a saved application (Loan Applications → Continue, or the loan's agreement tab)
  const [resumeError, setResumeError] = useState<unknown>(null)
  const [resuming, setResuming] = useState(!!resumeId && !initial)
  const [resumeFix, setResumeFix] = useState(false)
  useEffect(() => {
    if (!resumeId || initial) return
    let cancel = false
    simplifiedService.draft(resumeId).then((d) => {
      if (cancel) return
      setBorrowerId(d.borrower_id)
      setMode(d.transaction_type)
      setRenewIds(d.renew_loan_ids ?? [])
      setLoanTypeState(d.loan_type ?? 'installment')
      if (d.loan_type === 'cash_advance') setCollectionDate(d.first_due_date)
      setIncludeCoMaker(d.include_co_maker ?? true)
      setCollateral(d.collateral ?? '')
      setLoanPlace(d.loan_place ?? '')
      setSavedDetails(JSON.stringify({ collateral: (d.collateral ?? '').trim(), loan_place: (d.loan_place ?? '').trim() }))
      setPrincipal(String(toNumber(d.principal)))
      setTerm(String(d.term_months ?? d.term_count))
      setRate(String(toNumber(d.interest_rate)))
      setFrequency(d.repayment_frequency)
      if (d.pay_days) setPayDays(d.pay_days)
      setFirstDue(d.first_due_date)
      setCreated(d)
      setAgreementId(d.agreement_id)
      setResumeFix(true) // record the saved inputs once they are rebuilt below
      go(d.agreement_id ? 'agreement' : 'loan', { replace: true, extra: { type: 'renewal', resume: null } })
      setRestored(true)
    }).catch((e) => !cancel && setResumeError(e)).finally(() => !cancel && setResuming(false))
    return () => { cancel = true }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // entry point: resume a saved draft, open a "Reloan" link on the balance step, or start the
  // transaction picked in the New loan popup
  useEffect(() => {
    if (params.get('step') || (resumeId && !initial)) return
    if (initial && initial.step !== 'type' && initial.type) {
      go(initial.step, { replace: true, extra: { type: initial.type, resume: null } })
    } else if (quickCa) {
      go('loan', { replace: true, extra: { type: 'renewal', ca: null } })
    } else if (params.get('borrower')) {
      go('balance', { replace: true, extra: { type: 'renewal' } })
    } else if (type) {
      startType(type, true)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (settings) {
      setTerm((t) => t || String(settings.simplified?.default_term ?? 6))
      setRate((r) => r || String(settings.interest.default_rate))
    }
  }, [settings])

  // autosave everything typed so far (sessionStorage: this tab only, cleared on sign-out)
  const borrowerValues = useWatch({ control: form.control }) as BorrowerDraft
  const draft: SimplifiedDraft = {
    v: 1, step, type, borrower: { ...EMPTY_BORROWER, ...borrowerValues }, borrowerId, mode, quickCa, renewIds, loanType, collectionDate, includeCoMaker,
    collateral, loanPlace, savedDetails,
    principal, term, rate, frequency, payDays, firstDue,
    createdBorrowerId, uploadsDone, created, agreementId, requestKey, savedInput, savedBorrower,
  }
  const [finished, setFinished] = useState(false)
  useAutosave(!finished && !resuming, draft, () => saveDraft(draftKey, draft))

  // the entries are cleared a moment before the address changes: no step may be corrected in between
  const restarting = useRef(false)
  const startOver = () => {
    restarting.current = step !== 'type'
    clearDraft(draftKey)
    form.reset(EMPTY_BORROWER)
    setFilesState(NO_FILES)
    setFileErrors({})
    setCreatedBorrowerId(null)
    setUploadsDone(false)
    sent.current = {}
    setBorrowerId(null)
    setMode(null)
    setQuickCa(false)
    setRenewIds([])
    setIncludeCoMaker(false)
    setLoanTypeState('installment')
    setCollectionDate(null)
    setPrincipal('')
    setTerm(String(settings?.simplified?.default_term ?? 6))
    setRate(String(settings?.interest.default_rate ?? ''))
    setFrequency(settings?.repayment.default_frequency ?? 'monthly')
    setPayDays(DEFAULT_PAY_DAYS)
    setFirstDue(null)
    setCreated(null)
    setAgreementId(null)
    setRequestKey(newKey())
    setSavedInput(null)
    setSavedBorrower(null)
    setRestored(false)
    go('type', { replace: true, extra: { type: null, borrower: null, resume: null, ca: null } })
  }

  const discard = useMutation({
    mutationFn: () => simplifiedService.discard(created!.id),
    onSuccess: () => {
      toast.success(`Draft ${created?.loan_number} discarded`)
      void qc.invalidateQueries({ queryKey: ['loans'] })
      startOver()
    },
    onError: (e) => toast.error(errorMessage(e)),
  })

  const stages = quickCa && type === 'renewal' ? CASH_ADVANCE_STAGES : type ? STAGES[type] : []
  const stageIndex = stages.findIndex((s) => s.keys.includes(step))

  // the saved loan's live status decides whether earlier steps can still be changed
  const loanQ = useQuery({ queryKey: ['loan', created?.id], queryFn: () => loansService.get(created!.id), enabled: !!created })
  const loanStatus = loanQ.data?.status ?? created?.status
  const editable = !created || (!!loanStatus && EDITABLE.includes(loanStatus))
  const locked = !!created && !editable // fully signed / released: only the agreement and the release remain

  const status = useQuery({
    queryKey: ['simplified', 'borrower-status', borrowerId],
    queryFn: () => simplifiedService.borrowerStatus(borrowerId!),
    enabled: type === 'renewal' && !!borrowerId,
  })

  // nothing to choose for a borrower without open loans: straight to the loan details
  const st = status.data
  const skipBalance = !!st && !created && st.borrower.status === 'active' && !st.open_loans.length && !st.pipeline_loans.length && (!st.capacity || st.capacity.can_add)
  useEffect(() => {
    if (step !== 'balance' || !skipBalance) return
    setMode('new')
    setRenewIds([])
    go('loan', { replace: true })
  }, [step, skipBalance]) // eslint-disable-line react-hooks/exhaustive-deps

  const txn: LoanTransaction | null = type === 'new' ? 'new' : type === 'renewal' ? mode : null
  // Loan options that need the backend update (migration 024) are offered only when the server
  // reports them (its settings then include the cash advance keys); otherwise the app behaves as before.
  const loanOptions = !!settings?.simplified && 'cash_advance_enabled' in settings.simplified
  // the owner always may change the rate of one loan; other roles need loans.override_rate
  const canChangeRate = loanOptions ? can('loans.override_rate') : !!settings?.simplified?.allow_rate_override
  const borrowerHasCoMaker = type === 'new' ? hasCoMaker(borrowerValues) : (loanOptions ? includeCoMaker : true)
  const input: SimplifiedLoanInput | null = useMemo(() => {
    const p = Number(principal)
    if (!type || !txn || !(p > 0)) return null
    if (type === 'renewal' && !borrowerId) return null
    if (txn === 'renewal' && !renewIds.length) return null
    const r = Number(rate)
    const common = {
      transaction_type: txn,
      borrower_id: type === 'renewal' ? borrowerId! : undefined,
      renew_loan_ids: txn === 'renewal' ? [...renewIds].sort() : undefined,
      principal: Math.round(p * 100) / 100,
      // the business default is prefilled; a different rate applies to this loan only
      interest_rate: canChangeRate && rate !== '' && Number.isFinite(r) ? r : null,
      ...(loanOptions ? { include_co_maker: borrowerHasCoMaker } : {}),
    }
    if (loanType === 'cash_advance' && loanOptions) {
      if (!collectionDate) return null
      return { ...common, loan_type: 'cash_advance', collection_date: collectionDate }
    }
    const t = Number(term)
    if (!Number.isInteger(t) || t < 1 || t > 360) return null
    const semi = frequency === 'semimonthly'
    return {
      ...common,
      ...(loanOptions ? { loan_type: 'installment' as const } : {}),
      term_months: t,
      repayment_frequency: frequency,
      pay_days: semi ? payDays : undefined,
      // a saved first payment date that is no longer offered (e.g. a draft resumed days later) falls back to the earliest
      first_due_date: semi ? (firstDue && nextPayDates(payDays).includes(firstDue) ? firstDue : null) : validFirstDue(firstDue),
    }
  }, [type, txn, principal, term, rate, frequency, payDays, firstDue, borrowerId, renewIds, loanType, collectionDate, borrowerHasCoMaker, canChangeRate, loanOptions])
  const inputJson = input ? JSON.stringify(input) : null

  // a resumed application: its rebuilt inputs are what the server already has
  useEffect(() => {
    if (resumeFix && inputJson) { setSavedInput(inputJson); setResumeFix(false) }
  }, [resumeFix, inputJson])

  const borrowerJson = JSON.stringify({ ...EMPTY_BORROWER, ...borrowerValues })
  const dirty = !!created && (inputJson !== savedInput || detailsDirty || (type === 'new' && !!savedBorrower && borrowerJson !== savedBorrower))

  // Browser history can land on any step: send it to the nearest step whose data exists.
  useEffect(() => {
    if (restarting.current) {
      if (step !== 'type') return
      restarting.current = false
    }
    if (resuming) return
    const fix = (k: StepKey) => go(k, { replace: true })
    if (locked && step !== 'agreement' && step !== 'release') return fix('release')
    if (step === 'type') return
    if (!type) return fix('type')
    if ((step as string) === 'review') return fix('loan') // an address from before the Review step was removed
    if (!stages.some((s) => s.keys.includes(step))) return fix(quickCa ? 'loan' : type === 'new' ? 'borrower' : 'search')
    if (step === 'balance' && !borrowerId) return fix('search')
    if (step === 'loan' && type === 'renewal' && !borrowerId) return fix('search')
    if (step === 'loan' && type === 'renewal' && !mode) return fix('balance')
    if ((step === 'agreement' || step === 'release') && !created) return fix('loan')
    if (step === 'release' && !agreementId) return fix('agreement')
  }, [step, type, created, borrowerId, mode, input, locked, resuming]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (step === 'loan') {
      agreementsService.wake('agreement-generate')
      preparePdfViewer()
    }
    if (step === 'loan' || step === 'agreement') agreementsService.wake('agreement-sign')
  }, [step])

  const debounced = useDebounced(inputJson, 400)
  const preview = useQuery({
    queryKey: ['simplified', 'preview', debounced],
    queryFn: () => simplifiedService.preview(JSON.parse(debounced!)),
    enabled: !!debounced && step === 'loan',
    placeholderData: keepPreviousData,
    retry: false,
  })
  const previewFresh = !!input && debounced === inputJson && preview.isSuccess && !preview.isFetching

  const borrowerName = type === 'renewal'
    ? status.data?.borrower.full_name ?? loanQ.data?.borrower_name ?? ''
    : [borrowerValues.first_name, borrowerValues.middle_name, borrowerValues.last_name].filter((x) => x?.trim()).join(' ')

  /** Save (or update) the draft loan and (re)generate the agreement preview. Runs once at a time. */
  const finalize = async (): Promise<boolean> => {
    if (busyRef.current || !type || !input) return false
    busyRef.current = true
    setBusy(true)
    try {
      if (type === 'new' && (!files.photo || !files.id || !files.atm) && !uploadsDone) {
        back('borrower')
        throw new Error('Re-attach the borrower photo, ID and ATM card before saving.')
      }
      // 1. register the borrower once (retries reuse the record), then the documents
      let bid = type === 'renewal' ? borrowerId! : createdBorrowerId
      let borrowerChanged = false
      if (type === 'new') {
        const v = form.getValues()
        const vJson = JSON.stringify({ ...EMPTY_BORROWER, ...v })
        const core = {
          first_name: v.first_name.trim(), middle_name: v.middle_name.trim() || null, last_name: v.last_name.trim(),
          mobile_number: normalizePhMobile(v.mobile), address_line: v.address.trim(), employer_name: v.employer.trim(),
        }
        const identity = { id_type: v.id_type, id_number: v.id_number.trim() }
        const coMaker = hasCoMaker(v)
          ? { full_name: v.co_name.trim(), relationship: v.co_relationship, mobile_number: normalizePhMobile(v.co_mobile), address: v.co_address.trim() || null }
          : null
        let org: string | null = null
        if (!bid) {
          setProgress('Saving the borrower…')
          const b = await borrowersService.create(core, identity, coMaker)
          bid = b.id
          org = b.organization_id
          setCreatedBorrowerId(b.id)
          setSavedBorrower(vJson)
        } else if (savedBorrower && vJson !== savedBorrower) {
          // details corrected after going back: update the borrower record (no duplicate profile)
          await borrowersService.update(bid, core)
          await borrowersService.saveIdentity(bid, identity)
          // a removed co-maker stays on the borrower record but is left out of this loan (include_co_maker = false)
          if (coMaker) {
            const g = (await borrowersService.guarantors(bid)).at(-1)
            await borrowersService.saveGuarantor(bid, { ...(g ? { id: g.id } : {}), ...coMaker })
          }
          setSavedBorrower(vJson)
          borrowerChanged = true
        } else if (!savedBorrower) {
          setSavedBorrower(vJson)
        }
        if (!uploadsDone) {
          setProgress('Uploading the photos…')
          const orgId = org ?? (await borrowersService.get(bid)).organization_id
          const id = bid
          const send = async (k: keyof Files, save: (f: File) => Promise<unknown>) => {
            const f = files[k]
            if (!f || sent.current[k] === f) return
            await save(await shrinkPhoto(f))
            sent.current[k] = f
          }
          // both sides of the ID are saved on the identity record in one update
          const sendId = async () => {
            const sides = (['id', 'id_back'] as const).filter((k) => files[k] && sent.current[k] !== files[k])
            if (!sides.length) return
            const picked = sides.map((k) => files[k]!)
            const paths = await Promise.all(picked.map(async (f) => borrowersService.uploadBorrowerFile(orgId, id, 'identity', await shrinkPhoto(f))))
            await borrowersService.saveIdentity(id, Object.fromEntries(sides.map((k, i) => [k === 'id' ? 'id_front_path' : 'id_back_path', paths[i]])))
            sides.forEach((k, i) => { sent.current[k] = picked[i] })
          }
          // together, each one made small enough for mobile data
          const results = await Promise.allSettled([
            send('photo', async (f) => borrowersService.update(id, { profile_photo_path: await borrowersService.uploadBorrowerFile(orgId, id, 'profile', f) })),
            sendId(),
            send('atm', (f) => borrowersService.addDocument(orgId, id, f, 'atm_card', 'ATM card (front)', 'identity')),
            send('atm_back', (f) => borrowersService.addDocument(orgId, id, f, 'atm_card_back', 'ATM card (back)', 'identity')),
          ])
          const failed = results.find((x) => x.status === 'rejected')
          if (failed) throw failed.reason
          setUploadsDone(true)
        }
      }
      // 2. save the loan as a draft (server computes everything; nothing is signed or settled yet)
      let loan = created
      let regenerate = false
      const json = JSON.stringify(input)
      setProgress('Saving the loan…')
      if (!loan) {
        loan = await simplifiedService.create({ ...input, borrower_id: bid!, idempotency_key: requestKey })
        setCreated(loan)
        setSavedInput(json)
        regenerate = !agreementId
      } else if (json !== savedInput || borrowerChanged) {
        const body = { ...input, borrower_id: bid! }
        try {
          loan = await simplifiedService.update(loan.id, body)
        } catch (e) {
          if (!errorMessage(e).includes(SIGNATURES_EXIST)) throw e
          const ok = await new Promise<boolean>((resolve) => setVoidAsk(() => resolve))
          if (!ok) return false
          loan = await simplifiedService.update(loan.id, { ...body, confirm_void_signatures: true })
        }
        setCreated(loan)
        setSavedInput(json)
        setAgreementId(null)
        regenerate = true
      }
      void qc.invalidateQueries({ queryKey: ['loan', loan.id] })
      // 3. generate the agreement preview from the existing template (the collateral and place are saved with it)
      if (regenerate || !agreementId || detailsDirty) {
        setProgress('Making the agreement…')
        // the collateral and place are sent only when they changed: they are already on the loan otherwise
        const a = await agreementsService.generate(loan.id, detailsDirty ? details : undefined)
        // the next screen needs these: ask for all of them now instead of one after the other
        void qc.prefetchQuery({ queryKey: ['agreement', a.id], queryFn: () => agreementsService.get(a.id) })
        void qc.prefetchQuery({ queryKey: ['agreement', a.id, 'signatures'], queryFn: () => agreementsService.signatures(a.id) })
        if (a.unsigned_pdf_path) void qc.prefetchQuery({ queryKey: ['agreement', a.id, 'pdf', a.unsigned_pdf_path], queryFn: () => agreementsService.pdfUrl(a.unsigned_pdf_path!) })
        setAgreementId(a.id)
        setSavedDetails(detailsJson)
      }
      if (step !== 'agreement') go('agreement')
      return true
    } finally {
      busyRef.current = false
      setBusy(false)
      setProgress('')
    }
  }

  // "Proceed without co-maker" on the agreement step: the choice is changed first, then the loan is saved
  // and its agreement made again with the new terms. Put back if that is declined or fails.
  const [dropCoMaker, setDropCoMaker] = useState(false)
  const setCoMaker = (on: boolean) => (type === 'new' ? form.setValue('co_on', on) : setIncludeCoMaker(on))
  useEffect(() => {
    if (!dropCoMaker || borrowerHasCoMaker || !input) return
    setDropCoMaker(false)
    finalize().then((ok) => { if (ok) toast.success('Co-maker removed. The agreement now needs only the borrower and the lender.'); else setCoMaker(true) })
      .catch((e) => { setCoMaker(true); toast.error(errorMessage(e)) })
  }, [dropCoMaker, borrowerHasCoMaker, input]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!settings) return <PageLoader />
  if (resuming) return <PageLoader label="Opening the saved application…" />
  if (resumeError) return <ErrorState error={resumeError} onRetry={() => window.location.reload()} />

  const title = quickCa ? 'Cash advance' : type === 'new' ? 'New loan'
    : type === 'renewal' ? (mode === 'additional' ? 'Additional loan' : mode === 'new' ? 'New loan' : 'Reloan / Renew')
    : 'Create a loan'
  // the screen before this one (the choice of New loan / Reloan is made in the popup, not here)
  const prevStep: StepKey | null = step === 'balance' ? 'search'
    : step === 'loan' ? (quickCa ? null : type === 'new' ? 'borrower' : skipBalance ? 'search' : 'balance')
    : step === 'agreement' && editable ? 'loan' : step === 'release' ? 'agreement' : null

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title={title}
        description={<span className="inline-flex flex-wrap items-center gap-2"><Pill tone="teal" dot={false}>{quickCa ? `${trimNumber(settings.simplified?.cash_advance_rate ?? 5, 4)}% one-time interest` : `Rate ${trimNumber(settings.interest.default_rate, 4)}% / ${settings.interest.default_rate_period}`}</Pill> <span className="text-muted-foreground">Rates and fees come from your settings.</span></span>}
        back={
          // inside the wizard, Back is the previous step (never an unexpected jump out of the page)
          <button disabled={busy} onClick={() => (prevStep ? back(prevStep) : leave())} className="mb-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50">
            <ArrowLeft className="size-3.5" /> {prevStep ? 'Previous step' : 'Back'}
          </button>
        }
        actions={step !== 'type' && (
          created
            ? loanStatus === 'draft' && <Button variant="ghost" size="sm" disabled={busy || discard.isPending} onClick={() => { if (window.confirm(`Discard draft ${created.loan_number}? It is kept as cancelled for the audit trail.`)) discard.mutate() }}><RotateCcw /> Discard draft</Button>
            : (stageIndex > 0 || step === 'balance' || (step === 'borrower' && Object.values(borrowerValues).some((v) => typeof v === 'string' && v.trim() !== '')))
              && <Button variant="ghost" size="sm" disabled={busy} onClick={startOver}><RotateCcw /> Start over</Button>
        )}
      />

      {restored && (
        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-sm text-blue-900">
          <History className="size-4" />
          <span className="flex-1">{created ? `Resumed ${loanStatus === 'draft' ? 'draft' : 'loan'} ${created.loan_number} where you left off.` : 'Your unsaved entries were restored.'}{!created && type === 'new' && !files.photo && !files.id && !files.atm && (initial?.borrower.first_name ?? '') !== '' ? ' Attached files are not kept after a page reload — check the photo, ID and ATM card.' : ''}</span>
          {!created && <Button variant="outline" size="sm" onClick={startOver}>Start over</Button>}
          <Button variant="ghost" size="sm" onClick={() => setRestored(false)}>Dismiss</Button>
        </div>
      )}

      {type && stageIndex >= 0 && (
        <ol className={cn('mb-5 grid gap-2', stages.length === 3 ? 'grid-cols-3' : 'grid-cols-4')} aria-label="Steps">
          {stages.map((s, i) => {
            // finished steps can be opened again; nothing while saving
            const target = i < stageIndex ? s.keys.includes('search') && created ? 'balance' : s.keys[0] : s.keys.includes('agreement') && created && agreementId ? 'agreement' : null
            const disabled = busy || i === stageIndex || !target || (locked && target !== 'agreement')
            return (
              <li key={s.label} aria-current={i === stageIndex ? 'step' : undefined}>
                <button type="button" disabled={disabled} onClick={() => target && (i < stageIndex ? back(target) : go(target))}
                  className="flex w-full flex-col gap-1.5 text-left disabled:cursor-default">
                  <span className={cn('h-1.5 rounded-full', i <= stageIndex ? 'bg-[#2563EB]' : 'bg-slate-200')} />
                  <span className={cn('flex flex-col items-start gap-1 text-xs font-medium sm:flex-row sm:gap-1.5', i === stageIndex ? 'text-[#142B4A]' : 'text-muted-foreground')}>
                    <span className={cn('grid size-5 shrink-0 place-items-center rounded-full text-[10px]', i < stageIndex ? 'bg-[#2563EB] text-white' : i === stageIndex ? 'bg-[#142B4A] text-white' : 'bg-slate-200 text-slate-600')}>
                      {i < stageIndex ? <Check className="size-3" /> : i + 1}
                    </span>
                    <span className="leading-tight sm:pt-0.5">{s.label}</span>
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
      )}

      {created && editable && step !== 'agreement' && step !== 'release' && step !== 'type' && (
        <div className="mb-4 flex gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
          <Info className="mt-0.5 size-4 shrink-0" />
          <span>Editing saved application {created.loan_number}. Changes are recalculated on the server and a new agreement version is generated{loanStatus && loanStatus !== 'draft' ? '; any signature already collected must be given again' : ''}.</span>
        </div>
      )}

      {step === 'type' && <TransactionOptions onPick={(t) => startType(t)} onCashAdvance={openCashAdvance ?? undefined} />}

      {step === 'borrower' && type === 'new' && (
        <NewBorrowerStep form={form} files={files} setFiles={setFiles} fileErrors={fileErrors} setFileErrors={setFileErrors}
          registeredId={createdBorrowerId} filesSaved={uploadsDone}
          onBack={leave}
          onRenewInstead={(id) => { setBorrowerId(id); setMode(null); setRenewIds([]); go('balance', { extra: { type: 'renewal' } }) }}
          onNext={() => go('loan')} />
      )}

      {step === 'search' && type === 'renewal' && (
        <SearchStep selected={borrowerId} onBack={leave} locked={!!created}
          onSelect={(b) => {
            if (b.id !== borrowerId) { setMode(null); setRenewIds([]) }
            setBorrowerId(b.id)
            go('balance')
          }} />
      )}

      {step === 'balance' && type === 'renewal' && (
        status.isLoading || skipBalance ? <PageLoader label="Checking outstanding balance…" /> :
        status.error ? <ErrorState error={status.error} onRetry={() => void status.refetch()} /> :
        status.data && <BalanceStep data={status.data} mode={mode} renewIds={renewIds} editingLoan={created}
          onChange={(m, ids) => { setMode(m); setRenewIds(ids) }}
          onBack={() => back('search')} onNext={() => go('loan')} />
      )}

      {step === 'loan' && txn && (
        <LoanStep txn={txn} quickCa={quickCa} principal={principal} setPrincipal={setPrincipal} term={term} setTerm={setTerm} rate={rate} setRate={setRate}
          frequency={frequency} setFrequency={setFrequency}
          payDays={payDays} setPayDays={setPayDays} firstDue={firstDue} setFirstDue={setFirstDue}
          loanType={loanOptions ? loanType : 'installment'} setLoanType={setLoanType} collectionDate={collectionDate} setCollectionDate={setCollectionDate}
          loanOptions={loanOptions} canChangeRate={canChangeRate}
          coMakerName={type === 'renewal' && loanOptions ? status.data?.co_maker?.full_name ?? null : null} includeCoMaker={includeCoMaker} setIncludeCoMaker={setIncludeCoMaker}
          collateral={collateral} setCollateral={setCollateral} loanPlace={loanPlace} setLoanPlace={setLoanPlace}
          newBorrowerCoMaker={type === 'new' ? (hasCoMaker(borrowerValues) ? borrowerValues.co_name.trim() : '') : undefined}
          borrowerName={borrowerName} preview={preview.data} previewError={input ? preview.error : null}
          fetching={preview.isFetching} fresh={previewFresh}
          onBack={() => {
            if (prevStep) return back(prevStep)
            // back to "who is taking it?"; the borrower of a saved application can no longer change
            if (created || !openCashAdvance) navigate('/applications')
            else openCashAdvance()
          }}
          onNext={() => {
            if (!input) return toast.error(loanType === 'cash_advance' ? 'Enter the amount and choose the collection date' : 'Enter the loan amount and a repayment period of 1 to 360 whole months')
            if (preview.error) return toast.error(errorMessage(preview.error))
            if (created && agreementId && !dirty) return go('agreement')
            finalize().catch((e) => toast.error(errorMessage(e)))
          }}
          busy={busy} progress={progress} canContinue={can('agreements.generate')} saved={!!created} changed={dirty} />
      )}

      {step === 'agreement' && created && (
        agreementId
          ? <AgreementStep loan={created} agreementId={agreementId} borrowerName={borrowerName}
              onPrevious={editable ? () => back('loan') : undefined}
              busy={busy || dropCoMaker}
              onWithoutCoMaker={editable && loanOptions && borrowerHasCoMaker ? () => { setCoMaker(false); setDropCoMaker(true) } : undefined}
              onConfirmed={(r) => setCreated((c) => (c ? { ...c, status: r.status, approved: r.approved } : c))}
              onFinished={() => { setFinished(true); clearDraft(draftKey) }} onRelease={() => go('release')} />
          : <RetryAgreement loan={created} onDone={(id) => setAgreementId(id)} onPrevious={editable ? () => back('loan') : undefined} />
      )}

      {step === 'release' && created && agreementId && (
        <ReleaseStep quote={created} borrowerName={borrowerName} onAgreement={() => back('agreement')} />
      )}

      <ConfirmDialog open={!!voidAsk} onOpenChange={(o) => { if (!o) { voidAsk?.(false); setVoidAsk(null) } }}
        title="Change terms that were already signed?" destructive confirmLabel="Void and create new version"
        description="The current agreement already has signatures. Changing the loan terms voids it (it stays in the audit trail) and a new agreement version must be signed again by everyone."
        onConfirm={() => { voidAsk?.(true); setVoidAsk(null) }} />
    </div>
  )
}

// ---------------------------------------------------------------------------
function NewBorrowerStep({ form, files, setFiles, fileErrors, setFileErrors, onBack, onNext, onRenewInstead, registeredId, filesSaved }: {
  form: UseFormReturn<BorrowerDraft>
  /** the borrower record already created for this application (edits update it) */
  registeredId?: string | null
  /** photo, ID and ATM card already uploaded to the borrower record */
  filesSaved?: boolean
  files: Files
  setFiles: React.Dispatch<React.SetStateAction<Files>>
  fileErrors: Partial<Record<keyof Files, string>>
  setFileErrors: React.Dispatch<React.SetStateAction<Partial<Record<keyof Files, string>>>>
  onBack: () => void
  onNext: () => void
  onRenewInstead: (borrowerId: string) => void
}) {
  const { register, formState: { errors } } = form
  const coOn = useWatch({ control: form.control, name: 'co_on' })
  const photoUrl = useObjectUrl(files.photo)
  const [dups, setDups] = useState<Awaited<ReturnType<typeof borrowersService.checkDuplicates>> | null>(null)
  const [checking, setChecking] = useState(false)

  const pick = (k: keyof Files) => (f: File) => {
    if (f.size > 10 * 1024 * 1024) return toast.error('Files must be 10 MB or smaller')
    if (k === 'photo' && !f.type.startsWith('image')) return toast.error('The borrower photo must be an image')
    void shrinkPhoto(f) // ready by the time it is uploaded
    setFiles((x) => ({ ...x, [k]: f }))
    setFileErrors((e) => ({ ...e, [k]: undefined }))
  }

  const next = async () => {
    const ok = await form.trigger()
    const fe: Partial<Record<keyof Files, string>> = {}
    if (!filesSaved) {
      if (!files.photo) fe.photo = "Add the borrower's photo"
      if (!files.id) fe.id = 'Add the front of the ID'
      if (!files.atm) fe.atm = 'Add the front of the ATM card'
    }
    setFileErrors(fe)
    if (!ok || Object.keys(fe).length) return toast.error('Please complete the highlighted fields')
    const v = form.getValues()
    setChecking(true)
    try {
      const found = await borrowersService.checkDuplicates({
        first_name: v.first_name, last_name: v.last_name, mobile: normalizePhMobile(v.mobile), id_type: v.id_type, id_number: v.id_number,
        exclude: registeredId ?? undefined,
      })
      if (found.length) setDups(found)
      else onNext()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setChecking(false)
    }
  }

  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); void next() }}>
      <Panel title="Borrower information" description="Registered once and reused for every future renewal.">
        <div className="grid gap-5 md:grid-cols-[180px_1fr]">
          <div>
            <p className="mb-1.5 text-sm font-medium">Borrower's photo <span className="text-red-500">*</span></p>
            <button type="button" onClick={() => document.getElementById('photo-input')?.click()}
              className={cn('grid aspect-square w-full place-items-center overflow-hidden rounded-xl border-2 border-dashed bg-slate-50 text-slate-400 hover:border-blue-300', fileErrors.photo && 'border-red-300')}>
              {photoUrl ? <img src={photoUrl} alt="Borrower" className="size-full object-cover" /> : <span className="flex flex-col items-center gap-1 text-xs"><Smartphone className="size-6" /> Take or upload photo</span>}
            </button>
            <input id="photo-input" type="file" accept="image/*" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) pick('photo')(f); e.target.value = '' }} />
            {fileErrors.photo && <p className="mt-1 text-xs text-red-600">{fileErrors.photo}</p>}
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="First name" required error={errors.first_name?.message}><Input className="h-11" autoComplete="off" {...register('first_name')} /></Field>
            <Field label="Middle name"><Input className="h-11" autoComplete="off" {...register('middle_name')} /></Field>
            <Field label="Last name" required error={errors.last_name?.message}><Input className="h-11" autoComplete="off" {...register('last_name')} /></Field>
            <Field label="Complete address" required error={errors.address?.message} className="sm:col-span-3">
              <Textarea rows={2} placeholder="House no., street, barangay, city / municipality, province" {...register('address')} />
            </Field>
            <Field label="Contact number" required error={errors.mobile?.message}><Input className="h-11" inputMode="tel" placeholder="0917 123 4567" {...register('mobile')} /></Field>
            <Field label="Company / employer" required error={errors.employer?.message} className="sm:col-span-2"><Input className="h-11" {...register('employer')} /></Field>
          </div>
        </div>
      </Panel>

      <Panel title="Identification & ATM card" description="Stored privately; only staff allowed to view identity documents can open them.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="ID type" required error={errors.id_type?.message}>
            <NativeSelect {...register('id_type')}>
              <option value="">Select ID…</option>
              {PH_ID_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </NativeSelect>
          </Field>
          <Field label="ID number" required error={errors.id_number?.message}><Input className="h-11" autoComplete="off" {...register('id_number')} /></Field>
          <div className="grid gap-4 sm:col-span-2 sm:grid-cols-2">
            <PhotoSlot label="ID — front" required file={files.id} onFile={pick('id')} error={fileErrors.id} hint="All text readable · photo or PDF · max 10 MB"
              savedName={filesSaved && !files.id ? 'Saved with the borrower' : null} />
            <PhotoSlot label="ID — back" optional file={files.id_back} onFile={pick('id_back')} onRemove={() => setFiles((x) => ({ ...x, id_back: null }))}
              hint="Leave empty for a one-sided ID" />
            <PhotoSlot label="ATM card — front" required file={files.atm} onFile={pick('atm')} error={fileErrors.atm} hint="Card name and number visible"
              savedName={filesSaved && !files.atm ? 'Saved with the borrower' : null} />
            <PhotoSlot label="ATM card — back" optional file={files.atm_back} onFile={pick('atm_back')} onRemove={() => setFiles((x) => ({ ...x, atm_back: null }))}
              hint="Optional" />
          </div>
        </div>
      </Panel>

      <Panel title="Co-maker (optional)">
        <label className="flex items-start gap-3 text-sm">
          <Switch checked={coOn} onCheckedChange={(v) => form.setValue('co_on', v, { shouldDirty: true })} className="mt-0.5" />
          <span><span className="block font-medium">This borrower has a co-maker</span>
            <span className="block text-xs text-muted-foreground">{coOn ? 'The co-maker is added to the agreement and signs it.' : 'You decide. Leave off to make the loan without a co-maker: the agreement then has no co-maker section or signature.'}</span></span>
        </label>
        {coOn && <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field label="Co-maker full name" required error={errors.co_name?.message}><Input className="h-11" autoComplete="off" {...register('co_name')} /></Field>
          <Field label="Relationship to borrower" required error={errors.co_relationship?.message}>
            <NativeSelect {...register('co_relationship')}>
              <option value="">Select…</option>
              {RELATIONSHIPS.map((r) => <option key={r} value={r}>{r}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Co-maker contact number" required error={errors.co_mobile?.message}><Input className="h-11" inputMode="tel" placeholder="0918 765 4321" {...register('co_mobile')} /></Field>
          <Field label="Co-maker address"><Input className="h-11" {...register('co_address')} /></Field>
        </div>}
      </Panel>

      <div className="flex gap-2 rounded-xl border bg-white p-3">
        <Button type="button" variant="outline" className="h-12" onClick={onBack}><ArrowLeft /> Back</Button>
        <Button type="submit" className="h-12 flex-1 text-base font-semibold" disabled={checking}>{checking ? <Spinner /> : null} Continue to loan details <ArrowRight /></Button>
      </div>

      <Dialog open={!!dups} onOpenChange={(o) => !o && setDups(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><AlertTriangle className="size-5 text-amber-500" /> Possible existing borrower</DialogTitle>
            <DialogDescription>Borrower records must not be duplicated. If this person is already registered, use Reloan / Renew instead.</DialogDescription>
          </DialogHeader>
          <ul className="divide-y rounded-lg border">
            {dups?.map((d) => (
              <li key={d.borrower_id} className="flex items-center gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{d.full_name}</p>
                  <p className="text-xs text-muted-foreground">{d.borrower_code} · {phMobile(d.mobile_number)} · matched on {d.match_reason.replace(/_/g, ' ')}</p>
                </div>
                <Button size="sm" onClick={() => { setDups(null); onRenewInstead(d.borrower_id) }}><RefreshCw /> Reloan</Button>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDups(null)}>Edit details</Button>
            {!dups?.some((d) => /id/i.test(d.match_reason)) && (
              <Button variant="ghost" onClick={() => { setDups(null); onNext() }}>It's a different person — continue</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  )
}

// ---------------------------------------------------------------------------
function SearchStep({ selected, onSelect, onBack, locked }: { selected: string | null; onSelect: (b: Borrower) => void; onBack: () => void; locked?: boolean }) {
  const [term, setTerm] = useState('')
  const debounced = useDebounced(term, 250)
  const results = useQuery({ queryKey: ['borrowers', 'search', debounced], queryFn: () => borrowersService.search(debounced, 12), staleTime: 0 })
  return (
    <Panel title="Search existing borrower" description="Search by name (or borrower code / mobile number). The borrower is not registered again.">
      <div className="relative mb-3">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input autoFocus={window.matchMedia('(pointer: fine)').matches} value={term} onChange={(e) => setTerm(e.target.value)} placeholder="e.g. Dela Cruz" className="h-12 pl-9 text-base" />
      </div>
      {results.isLoading ? <PageLoader /> : !results.data?.length ? (
        <EmptyState icon={<Users />} title="No matching borrowers" description="Check the spelling, or go back and choose New loan for a first-time borrower." />
      ) : (
        <ul className="divide-y rounded-lg border">
          {results.data.map((b) => (
            <li key={b.id}>
              <button onClick={() => {
                if (locked && b.id !== selected) return toast.error('The borrower of a saved application cannot be changed. Discard the draft to start one for another borrower.')
                onSelect(b)
              }} className={cn('flex w-full items-center gap-3 px-3 py-3 text-left hover:bg-muted/50', selected === b.id && 'bg-blue-50')}>
                <span className="grid size-10 shrink-0 place-items-center rounded-full bg-slate-100 text-sm font-semibold text-slate-700">{initials(b.full_name)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{b.full_name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{b.borrower_code} · {phMobile(b.mobile_number)}{b.employer_name ? ` · ${b.employer_name}` : ''}</span>
                  <LoanCountPills loans={b.loans} suspended={!!b.suspended_at} />
                </span>
                <ArrowRight className="size-4 text-muted-foreground" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Button variant="outline" className="mt-4 h-11" onClick={onBack}><ArrowLeft /> Back</Button>
    </Panel>
  )
}

// ---------------------------------------------------------------------------
function BorrowerPhoto({ path, name, className }: { path: string | null | undefined; name: string; className?: string }) {
  const url = useQuery({ queryKey: ['borrower-photo', path], queryFn: () => borrowersService.fileUrl(path!), enabled: !!path, staleTime: 9 * 60_000 })
  return url.data
    ? <img src={url.data} alt={name} className={cn('size-14 rounded-full object-cover ring-2 ring-white', className)} />
    : <span className={cn('grid size-14 place-items-center rounded-full bg-[#142B4A]/10 text-base font-semibold text-[#142B4A]', className)}>{initials(name)}</span>
}

function BalanceStep({ data, mode, renewIds, editingLoan, onChange, onBack, onNext }: {
  data: SimplifiedBorrowerStatus
  mode: ExistingMode | null
  renewIds: string[]
  /** the saved application being edited (its own pending renewal is not a conflict) */
  editingLoan: SimplifiedLoanResult | null
  onChange: (mode: ExistingMode | null, renewIds: string[]) => void
  onBack: () => void
  onNext: () => void
}) {
  const b = data.borrower
  const open = data.open_loans
  const cap = data.capacity
  const busyElsewhere = (l: SimplifiedBorrowerStatus['open_loans'][number]) => !!l.pending_renewal_loan && l.pending_renewal_loan !== editingLoan?.loan_number
  const selectable = open.filter((l) => !busyElsewhere(l))
  // capacity: a saved application already counts itself only once confirmed, so allow it to keep its choice
  const canAdd = !cap || cap.can_add || editingLoan?.transaction_type === 'additional' || (editingLoan?.transaction_type === 'new' && !open.length)
  const addReason = !cap || canAdd ? null : !cap.allow_multiple
    ? 'Your business settings allow one loan per borrower. Renew the existing loan, or turn on multiple active loans in Settings → Simplified lending.'
    : `This borrower already has ${cap.count} active or pending loan(s); your settings allow at most ${cap.max_active}.`
  const firstLoanMode: ExistingMode = 'new'

  // sensible defaults: one open loan → renew it; no open loans → a new loan for this borrower
  useEffect(() => {
    if (mode) return
    if (!open.length) onChange(firstLoanMode, [])
    else if (selectable.length === 1) onChange('renewal', [selectable[0].loan_id])
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (id: string, on: boolean) => {
    const ids = on ? Array.from(new Set([...renewIds, id])) : renewIds.filter((x) => x !== id)
    onChange('renewal', ids)
  }
  const selected = open.filter((l) => renewIds.includes(l.loan_id))
  const selectedPayoff = selected.reduce((t, l) => t + toNumber(l.payoff), 0)
  const ready = b.status === 'active' && !b.suspended && (
    mode === 'renewal' ? selected.length > 0 && selected.every((l) => !busyElsewhere(l))
      : mode === 'additional' ? canAdd
      : mode === 'new' ? !open.length && canAdd
      : false)

  return (
    <div className="grid gap-5 *:min-w-0 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_360px]">
      <div className="space-y-5">
        <Panel title="Borrower">
          <div className="flex items-start gap-4">
            <BorrowerPhoto path={b.profile_photo_path} name={b.full_name} />
            <div className="min-w-0 flex-1">
              <p className="text-lg font-semibold">{b.full_name}</p>
              <p className="text-sm text-muted-foreground">{b.borrower_code} · {phMobile(b.mobile_number)}{b.email ? ` · ${b.email}` : ''}</p>
              <p className="text-sm text-muted-foreground">{b.address || 'No address on file'}{b.employer_name ? ` · ${b.employer_name}` : ''}</p>
              {data.co_maker && <p className="mt-1 text-xs text-muted-foreground">Co-maker: {data.co_maker.full_name}{data.co_maker.relationship ? ` (${data.co_maker.relationship})` : ''}</p>}
            </div>
            <Button asChild variant="ghost" size="sm"><Link to={`/borrowers/${b.id}`} target="_blank">Profile</Link></Button>
          </div>
        </Panel>

        <Panel title={open.length > 1 ? `Active loan accounts (${open.length})` : 'Current active loan'} description={`Balances read from the ledger as of ${fmtDate(data.as_of)}.${open.length ? ' Tick the loan(s) to renew; the others are not affected.' : ''}`}>
          {!open.length ? (
            <div className="flex gap-3 rounded-lg bg-green-50 p-4 text-sm text-green-900">
              <CheckCircle2 className="mt-0.5 size-5 shrink-0" />
              <div><p className="font-semibold">No outstanding balance</p><p>This borrower has no active loan. Continue with a new loan — nothing will be deducted.</p></div>
            </div>
          ) : (
            <div className="space-y-3">
              {open.map((l) => {
                const on = mode === 'renewal' && renewIds.includes(l.loan_id)
                const disabled = busyElsewhere(l)
                return (
                  <div key={l.loan_id} className={cn('rounded-xl border p-4', on && 'border-[#2563EB] ring-1 ring-[#2563EB]')}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Checkbox checked={on} disabled={disabled} aria-label={`Renew ${labelOf(l)} ${l.loan_number}`} onCheckedChange={(c) => toggle(l.loan_id, !!c)} />
                      <Link to={`/loans/${l.loan_id}`} target="_blank" className="font-semibold text-[#2563EB] hover:underline">{labelOf(l)}</Link>
                      <span className="text-xs text-muted-foreground">{l.loan_number}</span>
                      <LoanStatusBadge status={l.status} />
                      {l.pending_renewal_loan && <Pill tone="amber">{disabled ? `Already being renewed by ${l.pending_renewal_loan}` : 'Renewed by this application'}</Pill>}
                    </div>
                    <KeyValue columns={3} className="mt-3" items={[
                      { label: 'Original loan amount', value: peso(l.principal) },
                      { label: 'Released', value: fmtDate(l.release_date) },
                      { label: 'Maturity', value: fmtDate(l.maturity_date) },
                      { label: 'Installment', value: peso(l.installment_amount) },
                      { label: 'Already paid', value: peso(l.total_paid), hidden: l.total_paid == null },
                      { label: 'Remaining on contract', value: peso(l.contract_balance) },
                      { label: 'Future interest not charged', value: peso(l.interest_rebate), hidden: toNumber(l.interest_rebate) === 0 },
                    ]} />
                    <dl className="tabular mt-3 space-y-1 rounded-lg bg-amber-50 px-3 py-2.5 text-sm text-amber-950">
                      <div className="flex justify-between"><dt>Remaining principal</dt><dd>{peso(l.payoff_principal)}</dd></div>
                      <div className="flex justify-between"><dt>Outstanding interest</dt><dd>{peso(l.payoff_interest)}</dd></div>
                      {toNumber(l.payoff_charges) > 0 && <div className="flex justify-between"><dt>Unpaid charges</dt><dd>{peso(l.payoff_charges)}</dd></div>}
                      {toNumber(l.payoff_penalties) > 0 && <div className="flex justify-between"><dt>Late penalties</dt><dd>{peso(l.payoff_penalties)}</dd></div>}
                      <div className="flex items-center justify-between border-t border-amber-200 pt-1.5 font-semibold"><dt>Settlement balance if renewed today</dt><dd className="text-lg">{peso(l.payoff)}</dd></div>
                    </dl>
                    <p className="mt-1.5 text-[11px] text-muted-foreground">{interestNote(l.interest_basis)}</p>
                  </div>
                )
              })}
            </div>
          )}
          {!!data.pipeline_loans.filter((l) => l.id !== editingLoan?.id).length && (
            <div className="mt-3 flex gap-2 rounded-lg bg-blue-50 p-3 text-xs text-blue-900">
              <Info className="mt-0.5 size-4 shrink-0" />
              <span>Not yet released: {data.pipeline_loans.filter((l) => l.id !== editingLoan?.id).map((l) => `${labelOf(l)} ${l.loan_number} (${l.status.replace(/_/g, ' ')})`).join(', ')}. Make sure you are not creating a duplicate loan.</span>
            </div>
          )}
        </Panel>

        <Panel title="Previous loan details" actions={<History className="size-4 text-muted-foreground" />}>
          {!data.history.length ? <p className="text-sm text-muted-foreground">No previous loans.</p> : (
            <ul className="divide-y">
              {data.history.map((l) => (
                <li key={l.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                  <span className="min-w-0">
                    <Link to={`/loans/${l.id}`} target="_blank" className="font-medium hover:underline">{labelOf(l)}</Link>
                    <span className="block text-xs text-muted-foreground">{l.loan_number} · {peso(l.principal, { decimals: 0 })} · released {fmtDate(l.release_date)} · paid {peso(l.total_paid, { decimals: 0 })}{toNumber(l.renewal_deduction) > 0 ? ` · offset ${peso(l.renewal_deduction, { decimals: 0 })}` : ''}</span>
                  </span>
                  <LoanStatusBadge status={l.status} />
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <aside className="space-y-3 lg:sticky lg:top-20 lg:self-start">
        <Panel title={open.length ? 'What would you like to do?' : 'New loan'}>
          <div className="space-y-3">
            {open.length > 0 && (
              <div role="radiogroup" aria-label="Transaction" className="space-y-2">
                <button type="button" role="radio" aria-checked={mode === 'renewal'}
                  onClick={() => onChange('renewal', renewIds.length ? renewIds : selectable.length === 1 ? [selectable[0].loan_id] : [])}
                  className={cn('w-full rounded-xl border-2 p-3 text-left', mode === 'renewal' ? 'border-[#2563EB] bg-blue-50' : 'border-slate-200 hover:border-slate-300')}>
                  <span className="flex items-center gap-2 font-semibold"><RefreshCw className="size-4" /> Renew existing loan</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">Only the ticked loan(s) are settled from the new loan's proceeds when it is released.</span>
                </button>
                <button type="button" role="radio" aria-checked={mode === 'additional'} disabled={!canAdd}
                  onClick={() => onChange('additional', [])}
                  className={cn('w-full rounded-xl border-2 p-3 text-left disabled:cursor-not-allowed disabled:opacity-60', mode === 'additional' ? 'border-[#2563EB] bg-blue-50' : 'border-slate-200 hover:border-slate-300')}>
                  <span className="flex items-center gap-2 font-semibold"><Banknote className="size-4" /> Create additional loan</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">A separate loan account with its own number, schedule, agreement and balance. Existing loans are not touched.</span>
                  {addReason && <span className="mt-1.5 flex items-start gap-1.5 text-xs text-amber-700"><Lock className="mt-0.5 size-3.5 shrink-0" />{addReason}</span>}
                </button>
              </div>
            )}
            {!open.length && addReason && <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">{addReason}</p>}
            {mode === 'renewal' ? (
              <div className={cn('rounded-xl p-4 text-white', selected.length ? 'bg-amber-500' : 'bg-slate-400')}>
                <p className="text-xs uppercase tracking-wide text-white/80">Balance to deduct ({selected.length} loan{selected.length === 1 ? '' : 's'})</p>
                <p className="tabular text-2xl font-semibold">{peso(selectedPayoff)}</p>
                <p className="text-xs text-white/80">{selected.length ? `Settles ${selected.map((l) => labelOf(l)).join(', ')}` : 'Tick at least one loan to renew'}</p>
              </div>
            ) : (
              <div className="rounded-xl bg-green-600 p-4 text-white">
                <p className="text-xs uppercase tracking-wide text-white/80">Deducted from the new loan</p>
                <p className="tabular text-2xl font-semibold">{peso(0)}</p>
                <p className="text-xs text-white/80">{open.length ? `${open.length} existing loan${open.length === 1 ? ' stays' : 's stay'} as they are` : 'Nothing to deduct'}</p>
              </div>
            )}
            {mode === 'renewal' && selected.length > 0 && (
              <p className="text-xs text-muted-foreground">
The new loan must be at least this amount. The balance is computed again on the release date, when the renewed loan is settled in full.
              </p>
            )}
            {b.status !== 'active' && <p className="rounded-lg bg-red-50 p-3 text-xs text-red-700">This borrower is {b.status}; loans can only be created for active borrowers.</p>}
            {b.suspended && <p className="rounded-lg bg-red-50 p-3 text-xs text-red-700"><b>This borrower is suspended</b>{b.suspension_reason ? `: ${b.suspension_reason}` : ''}. New loans, renewals and cash advances are not allowed until the owner reactivates the borrower. Payments can still be recorded.</p>}
            <Button className="h-12 w-full text-base" disabled={!ready} onClick={onNext}>
              {mode === 'renewal' ? 'Continue with renewal' : mode === 'additional' ? 'Continue with additional loan' : 'Continue'} <ArrowRight />
            </Button>
            <Button variant="outline" className="h-11 w-full" onClick={onBack}><ArrowLeft /> Choose another borrower</Button>
          </div>
        </Panel>
      </aside>
    </div>
  )
}

// ---------------------------------------------------------------------------
function LoanStep({ txn, quickCa, principal, setPrincipal, term, setTerm, rate, setRate, frequency, setFrequency, payDays, setPayDays, firstDue, setFirstDue, loanType, setLoanType, loanOptions, canChangeRate, collectionDate, setCollectionDate, coMakerName, includeCoMaker, setIncludeCoMaker, collateral, setCollateral, loanPlace, setLoanPlace, newBorrowerCoMaker, borrowerName, preview, previewError, fetching, fresh, busy, progress, canContinue, saved, changed, onBack, onNext }: {
  txn: LoanTransaction
  /** saving the loan and making its agreement */
  busy: boolean; progress: string
  /** may generate the agreement */
  canContinue: boolean
  /** this application is already saved, and whether something changed since */
  saved: boolean; changed: boolean
  /** started from the Cash advance card: the loan type is already decided */
  quickCa: boolean
  loanType: LoanType; setLoanType: (t: LoanType) => void
  /** the backend supports cash advances, per-loan co-maker and rate permissions */
  loanOptions: boolean
  canChangeRate: boolean
  collectionDate: string | null; setCollectionDate: (v: string | null) => void
  /** existing borrower: their co-maker on file (null = none) */
  coMakerName: string | null
  includeCoMaker: boolean; setIncludeCoMaker: (v: boolean) => void
  /** printed on the agreement form */
  collateral: string; setCollateral: (v: string) => void
  loanPlace: string; setLoanPlace: (v: string) => void
  /** new borrower: the co-maker entered on the borrower step ('' = none) */
  newBorrowerCoMaker?: string
  principal: string; setPrincipal: (v: string) => void
  term: string; setTerm: (v: string) => void
  rate: string; setRate: (v: string) => void
  frequency: string; setFrequency: (v: string) => void
  payDays: PayDays; setPayDays: (v: PayDays) => void
  firstDue: string | null; setFirstDue: (v: string | null) => void
  borrowerName: string
  preview: SimplifiedPreview | undefined
  previewError: unknown
  fetching: boolean
  fresh: boolean
  onBack: () => void
  onNext: () => void
}) {
  const { settings, organization } = useAuth()
  const freq = frequency
  const enabled = FREQUENCIES.filter((f) => settings?.repayment.frequencies.includes(f.value) || f.value === settings?.repayment.default_frequency)
  const n = Number(term)
  const fee = settings?.simplified
  const caEnabled = loanOptions && fee?.cash_advance_enabled !== false
  const caFee = fee?.cash_advance_fee_type === 'percent' ? `${fee.cash_advance_fee_value}% fee` : fee?.cash_advance_fee_type === 'fixed' ? `${peso(fee.cash_advance_fee_value ?? 0)} fee` : 'no fee'
  const ca = loanType === 'cash_advance'
  const maxDays = fee?.cash_advance_max_days ?? 60
  const caDays = collectionDate ? daysUntil(collectionDate) : null
  const ratePer = ({ daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' } as Record<string, string>)[settings?.interest.default_rate_period ?? 'monthly']
  const settingsRate = ca ? fee?.cash_advance_rate ?? 5 : settings?.interest.default_rate
  // a renewal must cover the previous balance
  const short = preview && txn === 'renewal' ? Math.max(0, -toNumber(preview.net_release)) : 0
  return (
    <div className="grid gap-5 *:min-w-0 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_400px]">
      {/* Enter in a field must not save the loan: only the button does */}
      <form className="space-y-5" onSubmit={(e) => e.preventDefault()}>
        <Panel title={quickCa ? 'Cash advance details' : txn === 'renewal' ? 'New loan details' : txn === 'additional' ? 'Additional loan details' : 'Loan details'} description={borrowerName ? `For ${borrowerName}` : undefined}>
          <div className="grid gap-4 sm:grid-cols-2">
            {caEnabled && !quickCa && (
              <Field label="Loan type" className="sm:col-span-2">
                <div role="radiogroup" aria-label="Loan type" className="grid grid-cols-2 gap-2">
                  {([['installment', 'Installment loan', 'Paid in installments over months'], ['cash_advance', 'Cash advance (CA)', 'One payment on a collection date']] as const).map(([v, label, sub]) => (
                    <button key={v} type="button" role="radio" aria-checked={loanType === v} onClick={() => setLoanType(v)}
                      className={cn('rounded-lg border-2 px-3 py-2 text-left transition', loanType === v ? 'border-[#2563EB] bg-blue-50 text-[#142B4A]' : 'border-slate-200 hover:border-slate-300')}>
                      <span className="block text-sm font-semibold">{label}</span>
                      <span className="block text-xs text-muted-foreground">{sub}</span>
                    </button>
                  ))}
                </div>
              </Field>
            )}
            <Field label={ca ? 'Cash advance amount (₱)' : txn === 'renewal' ? 'New loan amount (₱)' : 'Loan amount (₱)'} required>
              <MoneyInput placeholder={ca ? '5,000.00' : '20,000.00'} className="h-12 text-lg" value={principal} onValueChange={setPrincipal} />
            </Field>
            {ca && (
              <Field label="Collection date" required className="sm:col-span-2"
                hint={caDays != null ? `${caDays} day${caDays === 1 ? '' : 's'} from today · the whole amount is collected on this date (up to ${maxDays} days)` : `Within ${maxDays} days`}
                error={caDays != null && (caDays < 1 || caDays > maxDays) ? `Choose a date 1 to ${maxDays} days from today` : undefined}>
                <div className="flex flex-wrap items-center gap-2">
                  <Input type="date" className="h-12 w-48 text-base" min={addDaysIso(1)} max={addDaysIso(maxDays)} value={collectionDate ?? ''}
                    onChange={(e) => setCollectionDate(e.target.value || null)} />
                  {[7, 15, 30].filter((d) => d <= maxDays).map((d) => (
                    <button key={d} type="button" onClick={() => setCollectionDate(addDaysIso(d))}
                      className={cn('h-10 rounded-lg border-2 px-3 text-sm font-medium', caDays === d ? 'border-[#2563EB] bg-blue-50' : 'border-slate-200 hover:border-slate-300')}>
                      {d} days
                    </button>
                  ))}
                </div>
              </Field>
            )}
            {!ca && enabled.length > 1 && (
              <Field label="Collection / payment frequency" className="sm:col-span-2">
                <div role="radiogroup" aria-label="Payment frequency" className="flex flex-wrap gap-2">
                  {enabled.map((f) => (
                    <button key={f.value} type="button" role="radio" aria-checked={freq === f.value} onClick={() => { if (f.value !== freq) { setFrequency(f.value); setFirstDue(null) } }}
                      className={cn('h-11 rounded-lg border-2 px-4 text-sm font-medium transition', freq === f.value ? 'border-[#2563EB] bg-blue-50 text-[#142B4A]' : 'border-slate-200 hover:border-slate-300')}>
                      {f.label}
                    </button>
                  ))}
                </div>
              </Field>
            )}
            {!ca && freq === 'semimonthly' && (
              <div className="sm:col-span-2">
                <PayDaysPicker value={payDays} onChange={setPayDays} firstDue={firstDue} onFirstDueChange={setFirstDue} />
              </div>
            )}
            {!ca && (freq === 'monthly' || freq === 'weekly' || freq === 'daily') && (
              <div className="sm:col-span-2">
                <CollectionDatePicker key={freq} frequency={freq} value={firstDue} onChange={setFirstDue} />
              </div>
            )}
            {!ca && <Field label="Repayment period (months)" required
              error={term !== '' && !(Number.isInteger(n) && n >= 1 && n <= 360) ? 'Enter a whole number of months from 1 to 360' : undefined}
              hint={installmentsHint(freq, n, preview)}>
              <Input type="number" inputMode="numeric" min={1} max={360} step={1} className="h-12 text-lg" value={term} onChange={(e) => setTerm(e.target.value)} />
            </Field>}
            <Field label={ca ? 'Interest (%) — one-time' : 'Interest rate (%)'}
              hint={ca
                ? `One-time interest for the whole ${caDays ?? '…'}-day period — not a monthly rate. Business setting: ${trimNumber(Number(settingsRate ?? 0), 4)}%.${canChangeRate ? ' A different rate applies to this loan only.' : ''}`
                : canChangeRate ? `Your business setting is ${trimNumber(Number(settingsRate ?? 0), 4)}%. A different rate applies to this loan only.` : 'Set by your business settings. Only the owner or staff allowed to change the interest rate can change it.'}
              error={canChangeRate && rate !== '' && (!(Number(rate) >= 0) || Number(rate) > 100) ? 'Enter a rate from 0 to 100' : undefined}>
              <div className="relative">
                <Input type="number" inputMode="decimal" step="0.0001" min={0} max={100} className={cn('h-12 text-lg', ca ? 'pr-36' : canChangeRate ? 'pr-20' : 'pr-24')} value={canChangeRate ? rate : String(settingsRate ?? '')}
                  readOnly={!canChangeRate} onChange={(e) => setRate(e.target.value)} />
                <span className="pointer-events-none absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-1 text-xs text-muted-foreground">
                  {!canChangeRate && <Lock className="size-3.5" />} {ca ? 'one-time, whole period' : `per ${ratePer}`}
                </span>
              </div>
            </Field>
            <Field label="Method & fees">
              <div className="flex h-12 items-center rounded-md border bg-slate-50 px-3 text-sm text-muted-foreground">
                {ca ? `One-time interest · ${caFee}` : `${METHOD_LABEL[settings?.interest.default_method ?? 'flat']} · ${fee?.processing_fee_type === 'percent' ? `${fee.processing_fee_value}% fee` : fee?.processing_fee_type === 'fixed' ? `${peso(fee.processing_fee_value)} fee` : 'no processing fee'}`}
              </div>
            </Field>
            {coMakerName != null ? (
              <Field label="Co-maker (optional)" className="sm:col-span-2">
                <div role="radiogroup" aria-label="Co-maker" className="grid gap-2 sm:grid-cols-2">
                  {([[false, 'Proceed without co-maker', 'Only the borrower and the lender sign'], [true, `Include ${coMakerName}`, 'The co-maker also signs the agreement']] as const).map(([v, label, sub]) => (
                    <button key={String(v)} type="button" role="radio" aria-checked={includeCoMaker === v} onClick={() => setIncludeCoMaker(v)}
                      className={cn('rounded-lg border-2 px-3 py-2 text-left transition', includeCoMaker === v ? 'border-[#2563EB] bg-blue-50 text-[#142B4A]' : 'border-slate-200 hover:border-slate-300')}>
                      <span className="block text-sm font-semibold">{label}</span>
                      <span className="block text-xs text-muted-foreground">{sub}</span>
                    </button>
                  ))}
                </div>
              </Field>
            ) : (
              <p className="text-xs text-muted-foreground sm:col-span-2">
                {newBorrowerCoMaker ? `Co-maker: ${newBorrowerCoMaker} (signs the agreement).` : 'No co-maker — the agreement is signed by the borrower and the lender only.'}
              </p>
            )}
            <Field label="Collateral" hint="Printed on the agreement form. Leave blank if there is none.">
              <Input className="h-12" autoComplete="off" maxLength={200} placeholder="e.g. ATM card" value={collateral} onChange={(e) => setCollateral(e.target.value)} />
            </Field>
            <Field label="Place where loan is made" hint={organization?.city ? `Leave blank to use ${organization.city}.` : 'Printed on the agreement form.'}>
              <Input className="h-12" autoComplete="off" maxLength={120} placeholder={organization?.city || 'City or town'} value={loanPlace} onChange={(e) => setLoanPlace(e.target.value)} />
            </Field>
          </div>
          <p className="mt-3 flex gap-2 text-xs text-muted-foreground"><ShieldCheck className="size-4 shrink-0 text-teal-600" /> {ca ? 'Total repayment = amount + one-time interest (amount × rate), in one payment on the collection date. ' : ''}Fees, penalties and the schedule follow your business settings; every figure is computed on the server.</p>
        </Panel>
      </form>

      <aside className="space-y-3 lg:sticky lg:top-20 lg:self-start">
        <Panel title="Loan computation" actions={fetching ? <Spinner /> : fresh ? <span className="text-xs text-green-600">Up to date</span> : null}>
          {previewError ? (
            <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{errorMessage(previewError)}</p>
          ) : preview ? (
            <div className={cn('space-y-4 transition', !fresh && 'opacity-60')}>
              {txn === 'renewal' && <RenewalTable p={preview} />}
              <ComputationFigures p={preview} />
              <Collapsible>
                <CollapsibleTrigger className="flex w-full items-center justify-between rounded-lg border px-3 py-2 text-sm font-medium hover:bg-muted/50">
                  Payment schedule ({preview.schedule.length} payment{preview.schedule.length === 1 ? '' : 's'}) <ChevronDown className="size-4 text-muted-foreground" />
                </CollapsibleTrigger>
                <CollapsibleContent className="pt-2"><ScheduleTable rows={preview.schedule} maxHeight={320} /></CollapsibleContent>
              </Collapsible>
            </div>
          ) : (
            <p className="py-6 text-center text-sm text-muted-foreground">{ca ? 'Enter the amount and the collection date to see the computation.' : 'Enter the amount and repayment period to see the computation.'}</p>
          )}
        </Panel>
        <div className="space-y-2 rounded-xl border bg-white p-3">
          <div className="flex flex-wrap-reverse gap-2">
            <Button type="button" variant="outline" className="h-12" onClick={onBack} disabled={busy}><ArrowLeft /> Back</Button>
            <Button type="button" className="h-12 flex-1 text-base font-semibold" onClick={onNext} disabled={busy || !fresh || !preview || !!previewError || !canContinue || short > 0}>
              {busy ? <Spinner /> : <FileSignature />} {busy ? progress || 'Preparing the agreement…' : 'Continue to agreement'}
            </Button>
          </div>
          <p className={cn('text-xs', short > 0 ? 'font-medium text-red-700' : 'text-muted-foreground')}>
            {short > 0 ? `Short by ${peso(short)}. Increase the loan amount to continue.`
              : !canContinue ? 'Your role cannot make agreements.'
              : saved && changed ? 'Your changes are saved and a new agreement is made.'
              : 'The loan is saved as a draft. Nothing is final until it is signed and released.'}
          </p>
        </div>
      </aside>
    </div>
  )
}

/** Hint under the months field: how many collections the period produces (from the server preview when available). */
function installmentsHint(freq: string, months: number, preview: SimplifiedPreview | undefined) {
  if (!(Number.isInteger(months) && months > 0)) return freq === 'semimonthly' ? 'Collected twice a month on the pay days above' : undefined
  const s = preview?.summary
  if (s && s.term_months === months && s.repayment_frequency === freq) {
    return `${s.installment_count} ${FREQUENCY_LABEL[freq] ?? freq} payment${s.installment_count === 1 ? '' : 's'}`
  }
  if (freq === 'monthly') return `${months} monthly payment${months === 1 ? '' : 's'}`
  if (freq === 'semimonthly') return `${months * 2} semi-monthly payments (twice a month)`
  return `${FREQUENCY_LABEL[freq] ?? freq} payments on every due date within ${months} month${months === 1 ? '' : 's'}`
}

/**
 * Fee and release lines shared by the installment and cash-advance computations (same labels as the Android app):
 * processing fee, other charges, renewed-loan deduction and the net amount released to the borrower.
 */
function releaseRows(p: SimplifiedPreview, addedLabel: string): [string, string][] {
  const s = p.summary
  const how = s.charges_treatment === 'added' ? addedLabel : 'deducted'
  const fee = toNumber(s.processing_fee)
  const other = Math.max(0, toNumber(s.total_charges) - fee)
  const renewal = toNumber(p.renewal_deduction)
  return [
    ['Processing fee', fee > 0 ? `${peso(fee)} (${how})` : 'None'],
    ...(other > 0.005 ? [['Other charges', `${peso(other)} (${how})`] as [string, string]] : []),
    // a renewal has its own table: settlement balance, what is released, or the shortfall
    ...(renewal > 0.005 ? [] : [['Net amount released', peso(p.net_release)] as [string, string]]),
  ]
}

function ComputationFigures({ p }: { p: SimplifiedPreview }) {
  const s = p.summary
  if (s.loan_type === 'cash_advance') return <CashAdvanceFigures p={p} />
  const monthly = s.monthly_rate_pct ?? (s.rate_period === 'monthly' ? s.interest_rate : null)
  const rows: [string, string][] = [
    ['Loan amount', peso(s.principal)],
    ['Interest rate', monthly != null
      ? `${trimNumber(monthly, 4)}% per month${s.rate_period !== 'monthly' ? ` (${trimNumber(s.interest_rate, 4)}% per ${s.rate_period.replace('ly', '')})` : ''}${p.rate_overridden ? ' (this loan only)' : ''}`
      : `${trimNumber(s.interest_rate, 4)}% per ${s.rate_period}`],
    ['Total interest', peso(s.total_interest)],
    ...releaseRows(p, 'added to installments'),
    ['Total repayment', peso(s.total_repayment)],
    ['Repayment period', s.term_months ? `${s.term_months} month${s.term_months === 1 ? '' : 's'}` : s.duration_label],
    ['Number of installments', `${s.installment_count} · ${FREQUENCY_LABEL[s.repayment_frequency] ?? s.repayment_frequency}`],
    ['Payment dates', `${fmtDate(s.first_due_date)} – ${fmtDate(s.last_due_date)}`],
  ]
  return (
    <div className="space-y-3">
      <div className="rounded-xl bg-[#142B4A] p-4 text-white">
        <p className="text-xs uppercase tracking-wide text-white/60">Payment per collection · {FREQUENCY_LABEL[s.repayment_frequency] ?? s.repayment_frequency}</p>
        <p className="tabular text-3xl font-semibold">{peso(s.installment_amount)}</p>
        {toNumber(s.last_installment_amount) !== toNumber(s.installment_amount) && <p className="text-xs text-white/60">Final payment {peso(s.last_installment_amount)}</p>}
      </div>
      <dl className="divide-y rounded-xl border text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-start justify-between gap-3 px-3 py-2">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="tabular text-right font-medium">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function CashAdvanceFigures({ p }: { p: SimplifiedPreview }) {
  const s = p.summary
  const rows: [string, string][] = [
    ['Cash advance amount', peso(s.principal)],
    ['Interest rate', `${trimNumber(s.interest_rate, 4)}% one-time for the ${s.term_days}-day period (not monthly)${p.rate_overridden ? ' · this loan only' : ''}`],
    ['One-time interest', peso(s.total_interest)],
    ...releaseRows(p, 'added to the payment'),
    ['Total repayment', peso(s.total_repayment)],
    ['Term', `${s.term_days} day${s.term_days === 1 ? '' : 's'}`],
    ['Collection date', fmtDate(s.first_due_date)],
    ['Monthly equivalent (comparison only)', `${trimNumber(s.eir_monthly_pct ?? 0, 2)}% per month`],
  ]
  return (
    <div className="space-y-3">
      <div className="rounded-xl bg-[#142B4A] p-4 text-white">
        <p className="text-xs uppercase tracking-wide text-white/60">Cash advance · one payment on {fmtDate(s.first_due_date)}</p>
        <p className="tabular text-3xl font-semibold">{peso(s.total_repayment)}</p>
        <p className="text-xs text-white/60">Partial payments are accepted until it is fully paid</p>
      </div>
      <dl className="divide-y rounded-xl border text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-start justify-between gap-3 px-3 py-2">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="tabular text-right font-medium">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function RenewalTable({ p }: { p: SimplifiedPreview }) {
  const s = p.summary
  if (!p.renewal) return null
  return <RenewalBreakdown quote={p.renewal} principal={s.principal} fees={s.charges_treatment === 'deducted' ? s.total_charges : 0} netRelease={p.net_release} />
}

// ---------------------------------------------------------------------------
function RetryAgreement({ loan, onDone, onPrevious }: { loan: SimplifiedLoanResult; onDone: (id: string) => void; onPrevious?: () => void }) {
  const gen = useMutation({ mutationFn: () => agreementsService.generate(loan.id), onSuccess: (a) => onDone(a.id), onError: (e) => toast.error(errorMessage(e)) })
  return (
    <EmptyState icon={<FileSignature />} title={`Loan ${loan.loan_number} saved as a draft`} description="The agreement has not been generated yet."
      action={
        <div className="flex flex-wrap justify-center gap-2">
          {onPrevious && <Button variant="outline" onClick={onPrevious} disabled={gen.isPending}><ArrowLeft /> Previous</Button>}
          <Button onClick={() => gen.mutate()} disabled={gen.isPending}>{gen.isPending ? <Spinner /> : <FileSignature />} Generate agreement</Button>
        </div>
      } />
  )
}

function AgreementStep({ loan, agreementId, borrowerName, busy, onWithoutCoMaker, onFinished, onRelease, onPrevious, onConfirmed }: {
  loan: SimplifiedLoanResult; agreementId: string; borrowerName: string; onFinished: () => void
  /** everyone signed: on to the release */
  onRelease: () => void
  busy: boolean
  /** leave the co-maker out of this loan — only while the terms can still change */
  onWithoutCoMaker?: () => void
  /** go back to the loan details — only while the terms can still change */
  onPrevious?: () => void
  onConfirmed: (r: SimplifiedLoanResult) => void
}) {
  const qc = useQueryClient()
  const { can, access } = useAuth()
  const agreement = useQuery({ queryKey: ['agreement', agreementId], queryFn: () => agreementsService.get(agreementId) })
  const signatures = useQuery({ queryKey: ['agreement', agreementId, 'signatures'], queryFn: () => agreementsService.signatures(agreementId) })
  const a = agreement.data
  const pdfPath = a ? a.signed_pdf_path ?? a.current_pdf_path ?? a.unsigned_pdf_path : null
  const pdf = useQuery({ queryKey: ['agreement', agreementId, 'pdf', pdfPath], queryFn: () => agreementsService.pdfUrl(pdfPath!), enabled: !!pdfPath })
  const loanView = useQuery({ queryKey: ['loan', loan.id], queryFn: () => loansService.get(loan.id) })
  const borrowerId = loanView.data?.borrower_id
  const guarantors = useQuery({ queryKey: ['borrower', borrowerId, 'guarantors'], queryFn: () => borrowersService.guarantors(borrowerId!), enabled: !!borrowerId })
  const coMakerName = guarantors.data?.at(-1)?.full_name ?? ''
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['agreement', agreementId] })
    void qc.invalidateQueries({ queryKey: ['loan', loan.id] })
    void qc.invalidateQueries({ queryKey: ['loans'] })
  }
  const [linkFor, setLinkFor] = useState<string | null>(null)
  /**
   * A draft cannot be signed yet. Signing (or sending the link) is what confirms the loan, so nobody has
   * to confirm it separately first; repeating it after a failed signature is harmless.
   */
  const confirmLoan = async () => {
    if ((loanView.data?.status ?? loan.status) !== 'draft') return
    onConfirmed(await simplifiedService.confirm(loan.id, agreementId))
    void qc.invalidateQueries({ queryKey: ['loan', loan.id] })
  }
  const confirm = useMutation({ mutationFn: confirmLoan, onSuccess: refresh, onError: (e) => toast.error(errorMessage(e)) })
  const fullySigned = agreement.data?.status === 'fully_signed'
  // the last signature opens the release; coming back to read the signed agreement does not
  const before = useRef<boolean | null>(null)
  useEffect(() => {
    if (!agreement.data) return
    if (fullySigned) onFinished()
    if (fullySigned && before.current === false) onRelease()
    before.current = fullySigned
  }, [fullySigned, !!agreement.data]) // eslint-disable-line react-hooks/exhaustive-deps

  if (agreement.isLoading || signatures.isLoading) return <PageLoader label="Preparing the agreement…" />
  if (agreement.error || !a) return <ErrorState error={agreement.error ?? 'Agreement not found'} onRetry={() => void agreement.refetch()} />

  const signed = new Set((signatures.data ?? []).map((s) => s.signer_role))
  // the co-maker signs right after the borrower, while the device is still with them
  const order = a.signing_order === 'lender_first' ? ['lender', 'borrower', 'co_maker'] : ['borrower', 'co_maker', 'lender']
  const pending = order.filter((r) => a.required_signers.includes(r) && !signed.has(r))
  const next = pending[0]
  const othersPending = a.required_signers.filter((r) => !signed.has(r) && !order.includes(r))
  const lv = loanView.data
  const done = a.status === 'fully_signed'
  const isDraft = (lv?.status ?? loan.status) === 'draft'
  const openLink = (role: string) => confirm.mutate(undefined, { onSuccess: () => setLinkFor(role) })
  const sign = (role: 'borrower' | 'co_maker' | 'lender') => async (png: string) => {
    await confirmLoan()
    const { result } = await agreementsService.signInApp({ agreement_id: a.id, role, signature: png, ...(role === 'lender' ? {} : { in_person: true }) })
    // the signature is saved: show the next signer now, the refresh below brings the stored record
    qc.setQueryData<AgreementSignature[]>(['agreement', agreementId, 'signatures'], (old) =>
      old && !old.some((x) => x.signer_role === role) ? [...old, { id: `saved-${role}`, signer_role: role } as AgreementSignature] : old)
    if (result?.finalized) {
      qc.setQueryData<Agreement>(['agreement', agreementId], (old) => old && { ...old, status: 'fully_signed', signed_pdf_path: result.path ?? old.signed_pdf_path })
    }
  }
  const withoutCoMaker = onWithoutCoMaker && a.required_signers.includes('co_maker') && !signed.has('co_maker') && !done && (
    <Panel title="Co-maker (optional)" description={`${coMakerName || 'The co-maker'} is asked to sign this agreement. You can leave the co-maker out.`}>
      <Button variant="outline" className="h-12 w-full text-base" disabled={busy || confirm.isPending} onClick={onWithoutCoMaker}>
        {busy ? <Spinner /> : <ArrowRight />} Proceed without co-maker
      </Button>
    </Panel>
  )

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px] xl:grid-cols-[minmax(0,1fr)_400px]">
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold">{a.agreement_number}</h3>
          <Pill tone={done ? 'green' : isDraft ? 'slate' : 'amber'}>{done ? 'Fully signed' : isDraft ? 'Read it with the borrower, then sign' : 'Awaiting signatures'}</Pill>
          <span className="text-xs text-muted-foreground">Loan {loan.loan_number} · {a.page_count ?? '—'} pages</span>
        </div>
        <PdfViewer url={pdf.data} fileName={`${a.agreement_number}.pdf`} height="74vh" />
      </div>

      <div className="space-y-4">
        <LoanSummary loan={lv} borrowerName={borrowerName} netRelease={loan.net_release} deducted={loan.renewal_deduction} settlement={loan.settlement} />

        {isDraft && withoutCoMaker}

        {!done && next === 'borrower' && (
          can('agreements.generate')
            ? <SignBox key="borrower" title="Borrower signature" signerName={borrowerName} agreementNumber={a.agreement_number}
                consent={`I, ${borrowerName}, have reviewed loan agreement ${a.agreement_number}, including the loan amount, interest, total repayment${toNumber(loan.renewal_deduction) > 0 ? ', the deduction of my previous loan balance' : ''} and the payment schedule, and I sign it electronically. My electronic signature has the same legal effect as a handwritten signature (R.A. 8792).`}
                sign={sign('borrower')}
                onSigned={refresh} hint="Sign in person: hand the device to the borrower to review the agreement and sign with a finger or stylus."
                onLink={() => openLink('borrower')} />
            : <Panel title="Borrower signature"><p className="text-sm text-muted-foreground">Your role cannot collect signatures.</p></Panel>
        )}

        {!done && next === 'co_maker' && (
          can('agreements.generate')
            ? <SignBox key="co_maker" title="Co-maker signature" signerName={coMakerName} agreementNumber={a.agreement_number}
                consent={`I, ${coMakerName || 'the co-maker'}, have reviewed loan agreement ${a.agreement_number} of ${borrowerName}, including the loan amount, interest, total repayment and the payment schedule, and I sign it electronically as co-maker. My electronic signature has the same legal effect as a handwritten signature (R.A. 8792).`}
                sign={sign('co_maker')}
                onSigned={refresh} hint="Sign in person: hand the device to the co-maker to review the agreement and sign with a finger or stylus."
                onSkip={onWithoutCoMaker} skipping={busy} onLink={() => openLink('co_maker')} />
            : <Panel title="Co-maker signature"><p className="text-sm text-muted-foreground">Your role cannot collect signatures.</p></Panel>
        )}

        {!done && next === 'lender' && (
          can('agreements.sign_lender')
            ? <SignBox key="lender" title="Lender signature" signerName={access?.full_name ?? ''} agreementNumber={a.agreement_number}
                consent={`I have reviewed agreement ${a.agreement_number} and agree to sign it electronically on behalf of the lender (R.A. 8792).`}
                sign={sign('lender')}
                onSigned={refresh} />
            : (
              <Panel title="Lender signature">
                <p className="text-sm text-muted-foreground">A user with lender-signing rights signs the agreement from the loan page.</p>
                {isDraft && (
                  <Button className="mt-3 h-12 w-full text-base" disabled={busy || confirm.isPending} onClick={() => confirm.mutate()}>
                    {confirm.isPending ? <Spinner /> : <ClipboardCheck />} Send for the lender's signature
                  </Button>
                )}
              </Panel>
            )
        )}

        {!done && !isDraft && !next && othersPending.length > 0 && (
          <Panel title="Witness signatures">
            <p className="text-sm text-muted-foreground">Witness signatures are collected from the loan's Agreement tab.</p>
          </Panel>
        )}

        {done && (
          <Panel title="Agreement signed">
            <div className="space-y-3">
              <p className="flex items-center gap-2 text-sm text-green-700"><CheckCircle2 className="size-5" /> Everyone has signed. It is saved to the borrower's loan record.</p>
              <Button className="h-12 w-full text-base" onClick={onRelease}>Continue to release <ArrowRight /></Button>
            </div>
          </Panel>
        )}

        {onPrevious && <Button variant="outline" className="h-11 w-full" disabled={busy || confirm.isPending} onClick={onPrevious}><ArrowLeft /> Change the loan details</Button>}
      </div>
      {linkFor && lv && (
        <SigningLinkDialog agreement={a} loan={lv} role={linkFor} coMaker={guarantors.data?.at(-1) ?? null}
          onClose={() => { setLinkFor(null); refresh() }} />
      )}
    </div>
  )
}

/** The figures to read out to the borrower before signing. */
function LoanSummary({ loan, borrowerName, netRelease, deducted, settlement }: {
  loan?: LoanView; borrowerName: string; netRelease: Money; deducted: Money
  /** what the deducted balance is made of (renewals) */
  settlement?: SimplifiedLoanResult['settlement']
}) {
  const parts = settlement?.principal != null && Math.abs(toNumber(settlement.total) - toNumber(deducted)) < 0.005 ? settlement : null
  const ca = loan?.loan_type === 'cash_advance'
  const rows: [string, string][] = loan ? [
    ['Loan amount', peso(loan.principal)],
    ...(toNumber(deducted) > 0 && parts ? [
      ['Previous loan: remaining principal', peso(parts.principal)], ['Previous loan: outstanding interest', peso(parts.interest)],
      ...(toNumber(parts.charges) > 0 ? [['Previous loan: charges & penalties', peso(parts.charges)]] : []),
    ] as [string, string][] : []),
    ...(toNumber(deducted) > 0 ? [['Settlement balance deducted', `− ${peso(deducted)}`] as [string, string]] : []),
    [ca ? 'One payment' : paymentLabel(loan.repayment_frequency), ca ? peso(loan.total_repayment) : `${peso(loan.installment_amount)} × ${loan.installment_count}`],
    [ca ? 'Collection date' : 'First payment', fmtDate(loan.first_due_date)],
    ...(ca ? [] : [['Total to pay back', peso(loan.total_repayment)] as [string, string]]),
  ] : []
  return (
    <section className="overflow-hidden rounded-xl border bg-card shadow-card">
      <div className="bg-[#142B4A] px-4 py-3 text-white">
        <p className="truncate text-sm text-white/80">{borrowerName || loan?.borrower_name} receives</p>
        <p className="tabular text-3xl font-semibold">{peso(netRelease)}</p>
      </div>
      <dl className="divide-y text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-start justify-between gap-3 px-4 py-2.5"><dt className="text-muted-foreground">{k}</dt><dd className="tabular shrink-0 whitespace-nowrap text-right font-medium">{v}</dd></div>
        ))}
      </dl>
    </section>
  )
}

// ---------------------------------------------------------------------------
/** Last step: hand over the money, then print the receipt. */
function ReleaseStep({ quote, borrowerName, onAgreement }: {
  /** the saved application: what is deducted is only written on the loan when it is released */
  quote: SimplifiedLoanResult
  borrowerName: string
  onAgreement: () => void
}) {
  const loanId = quote.id
  const qc = useQueryClient()
  const navigate = useNavigate()
  const { can } = useAuth()
  const q = useQuery({ queryKey: ['loan', loanId], queryFn: () => loansService.get(loanId) })
  const [released, setReleased] = useState(false)
  const [approveOpen, setApproveOpen] = useState(false)
  const refresh = () => {
    for (const key of ['loan', 'loans', 'dashboard', 'borrower', 'simplified', 'collections']) void qc.invalidateQueries({ queryKey: [key] })
  }
  const loan = q.data
  if (q.error) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />
  // just signed: the loan's new status is on its way
  if (!loan || (q.isFetching && loan.status.startsWith('awaiting_'))) return <PageLoader />
  const openLoan = () => navigate(`/loans/${loanId}`)
  const isReleased = released || ['active', 'defaulted', 'completed'].includes(loan.status)
  const waiting = (title: string, text: string, action?: React.ReactNode) => (
    <Panel title={title}><div className="space-y-3"><p className="text-sm text-muted-foreground">{text}</p>{action}
      <Button variant="outline" className="h-11 w-full" onClick={openLoan}>Open loan {loan.loan_number} <ArrowRight /></Button></div></Panel>
  )
  return (
    <div className="grid gap-5 *:min-w-0 md:grid-cols-2">
      <div className="space-y-4">
        <LoanSummary loan={loan} borrowerName={borrowerName} settlement={quote.settlement} deducted={isReleased ? loan.renewal_deduction : quote.renewal_deduction}
          netRelease={isReleased ? toNumber(loan.net_proceeds) - toNumber(loan.renewal_deduction) : quote.net_release} />
        <Button variant="outline" className="h-11 w-full" onClick={onAgreement}><FileSignature /> View the signed agreement</Button>
      </div>
      {isReleased ? (
        <Panel title="Loan released" description="Print the receipt for the borrower. It can be printed again later from the loan's page.">
          <ReleaseReceiptCard loanId={loanId} onClose={openLoan} />
        </Panel>
      ) : loan.status === 'ready_for_release' ? (
        can('loans.release')
          ? <Panel title="Release the loan" description="Hand the money to the borrower, then tap Release. The payment schedule starts."><ReleaseForm loan={loan} hideAmount onReleased={() => { setReleased(true); refresh() }} /></Panel>
          : waiting('Ready for release', 'The loan is approved and signed. A user with release rights gives the money to the borrower.')
      ) : loan.status === 'fully_signed' ? (
        waiting('Waiting for approval', can('loans.approve') ? 'Everyone has signed. Approve the loan to release it.' : 'Everyone has signed. A user with approval rights approves the loan, then it can be released.',
          can('loans.approve') && <Button className="h-12 w-full text-base" onClick={() => setApproveOpen(true)}><ClipboardCheck /> Approve the loan</Button>)
      ) : waiting('Not signed yet', 'The agreement must be signed by everyone before the money is released.',
        <Button className="h-12 w-full text-base" onClick={onAgreement}><PenLine /> Go to the signatures</Button>)}
      <ApproveDialog loan={loan} open={approveOpen} onOpenChange={setApproveOpen} onDone={refresh} />
    </div>
  )
}

function SignBox({ title, signerName, agreementNumber, consent, sign, onSigned, hint, onLink, onSkip, skipping }: {
  title: string
  /** offer the remote alternative: a secure signing link for the same party */
  onLink?: () => void
  /** co-maker only: leave the co-maker out of this loan */
  onSkip?: () => void
  skipping?: boolean
  signerName: string
  agreementNumber: string
  consent: string
  sign: (png: string) => Promise<unknown>
  onSigned: () => void
  hint?: string
}) {
  const pad = useRef<SignaturePadHandle>(null)
  const [empty, setEmpty] = useState(true)
  const [ok, setOk] = useState(false)
  const inFlight = useRef(false)
  const m = useMutation({
    mutationFn: async () => {
      if (inFlight.current) return
      inFlight.current = true
      try {
        const png = pad.current?.toPng()
        if (!png) throw new Error('Draw the signature first')
        return await sign(png)
      } finally { inFlight.current = false }
    },
    onSuccess: () => { toast.success(`${title} saved on ${agreementNumber}`); onSigned() },
    onError: (e) => toast.error(errorMessage(e)),
  })
  return (
    <Panel title={<span className="flex items-center gap-2"><PenLine className="size-4" /> {title}</span>} description={hint}>
      <div className="space-y-3">
        <p className="text-sm font-semibold">{signerName}</p>
        <SignaturePad ref={pad} onChange={setEmpty} title={`${title} — ${signerName}`} />
        <label className="flex items-start gap-2 text-xs">
          <Checkbox checked={ok} onCheckedChange={(c) => setOk(!!c)} className="mt-0.5" />
          <span>{consent}</span>
        </label>
        <Button className="h-12 w-full" disabled={empty || !ok || m.isPending || !signerName.trim()} onClick={() => m.mutate()}>
          {m.isPending ? <Spinner /> : <IdCard />} {m.isPending ? 'Saving the signature…' : 'Sign agreement'}
        </Button>
        {onSkip && (
          <Button variant="outline" className="h-12 w-full border-[#2563EB] text-[#2563EB]" disabled={m.isPending || skipping} onClick={onSkip}>
            {skipping ? <Spinner /> : <ArrowRight />} Proceed without co-maker
          </Button>
        )}
        <p className="flex items-center gap-1 text-[11px] text-muted-foreground"><CreditCard className="size-3" /> The signature, time and witnessing staff member are recorded in the audit trail.</p>
        {onLink && (
          <Button variant="outline" className="h-11 w-full" disabled={m.isPending} onClick={onLink}><Smartphone /> Send signing link instead</Button>
        )}
      </div>
    </Panel>
  )
}
