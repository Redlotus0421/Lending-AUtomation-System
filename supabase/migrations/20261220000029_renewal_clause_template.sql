-- Clause 7 of the Standard Loan Agreement said unearned interest is never collected. That holds for a loan
-- paid off early, but a renewal settles all remaining interest of a flat loan (20261220000028).
--   * new businesses: the default body has the new clause
--   * existing templates: a new version, only where clause 7 still has the original wording. Versions are
--     immutable, so agreements already made keep the version they were made with.
-- Safe to run again: nothing matches the original wording afterwards.
do $mig$
declare
  c_old constant text := $t$## 7. Early Repayment

The BORROWER may prepay the Loan in full or in part at any time without prepayment penalty. Upon full early settlement, the BORROWER shall pay the outstanding principal, interest earned up to the date of settlement, unpaid charges and penalties, if any. Unearned interest for periods after the settlement date shall not be collected.$t$;
  c_new constant text := $t$## 7. Early Repayment and Renewal

The BORROWER may prepay the Loan in full or in part at any time without prepayment penalty. Upon full early settlement by payment, the BORROWER shall pay the outstanding principal, interest earned up to the date of settlement, and unpaid charges and penalties, if any. In that case, unearned interest for periods after the settlement date shall not be collected.

If the Loan is instead renewed, so that its balance is settled from the proceeds of a new loan granted by the LENDER, the BORROWER shall settle the outstanding principal, unpaid charges and penalties, if any, and the following interest: (a) if interest is computed using the flat interest method, all unpaid interest for the full term of the Loan, including interest for periods after the renewal date; or (b) if interest is computed using the diminishing balance method, only the unpaid interest due or earned up to the renewal date. The settlement balance is deducted from the proceeds of the new loan on its release date.$t$;
  v_def text;
  r record;
  v_ver uuid;
begin
  v_def := pg_get_functiondef('public.lf_default_template_body()'::regprocedure);
  if position(c_old in v_def) > 0 then execute replace(v_def, c_old, c_new); end if;

  for r in
    select t.id template_id, v.organization_id, v.title, v.body, v.settings,
           (select max(x.version_no) from public.loan_agreement_template_versions x where x.template_id = t.id) last_no
    from public.loan_agreement_templates t
    join public.loan_agreement_template_versions v on v.id = t.current_version_id
    where position(c_old in v.body) > 0
  loop
    insert into public.loan_agreement_template_versions (organization_id, template_id, version_no, title, body, settings, change_note)
    values (r.organization_id, r.template_id, r.last_no + 1, r.title, replace(r.body, c_old, c_new), r.settings,
            'Clause 7: interest settled when the loan is renewed')
    returning id into v_ver;
    update public.loan_agreement_templates set current_version_id = v_ver where id = r.template_id;
  end loop;
end $mig$;
