// Shared signing pipeline: store signature -> commit (DB transaction) -> rebuild
// the signed PDF from the frozen unsigned PDF + every committed signature ->
// hash -> store -> compare-and-set. Safe to retry at any point.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2'
import { CONSENT_TEXT, embedSignatures, type SignatureRecord } from './pdf/agreement.ts'
import { afterResponse, dbError, downloadBytes, HttpError, sha256Hex, uploadOnce } from './http.ts'

export async function loadRenderData(admin: SupabaseClient, agreementId: string) {
  const { data, error } = await admin.rpc('lf_agreement_render_data', { p_agreement_id: agreementId })
  if (error) dbError(error)
  if (!data) throw new HttpError(404, 'Agreement not found')
  return data as any
}

export async function commitSignature(admin: SupabaseClient, p: {
  agreementId: string
  role: string
  sessionId?: string | null
  signerName: string
  signerUserId?: string | null
  /** 'in_person' when a staff member witnesses the borrower signing on their device */
  verificationMethod?: 'none' | 'in_person'
  witnessedBy?: string | null
  png: Uint8Array
  ip: string
  userAgent: string
  /** render data the caller has already loaded for this agreement */
  data?: any
  /**
   * Answer as soon as the signature is committed and put it in the PDF afterwards. Not used for the last
   * signature: that one answers when the final PDF is sealed, because the loan then moves on.
   */
  pdfLater?: boolean
}) {
  const data = p.data ?? await loadRenderData(admin, p.agreementId)
  const before = (data.signatures ?? []) as { signer_role: string; signature_image_path: string }[]
  const last = (data.agreement.required_signers as string[] ?? []).every((r) => r === p.role || before.some((s) => s.signer_role === r))
  // what the PDF needs is fetched while the signature is being stored
  const files = last || !p.pdfLater ? prefetch(admin, [data.agreement.unsigned_pdf_path, ...before.map((s) => s.signature_image_path)]) : undefined
  const org = data.organization.id as string
  const imageHash = await sha256Hex(p.png)
  const imagePath = `${org}/${p.agreementId}/signatures/${p.role}-${imageHash.slice(0, 16)}.png`
  await uploadOnce(admin, 'agreements', imagePath, p.png, 'image/png')

  const { data: commit, error } = await admin.rpc('signature_commit', {
    p: {
      agreement_id: p.agreementId,
      signer_role: p.role,
      session_id: p.sessionId ?? null,
      signer_name: p.signerName,
      signer_user_id: p.signerUserId ?? null,
      verification_method: p.verificationMethod ?? null,
      witnessed_by: p.witnessedBy ?? null,
      image_path: imagePath,
      image_hash: imageHash,
      consent_text: CONSENT_TEXT(data.agreement.agreement_number),
      consent_given_at: new Date().toISOString(),
      ip: p.ip,
      user_agent: p.userAgent.slice(0, 400),
    },
  })
  if (error) dbError(error)
  if (p.pdfLater && !last && !(commit as { duplicate?: boolean })?.duplicate) {
    await afterResponse(() => rebuildSignedPdf(admin, p.agreementId))
    return { commit, result: { finalized: false, pdf_pending: true } }
  }
  files?.set(imagePath, Promise.resolve(p.png))
  const result = await rebuildSignedPdf(admin, p.agreementId, files)
  return { commit, result }
}

type Files = Map<string, Promise<Uint8Array | null>>

/** Starts downloading; a failed download is tried again when the file is really needed. */
function prefetch(admin: SupabaseClient, paths: (string | null | undefined)[]): Files {
  return new Map(paths.filter((x): x is string => !!x).map((x) => [x, downloadBytes(admin, 'agreements', x).catch(() => null)]))
}

/** Deterministically rebuild the signed PDF; finalizes when every required signature is present. */
export async function rebuildSignedPdf(admin: SupabaseClient, agreementId: string, files?: Files) {
  const data = await loadRenderData(admin, agreementId)
  const a = data.agreement
  const signatures = (data.signatures ?? []) as (SignatureRecord & { signature_image_path: string })[]
  if (!a.unsigned_pdf_path) throw new HttpError(409, 'Agreement PDF has not been generated')
  if (a.status === 'fully_signed') return { finalized: true, already: true }
  if (!signatures.length) return { finalized: false, signatures: 0 }

  const file = async (path: string) => (await files?.get(path)) ?? await downloadBytes(admin, 'agreements', path)
  const [unsigned, ...pngs] = await Promise.all([file(a.unsigned_pdf_path), ...signatures.map((s) => file(s.signature_image_path))])
  const images: Record<string, Uint8Array> = Object.fromEntries(signatures.map((s, i) => [s.id, pngs[i]]))

  const required: string[] = a.required_signers ?? []
  const allSigned = required.every((r) => signatures.some((s) => s.signer_role === r))
  const bytes = await embedSignatures({ unsigned, data, signatures, images, final: allSigned })
  const hash = await sha256Hex(bytes)
  const path = `${data.organization.id}/${agreementId}/${allSigned ? 'signed-final' : 'signed'}-${signatures.length}-${hash.slice(0, 16)}.pdf`
  await uploadOnce(admin, 'agreements', path, bytes, 'application/pdf')
  const { data: cas, error } = await admin.rpc('agreement_set_pdf', {
    p_agreement_id: agreementId, p_path: path, p_hash: hash, p_signature_count: signatures.length,
  })
  if (error) dbError(error)
  return { ...(cas as Record<string, unknown>), path, hash }
}

export async function signedUrl(admin: SupabaseClient, bucket: string, path: string, seconds = 600, download?: string) {
  const { data, error } = await admin.storage.from(bucket).createSignedUrl(path, seconds, download ? { download } : undefined)
  if (error || !data) throw new HttpError(500, `Could not create a download link: ${error?.message}`)
  return data.signedUrl
}
