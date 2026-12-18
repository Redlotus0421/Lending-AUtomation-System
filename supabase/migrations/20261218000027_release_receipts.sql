-- =============================================================================
-- LendFlow — Release receipts
--
-- When a loan is released (a new loan, a renewal or a cash advance) the borrower gets a receipt for
-- the money handed over: the loan amount, what was deducted from it (fees, and for a renewal the
-- balance of the previous loan) and the cash released, with the terms of the new loan.
--
-- The receipt is a frozen snapshot, like a payment receipt. It is written the first time it is asked
-- for (the apps ask right after releasing), from figures that no longer change once a loan is
-- released, so a loan released before this feature can be given its receipt as well. Loans brought in
-- from manual records were released on paper and have none.
-- =============================================================================

create table public.loan_release_receipts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  loan_id uuid not null unique references public.loans (id) on delete restrict,
  receipt_number text not null,
  issued_at timestamptz not null default now(),
  issued_by uuid references public.user_profiles (id) on delete set null,
  data jsonb not null,
  created_at timestamptz not null default now(),
  unique (organization_id, receipt_number)
);

comment on table public.loan_release_receipts is
  'Receipt for the money released to the borrower when a loan is released; one per loan, frozen when first issued.';

alter table public.loan_release_receipts enable row level security;
create policy loan_release_receipts_select on public.loan_release_receipts for select to authenticated
  using (organization_id = public.current_org_id() and public.has_permission('loans.view') and public.can_access_loan(loan_id));
revoke insert, update, delete on public.loan_release_receipts from anon, authenticated;
grant select on public.loan_release_receipts to authenticated, service_role;

create trigger loan_release_receipts_immutable before update or delete on public.loan_release_receipts
  for each row execute function public.lf_block_mutation();
create trigger loan_release_receipts_audit after insert or update or delete on public.loan_release_receipts
  for each row execute function public.lf_audit();

create or replace function public.lf_release_receipt_data(p_loan_id uuid, p_receipt_number text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'receipt_number', p_receipt_number,
    'issued_at', now(),
    'loan_id', l.id,
    'loan_number', l.loan_number,
    'loan_type', l.loan_type,
    -- what the release was: a renewal settles previous loans from the proceeds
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
  -- the terms the borrower signed: the snapshot of the fully signed original agreement
  left join lateral (
    select s.summary
    from public.loan_agreements a join public.loan_terms_snapshots s on s.id = a.terms_snapshot_id
    where a.loan_id = l.id and a.kind = 'original' and a.status = 'fully_signed'
    order by a.version desc limit 1
  ) terms on true
  cross join lateral (
    select coalesce(jsonb_agg(jsonb_build_object('loan_number', ol.loan_number, 'amount', r.settled_amount) order by ol.loan_number), '[]'::jsonb) as loans
    from public.loan_renewals r join public.loans ol on ol.id = r.old_loan_id
    where r.new_loan_id = l.id and r.status = 'settled' and coalesce(r.settled_amount, 0) > 0
  ) prev
  where l.id = p_loan_id
$$;
revoke execute on function public.lf_release_receipt_data(uuid, text) from public, anon, authenticated;
grant execute on function public.lf_release_receipt_data(uuid, text) to service_role;

-- The release receipt of a loan: { id, loan_id, receipt_number, issued_at, data }. Issued on first use.
create or replace function public.get_release_receipt(p_loan_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_org uuid := public.lf_require('loans.view');
  l public.loans%rowtype;
  r public.loan_release_receipts%rowtype;
  v_no text;
begin
  select * into l from public.loans where id = p_loan_id and organization_id = v_org;
  if not found or not public.can_access_loan(l.id) then raise exception 'Loan not found' using errcode = '22023'; end if;
  if l.is_migrated then
    raise exception 'This loan was released before LendFlow, on paper, so it has no release receipt here' using errcode = '22023';
  end if;
  if l.released_at is null then
    raise exception 'The release receipt is issued when the loan is released' using errcode = '22023';
  end if;

  select * into r from public.loan_release_receipts where loan_id = l.id;
  if not found then
    -- one receipt per loan: two requests arriving together issue it once
    perform 1 from public.loans where id = l.id for update;
    select * into r from public.loan_release_receipts where loan_id = l.id;
    if not found then
      v_no := public.lf_next_ref(v_org, 'release_receipt', 'RL');
      insert into public.loan_release_receipts (organization_id, loan_id, receipt_number, issued_by, data)
      values (v_org, l.id, v_no, auth.uid(), public.lf_release_receipt_data(l.id, v_no))
      returning * into r;
    end if;
  end if;
  return jsonb_build_object('id', r.id, 'loan_id', r.loan_id, 'receipt_number', r.receipt_number, 'issued_at', r.issued_at, 'data', r.data);
end $$;
revoke execute on function public.get_release_receipt(uuid) from public, anon;
grant execute on function public.get_release_receipt(uuid) to authenticated, service_role;
