-- =============================================================================
-- LendFlow — Loan account names, borrower suspension, dashboard figures
--
--  1. Loan accounts. Every loan of a borrower has a stable name: "Regular Loan #1", "Regular Loan #2",
--     "Cash Advance #1 (CA)". loans.type_seq is the number among the borrower's loans of the same type.
--     It is given once, when the loan is released (or migrated in as already running), so drafts and
--     cancelled applications never use up a number, and it never changes afterwards.
--     Existing loans are numbered in the order they were released.
--
--  2. Borrower suspension. The owner (permission borrowers.archive) suspends a borrower with a reason,
--     and can reactivate them. While suspended:
--       * no new loan, renewal or cash advance is created or released for them;
--       * their loans, balances and payment history stay exactly as they are, and repayments are still
--         recorded normally;
--       * their balances are left out of the active dashboard figures, the expected collections and the
--         collection summaries, and are shown in a separate "Suspended borrowers" summary.
--     Reactivating puts them back in every figure. Suspension never changes a balance.
--
--  3. Dashboard. Adds today's collections, the expected collections (today, next 7 days, rest of the
--     month), the income earned and the suspended summary. Every earlier field is still returned, so
--     older app versions keep working.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Loan account numbers
-- ---------------------------------------------------------------------------
alter table public.loans add column type_seq integer check (type_seq is null or type_seq > 0);
comment on column public.loans.type_seq is
  'Account number of the loan among the borrower''s loans of the same type (Regular Loan #n, Cash Advance #n). Set at release; never changes.';

-- existing loans: numbered per borrower and type in the order they were released
with ordered as (
  select l.id, row_number() over (
           partition by l.borrower_id, l.loan_type
           order by coalesce(l.actual_release_date, l.release_date), coalesce(l.released_at, l.activated_at, l.created_at), l.loan_number) as n
  from public.loans l
  where l.status in ('active', 'completed', 'defaulted') or l.released_at is not null
)
update public.loans l set type_seq = o.n from ordered o where o.id = l.id;

create unique index loans_borrower_type_seq_uniq on public.loans (borrower_id, loan_type, type_seq) where type_seq is not null;

/** "Regular Loan #2", "Cash Advance #1 (CA)"; without a number before release. */
create or replace function public.lf_loan_label(p_loan_type text, p_seq integer)
returns text language sql immutable set search_path = public as $$
  select case when p_loan_type = 'cash_advance'
              then 'Cash Advance' || coalesce(' #' || p_seq, '') || ' (CA)'
              else 'Regular Loan' || coalesce(' #' || p_seq, '') end
$$;
grant execute on function public.lf_loan_label(text, integer) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Borrower suspension
-- ---------------------------------------------------------------------------
alter table public.borrowers
  add column suspended_at timestamptz,
  add column suspended_by uuid references public.user_profiles (id) on delete set null,
  add column suspension_reason text;
comment on column public.borrowers.suspended_at is
  'Set while the borrower is suspended: no new loans or renewals; balances are left out of active collection figures. Debts are unchanged.';
create index borrowers_org_suspended_idx on public.borrowers (organization_id) where suspended_at is not null;

-- the suspension columns change only through set_borrower_suspension
create or replace function public.lf_borrowers_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.organization_id := coalesce(new.organization_id, public.current_org_id());
    new.borrower_code := public.lf_next_ref(new.organization_id, 'borrower', 'BRW', false);
    new.created_by := coalesce(auth.uid(), new.created_by);
    new.mobile_number := public.lf_normalize_ph_mobile(new.mobile_number);
    new.emergency_contact_number := public.lf_normalize_ph_mobile(new.emergency_contact_number);
    if new.status <> 'active' and auth.uid() is not null then
      new.status := 'active';
    end if;
    if auth.uid() is not null then
      new.suspended_at := null; new.suspended_by := null; new.suspension_reason := null;
    end if;
  else
    if new.organization_id <> old.organization_id or new.borrower_code <> old.borrower_code
       or new.created_by is distinct from old.created_by then
      raise exception 'Borrower organization, code and creator cannot be changed';
    end if;
    if (new.suspended_at is distinct from old.suspended_at or new.suspended_by is distinct from old.suspended_by
        or new.suspension_reason is distinct from old.suspension_reason)
       and auth.uid() is not null and coalesce(current_setting('lendflow.suspension', true), '') <> 'on' then
      raise exception 'Use Suspend or Reactivate to change a borrower''s suspension' using errcode = '42501';
    end if;
    new.mobile_number := public.lf_normalize_ph_mobile(new.mobile_number);
    new.emergency_contact_number := public.lf_normalize_ph_mobile(new.emergency_contact_number);
    if new.status is distinct from old.status and auth.uid() is not null then
      if not public.has_permission('borrowers.archive') then
        raise exception 'You do not have permission to change borrower status' using errcode = '42501';
      end if;
      if new.status = 'archived' then
        if exists (select 1 from public.loans l where l.borrower_id = new.id
                   and l.status in ('active', 'ready_for_release', 'fully_signed', 'awaiting_borrower_signature', 'awaiting_lender_signature', 'approved', 'pending_review')) then
          raise exception 'Borrower has open loans and cannot be archived';
        end if;
        new.archived_at := now();
      else
        new.archived_at := null;
      end if;
    end if;
    if (new.risk_rating is distinct from old.risk_rating or new.assigned_officer_id is distinct from old.assigned_officer_id)
       and auth.uid() is not null and not public.has_permission('borrowers.view_all') then
      raise exception 'Only supervisors can change risk ratings or officer assignments' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

/**
 * Suspend (p_suspend = true, reason required) or reactivate a borrower. Changes no loan, balance or payment.
 * Returns { id, suspended, suspended_at, suspension_reason }.
 */
create or replace function public.set_borrower_suspension(p_borrower_id uuid, p_suspend boolean, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('borrowers.archive');
  b public.borrowers%rowtype;
  v_reason text := nullif(left(trim(coalesce(p_reason, '')), 500), '');
  v_actor text := (select full_name from public.user_profiles where id = auth.uid());
  v_open jsonb;
begin
  select * into b from public.borrowers where id = p_borrower_id and organization_id = v_org for update;
  if not found or not public.can_access_borrower(b.id) then raise exception 'Borrower not found' using errcode = '22023'; end if;
  select jsonb_build_object('loans', count(*), 'outstanding', coalesce(sum(l.total_outstanding), 0)) into v_open
  from public.loans l where l.borrower_id = b.id and l.status in ('active', 'defaulted');

  perform set_config('lendflow.suspension', 'on', true);
  if coalesce(p_suspend, false) then
    if b.suspended_at is not null then raise exception 'This borrower is already suspended' using errcode = '22023'; end if;
    if b.status = 'archived' then raise exception 'Archived borrowers cannot be suspended' using errcode = '22023'; end if;
    if v_reason is null or length(v_reason) < 3 then
      raise exception 'Enter the reason for suspending this borrower' using errcode = '22023';
    end if;
    update public.borrowers set suspended_at = now(), suspended_by = auth.uid(), suspension_reason = v_reason where id = b.id;
    insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, new_data, context)
    values (v_org, auth.uid(), v_actor, 'borrower_suspended', 'borrowers', b.id::text,
            jsonb_build_object('full_name', b.full_name, 'borrower_code', b.borrower_code, 'reason', v_reason),
            jsonb_build_object('open_loans', v_open));
    perform public.lf_notify_roles(v_org, array['owner', 'admin']::public.app_role[], 'borrower_suspended', 'Borrower suspended',
      format('%s — %s', b.full_name, v_reason), '/borrowers/' || b.id);
  else
    if b.suspended_at is null then raise exception 'This borrower is not suspended' using errcode = '22023'; end if;
    update public.borrowers set suspended_at = null, suspended_by = null, suspension_reason = null where id = b.id;
    insert into public.audit_logs (organization_id, actor_id, actor_name, action, table_name, record_id, old_data, new_data, context)
    values (v_org, auth.uid(), v_actor, 'borrower_reactivated', 'borrowers', b.id::text,
            jsonb_build_object('suspended_at', b.suspended_at, 'reason', b.suspension_reason),
            jsonb_build_object('full_name', b.full_name, 'borrower_code', b.borrower_code, 'note', v_reason),
            jsonb_build_object('open_loans', v_open));
  end if;
  perform set_config('lendflow.suspension', '', true);

  select * into b from public.borrowers where id = b.id;
  return jsonb_build_object('id', b.id, 'suspended', b.suspended_at is not null, 'suspended_at', b.suspended_at,
                            'suspension_reason', b.suspension_reason);
end $$;
revoke execute on function public.set_borrower_suspension(uuid, boolean, text) from public, anon;
grant execute on function public.set_borrower_suspension(uuid, boolean, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Loans: account number at release, and no new loans for a suspended borrower
-- ---------------------------------------------------------------------------
create or replace function public.lf_loan_account_guard()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_reason text;
  v_name text;
begin
  -- the number is the server's: kept once given, never taken from a client
  if tg_op = 'UPDATE' then new.type_seq := old.type_seq; else new.type_seq := null; end if;

  -- a suspended borrower gets no new loan, renewal or cash advance (loans already running before
  -- LendFlow can still be migrated in: they are existing debts)
  if (tg_op = 'INSERT' and not coalesce(new.is_migrated, false) and new.status not in ('cancelled', 'rejected'))
     or (tg_op = 'UPDATE' and new.status = 'active' and old.status not in ('active', 'defaulted', 'completed')) then
    select b.suspension_reason, b.full_name into v_reason, v_name
    from public.borrowers b where b.id = new.borrower_id and b.suspended_at is not null;
    if found then
      raise exception 'BORROWER_SUSPENDED: % is suspended (%). New loans, renewals and cash advances are not allowed until the borrower is reactivated. Payments can still be recorded.',
        v_name, coalesce(v_reason, 'no reason given') using errcode = '22023';
    end if;
  end if;

  if new.type_seq is null and new.status in ('active', 'completed', 'defaulted') then
    -- one number at a time per borrower
    perform 1 from public.borrowers where id = new.borrower_id for no key update;
    select coalesce(max(type_seq), 0) + 1 into new.type_seq
    from public.loans where borrower_id = new.borrower_id and loan_type = new.loan_type and id <> new.id;
  end if;
  return new;
end $$;
create trigger lf_loan_account_guard before insert or update on public.loans
  for each row execute function public.lf_loan_account_guard();

-- ---------------------------------------------------------------------------
-- 4. Views expose the label and the suspension
-- ---------------------------------------------------------------------------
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
  (select a.status from public.loan_agreements a where a.loan_id = l.id order by a.version desc limit 1) as agreement_status,
  public.lf_loan_label(l.loan_type, l.type_seq) as loan_label,
  (b.suspended_at is not null) as borrower_suspended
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

create or replace view public.v_installments with (security_invoker = true) as
select
  i.id, i.organization_id, i.loan_id, i.installment_no, i.due_date, i.opening_balance,
  i.principal_due, i.interest_due, i.charges_due, i.closing_balance,
  i.principal_paid, i.interest_paid, i.charges_paid, i.penalty_due, i.penalty_paid, i.penalty_waived,
  i.interest_waived, i.charges_waived, i.status, i.paid_at, i.last_payment_date,
  (i.principal_due + i.interest_due + i.charges_due) as scheduled_amount,
  (i.principal_paid + i.interest_paid + i.charges_paid + i.penalty_paid) as amount_paid,
  public.lf_inst_base_remaining(i) as base_remaining,
  (i.penalty_due - i.penalty_paid - i.penalty_waived) as penalty_outstanding,
  public.lf_inst_remaining(i) as amount_remaining,
  case
    when i.status in ('paid', 'waived', 'rescheduled') then i.status
    when i.due_date < public.lf_today(i.organization_id) then 'overdue'
    when i.due_date = public.lf_today(i.organization_id) then 'due_today'
    when i.status = 'partially_paid' then 'partially_paid'
    else 'upcoming'
  end as display_status,
  (i.status = 'partially_paid') as is_partial,
  case when i.status in ('pending', 'partially_paid') then greatest(public.lf_today(i.organization_id) - i.due_date, 0) else 0 end as days_overdue,
  l.loan_number, l.status as loan_status, l.borrower_id, l.collector_id, l.loan_officer_id, l.interest_method,
  b.full_name as borrower_name, b.borrower_code, b.mobile_number,
  cu.full_name as collector_name,
  l.loan_type, l.type_seq,
  public.lf_loan_label(l.loan_type, l.type_seq) as loan_label,
  (b.suspended_at is not null) as borrower_suspended
from public.loan_installments i
join public.loans l on l.id = i.loan_id
join public.borrowers b on b.id = l.borrower_id
left join public.user_profiles cu on cu.id = l.collector_id;
grant select on public.v_installments to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. Labels in collections, receipts and the renewal screen
-- ---------------------------------------------------------------------------
create or replace function public.lf_loan_labels(p_org uuid, p_borrower uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(l.id, public.lf_loan_label(l.loan_type, l.type_seq)), '{}'::jsonb)
  from public.loans l
  where l.organization_id = p_org and l.borrower_id = p_borrower and l.status in ('active', 'defaulted', 'completed')
$$;
revoke execute on function public.lf_loan_labels(uuid, uuid) from public, anon, authenticated;
grant execute on function public.lf_loan_labels(uuid, uuid) to service_role;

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
    'type_seq', l.type_seq,
    'loan_label', public.lf_loan_label(l.loan_type, l.type_seq),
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
          'loan_id', l.id, 'loan_number', l.loan_number, 'loan_type', l.loan_type, 'type_seq', l.type_seq,
          'label', coalesce(p_labels ->> l.id::text, public.lf_loan_label(l.loan_type, l.type_seq)),
          'amount', pay.amount, 'payment_type', pay.payment_type,
          'principal_paid', pay.principal_applied, 'interest_paid', pay.interest_applied,
          'charges_paid', pay.charges_applied, 'penalty_paid', pay.penalty_applied,
          'remaining_balance', pay.balance_after, 'loan_status', l.status,
          'installments', coalesce(r.data -> 'installments', '[]'::jsonb))
        order by (l.loan_type = 'cash_advance'), l.type_seq nulls last, l.created_at, l.loan_number)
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

create or replace function public.lf_release_receipt_data(p_loan_id uuid, p_receipt_number text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'receipt_number', p_receipt_number,
    'issued_at', now(),
    'loan_id', l.id,
    'loan_number', l.loan_number,
    'loan_type', l.loan_type,
    'type_seq', l.type_seq,
    'loan_label', public.lf_loan_label(l.loan_type, l.type_seq),
    'transaction', case when jsonb_array_length(prev.loans) > 0 then 'renewal'
                        when l.loan_type = 'cash_advance' then 'cash_advance' else 'new' end,
    'release_date', l.actual_release_date,
    'released_at', l.released_at,
    'method', l.release_method,
    'reference_no', l.release_reference,
    'principal', l.principal,
    'charges_deducted', l.total_charges - l.financed_charges,
    'net_proceeds', l.net_proceeds,
    'renewal_deduction', l.renewal_deduction,
    'cash_released', l.net_proceeds - l.renewal_deduction,
    'previous_loans', prev.loans,
    'interest_rate', l.interest_rate,
    'rate_period', l.rate_period,
    'total_interest', l.total_interest,
    'total_repayment', l.total_repayment,
    'repayment_frequency', l.repayment_frequency,
    'pay_days', to_jsonb(l.pay_days),
    'installment_count', coalesce((terms.summary ->> 'installment_count')::integer, l.term_count),
    'installment_amount', (terms.summary ->> 'installment_amount')::numeric,
    'last_installment_amount', (terms.summary ->> 'last_installment_amount')::numeric,
    'first_due_date', coalesce(terms.summary ->> 'first_due_date', l.first_due_date::text),
    'last_due_date', terms.summary ->> 'last_due_date',
    'term_days', terms.summary -> 'term_days',
    'borrower_name', b.full_name,
    'borrower_code', b.borrower_code,
    'released_by', rb.full_name,
    'company', jsonb_build_object('name', o.name, 'legal_name', o.legal_name, 'address',
                 concat_ws(', ', nullif(o.address, ''), nullif(o.city, ''), nullif(o.province, ''), nullif(o.zip_code, '')),
                 'phone', o.contact_phone, 'email', o.contact_email, 'tin', o.tin, 'registration_no', o.registration_no))
  from public.loans l
  join public.borrowers b on b.id = l.borrower_id
  join public.organizations o on o.id = l.organization_id
  left join public.user_profiles rb on rb.id = l.released_by
  left join lateral (
    select s.summary
    from public.loan_agreements a join public.loan_terms_snapshots s on s.id = a.terms_snapshot_id
    where a.loan_id = l.id and a.kind = 'original' and a.status = 'fully_signed'
    order by a.version desc limit 1
  ) terms on true
  cross join lateral (
    select coalesce(jsonb_agg(jsonb_build_object('loan_number', ol.loan_number, 'amount', r.settled_amount,
                                                 'loan_label', public.lf_loan_label(ol.loan_type, ol.type_seq)) order by ol.loan_number), '[]'::jsonb) as loans
    from public.loan_renewals r join public.loans ol on ol.id = r.old_loan_id
    where r.new_loan_id = l.id and r.status = 'settled' and coalesce(r.settled_amount, 0) > 0
  ) prev
  where l.id = p_loan_id
$$;
revoke execute on function public.lf_release_receipt_data(uuid, text) from public, anon, authenticated;
grant execute on function public.lf_release_receipt_data(uuid, text) to service_role;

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
      'type_seq', l.type_seq, 'loan_label', public.lf_loan_label(l.loan_type, l.type_seq),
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
      'employer_name', b.employer_name, 'profile_photo_path', b.profile_photo_path,
      'suspended', b.suspended_at is not null, 'suspended_at', b.suspended_at, 'suspension_reason', b.suspension_reason),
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
                                  'principal', l.principal, 'created_at', l.created_at, 'loan_type', l.loan_type,
                                  'loan_label', public.lf_loan_label(l.loan_type, l.type_seq)) order by l.created_at desc)
                                from public.loans l where l.borrower_id = b.id
                                  and l.status in ('draft', 'pending_review', 'approved', 'awaiting_borrower_signature',
                                                   'awaiting_lender_signature', 'fully_signed', 'ready_for_release')), '[]'::jsonb),
    'history', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'status', l.status,
                           'principal', l.principal, 'total_repayment', l.total_repayment, 'total_paid', l.total_paid,
                           'release_date', coalesce(l.actual_release_date, l.release_date), 'completed_at', l.completed_at,
                           'lending_mode', l.lending_mode, 'renewal_deduction', l.renewal_deduction,
                           'loan_type', l.loan_type, 'type_seq', l.type_seq,
                           'loan_label', public.lf_loan_label(l.loan_type, l.type_seq)) order by l.created_at desc)
                         from public.loans l where l.borrower_id = b.id), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------------
-- 6. Dashboard and collection summaries leave suspended borrowers out of the active figures
-- ---------------------------------------------------------------------------
create or replace function public.dashboard_summary(p_from date default null, p_to date default null)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('dashboard.view');
  v_today date := public.lf_today(v_org);
  v_from date := coalesce(p_from, (date_trunc('month', v_today) - interval '11 months')::date);
  v_to date := coalesce(p_to, v_today);
  v_month_end date := (date_trunc('month', v_today) + interval '1 month' - interval '1 day')::date;
  v_scope boolean := public.has_permission('loans.view_all');
  v jsonb;
begin
  -- every loan the user may see; "live" = counted in the active figures (borrower not suspended)
  create temporary table if not exists _dash_scope (id uuid primary key, live boolean not null) on commit drop;
  truncate _dash_scope;
  insert into _dash_scope
  select l.id, b.suspended_at is null from public.loans l join public.borrowers b on b.id = l.borrower_id
  where l.organization_id = v_org and (v_scope or public.can_access_loan(l.id));

  select jsonb_build_object(
    'range', jsonb_build_object('from', v_from, 'to', v_to, 'today', v_today),
    'financial', (
      select jsonb_build_object(
        'capital_released', coalesce(sum(l.principal) filter (where l.actual_release_date between v_from and v_to and not l.is_migrated), 0),
        'capital_released_all_time', coalesce(sum(l.principal) filter (where l.actual_release_date is not null and not l.is_migrated), 0),
        'loans_released', count(*) filter (where l.actual_release_date between v_from and v_to and not l.is_migrated),
        'outstanding_principal', coalesce(sum(l.outstanding_principal) filter (where l.status in ('active', 'defaulted') and d.live), 0),
        'remaining_receivables', coalesce(sum(l.total_outstanding) filter (where l.status in ('active', 'defaulted') and d.live), 0),
        'interest_expected_remaining', coalesce(sum(l.outstanding_interest) filter (where l.status in ('active', 'defaulted') and d.live), 0),
        'interest_expected_contract', coalesce(sum(l.total_interest) filter (where l.actual_release_date between v_from and v_to and not l.is_migrated), 0),
        'migrated_loans', count(*) filter (where l.is_migrated and l.status in ('active', 'defaulted', 'completed')),
        'migrated_opening_balance', (select coalesce(sum(m.opening_balance), 0) from public.loan_migrations m join _dash_scope x on x.id = m.loan_id where m.voided_at is null)
      ) from public.loans l join _dash_scope d on d.id = l.id),
    'collections', (
      select jsonb_build_object(
        'total', coalesce(sum(p.amount), 0),
        'principal', coalesce(sum(p.principal_applied), 0),
        'interest', coalesce(sum(p.interest_applied), 0),
        'charges', coalesce(sum(p.charges_applied), 0),
        'penalties', coalesce(sum(p.penalty_applied), 0),
        'income', coalesce(sum(p.interest_applied + p.charges_applied + p.penalty_applied), 0),
        'count', count(*)
      ) from public.loan_payments p join _dash_scope d on d.id = p.loan_id
      where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and p.payment_date between v_from and v_to),
    'collected_today', (
      select jsonb_build_object('amount', coalesce(sum(p.amount), 0), 'count', count(*))
      from public.loan_payments p join _dash_scope d on d.id = p.loan_id
      where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and p.payment_date = v_today),
    'renewals_settled', (
      select jsonb_build_object('total', coalesce(sum(p.amount), 0), 'count', count(*))
      from public.loan_payments p join _dash_scope d on d.id = p.loan_id
      where p.status = 'posted' and p.method = 'renewal' and p.payment_date between v_from and v_to),
    'interest_accrued', (
      select coalesce(sum(i.interest_due - i.interest_waived), 0)
      from public.loan_installments i join _dash_scope d on d.id = i.loan_id join public.loans l on l.id = i.loan_id
      where i.due_date between v_from and least(v_to, v_today) and i.status <> 'rescheduled'
        and (l.migration_as_of is null or i.due_date > l.migration_as_of)),
    -- what is still to be collected on running loans of borrowers who are not suspended
    'expected', (
      select jsonb_build_object(
        'today', coalesce(sum(public.lf_inst_remaining(i)) filter (where i.due_date = v_today), 0),
        'today_loans', count(distinct i.loan_id) filter (where i.due_date = v_today),
        'next_7_days', coalesce(sum(public.lf_inst_remaining(i)) filter (where i.due_date between v_today + 1 and v_today + 7), 0),
        'next_7_days_loans', count(distinct i.loan_id) filter (where i.due_date between v_today + 1 and v_today + 7),
        'rest_of_month', coalesce(sum(public.lf_inst_remaining(i)) filter (where i.due_date between v_today and v_month_end), 0),
        'month_end', v_month_end)
      from public.loan_installments i join _dash_scope d on d.id = i.loan_id and d.live
      join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
      where i.status in ('pending', 'partially_paid') and i.due_date >= v_today),
    'overdue', (
      select jsonb_build_object(
        'amount', coalesce(sum(public.lf_inst_remaining(i)), 0),
        'loans', count(distinct i.loan_id),
        'borrowers', count(distinct l.borrower_id),
        'installments', count(*))
      from public.loan_installments i join _dash_scope d on d.id = i.loan_id and d.live
      join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
      where i.status in ('pending', 'partially_paid') and i.due_date < v_today),
    'suspended', (
      select jsonb_build_object(
        'borrowers', count(distinct l.borrower_id),
        'loans', count(*),
        'outstanding', coalesce(sum(l.total_outstanding), 0),
        'outstanding_principal', coalesce(sum(l.outstanding_principal), 0),
        'overdue', coalesce(sum(x.overdue), 0))
      from public.loans l join _dash_scope d on d.id = l.id and not d.live
      left join lateral (select sum(public.lf_inst_remaining(i)) as overdue from public.loan_installments i
                         where i.loan_id = l.id and i.status in ('pending', 'partially_paid') and i.due_date < v_today) x on true
      where l.status in ('active', 'defaulted')),
    'operational', jsonb_build_object(
      'borrowers', (select count(*) from public.borrowers b where b.organization_id = v_org and b.status = 'active' and b.suspended_at is null
                    and (public.has_permission('borrowers.view_all') or public.can_access_borrower(b.id))),
      'borrowers_with_loans', (select count(distinct l.borrower_id) from public.loans l join _dash_scope d on d.id = l.id and d.live
                               where l.status in ('active', 'defaulted')),
      'suspended_borrowers', (select count(*) from public.borrowers b where b.organization_id = v_org and b.suspended_at is not null
                    and (public.has_permission('borrowers.view_all') or public.can_access_borrower(b.id))),
      'active_loans', (select count(*) from public.loans l join _dash_scope d on d.id = l.id and d.live where l.status = 'active'),
      'defaulted_loans', (select count(*) from public.loans l join _dash_scope d on d.id = l.id and d.live where l.status = 'defaulted'),
      'pending_applications', (select count(*) from public.loans l join _dash_scope d on d.id = l.id
                               where l.status in ('draft', 'pending_review', 'approved')),
      'awaiting_signature', (select count(*) from public.loans l join _dash_scope d on d.id = l.id
                             where l.status in ('awaiting_borrower_signature', 'awaiting_lender_signature')),
      'ready_for_release', (select count(*) from public.loans l join _dash_scope d on d.id = l.id where l.status in ('ready_for_release', 'fully_signed')),
      'due_today', (select count(distinct i.loan_id) from public.loan_installments i join _dash_scope d on d.id = i.loan_id and d.live
                    join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
                    where i.due_date = v_today and i.status in ('pending', 'partially_paid')),
      'due_today_amount', (select coalesce(sum(public.lf_inst_remaining(i)), 0) from public.loan_installments i join _dash_scope d on d.id = i.loan_id and d.live
                    join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
                    where i.due_date = v_today and i.status in ('pending', 'partially_paid'))
    ),
    'monthly', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'month', to_char(m, 'YYYY-MM'), 'label', to_char(m, 'Mon YY'),
        'released', coalesce((select sum(l.principal) from public.loans l join _dash_scope d on d.id = l.id
                              where date_trunc('month', l.actual_release_date) = m and not l.is_migrated), 0),
        'loans_released', coalesce((select count(*) from public.loans l join _dash_scope d on d.id = l.id
                              where date_trunc('month', l.actual_release_date) = m and not l.is_migrated), 0),
        'collected', coalesce((select sum(p.amount) from public.loan_payments p join _dash_scope d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and date_trunc('month', p.payment_date) = m), 0),
        'principal_collected', coalesce((select sum(p.principal_applied) from public.loan_payments p join _dash_scope d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and date_trunc('month', p.payment_date) = m), 0),
        'interest_collected', coalesce((select sum(p.interest_applied) from public.loan_payments p join _dash_scope d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and date_trunc('month', p.payment_date) = m), 0),
        'other_collected', coalesce((select sum(p.charges_applied + p.penalty_applied) from public.loan_payments p join _dash_scope d on d.id = p.loan_id
                               where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' and date_trunc('month', p.payment_date) = m), 0),
        'scheduled_due', coalesce((select sum(i.principal_due + i.interest_due + i.charges_due) from public.loan_installments i
                               join _dash_scope d on d.id = i.loan_id and d.live join public.loans l on l.id = i.loan_id
                               where date_trunc('month', i.due_date) = m and i.status <> 'rescheduled'
                                 and (l.migration_as_of is null or i.due_date > l.migration_as_of)), 0),
        'paid_on_due', coalesce((select sum(i.principal_paid + i.interest_paid + i.charges_paid) from public.loan_installments i
                               join _dash_scope d on d.id = i.loan_id and d.live join public.loans l on l.id = i.loan_id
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
          from public.loans l join _dash_scope d on d.id = l.id and d.live
          left join lateral (select min(i.due_date) as oldest from public.loan_installments i
                             where i.loan_id = l.id and i.status in ('pending', 'partially_paid') and i.due_date < v_today) x on true
          where l.status in ('active', 'defaulted')
        ) a group by bucket, ord
      ) g),
    'recent_applications', (
      select coalesce(jsonb_agg(r order by r->>'created_at' desc), '[]'::jsonb) from (
        select jsonb_build_object('id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name, 'principal', l.principal,
                                  'status', l.status, 'created_at', l.created_at, 'loan_label', public.lf_loan_label(l.loan_type, l.type_seq)) as r
        from public.loans l join _dash_scope d on d.id = l.id join public.borrowers b on b.id = l.borrower_id
        where l.status in ('draft', 'pending_review', 'approved', 'awaiting_borrower_signature', 'awaiting_lender_signature', 'fully_signed', 'ready_for_release')
        order by l.created_at desc limit 6) t),
    'upcoming_payments', (
      select coalesce(jsonb_agg(r order by (r->>'due_date'), (r->>'installment_no')::int), '[]'::jsonb) from (
        select jsonb_build_object('installment_id', i.id, 'loan_id', l.id, 'loan_number', l.loan_number, 'borrower_name', b.full_name,
                                  'loan_label', public.lf_loan_label(l.loan_type, l.type_seq),
                                  'installment_no', i.installment_no, 'due_date', i.due_date, 'amount', public.lf_inst_remaining(i)) as r
        from public.loan_installments i join _dash_scope d on d.id = i.loan_id and d.live
        join public.loans l on l.id = i.loan_id join public.borrowers b on b.id = l.borrower_id
        where i.status in ('pending', 'partially_paid') and i.due_date between v_today and v_today + 7 and l.status = 'active'
        order by i.due_date, i.installment_no limit 8) t),
    'recent_collections', (
      select coalesce(jsonb_agg(r order by r->>'created_at' desc), '[]'::jsonb) from (
        select jsonb_build_object('payment_id', p.id, 'payment_number', p.payment_number, 'loan_id', l.id, 'loan_number', l.loan_number,
                                  'loan_label', public.lf_loan_label(l.loan_type, l.type_seq),
                                  'borrower_name', b.full_name, 'amount', p.amount, 'payment_date', p.payment_date, 'method', p.method,
                                  'created_at', p.created_at) as r
        from public.loan_payments p join _dash_scope d on d.id = p.loan_id
        join public.loans l on l.id = p.loan_id join public.borrowers b on b.id = p.borrower_id
        where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal' order by p.created_at desc limit 6) t),
    'overdue_borrowers', (
      select coalesce(jsonb_agg(r order by (r->>'overdue_amount')::numeric desc), '[]'::jsonb) from (
        select jsonb_build_object('loan_id', l.id, 'loan_number', l.loan_number, 'borrower_id', b.id, 'borrower_name', b.full_name,
                                  'loan_label', public.lf_loan_label(l.loan_type, l.type_seq),
                                  'mobile_number', b.mobile_number, 'overdue_amount', sum(public.lf_inst_remaining(i)),
                                  'days_overdue', v_today - min(i.due_date)) as r
        from public.loan_installments i join _dash_scope d on d.id = i.loan_id and d.live
        join public.loans l on l.id = i.loan_id join public.borrowers b on b.id = l.borrower_id
        where i.status in ('pending', 'partially_paid') and i.due_date < v_today and l.status in ('active', 'defaulted')
        group by l.id, l.loan_number, l.loan_type, l.type_seq, b.id, b.full_name, b.mobile_number
        order by sum(public.lf_inst_remaining(i)) desc limit 6) t),
    'recently_signed', (
      select coalesce(jsonb_agg(r order by r->>'fully_signed_at' desc), '[]'::jsonb) from (
        select jsonb_build_object('agreement_id', a.id, 'agreement_number', a.agreement_number, 'loan_id', l.id,
                                  'loan_number', l.loan_number, 'borrower_name', b.full_name, 'fully_signed_at', a.fully_signed_at) as r
        from public.loan_agreements a join _dash_scope d on d.id = a.loan_id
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
    with scoped as (select l.id, b.suspended_at is null as live from public.loans l join public.borrowers b on b.id = l.borrower_id
                    where l.organization_id = v_org and (v_scope or public.can_access_loan(l.id))),
    live as (select id from scoped where live),
    pay as (select p.* from public.loan_payments p join scoped s on s.id = p.loan_id where p.status = 'posted' and not p.is_migrated and p.method <> 'renewal')
    select jsonb_build_object(
      'today', v_today,
      'collected_today', coalesce((select sum(amount) from pay where payment_date = v_today), 0),
      'collected_week', coalesce((select sum(amount) from pay where payment_date >= date_trunc('week', v_today)::date), 0),
      'collected_month', coalesce((select sum(amount) from pay where payment_date >= date_trunc('month', v_today)::date), 0),
      'count_today', (select count(*) from pay where payment_date = v_today),
      'due_today', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i join live s on s.id = i.loan_id
                             join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
                             where i.status in ('pending', 'partially_paid') and i.due_date = v_today), 0),
      'overdue', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i join live s on s.id = i.loan_id
                           join public.loans l on l.id = i.loan_id and l.status in ('active', 'defaulted')
                           where i.status in ('pending', 'partially_paid') and i.due_date < v_today), 0),
      'receivables', coalesce((select sum(l.total_outstanding) from public.loans l join live s on s.id = l.id
                               where l.status in ('active', 'defaulted')), 0),
      'upcoming_7d', coalesce((select sum(public.lf_inst_remaining(i)) from public.loan_installments i join live s on s.id = i.loan_id
                               join public.loans l on l.id = i.loan_id and l.status = 'active'
                               where i.status in ('pending', 'partially_paid') and i.due_date between v_today + 1 and v_today + 7), 0),
      'suspended_outstanding', coalesce((select sum(l.total_outstanding) from public.loans l join scoped s on s.id = l.id and not s.live
                                         where l.status in ('active', 'defaulted')), 0),
      'suspended_borrowers', (select count(distinct l.borrower_id) from public.loans l join scoped s on s.id = l.id and not s.live
                              where l.status in ('active', 'defaulted'))
    ));
end $$;

/**
 * The suspended borrowers and what they still owe: one row per borrower with a reason and their open balances.
 */
create or replace function public.suspended_borrowers_summary()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('borrowers.view');
  v_today date := public.lf_today(v_org);
  v_rows jsonb;
begin
  select coalesce(jsonb_agg(r order by (r->>'outstanding')::numeric desc, r->>'full_name'), '[]'::jsonb) into v_rows from (
    select jsonb_build_object(
      'borrower_id', b.id, 'borrower_code', b.borrower_code, 'full_name', b.full_name, 'mobile_number', b.mobile_number,
      'suspended_at', b.suspended_at, 'suspension_reason', b.suspension_reason, 'suspended_by', u.full_name,
      'loans', coalesce(x.loans, 0), 'outstanding', coalesce(x.outstanding, 0), 'outstanding_principal', coalesce(x.principal, 0),
      'overdue', coalesce(x.overdue, 0), 'last_payment_date', x.last_payment_date) as r
    from public.borrowers b
    left join public.user_profiles u on u.id = b.suspended_by
    left join lateral (
      select count(*) as loans, sum(l.total_outstanding) as outstanding, sum(l.outstanding_principal) as principal,
             max(l.last_payment_date) as last_payment_date,
             sum((select coalesce(sum(public.lf_inst_remaining(i)), 0) from public.loan_installments i
                  where i.loan_id = l.id and i.status in ('pending', 'partially_paid') and i.due_date < v_today)) as overdue
      from public.loans l where l.borrower_id = b.id and l.status in ('active', 'defaulted') and public.can_access_loan(l.id)
    ) x on true
    where b.organization_id = v_org and b.suspended_at is not null
      and (public.has_permission('borrowers.view_all') or public.can_access_borrower(b.id))
  ) t;
  return jsonb_build_object(
    'borrowers', jsonb_array_length(v_rows),
    'loans', coalesce((select sum((x->>'loans')::int) from jsonb_array_elements(v_rows) x), 0),
    'outstanding', coalesce((select sum((x->>'outstanding')::numeric) from jsonb_array_elements(v_rows) x), 0),
    'outstanding_principal', coalesce((select sum((x->>'outstanding_principal')::numeric) from jsonb_array_elements(v_rows) x), 0),
    'overdue', coalesce((select sum((x->>'overdue')::numeric) from jsonb_array_elements(v_rows) x), 0),
    'rows', v_rows);
end $$;
revoke execute on function public.suspended_borrowers_summary() from public, anon;
grant execute on function public.suspended_borrowers_summary() to authenticated, service_role;
