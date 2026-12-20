// Clause 7 of the Standard Loan Agreement (20261220000029_renewal_clause_template.sql)
import { readFileSync, writeFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { renderAgreementPdf } from '../../supabase/functions/_shared/pdf/agreement.ts'
import { sampleRenderData } from '../../supabase/functions/_shared/template.ts'
import { asService, createDb, createOrganization, createUser, one, type Db } from './harness'

const MIGRATION = readFileSync('supabase/migrations/20261220000029_renewal_clause_template.sql', 'utf8')
const OLD = /c_old constant text := \$t\$([\s\S]*?)\$t\$/.exec(MIGRATION)![1]
const NEW = /c_new constant text := \$t\$([\s\S]*?)\$t\$/.exec(MIGRATION)![1]
let db: Db
let org: string
const rows = async (sql: string, p: unknown[] = []) => asService(db, async () => (await db.query<any>(sql, p)).rows)
const current = async (name: string) => (await rows(
  `select t.is_default, t.is_active, v.* from public.loan_agreement_templates t join public.loan_agreement_template_versions v on v.id = t.current_version_id where t.organization_id = $1 and t.name = $2`, [org, name]))[0]
const rerun = () => db.exec(MIGRATION)

beforeAll(async () => {
  db = await createDb()
  org = await createOrganization(db, await createUser(db, 'owner@clause.ph', 'Owner'), { name: 'Clause Lending' })
}, 60000)

/** a template as it was before the migration */
async function template(name: string, body: string) {
  const id = (await rows(`insert into public.loan_agreement_templates (organization_id, name) values ($1, $2) returning id`, [org, name]))[0].id
  const v = (await rows(`insert into public.loan_agreement_template_versions (organization_id, template_id, version_no, title, body, settings) values ($1, $2, 1, 'Loan Agreement', $3, '{"schedule_font_size": 8}') returning id`, [org, id, body]))[0].id
  await rows(`update public.loan_agreement_templates set current_version_id = $1 where id = $2`, [v, id])
  return { id, v }
}

describe('clause 7', () => {
  it('is in the default template of a new business, with nothing else changed', async () => {
    const v = await current('Standard Loan Agreement')
    expect(v.version_no).toBe(1)
    expect(v.body).toContain(NEW)
    expect(v.body).not.toContain('## 7. Early Repayment\n')
    expect(v.body.match(/^## \d+\./gm)).toHaveLength(14)
  })

  it('becomes a new version of an existing template; the old version stays', async () => {
    const body = (await one<{ b: string }>(db, 'select public.lf_default_template_body() b')).b.replace(NEW, OLD)
    const t = await template('Old wording', body)
    const custom = await template('Own wording', body.replace('without prepayment penalty', 'with notice'))
    await rerun()
    await rerun() // a second run changes nothing
    const v = await current('Old wording')
    expect([v.version_no, v.title, v.settings, v.body]).toEqual([2, 'Loan Agreement', { schedule_font_size: 8 }, body.replace(OLD, NEW)])
    expect((await rows('select version_no, body from public.loan_agreement_template_versions where template_id = $1 order by 1', [t.id]))[0]).toEqual({ version_no: 1, body })
    expect((await current('Own wording')).id).toBe(custom.v) // the lender's own clause is never overwritten
  })

  it('prints in the agreement', async () => {
    const d = sampleRenderData()
    const { bytes } = await renderAgreementPdf({ ...d, template: { ...d.template, title: 'Loan Agreement', body: (await current('Standard Loan Agreement')).body } } as any) as any
    expect(bytes.length).toBeGreaterThan(10000)
    if (process.env.LF_PDF_OUT) writeFileSync(`${process.env.LF_PDF_OUT}/clause.pdf`, bytes)
  })
})
