import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ClipboardList, Pencil, PlusCircle, Trash2 } from 'lucide-react'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { simplifiedService } from '@/services/simplified'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  DataTable, EmptyState, ErrorState, LoanStatusBadge, PageHeader, Pagination, Panel, SearchInput, StatCard, useDebounced,
} from '@/components/common'
import { useAuth } from '@/features/auth/AuthProvider'
import { LOAN_PIPELINE, loansService } from '@/services/loans'
import { fmtDate, peso, timeAgo } from '@/lib/format'
import type { LoanStatus, LoanView } from '@/types/db'
import { useNewLoan } from './NewLoanChooser'
import { labelOf } from '@/lib/loanLabel'

const TABS: { value: string; label: string; statuses: LoanStatus[] }[] = [
  { value: 'pipeline', label: 'In progress', statuses: LOAN_PIPELINE },
  { value: 'review', label: 'Pending review', statuses: ['pending_review'] },
  { value: 'approved', label: 'Approved', statuses: ['approved'] },
  { value: 'signing', label: 'Awaiting signature', statuses: ['awaiting_borrower_signature', 'awaiting_lender_signature'] },
  { value: 'release', label: 'Ready for release', statuses: ['fully_signed', 'ready_for_release'] },
  { value: 'draft', label: 'Drafts', statuses: ['draft'] },
  { value: 'closed', label: 'Rejected / cancelled', statuses: ['rejected', 'cancelled'] },
]

export default function LoanApplicationsPage() {
  const [params, setParams] = useSearchParams()
  const tab = TABS.find((t) => t.value === params.get('tab')) ?? TABS[0]
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const term = useDebounced(search)
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { can } = useAuth()
  const [discarding, setDiscarding] = useState<LoanView | null>(null)
  /** unfinished applications: Simplified drafts resume in the wizard, Complete drafts in the edit form */
  const continueDraft = (l: LoanView) => navigate(l.lending_mode === 'simplified' ? `/loans/new?resume=${l.id}` : `/loans/${l.id}/edit`)
  const newLoan = useNewLoan()
  const q = useQuery({
    queryKey: ['loans', 'applications', tab.value, term, page],
    queryFn: () => loansService.list({ statuses: tab.statuses, search: term, page }),
    placeholderData: keepPreviousData,
  })
  const counts = useQuery({
    queryKey: ['loans', 'applications', 'counts'],
    queryFn: async () => {
      const r = await loansService.list({ statuses: LOAN_PIPELINE, pageSize: 500 })
      const c: Record<string, number> = {}
      r.rows.forEach((l) => (c[l.status] = (c[l.status] ?? 0) + 1))
      return c
    },
  })
  const c = counts.data ?? {}

  return (
    <div>
      <PageHeader title="Loan Applications" description="Applications move through review, approval and signing before funds are released."
        actions={can('loans.create') && <Button onClick={newLoan.open}><PlusCircle /> New loan</Button>} />
      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Pending review" value={c.pending_review ?? 0} tone="amber" onClick={() => setParams({ tab: 'review' })} />
        <StatCard label="Approved" value={c.approved ?? 0} tone="blue" onClick={() => setParams({ tab: 'approved' })} />
        <StatCard label="Awaiting signature" value={(c.awaiting_borrower_signature ?? 0) + (c.awaiting_lender_signature ?? 0)} tone="navy" onClick={() => setParams({ tab: 'signing' })} />
        <StatCard label="Ready for release" value={(c.ready_for_release ?? 0) + (c.fully_signed ?? 0)} tone="teal" onClick={() => setParams({ tab: 'release' })} />
      </div>
      {!!c.draft && tab.value !== 'draft' && (
        <button onClick={() => setParams({ tab: 'draft' })} className="mb-4 flex w-full items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-left text-sm text-amber-900 hover:bg-amber-100">
          <Pencil className="size-4" /> {c.draft} unfinished draft{c.draft === 1 ? '' : 's'} — continue or discard
        </button>
      )}
      <Panel bodyClassName="p-3 sm:p-4">
        <div className="mb-3 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="-mx-1 overflow-x-auto px-1">
            <Tabs value={tab.value} onValueChange={(v) => { setParams({ tab: v }); setPage(0) }}>
              <TabsList className="h-9">{TABS.map((t) => <TabsTrigger key={t.value} value={t.value}>{t.label}</TabsTrigger>)}</TabsList>
            </Tabs>
          </div>
          <SearchInput value={search} onChange={(v) => { setSearch(v); setPage(0) }} placeholder="Search loan #, borrower…" className="lg:w-72" />
        </div>
        {q.error ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : (
          <>
            <DataTable<LoanView>
              rows={q.data?.rows}
              loading={q.isLoading}
              rowKey={(l) => l.id}
              onRowClick={(l) => navigate(`/loans/${l.id}`)}
              empty={<EmptyState icon={<ClipboardList />} title="No applications here" description="Create a loan to start a new application." />}
              columns={[
                { key: 'no', header: 'Loan', cell: (l) => <div><p className="font-medium">{labelOf(l)}</p><p className="text-xs text-muted-foreground">{l.loan_number}</p></div>, mobile: 'title' },
                { key: 'b', header: 'Borrower', cell: (l) => l.borrower_name, mobile: 'subtitle' },
                { key: 'amt', header: 'Amount', align: 'right', cell: (l) => <span className="font-semibold">{peso(l.principal)}</span>, mobile: 'value' },
                { key: 'terms', header: 'Terms', cell: (l) => <span className="text-xs text-muted-foreground">{l.calc_summary?.duration_label} · {l.interest_method} · {peso(l.installment_amount)}/{l.repayment_frequency.replace('ly', '')}</span>, mobile: 'meta' },
                { key: 'officer', header: 'Officer', cell: (l) => l.loan_officer_name ?? '—' },
                { key: 'approved', header: 'Approved', cell: (l) => l.approved_at ? fmtDate(l.approved_at) : <span className="text-muted-foreground">—</span> },
                { key: 'created', header: 'Updated', cell: (l) => <span className="text-xs text-muted-foreground">{timeAgo(l.updated_at)}</span>, mobile: 'meta' },
                { key: 's', header: 'Status', cell: (l) => <LoanStatusBadge status={l.status} />, mobile: 'meta' },
                ...(tab.value === 'draft' || tab.value === 'pipeline' ? [{
                  key: 'act', header: '', align: 'right' as const, mobile: 'meta' as const,
                  cell: (l: LoanView) => l.status === 'draft' && can('loans.create') ? (
                    <span className="inline-flex gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <Button size="sm" variant="outline" onClick={() => continueDraft(l)}><Pencil /> Continue</Button>
                      {l.lending_mode === 'simplified' && <Button size="sm" variant="ghost" className="text-red-600 hover:text-red-700" onClick={() => setDiscarding(l)}><Trash2 /> Discard</Button>}
                    </span>
                  ) : null,
                }] : []),
              ]}
            />
            <Pagination page={page} pageSize={25} count={q.data?.count ?? 0} onPage={setPage} />
          </>
        )}
      </Panel>
      <ConfirmDialog open={!!discarding} onOpenChange={(o) => !o && setDiscarding(null)} title={`Discard draft ${discarding?.loan_number ?? ''}?`} destructive confirmLabel="Discard draft"
        description="The unfinished application is cancelled and kept for the audit trail. Nothing was signed or released."
        onConfirm={async () => {
          await simplifiedService.discard(discarding!.id)
          toast.success('Draft discarded')
          void qc.invalidateQueries({ queryKey: ['loans'] })
        }} />
    </div>
  )
}
