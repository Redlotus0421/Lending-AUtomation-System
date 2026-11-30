-- =============================================================================
-- LendFlow — Optional co-maker, Cash Advance loans and per-loan interest rates
--
-- 1. Co-maker is optional
--    * loans.without_co_maker: the loan is made without the borrower's co-maker even
--      when one is on file (create/update_simplified_loan: include_co_maker = false).
--    * Without a co-maker the agreement has no co-maker signer and the render data
--      carries no co-maker (the PDF template drops the co-maker clause and signature).
--
-- 2. Cash Advance (CA)
--    * loans.loan_type: 'installment' (default) or 'cash_advance'.
--    * A cash advance is repaid in ONE payment on the collection date chosen by the
--      lender (1 to settings.simplified.cash_advance_max_days days after release).
--      Interest = amount × rate, a ONE-TIME charge for the whole period (not monthly).
--      It has its own processing fee (settings.simplified.cash_advance_fee_type/value). The schedule
--      has a single installment, so payments (full or partial), penalties, overdue
--      tracking, settlement and renewal work exactly as for other loans.
--    * compute_loan_schedule labels cash advances (duration in days, effective rate
--      for the actual number of days) on top of the existing engine.
--
-- 3. Per-loan interest rate
--    * The business default rate is prefilled. The owner may always enter another rate
--      for an individual loan (new, additional, renewal, cash advance); other roles need
--      the new permission loans.override_rate (given to the admin role by default). It
--      never changes the settings or other loans. The rate is part of the frozen terms: once signed it
--      changes only through a new agreement (voided + re-signed before release, or a
--      reschedule amendment after release).
--
-- Existing loans keep loan_type 'installment' and their co-maker settings.
-- =============================================================================

alter table public.loans
  add column loan_type text not null default 'installment' check (loan_type in ('installment', 'cash_advance')),
  add column without_co_maker boolean not null default false;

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

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
create or replace function public.lf_default_settings()
returns jsonb language sql immutable as $$
  select '{
    "interest": {
      "flat_enabled": true, "diminishing_enabled": true, "default_method": "flat",
      "default_rate": 2, "default_rate_period": "monthly",
      "rate_presets": [1, 1.5, 2, 2.5, 3, 3.5, 4, 5],
      "rate_periods": ["monthly", "yearly"],
      "day_count": "30/360", "rounding": "centavo"
    },
    "repayment": {
      "frequencies": ["monthly", "semimonthly", "weekly", "daily"], "default_frequency": "monthly",
      "first_due_rule": "one_period", "grace_days": 0,
      "early_settlement_rule": "prorated",
      "allocation_order": ["penalty", "charges", "interest", "principal"],
      "charges_treatment": "deducted",
      "require_separate_approver": false
    },
    "penalty": { "enabled": true, "type": "percent_monthly", "rate": 3, "grace_days": 3 },
    "agreement": {
      "default_template_id": null, "signing_order": "borrower_first",
      "require_lender_signature": true, "witness_count": 0,
      "identity_verification": "dob", "link_expiry_hours": 72
    },
    "security": { "session_timeout_minutes": 60, "password_min_length": 10, "audit_logging": true },
    "receipt": { "footer_note": "This is a system-generated acknowledgement receipt. Please keep it for your records." },
    "simplified": {
      "allow_rate_override": false, "default_term": 6,
      "processing_fee_type": "none", "processing_fee_value": 0,
      "approve_on_create": true,
      "allow_multiple_loans": false, "max_active_loans": 3,
      "cash_advance_enabled": true, "cash_advance_rate": 5, "cash_advance_default_days": 15, "cash_advance_max_days": 60,
      "cash_advance_fee_type": "none", "cash_advance_fee_value": 0
    }
  }'::jsonb
$$;

create or replace function public.update_settings(p_section text, p_values jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('settings.manage');
  v_allowed text[] := array['interest', 'repayment', 'penalty', 'agreement', 'security', 'receipt', 'simplified'];
  v_current jsonb;
begin
  if not (p_section = any (v_allowed)) then raise exception 'Unknown settings section "%"', p_section using errcode = '22023'; end if;
  if jsonb_typeof(p_values) <> 'object' then raise exception 'Settings must be an object' using errcode = '22023'; end if;
  if p_section = 'interest' and coalesce((p_values->>'flat_enabled')::boolean, true) = false
     and coalesce((p_values->>'diminishing_enabled')::boolean, true) = false then
    raise exception 'At least one interest method must remain enabled' using errcode = '22023';
  end if;
  if p_section = 'repayment' and p_values ? 'allocation_order' and not (
       jsonb_typeof(p_values->'allocation_order') = 'array' and jsonb_array_length(p_values->'allocation_order') = 4
       and p_values->'allocation_order' ?& array['penalty', 'charges', 'interest', 'principal']) then
    raise exception 'Allocation order must list penalty, charges, interest and principal exactly once' using errcode = '22023';
  end if;
  if p_section = 'agreement' and p_values ? 'signing_order' and p_values->>'signing_order' not in ('borrower_first', 'lender_first', 'any') then
    raise exception 'Invalid signing order' using errcode = '22023';
  end if;
  if p_section = 'simplified' then
    if p_values ? 'processing_fee_type' and p_values->>'processing_fee_type' not in ('none', 'fixed', 'percent') then
      raise exception 'Invalid processing fee type' using errcode = '22023';
    end if;
    if p_values ? 'processing_fee_value' and (jsonb_typeof(p_values->'processing_fee_value') <> 'number'
       or (p_values->>'processing_fee_value')::numeric < 0
       or (p_values->>'processing_fee_type' = 'percent' and (p_values->>'processing_fee_value')::numeric > 50)) then
      raise exception 'Processing fee must be a non-negative number (at most 50%% when it is a percentage)' using errcode = '22023';
    end if;
    if p_values ? 'default_term' and (jsonb_typeof(p_values->'default_term') <> 'number'
       or (p_values->>'default_term')::numeric <> trunc((p_values->>'default_term')::numeric)
       or (p_values->>'default_term')::integer not between 1 and 3660) then
      raise exception 'Default duration must be a whole number of installments from 1 to 3,660' using errcode = '22023';
    end if;
    if p_values ? 'allow_multiple_loans' and jsonb_typeof(p_values->'allow_multiple_loans') <> 'boolean' then
      raise exception 'allow_multiple_loans must be true or false' using errcode = '22023';
    end if;
    if p_values ? 'max_active_loans' and (jsonb_typeof(p_values->'max_active_loans') <> 'number'
       or (p_values->>'max_active_loans')::numeric <> trunc((p_values->>'max_active_loans')::numeric)
       or (p_values->>'max_active_loans')::integer not between 1 and 20) then
      raise exception 'The maximum number of active loans per borrower must be a whole number from 1 to 20' using errcode = '22023';
    end if;
    if p_values ? 'cash_advance_enabled' and jsonb_typeof(p_values->'cash_advance_enabled') <> 'boolean' then
      raise exception 'cash_advance_enabled must be true or false' using errcode = '22023';
    end if;
    if p_values ? 'cash_advance_rate' and (jsonb_typeof(p_values->'cash_advance_rate') <> 'number'
       or (p_values->>'cash_advance_rate')::numeric < 0 or (p_values->>'cash_advance_rate')::numeric > 100) then
      raise exception 'The cash advance rate must be a number from 0 to 100' using errcode = '22023';
    end if;
    if p_values ? 'cash_advance_fee_type' and p_values->>'cash_advance_fee_type' not in ('none', 'fixed', 'percent') then
      raise exception 'Invalid cash advance fee type' using errcode = '22023';
    end if;
    if p_values ? 'cash_advance_fee_value' and (jsonb_typeof(p_values->'cash_advance_fee_value') <> 'number'
       or (p_values->>'cash_advance_fee_value')::numeric < 0
       or (coalesce(p_values->>'cash_advance_fee_type', 'none') = 'percent' and (p_values->>'cash_advance_fee_value')::numeric > 50)) then
      raise exception 'The cash advance fee must be a non-negative number (at most 50%% when it is a percentage)' using errcode = '22023';
    end if;
    if p_values ? 'cash_advance_max_days' and (jsonb_typeof(p_values->'cash_advance_max_days') <> 'number'
       or (p_values->>'cash_advance_max_days')::numeric <> trunc((p_values->>'cash_advance_max_days')::numeric)
       or (p_values->>'cash_advance_max_days')::integer not between 1 and 365) then
      raise exception 'The longest cash advance must be a whole number of days from 1 to 365' using errcode = '22023';
    end if;
    if p_values ? 'cash_advance_default_days' and (jsonb_typeof(p_values->'cash_advance_default_days') <> 'number'
       or (p_values->>'cash_advance_default_days')::numeric <> trunc((p_values->>'cash_advance_default_days')::numeric)
       or (p_values->>'cash_advance_default_days')::integer not between 1 and 365) then
      raise exception 'The default cash advance period must be a whole number of days from 1 to 365' using errcode = '22023';
    end if;
  end if;
  insert into public.system_settings (organization_id, settings) values (v_org, '{}'::jsonb) on conflict do nothing;
  select settings into v_current from public.system_settings where organization_id = v_org for update;
  update public.system_settings
  set settings = jsonb_set(v_current, array[p_section], coalesce(v_current -> p_section, '{}'::jsonb) || p_values, true),
      updated_by = auth.uid(), updated_at = now()
  where organization_id = v_org;
  return public.lf_settings(v_org);
end $$;

-- ---------------------------------------------------------------------------
-- Permission: change the interest rate of an individual loan (owners always can)
-- ---------------------------------------------------------------------------
create or replace function public.lf_all_permissions()
returns text[] language sql immutable as $$
  select array[
    'dashboard.view',
    'borrowers.view', 'borrowers.view_all', 'borrowers.create', 'borrowers.edit', 'borrowers.archive', 'borrowers.view_sensitive',
    'loans.view', 'loans.view_all', 'loans.create', 'loans.approve', 'loans.release', 'loans.cancel', 'loans.manage',
    'agreements.view', 'agreements.generate', 'agreements.sign_lender',
    'payments.view', 'payments.record', 'payments.reverse', 'payments.adjust',
    'collections.assign', 'reports.view',
    'products.manage', 'templates.manage', 'users.manage', 'settings.manage', 'audit.view',
    'loans.override_rate'
  ]
$$;

create or replace function public.lf_default_role_permissions(p_role public.app_role)
returns text[] language sql immutable as $$
  select case p_role
    when 'owner' then public.lf_all_permissions()
    when 'admin' then array[
      'dashboard.view', 'borrowers.view', 'borrowers.view_all', 'borrowers.create', 'borrowers.edit', 'borrowers.archive',
      'borrowers.view_sensitive', 'loans.view', 'loans.view_all', 'loans.create', 'loans.approve', 'loans.release', 'loans.cancel',
      'loans.manage', 'agreements.view', 'agreements.generate', 'agreements.sign_lender', 'payments.view', 'payments.record',
      'payments.reverse', 'payments.adjust', 'collections.assign', 'reports.view', 'templates.manage', 'loans.override_rate']
    when 'loan_officer' then array[
      'dashboard.view', 'borrowers.view', 'borrowers.create', 'borrowers.edit', 'borrowers.view_sensitive',
      'loans.view', 'loans.create', 'agreements.view', 'agreements.generate', 'payments.view']
    when 'collector' then array[
      'dashboard.view', 'borrowers.view', 'loans.view', 'payments.view', 'payments.record']
  end
$$;

-- existing businesses: their admin role may change rates per loan (owners already can);
-- other roles get it only when the owner grants it in Users & Staff
insert into public.role_permissions (organization_id, role, permission)
select o.id, 'admin', 'loans.override_rate' from public.organizations o
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Calculation engine: cash advances on top of the existing engine
-- ---------------------------------------------------------------------------
-- The existing engine is kept unchanged as lf_compute_schedule_core. A cash advance is
-- computed by it as ONE flat installment due on the collection date (rate per month =
-- the rate for the advance, 1 installment); compute_loan_schedule then states the
-- duration in days and the effective rate for the actual number of days.
alter function public.compute_loan_schedule(jsonb) rename to lf_compute_schedule_core;

create or replace function public.compute_loan_schedule(p jsonb)
returns jsonb language plpgsql stable as $$
declare
  v jsonb;
  s jsonb;
  v_days integer;
  v_fc numeric;
  v_net numeric;
begin
  if coalesce(p->>'loan_type', 'installment') <> 'cash_advance' then
    return public.lf_compute_schedule_core(p);
  end if;
  if coalesce(nullif(p->>'term_count', '')::integer, 0) <> 1 or nullif(p->>'term_months', '') is not null
     or coalesce(p->>'interest_method', 'flat') <> 'flat' or coalesce(p->>'repayment_frequency', 'monthly') <> 'monthly'
     or coalesce(p->>'rate_period', 'monthly') <> 'monthly' or nullif(p->>'first_due_date', '') is null then
    raise exception 'A cash advance is repaid in one payment on its collection date' using errcode = '22023';
  end if;
  v := public.lf_compute_schedule_core(p);
  s := v->'summary';
  v_days := (s->>'first_due_date')::date - (s->>'release_date')::date;
  v_fc := (s->>'finance_charge')::numeric;
  v_net := (s->>'net_proceeds')::numeric;
  s := s || jsonb_build_object(
    'loan_type', 'cash_advance',
    'term_days', v_days,
    'rate_basis', 'per_advance',
    'duration_label', format('%s day%s (one payment on %s)', v_days, case when v_days = 1 then '' else 's' end,
                             to_char((s->>'first_due_date')::date, 'FMMonth FMDD, YYYY')),
    'eir_periodic_pct', round(v_fc / v_net * 100, 6),
    'eir_monthly_pct', round(v_fc / v_net * 30 / v_days * 100, 4),
    'eir_annual_nominal_pct', round(v_fc / v_net * 365 / v_days * 100, 4),
    'effective_annual_rate_pct', round(((power((1 + v_fc / v_net)::double precision, (365.0 / v_days)::double precision) - 1) * 100)::numeric, 4));
  return v || jsonb_build_object(
    'summary', s,
    'disclosures', jsonb_build_array(
      format('Cash advance: one payment of PHP %s due on %s, %s day%s after release.',
             to_char((s->>'total_repayment')::numeric, 'FM999,999,999,990.00'), s->>'first_due_date', v_days,
             case when v_days = 1 then '' else 's' end),
      format('Interest: %s%% of the amount advanced, a one-time charge for the whole %s-day period (not a monthly rate): PHP %s.',
             public.lf_fmt_num((s->>'interest_rate')::numeric), v_days, to_char((s->>'total_interest')::numeric, 'FM999,999,999,990.00')),
      format('Cost for the %s days: %s%% of the net amount (equivalent to about %s%% per month, for comparison only).', v_days,
             public.lf_fmt_num(round(v_fc / v_net * 100, 4)), public.lf_fmt_num(round(v_fc / v_net * 30 / v_days * 100, 4))),
      format('Fees and charges of PHP %s are %s.', to_char((s->>'total_charges')::numeric, 'FM999,999,999,990.00'),
             case when s->>'charges_treatment' = 'added' then 'added to the payment' else 'deducted from the amount released' end),
      'Partial payments are accepted; any unpaid amount after the collection date is overdue and penalties apply under the agreement.'));
end $$;

-- the loan's type is part of its frozen terms (agreements recompute it from the loan record)
create or replace function public.lf_loan_params(l public.loans)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'product_id', l.product_id, 'principal', l.principal, 'interest_method', l.interest_method,
    'interest_rate', l.interest_rate, 'rate_period', l.rate_period, 'repayment_frequency', l.repayment_frequency,
    'term_count', l.term_count, 'term_months', l.term_months, 'release_date', l.release_date, 'first_due_date', l.first_due_date,
    'pay_days', to_jsonb(l.pay_days),
    'day_count', l.day_count, 'rounding', l.rounding,
    'processing_fee_type', l.processing_fee_type, 'processing_fee_value', l.processing_fee_value,
    'other_charges', l.other_charges, 'other_charges_description', l.other_charges_description,
    'charges_treatment', l.charges_treatment,
    'penalty_enabled', l.penalty_enabled, 'penalty_type', l.penalty_type, 'penalty_rate', l.penalty_rate,
    'penalty_grace_days', l.penalty_grace_days, 'allocation_order', to_jsonb(l.allocation_order),
    'signing_order', l.signing_order, 'witness_count', l.witness_count,
    'agreement_template_id', l.agreement_template_id,
    'loan_type', l.loan_type)
$$;

-- ---------------------------------------------------------------------------
-- Simplified parameters: per-loan rate (always allowed) and cash advances
-- ---------------------------------------------------------------------------
create or replace function public.lf_simplified_params(p_org uuid, p jsonb)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  s jsonb := public.lf_settings(p_org);
  ss jsonb := coalesce(s -> 'simplified', '{}'::jsonb);
  v_rate numeric;
  v_freq text := coalesce(nullif(p->>'repayment_frequency', ''), s #>> '{repayment,default_frequency}');
  v_ca boolean := coalesce(p->>'loan_type', 'installment') = 'cash_advance';
  v_default numeric;
  v_due date;
  v_days integer;
  v_max integer;
begin
  if coalesce(p->>'loan_type', 'installment') not in ('installment', 'cash_advance') then
    raise exception 'Unknown loan type' using errcode = '22023';
  end if;
  -- the business default is prefilled; the owner (or a role with loans.override_rate) may
  -- agree another rate for this loan only
  v_default := case when v_ca then coalesce((ss->>'cash_advance_rate')::numeric, (s #>> '{interest,default_rate}')::numeric)
                    else (s #>> '{interest,default_rate}')::numeric end;
  v_rate := coalesce(nullif(p->>'interest_rate', '')::numeric, v_default);
  if v_rate < 0 or v_rate > 100 then
    raise exception 'Enter an interest rate from 0 to 100%%' using errcode = '22023';
  end if;
  if v_rate is distinct from v_default and auth.uid() is not null and not public.has_permission('loans.override_rate') then
    raise exception 'Your role cannot change the interest rate (business rate %). Ask the owner, or an administrator who can grant "Change the interest rate per loan".',
      public.lf_fmt_num(v_default) || '%' using errcode = '42501';
  end if;

  if v_ca then
    if not coalesce((ss->>'cash_advance_enabled')::boolean, true) then
      raise exception 'Cash advances are turned off in your business settings' using errcode = '42501';
    end if;
    v_due := coalesce(nullif(p->>'collection_date', ''), nullif(p->>'first_due_date', ''))::date;
    if v_due is null then raise exception 'Choose the collection date of the cash advance' using errcode = '22023'; end if;
    v_days := v_due - public.lf_today(p_org);
    v_max := coalesce((ss->>'cash_advance_max_days')::integer, 60);
    if v_days < 1 then raise exception 'The collection date must be after today' using errcode = '22023'; end if;
    if v_days > v_max then
      raise exception 'A cash advance is collected within % days (your business settings); choose an earlier date or create an installment loan', v_max
        using errcode = '22023';
    end if;
    return public.lf_build_loan_params(p_org, jsonb_build_object(
      'principal', p->'principal',
      'term_count', 1,
      'interest_rate', v_rate,
      'interest_method', 'flat',
      'rate_period', 'monthly',
      'repayment_frequency', 'monthly',
      'release_date', public.lf_today(p_org),
      'first_due_date', v_due,
      'day_count', '30/360',
      -- cash advances have their own fee (none by default)
      'processing_fee_type', coalesce(ss->>'cash_advance_fee_type', 'none'),
      'processing_fee_value', case when coalesce(ss->>'cash_advance_fee_type', 'none') = 'none' then 0
                                   else coalesce((ss->>'cash_advance_fee_value')::numeric, 0) end,
      'other_charges', 0,
      'charges_treatment', s #>> '{repayment,charges_treatment}')) || jsonb_build_object('loan_type', 'cash_advance');
  end if;

  -- staff may pick any repayment frequency the business has enabled (e.g. monthly or semi-monthly)
  if not coalesce((s #> '{repayment,frequencies}') ? v_freq, false) and v_freq is distinct from s #>> '{repayment,default_frequency}' then
    raise exception 'Repayment frequency "%" is not enabled in your business settings', v_freq using errcode = '22023';
  end if;
  if nullif(p->>'term_count', '') is null and nullif(p->>'term_months', '') is null then
    raise exception 'Enter the repayment period in months' using errcode = '22023';
  end if;
  return public.lf_build_loan_params(p_org, jsonb_build_object(
    'principal', p->'principal',
    'term_count', p->'term_count',
    'term_months', p->'term_months',
    'interest_rate', v_rate,
    'interest_method', s #>> '{interest,default_method}',
    'rate_period', s #>> '{interest,default_rate_period}',
    'repayment_frequency', v_freq,
    'release_date', public.lf_today(p_org),
    'first_due_date', nullif(p->>'first_due_date', ''),
    'pay_days', p->'pay_days',
    'processing_fee_type', coalesce(ss->>'processing_fee_type', 'none'),
    'processing_fee_value', coalesce((ss->>'processing_fee_value')::numeric, 0),
    'other_charges', 0,
    'charges_treatment', s #>> '{repayment,charges_treatment}')) || jsonb_build_object('loan_type', 'installment');
end $$;

-- ---------------------------------------------------------------------------
-- Loan creation and editing: loan type and co-maker choice are part of the terms
-- ---------------------------------------------------------------------------
create or replace function public.lf_loan_mode_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_mode text;
begin
  if tg_op = 'INSERT' then
    select lending_mode into v_mode from public.organizations where id = new.organization_id;
    if not new.is_demo and new.lending_mode is distinct from v_mode then
      raise exception '%', case when v_mode = 'simplified'
        then 'This business uses Simplified Lending. Create loans with the simplified New Loan / Reloan workflow.'
        else 'This business uses Complete Lending. Simplified loans are not enabled for this account.' end
        using errcode = '42501';
    end if;
    return new;
  end if;
  if new.lending_mode is distinct from old.lending_mode then
    raise exception 'The lending mode of a loan cannot be changed' using errcode = '42501';
  end if;
  if new.client_request_id is distinct from old.client_request_id then
    raise exception 'The request key of a loan cannot be changed' using errcode = '42501';
  end if;
  if old.lending_mode = 'simplified' and (
       new.principal is distinct from old.principal or new.interest_rate is distinct from old.interest_rate
       or new.interest_method is distinct from old.interest_method or new.rate_period is distinct from old.rate_period
       or new.repayment_frequency is distinct from old.repayment_frequency or new.term_count is distinct from old.term_count
       or new.processing_fee_type is distinct from old.processing_fee_type or new.processing_fee_value is distinct from old.processing_fee_value
       or new.other_charges is distinct from old.other_charges or new.charges_treatment is distinct from old.charges_treatment
       or new.product_id is distinct from old.product_id or new.borrower_id is distinct from old.borrower_id
       or new.loan_type is distinct from old.loan_type or new.without_co_maker is distinct from old.without_co_maker
       or new.first_due_date is distinct from old.first_due_date)
     and not (old.status = 'draft' and new.borrower_id is not distinct from old.borrower_id
              and current_setting('lendflow.simplified_edit', true) = 'on') then
    raise exception 'Simplified loans cannot be edited after creation. Cancel this loan and create a new one with the correct amount or duration.'
      using errcode = '22023';
  end if;
  return new;
end $$;

create or replace function public.lf_simplified_result(p_loan uuid, p_duplicate boolean default false)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'status', l.status, 'approved', l.approved_at is not null,
    'transaction_type', case when exists (select 1 from public.loan_renewals r where r.new_loan_id = l.id and r.status in ('pending', 'settled'))
                             then 'renewal' when a.source = 'additional' then 'additional' else 'new' end,
    'renewal_deduction', coalesce(rn.total, 0), 'net_release', l.net_proceeds - coalesce(rn.total, 0),
    'net_proceeds', l.net_proceeds, 'borrower_id', l.borrower_id,
    'renew_loan_ids', coalesce(rn.ids, '[]'::jsonb), 'duplicate', p_duplicate,
    'loan_type', l.loan_type, 'include_co_maker', not l.without_co_maker)
  from public.loans l
  left join public.loan_applications a on a.loan_id = l.id
  left join lateral (select sum(coalesce(r.settled_amount, r.quoted_amount)) as total, jsonb_agg(r.old_loan_id order by r.created_at) as ids
                     from public.loan_renewals r where r.new_loan_id = l.id and r.status in ('pending', 'settled')) rn on true
  where l.id = p_loan
$$;

create or replace function public.create_simplified_loan(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.create');
  v_uid uuid := auth.uid();
  v_settings jsonb;
  v_type text := coalesce(nullif(p->>'transaction_type', ''), 'new');
  v_key uuid := nullif(p->>'idempotency_key', '')::uuid;
  v_draft boolean := coalesce((p->>'save_as_draft')::boolean, false);
  v_renew uuid[];
  v_existing uuid;
  b public.borrowers%rowtype;
  v_params jsonb;
  v_calc jsonb;
  s jsonb;
  v_quote jsonb;
  v_deduction numeric := 0;
  v_net numeric;
  v_line jsonb;
  v_id uuid;
  v_number text;
  v_today date;
begin
  perform public.lf_require_mode(v_org, 'simplified');
  if v_type not in ('new', 'additional', 'renewal') then raise exception 'Unknown transaction type' using errcode = '22023'; end if;

  -- the same request sent twice (double tap, retry after a lost response) returns the first loan
  if v_key is not null then
    perform pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || v_key::text, 0));
    select id into v_existing from public.loans where organization_id = v_org and client_request_id = v_key;
    if found then return public.lf_simplified_result(v_existing, true); end if;
  end if;

  v_settings := public.lf_settings(v_org);
  v_today := public.lf_today(v_org);

  -- the borrower row lock serializes loan creation per borrower (capacity check below)
  select * into b from public.borrowers where id = nullif(p->>'borrower_id', '')::uuid and organization_id = v_org for update;
  if not found or not public.can_access_borrower(b.id) then raise exception 'Borrower not found' using errcode = '22023'; end if;
  if b.status <> 'active' then
    raise exception 'Borrower is %; loans can only be created for active borrowers', b.status using errcode = '22023';
  end if;

  v_params := public.lf_simplified_params(v_org, p);
  v_calc := public.compute_loan_schedule(v_params);
  s := v_calc->'summary';

  -- outstanding balances always come from the database
  if v_type = 'renewal' then
    v_renew := public.lf_renew_ids(p);
    v_quote := public.lf_renewal_quote(v_org, b.id, v_today, v_renew);
    for v_line in select * from jsonb_array_elements(v_quote->'loans') loop
      if v_line->>'pending_renewal_loan' is not null then
        raise exception 'Loan % is already being renewed by loan %. Cancel that renewal first.',
          v_line->>'loan_number', v_line->>'pending_renewal_loan' using errcode = '22023';
      end if;
    end loop;
    v_renew := array(select (x->>'loan_id')::uuid from jsonb_array_elements(v_quote->'loans') x);
    v_deduction := (v_quote->>'total')::numeric;
  end if;
  perform public.lf_check_loan_capacity(v_org, b.id, null, v_renew);

  v_net := (s->>'net_proceeds')::numeric - v_deduction;
  if v_net <= 0 then
    raise exception 'The new loan amount must be more than the outstanding balance of PHP % (plus any deducted fees). Net amount to release would be PHP %.',
      to_char(v_deduction, 'FM999,999,999,990.00'), to_char(v_net, 'FM999,999,999,990.00') using errcode = '22023';
  end if;

  v_number := public.lf_next_ref(v_org, 'loan', 'LN');
  insert into public.loans (
    organization_id, loan_number, borrower_id, product_id, status, lending_mode, client_request_id,
    principal, interest_method, interest_rate, rate_period, day_count, repayment_frequency, term_count,
    release_date, first_due_date, maturity_date,
    processing_fee_type, processing_fee_value, other_charges, other_charges_description, charges_treatment, rounding,
    penalty_enabled, penalty_type, penalty_rate, penalty_grace_days, allocation_order,
    installment_count, periodic_rate, processing_fee, total_charges, financed_charges, net_proceeds,
    total_interest, total_repayment, installment_amount, effective_annual_rate, eir_monthly, calc_summary,
    purpose, notes, agreement_template_id, signing_order, witness_count,
    loan_officer_id, collector_id, created_by, loan_type, without_co_maker)
  values (
    v_org, v_number, b.id, null, 'draft', 'simplified', v_key,
    (s->>'principal')::numeric, (s->>'interest_method')::public.interest_method, (s->>'interest_rate')::numeric,
    (s->>'rate_period')::public.rate_period, s->>'day_count', (s->>'repayment_frequency')::public.repayment_frequency,
    (s->>'term_count')::integer, (s->>'release_date')::date, (s->>'first_due_date')::date, (s->>'last_due_date')::date,
    s->>'processing_fee_type', (s->>'processing_fee_value')::numeric, (s->>'other_charges')::numeric,
    null, s->>'charges_treatment', s->>'rounding',
    (v_params->>'penalty_enabled')::boolean, v_params->>'penalty_type', (v_params->>'penalty_rate')::numeric,
    (v_params->>'penalty_grace_days')::integer, array(select jsonb_array_elements_text(v_params->'allocation_order')),
    (s->>'installment_count')::integer, (s->>'periodic_rate')::numeric, (s->>'processing_fee')::numeric,
    (s->>'total_charges')::numeric, (s->>'financed_charges')::numeric, (s->>'net_proceeds')::numeric,
    (s->>'total_interest')::numeric, (s->>'total_repayment')::numeric, (s->>'installment_amount')::numeric,
    nullif(s->>'effective_annual_rate_pct', '')::numeric, nullif(s->>'eir_monthly_pct', '')::numeric, s,
    coalesce(nullif(trim(p->>'purpose'), ''), case when v_params->>'loan_type' = 'cash_advance' then 'Cash advance'
             when v_type = 'renewal' then 'Loan renewal' when v_type = 'additional' then 'Additional loan' end),
    nullif(trim(p->>'notes'), ''),
    nullif(v_params->>'agreement_template_id', '')::uuid, v_params->>'signing_order', (v_params->>'witness_count')::integer,
    v_uid, null, v_uid, coalesce(v_params->>'loan_type', 'installment'), not coalesce((p->>'include_co_maker')::boolean, true))
  returning id into v_id;

  insert into public.loan_applications (organization_id, loan_id, application_number, purpose, source, requested_amount, requested_term)
  values (v_org, v_id, public.lf_next_ref(v_org, 'application', 'APP'),
          coalesce(nullif(trim(p->>'purpose'), ''), case when v_type = 'renewal' then 'Loan renewal' when v_type = 'additional' then 'Additional loan' end),
          case v_type when 'renewal' then 'renewal' when 'additional' then 'additional' else 'walk_in' end,
          (s->>'principal')::numeric, (s->>'term_count')::integer);

  if v_type = 'renewal' then
    insert into public.loan_renewals (organization_id, new_loan_id, old_loan_id, quoted_amount, quoted_contract_balance,
                                      quoted_interest_rebate, quoted_as_of, created_by)
    select v_org, v_id, (x->>'loan_id')::uuid, (x->>'payoff')::numeric, (x->>'contract_balance')::numeric,
           (x->>'interest_rebate')::numeric, v_today, v_uid
    from jsonb_array_elements(v_quote->'loans') x;

    for v_line in select * from jsonb_array_elements(v_quote->'loans') loop
      perform public.lf_system_note(v_org, (v_line->>'loan_id')::uuid, b.id,
        format('Renewal loan %s created. The payoff balance of PHP %s (as of %s) will be settled from its proceeds when it is released.',
               v_number, to_char((v_line->>'payoff')::numeric, 'FM999,999,999,990.00'), v_today));
    end loop;
  end if;

  perform public.lf_system_note(v_org, v_id, b.id, format('%s %s created (simplified lending%s) for PHP %s over %s.%s',
    case when v_params->>'loan_type' = 'cash_advance' then 'Cash advance'
         when v_type = 'renewal' then 'Renewal loan' when v_type = 'additional' then 'Additional loan' else 'Loan' end, v_number,
    case when v_draft then ', draft' else '' end,
    to_char((s->>'principal')::numeric, 'FM999,999,999,990.00'), s->>'duration_label',
    case when v_deduction > 0 then format(' Previous balance to offset: PHP %s; estimated net release PHP %s.',
      to_char(v_deduction, 'FM999,999,999,990.00'), to_char(v_net, 'FM999,999,999,990.00')) else '' end));

  insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, new_data, context)
  values (v_org, v_uid, (select full_name from public.user_profiles where id = v_uid),
          case v_type when 'renewal' then 'loan_renewal_created' when 'additional' then 'additional_loan_created' else 'simplified_loan_created' end,
          'loans', v_id::text,
          jsonb_build_object('loan_number', v_number, 'borrower_id', b.id, 'principal', s->'principal', 'term_count', s->'term_count',
                             'interest_rate', s->'interest_rate', 'net_proceeds', s->'net_proceeds',
                             'renewal_deduction', v_deduction, 'net_release', v_net, 'draft', v_draft,
                             'loan_type', coalesce(v_params->>'loan_type', 'installment'),
                             'include_co_maker', coalesce((p->>'include_co_maker')::boolean, true)),
          jsonb_build_object('lending_mode', 'simplified', 'transaction_type', v_type, 'renewal_quote', v_quote,
                             'idempotency_key', v_key));

  if not v_draft then
    -- older app versions: submit (and approve) right away
    perform public.lf_simplified_submit(v_id);
  end if;
  return public.lf_simplified_result(v_id);
end $$;

create or replace function public.update_simplified_loan(p_loan_id uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.create');
  v_uid uuid := auth.uid();
  l public.loans%rowtype;
  v_type text := coalesce(nullif(p->>'transaction_type', ''), 'new');
  v_renew uuid[];
  v_params jsonb;
  v_calc jsonb;
  s jsonb;
  v_quote jsonb := null;
  v_deduction numeric := 0;
  v_net numeric;
  v_line jsonb;
  v_signed integer;
  v_today date;
  v_voided integer := 0;
begin
  perform public.lf_require_mode(v_org, 'simplified');
  if v_type not in ('new', 'additional', 'renewal') then raise exception 'Unknown transaction type' using errcode = '22023'; end if;
  select * into l from public.loans where id = p_loan_id and organization_id = v_org for update;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found'; end if;
  if l.lending_mode <> 'simplified' then raise exception 'Only simplified loans are edited here' using errcode = '22023'; end if;
  if l.status in ('fully_signed', 'ready_for_release') then
    raise exception 'The agreement of loan % is fully signed and can no longer be changed. Cancel this loan and create a new one with the correct terms.',
      l.loan_number using errcode = '22023';
  end if;
  if l.status not in ('draft', 'pending_review', 'approved', 'awaiting_borrower_signature', 'awaiting_lender_signature') then
    raise exception 'Loan % can no longer be edited (status %)', l.loan_number, replace(l.status::text, '_', ' ') using errcode = '22023';
  end if;
  perform 1 from public.borrowers where id = l.borrower_id for update;
  v_today := public.lf_today(v_org);

  select count(*) into v_signed from public.agreement_signatures sg join public.loan_agreements a on a.id = sg.agreement_id
  where a.loan_id = l.id and a.status in ('pending_signatures', 'partially_signed');
  if v_signed > 0 and not coalesce((p->>'confirm_void_signatures')::boolean, false) then
    raise exception 'SIGNATURES_EXIST: The current agreement already has % signature(s). Changing the terms voids it; a new agreement version must be signed again by everyone.',
      v_signed using errcode = '22023';
  end if;

  v_params := public.lf_simplified_params(v_org, p || jsonb_build_object('borrower_id', l.borrower_id));
  v_calc := public.compute_loan_schedule(v_params);
  s := v_calc->'summary';
  if v_type = 'renewal' then
    v_renew := public.lf_renew_ids(p);
    v_quote := public.lf_renewal_quote(v_org, l.borrower_id, v_today, v_renew);
    for v_line in select * from jsonb_array_elements(v_quote->'loans') loop
      if v_line->>'pending_renewal_loan' is not null and v_line->>'pending_renewal_loan' <> l.loan_number then
        raise exception 'Loan % is already being renewed by loan %. Cancel that renewal first.',
          v_line->>'loan_number', v_line->>'pending_renewal_loan' using errcode = '22023';
      end if;
    end loop;
    v_renew := array(select (x->>'loan_id')::uuid from jsonb_array_elements(v_quote->'loans') x);
    v_deduction := (v_quote->>'total')::numeric;
  end if;
  perform public.lf_check_loan_capacity(v_org, l.borrower_id, l.id, v_renew);
  v_net := (s->>'net_proceeds')::numeric - v_deduction;
  if v_net <= 0 then
    raise exception 'The new loan amount must be more than the outstanding balance of PHP % (plus any deducted fees). Net amount to release would be PHP %.',
      to_char(v_deduction, 'FM999,999,999,990.00'), to_char(v_net, 'FM999,999,999,990.00') using errcode = '22023';
  end if;

  -- the agreement no longer matches: a signed one is voided (kept for the audit trail), an unsigned one superseded
  if v_signed > 0 then
    v_voided := public.lf_void_open_agreements(l.id, 'Loan terms changed after signing; a new agreement version must be signed');
  else
    update public.agreement_signing_sessions set status = 'revoked'
    where agreement_id in (select id from public.loan_agreements where loan_id = l.id and status in ('pending_signatures', 'generating', 'failed'))
      and status in ('pending', 'opened', 'verified');
    update public.loan_agreements set status = 'superseded'
    where loan_id = l.id and status in ('pending_signatures', 'generating', 'failed');
  end if;

  -- back to draft: the new terms must be confirmed (and approved) again
  update public.loans set status = 'draft', submitted_at = null, submitted_by = null,
         approved_at = null, approved_by = null, approval_notes = null
  where id = l.id;
  update public.loan_applications set decision = 'pending', decided_at = null, decided_by = null, decision_notes = null,
         submitted_at = null, submitted_by = null,
         requested_amount = (s->>'principal')::numeric, requested_term = (s->>'term_count')::integer,
         source = case v_type when 'renewal' then 'renewal' when 'additional' then 'additional' else
                    case when source in ('renewal', 'additional') then 'walk_in' else source end end,
         purpose = case when purpose in ('Loan renewal', 'Additional loan') or purpose is null then
                     case v_type when 'renewal' then 'Loan renewal' when 'additional' then 'Additional loan' end else purpose end
  where loan_id = l.id;

  perform set_config('lendflow.simplified_edit', 'on', true);
  update public.loans set
    principal = (s->>'principal')::numeric, interest_method = (s->>'interest_method')::public.interest_method,
    interest_rate = (s->>'interest_rate')::numeric, rate_period = (s->>'rate_period')::public.rate_period, day_count = s->>'day_count',
    repayment_frequency = (s->>'repayment_frequency')::public.repayment_frequency, term_count = (s->>'term_count')::integer,
    release_date = (s->>'release_date')::date, first_due_date = (s->>'first_due_date')::date, maturity_date = (s->>'last_due_date')::date,
    processing_fee_type = s->>'processing_fee_type', processing_fee_value = (s->>'processing_fee_value')::numeric,
    other_charges = (s->>'other_charges')::numeric, charges_treatment = s->>'charges_treatment', rounding = s->>'rounding',
    penalty_enabled = (v_params->>'penalty_enabled')::boolean, penalty_type = v_params->>'penalty_type',
    penalty_rate = (v_params->>'penalty_rate')::numeric, penalty_grace_days = (v_params->>'penalty_grace_days')::integer,
    allocation_order = array(select jsonb_array_elements_text(v_params->'allocation_order')),
    installment_count = (s->>'installment_count')::integer, periodic_rate = (s->>'periodic_rate')::numeric,
    processing_fee = (s->>'processing_fee')::numeric, total_charges = (s->>'total_charges')::numeric,
    financed_charges = (s->>'financed_charges')::numeric, net_proceeds = (s->>'net_proceeds')::numeric,
    total_interest = (s->>'total_interest')::numeric, total_repayment = (s->>'total_repayment')::numeric,
    installment_amount = (s->>'installment_amount')::numeric,
    effective_annual_rate = nullif(s->>'effective_annual_rate_pct', '')::numeric, eir_monthly = nullif(s->>'eir_monthly_pct', '')::numeric,
    calc_summary = s,
    loan_type = coalesce(v_params->>'loan_type', 'installment'),
    without_co_maker = not coalesce((p->>'include_co_maker')::boolean, true),
    purpose = case when purpose in ('Loan renewal', 'Additional loan', 'Cash advance') or purpose is null then
                case when v_params->>'loan_type' = 'cash_advance' then 'Cash advance'
                     when v_type = 'renewal' then 'Loan renewal' when v_type = 'additional' then 'Additional loan' end else purpose end
  where id = l.id;
  perform set_config('lendflow.simplified_edit', 'off', true);

  -- renewal selection: only the selected loans stay offset by this loan
  update public.loan_renewals set status = 'cancelled'
  where new_loan_id = l.id and status = 'pending' and not (old_loan_id = any (coalesce(v_renew, '{}'::uuid[])));
  if v_type = 'renewal' then
    for v_line in select * from jsonb_array_elements(v_quote->'loans') loop
      update public.loan_renewals set status = 'pending', quoted_amount = (v_line->>'payoff')::numeric,
             quoted_contract_balance = (v_line->>'contract_balance')::numeric,
             quoted_interest_rebate = (v_line->>'interest_rebate')::numeric, quoted_as_of = v_today
      where new_loan_id = l.id and old_loan_id = (v_line->>'loan_id')::uuid;
      if not found then
        insert into public.loan_renewals (organization_id, new_loan_id, old_loan_id, quoted_amount, quoted_contract_balance,
                                          quoted_interest_rebate, quoted_as_of, created_by)
        values (v_org, l.id, (v_line->>'loan_id')::uuid, (v_line->>'payoff')::numeric, (v_line->>'contract_balance')::numeric,
                (v_line->>'interest_rebate')::numeric, v_today, v_uid);
      end if;
    end loop;
  end if;

  perform public.lf_system_note(v_org, l.id, l.borrower_id, format('Loan details changed before signing: PHP %s over %s.%s%s',
    to_char((s->>'principal')::numeric, 'FM999,999,999,990.00'), s->>'duration_label',
    case when v_deduction > 0 then format(' Previous balance to offset: PHP %s.', to_char(v_deduction, 'FM999,999,999,990.00')) else '' end,
    case when v_voided > 0 then ' The partly signed agreement was voided; a new version must be signed.' else '' end));
  insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, old_data, new_data, context)
  values (v_org, v_uid, (select full_name from public.user_profiles where id = v_uid), 'simplified_loan_updated', 'loans', l.id::text,
          jsonb_build_object('principal', l.principal, 'term_count', l.term_count, 'interest_rate', l.interest_rate,
                             'total_repayment', l.total_repayment, 'status', l.status),
          jsonb_build_object('principal', s->'principal', 'term_count', s->'term_count', 'interest_rate', s->'interest_rate',
                             'total_repayment', s->'total_repayment', 'status', 'draft',
                             'loan_type', coalesce(v_params->>'loan_type', 'installment'),
                             'include_co_maker', coalesce((p->>'include_co_maker')::boolean, true)),
          jsonb_build_object('transaction_type', v_type, 'renewal_quote', v_quote, 'voided_signed_agreements', v_voided));
  return public.lf_simplified_result(l.id);
end $$;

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
    'agreement_id', (select a.id from public.loan_agreements a where a.loan_id = l.id and a.kind = 'original'
                     and a.status not in ('superseded', 'voided', 'failed') order by a.version desc limit 1));
end $$;

-- ---------------------------------------------------------------------------
-- Agreements: no co-maker signer or co-maker data when the loan has no co-maker
-- ---------------------------------------------------------------------------
create or replace function public.agreement_begin(p_loan_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('agreements.generate');
  l public.loans%rowtype;
  v_settings jsonb;
  v_params jsonb;
  v_calc jsonb;
  v_snap public.loan_terms_snapshots%rowtype;
  v_snap_id uuid;
  v_version integer;
  v_template public.loan_agreement_templates%rowtype;
  v_kind text := 'original';
  v_signers text[];
  v_id uuid;
  i integer;
begin
  select * into l from public.loans where id = p_loan_id and organization_id = v_org for update;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found'; end if;
  v_settings := public.lf_settings(v_org);

  -- a double tap must not start two generations
  if exists (select 1 from public.loan_agreements where loan_id = l.id and status = 'generating'
             and created_at > now() - interval '2 minutes') then
    raise exception 'The agreement is already being generated. Please wait a moment.' using errcode = '22023';
  end if;

  if l.status in ('active', 'defaulted') then
    -- amendment agreement for a rescheduled loan
    select * into v_snap from public.loan_terms_snapshots where id = l.terms_snapshot_id;
    if v_snap.kind <> 'amendment' then
      raise exception 'This active loan has no pending amendment. Reschedule the loan first to generate an amendment agreement.'
        using errcode = '22023';
    end if;
    if exists (select 1 from public.loan_agreements where terms_snapshot_id = v_snap.id and status in ('pending_signatures', 'partially_signed', 'fully_signed')) then
      raise exception 'An agreement for this amendment already exists' using errcode = '22023';
    end if;
    v_kind := 'amendment';
    v_snap_id := v_snap.id;
  elsif l.status in ('draft', 'pending_review', 'approved', 'awaiting_borrower_signature', 'awaiting_lender_signature') then
    if exists (select 1 from public.agreement_signatures sg join public.loan_agreements a on a.id = sg.agreement_id
               where a.loan_id = l.id and a.status in ('pending_signatures', 'partially_signed')) then
      raise exception 'The current agreement already has signatures. Void it before generating a new version.' using errcode = '22023';
    end if;
    -- Complete Lending submits a draft when its agreement is generated; a Simplified
    -- draft stays a draft until the loan and the agreement are explicitly confirmed.
    if l.status = 'draft' and l.lending_mode <> 'simplified' then
      perform public.submit_loan(l.id);
      select * into l from public.loans where id = l.id;
    end if;
    -- supersede any unsigned, still-open agreement
    update public.agreement_signing_sessions set status = 'revoked'
    where agreement_id in (select id from public.loan_agreements where loan_id = l.id and status in ('pending_signatures', 'generating', 'failed'))
      and status in ('pending', 'opened', 'verified');
    update public.loan_agreements set status = 'superseded'
    where loan_id = l.id and status in ('pending_signatures', 'generating', 'failed');

    -- freeze the contractual terms (recomputed server-side from the loan record)
    v_params := public.lf_loan_params(l);
    v_calc := public.compute_loan_schedule(v_params);
    if (v_calc #>> '{summary,total_repayment}')::numeric <> l.total_repayment
       or (v_calc #>> '{summary,total_interest}')::numeric <> l.total_interest then
      raise exception 'Loan figures changed since they were saved. Re-open the loan, review the preview and save it again.';
    end if;
    select coalesce(max(version), 0) + 1 into v_version from public.loan_terms_snapshots where loan_id = l.id;
    insert into public.loan_terms_snapshots (organization_id, loan_id, version, kind, terms, summary, schedule, terms_hash, created_by)
    values (v_org, l.id, v_version, 'original', v_params, v_calc->'summary', v_calc->'schedule',
            public.lf_sha256_hex((v_params || jsonb_build_object('schedule', v_calc->'schedule'))::text), auth.uid())
    returning id into v_snap_id;
  else
    raise exception 'Agreements cannot be generated for a loan in status "%"', l.status using errcode = '22023';
  end if;

  -- template resolution: loan -> settings default -> organization default -> any active
  select * into v_template from public.loan_agreement_templates t
  where t.organization_id = v_org and t.is_active and t.current_version_id is not null
  order by (t.id = l.agreement_template_id) desc,
           (t.id = nullif(v_settings #>> '{agreement,default_template_id}', '')::uuid) desc,
           t.is_default desc, t.created_at
  limit 1;
  if not found then raise exception 'No active agreement template is configured' using errcode = '22023'; end if;

  v_signers := array['borrower'];
  -- the borrower's co-maker signs too (on by default; the business can turn it off in settings)
  -- (not when the loan is made without a co-maker: the co-maker is always optional)
  if coalesce((v_settings #>> '{agreement,require_co_maker_signature}')::boolean, true) and not l.without_co_maker
     and exists (select 1 from public.guarantors g where g.borrower_id = l.borrower_id) then
    v_signers := array_append(v_signers, 'co_maker');
  end if;
  if coalesce((v_settings #>> '{agreement,require_lender_signature}')::boolean, true) then
    v_signers := array_append(v_signers, 'lender');
  end if;
  for i in 1..coalesce(l.witness_count, 0) loop
    v_signers := array_append(v_signers, 'witness_' || i);
  end loop;

  select coalesce(max(version), 0) + 1 into v_version from public.loan_agreements where loan_id = l.id;
  insert into public.loan_agreements (organization_id, loan_id, agreement_number, version, kind, status,
    template_id, template_version_id, terms_snapshot_id, required_signers, signing_order, generated_by, generated_at)
  values (v_org, l.id, public.lf_next_ref(v_org, 'agreement', 'LA'), v_version, v_kind, 'generating',
    v_template.id, v_template.current_version_id, v_snap_id, v_signers, l.signing_order, auth.uid(), now())
  returning id into v_id;

  return public.lf_agreement_render_data(v_id);
end $$;

create or replace function public.lf_agreement_render_data(p_agreement_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'agreement', jsonb_build_object('id', a.id, 'agreement_number', a.agreement_number, 'version', a.version, 'kind', a.kind,
                                    'status', a.status, 'generated_at', coalesce(a.generated_at, a.created_at),
                                    'required_signers', to_jsonb(a.required_signers), 'signing_order', a.signing_order,
                                    'unsigned_pdf_path', a.unsigned_pdf_path, 'unsigned_pdf_hash', a.unsigned_pdf_hash,
                                    'signature_fields', a.signature_fields, 'page_count', a.page_count),
    'organization', to_jsonb(o) - 'created_at' - 'updated_at',
    'borrower', (to_jsonb(b) - 'internal_notes' - 'assessment_notes') || jsonb_build_object(
                  'id_type', bi.id_type, 'id_number', bi.id_number,
                  'address_full', concat_ws(', ', nullif(b.address_line, ''), nullif(b.barangay, ''), nullif(b.city_municipality, ''),
                                            nullif(b.province, ''), nullif(b.zip_code, ''))),
    'loan', to_jsonb(l) - 'calc_summary',
    'snapshot', jsonb_build_object('id', s.id, 'version', s.version, 'kind', s.kind, 'terms_hash', s.terms_hash, 'reason', s.reason),
    'summary', s.summary,
    'schedule', s.schedule,
    'template', jsonb_build_object('id', tv.template_id, 'version_id', tv.id, 'version_no', tv.version_no,
                                   'title', tv.title, 'body', tv.body, 'settings', tv.settings),
    'officer', jsonb_build_object('full_name', coalesce(off.full_name, cr.full_name)),
    'settings', public.lf_settings(o.id) -> 'agreement',
    'signatures', coalesce((select jsonb_agg(jsonb_build_object(
                      'id', sg.id, 'signer_role', sg.signer_role, 'signer_name', sg.signer_name,
                      'signature_image_path', sg.signature_image_path, 'signature_image_hash', sg.signature_image_hash,
                      'signed_at', sg.signed_at, 'ip_address', sg.ip_address, 'user_agent', sg.user_agent,
                      'verification_method', sg.verification_method, 'consent_given_at', sg.consent_given_at)
                      order by sg.signed_at, sg.signer_role)
                    from public.agreement_signatures sg where sg.agreement_id = a.id), '[]'::jsonb),
    'renewal', (select jsonb_build_object(
                  'loans', jsonb_agg(jsonb_build_object('loan_number', ol.loan_number, 'amount', coalesce(r.settled_amount, r.quoted_amount),
                                                        'as_of', coalesce(r.settled_as_of, r.quoted_as_of), 'status', r.status)
                                     order by ol.loan_number),
                  'total', sum(coalesce(r.settled_amount, r.quoted_amount)),
                  'as_of', max(coalesce(r.settled_as_of, r.quoted_as_of)),
                  'net_release', l.net_proceeds - sum(coalesce(r.settled_amount, r.quoted_amount)))
                from public.loan_renewals r join public.loans ol on ol.id = r.old_loan_id
                where r.new_loan_id = l.id and r.status in ('pending', 'settled')
                having count(*) > 0),
    'co_maker', (select jsonb_build_object('full_name', g.full_name, 'relationship', g.relationship, 'mobile_number', g.mobile_number,
                                           'address', g.address, 'occupation', g.occupation, 'id_type', g.id_type)
                 from public.guarantors g where g.borrower_id = b.id and not l.without_co_maker
                 order by g.created_at desc limit 1))
  from public.loan_agreements a
  join public.loans l on l.id = a.loan_id
  join public.organizations o on o.id = a.organization_id
  join public.borrowers b on b.id = l.borrower_id
  left join public.borrower_identities bi on bi.borrower_id = b.id
  join public.loan_terms_snapshots s on s.id = a.terms_snapshot_id
  left join public.loan_agreement_template_versions tv on tv.id = a.template_version_id
  left join public.user_profiles off on off.id = l.loan_officer_id
  left join public.user_profiles cr on cr.id = l.created_by
  where a.id = p_agreement_id
$$;

-- "this loan only" label: compare with the default rate of the loan type
create or replace function public.preview_simplified_loan(p jsonb)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.create');
  v_type text := coalesce(nullif(p->>'transaction_type', ''), 'new');
  v_params jsonb;
  v_calc jsonb;
  v_quote jsonb := null;
  v_deduction numeric := 0;
  v_net numeric;
begin
  perform public.lf_require_mode(v_org, 'simplified');
  if v_type not in ('new', 'additional', 'renewal') then raise exception 'Unknown transaction type' using errcode = '22023'; end if;
  v_params := public.lf_simplified_params(v_org, p);
  v_calc := public.compute_loan_schedule(v_params);
  if v_type in ('renewal', 'additional') and (nullif(p->>'borrower_id', '') is null
     or not public.can_access_borrower((p->>'borrower_id')::uuid)) then
    raise exception 'Select the borrower' using errcode = '22023';
  end if;
  if v_type = 'renewal' then
    v_quote := public.lf_renewal_quote(v_org, (p->>'borrower_id')::uuid, public.lf_today(v_org), public.lf_renew_ids(p));
    v_deduction := (v_quote->>'total')::numeric;
  end if;
  v_net := (v_calc #>> '{summary,net_proceeds}')::numeric - v_deduction;
  return v_calc || jsonb_build_object(
    'params', v_params,
    'transaction_type', v_type,
    'renewal', v_quote,
    'renewal_deduction', v_deduction,
    'net_release', v_net,
    -- compared with the default of this loan type (cash advances have their own default rate)
    'rate_overridden', (v_params->>'interest_rate')::numeric is distinct from
      case when v_params->>'loan_type' = 'cash_advance'
           then coalesce((public.lf_settings(v_org) #>> '{simplified,cash_advance_rate}')::numeric, (public.lf_settings(v_org) #>> '{interest,default_rate}')::numeric)
           else (public.lf_settings(v_org) #>> '{interest,default_rate}')::numeric end);
end $$;

revoke execute on function public.lf_compute_schedule_core(jsonb) from public, anon, authenticated;
grant execute on function public.lf_compute_schedule_core(jsonb) to service_role;
grant execute on function public.compute_loan_schedule(jsonb) to authenticated, service_role;
revoke execute on function public.lf_simplified_params(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.lf_simplified_params(uuid, jsonb) to service_role;
revoke execute on function public.lf_simplified_result(uuid, boolean) from public, anon, authenticated;
grant execute on function public.lf_simplified_result(uuid, boolean) to service_role;
revoke execute on function public.lf_agreement_render_data(uuid) from public, anon, authenticated;
grant execute on function public.lf_agreement_render_data(uuid) to service_role;
