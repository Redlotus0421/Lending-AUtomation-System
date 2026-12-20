-- =============================================================================
-- LendFlow — Renewals settle the real balance of the previous loan
--
--  1. Settlement balance of a renewal. It used the early-settlement rule, which drops every interest that
--     has not fallen due: a flat loan of 10,000 + 4,000 interest with 2,800 paid was settled for 8,000
--     instead of 11,200, and the difference was released as cash. Now:
--       * Flat: the interest was fixed for the whole loan, so all of it that is still unpaid is settled.
--       * Diminishing: interest is charged on the balance over time, so only what is due or earned up to the
--         settlement date (the early-settlement rule in Settings) is settled; the rest is unearned.
--     Principal, charges and late penalties are always settled. An early settlement in cash is unchanged.
--  2. Shortfall: a renewal that does not cover the settlement balance is refused when it is saved, confirmed
--     and released. Covering it exactly (nothing released) is allowed.
--  3. The settlement is a renewal entry in the ledger, and is left out of cash collections.
-- =============================================================================

alter table public.loan_renewals
  add column quoted_principal numeric(14, 2),
  add column quoted_interest numeric(14, 2),
  add column quoted_charges numeric(14, 2);
comment on column public.loan_renewals.quoted_charges is 'Unpaid charges and late penalties in quoted_amount (null: quoted before the breakdown was stored).';

alter table public.financial_ledger drop constraint financial_ledger_entry_type_check;
alter table public.financial_ledger add constraint financial_ledger_entry_type_check check (entry_type in (
  'disbursement', 'loan_booked', 'fee_deducted', 'payment', 'payment_reversal',
  'penalty_assessed', 'penalty_waived', 'interest_waived', 'charges_waived',
  'charge_added', 'settlement_rebate', 'reschedule', 'write_off', 'adjustment',
  'opening_balance', 'opening_balance_reversal', 'renewal_settlement'));

-- ---------------------------------------------------------------------------
-- 1. Settlement balance
-- ---------------------------------------------------------------------------
drop function public.lf_settlement_quote(uuid, date);
-- p_renewal: what a renewal settles (see 1 above); otherwise the early-settlement payoff
create or replace function public.lf_settlement_quote(p_loan_id uuid, p_as_of date, p_renewal boolean default false)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  l public.loans%rowtype;
  i public.loan_installments%rowtype;
  v_rule text;
  v_all_interest boolean; -- renewal of a flat loan: the interest is fixed, none of it is unearned
  v_prev date;
  v_current_found boolean := false;
  v_earned numeric;
  v_int_rem numeric;
  v_int numeric;
  v_rebate numeric;
  v_pen numeric;
  v_lines jsonb := '[]'::jsonb;
  t_p numeric := 0; t_i numeric := 0; t_c numeric := 0; t_pen numeric := 0; t_reb numeric := 0;
begin
  select * into l from public.loans where id = p_loan_id;
  if not found then raise exception 'Loan not found'; end if;
  v_rule := coalesce(public.lf_settings(l.organization_id) #>> '{repayment,early_settlement_rule}', 'prorated');
  v_all_interest := p_renewal and l.interest_method = 'flat';
  v_prev := coalesce(l.actual_release_date, l.release_date);

  for i in select * from public.loan_installments where loan_id = l.id order by installment_no loop
    if i.status in ('pending', 'partially_paid') then
      v_int_rem := i.interest_due - i.interest_paid - i.interest_waived;
      if v_all_interest or i.due_date <= p_as_of then
        v_int := v_int_rem;
      elsif not v_current_found then
        v_current_found := true;
        v_earned := case v_rule
          when 'full_period' then i.interest_due
          when 'due_only' then 0
          else round(i.interest_due * greatest(least(p_as_of - v_prev, i.due_date - v_prev), 0)::numeric
                     / greatest(i.due_date - v_prev, 1), 2)
        end;
        v_int := greatest(least(v_earned - i.interest_paid - i.interest_waived, v_int_rem), 0);
      else
        v_int := 0;
      end if;
      v_rebate := v_int_rem - v_int;
      v_pen := (i.penalty_due - i.penalty_paid - i.penalty_waived) + public.lf_projected_penalty(i.id, p_as_of);
      v_lines := v_lines || jsonb_build_object(
        'installment_id', i.id, 'installment_no', i.installment_no, 'due_date', i.due_date,
        'principal', i.principal_due - i.principal_paid,
        'interest', v_int,
        'charges', i.charges_due - i.charges_paid - i.charges_waived,
        'penalty', v_pen,
        'rebate', v_rebate);
      t_p := t_p + (i.principal_due - i.principal_paid);
      t_i := t_i + v_int;
      t_c := t_c + (i.charges_due - i.charges_paid - i.charges_waived);
      t_pen := t_pen + v_pen;
      t_reb := t_reb + v_rebate;
    elsif i.due_date > p_as_of and not v_current_found and i.status = 'paid' then
      null; -- prepaid future installment; nothing due
    end if;
    v_prev := i.due_date;
  end loop;

  return jsonb_build_object(
    'loan_id', l.id, 'as_of', p_as_of, 'rule', v_rule,
    'principal', t_p, 'interest', t_i, 'charges', t_c, 'penalties', t_pen,
    'interest_basis', case when v_all_interest then 'contract' else 'earned' end,
    'total', t_p + t_i + t_c + t_pen, 'interest_rebate', t_reb,
    'contract_remaining', l.total_outstanding,
    'lines', v_lines);
end $$;
revoke execute on function public.lf_settlement_quote(uuid, date, boolean) from public, anon, authenticated;
grant execute on function public.lf_settlement_quote(uuid, date, boolean) to service_role;

create or replace function public.lf_renewal_quote(p_org uuid, p_borrower uuid, p_as_of date, p_loan_ids uuid[] default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  l public.loans%rowtype;
  q jsonb;
  v_loans jsonb := '[]'::jsonb;
  v_total numeric := 0;
  t_p numeric := 0; t_i numeric := 0; t_c numeric := 0; t_pen numeric := 0;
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
    q := public.lf_settlement_quote(l.id, p_as_of, true);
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
      'interest_method', l.interest_method, 'loan_type', l.loan_type, 'interest_basis', q->'interest_basis',
      'total_interest', l.total_interest, 'total_repayment', l.total_repayment, 'total_paid', l.total_paid,
      'pending_renewal_loan', (select nl.loan_number from public.loan_renewals r join public.loans nl on nl.id = r.new_loan_id
                               where r.old_loan_id = l.id and r.status = 'pending' limit 1));
    v_total := v_total + (q->>'total')::numeric;
    t_p := t_p + (q->>'principal')::numeric; t_i := t_i + (q->>'interest')::numeric;
    t_c := t_c + (q->>'charges')::numeric; t_pen := t_pen + (q->>'penalties')::numeric;
  end loop;
  return jsonb_build_object('as_of', p_as_of, 'loans', v_loans, 'total', v_total,
                            'principal', t_p, 'interest', t_i, 'charges', t_c, 'penalties', t_pen,
                            'rule', coalesce(public.lf_settings(p_org) #>> '{repayment,early_settlement_rule}', 'prorated'));
end $$;

-- One message for every place that refuses a renewal that does not cover the previous balance
create or replace function public.lf_check_renewal_covers(p_net_proceeds numeric, p_settlement numeric)
returns void language plpgsql immutable as $$
begin
  if p_settlement > 0 and p_net_proceeds < p_settlement then
    raise exception 'This renewal is short by PHP %. The previous loan needs PHP % to be settled, and the new loan provides PHP % after fees. Increase the new loan amount, or record a payment on the previous loan first.',
      to_char(p_settlement - p_net_proceeds, 'FM999,999,999,990.00'), to_char(p_settlement, 'FM999,999,999,990.00'),
      to_char(p_net_proceeds, 'FM999,999,999,990.00') using errcode = '22023';
  end if;
end $$;
revoke execute on function public.lf_check_renewal_covers(numeric, numeric) from public, anon, authenticated;
grant execute on function public.lf_check_renewal_covers(numeric, numeric) to service_role;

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
    -- what is missing to settle the previous loan(s); the renewal cannot be saved while it is above zero
    'shortfall', greatest(-v_net, 0),
    -- compared with the default of this loan type (cash advances have their own default rate)
    'rate_overridden', (v_params->>'interest_rate')::numeric is distinct from
      case when v_params->>'loan_type' = 'cash_advance'
           then coalesce((public.lf_settings(v_org) #>> '{simplified,cash_advance_rate}')::numeric, (public.lf_settings(v_org) #>> '{interest,default_rate}')::numeric)
           else (public.lf_settings(v_org) #>> '{interest,default_rate}')::numeric end);
end $$;

create or replace function public.lf_simplified_result(p_loan uuid, p_duplicate boolean default false)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'status', l.status, 'approved', l.approved_at is not null,
    'transaction_type', case when exists (select 1 from public.loan_renewals r where r.new_loan_id = l.id and r.status in ('pending', 'settled'))
                             then 'renewal' when a.source = 'additional' then 'additional' else 'new' end,
    'renewal_deduction', coalesce(rn.total, 0),
    'settlement', case when rn.total > 0 then jsonb_build_object('principal', rn.principal, 'interest', rn.interest, 'charges', rn.charges, 'total', rn.total) end, 'net_release', l.net_proceeds - coalesce(rn.total, 0),
    'net_proceeds', l.net_proceeds, 'borrower_id', l.borrower_id,
    'renew_loan_ids', coalesce(rn.ids, '[]'::jsonb), 'duplicate', p_duplicate,
    'loan_type', l.loan_type, 'include_co_maker', not l.without_co_maker)
  from public.loans l
  left join public.loan_applications a on a.loan_id = l.id
  left join lateral (select sum(coalesce(r.settled_amount, r.quoted_amount)) as total, jsonb_agg(r.old_loan_id order by r.created_at) as ids,
                       sum(coalesce(sp.principal_applied, r.quoted_principal)) as principal, sum(coalesce(sp.interest_applied, r.quoted_interest)) as interest,
                       sum(coalesce(sp.charges_applied + sp.penalty_applied, r.quoted_charges)) as charges
                     from public.loan_renewals r left join public.loan_payments sp on sp.id = r.settlement_payment_id where r.new_loan_id = l.id and r.status in ('pending', 'settled')) rn on true
  where l.id = p_loan
$$;

-- ---------------------------------------------------------------------------
-- 2. Saving, confirming and releasing a renewal
-- ---------------------------------------------------------------------------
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
  perform public.lf_check_renewal_covers((s->>'net_proceeds')::numeric, v_deduction);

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
                                      quoted_interest_rebate, quoted_principal, quoted_interest, quoted_charges, quoted_as_of, created_by)
    select v_org, v_id, (x->>'loan_id')::uuid, (x->>'payoff')::numeric, (x->>'contract_balance')::numeric,
           (x->>'interest_rebate')::numeric, (x->>'payoff_principal')::numeric, (x->>'payoff_interest')::numeric,
           (x->>'payoff_charges')::numeric + (x->>'payoff_penalties')::numeric, v_today, v_uid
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
  perform public.lf_check_renewal_covers((s->>'net_proceeds')::numeric, v_deduction);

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
             quoted_interest_rebate = (v_line->>'interest_rebate')::numeric, quoted_as_of = v_today,
             quoted_principal = (v_line->>'payoff_principal')::numeric, quoted_interest = (v_line->>'payoff_interest')::numeric,
             quoted_charges = (v_line->>'payoff_charges')::numeric + (v_line->>'payoff_penalties')::numeric
      where new_loan_id = l.id and old_loan_id = (v_line->>'loan_id')::uuid;
      if not found then
        insert into public.loan_renewals (organization_id, new_loan_id, old_loan_id, quoted_amount, quoted_contract_balance,
                                          quoted_interest_rebate, quoted_principal, quoted_interest, quoted_charges, quoted_as_of, created_by)
        values (v_org, l.id, (v_line->>'loan_id')::uuid, (v_line->>'payoff')::numeric, (v_line->>'contract_balance')::numeric,
                (v_line->>'interest_rebate')::numeric, (v_line->>'payoff_principal')::numeric, (v_line->>'payoff_interest')::numeric,
                (v_line->>'payoff_charges')::numeric + (v_line->>'payoff_penalties')::numeric, v_today, v_uid);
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
  -- the previous balance may have grown since the draft was saved (late penalties, a reversed payment)
  if cardinality(v_renew) > 0 then
    perform public.lf_check_renewal_covers(l.net_proceeds,
      (public.lf_renewal_quote(v_org, l.borrower_id, public.lf_today(v_org), v_renew)->>'total')::numeric);
  end if;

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

create or replace function public.release_loan(p_loan_id uuid, p jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.release');
  l public.loans%rowtype;
  ol public.loans%rowtype;
  a public.loan_agreements%rowtype;
  snap public.loan_terms_snapshots%rowtype;
  rn public.loan_renewals%rowtype;
  v_date date := coalesce(nullif(p->>'release_date', '')::date, public.lf_today(v_org));
  r jsonb;
  v_count integer := 0;
  v_quote jsonb;
  v_pay jsonb;
  v_deduction numeric := 0;
  v_settled integer := 0;
begin
  select * into l from public.loans where id = p_loan_id and organization_id = v_org for update;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found'; end if;
  if l.status <> 'ready_for_release' then
    raise exception 'Loan must be approved and fully signed before release (current status: %)', l.status using errcode = '22023';
  end if;
  if l.approved_at is null then raise exception 'Loan has not been approved' using errcode = '22023'; end if;
  select * into a from public.loan_agreements where loan_id = l.id and status = 'fully_signed'
  order by version desc limit 1;
  if not found then raise exception 'No fully signed agreement found for this loan' using errcode = '22023'; end if;
  if a.signed_pdf_path is null or a.signed_pdf_hash is null then
    raise exception 'The signed agreement PDF has not been finalized yet' using errcode = '22023';
  end if;
  select * into snap from public.loan_terms_snapshots where id = a.terms_snapshot_id;
  if v_date > public.lf_today(v_org) then raise exception 'Release date cannot be in the future' using errcode = '22023'; end if;
  if exists (select 1 from public.loan_installments where loan_id = l.id) then
    raise exception 'Installments already exist for this loan';
  end if;

  -- renewal: settle each previous loan in full as of the release date, from the new loan's proceeds
  for rn in select * from public.loan_renewals where new_loan_id = l.id and status = 'pending' order by created_at for update loop
    select * into ol from public.loans where id = rn.old_loan_id for update;
    if ol.status not in ('active', 'defaulted') or ol.total_outstanding <= 0 then
      update public.loan_renewals set status = 'closed_before_release', settled_amount = 0, settled_as_of = v_date, settled_at = now()
      where id = rn.id;
      continue;
    end if;
    perform public.lf_assess_penalties(ol.id, v_date);
    select * into ol from public.loans where id = ol.id;
    v_quote := public.lf_settlement_quote(ol.id, v_date, true);
    if (v_quote->>'total')::numeric <= 0 then
      raise exception 'Loan % has no payable balance to settle as of %. Close it before releasing this renewal.', ol.loan_number, v_date
        using errcode = '22023';
    end if;
    v_pay := public.lf_record_payment(v_org, jsonb_build_object(
      'loan_id', ol.id, 'amount', (v_quote->>'total')::numeric, 'payment_date', v_date,
      'payment_type', 'settlement', 'method', 'renewal',
      'reference_no', l.loan_number || '/' || ol.loan_number,
      'method_detail', 'Offset against proceeds of renewal loan ' || l.loan_number,
      'notes', format('Settled in full by renewal loan %s released on %s.', l.loan_number, v_date),
      'idempotency_key', gen_random_uuid()), false);
    update public.loan_renewals set
      status = 'settled', settled_amount = (v_quote->>'total')::numeric, settled_contract_balance = ol.total_outstanding,
      settled_interest_rebate = (v_quote->>'interest_rebate')::numeric, settled_as_of = v_date,
      settlement_payment_id = (v_pay->>'payment_id')::uuid, settled_at = now()
    where id = rn.id;
    perform public.lf_system_note(v_org, ol.id, ol.borrower_id,
      format('Settled in full by renewal loan %s: PHP %s offset against its proceeds on %s (payment %s).',
             l.loan_number, to_char((v_quote->>'total')::numeric, 'FM999,999,999,990.00'), v_date, v_pay->>'payment_number'));
    insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, new_data, context)
    values (v_org, auth.uid(), (select full_name from public.user_profiles where id = auth.uid()), 'renewal_balance_settled',
            'loans', ol.id::text,
            jsonb_build_object('loan_number', ol.loan_number, 'settled_amount', v_quote->'total', 'payment_id', v_pay->'payment_id',
                               'payment_number', v_pay->'payment_number', 'interest_rebate', v_quote->'interest_rebate'),
            jsonb_build_object('renewal_loan_id', l.id, 'renewal_loan_number', l.loan_number, 'as_of', v_date));
    v_deduction := v_deduction + (v_quote->>'total')::numeric;
    v_settled := v_settled + 1;
  end loop;
  perform public.lf_check_renewal_covers(l.net_proceeds, v_deduction); -- undoes the settlements above

  for r in select * from jsonb_array_elements(snap.schedule) loop
    insert into public.loan_installments (organization_id, loan_id, installment_no, due_date, opening_balance,
      principal_due, interest_due, charges_due, closing_balance, snapshot_version)
    values (v_org, l.id, (r->>'installment_no')::integer, (r->>'due_date')::date, (r->>'opening_balance')::numeric,
      (r->>'principal')::numeric, (r->>'interest')::numeric, (r->>'charges')::numeric, (r->>'closing_balance')::numeric,
      snap.version);
    v_count := v_count + 1;
  end loop;

  if l.processing_fee > 0 then
    insert into public.loan_charges (organization_id, loan_id, charge_type, description, amount, treatment, created_by)
    values (v_org, l.id, 'processing_fee', 'Processing fee', l.processing_fee, l.charges_treatment, auth.uid());
  end if;
  if l.other_charges > 0 then
    insert into public.loan_charges (organization_id, loan_id, charge_type, description, amount, treatment, created_by)
    values (v_org, l.id, 'other', coalesce(l.other_charges_description, 'Other charges'), l.other_charges, l.charges_treatment, auth.uid());
  end if;

  perform public.lf_post_ledger(l.id, 'disbursement', v_date, l.principal, -l.principal, l.principal, 0, 0, 0,
    'Loan proceeds released' || coalesce(' via ' || nullif(p->>'method', ''), '')
    || case when v_deduction > 0 then format(' (PHP %s offset against previous loan balance; PHP %s paid out)',
         to_char(v_deduction, 'FM999,999,999,990.00'), to_char(l.net_proceeds - v_deduction, 'FM999,999,999,990.00')) else '' end);
  if l.total_charges - l.financed_charges > 0 then
    perform public.lf_post_ledger(l.id, 'fee_deducted', v_date, l.total_charges - l.financed_charges,
      l.total_charges - l.financed_charges, 0, 0, 0, 0, 'Fees and charges deducted from proceeds');
  end if;
  perform public.lf_post_ledger(l.id, 'loan_booked', v_date, l.total_interest + l.financed_charges, 0,
    0, l.total_interest, l.financed_charges, 0, 'Contractual interest and financed charges booked');

  update public.loans set
    status = 'active', released_at = now(), actual_release_date = v_date, released_by = auth.uid(),
    release_method = nullif(p->>'method', ''), release_reference = nullif(p->>'reference', ''),
    activated_at = now(), terms_snapshot_id = snap.id,
    loan_officer_id = coalesce(loan_officer_id, created_by),
    renewal_deduction = v_deduction
  where id = l.id;

  if l.collector_id is not null then
    insert into public.collector_assignments (organization_id, collector_id, borrower_id, loan_id, assigned_by)
    select v_org, l.collector_id, l.borrower_id, l.id, auth.uid()
    where not exists (select 1 from public.collector_assignments where loan_id = l.id and collector_id = l.collector_id and is_active);
  end if;

  perform public.lf_system_note(v_org, l.id, l.borrower_id,
    format('Loan released on %s and activated with %s installments.%s%s', v_date, v_count,
      case when v_date <> l.release_date then format(' (Planned release date was %s; schedule follows the signed agreement.)', l.release_date) else '' end,
      case when v_deduction > 0 then format(' %s previous loan(s) settled for PHP %s; net amount released PHP %s.', v_settled,
        to_char(v_deduction, 'FM999,999,999,990.00'), to_char(l.net_proceeds - v_deduction, 'FM999,999,999,990.00')) else '' end));
  insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, new_data, context)
  values (v_org, auth.uid(), (select full_name from public.user_profiles where id = auth.uid()), 'loan_disbursed', 'loans', l.id::text,
          jsonb_build_object('loan_number', l.loan_number, 'principal', l.principal, 'net_proceeds', l.net_proceeds,
                             'renewal_deduction', v_deduction, 'net_release', l.net_proceeds - v_deduction, 'release_date', v_date,
                             'method', nullif(p->>'method', ''), 'reference', nullif(p->>'reference', '')),
          jsonb_build_object('lending_mode', l.lending_mode));
  perform public.lf_notify_roles(v_org, array['owner', 'admin']::public.app_role[], 'loan_released', 'Loan released',
    format('%s — PHP %s released', l.loan_number, to_char(l.net_proceeds - v_deduction, 'FM999,999,999,990.00')), '/loans/' || l.id);
  return jsonb_build_object('status', 'active', 'installments', v_count, 'renewal_deduction', v_deduction,
                            'net_release', l.net_proceeds - v_deduction, 'settled_loans', v_settled);
end $$;

-- A renewal settlement has its own ledger entry type; its amount is checked against the renewal balance
create or replace function public.lf_record_payment(p_org uuid, p jsonb, p_check_access boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := p_org;
  v_key uuid;
  v_existing uuid;
  l public.loans%rowtype;
  i public.loan_installments%rowtype;
  v_amount numeric;
  v_date date;
  v_type text := coalesce(nullif(p->>'payment_type', ''), 'regular');
  v_method text := coalesce(nullif(p->>'method', ''), 'cash');
  v_target uuid := nullif(p->>'installment_id', '')::uuid;
  v_ref text := nullif(trim(p->>'reference_no'), '');
  v_received_by uuid := coalesce(nullif(p->>'received_by', '')::uuid, auth.uid());
  v_left numeric;
  v_pay_id uuid;
  v_number text;
  v_comp text;
  v_take numeric;
  a_p numeric; a_i numeric; a_c numeric; a_pen numeric; a_reb numeric;
  t_p numeric := 0; t_i numeric := 0; t_c numeric := 0; t_pen numeric := 0; t_reb numeric := 0;
  v_quote jsonb;
  v_line jsonb;
  v_receipt_no text;
begin
  begin
    v_key := (p->>'idempotency_key')::uuid;
    v_amount := round((p->>'amount')::numeric, 2);
    v_date := coalesce(nullif(p->>'payment_date', '')::date, public.lf_today(v_org));
  exception when others then
    raise exception 'Invalid payment input' using errcode = '22023';
  end;
  if v_key is null then raise exception 'An idempotency key is required' using errcode = '22023'; end if;

  select id into v_existing from public.loan_payments where organization_id = v_org and idempotency_key = v_key;
  if found then return public.lf_payment_result(v_existing) || jsonb_build_object('duplicate', true); end if;

  select * into l from public.loans where id = nullif(p->>'loan_id', '')::uuid and organization_id = v_org for update;
  if not found or (p_check_access and not public.can_access_loan(l.id)) then raise exception 'Loan not found' using errcode = '22023'; end if;

  -- re-check after the lock: a concurrent duplicate submission may have just committed
  select id into v_existing from public.loan_payments where organization_id = v_org and idempotency_key = v_key;
  if found then return public.lf_payment_result(v_existing) || jsonb_build_object('duplicate', true); end if;

  if l.status not in ('active', 'defaulted') then
    raise exception 'Payments can only be recorded on active loans (status: %)', l.status using errcode = '22023';
  end if;
  if v_amount is null or v_amount <= 0 then raise exception 'Payment amount must be greater than zero' using errcode = '22023'; end if;
  if v_type not in ('regular', 'settlement') then raise exception 'Invalid payment type' using errcode = '22023'; end if;
  if v_method not in ('cash', 'bank_transfer', 'e_wallet', 'check', 'other', 'renewal') then raise exception 'Invalid payment method' using errcode = '22023'; end if;
  if v_date > public.lf_today(v_org) then raise exception 'Payment date cannot be in the future' using errcode = '22023'; end if;
  if v_date < coalesce(l.actual_release_date, l.release_date) then
    raise exception 'Payment date cannot be before the loan release date' using errcode = '22023';
  end if;
  if l.last_payment_date is not null and v_date < l.last_payment_date then
    raise exception 'Payments must be recorded in date order; the latest payment on loan % is dated %',
      l.loan_number, to_char(l.last_payment_date, 'Mon DD, YYYY') using errcode = '22023';
  end if;
  if v_ref is not null and v_method <> 'cash' and exists (
      select 1 from public.loan_payments where organization_id = v_org and method = v_method
      and lower(reference_no) = lower(v_ref) and status = 'posted') then
    raise exception 'A posted payment with reference "%" already exists. This looks like a duplicate submission.', v_ref
      using errcode = '23505';
  end if;
  if v_target is not null and not exists (select 1 from public.loan_installments where id = v_target and loan_id = l.id
                                          and status in ('pending', 'partially_paid')) then
    raise exception 'Selected installment is not open' using errcode = '22023';
  end if;

  -- bring penalties up to the payment date
  perform public.lf_assess_penalties(l.id, v_date);
  select * into l from public.loans where id = l.id;

  if v_type = 'settlement' then
    v_quote := public.lf_settlement_quote(l.id, v_date, v_method = 'renewal');
    if v_amount <> (v_quote->>'total')::numeric then
      raise exception 'Early settlement amount must be exactly PHP % as of %',
        to_char((v_quote->>'total')::numeric, 'FM999,999,999,990.00'), to_char(v_date, 'Mon DD, YYYY') using errcode = '22023';
    end if;
  elsif v_amount > l.total_outstanding then
    raise exception 'Amount exceeds the total outstanding balance of PHP %',
      to_char(l.total_outstanding, 'FM999,999,999,990.00') using errcode = '22023';
  end if;

  v_number := public.lf_next_ref(v_org, 'payment', 'PAY');
  insert into public.loan_payments (organization_id, loan_id, borrower_id, payment_number, amount, payment_date,
    method, method_detail, reference_no, proof_path, notes, payment_type, target_installment_id,
    idempotency_key, received_by, recorded_by)
  values (v_org, l.id, l.borrower_id, v_number, v_amount, v_date,
    v_method, nullif(p->>'method_detail', ''), v_ref, nullif(p->>'proof_path', ''), nullif(p->>'notes', ''), v_type, v_target,
    v_key, v_received_by, auth.uid())
  returning id into v_pay_id;

  v_left := v_amount;
  for i in select * from public.loan_installments
           where loan_id = l.id and status in ('pending', 'partially_paid')
           order by (id = v_target) desc nulls last, installment_no
           for update loop
    a_p := 0; a_i := 0; a_c := 0; a_pen := 0; a_reb := 0;
    if v_type = 'settlement' then
      select x into v_line from jsonb_array_elements(v_quote->'lines') x where x->>'installment_id' = i.id::text;
      if v_line is null then continue; end if;
      a_p := (v_line->>'principal')::numeric;
      a_i := (v_line->>'interest')::numeric;
      a_c := (v_line->>'charges')::numeric;
      a_pen := (v_line->>'penalty')::numeric;
      a_reb := (v_line->>'rebate')::numeric;
      v_left := v_left - (a_p + a_i + a_c + a_pen);
    else
      exit when v_left <= 0;
      foreach v_comp in array l.allocation_order loop
        exit when v_left <= 0;
        if v_comp = 'penalty' then
          v_take := least(v_left, i.penalty_due - i.penalty_paid - i.penalty_waived); a_pen := v_take;
        elsif v_comp = 'charges' then
          v_take := least(v_left, i.charges_due - i.charges_paid - i.charges_waived); a_c := v_take;
        elsif v_comp = 'interest' then
          v_take := least(v_left, i.interest_due - i.interest_paid - i.interest_waived); a_i := v_take;
        else
          v_take := least(v_left, i.principal_due - i.principal_paid); a_p := v_take;
        end if;
        v_left := v_left - v_take;
      end loop;
    end if;

    if a_p + a_i + a_c + a_pen + a_reb > 0 then
      update public.loan_installments set
        principal_paid = principal_paid + a_p, interest_paid = interest_paid + a_i,
        charges_paid = charges_paid + a_c, penalty_paid = penalty_paid + a_pen,
        interest_waived = interest_waived + a_reb, last_payment_date = v_date
      where id = i.id;
      perform public.lf_refresh_installment(i.id, v_date);
      insert into public.payment_allocations (organization_id, payment_id, loan_id, installment_id,
        principal_amount, interest_amount, charges_amount, penalty_amount, interest_rebate)
      values (v_org, v_pay_id, l.id, i.id, a_p, a_i, a_c, a_pen, a_reb);
      t_p := t_p + a_p; t_i := t_i + a_i; t_c := t_c + a_c; t_pen := t_pen + a_pen; t_reb := t_reb + a_reb;
    end if;
  end loop;

  if v_left <> 0 then
    raise exception 'Payment could not be fully allocated (remaining PHP %)', v_left;
  end if;

  update public.loans set
    principal_paid = principal_paid + t_p, interest_paid = interest_paid + t_i,
    charges_paid = charges_paid + t_c, penalties_paid = penalties_paid + t_pen,
    total_paid = total_paid + v_amount, interest_waived = interest_waived + t_reb,
    last_payment_date = v_date
  where id = l.id;

  perform public.lf_post_ledger(l.id, case when v_method = 'renewal' then 'renewal_settlement' else 'payment' end, v_date, v_amount, v_amount, -t_p, -t_i, -t_c, -t_pen,
    'Payment ' || v_number || case when v_method = 'renewal' then ' (settled by renewal loan ' || coalesce(v_ref, '') || ')'
                                   when v_type = 'settlement' then ' (early settlement)' else '' end, v_pay_id);
  if t_reb > 0 then
    perform public.lf_post_ledger(l.id, 'settlement_rebate', v_date, t_reb, 0, 0, -t_reb, 0, 0,
      'Unearned interest not charged on ' || case when v_method = 'renewal' then 'renewal' else 'early settlement' end, v_pay_id);
  end if;

  select * into l from public.loans where id = l.id;
  if l.total_outstanding = 0 then
    update public.loans set status = 'completed', completed_at = now() where id = l.id;
    perform public.lf_system_note(v_org, l.id, l.borrower_id,
      case when v_method = 'renewal' then 'Loan fully settled by renewal.'
           when v_type = 'settlement' then 'Loan fully paid by early settlement.' else 'Loan fully paid.' end);
  end if;

  update public.loan_payments set
    principal_applied = t_p, interest_applied = t_i, charges_applied = t_c, penalty_applied = t_pen,
    interest_rebated = t_reb, balance_after = l.total_outstanding
  where id = v_pay_id;

  v_receipt_no := public.lf_next_ref(v_org, 'receipt', 'OR');
  insert into public.payment_receipts (organization_id, payment_id, receipt_number, issued_by, data)
  values (v_org, v_pay_id, v_receipt_no, auth.uid(), public.lf_receipt_data(v_pay_id, v_receipt_no));

  return public.lf_payment_result(v_pay_id);
end $$;

-- ---------------------------------------------------------------------------
-- 3. Cash collections leave out renewal settlements: no money was received
-- ---------------------------------------------------------------------------
create or replace function public.dashboard_summary(p_from date default null, p_to date default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('dashboard.view');
  v_today date := public.lf_today(v_org);
  v_from date := coalesce(p_from, (date_trunc('month', v_today) - interval '11 months')::date);
  v_to date := coalesce(p_to, v_today);
  v_scope boolean := public.has_permission('loans.view_all');
  v jsonb;
begin
  create temporary table if not exists _dash_loans (id uuid primary key) on commit drop;
  truncate _dash_loans;
  insert into _dash_loans select id from public.loans l
  where l.organization_id = v_org and (v_scope or public.can_access_loan(l.id));

  select jsonb_build_object(
    'range', jsonb_build_object('from', v_from, 'to', v_to, 'today', v_today),
    'financial', (
      select jsonb_build_object(
        'capital_released', coalesce(sum(l.principal) filter (where l.actual_release_date between v_from and v_to and not l.is_migrated), 0),
        'capital_released_all_time', coalesce(sum(l.principal) filter (where l.actual_release_date is not null and not l.is_migrated), 0),
        'outstanding_principal', coalesce(sum(l.outstanding_principal) filter (where l.status in ('active', 'defaulted')), 0),
        'remaining_receivables', coalesce(sum(l.total_outstanding) filter (where l.status in ('active', 'defaulted')), 0),
        'interest_expected_remaining', coalesce(sum(l.outstanding_interest) filter (where l.status in ('active', 'defaulted')), 0),
        'interest_expected_contract', coalesce(sum(l.total_interest) filter (where l.actual_release_date between v_from and v_to and not l.is_migrated), 0),
        'migrated_loans', count(*) filter (where l.is_migrated and l.status in ('active', 'defaulted', 'completed')),
        'migrated_opening_balance', (select coalesce(sum(m.opening_balance), 0) from public.loan_migrations m join _dash_loans x on x.id = m.loan_id where m.voided_at is null)
      ) from public.loans l join _dash_loans d on d.id = l.id),
    'collections', (
      select jsonb_build_object(
        'total', coalesce(sum(p.amount), 0),
        'principal', coalesce(sum(p.principal_applied), 0),
        'interest', coalesce(sum(p.interest_applied), 0),
        'charges', coalesce(sum(p.charges_applied), 0),
        'penalties', coalesce(sum(p.penalty_applied), 0),
        'count', count(*)
      ) from public.loan_payments p join _dash_loans d on d.id = p.loan_id
      where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and p.payment_date between v_from and v_to),
    'renewals_settled', (
      select jsonb_build_object('total', coalesce(sum(p.amount), 0), 'count', count(*))
      from public.loan_payments p join _dash_loans d on d.id = p.loan_id
      where p.status = 'posted' and p.method = 'renewal' and p.payment_date between v_from and v_to),
    'interest_accrued', (
      select coalesce(sum(i.interest_due - i.interest_waived), 0)
      from public.loan_installments i join _dash_loans d on d.id = i.loan_id join public.loans l on l.id = i.loan_id
      where i.due_date between v_from and least(v_to, v_today) and i.status <> 'rescheduled'
        and (l.migration_as_of is null or i.due_date > l.migration_as_of)),
    'overdue', (
      select jsonb_build_object(
        'amount', coalesce(sum(public.lf_inst_remaining(i)), 0),
        'loans', count(distinct i.loan_id),
        'installments', count(*))
      from public.loan_installments i join _dash_loans d on d.id = i.loan_id
      join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
      where i.status in ('pending', 'partially_paid') and i.due_date < v_today),
    'operational', jsonb_build_object(
      'borrowers', (select count(*) from public.borrowers b where b.organization_id = v_org and b.status = 'active'
                    and (public.has_permission('borrowers.view_all') or public.can_access_borrower(b.id))),
      'active_loans', (select count(*) from public.loans l join _dash_loans d on d.id = l.id where l.status = 'active'),
      'pending_applications', (select count(*) from public.loans l join _dash_loans d on d.id = l.id
                               where l.status in ('draft', 'pending_review', 'approved')),
      'awaiting_signature', (select count(*) from public.loans l join _dash_loans d on d.id = l.id
                             where l.status in ('awaiting_borrower_signature', 'awaiting_lender_signature')),
      'ready_for_release', (select count(*) from public.loans l join _dash_loans d on d.id = l.id where l.status in ('ready_for_release', 'fully_signed')),
      'due_today', (select count(distinct i.loan_id) from public.loan_installments i join _dash_loans d on d.id = i.loan_id
                    where i.due_date = v_today and i.status in ('pending', 'partially_paid')),
      'due_today_amount', (select coalesce(sum(public.lf_inst_remaining(i)), 0) from public.loan_installments i join _dash_loans d on d.id = i.loan_id
                    where i.due_date = v_today and i.status in ('pending', 'partially_paid'))
    ),
    'monthly', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'month', to_char(m, 'YYYY-MM'), 'label', to_char(m, 'Mon YY'),
        'released', coalesce((select sum(l.principal) from public.loans l join _dash_loans d on d.id = l.id
                              where date_trunc('month', l.actual_release_date) = m and not l.is_migrated), 0),
        'loans_released', coalesce((select count(*) from public.loans l join _dash_loans d on d.id = l.id
                              where date_trunc('month', l.actual_release_date) = m and not l.is_migrated), 0),
        'collected', coalesce((select sum(p.amount) from public.loan_payments p join _dash_loans d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and date_trunc('month', p.payment_date) = m), 0),
        'principal_collected', coalesce((select sum(p.principal_applied) from public.loan_payments p join _dash_loans d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and date_trunc('month', p.payment_date) = m), 0),
        'interest_collected', coalesce((select sum(p.interest_applied) from public.loan_payments p join _dash_loans d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and date_trunc('month', p.payment_date) = m), 0),
        'other_collected', coalesce((select sum(p.charges_applied + p.penalty_applied) from public.loan_payments p join _dash_loans d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and date_trunc('month', p.payment_date) = m), 0),
        'scheduled_due', coalesce((select sum(i.principal_due + i.interest_due + i.charges_due) from public.loan_installments i
                               join _dash_loans d on d.id = i.loan_id join public.loans l on l.id = i.loan_id
                               where date_trunc('month', i.due_date) = m and i.status <> 'rescheduled'
                                 and (l.migration_as_of is null or i.due_date > l.migration_as_of)), 0),
        'paid_on_due', coalesce((select sum(i.principal_paid + i.interest_paid + i.charges_paid) from public.loan_installments i
                               join _dash_loans d on d.id = i.loan_id join public.loans l on l.id = i.loan_id
                               where date_trunc('month', i.due_date) = m and i.status <> 'rescheduled'
                                 and (l.migration_as_of is null or i.due_date > l.migration_as_of)), 0)
      ) order by m), '[]'::jsonb)
      from generate_series(date_trunc('month', v_from), date_trunc('month', v_to), interval '1 month') m),
    'portfolio_aging', (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'loans', cnt, 'outstanding_principal', amt) order by ord), '[]'::jsonb)
      from (
        select bucket, ord, count(*) as cnt, sum(outstanding_principal) as amt from (
          select l.outstanding_principal,
            case when x.oldest is null then 'Current'
                 when v_today - x.oldest <= 30 then '1–30 days'
                 when v_today - x.oldest <= 60 then '31–60 days'
                 when v_today - x.oldest <= 90 then '61–90 days'
                 else '90+ days' end as bucket,
            case when x.oldest is null then 0
                 when v_today - x.oldest <= 30 then 1
                 when v_today - x.oldest <= 60 then 2
                 when v_today - x.oldest <= 90 then 3
                 else 4 end as ord
          from public.loans l join _dash_loans d on d.id = l.id
          left join lateral (select min(i.due_date) as oldest from public.loan_installments i
                             where i.loan_id = l.id and i.status in ('pending', 'partially_paid') and i.due_date < v_today) x on true
          where l.status in ('active', 'defaulted')
        ) a group by bucket, ord
      ) g),
    'recent_applications', (
      select coalesce(jsonb_agg(r order by r->>'created_at' desc), '[]'::jsonb) from (
        select jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name, 'principal', l.principal,
                                  'status', l.status, 'created_at', l.created_at) as r
        from public.loans l join _dash_loans d on d.id = l.id join public.borrowers b on b.id = l.borrower_id
        where l.status in ('draft', 'pending_review', 'approved', 'awaiting_borrower_signature', 'awaiting_lender_signature', 'fully_signed', 'ready_for_release')
        order by l.created_at desc limit 6) t),
    'upcoming_payments', (
      select coalesce(jsonb_agg(r order by (r->>'due_date'), (r->>'installment_no')::int), '[]'::jsonb) from (
        select jsonb_build_object('installment_id', i.id, 'loan_id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name,
                                  'installment_no', i.installment_no, 'due_date', i.due_date, 'amount', public.lf_inst_remaining(i)) as r
        from public.loan_installments i join _dash_loans d on d.id = i.loan_id
        join public.loans l on l.id = i.loan_id join public.borrowers b on b.id = l.borrower_id
        where i.status in ('pending', 'partially_paid') and i.due_date between v_today and v_today + 7 and l.status = 'active'
        order by i.due_date, i.installment_no limit 8) t),
    'recent_collections', (
      select coalesce(jsonb_agg(r order by r->>'created_at' desc), '[]'::jsonb) from (
        select jsonb_build_object('payment_id', p.id, 'payment_number', p.payment_number, 'loan_id', l.id, 'loan_number', l.loan_number,
                                  'borrower_name', b.full_name, 'amount', p.amount, 'payment_date', p.payment_date, 'method', p.method,
                                  'created_at', p.created_at) as r
        from public.loan_payments p join _dash_loans d on d.id = p.loan_id
        join public.loans l on l.id = p.loan_id join public.borrowers b on b.id = p.borrower_id
        where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' order by p.created_at desc limit 6) t),
    'overdue_borrowers', (
      select coalesce(jsonb_agg(r order by (r->>'overdue_amount')::numeric desc), '[]'::jsonb) from (
        select jsonb_build_object('loan_id', l.id, 'loan_number', l.loan_number, 'borrower_id', b.id, 'borrower_name', b.full_name,
                                  'mobile_number', b.mobile_number, 'overdue_amount', sum(public.lf_inst_remaining(i)),
                                  'days_overdue', v_today - min(i.due_date)) as r
        from public.loan_installments i join _dash_loans d on d.id = i.loan_id
        join public.loans l on l.id = i.loan_id join public.borrowers b on b.id = l.borrower_id
        where i.status in ('pending', 'partially_paid') and i.due_date < v_today and l.status in ('active', 'defaulted')
        group by l.id, l.loan_number, b.id, b.full_name, b.mobile_number
        order by sum(public.lf_inst_remaining(i)) desc limit 6) t),
    'recently_signed', (
      select coalesce(jsonb_agg(r order by r->>'fully_signed_at' desc), '[]'::jsonb) from (
        select jsonb_build_object('agreement_id', a.id, 'agreement_number', a.agreement_number, 'loan_id', l.id,
                                  'loan_number', l.loan_number, 'borrower_name', b.full_name, 'fully_signed_at', a.fully_signed_at) as r
        from public.loan_agreements a join _dash_loans d on d.id = a.loan_id
        join public.loans l on l.id = a.loan_id join public.borrowers b on b.id = l.borrower_id
        where a.status = 'fully_signed' order by a.fully_signed_at desc limit 6) t)
  ) into v;
  return v;
end $$;

create or replace function public.collections_summary()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('payments.view');
  v_today date := public.lf_today(v_org);
  v_scope boolean := public.has_permission('loans.view_all');
begin
  return (
    with scoped as (select id from public.loans l where l.organization_id = v_org and (v_scope or public.can_access_loan(l.id))),
    pay as (select p.* from public.loan_payments p join scoped s on s.id = p.loan_id where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal')
    select jsonb_build_object(
      'today', v_today,
      'collected_today', coalesce((select sum(amount) from pay where payment_date = v_today), 0),
      'collected_week', coalesce((select sum(amount) from pay where payment_date >= date_trunc('week', v_today)::date), 0),
      'collected_month', coalesce((select sum(amount) from pay where payment_date >= date_trunc('month', v_today)::date), 0),
      'count_today', (select count(*) from pay where payment_date = v_today),
      'due_today', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i join scoped s on s.id = i.loan_id
                             join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
                             where i.status in ('pending', 'partially_paid') and i.due_date = v_today), 0),
      'overdue', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i join scoped s on s.id = i.loan_id
                           join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
                           where i.status in ('pending', 'partially_paid') and i.due_date < v_today), 0),
      'receivables', coalesce((select sum(l.total_outstanding) from public.loans l join scoped s on s.id = l.id
                               where l.status in ('active', 'defaulted')), 0),
      'upcoming_7d', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i join scoped s on s.id = i.loan_id
                               join public.loans l on l.id = i.loan_id and l.status = 'active'
                               where i.status in ('pending', 'partially_paid') and i.due_date between v_today + 1 and v_today + 7), 0)
    ));
end $$;

create or replace function public.get_report(p_report text, p_from date default null, p_to date default null, p_filters jsonb default '{}'::jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('reports.view');
  v_today date := public.lf_today(v_org);
  v_from date := coalesce(p_from, date_trunc('month', v_today)::date);
  v_to date := coalesce(p_to, v_today);
  v_scope boolean := public.has_permission('loans.view_all');
  v_collector uuid := nullif(p_filters->>'collector_id', '')::uuid;
  v_cols jsonb;
  v_rows jsonb;
begin
  create temporary table if not exists _rep_loans (id uuid primary key) on commit drop;
  truncate _rep_loans;
  insert into _rep_loans select id from public.loans l
  where l.organization_id = v_org and (v_scope or public.can_access_loan(l.id))
    and (v_collector is null or l.collector_id = v_collector);

  if p_report = 'loans_released' then
    v_cols := '[{"key":"loan_number","label":"Loan #"},{"key":"borrower_name","label":"Borrower"},{"key":"product","label":"Product"},
                {"key":"release_date","label":"Released","type":"date"},{"key":"interest","label":"Rate"},
                {"key":"principal","label":"Principal","type":"money","total":true},{"key":"net_proceeds","label":"Net proceeds","type":"money","total":true},
                {"key":"total_interest","label":"Contract interest","type":"money","total":true},{"key":"total_repayment","label":"Total repayment","type":"money","total":true},
                {"key":"officer","label":"Loan officer"}]';
    select coalesce(jsonb_agg(jsonb_build_object('loan_id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name, 'product', p.name,
             'release_date', l.actual_release_date,
             'interest', trim_scale(l.interest_rate)::text || '% / ' || l.rate_period || ' (' || l.interest_method || ')',
             'principal', l.principal, 'net_proceeds', l.net_proceeds, 'total_interest', l.total_interest,
             'total_repayment', l.total_repayment, 'officer', u.full_name) order by l.actual_release_date, l.loan_number), '[]'::jsonb)
      into v_rows
    from public.loans l join _rep_loans r on r.id = l.id join public.borrowers b on b.id = l.borrower_id
    left join public.loan_products p on p.id = l.product_id left join public.user_profiles u on u.id = l.loan_officer_id
    where l.actual_release_date between v_from and v_to and not l.is_migrated;

  elsif p_report in ('principal_outstanding', 'outstanding_receivables') then
    v_cols := case when p_report = 'principal_outstanding' then
      '[{"key":"loan_number","label":"Loan #"},{"key":"borrower_name","label":"Borrower"},{"key":"status","label":"Status","type":"status"},
        {"key":"maturity_date","label":"Maturity","type":"date"},{"key":"principal","label":"Principal","type":"money","total":true},
        {"key":"principal_paid","label":"Principal paid","type":"money","total":true},
        {"key":"outstanding_principal","label":"Outstanding principal","type":"money","total":true}]'::jsonb
      else
      '[{"key":"loan_number","label":"Loan #"},{"key":"borrower_name","label":"Borrower"},{"key":"status","label":"Status","type":"status"},
        {"key":"outstanding_principal","label":"Principal","type":"money","total":true},{"key":"outstanding_interest","label":"Interest","type":"money","total":true},
        {"key":"outstanding_charges","label":"Charges","type":"money","total":true},{"key":"outstanding_penalties","label":"Penalties","type":"money","total":true},
        {"key":"total_outstanding","label":"Total receivable","type":"money","total":true},{"key":"overdue_amount","label":"Of which overdue","type":"money","total":true}]'::jsonb end;
    select coalesce(jsonb_agg(jsonb_build_object('loan_id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name, 'status', l.status,
             'maturity_date', l.maturity_date, 'principal', l.principal, 'principal_paid', l.principal_paid,
             'outstanding_principal', l.outstanding_principal, 'outstanding_interest', l.outstanding_interest,
             'outstanding_charges', l.outstanding_charges, 'outstanding_penalties', l.outstanding_penalties,
             'total_outstanding', l.total_outstanding,
             'overdue_amount', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i
                                         where i.loan_id = l.id and i.status in ('pending', 'partially_paid') and i.due_date < v_today), 0))
             order by l.total_outstanding desc), '[]'::jsonb)
      into v_rows
    from public.loans l join _rep_loans r on r.id = l.id join public.borrowers b on b.id = l.borrower_id
    where l.status in ('active', 'defaulted');

  elsif p_report = 'interest_earned' then
    v_cols := '[{"key":"loan_number","label":"Loan #"},{"key":"borrower_name","label":"Borrower"},{"key":"method","label":"Method"},
                {"key":"accrued","label":"Accrued (due in period)","type":"money","total":true},
                {"key":"collected","label":"Collected in period","type":"money","total":true},
                {"key":"waived","label":"Waived/rebated","type":"money","total":true},
                {"key":"expected_remaining","label":"Expected (future)","type":"money","total":true}]';
    select coalesce(jsonb_agg(x order by x->>'loan_number'), '[]'::jsonb) into v_rows from (
      select jsonb_build_object('loan_id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name, 'method', l.interest_method,
        'accrued', coalesce((select sum(i.interest_due) from public.loan_installments i where i.loan_id = l.id
                             and i.due_date between v_from and v_to and i.status <> 'rescheduled'
                             and (l.migration_as_of is null or i.due_date > l.migration_as_of)), 0),
        'collected', coalesce((select sum(p.interest_applied) from public.loan_payments p where p.loan_id = l.id and p.status = 'posted' and not p.is_migrated
                               and p.payment_date between v_from and v_to), 0),
        'waived', coalesce((select sum(i.interest_waived) from public.loan_installments i where i.loan_id = l.id
                            and i.due_date between v_from and v_to), 0),
        'expected_remaining', coalesce((select sum(i.interest_due - i.interest_paid - i.interest_waived) from public.loan_installments i
                                        where i.loan_id = l.id and i.due_date > v_to and i.status in ('pending', 'partially_paid')), 0)) as x
      from public.loans l join _rep_loans r on r.id = l.id join public.borrowers b on b.id = l.borrower_id
      where l.status in ('active', 'defaulted', 'completed')
    ) t
    where (x->>'accrued')::numeric <> 0 or (x->>'collected')::numeric <> 0 or (x->>'expected_remaining')::numeric <> 0;

  elsif p_report in ('interest_collected', 'total_collections') then
    v_cols := case when p_report = 'interest_collected' then
      '[{"key":"payment_date","label":"Date","type":"date"},{"key":"payment_number","label":"Payment #"},{"key":"receipt_number","label":"Receipt #"},
        {"key":"loan_number","label":"Loan #"},{"key":"borrower_name","label":"Borrower"},
        {"key":"interest","label":"Interest collected","type":"money","total":true}]'::jsonb
      else
      '[{"key":"payment_date","label":"Date","type":"date"},{"key":"payment_number","label":"Payment #"},{"key":"receipt_number","label":"Receipt #"},
        {"key":"loan_number","label":"Loan #"},{"key":"borrower_name","label":"Borrower"},{"key":"method","label":"Method"},
        {"key":"principal","label":"Principal","type":"money","total":true},{"key":"interest","label":"Interest","type":"money","total":true},
        {"key":"charges","label":"Charges","type":"money","total":true},{"key":"penalties","label":"Penalties","type":"money","total":true},
        {"key":"amount","label":"Total","type":"money","total":true},{"key":"collector","label":"Collector"}]'::jsonb end;
    select coalesce(jsonb_agg(jsonb_build_object('payment_id', p.id, 'loan_id', l.id, 'payment_date', p.payment_date,
             'payment_number', p.payment_number, 'receipt_number', rc.receipt_number, 'loan_number', l.loan_number,
             'borrower_name', b.full_name, 'method', replace(p.method, '_', ' '),
             'principal', p.principal_applied, 'interest', p.interest_applied, 'charges', p.charges_applied,
             'penalties', p.penalty_applied, 'amount', p.amount, 'collector', u.full_name)
             order by p.payment_date, p.payment_number), '[]'::jsonb)
      into v_rows
    from public.loan_payments p join _rep_loans r on r.id = p.loan_id join public.loans l on l.id = p.loan_id
    join public.borrowers b on b.id = p.borrower_id left join public.payment_receipts rc on rc.payment_id = p.id
    left join public.user_profiles u on u.id = p.received_by
    where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and p.payment_date between v_from and v_to
      and (p_report <> 'interest_collected' or p.interest_applied > 0);

  elsif p_report = 'overdue_accounts' then
    v_cols := '[{"key":"borrower_name","label":"Borrower"},{"key":"mobile_number","label":"Mobile"},{"key":"loan_number","label":"Loan #"},
                {"key":"oldest_due_date","label":"Oldest due","type":"date"},{"key":"days_overdue","label":"Days overdue","type":"number"},
                {"key":"installments","label":"Installments","type":"number"},
                {"key":"overdue_amount","label":"Overdue amount","type":"money","total":true},
                {"key":"penalties","label":"Penalties (to date)","type":"money","total":true},{"key":"collector","label":"Collector"}]';
    select coalesce(jsonb_agg(x order by (x->>'days_overdue')::int desc), '[]'::jsonb) into v_rows from (
      select jsonb_build_object('loan_id', l.id, 'borrower_name', b.full_name, 'mobile_number', b.mobile_number, 'loan_number', l.loan_number,
        'oldest_due_date', min(i.due_date), 'days_overdue', v_today - min(i.due_date), 'installments', count(*),
        'overdue_amount', sum(public.lf_inst_base_remaining(i)),
        'penalties', sum((i.penalty_due - i.penalty_paid - i.penalty_waived) + public.lf_projected_penalty(i.id, v_today)),
        'collector', u.full_name) as x
      from public.loan_installments i join _rep_loans r on r.id = i.loan_id
      join public.loans l on l.id = i.loan_id join public.borrowers b on b.id = l.borrower_id
      left join public.user_profiles u on u.id = l.collector_id
      where i.status in ('pending', 'partially_paid') and i.due_date < v_today and l.status in ('active', 'defaulted')
      group by l.id, b.full_name, b.mobile_number, l.loan_number, u.full_name
    ) t;

  elsif p_report in ('completed_loans', 'defaulted_loans') then
    v_cols := '[{"key":"loan_number","label":"Loan #"},{"key":"borrower_name","label":"Borrower"},{"key":"release_date","label":"Released","type":"date"},
                {"key":"closed_date","label":"Closed / defaulted","type":"date"},{"key":"principal","label":"Principal","type":"money","total":true},
                {"key":"total_paid","label":"Total paid","type":"money","total":true},{"key":"interest_paid","label":"Interest paid","type":"money","total":true},
                {"key":"total_outstanding","label":"Outstanding","type":"money","total":true}]';
    select coalesce(jsonb_agg(jsonb_build_object('loan_id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name,
             'release_date', l.actual_release_date,
             'closed_date', (case when p_report = 'completed_loans' then l.completed_at else l.defaulted_at end at time zone 'Asia/Manila')::date,
             'principal', l.principal, 'total_paid', l.total_paid, 'interest_paid', l.interest_paid, 'total_outstanding', l.total_outstanding)
             order by l.loan_number), '[]'::jsonb)
      into v_rows
    from public.loans l join _rep_loans r on r.id = l.id join public.borrowers b on b.id = l.borrower_id
    where (p_report = 'completed_loans' and l.status = 'completed'
           and (l.completed_at at time zone 'Asia/Manila')::date between v_from and v_to)
       or (p_report = 'defaulted_loans' and l.status = 'defaulted');

  elsif p_report = 'collector_performance' then
    v_cols := '[{"key":"collector","label":"Collector"},{"key":"loans","label":"Assigned loans","type":"number","total":true},
                {"key":"due","label":"Due in period","type":"money","total":true},{"key":"collected","label":"Collected","type":"money","total":true},
                {"key":"payments","label":"Payments","type":"number","total":true},{"key":"rate","label":"Collection rate","type":"percent"},
                {"key":"overdue","label":"Overdue now","type":"money","total":true}]';
    select coalesce(jsonb_agg(x order by x->>'collector'), '[]'::jsonb) into v_rows from (
      select jsonb_build_object('collector_id', u.id, 'collector', u.full_name,
        'loans', (select count(*) from public.loans l join _rep_loans r on r.id = l.id where l.collector_id = u.id and l.status in ('active', 'defaulted')),
        'due', coalesce((select sum(i.principal_due + i.interest_due + i.charges_due) from public.loan_installments i join public.loans l on l.id = i.loan_id
                         join _rep_loans r on r.id = l.id where l.collector_id = u.id and i.due_date between v_from and v_to and i.status <> 'rescheduled'
                         and (l.migration_as_of is null or i.due_date > l.migration_as_of)), 0),
        'collected', coalesce((select sum(p.amount) from public.loan_payments p join _rep_loans r on r.id = p.loan_id
                               where p.received_by = u.id and p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and p.payment_date between v_from and v_to), 0),
        'payments', (select count(*) from public.loan_payments p join _rep_loans r on r.id = p.loan_id
                     where p.received_by = u.id and p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and p.payment_date between v_from and v_to),
        'overdue', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i join public.loans l on l.id = i.loan_id
                             join _rep_loans r on r.id = l.id where l.collector_id = u.id and i.status in ('pending', 'partially_paid')
                             and i.due_date < v_today and l.status in ('active', 'defaulted')), 0)) as x
      from public.user_profiles u
      join public.user_roles ur on ur.user_id = u.id and ur.organization_id = v_org
      where u.organization_id = v_org and (ur.role = 'collector'
        or exists (select 1 from public.loan_payments p where p.received_by = u.id and not p.is_migrated and p.method <> 'renewal' and p.payment_date between v_from and v_to)
        or exists (select 1 from public.loans l where l.collector_id = u.id))
        and (v_collector is null or u.id = v_collector)
    ) t;
    select coalesce(jsonb_agg(x || jsonb_build_object('rate', case when (x->>'due')::numeric > 0
                    then round((x->>'collected')::numeric / (x->>'due')::numeric * 100, 1) else null end)), '[]'::jsonb)
      into v_rows from jsonb_array_elements(v_rows) x;

  elsif p_report = 'borrower_performance' then
    v_cols := '[{"key":"borrower_name","label":"Borrower"},{"key":"borrower_code","label":"Code"},{"key":"loans","label":"Loans","type":"number"},
                {"key":"due_installments","label":"Installments due","type":"number","total":true},{"key":"on_time","label":"Paid on time","type":"number","total":true},
                {"key":"late","label":"Paid late","type":"number","total":true},{"key":"overdue","label":"Currently overdue","type":"number","total":true},
                {"key":"on_time_rate","label":"On-time rate","type":"percent"},{"key":"total_paid","label":"Total paid","type":"money","total":true}]';
    select coalesce(jsonb_agg(x order by x->>'borrower_name'), '[]'::jsonb) into v_rows from (
      select jsonb_build_object('borrower_id', b.id, 'borrower_name', b.full_name, 'borrower_code', b.borrower_code,
        'loans', count(distinct l.id),
        'due_installments', count(i.id) filter (where i.due_date <= v_today and i.status <> 'rescheduled' and not (i.status = 'paid' and i.paid_at is null)),
        'on_time', count(i.id) filter (where i.status = 'paid' and i.paid_at <= i.due_date),
        'late', count(i.id) filter (where i.status = 'paid' and i.paid_at > i.due_date),
        'overdue', count(i.id) filter (where i.status in ('pending', 'partially_paid') and i.due_date < v_today),
        'on_time_rate', case when count(i.id) filter (where i.due_date <= v_today and i.status <> 'rescheduled' and not (i.status = 'paid' and i.paid_at is null)) > 0
                        then round(count(i.id) filter (where i.status = 'paid' and i.paid_at <= i.due_date)::numeric * 100
                                   / count(i.id) filter (where i.due_date <= v_today and i.status <> 'rescheduled' and not (i.status = 'paid' and i.paid_at is null)), 1) end,
        'total_paid', (select coalesce(sum(l2.total_paid), 0) from public.loans l2 join _rep_loans r2 on r2.id = l2.id where l2.borrower_id = b.id)) as x
      from public.borrowers b
      join public.loans l on l.borrower_id = b.id join _rep_loans r on r.id = l.id
      left join public.loan_installments i on i.loan_id = l.id
      where l.status in ('active', 'defaulted', 'completed')
      group by b.id, b.full_name, b.borrower_code
    ) t;

  elsif p_report in ('daily_cash', 'monthly_cash') then
    v_cols := '[{"key":"period","label":"Period"},{"key":"payments","label":"Payments","type":"number","total":true},
                {"key":"cash","label":"Cash","type":"money","total":true},{"key":"bank_transfer","label":"Bank transfer","type":"money","total":true},
                {"key":"e_wallet","label":"E-wallet","type":"money","total":true},{"key":"other","label":"Check / other","type":"money","total":true},
                {"key":"collected","label":"Total collected","type":"money","total":true},
                {"key":"released","label":"Loans released (net cash out)","type":"money","total":true},
                {"key":"net","label":"Net cash flow","type":"money","total":true}]';
    select coalesce(jsonb_agg(x order by x->>'sort'), '[]'::jsonb) into v_rows from (
      select jsonb_build_object(
        'sort', to_char(d, 'YYYY-MM-DD'),
        'period', case when p_report = 'daily_cash' then to_char(d, 'Mon DD, YYYY (Dy)') else to_char(d, 'FMMonth YYYY') end,
        'payments', count(p.id),
        'cash', coalesce(sum(p.amount) filter (where p.method = 'cash'), 0),
        'bank_transfer', coalesce(sum(p.amount) filter (where p.method = 'bank_transfer'), 0),
        'e_wallet', coalesce(sum(p.amount) filter (where p.method = 'e_wallet'), 0),
        'other', coalesce(sum(p.amount) filter (where p.method in ('check', 'other')), 0),
        'collected', coalesce(sum(p.amount), 0),
        'released', rel.amount,
        'net', coalesce(sum(p.amount), 0) - rel.amount) as x
      from generate_series(case when p_report = 'daily_cash' then v_from else date_trunc('month', v_from)::date end, v_to,
                           case when p_report = 'daily_cash' then interval '1 day' else interval '1 month' end) d
      left join public.loan_payments p on p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and p.loan_id in (select id from _rep_loans)
        and p.payment_date >= d::date
        and p.payment_date < (d + case when p_report = 'daily_cash' then interval '1 day' else interval '1 month' end)::date
        and p.payment_date between v_from and v_to
      left join lateral (
        select coalesce(sum(-fl.cash_delta), 0) as amount from public.financial_ledger fl
        where fl.loan_id in (select id from _rep_loans) and fl.entry_type in ('disbursement', 'fee_deducted')
          and fl.entry_date >= d::date
          and fl.entry_date < (d + case when p_report = 'daily_cash' then interval '1 day' else interval '1 month' end)::date
          and fl.entry_date between v_from and v_to
      ) gross on true
      -- the part of a renewal that settled the previous loan never left the cash box
      left join lateral (
        select gross.amount - coalesce(sum(rp.amount), 0) as amount from public.loan_payments rp
        where rp.loan_id in (select id from _rep_loans) and rp.status = 'posted' and rp.method = 'renewal'
          and rp.payment_date >= d::date
          and rp.payment_date < (d + case when p_report = 'daily_cash' then interval '1 day' else interval '1 month' end)::date
          and rp.payment_date between v_from and v_to
      ) rel on true
      group by d, rel.amount
    ) t;
  elsif p_report = 'migrated_loans' then
    v_cols := '[{"key":"loan_number","label":"Loan #"},{"key":"borrower_name","label":"Borrower"},{"key":"reference","label":"Old reference"},
                {"key":"loan_date","label":"Loan date","type":"date"},{"key":"as_of","label":"Balance as of","type":"date"},
                {"key":"principal","label":"Original amount","type":"money","total":true},
                {"key":"paid_before","label":"Paid before LendFlow","type":"money","total":true},
                {"key":"opening_balance","label":"Balance brought forward","type":"money","total":true},
                {"key":"collected_since","label":"Collected since","type":"money","total":true},
                {"key":"total_outstanding","label":"Balance now","type":"money","total":true},{"key":"status","label":"Status","type":"status"}]';
    select coalesce(jsonb_agg(jsonb_build_object('loan_id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name,
             'reference', m.original_reference, 'loan_date', l.actual_release_date, 'as_of', m.as_of, 'principal', l.principal,
             'paid_before', m.paid_before, 'opening_balance', m.opening_balance,
             'collected_since', coalesce((select sum(p.amount) from public.loan_payments p where p.loan_id = l.id and p.status = 'posted'
                                          and not p.is_migrated), 0),
             'total_outstanding', l.total_outstanding, 'status', l.status) order by b.full_name, l.loan_number), '[]'::jsonb)
      into v_rows
    from public.loan_migrations m join public.loans l on l.id = m.loan_id join _rep_loans r on r.id = l.id
    join public.borrowers b on b.id = l.borrower_id
    where m.voided_at is null;
  else
    raise exception 'Unknown report "%"', p_report using errcode = '22023';
  end if;

  return jsonb_build_object(
    'report', p_report, 'from', v_from, 'to', v_to, 'generated_at', now(),
    'columns', v_cols, 'rows', coalesce(v_rows, '[]'::jsonb),
    'totals', (select coalesce(jsonb_object_agg(c->>'key', (select coalesce(sum((r->>(c->>'key'))::numeric), 0)
                                                             from jsonb_array_elements(coalesce(v_rows, '[]'::jsonb)) r)), '{}'::jsonb)
               from jsonb_array_elements(v_cols) c where (c->>'total')::boolean));
end $$;
