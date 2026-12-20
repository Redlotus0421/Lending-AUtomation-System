// In-app signing for staff (lender representative, in-person witnesses), borrowers signing in person
// on a staff member's device (Simplified Lending), and PDF recovery.
// POST { action: 'sign', agreement_id, role: 'lender'|'witness_1'|'witness_2', signature: dataURL, consent: true, signer_name? }
// POST { action: 'sign', agreement_id, role: 'borrower' | 'co_maker', in_person: true, signature: dataURL, consent: true }
// POST { action: 'rebuild', agreement_id }   — idempotent re-embed of all committed signatures
import {
  adminClient, clientIp, decodeDataUrlPng, HttpError, json, readJson, requirePermission, requireUser, serve, userClient,
} from '../_shared/http.ts'
import { commitSignature, loadRenderData, rebuildSignedPdf } from '../_shared/signing.ts'

serve(async (req) => {
  const body = await readJson<{
    action?: string; agreement_id?: string; role?: string; signature?: string; consent?: boolean; signer_name?: string
    in_person?: boolean
  }>(req)
  if (!body.agreement_id) throw new HttpError(400, 'agreement_id is required')
  const admin = adminClient()

  // asked at the same time; nothing is used or written before every check below has passed
  const [{ access, userId }, { data: agreement, error }, loaded] = await Promise.all([
    requireUser(req),
    // RLS check: the caller must be able to see this agreement
    userClient(req).from('loan_agreements')
      .select('id, status, organization_id, required_signers').eq('id', body.agreement_id).maybeSingle(),
    body.action === 'sign' ? loadRenderData(admin, body.agreement_id).catch(() => null) : null,
  ])
  if (error) throw new HttpError(400, error.message)
  if (!agreement || agreement.organization_id !== access.organization_id) throw new HttpError(404, 'Agreement not found')

  if (body.action === 'rebuild') {
    requirePermission(access, 'agreements.generate')
    return json(await rebuildSignedPdf(admin, agreement.id))
  }

  if (body.action !== 'sign') throw new HttpError(400, 'Unknown action')
  const role = body.role ?? 'lender'
  // the borrower and the co-maker sign through a secure link, or in person on a staff member's device
  const inPersonParty = (role === 'borrower' || role === 'co_maker') && body.in_person === true
  if (!['lender', 'witness_1', 'witness_2'].includes(role) && !inPersonParty) {
    throw new HttpError(400, 'Borrowers and co-makers sign through their secure signing link or in person')
  }
  if (role === 'lender') requirePermission(access, 'agreements.sign_lender')
  else requirePermission(access, 'agreements.generate')
  if (body.consent !== true) throw new HttpError(400, 'Consent to sign electronically is required')
  if (!(agreement.required_signers as string[]).includes(role)) {
    throw new HttpError(400, `This agreement does not require a ${role.replace('_', ' ')} signature`)
  }

  const png = decodeDataUrlPng(body.signature ?? '')
  let signerName = role === 'lender' ? access.full_name : (body.signer_name ?? '').trim()
  if (inPersonParty) {
    // the borrower's / co-maker's name always comes from the loan record, never from the client
    const rd = loaded ?? await loadRenderData(admin, agreement.id)
    signerName = role === 'borrower' ? rd.borrower?.full_name ?? '' : rd.co_maker?.full_name ?? ''
  }
  if (!signerName) throw new HttpError(400, 'Signer name is required')

  const out = await commitSignature(admin, {
    agreementId: agreement.id,
    role,
    signerName,
    signerUserId: role === 'lender' ? userId : null,
    verificationMethod: inPersonParty ? 'in_person' : 'none',
    witnessedBy: inPersonParty ? userId : null,
    png,
    ip: clientIp(req),
    userAgent: req.headers.get('user-agent') ?? '',
    data: loaded ?? undefined,
    pdfLater: true,
  })
  return json(out)
})
