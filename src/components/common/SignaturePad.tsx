import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import SignaturePadLib, { type PointGroup } from 'signature_pad'
import { ArrowLeft, Check, Eraser, Maximize2, RotateCw, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { fitStrokes } from './signatureFit'

export type SignaturePadHandle = {
  isEmpty: () => boolean
  clear: () => void
  /** Transparent, trimmed, high-resolution PNG data URL */
  toPng: () => string | null
}

const PEN = { penColor: '#0b1f44', velocityFilterWeight: 0.6, backgroundColor: 'rgba(0,0,0,0)' }

/** Size a canvas to its box at the screen's pixel density (at least 2x, so the PNG stays sharp). */
function fitCanvas(canvas: HTMLCanvasElement) {
  const ratio = Math.max(window.devicePixelRatio || 1, 2)
  canvas.width = canvas.offsetWidth * ratio
  canvas.height = canvas.offsetHeight * ratio
  canvas.getContext('2d')!.scale(ratio, ratio)
}

/** Large touch-friendly signature canvas (finger, mouse or stylus), with a full-screen mode for easier signing. */
export const SignaturePad = forwardRef<SignaturePadHandle, { className?: string; onChange?: (empty: boolean) => void; height?: number; title?: string }>(
  function SignaturePad({ className, onChange, height = 220, title = 'Signature' }, ref) {
    const canvasRef = useRef<HTMLCanvasElement>(null)
    const padRef = useRef<SignaturePadLib | null>(null)
    const [empty, setEmpty] = useState(true)
    const [expanded, setExpanded] = useState(false)

    const notify = useCallback(() => {
      const e = padRef.current?.isEmpty() ?? true
      setEmpty(e)
      onChange?.(e)
    }, [onChange])

    const resize = useCallback(() => {
      const canvas = canvasRef.current
      const pad = padRef.current
      if (!canvas || !pad) return
      const data = pad.toData()
      fitCanvas(canvas)
      pad.clear()
      if (data.length) pad.fromData(data)
    }, [])

    useEffect(() => {
      const canvas = canvasRef.current!
      const pad = new SignaturePadLib(canvas, { ...PEN, minWidth: 1.1, maxWidth: 3.2 })
      padRef.current = pad
      pad.addEventListener('endStroke', notify)
      resize()
      window.addEventListener('resize', resize)
      return () => {
        window.removeEventListener('resize', resize)
        pad.removeEventListener('endStroke', notify)
        pad.off()
      }
    }, [notify, resize])

    const undo = () => {
      const pad = padRef.current
      if (!pad) return
      const data = pad.toData()
      data.pop()
      pad.fromData(data)
      notify()
    }
    const clear = () => {
      padRef.current?.clear()
      notify()
    }
    /** the full-screen pad was saved: its signature replaces the one here */
    const takeExpanded = (data: PointGroup[]) => {
      const canvas = canvasRef.current
      const pad = padRef.current
      if (!canvas || !pad) return
      pad.clear()
      if (data.length) pad.fromData(fitStrokes(data, canvas.offsetWidth, canvas.offsetHeight, 0.08))
      notify()
    }

    useImperativeHandle(ref, () => ({
      isEmpty: () => padRef.current?.isEmpty() ?? true,
      clear,
      toPng: () => {
        const canvas = canvasRef.current
        const pad = padRef.current
        if (!canvas || !pad || pad.isEmpty()) return null
        // trim transparent borders so the signature fills the PDF field
        const ctx = canvas.getContext('2d')!
        const { width, height: h } = canvas
        const img = ctx.getImageData(0, 0, width, h).data
        let minX = width, minY = h, maxX = 0, maxY = 0
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < width; x++) {
            if (img[(y * width + x) * 4 + 3] > 8) {
              if (x < minX) minX = x
              if (y < minY) minY = y
              if (x > maxX) maxX = x
              if (y > maxY) maxY = y
            }
          }
        }
        const pad2 = 12
        minX = Math.max(0, minX - pad2); minY = Math.max(0, minY - pad2)
        maxX = Math.min(width - 1, maxX + pad2); maxY = Math.min(h - 1, maxY + pad2)
        const out = document.createElement('canvas')
        out.width = maxX - minX + 1
        out.height = maxY - minY + 1
        out.getContext('2d')!.drawImage(canvas, minX, minY, out.width, out.height, 0, 0, out.width, out.height)
        return out.toDataURL('image/png')
      },
    }))

    return (
      <div className={cn('space-y-2', className)}>
        <div className="relative rounded-xl border-2 border-dashed border-slate-300 bg-white">
          <canvas ref={canvasRef} className="block w-full touch-none rounded-xl" style={{ height }} aria-label="Signature area" />
          <div className="pointer-events-none absolute inset-x-6 bottom-12 border-b border-slate-300" />
          <span className="pointer-events-none absolute bottom-4 left-6 text-xs text-slate-400">✕ Sign above the line</span>
          {empty && (
            <span className="pointer-events-none absolute inset-0 grid place-items-center text-sm text-slate-400">Draw your signature here</span>
          )}
          <Button type="button" variant="secondary" size="sm" className="absolute right-2 top-2 h-9 bg-white/90 shadow-sm ring-1 ring-slate-200"
            onClick={() => setExpanded(true)} aria-label="Expand signature">
            <Maximize2 /> Expand
          </Button>
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="h-11 flex-1" onClick={undo} disabled={empty}><Undo2 /> Undo</Button>
          <Button type="button" variant="outline" className="h-11 flex-1" onClick={clear} disabled={empty}><Eraser /> Clear</Button>
        </div>
        {expanded && (
          <ExpandedSignature title={title} initial={padRef.current?.toData() ?? []}
            onBack={() => setExpanded(false)} onSave={(data) => { takeExpanded(data); setExpanded(false) }} />
        )}
      </div>
    )
  },
)

/**
 * Full-screen signing area. Save and Back both return with the signature drawn here (Back with an empty area leaves
 * the signature below as it was; Save with an empty area clears it). The signature already drawn is shown here to
 * continue or redo.
 */
function ExpandedSignature({ title, initial, onBack, onSave }: {
  title: string
  initial: PointGroup[]
  onBack: () => void
  onSave: (data: PointGroup[]) => void
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const padRef = useRef<SignaturePadLib | null>(null)
  const [empty, setEmpty] = useState(!initial.length)
  const [portrait, setPortrait] = useState(() => window.innerHeight > window.innerWidth && window.innerWidth < 768)

  useEffect(() => {
    let pad: SignaturePadLib | null = null
    let frame = 0
    const notify = () => setEmpty(pad?.isEmpty() ?? true)
    const layout = (data: PointGroup[]) => {
      const canvas = canvasRef.current
      if (!canvas || !pad) return
      fitCanvas(canvas)
      pad.clear()
      if (data.length) pad.fromData(fitStrokes(data, canvas.offsetWidth, canvas.offsetHeight))
      notify()
    }
    // wait for the dialog to have its full size before sizing the canvas
    frame = requestAnimationFrame(() => {
      const canvas = canvasRef.current
      if (!canvas) return
      pad = new SignaturePadLib(canvas, { ...PEN, minWidth: 1.6, maxWidth: 4.6 })
      padRef.current = pad
      pad.addEventListener('endStroke', notify)
      layout(initial)
    })
    const onResize = () => {
      setPortrait(window.innerHeight > window.innerWidth && window.innerWidth < 768)
      if (pad) layout(pad.toData())
    }
    window.addEventListener('resize', onResize)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', onResize)
      pad?.removeEventListener('endStroke', notify)
      pad?.off()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const clear = () => { padRef.current?.clear(); setEmpty(true) }
  /** going back keeps what was drawn here; with nothing drawn, the signature below stays */
  const back = () => {
    const data = padRef.current?.toData() ?? []
    if (data.length) onSave(data)
    else onBack()
  }
  const undo = () => {
    const pad = padRef.current
    if (!pad) return
    const data = pad.toData()
    data.pop()
    pad.fromData(data)
    setEmpty(pad.isEmpty())
  }

  return (
    <Dialog open onOpenChange={(o) => !o && back()}>
      <DialogContent showCloseButton={false} onInteractOutside={(e) => e.preventDefault()}
        className="top-0 left-0 flex h-[100dvh] w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-0 p-0 sm:max-w-none">
        <div className="flex items-center gap-2 border-b px-3 py-2 sm:px-4">
          <Button type="button" variant="ghost" className="h-11" onClick={back}><ArrowLeft /> Back</Button>
          <div className="min-w-0 flex-1 text-center">
            <DialogTitle className="truncate text-base">{title}</DialogTitle>
            <DialogDescription className="text-xs">Sign in the large area. Save or Back both keep the signature.</DialogDescription>
          </div>
          <span className="w-[84px]" />
        </div>
        {portrait && (
          <p className="flex items-center justify-center gap-1.5 bg-blue-50 px-3 py-1.5 text-xs text-blue-900"><RotateCw className="size-3.5" /> Turn the phone sideways for more room</p>
        )}
        <div ref={boxRef} className="relative min-h-0 flex-1 p-3 sm:p-5">
          <div className="relative h-full rounded-xl border-2 border-dashed border-slate-300 bg-white">
            <canvas ref={canvasRef} className="block h-full w-full touch-none rounded-xl" aria-label="Large signature area" />
            <div className="pointer-events-none absolute inset-x-8 bottom-[22%] border-b-2 border-slate-300" />
            <span className="pointer-events-none absolute bottom-[calc(22%-1.75rem)] left-8 text-sm text-slate-400">✕ Sign above the line</span>
            {empty && <span className="pointer-events-none absolute inset-0 grid place-items-center text-base text-slate-400">Draw the signature here</span>}
          </div>
        </div>
        <div className="flex gap-2 border-t p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
          <Button type="button" variant="outline" className="h-12 flex-1" onClick={undo} disabled={empty}><Undo2 /> Undo</Button>
          <Button type="button" variant="outline" className="h-12 flex-1" onClick={clear} disabled={empty}><Eraser /> Clear</Button>
          <Button type="button" className="h-12 flex-[1.4] text-base" onClick={() => onSave(padRef.current?.toData() ?? [])}><Check /> Save</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
