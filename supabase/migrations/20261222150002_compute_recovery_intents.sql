-- Capture the actual operation request in a service-only table. The UI's
-- progress details are mutable and must never be the authority for re-rating.
begin;
create table if not exists billing.compute_recovery_intents (
  server_id bigint primary key references public.servers(id) on delete cascade,
  service_id uuid not null,
  owner_id uuid not null,
  instance_id bigint not null,
  kind text not null check (kind in ('allocating','resizing','restoring')),
  started_key text not null,
  captured_at timestamptz not null default clock_timestamp(),
  last_checked_at timestamptz,
  expected_type text not null,
  resize jsonb,
  backup_id text
);
alter table billing.compute_recovery_intents enable row level security;
revoke all on billing.compute_recovery_intents from public,anon,authenticated;
grant select on billing.compute_recovery_intents to service_role;
grant update (last_checked_at) on billing.compute_recovery_intents to service_role;

create or replace function billing.capture_compute_operation()
returns trigger language plpgsql security definer set search_path = pg_catalog, billing, public as $$
declare
  p jsonb := new.details::jsonb -> 'provisioning';
  k text := p ->> 'stage';
  typ text := case when k = 'resizing' then p #>> '{resize,type}'
                   else regexp_replace(new.plan_slug,'^[^:]*:','') end;
begin
  if new.provider is distinct from 'linode' then return null; end if;
  if new.status is distinct from 'provisioning' then
    delete from billing.compute_recovery_intents where server_id = new.id;
    return null;
  end if;
  if tg_op = 'UPDATE' and old.status = 'provisioning' then return null; end if;
  if new.owner_id is null or new.linode_id is null or new.billing_service_id is null
     or nullif(typ,'') is null or nullif(p ->> 'started_at','') is null then return null; end if;
  if (tg_op = 'INSERT' and k = 'allocating')
      or (tg_op = 'UPDATE' and k in ('resizing','restoring')) then
    insert into billing.compute_recovery_intents
      (server_id,service_id,owner_id,instance_id,kind,started_key,expected_type,resize,backup_id)
    values (new.id,new.billing_service_id,new.owner_id,new.linode_id,k,p ->> 'started_at',
      typ,p -> 'resize',p ->> 'backup_id')
    on conflict (server_id) do update set
      service_id=excluded.service_id,owner_id=excluded.owner_id,instance_id=excluded.instance_id,
      kind=excluded.kind,started_key=excluded.started_key,captured_at=excluded.captured_at,last_checked_at=null,
      expected_type=excluded.expected_type,resize=excluded.resize,backup_id=excluded.backup_id;
  end if;
  return null;
end $$;
revoke all on function billing.capture_compute_operation() from public,anon,authenticated;
drop trigger if exists compute_pending_operation on public.servers;
create trigger compute_pending_operation after insert or update of status on public.servers
  for each row execute function billing.capture_compute_operation();

notify pgrst, 'reload schema';
commit;
