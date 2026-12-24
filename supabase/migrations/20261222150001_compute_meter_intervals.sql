-- Preserve future compute terms without backdating current prices or creating
-- another charge path. All wallet mutations still use charge_service_hour().
begin;

create table if not exists billing.compute_history_start (
  singleton boolean primary key default true check (singleton),
  captured_at timestamptz not null
);
create table if not exists billing.compute_meter_intervals (
  id bigint generated always as identity primary key,
  meter_id uuid not null,
  service_id uuid not null,
  user_id uuid not null,
  plan_key text not null,
  units numeric(18,6) not null,
  hourly_cost numeric,
  meter_status text not null,
  resource_status text not null,
  meter_started_at timestamptz not null,
  valid_from timestamptz not null,
  valid_to timestamptz,
  check (valid_to is null or valid_to >= valid_from)
);
-- History intentionally survives removal of both live rows.
create unique index if not exists compute_meter_intervals_open
  on billing.compute_meter_intervals(service_id) where valid_to is null;
create index if not exists compute_meter_intervals_window
  on billing.compute_meter_intervals(valid_to, valid_from);

alter table billing.compute_history_start enable row level security;
alter table billing.compute_meter_intervals enable row level security;
revoke all on billing.compute_meter_intervals, billing.compute_history_start from public, anon, authenticated;
grant select on billing.compute_meter_intervals, billing.compute_history_start to service_role;

create or replace function billing.snapshot_compute_meter(p_id uuid)
returns void language plpgsql security definer set search_path = pg_catalog, billing, public as $$
declare
  m billing.service_meters;
  s public.servers;
  t timestamptz;
begin
  if p_id is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended('compute-meter:' || p_id::text, 0));
  t := statement_timestamp();
  -- Multiple updates inside a single SQL statement can generate zero-length
  -- intermediate versions. They are deliberately excluded by the reader.
  update billing.compute_meter_intervals
     set valid_to = greatest(valid_from, t)
   where service_id = p_id and valid_to is null
   returning valid_to into t;
  t := coalesce(t, statement_timestamp());

  select * into m from billing.service_meters
   where service_type = 'compute' and service_id = p_id and ended_at is null;
  if not found then return; end if;
  select * into s from public.servers where billing_service_id = p_id;
  insert into billing.compute_meter_intervals
    (meter_id,service_id,user_id,plan_key,units,hourly_cost,meter_status,resource_status,
     meter_started_at,valid_from)
  values (m.id,p_id,m.user_id,
    coalesce(nullif(trim(regexp_replace(s.plan_slug,'^[^:]*:','')),''),m.plan_key),
    m.units,s.hourly_cost,m.status,
    case when s.id is null then 'missing'
         when s.owner_id is distinct from m.user_id then 'owner-mismatch'
         when s.billing_end is not null then 'destroyed'
         else coalesce(s.status,'unknown') end,
    m.started_at,t);
end $$;
revoke all on function billing.snapshot_compute_meter(uuid) from public, anon, authenticated;

create or replace function billing.compute_meter_changed()
returns trigger language plpgsql security definer set search_path = pg_catalog, billing, public as $$
declare old_id uuid; new_id uuid;
begin
  if tg_table_schema = 'billing' then
    if tg_op <> 'INSERT' and old.service_type = 'compute' then old_id := old.service_id; end if;
    if tg_op <> 'DELETE' and new.service_type = 'compute' then new_id := new.service_id; end if;
  else
    if tg_op <> 'INSERT' then old_id := old.billing_service_id; end if;
    if tg_op <> 'DELETE' then new_id := new.billing_service_id; end if;
  end if;
  if old_id is distinct from new_id then perform billing.snapshot_compute_meter(old_id); end if;
  if new_id is not null then perform billing.snapshot_compute_meter(new_id); end if;
  return null;
end $$;
revoke all on function billing.compute_meter_changed() from public, anon, authenticated;

-- Block writes only during the trigger installation and baseline capture.
lock table public.servers, billing.service_meters in share row exclusive mode;
drop trigger if exists compute_server_history on public.servers;
create trigger compute_server_history after insert or delete or update of
  billing_service_id,owner_id,status,plan_slug,hourly_cost,billing_end
  on public.servers for each row execute function billing.compute_meter_changed();
drop trigger if exists compute_meter_history on billing.service_meters;
create trigger compute_meter_history after insert or delete or update of
  service_type,service_id,user_id,plan_key,units,status,started_at,ended_at
  on billing.service_meters for each row execute function billing.compute_meter_changed();

do $$
declare id uuid;
begin
  insert into billing.compute_history_start(singleton,captured_at) values (true,statement_timestamp())
    on conflict do nothing;
  if found then
    for id in select service_id from billing.service_meters
      where service_type = 'compute' and ended_at is null order by service_id
    loop perform billing.snapshot_compute_meter(id); end loop;
  end if;
end $$;

create or replace function billing.compute_hour_intervals(p_period_start timestamptz)
returns setof billing.compute_meter_intervals
language plpgsql stable security invoker set search_path = pg_catalog, billing as $$
begin
  if p_period_start is null or p_period_start <> date_trunc('hour',p_period_start)
     or p_period_start + interval '1 hour' > now() then
    raise exception 'Compute billing requires a completed hour boundary';
  end if;
  if not exists (select 1 from billing.compute_history_start where captured_at <= p_period_start) then
    raise exception 'Compute history does not cover the full requested hour';
  end if;
  return query select * from billing.compute_meter_intervals
    where valid_from < p_period_start + interval '1 hour'
      and (valid_to is null or (valid_to > valid_from and valid_to > p_period_start))
    order by service_id, valid_from, id;
end $$;
revoke all on function billing.compute_hour_intervals(timestamptz) from public, anon, authenticated;
grant execute on function billing.compute_hour_intervals(timestamptz) to service_role;

notify pgrst, 'reload schema';
commit;
