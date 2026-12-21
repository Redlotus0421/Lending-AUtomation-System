import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Camera, Eye, FileText, ImageUp, RefreshCw, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

/** The preview address of a picked file (revoked when it changes). */
function useFileUrl(file: File | null | undefined) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!file || !file.type.startsWith('image/')) return setUrl(null)
    const u = URL.createObjectURL(file)
    setUrl(u)
    return () => URL.revokeObjectURL(u)
  }, [file])
  return url
}

/**
 * One side of a card (ID or ATM, front or back): a large preview, and buttons to take the photo with the
 * camera, choose a saved photo (or PDF), retake or replace it, and view it full size. A picked file replaces
 * the saved one only when the form is saved.
 */
export function PhotoSlot({
  label, file, savedUrl, savedName, onFile, onRemove, required, optional, error, hint, accept = 'image/*,application/pdf', className,
}: {
  label: string
  /** picked here, not yet saved */
  file?: File | null
  /** already saved on the borrower record */
  savedUrl?: string | null
  /** shown for a saved PDF */
  savedName?: string | null
  onFile: (f: File) => void
  /** clears a picked file (the saved one, if any, stays) */
  onRemove?: () => void
  required?: boolean
  optional?: boolean
  error?: string
  hint?: ReactNode
  accept?: string
  className?: string
}) {
  const camera = useRef<HTMLInputElement>(null)
  const chooser = useRef<HTMLInputElement>(null)
  const [viewing, setViewing] = useState(false)
  const pickedUrl = useFileUrl(file)
  const isPdf = file ? file.type === 'application/pdf' : !!savedName?.toLowerCase().endsWith('.pdf')
  const url = file ? pickedUrl : savedUrl
  const has = !!file || !!savedUrl || !!savedName
  const take = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    if (f) onFile(f)
    e.target.value = ''
  }

  return (
    <div className={cn('min-w-0', className)}>
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <p className="text-sm font-medium">{label}{required && <span className="text-red-500"> *</span>}</p>
        {optional && <span className="text-xs text-muted-foreground">Optional</span>}
      </div>
      <div className={cn('overflow-hidden rounded-xl border-2 bg-slate-50', has ? 'border-slate-200' : 'border-dashed border-slate-300', error && 'border-red-300')}>
        {has ? (
          <button type="button" onClick={() => (url || isPdf) && setViewing(true)} className="relative block w-full" aria-label={`View ${label}`}>
            {url && !isPdf ? (
              <img src={url} alt={label} className="aspect-[1.6] w-full object-cover" />
            ) : (
              <span className="grid aspect-[1.6] w-full place-items-center text-xs text-muted-foreground">
                <span className="flex flex-col items-center gap-1"><FileText className="size-6" />{file?.name ?? savedName ?? 'PDF'}</span>
              </span>
            )}
            {file && <span className="absolute left-2 top-2 rounded bg-blue-600 px-1.5 py-0.5 text-[11px] font-medium text-white">New · not saved yet</span>}
            {(url || isPdf) && <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded bg-black/60 px-1.5 py-0.5 text-[11px] text-white"><Eye className="size-3" /> View</span>}
          </button>
        ) : (
          <div className="grid aspect-[1.6] w-full place-items-center p-3">
            <div className="flex flex-wrap justify-center gap-2">
              <Button type="button" variant="outline" className="h-11 bg-white" onClick={() => camera.current?.click()}><Camera /> Take photo</Button>
              <Button type="button" variant="ghost" className="h-11" onClick={() => chooser.current?.click()}><ImageUp /> Upload</Button>
            </div>
          </div>
        )}
      </div>
      {has && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <Button type="button" variant="outline" size="sm" className="h-9" onClick={() => camera.current?.click()}><RefreshCw /> Retake</Button>
          <Button type="button" variant="outline" size="sm" className="h-9" onClick={() => chooser.current?.click()}><ImageUp /> Replace</Button>
          {file && onRemove && <Button type="button" variant="ghost" size="sm" className="h-9 text-red-600" onClick={onRemove}><Trash2 /> Remove</Button>}
        </div>
      )}
      {error ? <p className="mt-1 text-xs text-red-600">{error}</p> : hint ? <p className="mt-1 text-xs text-muted-foreground">{hint}</p> : null}
      {/* the camera opens straight away on phones; the other input offers the gallery and files */}
      <input ref={camera} type="file" accept="image/*" capture="environment" className="hidden" onChange={take} />
      <input ref={chooser} type="file" accept={accept} className="hidden" onChange={take} />

      <Dialog open={viewing} onOpenChange={setViewing}>
        <DialogContent className="max-w-3xl">
          <DialogHeader><DialogTitle>{label}</DialogTitle></DialogHeader>
          {url && !isPdf ? (
            <img src={url} alt={label} className="max-h-[75dvh] w-full rounded-lg object-contain" />
          ) : url ? (
            <a href={url} target="_blank" rel="noreferrer" className="text-sm text-blue-700 underline">Open the PDF</a>
          ) : (
            <p className="text-sm text-muted-foreground">The PDF opens once it is saved.</p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="h-11" onClick={() => { setViewing(false); camera.current?.click() }}><RefreshCw /> Retake</Button>
            <Button type="button" variant="outline" className="h-11" onClick={() => { setViewing(false); chooser.current?.click() }}><ImageUp /> Replace</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
