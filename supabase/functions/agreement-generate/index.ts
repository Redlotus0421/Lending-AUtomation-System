// POST { loan_id, details?: { collateral, loan_place } } — freeze terms, render the unsigned agreement PDF server-side,
// store it privately with its SHA-256 hash, and open the agreement for signing.
import {
  adminClient, dbError, downloadBytes, HttpError, json, readJson, requirePermission, requireUser, serve, sha256Hex, uploadOnce,
} from '../_shared/http.ts'
import { renderAgreementPdf } from '../_shared/pdf/agreement.ts'

serve(async (req) => {
  const { client, access } = await requireUser(req)
  requirePermission(access, 'agreements.generate')
  const { loan_id, details } = await readJson<{ loan_id?: string; details?: { collateral?: string | null; loan_place?: string | null } }>(req)
  if (!loan_id) throw new HttpError(400, 'loan_id is required')

  // collateral and place typed next to "Generate agreement" are saved on the loan first, so the form prints them
  if (details && typeof details === 'object' && ('collateral' in details || 'loan_place' in details)) {
    const p: Record<string, string> = {}
    if ('collateral' in details) p.collateral = String(details.collateral ?? '')
    if ('loan_place' in details) p.loan_place = String(details.loan_place ?? '')
    const { error: e0 } = await client.rpc('set_loan_agreement_details', { p_loan_id: loan_id, p })
    if (e0) dbError(e0)
  }

  // agreement_begin runs as the caller: permission, status and access checks happen in the database
  const { data, error } = await client.rpc('agreement_begin', { p_loan_id: loan_id })
  if (error) dbError(error)
  const admin = adminClient()
  const agreementId = data.agreement.id as string

  try {
    // the logo and the borrower's photo are read together; a missing or unreadable file is left out
    const read = (bucket: string, path?: string | null) => path ? downloadBytes(admin, bucket, path).catch(() => null) : Promise.resolve(null)
    const [logo, photo] = await Promise.all([
      read('branding', data.organization.logo_path),
      read('borrower-files', data.borrower?.profile_photo_path),
    ])
    const pdf = await renderAgreementPdf(data, logo, photo)
    const hash = await sha256Hex(pdf.bytes)
    const path = `${data.organization.id}/${agreementId}/unsigned-v${data.agreement.version}-${hash.slice(0, 16)}.pdf`
    await uploadOnce(admin, 'agreements', path, pdf.bytes, 'application/pdf')
    const { data: done, error: e2 } = await admin.rpc('agreement_complete', {
      p_agreement_id: agreementId,
      p_path: path,
      p_hash: hash,
      p_fields: pdf.fields,
      p_page_count: pdf.pageCount,
      p_placeholders: pdf.placeholders,
      p_rendered_body: pdf.renderedBody,
    })
    if (e2) dbError(e2)
    return json({ ...done, unsigned_pdf_path: path, unsigned_pdf_hash: hash, pages: pdf.pageCount, missing_placeholders: pdf.missing })
  } catch (e) {
    await admin.rpc('agreement_fail', { p_agreement_id: agreementId, p_error: (e as Error).message ?? String(e) })
    throw e
  }
})
