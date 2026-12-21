// The print popup, opened from every Print button: the Bluetooth printer of this device (connected
// automatically) or Print / Save as PDF through the browser's print dialog.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { Bluetooth, FileText, Printer } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/common'
import { errorMessage } from '@/lib/errors'
import { cn } from '@/lib/utils'
import type { PaperWidth, Slip } from '@/features/payments/receipt/model'
import { escposBytes, printReceipt, savedPaper, savePaper } from '@/features/payments/receipt/print'
import { bluetoothSupported, choosePrinter, printBytes, printerState, startPrinter, subscribePrinter, type PrinterState } from './printer'
import { pdfEscPos } from './raster'

/** Something to print: a thermal receipt, or a full document as PDF bytes (agreement, payment record, report). */
export type PrintJob = { title: string; receipt: Slip } | { title: string; pdf: () => Promise<Uint8Array> }

// ---------------------------------------------------------------------------
// the popup is opened from anywhere with openPrint(job), and shown by <PrintHost />
// ---------------------------------------------------------------------------
let current: PrintJob | null = null
const jobListeners = new Set<() => void>()
export function openPrint(job: PrintJob) { current = job; jobListeners.forEach((l) => l()) }
const closePrint = () => { current = null; jobListeners.forEach((l) => l()) }

/** Paper width shared by the popup and the receipt previews. */
let paper: PaperWidth = typeof localStorage !== 'undefined' ? savedPaper() : 58
const paperListeners = new Set<() => void>()
export function usePaper(): [PaperWidth, (w: PaperWidth) => void] {
  const w = useSyncExternalStore((l) => { paperListeners.add(l); return () => paperListeners.delete(l) }, () => paper)
  return [w, (n) => { paper = n; savePaper(n); paperListeners.forEach((l) => l()) }]
}

export const usePrinter = () => useSyncExternalStore(subscribePrinter, printerState)

/** Mounted once in the app shell; also reconnects the remembered printer when the app opens. */
export function PrintHost() {
  const job = useSyncExternalStore((l) => { jobListeners.add(l); return () => jobListeners.delete(l) }, () => current)
  useEffect(() => { void startPrinter() }, [])
  return job ? <PrintDialog job={job} onClose={closePrint} /> : null
}

/** Prints PDF bytes through the browser's print dialog (an invisible frame; a new tab if that is blocked). */
function printPdfBytes(bytes: Uint8Array, title: string) {
  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: 'application/pdf' }))
  const frame = document.createElement('iframe')
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0'
  frame.title = title
  frame.src = url
  frame.onload = () => {
    try {
      frame.contentWindow?.focus()
      frame.contentWindow?.print()
    } catch {
      window.open(url, '_blank')
    }
    setTimeout(() => { frame.remove(); URL.revokeObjectURL(url) }, 60_000)
  }
  document.body.appendChild(frame)
}

function statusLine(s: PrinterState): { dot: string; text: string } {
  switch (s.kind) {
    case 'connected': return { dot: 'bg-green-600', text: 'Connected — ready to print' }
    case 'connecting': return { dot: 'bg-amber-500', text: 'Connecting…' }
    case 'offline': return { dot: 'bg-slate-400', text: 'Not found. Turn the printer on — it connects by itself.' }
    case 'choose-again': return { dot: 'bg-amber-500', text: 'This browser asks you to choose the printer once per visit.' }
    case 'none': return { dot: 'bg-slate-400', text: 'No printer chosen yet.' }
    default: return { dot: 'bg-slate-400', text: 'Bluetooth printing works in Chrome or Edge on Android, Windows and Mac.' }
  }
}

function PrintDialog({ job, onClose }: { job: PrintJob; onClose: () => void }) {
  const [w, setW] = usePaper()
  const printer = usePrinter()
  const [busy, setBusy] = useState<null | 'bt' | 'pdf' | 'choose'>(null)
  const bt = bluetoothSupported()
  const name = 'name' in printer ? printer.name : null
  const line = statusLine(printer)

  const choose = async () => {
    setBusy('choose')
    try {
      const n = await choosePrinter()
      toast.success(`Connected to ${n}`)
    } catch (e) {
      // closing the browser's device list is not an error
      if ((e as { name?: string })?.name !== 'NotFoundError') toast.error(errorMessage(e))
    } finally { setBusy(null) }
  }
  const viaBluetooth = async () => {
    setBusy('bt')
    try {
      // the browser only lets the device list open from a tap: ask for the printer first when this visit has none
      if (printer.kind === 'none' || printer.kind === 'choose-again') await choosePrinter()
      const bytes = 'receipt' in job ? escposBytes(job.receipt, w) : await pdfEscPos(await job.pdf(), w)
      const n = await printBytes(bytes)
      toast.success(`Sent to ${n}`)
      onClose()
    } catch (e) {
      if ((e as { name?: string })?.name !== 'NotFoundError') toast.error(errorMessage(e, 'It could not be printed'))
    } finally { setBusy(null) }
  }
  const viaPdf = async () => {
    try {
      if ('receipt' in job) {
        printReceipt(job.receipt, w) // opens its window inside the tap
        onClose()
        return
      }
      setBusy('pdf')
      printPdfBytes(await job.pdf(), job.title)
      onClose()
    } catch (e) {
      toast.error(errorMessage(e, 'The print dialog could not be opened'))
    } finally { setBusy(null) }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Printer className="size-5" /> Print</DialogTitle>
          <DialogDescription>{job.title}</DialogDescription>
        </DialogHeader>

        {bt && (
          <div className="flex items-center gap-3 rounded-xl border bg-slate-50 p-3">
            <Printer className="size-5 shrink-0 text-[#142B4A]" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold">{name ?? 'Bluetooth printer'}</p>
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {printer.kind === 'connecting' ? <Spinner className="size-3" /> : <span className={cn('size-2 shrink-0 rounded-full', line.dot)} />}
                {line.text}
              </p>
            </div>
            <Button type="button" size="sm" variant="outline" className="h-9 bg-white" disabled={!!busy} onClick={() => void choose()}>
              {busy === 'choose' ? <Spinner /> : null}{printer.kind === 'none' ? 'Choose' : printer.kind === 'choose-again' ? 'Connect' : 'Change'}
            </Button>
          </div>
        )}

        <div className="flex items-center justify-between gap-3">
          <span className="text-xs font-medium text-muted-foreground">Paper width</span>
          <div role="radiogroup" aria-label="Paper width" className="inline-flex rounded-lg border bg-white p-0.5">
            {([58, 80] as const).map((x) => (
              <button key={x} type="button" role="radio" aria-checked={w === x} onClick={() => setW(x)}
                className={cn('h-9 rounded-md px-4 text-sm font-medium transition', w === x ? 'bg-[#142B4A] text-white' : 'text-slate-600 hover:bg-slate-100')}>
                {x} mm
              </button>
            ))}
          </div>
        </div>

        <div className="grid gap-2">
          {bt && (
            <Button type="button" className="h-12 text-base" disabled={!!busy} onClick={() => void viaBluetooth()}>
              {busy === 'bt' ? <Spinner /> : <Bluetooth />} {busy === 'bt' ? 'Printing…' : 'Print via Bluetooth'}
            </Button>
          )}
          <Button type="button" variant={bt ? 'outline' : 'default'} className="h-12 text-base" disabled={!!busy} onClick={() => void viaPdf()}>
            {busy === 'pdf' ? <Spinner /> : <FileText />} Print / Save as PDF
          </Button>
        </div>
        {'pdf' in job && bt && (
          <p className="text-xs text-muted-foreground">On a receipt printer the pages are shrunk to the roll width. For a full-size page, use Print / Save as PDF.</p>
        )}
        {!bt && (
          <p className="text-xs text-muted-foreground">Bluetooth printing works in Chrome or Edge on Android, Windows and Mac. Here, print through the print dialog (AirPrint or a printer app).</p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={!!busy} onClick={onClose}>Cancel</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
