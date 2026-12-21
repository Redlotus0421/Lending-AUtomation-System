// Renders the agreement PDF the way the Edge Functions do (same code, pdf-lib in Node).
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import { embedSignatures, renderAgreementPdf } from '../supabase/functions/_shared/pdf/agreement.ts'
import { PHOTO_BOX, VALUE_MAX_SIZE } from '../supabase/functions/_shared/pdf/personalForm.ts'
import { jpegOrientation } from '../supabase/functions/_shared/pdf/writer.ts'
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

  it('prints the borrower photo in the upper-left corner and leaves room for large signatures', async () => {
    const d = formData()
    const withPhoto = await renderAgreementPdf(d, null, png(300, 400))
    const without = await renderAgreementPdf(d)
    out('form-photo.pdf', withPhoto.bytes)
    // the photo is an image on page 1; without one an empty box is drawn instead
    const images = async (bytes: Uint8Array) => {
      const doc = await PDFDocument.load(bytes)
      const res = doc.getPage(0).node.Resources()
      const xo = res?.lookupMaybe(PDFName.of('XObject'), PDFDict)
      return xo ? xo.keys().length : 0
    }
    expect(await images(withPhoto.bytes)).toBe(1)
    expect(await images(without.bytes)).toBe(0)
    // the photo box is above the first line (whose value is up to 24 pt tall) and left of the title
    expect(PHOTO_BOX.x).toBe(48)
    expect(PHOTO_BOX.y).toBeGreaterThan(708 + 0.72 * VALUE_MAX_SIZE)
    // signatures are drawn up to 64 pt tall (twice the original 32) and do not reach the line above or its small print
    const f = withPhoto.fields
    expect(f.borrower.height - 4).toBe(64)
    expect(f.borrower.y + f.borrower.height - 4).toBeLessThan(449 - 3)
    expect(f.borrower.textY - 8.5 - 2).toBeGreaterThan(f.lender.y + f.lender.height - 4)
    expect(f.lender.textY - 8.5 - 2).toBeGreaterThan(f.co_maker.y + f.co_maker.height - 4)
    // a photo that is not a PNG or JPEG is left out without failing the agreement
    const odd = await renderAgreementPdf(d, null, new Uint8Array([1, 2, 3, 4]))
    expect(await images(odd.bytes)).toBe(0)
  })

  it('reads the orientation of phone photos so they are drawn upright', () => {
    // SOI, APP1 "Exif" with a big-endian TIFF header and one IFD entry: orientation = 6
    const exif = [0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, exif.length + 2, ...exif, 0xff, 0xda, 0, 2])
    expect(jpegOrientation(jpeg)).toBe(6)
    expect(jpegOrientation(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBe(1)
    expect(jpegOrientation(png(2, 2))).toBe(1)
  })
})
