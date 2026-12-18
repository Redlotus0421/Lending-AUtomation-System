// Receipt preview with Print receipt / Close. The ONE receipt of the app: shown right after a payment is
// posted, and for every reprint (Records, the payment's page, a loan's payment history). It only reads
// the stored receipt, so printing any number of times never creates a payment or a receipt.
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Bluetooth, ChevronDown, Printer, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ErrorState, Spinner } from '@/components/common'
import { loansService } from '@/services/loans'
import { paymentsService } from '@/services/payments'
import { errorMessage } from '@/lib/errors'
import { cn } from '@/lib/utils'
import { buildCollectionReceiptModel, buildReceiptModel, paymentSlip, releaseSlip, type PaperWidth, type Slip } from './model'
import { receiptBodyHtml, RECEIPT_CSS } from './html'
import { bluetoothSupported, connectedPrinterName, printReceipt, printReceiptBluetooth, savedPaper, savePaper } from './print'

/** The slip of a payment's receipt; a payment collected with the borrower's other loans gets the one receipt for all of them. */
export function usePaymentSlip(paymentId: string, reprint = false) {
  const q = useQuery({ queryKey: ['payments', 'receipt', paymentId], queryFn: () => paymentsService.receipt(paymentId), enabled: !!paymentId })
  const slip = useMemo(() => {
    if (!q.data) return null
    const c = q.data.collection
    return paymentSlip(c ? buildCollectionReceiptModel(c.data, { voided: c.voided, reprint }) : buildReceiptModel(q.data.data, { isVoid: q.data.is_void, reprint }))
  }, [q.data, reprint])
  return { slip, loading: q.isLoading, error: q.error, refetch: () => void q.refetch() }
}

/** `onClose` adds a Close button (inside a dialog); leave it out when the card sits on a page. */
export function ReceiptCard({ paymentId, reprint = false, onClose, className }: {
  paymentId: string
  reprint?: boolean
  onClose?: () => void
  className?: string
}) {
  const r = usePaymentSlip(paymentId, reprint)
  return <SlipCard slip={r.slip} loading={r.loading} error={r.error} onRetry={r.refetch} onClose={onClose} className={className}
    empty="No receipt was issued for this payment." />
}

/** Reprint of a payment's receipt in a dialog; reads the stored receipt, creates nothing. */
export function ReceiptReprintDialog({ paymentId, description, onClose }: { paymentId: string | null; description?: string; onClose: () => void }) {
  return (
    <Dialog open={!!paymentId} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Reprint receipt</DialogTitle>
          <DialogDescription>{description ?? 'The receipt as it was issued.'}</DialogDescription>
        </DialogHeader>
        {paymentId && <ReceiptCard paymentId={paymentId} reprint onClose={onClose} />}
      </DialogContent>
    </Dialog>
  )
}

/** The receipt for the money released to the borrower when a loan (new, renewal, cash advance) is released. */
export function ReleaseReceiptCard({ loanId, reprint = false, onClose, className }: {
  loanId: string
  reprint?: boolean
  onClose: () => void
  className?: string
}) {
  const q = useQuery({ queryKey: ['loan', loanId, 'release-receipt'], queryFn: () => loansService.releaseReceipt(loanId), staleTime: Infinity })
  const slip = useMemo(() => (q.data ? releaseSlip(q.data.data, { reprint }) : null), [q.data, reprint])
  return <SlipCard slip={slip} loading={q.isLoading} error={q.error} onRetry={() => void q.refetch()} onClose={onClose} className={className}
    empty="No release receipt is available for this loan." />
}

/** Preview of a receipt with the paper width and the print buttons. */
function SlipCard({ slip: model, loading, error, onRetry, onClose, className, empty }: {
  slip: Slip | null
  loading: boolean
  error: unknown
  onRetry: () => void
  onClose?: () => void
  className?: string
  empty: string
}) {
  const [paper, setPaper] = useState<PaperWidth>(savedPaper)
  const [btBusy, setBtBusy] = useState(false)
  const bt = bluetoothSupported()

  const choosePaper = (w: PaperWidth) => { setPaper(w); savePaper(w) }
  const systemPrint = () => {
    if (!model) return
    try { printReceipt(model, paper) } catch (e) { toast.error(errorMessage(e)) }
  }
  const bluetoothPrint = async (choose: boolean) => {
    if (!model) return
    setBtBusy(true)
    try {
      const name = await printReceiptBluetooth(model, paper, choose)
      toast.success(`Sent to ${name}`)
    } catch (e) {
      // closing the device picker is not an error
      if ((e as { name?: string })?.name !== 'NotFoundError') toast.error(errorMessage(e, 'The receipt could not be printed'))
    } finally {
      setBtBusy(false)
    }
  }
  const connected = connectedPrinterName()

  return (
    <div className={cn('space-y-4', className)}>
      <style>{RECEIPT_CSS}</style>
      <div className="max-h-[52dvh] overflow-y-auto rounded-xl bg-slate-100 p-3 sm:p-4">
        {loading ? <div className="grid place-items-center py-16"><Spinner /></div>
          : error ? <ErrorState error={error} onRetry={onRetry} />
          : !model ? <p className="py-10 text-center text-sm text-muted-foreground">{empty}</p>
          : (
            <div className={cn('mx-auto bg-white px-3 py-4 text-[11.5px] shadow-sm ring-1 ring-black/5 transition-[width]', paper === 58 ? 'w-[250px]' : 'w-[340px]')}
              // receiptBodyHtml escapes every value it inserts
              dangerouslySetInnerHTML={{ __html: receiptBodyHtml(model) }} />
          )}
      </div>

      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-medium text-muted-foreground">Paper width</span>
        <div role="radiogroup" aria-label="Paper width" className="inline-flex rounded-lg border bg-white p-0.5">
          {([58, 80] as const).map((w) => (
            <button key={w} type="button" role="radio" aria-checked={paper === w} onClick={() => choosePaper(w)}
              className={cn('h-9 rounded-md px-4 text-sm font-medium transition', paper === w ? 'bg-[#142B4A] text-white' : 'text-slate-600 hover:bg-slate-100')}>
              {w} mm
            </button>
          ))}
        </div>
      </div>

      <div className={cn('grid gap-2', onClose && 'grid-cols-2')}>
        {onClose && <Button variant="outline" className="h-12 text-base" onClick={onClose}>Close</Button>}
        {bt ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button className="h-12 text-base" disabled={!model || btBusy}>
                {btBusy ? <Spinner /> : <Printer />} Print receipt <ChevronDown className="opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel className="text-xs text-muted-foreground">Print to</DropdownMenuLabel>
              <DropdownMenuItem onClick={() => void bluetoothPrint(false)}>
                <Bluetooth /> {connected ? connected : 'Bluetooth thermal printer'}
              </DropdownMenuItem>
              {connected && <DropdownMenuItem onClick={() => void bluetoothPrint(true)}><RefreshCw /> Choose another printer</DropdownMenuItem>}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={systemPrint}><Printer /> System print dialog</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Button className="h-12 text-base" disabled={!model} onClick={systemPrint}><Printer /> Print receipt</Button>
        )}
      </div>
      {!bt && (
        <p className="text-center text-[11px] text-muted-foreground">
          Prints through your device's print dialog (AirPrint or a thermal-printer app). Direct Bluetooth printing works in Chrome on Android, Windows and Mac.
        </p>
      )}
    </div>
  )
}
