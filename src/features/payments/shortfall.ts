// When the money withdrawn from the borrower's ATM is not enough for the payment that is due: how it is
// shared between the loans, and what happens to the part left unpaid. The server computes the real
// penalty (lf_penalty_increment); this only explains it before the payment is posted.
import { addDays, format, parseISO } from 'date-fns'
import { fmtDate, peso, toNumber, trimNumber } from '@/lib/format'
import type { Money } from '@/types/db'

export type PenaltyTerms = { penalty_enabled: boolean; penalty_type: string | null; penalty_rate: Money; penalty_grace_days: number }

const cents = (v: number) => Math.round(v * 100)

/**
 * Shares one withdrawal between what is due on each item, the oldest due date first (in the given order
 * when the dates are equal). Nothing gets more than its due; with enough money everything is paid in full.
 */
export function shareWithdrawal(withdrawn: number, items: { id: string; due: number; date: string | null }[]): Record<string, number> {
  let left = Math.max(0, cents(withdrawn))
  const out: Record<string, number> = {}
  const order = items.map((x, i) => ({ ...x, i })).sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.i - b.i)
  for (const x of order) {
    const take = Math.min(left, Math.max(0, cents(x.due)))
    out[x.id] = take / 100
    left -= take
  }
  return out
}

/** What stays unpaid after paying `amount` on these installments: the total, and the oldest date it belongs to. */
export function unpaidAfter(amount: number, items: { id: string; due: number; date: string }[], firstId?: string): { short: number; date: string | null } {
  // the engine pays the chosen installment first, then the oldest
  const order = [...items].sort((a, b) => Number(b.id === firstId) - Number(a.id === firstId) || a.date.localeCompare(b.date))
  let left = cents(amount)
  let short = 0
  let date: string | null = null
  for (const x of order) {
    const take = Math.min(left, cents(x.due))
    left -= take
    const rest = cents(x.due) - take
    if (rest > 0) {
      short += rest
      if (!date || x.date < date) date = x.date
    }
  }
  return { short: short / 100, date }
}

/** Plain-language rule for the part left unpaid on the payment due on `due`, as of the payment date. */
export function penaltyNote(short: number, due: string, terms: PenaltyTerms, asOf: string): string {
  const rate = toNumber(terms.penalty_rate)
  if (!terms.penalty_enabled || !terms.penalty_type || rate <= 0) return 'No late penalty is set for this loan, so nothing is added to it.'
  const lastFreeDay = format(addDays(parseISO(due), terms.penalty_grace_days ?? 0), 'yyyy-MM-dd')
  const late = asOf > lastFreeDay
  const pct = `${trimNumber(rate, 4)}%`
  if (terms.penalty_type === 'fixed' || terms.penalty_type === 'percent_once') {
    if (late) return 'The one-time late penalty is already included.'
    const what = terms.penalty_type === 'fixed' ? peso(rate) : `${pct} (about ${peso(short * rate / 100)})`
    return `If it is not paid by ${fmtDate(lastFreeDay)}, a one-time late penalty of ${what} is added.`
  }
  const per = terms.penalty_type === 'percent_daily' ? 'day' : 'month'
  const what = `${pct} per ${per} (about ${peso(short * rate / 100)} a ${per})`
  return late
    ? `A late penalty of ${what} is added to it until it is paid.`
    : `If it is not paid by ${fmtDate(lastFreeDay)}, a late penalty of ${what} is added until it is paid.`
}
