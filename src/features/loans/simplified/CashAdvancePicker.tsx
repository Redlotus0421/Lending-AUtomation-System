// "Who is taking a cash advance?" — the only question between the New loan popup and the cash advance
// form. Everything else is decided here: a borrower with open loans gets a separate loan (nothing is
// deducted), and a borrower who cannot take another one is told so before any form opens.
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight, Search, UserPlus, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { EmptyState, ErrorState, PageLoader, Spinner, useDebounced } from '@/components/common'
import { borrowersService } from '@/services/borrowers'
import { simplifiedService } from '@/services/simplified'
import { errorMessage } from '@/lib/errors'
import { initials, phMobile } from '@/lib/format'
import { LoanCountPills } from './shared'
import type { Borrower, SimplifiedBorrowerStatus } from '@/types/db'

const LIMIT = 50

/** Which kind of loan the cash advance is for this borrower, or why they cannot take one. */
export function cashAdvanceFor(s: SimplifiedBorrowerStatus): { mode: 'new' | 'additional' } | { blocked: string } {
  const name = s.borrower.full_name
  const cap = s.capacity
  if (s.borrower.status !== 'active') return { blocked: `${name} is not an active borrower.` }
  if (s.borrower.suspended) return { blocked: `${name} is suspended${s.borrower.suspension_reason ? ` (${s.borrower.suspension_reason})` : ''}. No cash advance can be given until the account is reactivated.` }
  if (cap && !cap.can_add) {
    return {
      blocked: cap.allow_multiple
        ? `${name} already has ${cap.count} open loans, the most your settings allow (${cap.max_active}). One must be paid first.`
        : `${name} still has an open loan, and your settings allow one loan per borrower.`,
    }
  }
  return { mode: s.open_loans.length ? 'additional' : 'new' }
}

export function CashAdvancePicker({ onPick, onBack, onRegister }: {
  onPick: (borrowerId: string, mode: 'new' | 'additional') => void
  onBack: () => void
  /** omitted when the user may not register borrowers */
  onRegister?: () => void
}) {
  const qc = useQueryClient()
  const [term, setTerm] = useState('')
  const debounced = useDebounced(term, 250)
  const results = useQuery({ queryKey: ['borrowers', 'search', debounced, LIMIT], queryFn: () => borrowersService.search(debounced, LIMIT), staleTime: 0 })
  const [checking, setChecking] = useState<string | null>(null)
  const [problem, setProblem] = useState<{ id: string; text: string } | null>(null)

  const choose = async (b: Borrower) => {
    if (checking) return
    setChecking(b.id)
    setProblem(null)
    try {
      const s = await qc.fetchQuery({ queryKey: ['simplified', 'borrower-status', b.id], queryFn: () => simplifiedService.borrowerStatus(b.id), staleTime: 0 })
      const r = cashAdvanceFor(s)
      if ('blocked' in r) setProblem({ id: b.id, text: r.blocked })
      else onPick(b.id, r.mode)
    } catch (e) {
      setProblem({ id: b.id, text: errorMessage(e) })
    } finally {
      setChecking(null)
    }
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Search name or mobile number" aria-label="Search borrower" className="h-12 pl-9 text-base" />
      </div>
      {results.isLoading ? <PageLoader /> : results.error ? <ErrorState error={results.error} onRetry={() => void results.refetch()} /> : !results.data?.length ? (
        <EmptyState icon={<Users />} title="No borrower found" description={term.trim() ? 'Check the spelling, or register the person first.' : 'Register a borrower first.'} />
      ) : (
        <ul className="max-h-[50dvh] divide-y overflow-y-auto rounded-lg border">
          {results.data.map((b) => (
            <li key={b.id}>
              <button type="button" onClick={() => void choose(b)} disabled={!!checking}
                className="flex w-full items-center gap-3 px-3 py-3 text-left hover:bg-blue-50 focus-visible:bg-blue-50 focus-visible:outline-none">
                <span className="grid size-10 shrink-0 place-items-center rounded-full bg-slate-100 text-sm font-semibold text-slate-700">{initials(b.full_name)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-base font-medium">{b.full_name}</span>
                  <span className="block truncate text-xs text-muted-foreground">{phMobile(b.mobile_number)}{b.employer_name ? ` · ${b.employer_name}` : ''}</span>
                  <LoanCountPills loans={b.loans} suspended={!!b.suspended_at} />
                </span>
                {checking === b.id ? <Spinner className="size-5" /> : <ArrowRight className="size-5 shrink-0 text-[#2563EB]" />}
              </button>
              {problem?.id === b.id && <p role="alert" className="bg-amber-50 px-3 py-2 text-sm text-amber-900">{problem.text}</p>}
            </li>
          ))}
        </ul>
      )}
      {results.data?.length === LIMIT && <p className="text-xs text-muted-foreground">Showing the first {LIMIT}. Type a name to find others.</p>}
      <div className="flex flex-wrap justify-between gap-2">
        <Button type="button" variant="outline" className="h-11" onClick={onBack}><ArrowLeft /> Back</Button>
        {onRegister && <Button type="button" variant="ghost" className="h-11" onClick={onRegister}><UserPlus /> Not on the list? Register</Button>}
      </div>
    </div>
  )
}
