-- =============================================================================
-- LendFlow — Multiple active loans per borrower, per-loan renewal, draft loan
-- applications with explicit confirmation, and duplicate-submission protection
--
-- 1. Multiple loan accounts per borrower (Simplified Lending)
--    * settings.simplified.allow_multiple_loans / max_active_loans decide how many
--      loans a borrower may have at once (active, defaulted or confirmed and not yet
--      released). Off by default: one loan per borrower, as before.
--    * transaction_type 'additional' creates an independent loan for a borrower who
--      already has one; the existing loans are not touched.
--    * transaction_type 'renewal' settles only the loans listed in renew_loan_ids
--      (all open loans when the list is omitted — older app versions).
--
-- 2. Unfinished applications are drafts
--    * New clients create the loan with save_as_draft = true: the loan stays a Draft
--      while its agreement is previewed, and nobody can sign it.
--    * confirm_simplified_loan is the explicit "loan details and agreement confirmed"
--      step: only then is the loan submitted (and approved when the business allows),
--      and only then does it become Awaiting signature.
--    * update_simplified_loan changes the terms of an unconfirmed or not yet fully
--      signed loan; the server recomputes everything, supersedes the unsigned
--      agreement or voids a partly signed one (fresh signatures are then required).
--    * discard_loan_draft cancels a draft; get_simplified_draft resumes one.
--    * Nothing financial (installments, ledger, settlement of renewed loans) happens
--      before release, as before.
--
-- 3. Duplicate protection
--    * create_simplified_loan accepts an idempotency_key; repeating a request returns
--      the loan that was already created instead of creating another one.
--    * agreement_begin refuses to start a second generation while one is running.
--
-- Existing borrowers, loans, payments, agreements and ledger entries are not changed.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------
alter table public.loans add column client_request_id uuid;
create unique index loans_client_request_unique on public.loans (organization_id, client_request_id)
  where client_request_id is not null;

-- an additional loan for an existing borrower is recorded as its own application source
alter table public.loan_applications drop constraint loan_applications_source_check;
alter table public.loan_applications add constraint loan_applications_source_check
  check (source in ('walk_in', 'referral', 'online', 'renewal', 'field', 'additional'));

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
      "allow_multiple_loans": false, "max_active_loans": 3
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
-- Loan capacity: how many loans a borrower holds at once
-- ---------------------------------------------------------------------------
-- Counted: active and defaulted loans, plus applications that were confirmed and are
-- not yet released or closed. Drafts are not counted. A loan that an unreleased
-- renewal will settle is not counted (the renewal takes its place), and neither are
-- the loans that the loan being created or edited will renew.
create or replace function public.lf_loan_capacity(p_org uuid, p_borrower uuid, p_exclude uuid default null,
  p_renewed uuid[] default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  ss jsonb := coalesce(public.lf_settings(p_org) -> 'simplified', '{}'::jsonb);
  v_multi boolean := coalesce((ss->>'allow_multiple_loans')::boolean, false);
  v_max integer := case when coalesce((ss->>'allow_multiple_loans')::boolean, false)
                        then greatest(coalesce((ss->>'max_active_loans')::integer, 3), 1) else 1 end;
  v_loans jsonb;
  v_count integer;
begin
  select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'status', l.status,
                                               'principal', l.principal) order by l.created_at), '[]'::jsonb), count(*)
  into v_loans, v_count
  from public.loans l
  where l.organization_id = p_org and l.borrower_id = p_borrower
    and l.status in ('active', 'defaulted', 'pending_review', 'approved', 'awaiting_borrower_signature',
                     'awaiting_lender_signature', 'fully_signed', 'ready_for_release')
    and l.id is distinct from p_exclude
    and not (l.id = any (coalesce(p_renewed, '{}'::uuid[])))
    and not exists (select 1 from public.loan_renewals r join public.loans nl on nl.id = r.new_loan_id
                    where r.old_loan_id = l.id and r.status = 'pending' and nl.id is distinct from p_exclude
                      and nl.status not in ('draft', 'cancelled', 'rejected'));
  return jsonb_build_object('allow_multiple', v_multi, 'max_active', v_max, 'count', v_count, 'loans', v_loans,
                            'can_add', v_count < v_max);
end $$;

create or replace function public.lf_check_loan_capacity(p_org uuid, p_borrower uuid, p_exclude uuid, p_renewed uuid[])
returns void language plpgsql stable security definer set search_path = public as $$
declare
  c jsonb := public.lf_loan_capacity(p_org, p_borrower, p_exclude, p_renewed);
  v_list text;
begin
  if (c->>'can_add')::boolean then return; end if;
  select string_agg(x->>'loan_number' || ' (' || replace(x->>'status', '_', ' ') || ')', ', ') into v_list
  from jsonb_array_elements(c->'loans') x;
  if not (c->>'allow_multiple')::boolean then
    raise exception 'This borrower already has an open loan: %. Use Reloan / Renew to settle it from the new loan, or allow multiple active loans per borrower in Settings → Simplified lending.',
      v_list using errcode = '22023';
  end if;
  raise exception 'This borrower already has % active or pending loan(s): %. Your business settings allow at most % per borrower.',
    c->>'count', v_list, c->>'max_active' using errcode = '22023';
end $$;

-- ---------------------------------------------------------------------------
-- Renewal quote limited to the selected loans
-- ---------------------------------------------------------------------------
drop function public.lf_renewal_quote(uuid, uuid, date);
create or replace function public.lf_renewal_quote(p_org uuid, p_borrower uuid, p_as_of date, p_loan_ids uuid[] default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  l public.loans%rowtype;
  q jsonb;
  v_loans jsonb := '[]'::jsonb;
  v_total numeric := 0;
  v_id uuid;
begin
  if p_loan_ids is not null then
    foreach v_id in array p_loan_ids loop
      if not exists (select 1 from public.loans where id = v_id and organization_id = p_org and borrower_id = p_borrower
                     and status in ('active', 'defaulted')) then
        raise exception 'A loan selected for renewal is not an open loan of this borrower' using errcode = '22023';
      end if;
    end loop;
  end if;
  for l in select * from public.loans where organization_id = p_org and borrower_id = p_borrower
           and status in ('active', 'defaulted')
           and (p_loan_ids is null or id = any (p_loan_ids))
           order by created_at loop
    q := public.lf_settlement_quote(l.id, p_as_of);
    v_loans := v_loans || jsonb_build_object(
      'loan_id', l.id, 'loan_number', l.loan_number, 'status', l.status,
      'principal', l.principal, 'release_date', coalesce(l.actual_release_date, l.release_date),
      'maturity_date', l.maturity_date, 'installment_amount', l.installment_amount,
      'contract_balance', l.total_outstanding,
      'outstanding_principal', l.outstanding_principal,
      'payoff', (q->>'total')::numeric,
      'payoff_principal', (q->>'principal')::numeric, 'payoff_interest', (q->>'interest')::numeric,
      'payoff_charges', (q->>'charges')::numeric, 'payoff_penalties', (q->>'penalties')::numeric,
      'interest_rebate', (q->>'interest_rebate')::numeric,
      'pending_renewal_loan', (select nl.loan_number from public.loan_renewals r join public.loans nl on nl.id = r.new_loan_id
                               where r.old_loan_id = l.id and r.status = 'pending' limit 1));
    v_total := v_total + (q->>'total')::numeric;
  end loop;
  return jsonb_build_object('as_of', p_as_of, 'loans', v_loans, 'total', v_total,
                            'rule', coalesce(public.lf_settings(p_org) #>> '{repayment,early_settlement_rule}', 'prorated'));
end $$;

-- renew_loan_ids from a request: null when omitted (= every open loan, older clients)
create or replace function public.lf_renew_ids(p jsonb)
returns uuid[] language plpgsql immutable as $$
begin
  if coalesce(jsonb_typeof(p->'renew_loan_ids'), 'null') <> 'array' then return null; end if;
  if jsonb_array_length(p->'renew_loan_ids') = 0 then
    raise exception 'Select at least one loan to renew' using errcode = '22023';
  end if;
  return array(select distinct x::uuid from jsonb_array_elements_text(p->'renew_loan_ids') x);
end $$;

-- ---------------------------------------------------------------------------
-- Borrower status for the Reloan / Additional loan choice
-- ---------------------------------------------------------------------------
create or replace function public.simplified_borrower_status(p_borrower_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.create');
  b public.borrowers%rowtype;
  v_quote jsonb;
begin
  select * into b from public.borrowers where id = p_borrower_id and organization_id = v_org;
  if not found or not public.can_access_borrower(b.id) then raise exception 'Borrower not found' using errcode = '22023'; end if;
  v_quote := public.lf_renewal_quote(v_org, b.id, public.lf_today(v_org));
  return jsonb_build_object(
    'borrower', jsonb_build_object('id', b.id, 'borrower_code', b.borrower_code, 'full_name', b.full_name,
      'mobile_number', b.mobile_number, 'email', b.email, 'status', b.status,
      'address', concat_ws(', ', nullif(b.address_line, ''), nullif(b.barangay, ''), nullif(b.city_municipality, ''),
                           nullif(b.province, ''), nullif(b.zip_code, '')),
      'employer_name', b.employer_name, 'profile_photo_path', b.profile_photo_path),
    'co_maker', (select jsonb_build_object('full_name', g.full_name, 'relationship', g.relationship, 'mobile_number', g.mobile_number)
                 from public.guarantors g where g.borrower_id = b.id order by g.created_at desc limit 1),
    'open_loans', v_quote->'loans',
    'total_contract_balance', coalesce((select sum((x->>'contract_balance')::numeric) from jsonb_array_elements(v_quote->'loans') x), 0),
    'total_payoff', (v_quote->>'total')::numeric,
    'as_of', v_quote->'as_of',
    'settlement_rule', v_quote->'rule',
    'has_outstanding', (v_quote->>'total')::numeric > 0,
    'capacity', public.lf_loan_capacity(v_org, b.id, null, null),
    'pipeline_loans', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'status', l.status,
                                  'principal', l.principal, 'created_at', l.created_at) order by l.created_at desc)
                                from public.loans l where l.borrower_id = b.id
                                  and l.status in ('draft', 'pending_review', 'approved', 'awaiting_borrower_signature',
                                                   'awaiting_lender_signature', 'fully_signed', 'ready_for_release')), '[]'::jsonb),
    'history', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'status', l.status,
                           'principal', l.principal, 'total_repayment', l.total_repayment, 'total_paid', l.total_paid,
                           'release_date', coalesce(l.actual_release_date, l.release_date), 'completed_at', l.completed_at,
                           'lending_mode', l.lending_mode, 'renewal_deduction', l.renewal_deduction) order by l.created_at desc)
                         from public.loans l where l.borrower_id = b.id), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------------
-- Preview
-- ---------------------------------------------------------------------------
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
    'rate_overridden', (v_params->>'interest_rate')::numeric is distinct from (public.lf_settings(v_org) #>> '{interest,default_rate}')::numeric);
end $$;

-- ---------------------------------------------------------------------------
-- Creation (draft by default for new clients; idempotent)
-- ---------------------------------------------------------------------------
create or replace function public.lf_simplified_result(p_loan uuid, p_duplicate boolean default false)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'status', l.status, 'approved', l.approved_at is not null,
    'transaction_type', case when exists (select 1 from public.loan_renewals r where r.new_loan_id = l.id and r.status in ('pending', 'settled'))
                             then 'renewal' when a.source = 'additional' then 'additional' else 'new' end,
    'renewal_deduction', coalesce(rn.total, 0), 'net_release', l.net_proceeds - coalesce(rn.total, 0),
    'net_proceeds', l.net_proceeds, 'borrower_id', l.borrower_id,
    'renew_loan_ids', coalesce(rn.ids, '[]'::jsonb), 'duplicate', p_duplicate)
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
    loan_officer_id, collector_id, created_by)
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
    coalesce(nullif(trim(p->>'purpose'), ''), case when v_type = 'renewal' then 'Loan renewal' when v_type = 'additional' then 'Additional loan' end),
    nullif(trim(p->>'notes'), ''),
    nullif(v_params->>'agreement_template_id', '')::uuid, v_params->>'signing_order', (v_params->>'witness_count')::integer,
    v_uid, null, v_uid)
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
    case v_type when 'renewal' then 'Renewal loan' when 'additional' then 'Additional loan' else 'Loan' end, v_number,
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
                             'renewal_deduction', v_deduction, 'net_release', v_net, 'draft', v_draft),
          jsonb_build_object('lending_mode', 'simplified', 'transaction_type', v_type, 'renewal_quote', v_quote,
                             'idempotency_key', v_key));

  if not v_draft then
    -- older app versions: submit (and approve) right away
    perform public.lf_simplified_submit(v_id);
  end if;
  return public.lf_simplified_result(v_id);
end $$;

-- Submit, and approve at creation when the business allows it (respects segregation of duties)
create or replace function public.lf_simplified_submit(p_loan uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_settings jsonb := public.lf_settings(public.current_org_id());
begin
  perform public.submit_loan(p_loan);
  if coalesce((v_settings #>> '{simplified,approve_on_create}')::boolean, true)
     and public.has_permission('loans.approve')
     and not (coalesce((v_settings #>> '{repayment,require_separate_approver}')::boolean, false)
              and public.current_app_role() <> 'owner') then
    perform public.approve_loan(p_loan, 'Approved at loan creation (simplified lending)');
    return true;
  end if;
  return false;
end $$;

-- ---------------------------------------------------------------------------
-- Editing the terms before the agreement is fully signed
-- ---------------------------------------------------------------------------
-- Terms of a simplified loan can only change while it is a draft, and only through
-- update_simplified_loan (which recomputes everything on the server).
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
       or new.product_id is distinct from old.product_id or new.borrower_id is distinct from old.borrower_id)
     and not (old.status = 'draft' and new.borrower_id is not distinct from old.borrower_id
              and current_setting('lendflow.simplified_edit', true) = 'on') then
    raise exception 'Simplified loans cannot be edited after creation. Cancel this loan and create a new one with the correct amount or duration.'
      using errcode = '22023';
  end if;
  return new;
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
    purpose = case when purpose in ('Loan renewal', 'Additional loan') or purpose is null then
                case v_type when 'renewal' then 'Loan renewal' when 'additional' then 'Additional loan' end else purpose end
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
                             'total_repayment', s->'total_repayment', 'status', 'draft'),
          jsonb_build_object('transaction_type', v_type, 'renewal_quote', v_quote, 'voided_signed_agreements', v_voided));
  return public.lf_simplified_result(l.id);
end $$;

-- ---------------------------------------------------------------------------
-- Explicit confirmation: only now does the loan await signatures
-- ---------------------------------------------------------------------------
create or replace function public.confirm_simplified_loan(p_loan_id uuid, p_agreement_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.create');
  l public.loans%rowtype;
  a public.loan_agreements%rowtype;
  snap public.loan_terms_snapshots%rowtype;
  v_renew uuid[];
  v_approved boolean;
  v_bad text;
begin
  perform public.lf_require_mode(v_org, 'simplified');
  select * into l from public.loans where id = p_loan_id and organization_id = v_org for update;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found'; end if;
  if l.status <> 'draft' then
    -- already confirmed (a repeated tap): report the current state
    if l.status in ('cancelled', 'rejected') then
      raise exception 'Loan % is %', l.loan_number, l.status using errcode = '22023';
    end if;
    return public.lf_simplified_result(l.id, true);
  end if;
  perform 1 from public.borrowers where id = l.borrower_id for update;

  select * into a from public.loan_agreements where loan_id = l.id and kind = 'original'
    and status not in ('superseded', 'voided', 'failed') order by version desc limit 1;
  if not found or a.id <> p_agreement_id then
    raise exception 'The agreement shown is no longer the current version. Review the latest agreement before confirming.' using errcode = '22023';
  end if;
  if a.status <> 'pending_signatures' then
    raise exception 'The agreement is not ready yet (status %). Wait for it to finish generating.', a.status using errcode = '22023';
  end if;
  select * into snap from public.loan_terms_snapshots where id = a.terms_snapshot_id;
  if (snap.summary->>'total_repayment')::numeric is distinct from l.total_repayment
     or (snap.summary->>'principal')::numeric is distinct from l.principal then
    raise exception 'The loan details changed after this agreement was generated. Regenerate the agreement before confirming.' using errcode = '22023';
  end if;

  -- the loans being renewed must still be open
  select string_agg(ol.loan_number, ', ') into v_bad
  from public.loan_renewals r join public.loans ol on ol.id = r.old_loan_id
  where r.new_loan_id = l.id and r.status = 'pending' and ol.status not in ('active', 'defaulted');
  if v_bad is not null then
    raise exception 'Loan(s) % are no longer open. Go back to the balance step and review the renewal.', v_bad using errcode = '22023';
  end if;
  v_renew := array(select old_loan_id from public.loan_renewals where new_loan_id = l.id and status = 'pending');
  perform public.lf_check_loan_capacity(v_org, l.borrower_id, l.id, v_renew);

  v_approved := public.lf_simplified_submit(l.id);
  update public.loans set status = case when a.signing_order = 'lender_first' and 'lender' = any (a.required_signers)
                                        then 'awaiting_lender_signature'::public.loan_status
                                        else 'awaiting_borrower_signature'::public.loan_status end
  where id = l.id;

  perform public.lf_system_note(v_org, l.id, l.borrower_id,
    format('Loan details and agreement %s (v%s) confirmed; awaiting signatures.', a.agreement_number, a.version));
  insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, new_data, context)
  values (v_org, auth.uid(), (select full_name from public.user_profiles where id = auth.uid()), 'loan_confirmed', 'loans', l.id::text,
          jsonb_build_object('loan_number', l.loan_number, 'agreement_id', a.id, 'agreement_number', a.agreement_number,
                             'terms_hash', snap.terms_hash, 'approved', v_approved),
          jsonb_build_object('lending_mode', 'simplified'));
  return public.lf_simplified_result(l.id);
end $$;

-- ---------------------------------------------------------------------------
-- Drafts: resume and discard
-- ---------------------------------------------------------------------------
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
    'agreement_id', (select a.id from public.loan_agreements a where a.loan_id = l.id and a.kind = 'original'
                     and a.status not in ('superseded', 'voided', 'failed') order by a.version desc limit 1));
end $$;

create or replace function public.discard_loan_draft(p_loan_id uuid, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.create');
  l public.loans%rowtype;
  v_reason text := coalesce(nullif(trim(p_reason), ''), 'Unfinished draft discarded');
begin
  select * into l from public.loans where id = p_loan_id and organization_id = v_org for update;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found'; end if;
  if l.status <> 'draft' then
    raise exception 'Only drafts can be discarded. Loan % is %; cancel it instead.', l.loan_number, replace(l.status::text, '_', ' ')
      using errcode = '22023';
  end if;
  if l.created_by is distinct from auth.uid() and not public.has_permission('loans.cancel') then
    raise exception 'Only the staff member who started this draft, or a user allowed to cancel loans, can discard it' using errcode = '42501';
  end if;
  perform public.lf_void_open_agreements(l.id, 'Draft discarded: ' || v_reason);
  update public.loans set status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(), cancellation_reason = v_reason where id = l.id;
  update public.loan_applications set decision = 'withdrawn', decided_at = now(), decided_by = auth.uid(), decision_notes = v_reason
  where loan_id = l.id;
  perform public.lf_system_note(v_org, l.id, l.borrower_id, 'Draft discarded: ' || v_reason);
end $$;

-- ---------------------------------------------------------------------------
-- Agreements: a draft's agreement is a preview; nobody signs before confirmation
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
  if coalesce((v_settings #>> '{agreement,require_co_maker_signature}')::boolean, true)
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

create or replace function public.agreement_complete(p_agreement_id uuid, p_path text, p_hash text, p_fields jsonb,
  p_page_count integer, p_placeholders jsonb, p_rendered_body text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  a public.loan_agreements%rowtype;
  l public.loans%rowtype;
begin
  select * into a from public.loan_agreements where id = p_agreement_id for update;
  if not found then raise exception 'Agreement not found'; end if;
  if a.status <> 'generating' then raise exception 'Agreement is not being generated (status %)', a.status; end if;
  update public.loan_agreements set
    status = 'pending_signatures', unsigned_pdf_path = p_path, unsigned_pdf_hash = p_hash,
    current_pdf_path = p_path, current_pdf_hash = p_hash, current_signature_count = 0,
    signature_fields = coalesce(p_fields, '{}'::jsonb), page_count = p_page_count,
    placeholders = coalesce(p_placeholders, '{}'::jsonb), rendered_body = p_rendered_body
  where id = a.id;

  select * into l from public.loans where id = a.loan_id for update;
  -- a draft's agreement is a preview: the loan waits for signatures only after it is confirmed
  if a.kind = 'original' and l.status <> 'draft' then
    update public.loans set status = case when a.signing_order = 'lender_first' then 'awaiting_lender_signature'::public.loan_status
                                          else 'awaiting_borrower_signature'::public.loan_status end
    where id = l.id;
  end if;
  perform public.lf_agreement_event(a.id, null, 'generated', 'user', a.generated_by, null, null, null,
    jsonb_build_object('pdf_hash', p_hash, 'pages', p_page_count, 'version', a.version));
  perform public.lf_system_note(a.organization_id, l.id, l.borrower_id,
    case when l.status = 'draft'
      then format('Agreement %s (v%s) generated for review; signing starts once the loan is confirmed.', a.agreement_number, a.version)
      else format('Agreement %s (v%s) generated; awaiting signatures.', a.agreement_number, a.version) end);
  return jsonb_build_object('id', a.id, 'agreement_number', a.agreement_number, 'status', 'pending_signatures');
end $$;

create or replace function public.signing_session_create(p_agreement_id uuid, p_signer_role text, p_signer_name text default null,
  p_contact text default null, p_expiry_hours integer default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('agreements.generate');
  a public.loan_agreements%rowtype;
  b public.borrowers%rowtype;
  g public.guarantors%rowtype;
  v_settings jsonb;
  v_token text;
  v_hours integer;
  v_method text;
  v_name text;
  v_id uuid;
begin
  select * into a from public.loan_agreements where id = p_agreement_id and organization_id = v_org for update;
  if not found or not public.can_access_loan(a.loan_id) then raise exception 'Agreement not found'; end if;
  if a.status not in ('pending_signatures', 'partially_signed') then
    raise exception 'Agreement is not open for signing (status %)', a.status using errcode = '22023';
  end if;
  if exists (select 1 from public.loans where id = a.loan_id and status = 'draft') then
    raise exception 'Confirm the loan details and agreement before collecting signatures' using errcode = '22023';
  end if;
  if not (p_signer_role = any (a.required_signers)) then
    raise exception 'Role "%" is not a required signer of this agreement', p_signer_role using errcode = '22023';
  end if;
  if exists (select 1 from public.agreement_signatures where agreement_id = a.id and signer_role = p_signer_role) then
    raise exception 'This party has already signed' using errcode = '22023';
  end if;

  v_settings := public.lf_settings(v_org);
  v_hours := least(greatest(coalesce(p_expiry_hours, (v_settings #>> '{agreement,link_expiry_hours}')::integer, 72), 1), 720);
  select b2.* into b from public.borrowers b2 join public.loans l on l.borrower_id = b2.id where l.id = a.loan_id;
  if p_signer_role = 'borrower' then
    v_method := coalesce(v_settings #>> '{agreement,identity_verification}', 'dob');
    if v_method = 'dob' and b.date_of_birth is null then v_method := 'none'; end if;
    if v_method = 'id_last4' and not exists (select 1 from public.borrower_identities where borrower_id = b.id) then v_method := 'none'; end if;
    v_name := b.full_name;
  elsif p_signer_role = 'co_maker' then
    -- the co-maker's name and number come from the borrower record, never from the client
    select * into g from public.guarantors where borrower_id = b.id order by created_at desc limit 1;
    if not found then raise exception 'This borrower has no co-maker on file' using errcode = '22023'; end if;
    v_method := 'none';
    v_name := g.full_name;
    p_contact := coalesce(nullif(p_contact, ''), g.mobile_number);
  else
    v_method := 'none';
    v_name := coalesce(nullif(trim(p_signer_name), ''), initcap(replace(p_signer_role, '_', ' ')));
  end if;

  update public.agreement_signing_sessions set status = 'revoked'
  where agreement_id = a.id and signer_role = p_signer_role and status in ('pending', 'opened', 'verified');

  v_token := public.lf_random_token();
  insert into public.agreement_signing_sessions (organization_id, agreement_id, signer_role, signer_name, signer_contact,
    token_hash, channel, verification_method, expires_at, created_by)
  values (v_org, a.id, p_signer_role, v_name, coalesce(nullif(p_contact, ''), case when p_signer_role = 'borrower' then b.mobile_number end),
    public.lf_sha256_hex(v_token), 'link', v_method, now() + make_interval(hours => v_hours), auth.uid())
  returning id into v_id;

  perform public.lf_agreement_event(a.id, v_id, 'link_created', 'user', auth.uid(), null, null, null,
    jsonb_build_object('signer_role', p_signer_role, 'expires_in_hours', v_hours, 'verification', v_method));
  return jsonb_build_object('session_id', v_id, 'token', v_token, 'expires_at', now() + make_interval(hours => v_hours),
                            'verification_method', v_method, 'signer_name', v_name);
end $$;

create or replace function public.signature_commit(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  a public.loan_agreements%rowtype;
  s public.agreement_signing_sessions%rowtype;
  v_role text := p->>'signer_role';
  v_existing uuid;
  v_sig uuid;
  v_signed text[];
  v_missing text[];
  v_session uuid := nullif(p->>'session_id', '')::uuid;
  v_method text := coalesce(nullif(p->>'verification_method', ''), 'none');
  v_witness uuid := nullif(p->>'witnessed_by', '')::uuid;
begin
  select * into a from public.loan_agreements where id = (p->>'agreement_id')::uuid for update;
  if not found then raise exception 'Agreement not found'; end if;

  select id into v_existing from public.agreement_signatures where agreement_id = a.id and signer_role = v_role;
  if found then
    return jsonb_build_object('duplicate', true, 'signature_id', v_existing) || public.lf_agreement_signing_state(a.id);
  end if;

  if a.status not in ('pending_signatures', 'partially_signed') then
    raise exception 'Agreement is not open for signing (status %)', a.status using errcode = '22023';
  end if;
  if exists (select 1 from public.loans where id = a.loan_id and status = 'draft') then
    raise exception 'Confirm the loan details and agreement before collecting signatures' using errcode = '22023';
  end if;
  if not (v_role = any (a.required_signers)) then
    raise exception 'Role "%" is not a required signer', v_role using errcode = '22023';
  end if;
  if v_method not in ('none', 'in_person') then raise exception 'Invalid verification method' using errcode = '22023'; end if;
  if v_role in ('borrower', 'co_maker') and v_session is null and (v_method <> 'in_person' or v_witness is null) then
    raise exception 'A % signs through a secure link or in person in front of a staff member',
      case when v_role = 'co_maker' then 'co-maker' else 'borrower' end using errcode = '22023';
  end if;

  select array_agg(signer_role) into v_signed from public.agreement_signatures where agreement_id = a.id;
  v_signed := coalesce(v_signed, '{}');
  if a.signing_order = 'borrower_first' and v_role = 'lender' and not ('borrower' = any (v_signed)) then
    raise exception 'The borrower must sign before the lender (signing order: borrower first)' using errcode = '22023';
  end if;
  if a.signing_order = 'lender_first' and v_role = 'borrower' and 'lender' = any (a.required_signers) and not ('lender' = any (v_signed)) then
    raise exception 'The lender must sign before the borrower (signing order: lender first)' using errcode = '22023';
  end if;

  if v_session is not null then
    select * into s from public.agreement_signing_sessions where id = v_session for update;
    if not found or s.agreement_id <> a.id or s.signer_role <> v_role then raise exception 'Invalid signing session'; end if;
    if s.status <> 'verified' then raise exception 'Signing session is not verified (status %)', s.status using errcode = '22023'; end if;
    if s.expires_at < now() then raise exception 'Signing link has expired' using errcode = '22023'; end if;
  else
    -- an in-person signature revokes any outstanding remote link for the same role
    update public.agreement_signing_sessions set status = 'revoked'
    where agreement_id = a.id and signer_role = v_role and status in ('pending', 'opened', 'verified');
    insert into public.agreement_signing_sessions (organization_id, agreement_id, signer_role, signer_name, channel,
      verification_method, status, expires_at, opened_at, verified_at, created_by)
    values (a.organization_id, a.id, v_role, p->>'signer_name', 'in_app', v_method, 'verified', now() + interval '1 hour', now(), now(),
            coalesce(nullif(p->>'signer_user_id', '')::uuid, v_witness))
    returning * into s;
  end if;

  insert into public.agreement_signatures (organization_id, agreement_id, session_id, signer_role, signer_name, signer_user_id,
    signature_image_path, signature_image_hash, consent_text, consent_given_at, verification_method, ip_address, user_agent)
  values (a.organization_id, a.id, s.id, v_role, coalesce(nullif(p->>'signer_name', ''), s.signer_name),
    nullif(p->>'signer_user_id', '')::uuid, p->>'image_path', p->>'image_hash', p->>'consent_text',
    coalesce(nullif(p->>'consent_given_at', '')::timestamptz, now()), s.verification_method, p->>'ip', p->>'user_agent')
  returning id into v_sig;

  update public.agreement_signing_sessions set status = 'signed', signed_at = now() where id = s.id;
  update public.loan_agreements set status = 'partially_signed' where id = a.id;

  perform public.lf_agreement_event(a.id, s.id, 'consent_given', case when v_session is null then 'user' else 'signer' end,
    coalesce(nullif(p->>'signer_user_id', '')::uuid, v_witness), coalesce(nullif(p->>'signer_name', ''), s.signer_name), p->>'ip', p->>'user_agent',
    jsonb_build_object('consent_text', p->>'consent_text', 'in_person', v_method = 'in_person', 'witnessed_by', v_witness));
  perform public.lf_agreement_event(a.id, s.id, 'signed', case when v_session is null then 'user' else 'signer' end,
    coalesce(nullif(p->>'signer_user_id', '')::uuid, v_witness), coalesce(nullif(p->>'signer_name', ''), s.signer_name), p->>'ip', p->>'user_agent',
    jsonb_build_object('signer_role', v_role, 'signature_hash', p->>'image_hash', 'in_person', v_method = 'in_person', 'witnessed_by', v_witness));

  -- move the loan to the next awaiting state
  v_signed := array_append(v_signed, v_role);
  select array_agg(r) into v_missing from unnest(a.required_signers) r where not (r = any (v_signed));
  if a.kind = 'original' and v_missing is not null then
    update public.loans set status = case
        when 'borrower' = any (v_missing) and (a.signing_order <> 'lender_first' or not ('lender' = any (v_missing)))
          then 'awaiting_borrower_signature'::public.loan_status
        when 'lender' = any (v_missing) then 'awaiting_lender_signature'::public.loan_status
        else status end
    where id = a.loan_id and status in ('awaiting_borrower_signature', 'awaiting_lender_signature');
  end if;

  return jsonb_build_object('duplicate', false, 'signature_id', v_sig) || public.lf_agreement_signing_state(a.id);
end $$;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'public.lf_renewal_quote(uuid, uuid, date, uuid[])',
    'public.lf_loan_capacity(uuid, uuid, uuid, uuid[])',
    'public.lf_check_loan_capacity(uuid, uuid, uuid, uuid[])',
    'public.lf_simplified_result(uuid, boolean)',
    'public.lf_simplified_submit(uuid)',
    'public.lf_renew_ids(jsonb)',
    'public.signature_commit(jsonb)',
    'public.agreement_complete(uuid, text, text, jsonb, integer, jsonb, text)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

revoke execute on function public.update_simplified_loan(uuid, jsonb) from public, anon;
revoke execute on function public.confirm_simplified_loan(uuid, uuid) from public, anon;
revoke execute on function public.get_simplified_draft(uuid) from public, anon;
revoke execute on function public.discard_loan_draft(uuid, text) from public, anon;
grant execute on function public.update_simplified_loan(uuid, jsonb) to authenticated, service_role;
grant execute on function public.confirm_simplified_loan(uuid, uuid) to authenticated, service_role;
grant execute on function public.get_simplified_draft(uuid) to authenticated, service_role;
grant execute on function public.discard_loan_draft(uuid, text) to authenticated, service_role;
