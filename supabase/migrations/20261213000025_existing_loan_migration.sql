-- =============================================================================
-- LendFlow — Existing borrower / loan migration
--
-- Loans that were released and partly repaid before the business started using LendFlow are
-- recorded as they stand today; they are not new loans:
--  * the original loan date, amount, rate and schedule are kept; the repayment continues from the
--    first unpaid installment;
--  * no disbursement is posted. The ledger starts with ONE opening entry (cash effect zero) for the
--    balance brought forward;
--  * payments made before LendFlow are stored as history (loan_payments.is_migrated). They explain the
--    balance but are not counted as collections, and no LendFlow receipt is issued for them;
--  * from then on the loan is an ordinary active loan: payments, penalties, settlement, renewal,
--    rescheduling, collections and receivables reports all work on it unchanged.
--
-- Cash and income reports (loans released, collections, interest collected, cash flow, dashboard
-- totals) therefore contain only money that moved in LendFlow. Balance reports (receivables,
-- principal outstanding, overdue, aging, due payments) include migrated loans in full.
-- A new report, "migrated_loans", reconciles the balances brought forward.
--
-- Existing loans, payments and ledger entries are not changed.
-- =============================================================================

alter table public.loans
  add column is_migrated boolean not null default false,
  add column migration_as_of date,
  add constraint loans_migration_as_of_check check (is_migrated = (migration_as_of is not null));
alter table public.loan_payments add column is_migrated boolean not null default false;
create index loans_org_migrated_idx on public.loans (organization_id) where is_migrated;

alter table public.financial_ledger drop constraint financial_ledger_entry_type_check;
alter table public.financial_ledger add constraint financial_ledger_entry_type_check check (entry_type in (
  'disbursement', 'loan_booked', 'fee_deducted', 'payment', 'payment_reversal',
  'penalty_assessed', 'penalty_waived', 'interest_waived', 'charges_waived',
  'charge_added', 'settlement_rebate', 'reschedule', 'write_off', 'adjustment',
  'opening_balance', 'opening_balance_reversal'));

-- What was entered and the balance brought forward (one row per migrated loan)
create table public.loan_migrations (
  loan_id uuid primary key references public.loans (id) on delete restrict,
  organization_id uuid not null references public.organizations (id) on delete restrict,
  as_of date not null,
  original_reference text,
  payment_detail text not null check (payment_detail in ('none', 'total', 'itemized')),
  paid_before numeric(14, 2) not null default 0,
  principal_paid_before numeric(14, 2) not null default 0,
  interest_paid_before numeric(14, 2) not null default 0,
  opening_principal numeric(14, 2) not null,
  opening_interest numeric(14, 2) not null,
  opening_penalties numeric(14, 2) not null default 0,
  opening_balance numeric(14, 2) generated always as (opening_principal + opening_interest + opening_penalties) stored,
  schedule_adjusted boolean not null default false,
  input jsonb not null,
  notes text,
  created_by uuid references public.user_profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  voided_at timestamptz,
  voided_by uuid references public.user_profiles (id) on delete set null,
  void_reason text
);
create index loan_migrations_org_idx on public.loan_migrations (organization_id, created_at);
alter table public.loan_migrations enable row level security;
create policy loan_migrations_select on public.loan_migrations for select to authenticated
  using (organization_id = public.current_org_id() and public.can_access_loan(loan_id));
revoke insert, update, delete on public.loan_migrations from anon, authenticated;
grant select on public.loan_migrations to authenticated, service_role;
create trigger loan_migrations_no_delete before delete on public.loan_migrations
  for each row execute function public.lf_block_mutation();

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
-- Permission: bring existing loans into LendFlow (owner and admin by default)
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
    'loans.override_rate', 'loans.migrate'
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
      'payments.reverse', 'payments.adjust', 'collections.assign', 'reports.view', 'templates.manage', 'loans.override_rate', 'loans.migrate']
    when 'loan_officer' then array[
      'dashboard.view', 'borrowers.view', 'borrowers.create', 'borrowers.edit', 'borrowers.view_sensitive',
      'loans.view', 'loans.create', 'agreements.view', 'agreements.generate', 'payments.view']
    when 'collector' then array[
      'dashboard.view', 'borrowers.view', 'loans.view', 'payments.view', 'payments.record']
  end
$$;

insert into public.role_permissions (organization_id, role, permission)
select o.id, 'admin', 'loans.migrate' from public.organizations o
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Build a migrated loan from what is in the lender's manual records (read only)
--
-- Input: loan_type, principal, interest_rate, interest_method, rate_period, loan_date, first_due_date
-- (or collection_date), repayment_frequency, pay_days, term_months or term_count, as_of, and
--   payments            [{payment_date, amount, method, reference_no, notes}] — or —
--   total_paid          one total when the individual payments are not available (last_payment_date optional)
--   outstanding_balance the balance in the manual records, without penalties (default: computed)
--   remaining_schedule  [{due_date, amount}] when the remaining installments differ from the computed ones
--   unpaid_penalties    penalties still owed as of the balance date
--
-- Contract interest = total paid + outstanding balance - principal, so the books always agree with the
-- balance the lender states, whatever rounding their manual computation used.
-- ---------------------------------------------------------------------------
create or replace function public.lf_migration_build(p_org uuid, p jsonb)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  st jsonb := public.lf_settings(p_org);
  v_today date := public.lf_today(p_org);
  v_ca boolean := coalesce(p->>'loan_type', 'installment') = 'cash_advance';
  v_loan_date date; v_as_of date; v_first date; v_last_pay date;
  v_params jsonb; v_calc jsonb; s jsonb; sched jsonb; r jsonb;
  v_n integer; k integer; j integer;
  v_principal numeric; v_contract numeric;
  v_paid numeric := 0; v_balance numeric; v_pen numeric;
  v_detail text := 'none'; v_stated_total numeric;
  v_pays jsonb := '[]'::jsonb; v_amt numeric; v_date date; v_method text;
  v_int_first boolean;
  v_left numeric; v_take numeric;
  -- rows
  a_due date[] := '{}'; a_p numeric[] := '{}'; a_i numeric[] := '{}'; a_pp numeric[] := '{}'; a_ip numeric[] := '{}';
  b_due date[] := '{}'; b_p numeric[] := '{}'; b_i numeric[] := '{}'; b_pp numeric[] := '{}'; b_ip numeric[] := '{}';
  a_done date[] := '{}'; a_last date[] := '{}';
  v_closed integer := 0; v_adjusted boolean := false;
  c_due date[] := '{}'; c_amt numeric[] := '{}'; v_custom boolean;
  t_p numeric := 0; t_i numeric := 0; o_p numeric; o_i numeric;
  cp numeric; ci numeric; sp numeric := 0; si numeric := 0;
  cum numeric; x1 numeric; x2 numeric; v_weight numeric;
  v_rows jsonb := '[]'::jsonb; v_hist jsonb := '[]'::jsonb; v_alloc jsonb; v_bal numeric;
  h_p numeric; h_i numeric; v_tp numeric; v_ti numeric; v_cum_paid numeric := 0; v_seq integer := 0;
  v_comp integer; v_pen_row integer; v_overdue numeric := 0; v_overdue_n integer := 0;
  v_warn jsonb := '[]'::jsonb; v_next jsonb; v_remaining integer := 0;
begin
  begin
    v_loan_date := nullif(p->>'loan_date', '')::date;
    v_as_of := coalesce(nullif(p->>'as_of', '')::date, v_today);
    v_last_pay := nullif(p->>'last_payment_date', '')::date;
    v_first := nullif(coalesce(nullif(p->>'collection_date', ''), p->>'first_due_date'), '')::date;
    v_stated_total := round(nullif(p->>'total_paid', '')::numeric, 2);
    v_balance := round(nullif(p->>'outstanding_balance', '')::numeric, 2);
    v_pen := round(coalesce(nullif(p->>'unpaid_penalties', '')::numeric, 0), 2);
  exception when others then
    raise exception 'Check the dates and amounts entered' using errcode = '22023';
  end;
  if coalesce(p->>'loan_type', 'installment') not in ('installment', 'cash_advance') then
    raise exception 'Unknown loan type' using errcode = '22023';
  end if;
  if v_loan_date is null then raise exception 'Enter the original loan date' using errcode = '22023'; end if;
  if v_as_of > v_today then raise exception 'The balance date cannot be in the future' using errcode = '22023'; end if;
  if v_loan_date > v_as_of then raise exception 'The original loan date cannot be after the balance date' using errcode = '22023'; end if;
  if v_pen < 0 then raise exception 'Unpaid penalties cannot be negative' using errcode = '22023'; end if;
  if nullif(p->>'interest_rate', '') is null then raise exception 'Enter the interest rate of the loan' using errcode = '22023'; end if;

  -- original contract, computed by the same engine as every other loan
  if v_ca then
    if v_first is null then raise exception 'Enter the collection date of the cash advance' using errcode = '22023'; end if;
    v_params := public.lf_build_loan_params(p_org, jsonb_build_object(
      'principal', p->'principal', 'term_count', 1, 'interest_rate', p->'interest_rate', 'interest_method', 'flat',
      'rate_period', 'monthly', 'repayment_frequency', 'monthly', 'release_date', v_loan_date, 'first_due_date', v_first,
      'day_count', '30/360', 'processing_fee_type', 'none', 'processing_fee_value', 0, 'other_charges', 0,
      'charges_treatment', 'deducted', 'penalty_enabled', p->'penalty_enabled')) || jsonb_build_object('loan_type', 'cash_advance');
  else
    if nullif(p->>'term_months', '') is null and nullif(p->>'term_count', '') is null then
      raise exception 'Enter the loan term' using errcode = '22023';
    end if;
    v_params := public.lf_build_loan_params(p_org, jsonb_build_object(
      'principal', p->'principal', 'term_count', p->'term_count', 'term_months', p->'term_months',
      'interest_rate', p->'interest_rate', 'interest_method', p->'interest_method', 'rate_period', p->'rate_period',
      'repayment_frequency', p->'repayment_frequency', 'release_date', v_loan_date, 'first_due_date', v_first,
      'pay_days', p->'pay_days',
      -- fees of the original release were settled when the loan was released
      'processing_fee_type', 'none', 'processing_fee_value', 0, 'other_charges', 0, 'charges_treatment', 'deducted',
      'penalty_enabled', p->'penalty_enabled')) || jsonb_build_object('loan_type', 'installment');
  end if;
  v_calc := public.compute_loan_schedule(v_params);
  s := v_calc->'summary';
  sched := v_calc->'schedule';
  v_n := jsonb_array_length(sched);
  v_principal := (s->>'principal')::numeric;
  v_contract := (s->>'total_repayment')::numeric;
  v_int_first := array_position(array(select jsonb_array_elements_text(v_params->'allocation_order')), 'interest')
               < array_position(array(select jsonb_array_elements_text(v_params->'allocation_order')), 'principal');

  -- payments made before LendFlow
  if jsonb_typeof(p->'payments') = 'array' and jsonb_array_length(p->'payments') > 0 then
    v_detail := 'itemized';
    if jsonb_array_length(p->'payments') > 1000 then raise exception 'Enter at most 1,000 past payments' using errcode = '22023'; end if;
    for r in select x from jsonb_array_elements(p->'payments') with ordinality t(x, o)
             order by nullif(x->>'payment_date', ''), o loop
      begin
        v_amt := round((r->>'amount')::numeric, 2);
        v_date := nullif(r->>'payment_date', '')::date;
      exception when others then
        raise exception 'Check the date and amount of each past payment' using errcode = '22023';
      end;
      if v_date is null then raise exception 'Enter the date of each past payment' using errcode = '22023'; end if;
      if v_amt is null or v_amt <= 0 then raise exception 'Enter the amount of the payment dated %', to_char(v_date, 'Mon DD, YYYY') using errcode = '22023'; end if;
      if v_date < v_loan_date or v_date > v_as_of then
        raise exception 'The payment dated % must be between the loan date (%) and the balance date (%)',
          to_char(v_date, 'Mon DD, YYYY'), to_char(v_loan_date, 'Mon DD, YYYY'), to_char(v_as_of, 'Mon DD, YYYY') using errcode = '22023';
      end if;
      v_method := coalesce(nullif(r->>'method', ''), 'cash');
      if v_method not in ('cash', 'bank_transfer', 'e_wallet', 'check', 'other') then raise exception 'Invalid payment method' using errcode = '22023'; end if;
      v_paid := v_paid + v_amt;
      v_pays := v_pays || jsonb_build_object('payment_date', v_date, 'amount', v_amt, 'method', v_method,
        'reference_no', nullif(trim(r->>'reference_no'), ''), 'notes', nullif(trim(r->>'notes'), ''));
      v_last_pay := v_date;
    end loop;
    if v_stated_total is not null and v_stated_total <> v_paid then
      raise exception 'The past payments add up to PHP %, not PHP %', to_char(v_paid, 'FM999,999,999,990.00'),
        to_char(v_stated_total, 'FM999,999,999,990.00') using errcode = '22023';
    end if;
  elsif coalesce(v_stated_total, 0) <> 0 then
    if v_stated_total < 0 then raise exception 'The total paid cannot be negative' using errcode = '22023'; end if;
    v_detail := 'total';
    v_paid := v_stated_total;
    v_last_pay := coalesce(v_last_pay, v_as_of);
    if v_last_pay < v_loan_date or v_last_pay > v_as_of then
      raise exception 'The last payment date must be between the loan date and the balance date' using errcode = '22023';
    end if;
    v_pays := jsonb_build_array(jsonb_build_object('payment_date', v_last_pay, 'amount', v_paid, 'method', 'other',
      'reference_no', null, 'notes', 'Total of the payments made before LendFlow'));
  else
    v_last_pay := null;
  end if;

  -- remaining installments stated by the lender
  v_custom := coalesce(jsonb_typeof(p->'remaining_schedule') = 'array' and jsonb_array_length(p->'remaining_schedule') > 0, false);
  if v_custom then
    if jsonb_array_length(p->'remaining_schedule') > 3660 then raise exception 'Too many remaining installments' using errcode = '22023'; end if;
    for r in select x from jsonb_array_elements(p->'remaining_schedule') with ordinality t(x, o) order by nullif(x->>'due_date', ''), o loop
      begin
        v_amt := round((r->>'amount')::numeric, 2);
        v_date := nullif(r->>'due_date', '')::date;
      exception when others then
        raise exception 'Check the due dates and amounts of the remaining installments' using errcode = '22023';
      end;
      if v_date is null or coalesce(v_amt, 0) <= 0 then
        raise exception 'Every remaining installment needs a due date and an amount' using errcode = '22023';
      end if;
      if v_date <= v_loan_date then raise exception 'Remaining installments must be due after the loan date' using errcode = '22023'; end if;
      if cardinality(c_due) > 0 and v_date <= c_due[cardinality(c_due)] then
        raise exception 'Two remaining installments are due on %', to_char(v_date, 'Mon DD, YYYY') using errcode = '22023';
      end if;
      c_due := c_due || v_date; c_amt := c_amt || v_amt;
    end loop;
    select sum(x) into v_amt from unnest(c_amt) x;
    if v_balance is not null and v_balance <> v_amt then
      raise exception 'The remaining installments add up to PHP %, but the outstanding balance is PHP %',
        to_char(v_amt, 'FM999,999,999,990.00'), to_char(v_balance, 'FM999,999,999,990.00') using errcode = '22023';
    end if;
    v_balance := v_amt;
  end if;

  if v_balance is null then
    v_balance := v_contract - v_paid;
    if v_balance < 0 then
      raise exception 'The payments (PHP %) are more than the total to repay (PHP %). Check the figures, or enter the outstanding balance from your records.',
        to_char(v_paid, 'FM999,999,999,990.00'), to_char(v_contract, 'FM999,999,999,990.00') using errcode = '22023';
    end if;
  end if;
  if v_balance <= 0 then
    raise exception 'This loan has no outstanding balance, so there is nothing left to collect. Only loans with a remaining balance are migrated.'
      using errcode = '22023';
  end if;
  if v_paid + v_balance < v_principal then
    raise exception 'Payments (PHP %) plus the outstanding balance (PHP %) are less than the original loan amount (PHP %). Check the figures.',
      to_char(v_paid, 'FM999,999,999,990.00'), to_char(v_balance, 'FM999,999,999,990.00'), to_char(v_principal, 'FM999,999,999,990.00')
      using errcode = '22023';
  end if;
  v_adjusted := v_custom or v_paid + v_balance <> v_contract;

  -- apply the payments to the original schedule, oldest installment first (same rule as a normal payment)
  v_left := v_paid;
  for k in 1..v_n loop
    r := sched->(k - 1);
    a_due := a_due || (r->>'due_date')::date;
    a_p := a_p || (r->>'principal')::numeric; a_i := a_i || (r->>'interest')::numeric;
    cp := 0; ci := 0;
    if v_int_first then
      ci := least(v_left, a_i[k]); cp := least(v_left - ci, a_p[k]);
    else
      cp := least(v_left, a_p[k]); ci := least(v_left - cp, a_i[k]);
    end if;
    a_pp := a_pp || cp; a_ip := a_ip || ci;
    v_left := v_left - cp - ci;
    t_p := t_p + cp;
    if cp = a_p[k] and ci = a_i[k] and v_closed = k - 1 then v_closed := k; end if;
  end loop;

  if v_adjusted then
    -- principal paid: as allocated above, within what the stated balance allows
    t_p := greatest(least(t_p, v_principal, v_paid), v_principal - v_balance, 0);
    t_i := v_paid - t_p;
    o_p := v_principal - t_p;
    o_i := v_balance - o_p;
    if not v_custom then
      -- the computed due dates, with the stated balance spread in proportion to the computed amounts
      v_weight := 0;
      for k in v_closed + 1..v_n loop v_weight := v_weight + a_p[k] + a_i[k] - a_pp[k] - a_ip[k]; end loop;
      if v_weight <= 0 then
        c_due := array[a_due[v_n]]; c_amt := array[v_balance]; v_closed := v_n - 1;
      else
        cum := 0;
        for k in v_closed + 1..v_n loop
          x1 := round(v_balance * cum / v_weight, 2);
          cum := cum + a_p[k] + a_i[k] - a_pp[k] - a_ip[k];
          x2 := round(v_balance * cum / v_weight, 2);
          if x2 > x1 then c_due := c_due || a_due[k]; c_amt := c_amt || (x2 - x1); end if;
        end loop;
      end if;
    end if;
    while v_closed > 0 and a_due[v_closed] >= c_due[1] loop v_closed := v_closed - 1; end loop;

    -- installments already settled
    for k in 1..v_closed loop sp := sp + a_p[k]; si := si + a_i[k]; end loop;
    cp := least(sp, t_p); ci := least(si, t_i);
    x1 := 0; x2 := 0;
    for k in 1..v_closed loop
      v_take := case when sp > 0 then round(cp * x1 / sp, 2) else 0 end;
      v_amt := case when si > 0 then round(ci * x2 / si, 2) else 0 end;
      x1 := x1 + a_p[k]; x2 := x2 + a_i[k];
      v_take := (case when sp > 0 then round(cp * x1 / sp, 2) else 0 end) - v_take;
      v_amt := (case when si > 0 then round(ci * x2 / si, 2) else 0 end) - v_amt;
      b_due := b_due || a_due[k]; b_p := b_p || v_take; b_i := b_i || v_amt; b_pp := b_pp || v_take; b_ip := b_ip || v_amt;
    end loop;
    -- remaining installments; what was paid beyond the settled ones is a part payment of the next
    cp := t_p - cp; ci := t_i - ci; cum := 0;
    for k in 1..cardinality(c_due) loop
      x1 := round(o_p * cum / v_balance, 2); cum := cum + c_amt[k]; x2 := round(o_p * cum / v_balance, 2) - x1;
      b_due := b_due || c_due[k];
      b_p := b_p || (x2 + cp); b_i := b_i || (c_amt[k] - x2 + ci); b_pp := b_pp || cp; b_ip := b_ip || ci;
      cp := 0; ci := 0;
    end loop;
    a_due := b_due; a_p := b_p; a_i := b_i; a_pp := b_pp; a_ip := b_ip;
    v_n := cardinality(a_due);
  end if;
  a_done := array_fill(null::date, array[v_n]); a_last := array_fill(null::date, array[v_n]);

  -- past payments, allocated to the installments they settled
  k := 1; v_comp := 1; h_p := 0; h_i := 0; -- h_*: part of installment k already covered
  for r in select x from jsonb_array_elements(v_pays) x loop
    v_left := (r->>'amount')::numeric; v_alloc := '[]'::jsonb; v_tp := 0; v_ti := 0; v_seq := v_seq + 1;
    while v_left > 0 loop
      if k > v_n then raise exception 'Internal error: past payments could not be allocated'; end if;
      cp := 0; ci := 0;
      if v_int_first then
        ci := least(v_left, a_ip[k] - h_i); cp := least(v_left - ci, a_pp[k] - h_p);
      else
        cp := least(v_left, a_pp[k] - h_p); ci := least(v_left - cp, a_ip[k] - h_i);
      end if;
      if cp + ci > 0 then
        v_alloc := v_alloc || jsonb_build_object('installment_no', k, 'principal', cp, 'interest', ci);
        h_p := h_p + cp; h_i := h_i + ci; v_left := v_left - cp - ci; v_tp := v_tp + cp; v_ti := v_ti + ci;
        a_last[k] := (r->>'payment_date')::date;
      end if;
      if h_p = a_pp[k] and h_i = a_ip[k] then
        if a_pp[k] = a_p[k] and a_ip[k] = a_i[k] then a_done[k] := (r->>'payment_date')::date; end if;
        k := k + 1; h_p := 0; h_i := 0;
      end if;
    end loop;
    v_cum_paid := v_cum_paid + (r->>'amount')::numeric;
    v_hist := v_hist || (r || jsonb_build_object('principal', v_tp, 'interest', v_ti,
                                                 'balance_after', v_paid + v_balance - v_cum_paid, 'allocations', v_alloc));
  end loop;

  -- unpaid penalties belong to the oldest open installment
  for k in 1..v_n loop
    if a_p[k] + a_i[k] > a_pp[k] + a_ip[k] then v_pen_row := k; exit; end if;
  end loop;

  v_bal := v_principal;
  for k in 1..v_n loop
    v_amt := a_p[k] + a_i[k] - a_pp[k] - a_ip[k];
    r := jsonb_build_object(
      'installment_no', k, 'due_date', a_due[k], 'opening_balance', v_bal,
      'principal', a_p[k], 'interest', a_i[k], 'charges', 0, 'total', a_p[k] + a_i[k], 'closing_balance', v_bal - a_p[k],
      'principal_paid', a_pp[k], 'interest_paid', a_ip[k], 'amount_paid', a_pp[k] + a_ip[k],
      'penalty', case when k = v_pen_row then v_pen else 0 end,
      'remaining', v_amt,
      'status', case when v_amt = 0 then 'paid' when a_pp[k] + a_ip[k] > 0 then 'partially_paid' else 'pending' end,
      'overdue', v_amt > 0 and a_due[k] < v_today,
      -- with only a total, the date each installment was settled is not known
      'paid_at', case when v_amt = 0 and v_detail = 'itemized' then a_done[k] end,
      'last_payment_date', case when v_detail = 'itemized' then a_last[k] end);
    v_rows := v_rows || r;
    v_bal := v_bal - a_p[k];
    if v_amt > 0 then
      v_remaining := v_remaining + 1;
      if v_next is null then v_next := jsonb_build_object('installment_no', k, 'due_date', a_due[k], 'amount', v_amt); end if;
      if a_due[k] < v_today then v_overdue := v_overdue + v_amt; v_overdue_n := v_overdue_n + 1; end if;
    end if;
  end loop;

  if v_overdue_n > 0 then
    v_warn := v_warn || to_jsonb(format('%s installment%s (PHP %s) %s already overdue and will appear in Overdue Loans.', v_overdue_n,
      case when v_overdue_n = 1 then '' else 's' end, to_char(v_overdue, 'FM999,999,999,990.00'), case when v_overdue_n = 1 then 'is' else 'are' end));
  end if;
  if v_paid + v_balance <> v_contract then
    v_warn := v_warn || to_jsonb(format('Your records give a total of PHP %s (paid + balance); the terms compute to PHP %s. The loan is migrated with your balance: the interest is recorded as PHP %s instead of PHP %s.',
      to_char(v_paid + v_balance, 'FM999,999,999,990.00'), to_char(v_contract, 'FM999,999,999,990.00'),
      to_char(v_paid + v_balance - v_principal, 'FM999,999,999,990.00'), to_char((s->>'total_interest')::numeric, 'FM999,999,999,990.00')));
  end if;

  s := s || jsonb_build_object(
    'total_interest', v_paid + v_balance - v_principal, 'total_repayment', v_paid + v_balance,
    'term_count', v_n, 'installment_count', v_n, 'last_due_date', a_due[v_n], 'first_due_date', a_due[1]);
  if v_adjusted then
    -- these describe the computed contract, not the adjusted one
    s := s || jsonb_build_object('installment_amount', v_next->'amount', 'effective_annual_rate_pct', null, 'eir_monthly_pct', null,
                                 'eir_periodic_pct', null, 'eir_annual_nominal_pct', null);
  end if;

  return jsonb_build_object(
    'params', v_params, 'summary', s, 'schedule', v_rows, 'payments', v_hist,
    'computed', jsonb_build_object('total_interest', v_calc #> '{summary,total_interest}', 'total_repayment', v_contract,
                                   'balance', greatest(v_contract - v_paid, 0)),
    'totals', jsonb_build_object(
      'loan_date', v_loan_date, 'as_of', v_as_of, 'principal', v_principal,
      'total_interest', v_paid + v_balance - v_principal, 'total_repayment', v_paid + v_balance,
      'paid', v_paid, 'principal_paid', v_principal - (select sum(x - y) from unnest(a_p, a_pp) u(x, y)),
      'interest_paid', (select sum(x) from unnest(a_ip) x),
      'outstanding_principal', (select sum(x - y) from unnest(a_p, a_pp) u(x, y)),
      'outstanding_interest', (select sum(x - y) from unnest(a_i, a_ip) u(x, y)),
      'unpaid_penalties', v_pen, 'outstanding_balance', v_balance, 'total_outstanding', v_balance + v_pen,
      'installments_paid', v_n - v_remaining, 'installments_remaining', v_remaining,
      'overdue_amount', v_overdue, 'overdue_count', v_overdue_n, 'last_payment_date', v_last_pay, 'next_due', v_next),
    'payment_detail', v_detail, 'schedule_adjusted', v_adjusted, 'warnings', v_warn);
end $$;

-- Other loans of the borrower that look like the same one (it must not be entered twice)
create or replace function public.lf_migration_duplicates(p_org uuid, p_borrower uuid, p_principal numeric, p_loan_date date)
returns text[] language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(l.loan_number order by l.loan_number), '{}') from public.loans l
  where l.organization_id = p_org and l.borrower_id = p_borrower and l.status not in ('cancelled', 'rejected')
    and l.principal = p_principal and coalesce(l.actual_release_date, l.release_date) = p_loan_date
$$;

create or replace function public.preview_loan_migration(p jsonb)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.migrate');
  v jsonb;
  v_b uuid := nullif(p->>'borrower_id', '')::uuid;
begin
  v := public.lf_migration_build(v_org, p);
  return v || jsonb_build_object('possible_duplicates', case when v_b is null then '[]'::jsonb else
    to_jsonb(public.lf_migration_duplicates(v_org, v_b, (v #>> '{totals,principal}')::numeric, (v #>> '{totals,loan_date}')::date)) end);
end $$;

-- ---------------------------------------------------------------------------
-- Record the loan
-- ---------------------------------------------------------------------------
create or replace function public.migrate_existing_loan(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.migrate');
  v_uid uuid := auth.uid();
  v_key uuid;
  v_id uuid;
  b public.borrowers%rowtype;
  v_mode text;
  m jsonb; s jsonb; t jsonb; pr jsonb; r jsonb; x jsonb;
  v_number text; v_ref text := nullif(trim(p->>'original_reference'), '');
  v_as_of date; v_loan_date date; v_pay uuid; v_pay_no text; v_snap uuid; v_grace integer; v_pen numeric;
  v_dups text[]; v_inst jsonb := '{}'::jsonb;
begin
  begin v_key := nullif(p->>'idempotency_key', '')::uuid; exception when others then v_key := null; end;
  if v_key is null then raise exception 'A request key is required' using errcode = '22023'; end if;
  -- the same request sent twice (double tap, retry after a lost response) returns the first loan
  perform pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || v_key::text, 0));
  select id into v_id from public.loans where organization_id = v_org and client_request_id = v_key;
  if found then
    return (select jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'status', l.status, 'borrower_id', l.borrower_id,
                                      'total_outstanding', l.total_outstanding, 'duplicate', true) from public.loans l where l.id = v_id);
  end if;

  select * into b from public.borrowers where id = nullif(p->>'borrower_id', '')::uuid and organization_id = v_org for update;
  if not found or not public.can_access_borrower(b.id) then raise exception 'Borrower not found' using errcode = '22023'; end if;
  if b.status = 'archived' then raise exception 'This borrower is archived. Restore the borrower first.' using errcode = '22023'; end if;
  select lending_mode into v_mode from public.organizations where id = v_org;

  m := public.lf_migration_build(v_org, p);
  s := m->'summary'; t := m->'totals'; pr := m->'params';
  v_as_of := (t->>'as_of')::date; v_loan_date := (t->>'loan_date')::date; v_pen := (t->>'unpaid_penalties')::numeric;
  v_grace := coalesce((pr->>'penalty_grace_days')::integer, 0);

  v_dups := public.lf_migration_duplicates(v_org, b.id, (t->>'principal')::numeric, v_loan_date);
  if cardinality(v_dups) > 0 and not coalesce((p->>'confirm_duplicate')::boolean, false) then
    raise exception 'POSSIBLE_DUPLICATE: % already has loan % with the same amount and loan date. Confirm only if this is a different loan.',
      b.full_name, array_to_string(v_dups, ', ') using errcode = '22023';
  end if;

  v_number := public.lf_next_ref(v_org, 'loan', 'LN');
  insert into public.loans (
    organization_id, loan_number, borrower_id, status, lending_mode, client_request_id, is_migrated, migration_as_of,
    principal, interest_method, interest_rate, rate_period, day_count, repayment_frequency, term_count,
    release_date, first_due_date, maturity_date, actual_release_date, activated_at,
    processing_fee_type, processing_fee_value, other_charges, charges_treatment, rounding,
    penalty_enabled, penalty_type, penalty_rate, penalty_grace_days, allocation_order,
    installment_count, periodic_rate, processing_fee, total_charges, financed_charges, net_proceeds,
    total_interest, total_repayment, installment_amount, effective_annual_rate, eir_monthly, calc_summary,
    principal_paid, interest_paid, total_paid, penalties_assessed, last_payment_date,
    purpose, notes, signing_order, witness_count, loan_officer_id, created_by, loan_type, without_co_maker)
  values (
    v_org, v_number, b.id, 'active', v_mode, v_key, true, v_as_of,
    (t->>'principal')::numeric, (s->>'interest_method')::public.interest_method, (s->>'interest_rate')::numeric,
    (s->>'rate_period')::public.rate_period, s->>'day_count', (s->>'repayment_frequency')::public.repayment_frequency, (s->>'term_count')::integer,
    v_loan_date, (s->>'first_due_date')::date, (s->>'last_due_date')::date, v_loan_date, now(),
    'none', 0, 0, 'deducted', s->>'rounding',
    (pr->>'penalty_enabled')::boolean, pr->>'penalty_type', (pr->>'penalty_rate')::numeric, v_grace,
    array(select jsonb_array_elements_text(pr->'allocation_order')),
    (s->>'installment_count')::integer, (s->>'periodic_rate')::numeric, 0, 0, 0, (t->>'principal')::numeric,
    (t->>'total_interest')::numeric, (t->>'total_repayment')::numeric, (s->>'installment_amount')::numeric,
    nullif(s->>'effective_annual_rate_pct', '')::numeric, nullif(s->>'eir_monthly_pct', '')::numeric, s,
    (t->>'principal_paid')::numeric, (t->>'interest_paid')::numeric, (t->>'paid')::numeric, v_pen, (t->>'last_payment_date')::date,
    nullif(trim(p->>'purpose'), ''), nullif(trim(p->>'notes'), ''),
    pr->>'signing_order', coalesce((pr->>'witness_count')::integer, 0), v_uid, v_uid, pr->>'loan_type',
    not exists (select 1 from public.guarantors g where g.borrower_id = b.id))
  returning id into v_id;

  insert into public.loan_terms_snapshots (organization_id, loan_id, version, kind, terms, summary, schedule, terms_hash, reason, created_by)
  values (v_org, v_id, 1, 'original', pr, s, m->'schedule',
          encode(extensions.digest(convert_to((pr || jsonb_build_object('schedule', m->'schedule'))::text, 'UTF8'), 'sha256'), 'hex'),
          'Existing loan migrated from manual records', v_uid)
  returning id into v_snap;
  update public.loans set terms_snapshot_id = v_snap where id = v_id;

  for r in select * from jsonb_array_elements(m->'schedule') loop
    insert into public.loan_installments (organization_id, loan_id, installment_no, due_date, opening_balance, principal_due, interest_due,
      charges_due, closing_balance, principal_paid, interest_paid, penalty_due, penalty_accrued_through, status, paid_at, last_payment_date)
    values (v_org, v_id, (r->>'installment_no')::integer, (r->>'due_date')::date, (r->>'opening_balance')::numeric, (r->>'principal')::numeric,
      (r->>'interest')::numeric, 0, (r->>'closing_balance')::numeric, (r->>'principal_paid')::numeric, (r->>'interest_paid')::numeric,
      (r->>'penalty')::numeric,
      -- penalties up to the balance date are the ones stated by the lender; new ones accrue after it
      case when r->>'status' <> 'paid' and (r->>'due_date')::date + v_grace < v_as_of then v_as_of end,
      r->>'status', (r->>'paid_at')::date, (r->>'last_payment_date')::date)
    returning id into v_pay;
    v_inst := v_inst || jsonb_build_object(r->>'installment_no', v_pay);
  end loop;

  for r in select * from jsonb_array_elements(m->'payments') loop
    v_pay_no := public.lf_next_ref(v_org, 'payment', 'PAY');
    begin
      insert into public.loan_payments (organization_id, loan_id, borrower_id, payment_number, amount, payment_date, method, method_detail,
        reference_no, notes, idempotency_key, principal_applied, interest_applied, balance_after, recorded_by, is_migrated)
      values (v_org, v_id, b.id, v_pay_no, (r->>'amount')::numeric, (r->>'payment_date')::date, r->>'method', 'Paid before LendFlow',
        r->>'reference_no', r->>'notes', gen_random_uuid(), (r->>'principal')::numeric, (r->>'interest')::numeric,
        (r->>'balance_after')::numeric + v_pen, v_uid, true)
      returning id into v_pay;
    exception when unique_violation then
      raise exception 'A payment with reference "%" is already recorded', r->>'reference_no' using errcode = '23505';
    end;
    for x in select * from jsonb_array_elements(r->'allocations') loop
      insert into public.payment_allocations (organization_id, payment_id, loan_id, installment_id, principal_amount, interest_amount)
      values (v_org, v_pay, v_id, (v_inst->>(x->>'installment_no'))::uuid, (x->>'principal')::numeric, (x->>'interest')::numeric);
    end loop;
  end loop;

  -- one opening entry: what the borrower owed on the balance date. No cash moves.
  perform public.lf_post_ledger(v_id, 'opening_balance', v_as_of, (t->>'total_outstanding')::numeric, 0,
    (t->>'outstanding_principal')::numeric, (t->>'outstanding_interest')::numeric, 0, v_pen,
    format('Balance brought forward from manual records as of %s (loan of %s; PHP %s paid before LendFlow)',
           to_char(v_as_of, 'Mon DD, YYYY'), to_char(v_loan_date, 'Mon DD, YYYY'), to_char((t->>'paid')::numeric, 'FM999,999,999,990.00')));

  insert into public.loan_migrations (loan_id, organization_id, as_of, original_reference, payment_detail, paid_before, principal_paid_before,
    interest_paid_before, opening_principal, opening_interest, opening_penalties, schedule_adjusted, input, notes, created_by)
  values (v_id, v_org, v_as_of, v_ref, m->>'payment_detail', (t->>'paid')::numeric, (t->>'principal_paid')::numeric, (t->>'interest_paid')::numeric,
    (t->>'outstanding_principal')::numeric, (t->>'outstanding_interest')::numeric, v_pen, (m->>'schedule_adjusted')::boolean,
    p - 'idempotency_key' - 'confirm_duplicate', nullif(trim(p->>'notes'), ''), v_uid);

  perform public.lf_system_note(v_org, v_id, b.id, format(
    'Existing loan migrated%s: PHP %s released on %s, PHP %s paid before LendFlow, balance of PHP %s as of %s. %s of %s installments remain.',
    case when v_ref is not null then ' (old reference ' || v_ref || ')' else '' end,
    to_char((t->>'principal')::numeric, 'FM999,999,999,990.00'), to_char(v_loan_date, 'Mon DD, YYYY'), to_char((t->>'paid')::numeric, 'FM999,999,999,990.00'),
    to_char((t->>'total_outstanding')::numeric, 'FM999,999,999,990.00'), to_char(v_as_of, 'Mon DD, YYYY'),
    t->>'installments_remaining', s->>'installment_count'));
  insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, new_data, context)
  values (v_org, v_uid, (select full_name from public.user_profiles where id = v_uid), 'loan_migrated', 'loans', v_id::text,
          jsonb_build_object('loan_number', v_number, 'borrower_id', b.id) || t,
          jsonb_build_object('original_reference', v_ref, 'payment_detail', m->'payment_detail', 'schedule_adjusted', m->'schedule_adjusted',
                             'idempotency_key', v_key));
  return jsonb_build_object('id', v_id, 'loan_number', v_number, 'status', 'active', 'borrower_id', b.id,
                            'total_outstanding', t->'total_outstanding', 'duplicate', false);
end $$;

-- ---------------------------------------------------------------------------
-- Undo a migration entered by mistake (before anything was collected on it in LendFlow)
-- ---------------------------------------------------------------------------
create or replace function public.void_loan_migration(p_loan_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.migrate');
  l public.loans%rowtype;
  v_today date := public.lf_today(v_org);
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'A reason is required' using errcode = '22023'; end if;
  select * into l from public.loans where id = p_loan_id and organization_id = v_org for update;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found' using errcode = '22023'; end if;
  if not l.is_migrated then raise exception 'Only migrated loans can be undone here' using errcode = '22023'; end if;
  if l.status <> 'active' then raise exception 'This loan is % and can no longer be undone', l.status using errcode = '22023'; end if;
  if exists (select 1 from public.loan_payments where loan_id = l.id and status = 'posted' and not is_migrated) then
    raise exception 'Payments were already recorded on this loan in LendFlow. Reverse them first.' using errcode = '22023';
  end if;
  if exists (select 1 from public.loan_renewals where old_loan_id = l.id and status in ('pending', 'settled')) then
    raise exception 'This loan is being renewed by another loan. Cancel that renewal first.' using errcode = '22023';
  end if;
  if exists (select 1 from public.loan_agreements where loan_id = l.id and status = 'fully_signed')
     or exists (select 1 from public.loan_terms_snapshots where loan_id = l.id and version > 1) then
    raise exception 'This loan was already rescheduled or signed in LendFlow and can no longer be undone' using errcode = '22023';
  end if;

  perform set_config('lendflow.migration_void', 'on', true);
  perform public.lf_post_ledger(l.id, 'opening_balance_reversal', v_today, l.total_outstanding, 0,
    -l.outstanding_principal, -l.outstanding_interest, -l.outstanding_charges, -l.outstanding_penalties,
    'Migration undone: ' || trim(p_reason));
  update public.loan_payments set status = 'reversed', reversed_at = now(), reversed_by = auth.uid(), reversal_reason = 'Migration undone: ' || trim(p_reason)
  where loan_id = l.id and is_migrated and status = 'posted';
  perform set_config('lendflow.migration_void', '', true);
  -- closed for collections and reports, kept for the audit trail
  update public.loan_installments set status = 'rescheduled' where loan_id = l.id;
  update public.loans set status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(),
    cancellation_reason = 'Migration undone: ' || trim(p_reason), principal_paid = 0, interest_paid = 0, total_paid = 0
  where id = l.id;
  update public.loan_migrations set voided_at = now(), voided_by = auth.uid(), void_reason = trim(p_reason) where loan_id = l.id;
  perform public.lf_system_note(v_org, l.id, l.borrower_id, 'Migration undone: ' || trim(p_reason));
  insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, new_data, context)
  values (v_org, auth.uid(), (select full_name from public.user_profiles where id = auth.uid()), 'loan_migration_undone', 'loans', l.id::text,
          jsonb_build_object('loan_number', l.loan_number, 'balance', l.total_outstanding), jsonb_build_object('reason', trim(p_reason)));
  return jsonb_build_object('id', l.id, 'status', 'cancelled');
end $$;

-- ---------------------------------------------------------------------------
-- Guards
-- ---------------------------------------------------------------------------
-- A payment dated before the balance date is already part of the balance brought forward
create or replace function public.lf_migrated_payment_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_as_of date;
begin
  if tg_op = 'INSERT' then
    if not new.is_migrated then
      select migration_as_of into v_as_of from public.loans where id = new.loan_id;
      if v_as_of is not null and new.payment_date < v_as_of then
        raise exception 'Payments before % are already included in the balance brought forward for this loan', to_char(v_as_of, 'Mon DD, YYYY')
          using errcode = '22023';
      end if;
    end if;
  else
    if new.is_migrated is distinct from old.is_migrated then
      raise exception 'A payment cannot be changed to or from migrated history' using errcode = '42501';
    end if;
    if old.is_migrated and new.status is distinct from old.status and coalesce(current_setting('lendflow.migration_void', true), '') <> 'on' then
      raise exception 'This payment was made before LendFlow and is part of the balance brought forward. To correct it, undo the migration of the loan and enter it again.'
        using errcode = '22023';
    end if;
  end if;
  return new;
end $$;
create trigger loan_payments_migrated_guard before insert or update on public.loan_payments
  for each row execute function public.lf_migrated_payment_guard();

create or replace function public.lf_migrated_loan_guard()
returns trigger language plpgsql as $$
begin
  if new.is_migrated is distinct from old.is_migrated or new.migration_as_of is distinct from old.migration_as_of then
    raise exception 'The migration details of a loan cannot be changed' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger loans_migrated_guard before update on public.loans
  for each row execute function public.lf_migrated_loan_guard();

revoke execute on function public.lf_migration_build(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.lf_migration_build(uuid, jsonb) to service_role;
revoke execute on function public.lf_migration_duplicates(uuid, uuid, numeric, date) from public, anon, authenticated;
grant execute on function public.lf_migration_duplicates(uuid, uuid, numeric, date) to service_role;
revoke execute on function public.lf_migrated_payment_guard() from public, anon, authenticated;
revoke execute on function public.lf_migrated_loan_guard() from public, anon, authenticated;
revoke execute on function public.preview_loan_migration(jsonb) from public, anon;
revoke execute on function public.migrate_existing_loan(jsonb) from public, anon;
revoke execute on function public.void_loan_migration(uuid, text) from public, anon;
grant execute on function public.preview_loan_migration(jsonb) to authenticated, service_role;
grant execute on function public.migrate_existing_loan(jsonb) to authenticated, service_role;
grant execute on function public.void_loan_migration(uuid, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Reports: same functions as before; money that moved before LendFlow is not counted as released,
-- collected or earned here, and the balances brought forward get their own report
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
      where p.status = 'posted' and not p.is_migrated and p.payment_date between v_from and v_to),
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
                               where p.status = 'posted' and not p.is_migrated and date_trunc('month', p.payment_date) = m), 0),
        'principal_collected', coalesce((select sum(p.principal_applied) from public.loan_payments p join _dash_loans d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and date_trunc('month', p.payment_date) = m), 0),
        'interest_collected', coalesce((select sum(p.interest_applied) from public.loan_payments p join _dash_loans d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and date_trunc('month', p.payment_date) = m), 0),
        'other_collected', coalesce((select sum(p.charges_applied + p.penalty_applied) from public.loan_payments p join _dash_loans d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and date_trunc('month', p.payment_date) = m), 0),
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
        where p.status = 'posted' and not p.is_migrated order by p.created_at desc limit 6) t),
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
    where p.status = 'posted' and not p.is_migrated and p.payment_date between v_from and v_to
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
                               where p.received_by = u.id and p.status = 'posted' and not p.is_migrated and p.payment_date between v_from and v_to), 0),
        'payments', (select count(*) from public.loan_payments p join _rep_loans r on r.id = p.loan_id
                     where p.received_by = u.id and p.status = 'posted' and not p.is_migrated and p.payment_date between v_from and v_to),
        'overdue', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i join public.loans l on l.id = i.loan_id
                             join _rep_loans r on r.id = l.id where l.collector_id = u.id and i.status in ('pending', 'partially_paid')
                             and i.due_date < v_today and l.status in ('active', 'defaulted')), 0)) as x
      from public.user_profiles u
      join public.user_roles ur on ur.user_id = u.id and ur.organization_id = v_org
      where u.organization_id = v_org and (ur.role = 'collector'
        or exists (select 1 from public.loan_payments p where p.received_by = u.id and not p.is_migrated and p.payment_date between v_from and v_to)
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
      left join public.loan_payments p on p.status = 'posted' and not p.is_migrated and p.loan_id in (select id from _rep_loans)
        and p.payment_date >= d::date
        and p.payment_date < (d + case when p_report = 'daily_cash' then interval '1 day' else interval '1 month' end)::date
        and p.payment_date between v_from and v_to
      left join lateral (
        select coalesce(sum(-fl.cash_delta), 0) as amount from public.financial_ledger fl
        where fl.loan_id in (select id from _rep_loans) and fl.entry_type in ('disbursement', 'fee_deducted')
          and fl.entry_date >= d::date
          and fl.entry_date < (d + case when p_report = 'daily_cash' then interval '1 day' else interval '1 month' end)::date
          and fl.entry_date between v_from and v_to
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

create or replace function public.collections_summary()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('payments.view');
  v_today date := public.lf_today(v_org);
  v_scope boolean := public.has_permission('loans.view_all');
begin
  return (
    with scoped as (select id from public.loans l where l.organization_id = v_org and (v_scope or public.can_access_loan(l.id))),
    pay as (select p.* from public.loan_payments p join scoped s on s.id = p.loan_id where p.status = 'posted' and not p.is_migrated)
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
