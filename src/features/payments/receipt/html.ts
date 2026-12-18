// Stand-alone print page for a thermal roll: the page is exactly the paper width with no margins,
// in a monospace face so it looks like (and wraps like) a thermal printout.
import type { PaperWidth, Slip } from './model'

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

export function receiptBodyHtml(s: Slip): string {
  const c = s.company
  const rows = (sec: Slip['sections'][number]) => sec.rows.map((r) =>
    r.t === 'gap' ? '<div class="gap"></div>'
      : r.t === 'text' ? `<div class="${r.bold ? 'b' : ''}">${esc(r.text)}</div>`
        : `<div class="row ${r.bold ? 'b' : ''} ${r.large ? 'big2' : ''}"><span>${esc(r.label)}</span><span>${esc(r.value)}</span></div>`).join('')
  return `
  <div class="r">
    <div class="c b title">${esc(s.title)}</div>
    ${c.name ? `<div class="c">${esc(c.name)}</div>` : ''}
    ${c.address ? `<div class="c s">${esc(c.address)}</div>` : ''}
    ${c.phone ? `<div class="c">${esc(c.phone)}</div>` : ''}
    ${c.tin ? `<div class="c s">TIN ${esc(c.tin)}</div>` : ''}
    ${s.isVoid ? '<div class="c b big">*** VOID ***</div>' : ''}
    ${s.reprintedAt ? `<div class="c s">REPRINT ${esc(s.reprintedAt)}</div>` : ''}
    <hr>
    ${s.fields.map((f) => `<div class="f"><span>${esc(f.label)}:</span><span>${esc(f.value)}</span></div>`).join('')}
    ${s.sections.map((sec) => `<hr>${sec.heading ? `<div class="b h">${esc(sec.heading)}</div>` : ''}${rows(sec)}`).join('')}
    <hr>
    ${s.signoff.map((g) => `<div class="sign"><div class="c b">${esc(g.label)}</div>${g.sign ? '<div class="line"></div>' : ''}${g.name ? `<div class="c">${esc(g.name)}</div>` : ''}</div>`).join('')}
  </div>`
}

/** Shared styles for the on-screen preview and the print page. */
export const RECEIPT_CSS = `
  .r{font-family:ui-monospace,"SF Mono",Menlo,Consolas,"Courier New",monospace;color:#000;line-height:1.4}
  .r .c{text-align:center}.r .b{font-weight:700}.r .s{font-size:.9em}
  .r .title{font-size:1.5em;line-height:1.25}
  .r .big{font-size:1.4em}.r .big2{font-size:1.15em}
  .r .h{margin-bottom:.15em}
  .r hr{border:0;border-top:1px dashed #000;margin:.5em 0}
  .r .row{display:flex;justify-content:space-between;gap:.6em}
  .r .row span:last-child{text-align:right;white-space:nowrap}
  .r .f{display:flex;gap:.5em}
  .r .f span:first-child{flex-shrink:0}.r .f span:last-child{word-break:break-word}
  .r .gap{height:.7em}
  .r .sign{margin-top:.3em}.r .sign+.sign{margin-top:.9em}
  .r .line{border-bottom:1px solid #000;width:70%;margin:2.2em auto .2em}
`

export function receiptHtml(s: Slip, paper: PaperWidth, opts: { autoPrint?: boolean } = {}): string {
  // printable width: ~48mm on 58mm rolls, ~72mm on 80mm rolls
  const body = paper === 58 ? '48mm' : '72mm'
  const font = paper === 58 ? '10.5px' : '12.5px'
  return `<!doctype html><html><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Receipt ${esc(s.docNo)}</title>
  <style>
    @page{size:${paper}mm auto;margin:0}
    html,body{margin:0;padding:0;background:#fff}
    body{width:${body};padding:3mm ${paper === 58 ? '5mm' : '4mm'};font-size:${font};-webkit-print-color-adjust:exact;print-color-adjust:exact}
    ${RECEIPT_CSS}
    .bar{font:14px -apple-system,system-ui,sans-serif;display:flex;gap:8px;margin:0 0 12px}
    .bar button{font:inherit;padding:10px 14px;border-radius:8px;border:1px solid #ccc;background:#f6f6f6}
    @media print{.bar{display:none}}
  </style></head><body>
  <div class="bar"><button onclick="window.print()">Print</button><button onclick="window.close()">Close</button></div>
  ${receiptBodyHtml(s)}
  ${opts.autoPrint ? '<script>window.addEventListener("load",function(){setTimeout(function(){window.print()},250)})</script>' : ''}
  </body></html>`
}
