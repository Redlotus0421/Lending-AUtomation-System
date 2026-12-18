-- =============================================================================
-- LendFlow — Personal Loan Agreement Form, and collecting several loans at once
--
--  1. Agreement form. The one-page "Personal Loan Agreement Form" becomes the default agreement of
--     every account: page 1 is the form (borrower, lender, date, place, amount, final repayment date,
--     repayment schedule, the three signatures and the collateral), followed by the loan details and
--     the repayment schedule. The layout is a template setting (settings.layout = 'personal_form'),
--     so an account can still switch back to its earlier template.
--     Two loan fields feed the form: loans.collateral and loans.loan_place.
--
--  2. Collections. A borrower with several accounts (Loan 1, Loan 2, a cash advance) pays them at
--     the same time. record_collection posts one payment per loan in a single transaction, through
--     the same payment engine as a single payment, and keeps what belongs to the whole collection:
--     the ATM withdrawal, the total deducted and the cash handed back. One receipt lists every loan.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Loan fields printed on the form
-- ---------------------------------------------------------------------------
alter table public.loans
  add column collateral text,
  add column loan_place text;

comment on column public.loans.collateral is 'Collateral written on the agreement form (null = none).';
comment on column public.loans.loan_place is 'Place where the loan is made, as written on the agreement form (null = the lender''s city).';

-- v_loans selects l.*; recreate it so it exposes the new columns
drop view public.v_loans;
create view public.v_loans with (security_invoker = true) as
select
  l.*,
  b.full_name as borrower_name, b.borrower_code, b.mobile_number as borrower_mobile, b.profile_photo_path as borrower_photo_path,
  p.name as product_name,
  lo.full_name as loan_officer_name,
  co.full_name as collector_name,
  agg.next_due_date, agg.next_due_amount, agg.overdue_amount, agg.overdue_count, agg.oldest_overdue_date,
  case when agg.oldest_overdue_date is null then 0 else public.lf_today(l.organization_id) - agg.oldest_overdue_date end as days_overdue,
  agg.paid_installments, agg.total_installments,
  (select a.status from public.loan_agreements a where a.loan_id = l.id order by a.version desc limit 1) as agreement_status
from public.loans l
join public.borrowers b on b.id = l.borrower_id
left join public.loan_products p on p.id = l.product_id
left join public.user_profiles lo on lo.id = l.loan_officer_id
left join public.user_profiles co on co.id = l.collector_id
left join lateral (
  select
    min(i.due_date) filter (where i.status in ('pending', 'partially_paid') and i.due_date >= public.lf_today(l.organization_id)) as next_due_date,
    (select public.lf_inst_remaining(x) from public.loan_installments x
      where x.loan_id = l.id and x.status in ('pending', 'partially_paid') order by x.installment_no limit 1) as next_due_amount,
    coalesce(sum(public.lf_inst_remaining(i)) filter (where i.status in ('pending', 'partially_paid') and i.due_date < public.lf_today(l.organization_id)), 0) as overdue_amount,
    count(*) filter (where i.status in ('pending', 'partially_paid') and i.due_date < public.lf_today(l.organization_id)) as overdue_count,
    min(i.due_date) filter (where i.status in ('pending', 'partially_paid') and i.due_date < public.lf_today(l.organization_id)) as oldest_overdue_date,
    count(*) filter (where i.status = 'paid') as paid_installments,
    count(*) filter (where i.status <> 'rescheduled') as total_installments
  from public.loan_installments i where i.loan_id = l.id
) agg on true;
grant select on public.v_loans to authenticated, service_role;

-- Collateral and place are written before anyone signs; afterwards they are part of the signed form.
create or replace function public.set_loan_agreement_details(p_loan_id uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.create');
  l public.loans%rowtype;
  v_collateral text;
  v_place text;
begin
  select * into l from public.loans where id = p_loan_id and organization_id = v_org for update;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found' using errcode = '22023'; end if;
  v_collateral := case when p ? 'collateral' then nullif(left(trim(coalesce(p->>'collateral', '')), 200), '') else l.collateral end;
  v_place := case when p ? 'loan_place' then nullif(left(trim(coalesce(p->>'loan_place', '')), 120), '') else l.loan_place end;
  if v_collateral is not distinct from l.collateral and v_place is not distinct from l.loan_place then
    return jsonb_build_object('collateral', l.collateral, 'loan_place', l.loan_place, 'changed', false);
  end if;
  if l.status::text not in ('draft', 'pending_review', 'approved', 'awaiting_borrower_signature', 'awaiting_lender_signature') then
    raise exception 'The collateral and the place of the loan can only be changed before the agreement is signed' using errcode = '22023';
  end if;
  if exists (select 1 from public.agreement_signatures sg join public.loan_agreements a on a.id = sg.agreement_id
             where a.loan_id = l.id and a.status in ('pending_signatures', 'partially_signed', 'fully_signed')) then
    raise exception 'The agreement already has signatures. Void it before changing the collateral or the place of the loan.' using errcode = '22023';
  end if;
  update public.loans set collateral = v_collateral, loan_place = v_place where id = l.id;
  return jsonb_build_object('collateral', v_collateral, 'loan_place', v_place, 'changed', true);
end $$;
revoke execute on function public.set_loan_agreement_details(uuid, jsonb) from public, anon;
grant execute on function public.set_loan_agreement_details(uuid, jsonb) to authenticated, service_role;

-- resuming a draft brings the two fields back
create or replace function public.get_simplified_draft(p_loan_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.create');
  l public.loans%rowtype;
begin
  select * into l from public.loans where id = p_loan_id and organization_id = v_org;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found'; end if;
  if l.lending_mode <> 'simplified' then raise exception 'Only simplified loans can be resumed here' using errcode = '22023'; end if;
  return public.lf_simplified_result(l.id) || jsonb_build_object(
    'principal', l.principal, 'term_months', l.term_months, 'term_count', l.term_count, 'interest_rate', l.interest_rate,
    'repayment_frequency', l.repayment_frequency, 'pay_days', to_jsonb(l.pay_days), 'first_due_date', l.first_due_date,
    'loan_type', l.loan_type, 'include_co_maker', not l.without_co_maker,
    'collateral', l.collateral, 'loan_place', l.loan_place,
    'agreement_id', (select a.id from public.loan_agreements a where a.loan_id = l.id and a.kind = 'original'
                     and a.status not in ('superseded', 'voided', 'failed') order by a.version desc limit 1));
end $$;

-- ---------------------------------------------------------------------------
-- 2. The Personal Loan Agreement Form as the default template
-- ---------------------------------------------------------------------------
-- Page 1 (the form itself) is drawn by the PDF renderer; this text prints on the pages after it.
create or replace function public.lf_personal_form_body()
returns text language sql immutable as $body$
  select $tpl$## Loan Details

{{disclosure_table}}

## Repayment Schedule

Total amount to pay: **{{total_repayment}}**. Final repayment date: **{{last_payment_date}}**.

{{repayment_schedule}}

## Late Payment

{{penalty_terms}}$tpl$
$body$;

create or replace function public.lf_install_personal_form(p_org uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_tpl uuid;
  v_ver uuid;
  v_old uuid;
begin
  select t.id into v_tpl
  from public.loan_agreement_templates t join public.loan_agreement_template_versions v on v.template_id = t.id
  where t.organization_id = p_org and v.settings ->> 'layout' = 'personal_form'
  limit 1;
  if v_tpl is not null then return v_tpl; end if;

  select id into v_old from public.loan_agreement_templates where organization_id = p_org and is_default;
  insert into public.loan_agreement_templates (organization_id, name, description, is_default, is_active)
  values (p_org, 'Personal Loan Agreement Form',
          'One-page agreement form with the signatures, followed by the loan details and the repayment schedule', false, true)
  returning id into v_tpl;
  insert into public.loan_agreement_template_versions (organization_id, template_id, version_no, title, body, settings, change_note)
  values (p_org, v_tpl, 1, 'Personal Loan Agreement Form', public.lf_personal_form_body(),
          '{"layout": "personal_form", "show_logo": false, "footer_text": "This document is electronically generated and signed.", "schedule_font_size": 8}'::jsonb,
          'Initial version')
  returning id into v_ver;
  update public.loan_agreement_templates set current_version_id = v_ver where id = v_tpl;
  perform public.lf_set_default_template(p_org, v_tpl);

  -- whatever pointed at the earlier default now follows the form
  if v_old is not null then
    update public.system_settings
    set settings = jsonb_set(settings, '{agreement,default_template_id}', to_jsonb(v_tpl::text))
    where organization_id = p_org and settings #>> '{agreement,default_template_id}' = v_old::text;
    update public.loan_products set agreement_template_id = null where organization_id = p_org and agreement_template_id = v_old;
    update public.loans set agreement_template_id = null
    where organization_id = p_org and agreement_template_id = v_old and status::text in ('draft', 'pending_review', 'approved');
  end if;
  return v_tpl;
end $$;
revoke execute on function public.lf_install_personal_form(uuid) from public, anon, authenticated;
grant execute on function public.lf_install_personal_form(uuid) to service_role;

-- existing accounts
do $$
declare o record;
begin
  for o in select id from public.organizations loop
    perform public.lf_install_personal_form(o.id);
  end loop;
end $$;

-- new accounts: after their defaults are seeded (deferred to the end of the creating transaction)
create or replace function public.lf_org_personal_form()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.organizations where id = new.id) then
    perform public.lf_install_personal_form(new.id);
  end if;
  return null;
end $$;
revoke execute on function public.lf_org_personal_form() from public, anon, authenticated;

create constraint trigger organizations_personal_form after insert on public.organizations
  deferrable initially deferred for each row execute function public.lf_org_personal_form();

-- ---------------------------------------------------------------------------
-- 3. Collections: several loans of one borrower paid at the same time
-- ---------------------------------------------------------------------------
create table public.payment_collections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  borrower_id uuid not null references public.borrowers (id) on delete restrict,
  payment_date date not null,
  method text not null,
  reference_no text,
  notes text,
  atm_withdrawal numeric(14, 2),
  total_amount numeric(14, 2) not null check (total_amount > 0),
  idempotency_key uuid not null,
  received_by uuid references public.user_profiles (id) on delete set null,
  recorded_by uuid references public.user_profiles (id) on delete set null,
  -- receipt snapshot, written once when the collection is posted
  data jsonb,
  created_at timestamptz not null default now(),
  unique (organization_id, idempotency_key),
  constraint payment_collections_atm_check check (atm_withdrawal is null or atm_withdrawal >= total_amount)
);
create index payment_collections_borrower_idx on public.payment_collections (borrower_id, payment_date);

comment on table public.payment_collections is
  'One collection from a borrower that pays several loans at the same time; each loan gets its own loan_payments row.';
comment on column public.payment_collections.atm_withdrawal is
  'Amount withdrawn from the borrower''s ATM for the whole collection; cash returned = atm_withdrawal - total_amount.';

alter table public.loan_payments add column collection_id uuid references public.payment_collections (id) on delete restrict;
create index loan_payments_collection_idx on public.loan_payments (collection_id) where collection_id is not null;

alter table public.payment_collections enable row level security;
create policy payment_collections_select on public.payment_collections for select to authenticated
  using (organization_id = public.current_org_id() and public.has_permission('payments.view')
         and exists (select 1 from public.loan_payments lp
                     where lp.collection_id = payment_collections.id and public.can_access_loan(lp.loan_id)));
revoke insert, update, delete on public.payment_collections from anon, authenticated;
grant select on public.payment_collections to authenticated, service_role;

create trigger payment_collections_no_delete before delete on public.payment_collections
  for each row execute function public.lf_block_mutation();

-- a posted collection is as fixed as its payments: only the receipt snapshot is filled in, once
create or replace function public.lf_collection_guard()
returns trigger language plpgsql as $$
begin
  if old.data is not null or (to_jsonb(new) - 'data') <> (to_jsonb(old) - 'data') then
    raise exception 'Posted collections cannot be edited. Reverse the payments and record them again.' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger payment_collections_guard before update on public.payment_collections
  for each row execute function public.lf_collection_guard();
create trigger payment_collections_audit after insert or update or delete on public.payment_collections
  for each row execute function public.lf_audit();

-- the payment engine is unchanged: the collection is handed to the insert like the ATM withdrawal
create or replace function public.lf_payment_atm_from_request()
returns trigger language plpgsql set search_path = public as $$
declare
  v text := nullif(current_setting('lendflow.atm_withdrawal', true), '');
  c text := nullif(current_setting('lendflow.collection_id', true), '');
begin
  if new.atm_withdrawal is null and v is not null then
    new.atm_withdrawal := v::numeric;
  end if;
  if new.collection_id is null and c is not null then
    new.collection_id := c::uuid;
  end if;
  return new;
end $$;
revoke execute on function public.lf_payment_atm_from_request() from public, anon, authenticated;

create or replace function public.lf_payment_guard()
returns trigger language plpgsql as $$
begin
  if new.amount <> old.amount or new.payment_date <> old.payment_date or new.loan_id <> old.loan_id
     or new.borrower_id <> old.borrower_id or new.idempotency_key <> old.idempotency_key
     or new.payment_number <> old.payment_number or new.method <> old.method
     or new.reference_no is distinct from old.reference_no or new.payment_type <> old.payment_type
     or new.atm_withdrawal is distinct from old.atm_withdrawal
     or new.collection_id is distinct from old.collection_id then
    raise exception 'Posted payments cannot be edited. Reverse the payment and record a new one.' using errcode = '42501';
  end if;
  if old.status = 'reversed' and (new.status <> 'reversed' or new.principal_applied <> old.principal_applied) then
    raise exception 'A reversed payment cannot be changed' using errcode = '42501';
  end if;
  return new;
end $$;

-- "Loan 1", "Loan 2", "Cash advance": numbered by the order the loans were made, so a loan keeps its
-- name from one collection to the next (the same rule the apps use on the loan cards)
create or replace function public.lf_loan_labels(p_org uuid, p_borrower uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(x.id, x.label), '{}'::jsonb)
  from (
    select l.id,
      case when l.loan_type = 'cash_advance' then 'Cash advance' else 'Loan' end
        || case when count(*) over (partition by l.loan_type = 'cash_advance') > 1
                then ' ' || row_number() over (partition by l.loan_type = 'cash_advance' order by l.created_at, l.loan_number) else '' end as label
    from public.loans l
    where l.organization_id = p_org and l.borrower_id = p_borrower and l.status in ('active', 'defaulted')
  ) x
$$;
revoke execute on function public.lf_loan_labels(uuid, uuid) from public, anon, authenticated;
grant execute on function public.lf_loan_labels(uuid, uuid) to service_role;

-- What to collect from a borrower on a date: every payable loan, with the amount that is due.
-- Due = everything unpaid up to the date (with the late penalties that posting would add),
-- otherwise the next installment.
create or replace function public.get_collection_quote(p_borrower_id uuid, p_as_of date default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('payments.record');
  v_date date := coalesce(p_as_of, public.lf_today(v_org));
  v_labels jsonb;
  b public.borrowers%rowtype;
begin
  select * into b from public.borrowers where id = p_borrower_id and organization_id = v_org;
  if not found then raise exception 'Borrower not found' using errcode = '22023'; end if;
  v_labels := public.lf_loan_labels(v_org, b.id);
  return jsonb_build_object(
    'borrower_id', b.id, 'borrower_name', b.full_name, 'borrower_code', b.borrower_code, 'as_of', v_date,
    'loans', coalesce((
      select jsonb_agg(jsonb_build_object(
          'loan_id', l.id, 'loan_number', l.loan_number, 'loan_type', l.loan_type, 'status', l.status,
          'label', v_labels ->> l.id::text,
          'total_outstanding', l.total_outstanding,
          'projected_penalty', d.penalty,
          'balance', l.total_outstanding + d.penalty,
          'due_kind', case when d.late_count > 0 then 'overdue' when d.today_count > 0 then 'today'
                           when d.next_date is not null then 'upcoming' else 'none' end,
          'due_date', case when d.late_count > 0 then d.late_date when d.today_count > 0 then v_date else d.next_date end,
          'due_amount', case when d.late_count + d.today_count > 0 then d.due_now + d.penalty
                             when d.next_date is not null then d.next_amount else l.total_outstanding end)
        order by (l.loan_type = 'cash_advance'), l.created_at, l.loan_number)
      from public.loans l
      cross join lateral (
        select
          count(*) filter (where i.due_date < v_date) as late_count,
          count(*) filter (where i.due_date = v_date) as today_count,
          min(i.due_date) filter (where i.due_date < v_date) as late_date,
          coalesce(sum(public.lf_inst_remaining(i)) filter (where i.due_date <= v_date), 0) as due_now,
          coalesce(sum(case when l.penalty_enabled and i.due_date < v_date then public.lf_projected_penalty(i.id, v_date) else 0 end), 0) as penalty,
          min(i.due_date) filter (where i.due_date > v_date) as next_date,
          (select public.lf_inst_remaining(x) from public.loan_installments x
            where x.loan_id = l.id and x.status in ('pending', 'partially_paid') order by x.installment_no limit 1) as next_amount
        from public.loan_installments i
        where i.loan_id = l.id and i.status in ('pending', 'partially_paid')
      ) d
      where l.organization_id = v_org and l.borrower_id = b.id and l.status in ('active', 'defaulted')
        and public.can_access_loan(l.id)), '[]'::jsonb));
end $$;
revoke execute on function public.get_collection_quote(uuid, date) from public, anon;
grant execute on function public.get_collection_quote(uuid, date) to authenticated, service_role;

-- every payment receipt says which collection it belongs to
create or replace function public.lf_receipt_data(p_payment_id uuid, p_receipt_number text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'receipt_number', p_receipt_number,
    'payment_number', pay.payment_number,
    'payment_date', pay.payment_date,
    'recorded_at', pay.created_at,
    'issued_at', now(),
    'payment_type', pay.payment_type,
    'amount', pay.amount,
    'atm_withdrawal', pay.atm_withdrawal,
    'cash_returned', case when pay.atm_withdrawal is not null then pay.atm_withdrawal - pay.amount end,
    'collection_id', pay.collection_id,
    'method', pay.method,
    'reference_no', pay.reference_no,
    'principal_paid', pay.principal_applied,
    'interest_paid', pay.interest_applied,
    'charges_paid', pay.charges_applied,
    'penalty_paid', pay.penalty_applied,
    'interest_rebated', pay.interest_rebated,
    'installments', coalesce((select jsonb_agg(jsonb_build_object('installment_no', li.installment_no, 'due_date', li.due_date,
                                       'amount', pa.total_amount, 'status', li.status) order by li.installment_no)
                              from public.payment_allocations pa join public.loan_installments li on li.id = pa.installment_id
                              where pa.payment_id = pay.id and not pa.is_reversal), '[]'::jsonb),
    'remaining_balance', l.total_outstanding,
    'outstanding_principal', l.outstanding_principal,
    'loan_number', l.loan_number,
    'loan_type', l.loan_type,
    'loan_status', l.status,
    'borrower_name', b.full_name,
    'borrower_code', b.borrower_code,
    'collector_name', coalesce(rc.full_name, rb.full_name),
    'recorded_by', rb.full_name,
    'company', jsonb_build_object('name', o.name, 'legal_name', o.legal_name, 'address',
                 concat_ws(', ', nullif(o.address, ''), nullif(o.city, ''), nullif(o.province, ''), nullif(o.zip_code, '')),
                 'phone', o.contact_phone, 'email', o.contact_email, 'tin', o.tin, 'registration_no', o.registration_no),
    'footer_note', public.lf_settings(o.id) #>> '{receipt,footer_note}')
  from public.loan_payments pay
  join public.loans l on l.id = pay.loan_id
  join public.borrowers b on b.id = pay.borrower_id
  join public.organizations o on o.id = pay.organization_id
  left join public.user_profiles rc on rc.id = pay.received_by
  left join public.user_profiles rb on rb.id = pay.recorded_by
  where pay.id = p_payment_id
$$;

-- The one receipt of a collection: each loan with what was deducted and what is left on it, then
-- the withdrawal, the total deducted and the cash handed back.
create or replace function public.lf_collection_receipt_data(p_collection_id uuid, p_labels jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'collection_id', c.id,
    'payment_date', c.payment_date,
    'recorded_at', c.created_at,
    'issued_at', now(),
    'method', c.method,
    'reference_no', c.reference_no,
    'atm_withdrawal', c.atm_withdrawal,
    'total_amount', c.total_amount,
    'cash_returned', case when c.atm_withdrawal is not null then c.atm_withdrawal - c.total_amount end,
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
          'payment_id', pay.id, 'payment_number', pay.payment_number, 'receipt_number', r.receipt_number,
          'loan_id', l.id, 'loan_number', l.loan_number, 'loan_type', l.loan_type,
          'label', coalesce(p_labels ->> l.id::text, case when l.loan_type = 'cash_advance' then 'Cash advance' else 'Loan' end),
          'amount', pay.amount, 'payment_type', pay.payment_type,
          'principal_paid', pay.principal_applied, 'interest_paid', pay.interest_applied,
          'charges_paid', pay.charges_applied, 'penalty_paid', pay.penalty_applied,
          'remaining_balance', pay.balance_after, 'loan_status', l.status,
          'installments', coalesce(r.data -> 'installments', '[]'::jsonb))
        order by (l.loan_type = 'cash_advance'), l.created_at, l.loan_number)
      from public.loan_payments pay
      join public.loans l on l.id = pay.loan_id
      left join public.payment_receipts r on r.payment_id = pay.id
      where pay.collection_id = c.id), '[]'::jsonb),
    'borrower_name', b.full_name,
    'borrower_code', b.borrower_code,
    'collector_name', coalesce(rc.full_name, rb.full_name),
    'recorded_by', rb.full_name,
    'company', jsonb_build_object('name', o.name, 'legal_name', o.legal_name, 'address',
                 concat_ws(', ', nullif(o.address, ''), nullif(o.city, ''), nullif(o.province, ''), nullif(o.zip_code, '')),
                 'phone', o.contact_phone, 'email', o.contact_email, 'tin', o.tin, 'registration_no', o.registration_no),
    'footer_note', public.lf_settings(o.id) #>> '{receipt,footer_note}')
  from public.payment_collections c
  join public.borrowers b on b.id = c.borrower_id
  join public.organizations o on o.id = c.organization_id
  left join public.user_profiles rc on rc.id = c.received_by
  left join public.user_profiles rb on rb.id = c.recorded_by
  where c.id = p_collection_id
$$;
revoke execute on function public.lf_collection_receipt_data(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.lf_collection_receipt_data(uuid, jsonb) to service_role;

create or replace function public.lf_collection_result(p_collection_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'collection_id', c.id, 'borrower_id', c.borrower_id, 'payment_date', c.payment_date,
    'total_amount', c.total_amount, 'atm_withdrawal', c.atm_withdrawal,
    'cash_returned', case when c.atm_withdrawal is not null then c.atm_withdrawal - c.total_amount end,
    'payments', coalesce((
      select jsonb_agg(public.lf_payment_result(pay.id) || jsonb_build_object(
          'loan_id', pay.loan_id, 'loan_number', l.loan_number,
          'label', (select x ->> 'label' from jsonb_array_elements(coalesce(c.data -> 'lines', '[]'::jsonb)) x where x ->> 'payment_id' = pay.id::text))
        order by (l.loan_type = 'cash_advance'), l.created_at, l.loan_number)
      from public.loan_payments pay join public.loans l on l.id = pay.loan_id
      where pay.collection_id = c.id), '[]'::jsonb),
    'duplicate', false)
  from public.payment_collections c
  where c.id = p_collection_id
$$;
revoke execute on function public.lf_collection_result(uuid) from public, anon, authenticated;
grant execute on function public.lf_collection_result(uuid) to service_role;

-- p: { idempotency_key, payment_date, method, reference_no, notes, received_by, atm_withdrawal,
--      items: [{ loan_id, amount, payment_type?, installment_id? }] }
create or replace function public.record_collection(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('payments.record');
  v_key uuid;
  v_date date;
  v_atm numeric;
  v_total numeric := 0;
  v_amount numeric;
  v_method text := coalesce(nullif(p->>'method', ''), 'cash');
  v_ref text := nullif(trim(p->>'reference_no'), '');
  v_items jsonb := coalesce(p->'items', '[]'::jsonb);
  v_item jsonb;
  v_loan_ids uuid[] := '{}';
  v_loan uuid;
  v_borrower uuid;
  v_labels jsonb;
  v_id uuid;
  v_existing uuid;
  v_n integer := 0;
begin
  if v_method = 'renewal' then
    raise exception 'Renewal settlements are posted automatically when the renewal loan is released' using errcode = '22023';
  end if;
  begin
    v_key := (p->>'idempotency_key')::uuid;
    v_date := coalesce(nullif(p->>'payment_date', '')::date, public.lf_today(v_org));
  exception when others then
    raise exception 'Invalid payment input' using errcode = '22023';
  end;
  if v_key is null then raise exception 'An idempotency key is required' using errcode = '22023'; end if;

  select id into v_existing from public.payment_collections where organization_id = v_org and idempotency_key = v_key;
  if found then return public.lf_collection_result(v_existing) || jsonb_build_object('duplicate', true); end if;

  if jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Choose at least one loan to collect' using errcode = '22023';
  end if;
  for v_item in select * from jsonb_array_elements(v_items) loop
    begin
      v_loan := (v_item->>'loan_id')::uuid;
      v_amount := round((v_item->>'amount')::numeric, 2);
    exception when others then
      raise exception 'Invalid payment input' using errcode = '22023';
    end;
    if v_loan is null then raise exception 'Invalid payment input' using errcode = '22023'; end if;
    if v_amount is null or v_amount <= 0 then raise exception 'Every amount collected must be greater than zero' using errcode = '22023'; end if;
    if v_loan = any (v_loan_ids) then raise exception 'A loan is listed twice in this collection' using errcode = '22023'; end if;
    v_loan_ids := v_loan_ids || v_loan;
    v_total := v_total + v_amount;
  end loop;

  -- lock the loans in a fixed order, then check that they are one borrower's loans
  perform 1 from public.loans where id = any (v_loan_ids) and organization_id = v_org order by id for update;
  if (select count(*) from public.loans l where l.id = any (v_loan_ids) and l.organization_id = v_org and public.can_access_loan(l.id))
     <> array_length(v_loan_ids, 1) then
    raise exception 'Loan not found' using errcode = '22023';
  end if;
  if (select count(distinct borrower_id) from public.loans where id = any (v_loan_ids)) <> 1 then
    raise exception 'The loans in one collection must belong to the same borrower' using errcode = '22023';
  end if;
  select borrower_id into v_borrower from public.loans where id = v_loan_ids[1];

  if nullif(trim(p->>'atm_withdrawal'), '') is not null then
    begin
      v_atm := round((p->>'atm_withdrawal')::numeric, 2);
    exception when others then
      raise exception 'Enter the ATM withdrawal as an amount in pesos' using errcode = '22023';
    end;
    if v_atm <= 0 then raise exception 'The ATM withdrawal must be greater than zero' using errcode = '22023'; end if;
    if v_atm < v_total then
      raise exception 'The ATM withdrawal (PHP %) cannot be less than the total deducted (PHP %)',
        to_char(v_atm, 'FM999,999,990.00'), to_char(v_total, 'FM999,999,990.00') using errcode = '22023';
    end if;
  end if;

  -- names as they stand before posting: a loan paid off by this collection keeps its name on the receipt
  v_labels := public.lf_loan_labels(v_org, v_borrower);

  insert into public.payment_collections (organization_id, borrower_id, payment_date, method, reference_no, notes,
    atm_withdrawal, total_amount, idempotency_key, received_by, recorded_by)
  values (v_org, v_borrower, v_date, v_method, v_ref, nullif(p->>'notes', ''), v_atm, v_total, v_key,
    coalesce(nullif(p->>'received_by', '')::uuid, auth.uid()), auth.uid())
  on conflict (organization_id, idempotency_key) do nothing
  returning id into v_id;
  if v_id is null then
    -- the same submission was posted a moment ago by another request
    select id into v_existing from public.payment_collections where organization_id = v_org and idempotency_key = v_key;
    return public.lf_collection_result(v_existing) || jsonb_build_object('duplicate', true);
  end if;

  perform set_config('lendflow.atm_withdrawal', '', true);
  perform set_config('lendflow.collection_id', v_id::text, true);
  for v_item in select * from jsonb_array_elements(v_items) loop
    v_n := v_n + 1;
    v_loan := (v_item->>'loan_id')::uuid;
    begin
      perform public.lf_record_payment(v_org, jsonb_build_object(
        'loan_id', v_loan,
        'amount', round((v_item->>'amount')::numeric, 2),
        'payment_date', v_date,
        'method', v_method,
        -- one transaction reference pays the whole collection: the first payment carries it
        'reference_no', case when v_n = 1 then v_ref end,
        'notes', nullif(p->>'notes', ''),
        'payment_type', coalesce(nullif(v_item->>'payment_type', ''), 'regular'),
        'installment_id', nullif(v_item->>'installment_id', ''),
        'received_by', nullif(p->>'received_by', ''),
        'idempotency_key', md5(v_key::text || ':' || v_loan::text)::uuid), true);
    exception when others then
      perform set_config('lendflow.collection_id', '', true);
      raise exception '% (%): %', coalesce(v_labels ->> v_loan::text, 'Loan'),
        (select loan_number from public.loans where id = v_loan), sqlerrm using errcode = sqlstate;
    end;
  end loop;
  perform set_config('lendflow.collection_id', '', true);

  update public.payment_collections set data = public.lf_collection_receipt_data(v_id, v_labels) where id = v_id;
  return public.lf_collection_result(v_id);
end $$;
revoke execute on function public.record_collection(jsonb) from public, anon;
grant execute on function public.record_collection(jsonb) to authenticated, service_role;

-- both apps re-read the affected screens when a collection is posted
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'payment_collections') then
    begin
      alter publication supabase_realtime add table public.payment_collections;
    exception when others then
      raise notice 'could not add payment_collections to supabase_realtime: %', sqlerrm;
    end;
  end if;
end $$;
