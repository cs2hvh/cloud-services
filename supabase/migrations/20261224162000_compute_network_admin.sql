-- Install after the VM network registry and load balancer migrations.
-- The admin service can approve future use. It never changes provider state.
begin;
create table if not exists public.compute_network_admin_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default clock_timestamp(),
  admin_id uuid not null,
  owner_id uuid not null,
  region text not null,
  server_id bigint,
  kind text not null,
  previous_enabled boolean,
  enabled boolean not null,
  previous_limit integer,
  new_limit integer,
  reason text not null check (length(btrim(reason)) between 8 and 240)
);
create index if not exists compute_network_events_customer on public.compute_network_admin_events(owner_id, region, created_at desc);
create index if not exists compute_network_events_vm on public.compute_network_admin_events(server_id, created_at desc);
alter table public.compute_network_admin_events enable row level security;
revoke all on public.compute_network_admin_events from public, anon, authenticated, service_role;
grant select on public.compute_network_admin_events to service_role;

create or replace function public.admin_set_vm_network_allowance(
  p_server bigint, p_owner uuid, p_instance bigint, p_region text, p_name text,
  p_kind text, p_expected jsonb, p_config jsonb, p_enabled boolean,
  p_funded boolean, p_admin uuid, p_reason text
) returns bigint language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  g public.compute_vm_network_allowances;
  cfg jsonb := p_config;
  receipt bigint;
  current_vm public.servers;
begin
  if p_admin is null or p_enabled is null or p_kind is null or
     p_kind not in ('firewall','vpc','vlan','public_ipv4','private_ipv4','upgrade','lb_node','reserved_ipv4','ipv6_range','ipv4_share')
     or (p_enabled and p_funded is not true) then raise exception 'invalid approval'; end if;
  select * into current_vm from public.servers where id=p_server for update;
  if not found or current_vm.provider is distinct from 'linode'
     or current_vm.owner_id is distinct from p_owner or p_owner is null
     or current_vm.linode_id is distinct from p_instance or coalesce(p_instance,0)<1
     or current_vm.location is distinct from p_region or nullif(p_region,'') is null
     or current_vm.name is distinct from p_name or nullif(p_name,'') is null
     or coalesce(current_vm.status,'') not in ('running','stopped')
     or current_vm.billing_end is not null or (to_jsonb(current_vm)->>'customer_delete_started_at') is not null
     then raise exception 'VM changed'; end if;
  if exists (select 1 from public.compute_vm_leases where server_id=p_server and expires_at > clock_timestamp())
     or exists (select 1 from public.vm_mobility_operations where server_id=p_server and state in ('submitting','observing','review'))
     or exists (select 1 from public.compute_vm_network_resources where server_id=p_server and (
        state in ('pending','review') or (state='active' and (
          owner_id <> p_owner or instance_id <> p_instance or region <> p_region
          -- An existing VPC may need a dedicated policy before its first
          -- modern attachment. This changes only the owner's future grants.
          or (kind=p_kind and not (p_kind='vpc' and p_enabled))
          or (p_kind='vpc' and kind='vpc_link') or p_kind='upgrade'
        ))))
     then raise exception 'VM has dependencies or pending changes'; end if;

  select * into g from public.compute_vm_network_allowances where server_id=p_server and kind=p_kind for update;
  if found then
    if g.owner_id is distinct from p_owner or g.included is distinct from (p_expected->>'included')::boolean
       or g.approved_by is distinct from p_expected->>'approved_by'
       or g.created_at is distinct from (p_expected->>'created_at')::timestamptz
       or g.config is distinct from p_expected->'config'
       then raise exception 'approval changed'; end if;
    if not p_enabled then
      if not g.included then raise exception 'already disabled'; end if;
      cfg := g.config;
    end if;
  elsif p_expected is not null or not p_enabled then raise exception 'approval changed';
  end if;

  if p_enabled then
    if jsonb_typeof(cfg) is distinct from 'object' then raise exception 'invalid config'; end if;
    case p_kind
      when 'ipv6_range' then
        if cfg not in ('{"prefix":64}'::jsonb,'{"prefix":56}'::jsonb) then raise exception 'invalid prefix'; end if;
      when 'ipv4_share' then
        if cfg <> '{"failover_ready":true}'::jsonb then raise exception 'failover not verified'; end if;
      when 'vpc' then
        if cfg <> '{}'::jsonb and (jsonb_typeof(cfg->'firewall_id') is distinct from 'number'
          or not coalesce((cfg->>'firewall_id') ~ '^[1-9][0-9]{0,14}$',false)
          or (cfg->>'firewall_binding')::uuid is null
          or cfg - array['firewall_id','firewall_binding'] <> '{}'::jsonb)
          then raise exception 'invalid VPC policy'; end if;
      when 'vlan' then
        if (cfg->>'group')::uuid is null or cfg - 'group' <> '{}'::jsonb then raise exception 'invalid VLAN'; end if;
      when 'firewall' then
        if jsonb_typeof(cfg->'port') is distinct from 'number'
          or coalesce((cfg->>'port')::integer,0) not between 1 and 65535
          or cfg->'recovery_verified' is distinct from 'true'::jsonb
          or not coalesce((cfg->>'management') ~ '^[1-9][0-9]{0,2}(\.[0-9]{1,3}){3}/32$',false)
          or family((cfg->>'management')::inet) <> 4
          or cfg - array['management','port','recovery_verified','allow_disable','allow_open_inbound','allow_restricted_outbound'] <> '{}'::jsonb
          or exists(select 1 from jsonb_each(cfg) where key like 'allow_%' and jsonb_typeof(value)<>'boolean')
          then raise exception 'invalid management address or recovery'; end if;
      when 'lb_node' then
        if (cfg->>'binding')::uuid is null or coalesce((cfg->>'port')::integer,0) not in (80,443,8080,8443)
          or jsonb_typeof(cfg->'port') is distinct from 'number'
          or jsonb_typeof(cfg->'balancer') is distinct from 'number'
          or jsonb_typeof(cfg->'listener') is distinct from 'number'
          or not coalesce((cfg->>'balancer') ~ '^[1-9][0-9]{0,14}$',false)
          or not coalesce((cfg->>'listener') ~ '^[1-9][0-9]{0,14}$',false)
          or cfg - array['binding','port','balancer','listener'] <> '{}'::jsonb then raise exception 'invalid backend'; end if;
        -- Managed balancers have their own registry and leases. Never treat
        -- those provider IDs as independently operator-provisioned pools.
        if exists(select 1 from public.compute_load_balancers
          where provider_id=(cfg->>'balancer')::bigint and state not in ('deleted','failed'))
          then raise exception 'managed backend'; end if;
      else
        if cfg <> '{}'::jsonb then raise exception 'invalid config'; end if;
    end case;
  end if;
  if g.server_id is null then
    insert into public.compute_vm_network_allowances(server_id,owner_id,kind,included,config,approved_by)
      values(p_server,p_owner,p_kind,true,cfg,p_admin::text);
  else
    update public.compute_vm_network_allowances set included=p_enabled,config=cfg,approved_by=p_admin::text
      where server_id=p_server and kind=p_kind;
  end if;
  insert into public.compute_network_admin_events(admin_id,owner_id,region,server_id,kind,previous_enabled,enabled,reason)
    values(p_admin,p_owner,p_region,p_server,p_kind,g.included,p_enabled,btrim(p_reason)) returning id into receipt;
  return receipt;
end;
$$;
revoke all on function public.admin_set_vm_network_allowance(bigint,uuid,bigint,text,text,text,jsonb,jsonb,boolean,boolean,uuid,text) from public,anon,authenticated;
grant execute on function public.admin_set_vm_network_allowance(bigint,uuid,bigint,text,text,text,jsonb,jsonb,boolean,boolean,uuid,text) to service_role;

create or replace function public.admin_set_load_balancer_quota(
  p_owner uuid, p_region text, p_expected timestamptz, p_limit integer,
  p_funded boolean, p_admin uuid, p_reason text
) returns bigint language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  current_quota public.compute_load_balancer_allowances;
  receipt bigint;
begin
  if p_admin is null or p_owner is null or p_limit is null or p_limit < 0
      or p_funded is distinct from (p_limit > 0)
      then raise exception 'invalid funding confirmation'; end if;
  select * into current_quota from public.compute_load_balancer_allowances
    where owner_id=p_owner and region=p_region for update;
  if current_quota.updated_at is distinct from p_expected or
     (current_quota.owner_id is null and p_limit=0)
     then raise exception 'quota changed'; end if;
  if p_limit > 0 and not exists (
    select 1 from public.linode_regions where id=p_region and is_active and status='ok' and capabilities ? 'NodeBalancers'
    ) then raise exception 'region unavailable'; end if;
  if (select count(*) from public.compute_load_balancers where owner_id=p_owner and region=p_region
      and state not in ('deleted','failed')) > p_limit
     then raise exception 'quota below reserved usage'; end if;
  if current_quota.owner_id is null then
    insert into public.compute_load_balancer_allowances(owner_id,region,platform_funded,max_balancers,approved_by)
      values(p_owner,p_region,p_funded,p_limit,p_admin::text);
  else
    update public.compute_load_balancer_allowances set platform_funded=p_funded,max_balancers=p_limit,
      approved_by=p_admin::text,updated_at=clock_timestamp() where owner_id=p_owner and region=p_region;
  end if;
  insert into public.compute_network_admin_events(admin_id,owner_id,region,kind,previous_enabled,enabled,previous_limit,new_limit,reason)
    values(p_admin,p_owner,p_region,'load_balancer',current_quota.platform_funded,p_funded,current_quota.max_balancers,p_limit,btrim(p_reason))
    returning id into receipt;
  return receipt;
end;
$$;
revoke all on function public.admin_set_load_balancer_quota(uuid,text,timestamptz,integer,boolean,uuid,text) from public,anon,authenticated;
grant execute on function public.admin_set_load_balancer_quota(uuid,text,timestamptz,integer,boolean,uuid,text) to service_role;
notify pgrst, 'reload schema';
commit;
