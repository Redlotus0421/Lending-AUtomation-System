// Renders the agreement PDF the way the Edge Functions do (same code, pdf-lib in Node).
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { PDFDocument } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { embedSignatures, renderAgreementPdf } from '../supabase/functions/_shared/pdf/agreement.ts'
import { personalFormValues, repaymentSummary, sampleRenderData, type RenderData } from '../supabase/functions/_shared/template.ts'

const FORM_BODY = ['## Loan Details', '', '{{disclosure_table}}', '', '## Repayment Schedule', '',
  'Total amount to pay: **{{total_repayment}}**. Final repayment date: **{{last_payment_date}}**.', '', '{{repayment_schedule}}', '',
  '## Late Payment', '', '{{penalty_terms}}'].join('\n')

function formData(over: Partial<RenderData> = {}): RenderData {
  const d = sampleRenderData()
  return { ...d, template: { title: 'Personal Loan Agreement Form', body: FORM_BODY, settings: { layout: 'personal_form', show_logo: false } }, ...over }
}

/** A small solid PNG standing in for a drawn signature. */
function png(width: number, height: number): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, c])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x33)])
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
}

const out = (name: string, bytes: Uint8Array) => { if (process.env.LF_PDF_OUT) writeFileSync(`${process.env.LF_PDF_OUT}/${name}`, bytes) }

describe('Personal Loan Agreement Form', () => {
  it('writes the loan details on the lines of the form', () => {
    const d = formData()
    expect(personalFormValues(d)).toMatchObject({
      borrower: 'Juan Santos Dela Cruz', lender: 'Your Lending Company', date: 'January 15, 2026', place: 'Quezon City',
      final_date: 'November 15, 2026', collateral: 'ATM card',
    })
    expect(personalFormValues(d).amount[0]).toBe('PHP 50,000.00 (FIFTY THOUSAND PESOS)')
    expect(repaymentSummary(d)[0]).toBe('10 monthly payments of PHP 6,000.00')
    // no collateral and no place typed: "None", and the lender's city
    const bare = formData({ loan: { ...d.loan, collateral: null, loan_place: ' ' } })
    expect(personalFormValues(bare)).toMatchObject({ collateral: 'None', place: 'Quezon City' })
    // semi-monthly loans name their pay days; a cash advance is one payment on its collection date
    const semi = formData({ summary: { ...d.summary, repayment_frequency: 'semimonthly', pay_days: [5, 20], installment_count: 12, installment_amount: 1200, last_installment_amount: 1250 } })
    expect(repaymentSummary(semi)).toEqual([
      '12 semi-monthly payments of PHP 1,200.00 (every 5th and 20th) (last: PHP 1,250.00)',
      '12 semi-monthly payments of PHP 1,200.00 (every 5th and 20th)',
      '12 semi-monthly payments of PHP 1,200.00',
    ])
    const ca = formData({ summary: { ...d.summary, loan_type: 'cash_advance', total_repayment: 5500, first_due_date: '2026-02-01' } })
    expect(repaymentSummary(ca)[0]).toBe('One payment of PHP 5,500.00 on February 1, 2026')
  })

  it('puts the form on page 1 with a signature line per signer, then the details and schedule', async () => {
    const d = formData()
    const pdf = await renderAgreementPdf(d)
    out('form-unsigned.pdf', pdf.bytes)
    expect(pdf.pageCount).toBe(2)
    expect(pdf.missing).toEqual([])
    expect(Object.keys(pdf.fields).sort()).toEqual(['borrower', 'co_maker', 'lender'])
    for (const f of Object.values(pdf.fields)) {
      expect(f.page).toBe(0)
      expect(f.x + f.width).toBeCloseTo(547.28, 1)
    }
    // each signature and its two lines of small print stay clear of the next signature line
    expect(pdf.fields.borrower.y).toBeGreaterThan(pdf.fields.lender.y + pdf.fields.lender.height)
    expect(pdf.fields.lender.textY - 8.5).toBeGreaterThan(pdf.fields.co_maker.y + pdf.fields.co_maker.height - 8)

    const signatures = ['borrower', 'co_maker', 'lender'].map((role, i) => ({
      id: `0000000${i}-aaaa-bbbb-cccc-000000000000`, signer_role: role, signer_name: ['Juan Santos Dela Cruz', 'Rosa Reyes Dela Cruz', 'Maria Santos'][i],
      signed_at: '2026-01-15T03:05:00Z', signature_image_hash: 'abc', verification_method: 'in_person',
    }))
    const images = Object.fromEntries(signatures.map((s) => [s.id, png(240, 80)]))
    const signed = await embedSignatures({ unsigned: pdf.bytes, data: { ...d, agreement: { ...d.agreement, signature_fields: pdf.fields, unsigned_pdf_hash: 'h' } }, signatures, images, final: true })
    out('form-signed.pdf', signed)
    expect((await PDFDocument.load(signed)).getPageCount()).toBe(3) // + signature certificate
  })

  it('leaves the co-maker line as "None" when the loan has no co-maker, and gives witnesses their own block', async () => {
    const d = formData()
    const solo = await renderAgreementPdf({ ...d, co_maker: null, agreement: { ...d.agreement, required_signers: ['borrower', 'lender'] } })
    out('form-no-comaker.pdf', solo.bytes)
    expect(Object.keys(solo.fields).sort()).toEqual(['borrower', 'lender'])
    const witnessed = await renderAgreementPdf({ ...d, agreement: { ...d.agreement, required_signers: ['borrower', 'co_maker', 'lender', 'witness_1'] } })
    expect(witnessed.fields.witness_1.page).toBeGreaterThan(0)
    expect(witnessed.fields.borrower.page).toBe(0)
  })

  it('still renders the earlier text agreement, with its signature section', async () => {
    const d = sampleRenderData()
    const pdf = await renderAgreementPdf({ ...d, template: { title: 'Loan Agreement', body: 'Between {{lender_name}} and {{borrower_name}}.\n\n{{signature_block}}', settings: {} } })
    expect(pdf.pageCount).toBe(1)
    expect(Object.keys(pdf.fields).sort()).toEqual(['borrower', 'co_maker', 'lender'])
    expect(pdf.fields.borrower.height).toBe(54)
  })
})
