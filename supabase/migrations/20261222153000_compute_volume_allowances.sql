-- Block storage is billed to the platform. There is no retail rate in this
-- migration. Only an explicit funded allowance for the owner AND region can
-- authorize an additional charge. Existing allocations count even detached.
begin;

create table if not exists public.compute_volume_allowances (
  owner_id uuid not null references auth.users(id) on delete restrict,
  region text not null check (region ~ '^[a-z0-9-]{2,48}$'),
  platform_funded boolean not null default false,
  max_volumes integer not null default 0 check (max_volumes between 0 and 64),
  max_gb integer not null default 0 check (max_gb between 0 and 1048576),
  primary key (owner_id, region)
);

create table if not exists public.compute_volumes (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  region text not null,
  label text not null check (length(label) between 1 and 32 and label ~ '^[A-Za-z0-9][A-Za-z0-9 _.-]*$'),
  size_gb integer not null check (size_gb between 10 and 16384),
  provider_volume_id bigint unique check (provider_volume_id > 0),
  -- Non-null means the local VM must not be deleted or migrated. Keep this
  -- link while a provider operation is pending or its outcome is uncertain.
  server_id bigint references public.servers(id) on delete restrict,
  state text not null check (state in ('creating','detached','attaching','attached','detaching','deleting','deleted','review','failed')),
  pending_action text check (pending_action in ('create','attach','detach','delete')),
  target_profile_id bigint check (target_profile_id > 0),
  lease_token uuid,
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key(owner_id, region) references public.compute_volume_allowances(owner_id, region) on delete restrict,
  constraint compute_volume_link check (
    (state in ('failed','detached','deleted') and server_id is null) or
    (state in ('creating','attaching','attached','detaching','deleting','review') and server_id is not null)
  ),
  constraint compute_volume_registered check (
    state in ('creating','review') or
    (state = 'failed' and provider_volume_id is null) or
    (state in ('detached','attaching','attached','detaching','deleting','deleted') and provider_volume_id is not null)
  )
);
create unique index if not exists compute_volumes_owner_label
  on public.compute_volumes(owner_id, region, lower(label)) where state not in ('failed','deleted');
create index if not exists compute_volumes_observe on public.compute_volumes(last_checked_at nulls first, updated_at, id)
  where state in ('creating','attaching','detaching','deleting','review');
create index if not exists compute_volumes_server on public.compute_volumes(server_id) where server_id is not null;

alter table public.compute_volume_allowances enable row level security;
alter table public.compute_volumes enable row level security;
revoke all on public.compute_volume_allowances, public.compute_volumes from public, anon, authenticated, service_role;
grant select on public.compute_volume_allowances, public.compute_volumes to service_role;
grant update (state, server_id, provider_volume_id, updated_at, pending_action, target_profile_id, lease_token, last_checked_at)
  on public.compute_volumes to service_role;

-- Locking the allowance serializes creations across separate VMs. Reserve
-- before sending a billable request. A lost reply still consumes the quota.
create or replace function public.reserve_compute_volume(
  p_server_id bigint, p_owner_id uuid, p_instance_id bigint, p_region text, p_label text, p_size_gb integer,
  p_token uuid
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  grant_row public.compute_volume_allowances%rowtype;
  used_count bigint;
  used_gb bigint;
  reserved uuid;
begin
  perform 1 from public.servers s
    where s.id = p_server_id and s.owner_id = p_owner_id and s.provider = 'linode'
    and s.linode_id = p_instance_id and s.location = p_region and s.status = 'stopped'
    and s.customer_delete_started_at is null for update;
  if not found then return null; end if;
  if not exists(select 1 from public.compute_vm_leases where server_id = p_server_id
    and token = p_token and kind = 'storage.volume.create' and expires_at > clock_timestamp()) then return null; end if;

  select * into grant_row from public.compute_volume_allowances
    where owner_id = p_owner_id and region = p_region for update;
  if not found or not grant_row.platform_funded then return null; end if;
  select count(*), coalesce(sum(size_gb),0) into used_count, used_gb
    from public.compute_volumes where owner_id = p_owner_id and region = p_region and state not in ('failed','deleted');
  if used_count >= grant_row.max_volumes or used_gb + p_size_gb > grant_row.max_gb then return null; end if;
  insert into public.compute_volumes(owner_id, region, label, size_gb, server_id, state, pending_action, lease_token)
    values (p_owner_id, p_region, p_label, p_size_gb, p_server_id, 'creating','create',p_token)
    on conflict do nothing returning id into reserved;
  return reserved;
end;
$$;
revoke all on function public.reserve_compute_volume(bigint,uuid,bigint,text,text,integer,uuid) from public, anon, authenticated;
grant execute on function public.reserve_compute_volume(bigint,uuid,bigint,text,text,integer,uuid) to service_role;

notify pgrst, 'reload schema';
commit;
