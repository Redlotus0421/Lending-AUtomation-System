import type { ReactNode } from 'react'
import { ArrowDownRight } from 'lucide-react'
import { peso, toNumber } from '@/lib/format'
import { cn } from '@/lib/utils'
import { Pill } from '@/components/common'
import type { Frequency, LoanType, Money, RenewalQuote } from '@/types/db'

/** "Monthly payment", "Weekly payment", … */
export function paymentLabel(freq: Frequency | string | undefined) {
  return freq === 'semimonthly' ? 'Semi-monthly payment' : freq === 'weekly' ? 'Weekly payment' : freq === 'daily' ? 'Daily payment' : 'Monthly payment'
}

export function termUnit(freq: Frequency | string | undefined, n = 2) {
  const one = freq === 'semimonthly' ? 'payment' : freq === 'weekly' ? 'week' : freq === 'daily' ? 'day' : 'month'
  return n === 1 ? one : `${one}s`
}

/** Line-by-line computation of the amount actually handed to the borrower. */
export function NetReleaseTable({ principal, deductedCharges, previousBalance, previousLabel, netRelease, className, footnote }: {
  principal: Money
  deductedCharges: Money
  previousBalance: Money
  previousLabel?: ReactNode
  netRelease: Money
  className?: string
  footnote?: ReactNode
}) {
  const rows: [ReactNode, Money, boolean?][] = [['New loan principal', principal]]
  if (toNumber(deductedCharges) > 0) rows.push(['Less: fees & charges deducted', deductedCharges, true])
  if (toNumber(previousBalance) > 0) rows.push([previousLabel ?? 'Less: renewed loan balance', previousBalance, true])
  return (
    <div className={cn('overflow-hidden rounded-xl border', className)}>
      <table className="w-full text-sm">
        <tbody className="divide-y">
          {rows.map(([label, amount, minus], i) => (
            <tr key={i}>
              <td className="px-4 py-2.5 text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">{minus && <ArrowDownRight className="size-3.5 text-red-500" />}{label}</span>
              </td>
              <td className={cn('tabular px-4 py-2.5 text-right font-medium', minus && 'text-red-600')}>{minus ? '− ' : ''}{peso(amount)}</td>
            </tr>
          ))}
          <tr className="bg-[#142B4A] text-white">
            <td className="px-4 py-3 font-semibold">Net amount released</td>
            <td className="tabular px-4 py-3 text-right text-lg font-semibold">{peso(netRelease)}</td>
          </tr>
        </tbody>
      </table>
      {footnote && <p className="border-t bg-slate-50 px-4 py-2 text-xs text-muted-foreground">{footnote}</p>}
    </div>
  )
}

const INTEREST_NOTE = {
  contract: 'Flat: the interest is fixed for the whole loan, so all that is unpaid is included.',
  earned: 'Diminishing: only interest due or earned up to today. Future interest is not charged.',
}
export const interestNote = (basis: 'contract' | 'earned' | undefined) => INTEREST_NOTE[basis ?? 'earned']

/** What a renewal deducts for the previous loan(s), and what is left for the borrower, or missing. */
export function RenewalBreakdown({ quote, principal, fees, netRelease }: {
  quote: RenewalQuote
  principal: Money
  /** fees and charges deducted from the new loan */
  fees: Money
  netRelease: Money
}) {
  const bases = new Set(quote.loans.map((l) => l.interest_basis))
  const short = Math.max(0, -toNumber(netRelease))
  const line = (label: ReactNode, value: string, o: { bold?: boolean; minus?: boolean } = {}) => (
    <div className={cn('flex items-start justify-between gap-3 px-4 py-2.5', o.bold && 'bg-slate-50 font-semibold')}>
      <dt className={cn(!o.bold && 'text-muted-foreground')}>{label}</dt>
      <dd className={cn('tabular shrink-0 whitespace-nowrap text-right', !o.bold && 'font-medium', o.minus && 'text-red-600')}>{value}</dd>
    </div>
  )
  return (
    <div className="overflow-hidden rounded-xl border text-sm">
      <dl className="divide-y">
        {line('Remaining principal', peso(quote.principal ?? quote.loans.reduce((t, l) => t + toNumber(l.payoff_principal), 0)))}
        {line(<>Outstanding interest{bases.size === 1 && <span className="block text-xs">{interestNote([...bases][0])}</span>}</>,
          peso(quote.interest ?? quote.loans.reduce((t, l) => t + toNumber(l.payoff_interest), 0)))}
        {toNumber(quote.charges) > 0 && line('Unpaid charges', peso(quote.charges))}
        {toNumber(quote.penalties) > 0 && line('Late penalties', peso(quote.penalties))}
        {line(`Total settlement balance${quote.loans.length ? ` (${quote.loans.map((l) => l.loan_label || l.loan_number).join(', ')})` : ''}`, peso(quote.total), { bold: true })}
        {line('New loan amount', peso(principal))}
        {toNumber(fees) > 0 && line('Less: fees & charges deducted', `− ${peso(fees)}`, { minus: true })}
        {line('Less: settlement balance', `− ${peso(quote.total)}`, { minus: true })}
      </dl>
      <div className={cn('flex items-center justify-between gap-3 px-4 py-3 text-white', short > 0 ? 'bg-red-600' : 'bg-[#142B4A]')}>
        <span className="font-semibold">{short > 0 ? 'Shortfall' : 'Net amount released'}</span>
        <span className="tabular text-lg font-semibold">{peso(short > 0 ? short : netRelease)}</span>
      </div>
      <p className={cn('border-t px-4 py-2 text-xs', short > 0 ? 'bg-red-50 text-red-700' : 'bg-slate-50 text-muted-foreground')}>
        {short > 0
          ? `The new loan does not cover the previous balance. ${toNumber(fees) > 0 ? 'Increase the loan amount' : `Enter at least ${peso(toNumber(principal) + short)}`}, or record a payment on the previous loan first.`
          : toNumber(netRelease) === 0
            ? 'The new loan covers the previous balance exactly. No cash is released.'
            : 'The previous loan is settled in full when this loan is released.'}
      </p>
    </div>
  )
}

/** "2 Regular Loans" / "1 CA": what a borrower in a list already has running. Nothing when they have none. */
export function LoanCountPills({ loans, suspended, className }: { loans?: { loan_type: LoanType }[]; suspended?: boolean; className?: string }) {
  const ca = loans?.filter((l) => l.loan_type === 'cash_advance').length ?? 0
  const regular = (loans?.length ?? 0) - ca
  if (!ca && !regular && !suspended) return null
  return (
    <span className={cn('mt-1 flex flex-wrap gap-1', className)}>
      {suspended && <Pill tone="red" dot={false}>Suspended — no new loans</Pill>}
      {regular > 0 && <Pill tone="blue" dot={false}>{regular} Regular Loan{regular === 1 ? '' : 's'}</Pill>}
      {ca > 0 && <Pill tone="amber" dot={false}>{ca} CA</Pill>}
    </span>
  )
}
