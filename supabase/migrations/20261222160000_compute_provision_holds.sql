-- Journal the temporary one-hour wallet hold before provider creation.
-- No credentials, SSH keys, user data, or original idempotency keys are stored.
begin;

create table if not exists public.compute_provision_holds (
  id uuid primary key,
  owner_id uuid not null,
  request_key text not null check (length(request_key) = 64),
  label text not null check (length(label) between 3 and 64),
  amount numeric(16,6) not null check (amount > 0 and amount::text <> 'NaN'),
  state text not null default 'held' check (state in ('held','completed','failed','review')),
  created_at timestamptz not null default clock_timestamp(),
  released_at timestamptz,
  check ((state = 'held') = (released_at is null))
);
create index if not exists compute_hold_request on public.compute_provision_holds(owner_id, request_key, created_at desc);
create index if not exists compute_hold_expired on public.compute_provision_holds(created_at) where state = 'held';
create index if not exists compute_hold_review on public.compute_provision_holds(created_at) where state = 'review';
alter table public.compute_provision_holds enable row level security;
revoke all on public.compute_provision_holds from public, anon, authenticated, service_role;
grant select on public.compute_provision_holds to service_role;

create or replace function public.begin_compute_hold(
  p_id uuid, p_owner uuid, p_key text, p_label text, p_amount numeric
) returns text language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  remaining numeric;
begin
  if p_id is null or p_owner is null or p_amount is null or p_amount <= 0
     or p_amount::text in ('NaN','Infinity') or round(p_amount,6) <> p_amount
     or p_key is null or p_key !~ '^[a-f0-9]{64}$'
     then raise exception 'invalid hold'; end if;
  perform pg_advisory_xact_lock(hashtextextended('compute-hold:' || p_owner::text || ':' || p_key,0));
  -- Failures with confirmed cleanup are retryable. Never replay an uncertain create.
  if exists(select from public.compute_provision_holds where owner_id=p_owner and request_key=p_key
    and (state in ('held','review') or (state='completed' and created_at > now()-interval '24 hours')))
    or exists(select from public.compute_provision_holds where id=p_id)
    then return 'duplicate'; end if;

  remaining := public.billing_deduct(p_owner, p_amount);
  if remaining is null or remaining < 0 then return 'insufficient'; end if;
  insert into public.compute_provision_holds(id,owner_id,request_key,label,amount)
    values (p_id,p_owner,p_key,p_label,p_amount);
  return 'held';
end;
$$;

create or replace function public.finish_compute_hold(p_id uuid, p_owner uuid, p_outcome text)
returns boolean language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  item public.compute_provision_holds;
begin
  if p_outcome is null or p_outcome not in ('completed','failed','review') then
    raise exception 'invalid outcome';
  end if;
  select * into item from public.compute_provision_holds where id=p_id and owner_id=p_owner for update;
  if not found then raise exception 'hold not found'; end if;
  if item.released_at is not null then return item.state=p_outcome; end if;
  -- The amount always comes from the original debit. The credit and release
  -- receipt commit together even if the caller loses the reply.
  if public.billing_topup(item.owner_id,item.amount) is null then raise exception 'release failed'; end if;
  update public.compute_provision_holds set state=p_outcome,released_at=clock_timestamp() where id=item.id;
  return true;
end;
$$;

create or replace function public.recover_compute_holds()
returns integer language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  item record;
  recovered integer := 0;
  blocked boolean := false;
begin
  -- Backup restores can take up to 60 minutes. Returning the transient
  -- hold is correct both before and after metering. Never infer VM state here.
  for item in select id,owner_id from public.compute_provision_holds where state='held'
      and created_at < clock_timestamp()-interval '75 minutes'
      order by created_at,id limit 50 for update skip locked
  loop
    begin
      if public.finish_compute_hold(item.id,item.owner_id,'review') then
        recovered := recovered+1;
      end if;
    exception when others then
      -- Keep other refunds durable even when a wallet requires intervention.
      blocked := true;
    end;
  end loop;
  return case when blocked then -1 else recovered end;
end;
$$;

revoke all on function public.begin_compute_hold(uuid,uuid,text,text,numeric),
  public.finish_compute_hold(uuid,uuid,text), public.recover_compute_holds() from public, anon, authenticated;
grant execute on function public.begin_compute_hold(uuid,uuid,text,text,numeric),
  public.finish_compute_hold(uuid,uuid,text), public.recover_compute_holds() to service_role;
commit;
