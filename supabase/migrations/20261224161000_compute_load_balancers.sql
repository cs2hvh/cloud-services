-- Apply after the VM mutation leases and compute_vm_network_resources.
-- No owner has an included balancer until an operator funds a regional quota.
begin;

create table if not exists public.compute_load_balancer_allowances (
  owner_id uuid not null references auth.users(id) on delete restrict,
  region text not null check (region ~ '^[a-z0-9-]{2,48}$'),
  platform_funded boolean not null default false,
  max_balancers integer not null default 0 check (max_balancers >= 0),
  approved_by text not null check (length(trim(approved_by)) > 0),
  updated_at timestamptz not null default now(),
  primary key (owner_id, region)
);

create table if not exists public.compute_load_balancers (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  region text not null,
  label text not null check (label ~ '^[A-Za-z0-9][A-Za-z0-9_. -]{1,46}[A-Za-z0-9]$'),
  provider_id bigint unique check (provider_id > 0),
  state text not null check (state in ('pending','active','review','deleted','failed')),
  revision uuid not null default gen_random_uuid(),
  pending_action text,
  pending_server_id bigint,
  client_conn_throttle integer not null check (client_conn_throttle between 0 and 20),
  -- Only the stable listener/node identity map. Never store TLS material or raw requests.
  inventory jsonb not null default '{"listeners":[]}'::jsonb check (jsonb_typeof(inventory->'listeners')='array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (owner_id,region) references public.compute_load_balancer_allowances(owner_id,region) on delete restrict,
  check (state <> 'active' or provider_id is not null),
  check ((state in ('pending','review')) = (pending_action is not null))
);
create unique index if not exists compute_lb_label on public.compute_load_balancers(owner_id,region,lower(label))
  where state not in ('deleted','failed');
alter table public.compute_load_balancers enable row level security;
alter table public.compute_load_balancer_allowances enable row level security;
revoke all on public.compute_load_balancers, public.compute_load_balancer_allowances from public, anon, authenticated, service_role;
grant select on public.compute_load_balancers, public.compute_load_balancer_allowances to service_role;

create or replace function public.reserve_compute_load_balancer(p_owner uuid, p_region text, p_label text, p_throttle integer)
returns uuid language plpgsql security definer set search_path = '' as $$
declare quota integer; reserved uuid;
begin
  select max_balancers into quota from public.compute_load_balancer_allowances
    where owner_id=p_owner and region=p_region and platform_funded for update;
  if not found or (select count(*) from public.compute_load_balancers
    where owner_id=p_owner and region=p_region and state not in ('failed','deleted')) >= quota
    then return null; end if;
  insert into public.compute_load_balancers(owner_id,region,label,client_conn_throttle,state,pending_action)
    values(p_owner,p_region,p_label,p_throttle,'pending','create')
    on conflict do nothing returning id into reserved;
  return reserved;
end;
$$;

-- Serialize all mutations per balancer. One VM may serve several listeners on
-- its managed balancer. Its single lb_node interlock survives until the last
-- backend is confirmed absent. Do not adopt existing legacy pool bindings.
create or replace function public.claim_compute_load_balancer(
  p_owner uuid, p_id uuid, p_revision uuid, p_action text,
  p_server bigint default null, p_instance bigint default null, p_address text default null, p_lease uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  bal public.compute_load_balancers%rowtype;
  binding public.compute_vm_network_resources%rowtype;
  ticket uuid := gen_random_uuid();
  linked boolean;
begin
  select * into bal from public.compute_load_balancers
    where owner_id=p_owner and id=p_id and state='active' and revision=p_revision for update;
  if not found or p_action not in ('update','delete','listener.create','listener.update','listener.delete',
     'backend.add','backend.update','backend.remove') then return null; end if;
  if p_action = 'delete' and (
    jsonb_array_length(bal.inventory->'listeners') > 0 or exists(
      select 1 from public.compute_vm_network_resources where kind='lb_node' and state <> 'removed'
        and meta->>'managed_lb_id'=p_id::text)) then return null; end if;

  if p_action like 'backend.%' then
    perform 1 from public.servers s where s.id=p_server and s.owner_id=p_owner
      and s.provider='linode' and s.linode_id=p_instance and s.location=bal.region
      and s.status in ('running','stopped') and s.billing_end is null
      and (to_jsonb(s)->>'customer_delete_started_at') is null for update;
    if not found or not exists(select 1 from public.compute_vm_leases
      where server_id=p_server and token=p_lease and kind='lb_node' and expires_at>clock_timestamp())
      then return null; end if;
    perform 1 from public.compute_vm_network_resources where server_id=p_server and kind='private_ipv4'
      and state='active' and provider_ref=p_address and owner_id=p_owner and region=bal.region and instance_id=p_instance for update;
    if not found then return null; end if;
    select * into binding from public.compute_vm_network_resources
      where server_id=p_server and kind='lb_node' and state <> 'removed' for update;
    select exists(select 1 from jsonb_array_elements(bal.inventory->'listeners') l,
      jsonb_array_elements(l->'nodes') n where n->>'server_id'=p_server::text) into linked;
    if binding.id is null then
      if p_action <> 'backend.add' or linked then return null; end if;
      insert into public.compute_vm_network_resources(server_id,owner_id,instance_id,region,kind,state,action,meta)
        values(p_server,p_owner,p_instance,bal.region,'lb_node','pending',p_action,
          jsonb_build_object('managed_lb_id',p_id,'operation',ticket,'new_binding',true));
    else
      if not linked or binding.state <> 'active' or binding.owner_id <> p_owner or
        binding.instance_id <> p_instance or binding.region <> bal.region or
        binding.meta->>'managed_lb_id' is distinct from p_id::text or
        binding.provider_ref is distinct from bal.provider_id::text then return null; end if;
      update public.compute_vm_network_resources set state='pending',action=p_action,
        meta=jsonb_build_object('managed_lb_id',p_id,'operation',ticket,'new_binding',false), updated_at=now()
        where id=binding.id;
    end if;
  elsif p_server is not null then return null;
  end if;
  update public.compute_load_balancers set revision=ticket, state='pending', pending_action=p_action,
    pending_server_id=p_server, updated_at=now() where id=p_id;
  return ticket;
end;
$$;

-- Finalize inventory and VM association atomically. A stale writer loses its
-- revision. Uncertain submissions keep their quota, VM link and old inventory.
create or replace function public.finish_compute_load_balancer(
  p_owner uuid, p_id uuid, p_revision uuid, p_result text, p_provider bigint,
  p_label text, p_throttle integer, p_inventory jsonb
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  bal public.compute_load_balancers%rowtype;
  next_state text;
  keep_link boolean;
  affected integer;
begin
  select * into bal from public.compute_load_balancers
    where id=p_id and owner_id=p_owner and revision=p_revision and state='pending' for update;
  if not found or p_result not in ('applied','rejected','review') then return false; end if;
  if p_result='applied' and (p_provider is null or (bal.provider_id is not null and bal.provider_id <> p_provider)
    or jsonb_typeof(p_inventory->'listeners') is distinct from 'array') then return false; end if;
  next_state := case when p_result='review' then 'review'
    when p_result='rejected' and bal.pending_action='create' then 'failed'
    when p_result='applied' and bal.pending_action='delete' then 'deleted' else 'active' end;
  if bal.pending_server_id is not null then
    select exists(select 1 from jsonb_array_elements(p_inventory->'listeners') l,
      jsonb_array_elements(l->'nodes') n where n->>'server_id'=bal.pending_server_id::text) into keep_link;
    update public.compute_vm_network_resources set state=case
        when p_result='review' then 'review'
        when p_result='rejected' and meta->>'new_binding'='true' then 'removed'
        when p_result='applied' and not keep_link then 'removed' else 'active' end,
      provider_ref=bal.provider_id::text, updated_at=now(),
      meta=case when p_result='review' then meta else jsonb_build_object('managed_lb_id',bal.id) end
      where server_id=bal.pending_server_id and kind='lb_node' and owner_id=p_owner and state='pending'
        and meta->>'managed_lb_id'=p_id::text and meta->>'operation'=p_revision::text;
    get diagnostics affected = row_count;
    if affected <> 1 then raise exception 'Network reservation not confirmed'; end if;
  end if;
  update public.compute_load_balancers set state=next_state,
    pending_action=case when next_state='review' then pending_action end,
    pending_server_id=case when next_state='review' then pending_server_id end,
    provider_id=case when p_result='applied' then p_provider else bal.provider_id end,
    label=case when p_result='applied' then p_label else bal.label end,
    client_conn_throttle=case when p_result='applied' then p_throttle else bal.client_conn_throttle end,
    inventory=case when p_result='applied' then p_inventory else bal.inventory end,
    updated_at=now() where id=p_id;
  return true;
end;
$$;

revoke all on function public.reserve_compute_load_balancer(uuid,text,text,integer),
  public.claim_compute_load_balancer(uuid,uuid,uuid,text,bigint,bigint,text,uuid),
  public.finish_compute_load_balancer(uuid,uuid,uuid,text,bigint,text,integer,jsonb) from public,anon,authenticated;
grant execute on function public.reserve_compute_load_balancer(uuid,text,text,integer),
  public.claim_compute_load_balancer(uuid,uuid,uuid,text,bigint,bigint,text,uuid),
  public.finish_compute_load_balancer(uuid,uuid,uuid,text,bigint,text,integer,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
