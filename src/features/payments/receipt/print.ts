// Printing a receipt on 58mm / 80mm thermal paper, two ways (offered together by the print popup):
//  1. System print (every browser, incl. iPhone/iPad): a page sized to the roll width, sent through
//     the OS print dialog — AirPrint, Android's print service, or a printer app such as RawBT.
//  2. Bluetooth (Chrome / Edge on Android, Windows, macOS, ChromeOS): these ESC/POS bytes, sent to the
//     remembered BLE thermal printer by features/printing/printer.ts. Safari on iOS has no Web Bluetooth.
import { ascii, columnsFor, receiptLines, type PaperWidth, type Slip } from './model'
import { receiptHtml } from './html'

const PAPER_KEY = 'lendflow.receipt.paper'
export const savedPaper = (): PaperWidth => (localStorage.getItem(PAPER_KEY) === '80' ? 80 : 58)
export const savePaper = (w: PaperWidth) => localStorage.setItem(PAPER_KEY, String(w))

// ---------------------------------------------------------------------------
// 1. System print
// ---------------------------------------------------------------------------
/** Must run inside the tap handler: the print window is opened synchronously (pop-up rules). */
export function printReceipt(m: Slip, paper: PaperWidth) {
  const w = window.open('', '_blank')
  if (!w) throw new Error('The print window was blocked. Allow pop-ups for this site and try again.')
  w.document.write(receiptHtml(m, paper, { autoPrint: true }))
  w.document.close()
  w.focus()
}

/**
 * The same receipt as a PDF file: one page as wide as the roll, the same lines as the thermal printout
 * in a monospace face. Used wherever a receipt is downloaded, so a saved copy looks like the printed one.
 */
export async function downloadReceiptPdf(s: Slip, paper: PaperWidth) {
  (await receiptPdf(s, paper)).save(`Receipt ${s.docNo || 'copy'}.pdf`)
}

/** The PDF document behind downloadReceiptPdf. */
export async function receiptPdf(s: Slip, paper: PaperWidth) {
  const { jsPDF } = await import('jspdf')
  const lines = receiptLines(s, paper)
  // printable width: ~48mm on 58mm rolls, ~72mm on 80mm rolls
  const bodyMm = paper === 58 ? 48 : 72
  const left = (paper - bodyMm) / 2
  const MM_PER_PT = 25.4 / 72
  // Courier: every character is 0.6 of the font size wide
  const size = bodyMm / columnsFor(paper) / 0.6 / MM_PER_PT
  const lineMm = size * 1.35 * MM_PER_PT
  const heightOf = (big?: boolean) => (big ? lineMm * 1.9 : lineMm)
  const height = Math.max(8 + lines.reduce((a, l) => a + heightOf(l.big), 0), paper + 1)
  const doc = new jsPDF({ unit: 'mm', format: [paper, height], orientation: 'portrait' })
  let y = 3
  for (const l of lines) {
    y += heightOf(l.big)
    doc.setFont('courier', l.bold ? 'bold' : 'normal')
    doc.setFontSize(l.big ? size * 2 : size)
    const t = ascii(l.text)
    if (l.align === 'center') doc.text(t, paper / 2, y, { align: 'center' })
    else doc.text(t, left, y)
  }
  return doc
}

// ---------------------------------------------------------------------------
// 2. Bluetooth ESC/POS (the connection is kept by features/printing/printer.ts)
// ---------------------------------------------------------------------------
const ESC = 0x1b, GS = 0x1d
const cmd = (...b: number[]) => b

export function escposBytes(m: Slip, paper: PaperWidth): Uint8Array {
  const enc = new TextEncoder()
  const out: number[] = [...cmd(ESC, 0x40)] // initialise
  for (const l of receiptLines(m, paper)) {
    out.push(...cmd(ESC, 0x61, l.align === 'center' ? 1 : 0))
    out.push(...cmd(ESC, 0x45, l.bold ? 1 : 0))
    out.push(...cmd(GS, 0x21, l.big ? 0x11 : 0x00))
    out.push(...enc.encode(ascii(l.text)), 0x0a)
  }
  out.push(...cmd(ESC, 0x61, 0), ...cmd(GS, 0x21, 0), ...cmd(ESC, 0x45, 0))
  out.push(...cmd(ESC, 0x64, 4)) // feed 4 lines so the tear-off clears the text
  out.push(...cmd(GS, 0x56, 0x42, 0x00)) // partial cut (ignored by printers without a cutter)
  return new Uint8Array(out)
}
