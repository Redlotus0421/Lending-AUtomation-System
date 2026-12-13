// "New loan" entry point shared by the header, the mobile bottom bar and list pages. In Simplified
// Lending it opens a popup to pick New loan, Reloan / Renew or Cash advance (which then asks only who
// is taking it) before the wizard opens; in Complete
// Lending it goes straight to the loan wizard.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useAuth } from '@/features/auth/AuthProvider'
import type { TransactionType } from '@/services/simplified'
import { CashAdvancePicker } from './simplified/CashAdvancePicker'
import { TransactionOptions } from './simplified/TransactionOptions'

type Ctx = {
  /** Start a new loan: popup in Simplified Lending, the wizard otherwise. */
  open: () => void
  /** Open the popup at "Who is taking a cash advance?"; null when the business does not offer them. */
  openCashAdvance: (() => void) | null
}
const NewLoanContext = createContext<Ctx | null>(null)

export function NewLoanChooserProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate()
  const { organization, settings, can } = useAuth()
  const [show, setShow] = useState<'options' | 'cash_advance' | null>(null)
  const simplified = organization?.lending_mode === 'simplified'
  const cashAdvance = simplified && settings?.simplified?.cash_advance_enabled === true

  const open = useCallback(() => {
    if (simplified) setShow('options')
    else navigate('/loans/new')
  }, [simplified, navigate])

  const openCashAdvance = useCallback(() => setShow('cash_advance'), [])

  const start = (query: string) => {
    setShow(null)
    // n: every pick is a new address, so /loans/new restarts with fresh state even when it is already open
    navigate(`/loans/new?${query}&n=${Date.now().toString(36)}`)
  }
  const pick = (t: TransactionType) => start(`type=${t}`)

  const canRegister = can('borrowers.create') && can('borrowers.view_sensitive')
  const value = useMemo(() => ({ open, openCashAdvance: cashAdvance ? openCashAdvance : null }), [open, openCashAdvance, cashAdvance])

  return (
    <NewLoanContext.Provider value={value}>
      {children}
      <Dialog open={!!show} onOpenChange={(o) => { if (!o) setShow(null) }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{show === 'cash_advance' ? 'Cash advance' : 'Create a loan'}</DialogTitle>
            <DialogDescription>{show === 'cash_advance' ? 'Tap the person who is taking the cash advance.' : 'Choose the type of transaction.'}</DialogDescription>
          </DialogHeader>
          {show === 'cash_advance' ? (
            <CashAdvancePicker onBack={() => setShow('options')}
              onPick={(id, mode) => start(`type=renewal&borrower=${id}&ca=${mode}`)}
              onRegister={canRegister ? () => start('type=new&ca=new') : undefined} />
          ) : (
            <TransactionOptions compact onPick={pick} onCashAdvance={cashAdvance ? openCashAdvance : undefined}
              disabled={canRegister ? undefined : { new: 'Needs permission to register borrowers and handle identity documents.' }} />
          )}
        </DialogContent>
      </Dialog>
    </NewLoanContext.Provider>
  )
}

export function useNewLoan(): Ctx {
  const ctx = useContext(NewLoanContext)
  const navigate = useNavigate()
  return ctx ?? { open: () => navigate('/loans/new'), openCashAdvance: null }
}
