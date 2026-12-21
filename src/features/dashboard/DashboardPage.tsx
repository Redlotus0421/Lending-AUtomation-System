import { useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle, ArrowRight, Banknote, CalendarClock, CalendarDays, ClipboardList, Coins, HandCoins,
  Landmark, PauseCircle, PiggyBank, RefreshCw, TrendingUp, Wallet,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CardGroup, EmptyState, ErrorState, PageHeader, Panel, StatCard } from '@/components/common'
import { Skeleton } from '@/components/ui/skeleton'
import { useAuth } from '@/features/auth/AuthProvider'
import { reportsService } from '@/services/payments'
import { fmtDate, num, peso, titleCase, toNumber } from '@/lib/format'
import { exportCsv, exportPdfReport, exportXlsxSheets, type ExportColumn } from '@/lib/export'
import { cn } from '@/lib/utils'
import { DateRangeFilter, ExportMenu, makeRange, type DateRange } from '@/features/reports/shared'
import { AgingChart, ComponentsChart, PerformanceChart, ReleasesChart, type AgingPoint, type MonthPoint } from './charts'

type Dashboard = {
  range: { from: string; to: string; today: string }
  financial: {
    capital_released: number; capital_released_all_time: number; loans_released?: number; migrated_loans?: number; outstanding_principal: number
    remaining_receivables: number; interest_expected_remaining: number; interest_expected_contract: number
  }
  collections: { total: number; principal: number; interest: number; charges: number; penalties: number; income?: number; count: number }
  collected_today?: { amount: number; count: number }
  renewals_settled?: { total: number; count: number }
  expected?: { today: number; today_loans: number; next_7_days: number; next_7_days_loans: number; rest_of_month: number; month_end: string }
  overdue: { amount: number; loans: number; borrowers?: number; installments: number }
  suspended?: { borrowers: number; loans: number; outstanding: number; outstanding_principal: number; overdue: number }
  operational: {
    borrowers: number; borrowers_with_loans?: number; suspended_borrowers?: number; active_loans: number; defaulted_loans?: number
    pending_applications: number; awaiting_signature: number; ready_for_release: number; due_today: number; due_today_amount: number
  }
  monthly: MonthPoint[]
  portfolio_aging: AgingPoint[]
  upcoming_payments: { installment_id: string; loan_id: string; loan_number: string; loan_label?: string; borrower_name: string; installment_no: number; due_date: string; amount: number }[]
  recent_collections: { payment_id: string; payment_number: string; loan_id: string; loan_number: string; loan_label?: string; borrower_name: string; amount: number; payment_date: string; method: string; created_at: string }[]
  overdue_borrowers: { loan_id: string; loan_number: string; loan_label?: string; borrower_id: string; borrower_name: string; mobile_number: string; overdue_amount: number; days_overdue: number }[]
}

const MONTH_COLUMNS: ExportColumn[] = [
  { key: 'label', label: 'Month' },
  { key: 'loans_released', label: 'Loans released', type: 'number', total: true },
  { key: 'released', label: 'Principal released', type: 'money', total: true },
  { key: 'collected', label: 'Total collected', type: 'money', total: true },
  { key: 'principal_collected', label: 'Principal collected', type: 'money', total: true },
  { key: 'interest_collected', label: 'Interest collected', type: 'money', total: true },
  { key: 'other_collected', label: 'Charges & penalties collected', type: 'money', total: true },
  { key: 'scheduled_due', label: 'Scheduled due', type: 'money', total: true },
  { key: 'paid_on_due', label: 'Paid toward scheduled', type: 'money', total: true },
]

const SUMMARY_COLUMNS: ExportColumn[] = [
  { key: 'group', label: 'Group' },
  { key: 'metric', label: 'Metric' },
  { key: 'value', label: 'Value' },
  { key: 'basis', label: 'Basis' },
]

/** Income = interest + charges + penalties actually received (what the business earned, not the capital coming back). */
const incomeOf = (d: Dashboard) => toNumber(d.collections.income ?? toNumber(d.collections.interest) + toNumber(d.collections.charges) + toNumber(d.collections.penalties))

function summaryRows(d: Dashboard) {
  const p = `${fmtDate(d.range.from)} – ${fmtDate(d.range.to)}`
  const e = d.expected
  const rows = [
    { group: 'To collect', metric: 'Due today', value: peso(e?.today ?? d.operational.due_today_amount), basis: 'Today' },
    { group: 'To collect', metric: 'Overdue', value: `${peso(d.overdue.amount)} (${d.overdue.loans} loans)`, basis: 'As of today' },
    { group: 'To collect', metric: 'Due in the next 7 days', value: peso(e?.next_7_days ?? 0), basis: 'Next 7 days' },
    { group: 'To collect', metric: 'Due for the rest of the month', value: peso(e?.rest_of_month ?? 0), basis: e ? `Until ${fmtDate(e.month_end)}` : '' },
    { group: 'To collect', metric: 'Collected today', value: `${peso(d.collected_today?.amount ?? 0)} (${d.collected_today?.count ?? 0} payments)`, basis: 'Today' },
    { group: 'Money in and out', metric: 'Collected', value: `${peso(d.collections.total)} (${d.collections.count} payments)`, basis: p },
    { group: 'Money in and out', metric: 'Principal returned', value: peso(d.collections.principal), basis: p },
    { group: 'Money in and out', metric: 'Income received (interest, charges, penalties)', value: peso(incomeOf(d)), basis: p },
    { group: 'Money in and out', metric: 'Released to borrowers', value: peso(d.financial.capital_released), basis: p },
    { group: 'Portfolio', metric: 'Still owed to you', value: peso(d.financial.remaining_receivables), basis: 'As of today' },
    { group: 'Portfolio', metric: 'Unpaid principal', value: peso(d.financial.outstanding_principal), basis: 'As of today' },
    { group: 'Portfolio', metric: 'Interest still to come', value: peso(d.financial.interest_expected_remaining), basis: 'As of today' },
    { group: 'Portfolio', metric: 'Active loans', value: num(d.operational.active_loans), basis: 'As of today' },
  ]
  if (d.suspended?.borrowers) {
    rows.push({ group: 'Suspended borrowers (not in the figures above)', metric: `${d.suspended.borrowers} borrowers, ${d.suspended.loans} loans`, value: peso(d.suspended.outstanding), basis: 'As of today' })
  }
  return rows
}

export default function DashboardPage() {
  const navigate = useNavigate()
  const { access, organization, can } = useAuth()
  const [range, setRange] = useState<DateRange>(() => makeRange('this_month'))
  const q = useQuery({
    queryKey: ['dashboard', range.from, range.to],
    queryFn: () => reportsService.dashboard(range.from, range.to) as Promise<Dashboard>,
  })
  const d = q.data
  // the trend charts always cover the last 12 months, whatever period the cards show
  const trendRange = makeRange('last_12')
  const sameRange = trendRange.from === range.from && trendRange.to === range.to
  const trendQ = useQuery({
    queryKey: ['dashboard', trendRange.from, trendRange.to],
    queryFn: () => reportsService.dashboard(trendRange.from, trendRange.to) as Promise<Dashboard>,
    enabled: !sameRange,
  })
  const trend = (sameRange ? d : trendQ.data) ?? d
  const firstName = (access?.full_name ?? '').split(' ')[0]
  const periodLabel = `${fmtDate(range.from)} – ${fmtDate(range.to)}`
  const fileBase = `dashboard-${range.from}-to-${range.to}`

  return (
    <div className="space-y-5">
      <PageHeader
        title={firstName ? `Good day, ${firstName}` : 'Dashboard'}
        description={`Collections and lending for ${organization?.name ?? 'your organization'} · amounts in PHP`}
        actions={
          <>
            <DateRangeFilter value={range} onChange={setRange} presets={['this_month', 'last_3', 'last_6', 'last_12', 'ytd', 'custom']} />
            <Button variant="outline" size="icon" className="size-10 bg-white" onClick={() => void q.refetch()} disabled={q.isFetching} aria-label="Refresh">
              <RefreshCw className={cn(q.isFetching && 'animate-spin')} />
            </Button>
            <ExportMenu
              disabled={!d}
              onPdf={() => d && exportPdfReport(fileBase, {
                title: 'Lending dashboard summary',
                subtitle: periodLabel,
                organization: organization?.legal_name || organization?.name,
                sections: [
                  { title: 'Key figures', columns: SUMMARY_COLUMNS, rows: summaryRows(d), note: 'Suspended borrowers are left out of the collection and portfolio figures; what they owe is shown on its own line and is not written off.' },
                  { title: 'Monthly series', columns: MONTH_COLUMNS, rows: d.monthly },
                ],
                orientation: 'landscape',
              })}
              onXlsx={() => d && exportXlsxSheets(fileBase, [
                { name: 'Summary', columns: SUMMARY_COLUMNS, rows: summaryRows(d) },
                { name: 'Monthly', columns: MONTH_COLUMNS, rows: d.monthly },
              ])}
              onCsv={() => d && exportCsv(fileBase, MONTH_COLUMNS, d.monthly)}
            />
          </>
        }
      />

      {q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !d ? (
        <DashboardSkeleton />
      ) : (
        <>
          {/* what to collect, from today on */}
          <CardGroup title="To collect" note={`as of ${fmtDate(d.range.today)}`} className="grid-cols-2 md:grid-cols-4">
            <TaskCard label="Due today" value={peso(d.expected?.today ?? d.operational.due_today_amount)}
              sub={`${num(d.expected?.today_loans ?? d.operational.due_today)} loan${(d.expected?.today_loans ?? d.operational.due_today) === 1 ? '' : 's'}`} icon={<CalendarClock />} to="/due" tone="amber" />
            <TaskCard label="Overdue" value={peso(d.overdue.amount)}
              sub={`${num(d.overdue.loans)} loan${d.overdue.loans === 1 ? '' : 's'}${d.overdue.borrowers ? ` · ${num(d.overdue.borrowers)} borrower${d.overdue.borrowers === 1 ? '' : 's'}` : ''}`} icon={<AlertTriangle />} to="/overdue" tone="red" />
            <TaskCard label="Next 7 days" value={peso(d.expected?.next_7_days ?? 0)}
              sub={d.expected ? `${peso(d.expected.rest_of_month, { compact: d.expected.rest_of_month >= 1_000_000 })} due by ${fmtDate(d.expected.month_end)}` : undefined} icon={<CalendarDays />} to="/due" />
            <TaskCard label="Collected today" value={peso(d.collected_today?.amount ?? 0)}
              sub={`${num(d.collected_today?.count ?? 0)} payment${d.collected_today?.count === 1 ? '' : 's'}`} icon={<Wallet />} to="/payments" tone="green" />
          </CardGroup>

          {/* cash in and out in the chosen period */}
          <CardGroup title="Money in and out" note={periodLabel} className="grid-cols-2 lg:grid-cols-3">
            <StatCard label="Collected" value={peso(d.collections.total)} icon={<Wallet />} tone="green"
              hint={`${d.collections.count} payment${d.collections.count === 1 ? '' : 's'} · ${peso(d.collections.principal, { compact: true })} principal back${d.renewals_settled?.count ? ` · plus ${peso(d.renewals_settled.total, { compact: true })} settled by renewal` : ''}`}
              onClick={can('payments.view') ? () => navigate('/payments') : undefined} />
            <StatCard label="Income received" value={peso(incomeOf(d))} icon={<TrendingUp />} tone="teal"
              hint={`Interest ${peso(d.collections.interest, { compact: true })} · charges & penalties ${peso(toNumber(d.collections.charges) + toNumber(d.collections.penalties), { compact: true })}`} />
            <StatCard label="Released" value={peso(d.financial.capital_released)} icon={<HandCoins />} tone="blue" className="col-span-2 lg:col-span-1"
              hint={<>{d.financial.loans_released != null ? `${num(d.financial.loans_released)} loan${d.financial.loans_released === 1 ? '' : 's'} · ` : ''}{peso(d.financial.capital_released_all_time, { compact: true })} all time</>} />
          </CardGroup>

          {/* the running loans of active (not suspended) borrowers */}
          <CardGroup title="Portfolio" note={`as of ${fmtDate(d.range.today)}${d.suspended?.borrowers ? ' · suspended borrowers not included' : ''}`} className="grid-cols-2 md:grid-cols-4">
            <StatCard label="Still owed to you" value={peso(d.financial.remaining_receivables)} icon={<PiggyBank />} tone="navy" hint="Principal, interest, charges, penalties" />
            <StatCard label="Unpaid principal" value={peso(d.financial.outstanding_principal)} icon={<Landmark />} tone="navy" hint="Capital still out" />
            <StatCard label="Interest still to come" value={peso(d.financial.interest_expected_remaining)} icon={<TrendingUp />} tone="teal" hint="Not yet paid on running loans" />
            <StatCard label="Active loans" value={num(d.operational.active_loans)} icon={<Banknote />} tone="blue"
              hint={d.operational.borrowers_with_loans != null ? `${num(d.operational.borrowers_with_loans)} borrower${d.operational.borrowers_with_loans === 1 ? '' : 's'} paying` : undefined}
              onClick={can('loans.view') ? () => navigate('/loans') : undefined} />
          </CardGroup>

          {!!d.suspended?.borrowers && (
            <Link to="/borrowers?status=suspended" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 transition hover:bg-amber-100">
              <span className="flex items-center gap-3">
                <span className="grid size-9 place-items-center rounded-lg bg-amber-100 text-amber-700"><PauseCircle className="size-5" /></span>
                <span>
                  <span className="block text-sm font-semibold text-amber-950">Suspended borrowers: {num(d.suspended.borrowers)}</span>
                  <span className="block text-xs text-amber-900">{num(d.suspended.loans)} loan{d.suspended.loans === 1 ? '' : 's'} · not in the figures above · still owed in full</span>
                </span>
              </span>
              <span className="text-right">
                <span className="tabular block text-lg font-semibold text-amber-950">{peso(d.suspended.outstanding)}</span>
                {toNumber(d.suspended.overdue) > 0 && <span className="tabular block text-xs text-red-700">{peso(d.suspended.overdue)} overdue</span>}
              </span>
            </Link>
          )}

          {d.operational.pending_applications + d.operational.awaiting_signature + d.operational.ready_for_release > 0 && can('loans.view') && (
            <Link to="/applications" className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-xl border bg-card px-4 py-3 text-sm shadow-card transition hover:border-blue-200">
              <span className="flex items-center gap-2 font-medium"><ClipboardList className="size-4 text-[#142B4A]" /> Loans in progress</span>
              <span>{num(d.operational.pending_applications)} to finish</span>
              <span>{num(d.operational.awaiting_signature)} to sign</span>
              <span>{num(d.operational.ready_for_release)} to release</span>
              <ArrowRight className="ml-auto size-4 text-blue-600" />
            </Link>
          )}

          {/* who to follow up, what is coming, what came in */}
          <section className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
            <Panel title="Overdue borrowers" description="Largest overdue balances"
              actions={can('payments.view') && <ViewAll to="/overdue" />} bodyClassName="p-0 sm:p-0">
              <MiniList empty="No overdue accounts — great job!" rows={d.overdue_borrowers.map((r) => ({
                key: r.loan_id,
                to: `/loans/${r.loan_id}`,
                title: r.borrower_name,
                sub: `${r.loan_label ?? r.loan_number} · ${r.days_overdue} day${r.days_overdue === 1 ? '' : 's'} overdue`,
                value: peso(r.overdue_amount),
                valueClass: 'text-red-600',
              }))} />
            </Panel>
            <Panel title="Upcoming payments" description="Next 7 days" actions={can('payments.view') && <ViewAll to="/due" />} bodyClassName="p-0 sm:p-0">
              <MiniList empty="Nothing due in the next 7 days." rows={d.upcoming_payments.map((r) => ({
                key: r.installment_id, to: `/loans/${r.loan_id}`, title: r.borrower_name,
                sub: `${r.loan_label ?? r.loan_number} · #${r.installment_no} · due ${fmtDate(r.due_date)}`, value: peso(r.amount),
              }))} />
            </Panel>
            <Panel title="Recent collections" actions={can('payments.view') && <ViewAll to="/payments" />} bodyClassName="p-0 sm:p-0">
              <MiniList empty="No payments recorded yet." rows={d.recent_collections.map((r) => ({
                key: r.payment_id, to: `/payments/${r.payment_id}`, title: r.borrower_name,
                sub: `${r.loan_label ?? r.loan_number} · ${titleCase(r.method)} · ${fmtDate(r.payment_date)}`, value: peso(r.amount), valueClass: 'text-green-700',
              }))} />
            </Panel>
          </section>

          {/* trends: the last 12 months */}
          <section className="grid items-start gap-4 lg:grid-cols-2">
            <Panel title="Collections per month" description="Principal returned and income received · last 12 months">
              {trend!.monthly.some((m) => m.collected > 0) ? <ComponentsChart data={trend!.monthly} /> : <ChartEmpty text="No payments were collected in the last 12 months." />}
            </Panel>
            <Panel title="Loans released per month" description="Principal released · last 12 months">
              {trend!.monthly.some((m) => m.released > 0) ? <ReleasesChart data={trend!.monthly} /> : <ChartEmpty text="No loans were released in the last 12 months." />}
            </Panel>
            <Panel title="Payment performance" description={<PerformanceSummary data={trend!.monthly} />}>
              {trend!.monthly.some((m) => m.scheduled_due > 0) ? <PerformanceChart data={trend!.monthly} /> : <ChartEmpty text="No installments were scheduled in the last 12 months." />}
            </Panel>
            <Panel title="Unpaid principal by lateness" description="Portfolio at risk (active borrowers)">
              {d.portfolio_aging.length ? (
                <>
                  <AgingChart data={d.portfolio_aging} />
                  <PortfolioAtRisk data={d.portfolio_aging} />
                </>
              ) : <ChartEmpty text="No open loans yet." />}
            </Panel>
          </section>

          <p className="text-center text-[11px] text-muted-foreground">
            Money in and out covers {periodLabel}; charts cover the last 12 months; balances and amounts to collect are as of {fmtDate(d.range.today, 'long')} (Asia/Manila).
          </p>
        </>
      )}
    </div>
  )
}

function TaskCard({ label, value, sub, icon, to, tone = 'slate', className }: {
  label: string; value: string; sub?: string; icon: ReactNode; to: string; tone?: 'slate' | 'amber' | 'red' | 'green'; className?: string
}) {
  const tones = { slate: 'text-[#142B4A] bg-[#142B4A]/8', amber: 'text-amber-700 bg-amber-50', red: 'text-red-600 bg-red-50', green: 'text-green-700 bg-green-50' }
  return (
    <Link to={to} className={cn('@container flex min-w-0 flex-col rounded-xl border bg-card p-3 shadow-card transition hover:border-blue-200 hover:shadow-md sm:p-4', className)}>
      <span className={cn('grid size-8 place-items-center rounded-lg [&_svg]:size-4', tones[tone])}>{icon}</span>
      <span className="tabular mt-2 whitespace-nowrap text-[clamp(0.95rem,11.5cqi,1.35rem)] font-semibold leading-tight text-[#0f1b2d]">{value}</span>
      <span className="text-sm font-medium">{label}</span>
      {sub && <span className="text-xs text-muted-foreground">{sub}</span>}
    </Link>
  )
}

function ViewAll({ to }: { to: string }) {
  return (
    <Button asChild variant="ghost" size="sm" className="h-7 text-xs text-blue-600">
      <Link to={to}>View all <ArrowRight className="size-3" /></Link>
    </Button>
  )
}

type MiniRow = { key: string; to: string; title: string; sub: string; value: ReactNode; valueClass?: string; badge?: ReactNode }

function MiniList({ rows, empty }: { rows: MiniRow[]; empty: string }) {
  if (!rows.length) return <EmptyState className="py-8" title={empty} />
  return (
    <ul className="divide-y">
      {rows.map((r) => (
        <li key={r.key}>
          <Link to={r.to} className="flex items-center justify-between gap-3 px-4 py-3 transition hover:bg-muted/50 sm:px-5">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{r.title}</p>
              <p className="truncate text-xs text-muted-foreground">{r.sub}</p>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1">
              <span className={cn('tabular text-sm font-semibold', r.valueClass)}>{r.value}</span>
              {r.badge}
            </div>
          </Link>
        </li>
      ))}
    </ul>
  )
}

function ChartEmpty({ text }: { text: string }) {
  return (
    <div className="grid h-[220px] place-items-center rounded-lg border border-dashed text-center text-sm text-muted-foreground">
      <div>
        <Coins className="mx-auto mb-2 size-5 opacity-60" />
        {text}
      </div>
    </div>
  )
}

function PerformanceSummary({ data }: { data: MonthPoint[] }) {
  const due = data.reduce((a, m) => a + Number(m.scheduled_due), 0)
  const paid = data.reduce((a, m) => a + Number(m.paid_on_due), 0)
  return (
    <span>
      Scheduled installments vs amounts paid toward them
      {due > 0 && <> · <b className="text-foreground">{((paid / due) * 100).toFixed(1)}%</b> collection rate</>}
    </span>
  )
}

function PortfolioAtRisk({ data }: { data: AgingPoint[] }) {
  const total = data.reduce((a, b) => a + Number(b.outstanding_principal), 0)
  const atRisk = data.filter((b) => b.bucket !== 'Current').reduce((a, b) => a + Number(b.outstanding_principal), 0)
  const par30 = data.filter((b) => !['Current', '1–30 days'].includes(b.bucket)).reduce((a, b) => a + Number(b.outstanding_principal), 0)
  const pct = (v: number) => (total > 0 ? `${((v / total) * 100).toFixed(1)}%` : '0%')
  return (
    <div className="mt-3 grid grid-cols-3 gap-2 rounded-lg bg-slate-50 p-3 text-center">
      <div><p className="text-[11px] text-muted-foreground">Portfolio</p><p className="tabular text-sm font-semibold">{peso(total, { compact: true })}</p></div>
      <div><p className="text-[11px] text-muted-foreground">PAR 1+</p><p className="tabular text-sm font-semibold text-amber-700">{pct(atRisk)}</p></div>
      <div><p className="text-[11px] text-muted-foreground">PAR 30+</p><p className="tabular text-sm font-semibold text-red-600">{pct(par30)}</p></div>
    </div>
  )
}

function DashboardSkeleton() {
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-28 rounded-xl" />)}</div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{Array.from({ length: 8 }).map((_, i) => <Skeleton key={i} className="h-28 rounded-xl" />)}</div>
      <div className="grid gap-4 md:grid-cols-2">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-72 rounded-xl" />)}</div>
    </div>
  )
}
