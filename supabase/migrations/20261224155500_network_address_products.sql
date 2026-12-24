-- Additional networking products share the existing VM operation lock,
-- resource ledger and delete/mobility interlocks. No implicit grants.
begin;
alter table public.compute_vm_network_allowances
  drop constraint if exists compute_vm_network_allowances_kind_check;
alter table public.compute_vm_network_allowances add constraint compute_vm_network_allowances_kind_check
  check (kind in ('firewall','vpc','vlan','public_ipv4','private_ipv4','lb_node','upgrade',
    'reserved_ipv4','ipv6_range','ipv4_share'));
alter table public.compute_vm_network_resources
  drop constraint if exists compute_vm_network_resources_kind_check;
alter table public.compute_vm_network_resources add constraint compute_vm_network_resources_kind_check
  check (kind in ('firewall','vpc','vpc_link','vlan','public_ipv4','private_ipv4','lb_node','upgrade',
    'reserved_ipv4','ipv6_range','ipv4_share'));

create unique index if not exists compute_managed_address_identity
  on public.compute_vm_network_resources(provider_ref)
  where state <> 'removed' and provider_ref is not null and kind in ('public_ipv4','reserved_ipv4','ipv6_range');
create index if not exists compute_network_address_shares
  on public.compute_vm_network_resources((meta->>'source'))
  where state <> 'removed' and kind = 'ipv4_share';
-- A move has two VM deletion interlocks. Both stay reserved through an
-- ambiguous provider result. Only a verified success transfers the binding.
create or replace function public.begin_vm_address_move(
  p_owner uuid, p_key uuid, p_revision timestamptz, p_marker uuid,
  p_source bigint, p_target bigint, p_instance bigint, p_target_instance bigint,
  p_source_lease uuid, p_target_lease uuid
) returns boolean language plpgsql security definer set search_path = pg_catalog, public as $$
declare item public.compute_vm_network_resources;
begin
  if p_source = p_target or p_instance=p_target_instance then raise exception 'invalid target'; end if;
  select * into item from public.compute_vm_network_resources
    where id=p_key and owner_id=p_owner and state='active' and updated_at=p_revision
      and server_id=p_source and instance_id=p_instance and kind in ('public_ipv4','reserved_ipv4','ipv6_range')
    for update;
  if not found then raise exception 'changed address'; end if;
  if (select count(*) from public.servers s join public.compute_vm_leases l on l.server_id=s.id
      where s.owner_id=p_owner and s.location=item.region and s.provider='linode' and s.status='stopped'
        and (to_jsonb(s)->>'billing_end') is null and (to_jsonb(s)->>'customer_delete_started_at') is null
        and l.expires_at>clock_timestamp() and l.kind='network'
        and ((s.id=p_source and s.linode_id=p_instance and l.token=p_source_lease)
          or (s.id=p_target and s.linode_id=p_target_instance and l.token=p_target_lease)))<>2
    then raise exception 'unverified machines'; end if;
  if not exists(select from public.compute_vm_network_allowances where server_id=p_target and owner_id=p_owner
       and included and kind=item.kind)
     or exists(select from public.compute_vm_network_resources where server_id in (p_source,p_target) and state in ('pending','review'))
     or exists(select from public.compute_vm_network_resources where meta->>'source'=p_key::text and state<>'removed' and kind='ipv4_share')
    then raise exception 'address move unavailable'; end if;
  insert into public.compute_vm_network_resources(id,server_id,owner_id,instance_id,region,kind,state,action,meta)
    values (p_marker,p_target,p_owner,p_target_instance,item.region,item.kind,'pending','move.in',jsonb_build_object('binding',p_key));
  update public.compute_vm_network_resources set state='pending',action='move.out',updated_at=clock_timestamp() where id=p_key;
  return true;
end;
$$;

create or replace function public.finish_vm_address_move(p_owner uuid,p_key uuid,p_marker uuid,p_result text)
returns boolean language plpgsql security definer set search_path = pg_catalog, public as $$
declare source_row public.compute_vm_network_resources;
        target_row public.compute_vm_network_resources;
begin
  if p_result is null or p_result not in ('confirmed','declined','review') then raise exception 'invalid result'; end if;
  select * into source_row from public.compute_vm_network_resources where id=p_key and owner_id=p_owner
    and state='pending' and action='move.out' for update;
  if not found then raise exception 'no move in progress'; end if;
  select * into target_row from public.compute_vm_network_resources where id=p_marker and owner_id=p_owner
    and state='pending' and action='move.in' and meta->>'binding'=p_key::text and region=source_row.region
    and kind=source_row.kind for update;
  if not found then raise exception 'no target'; end if;
  update public.compute_vm_network_resources set state=case when p_result='review' then 'review' else 'removed' end,
    updated_at=clock_timestamp() where id=p_marker;
  update public.compute_vm_network_resources set
    state=case when p_result='review' then 'review' else 'active' end,
    server_id=case when p_result='confirmed' then target_row.server_id else source_row.server_id end,
    instance_id=case when p_result='confirmed' then target_row.instance_id else source_row.instance_id end,
    action='move.'||p_result,updated_at=clock_timestamp() where id=p_key;
  return true;
end;
$$;
revoke all on function public.begin_vm_address_move(uuid,uuid,timestamptz,uuid,bigint,bigint,bigint,bigint,uuid,uuid),
  public.finish_vm_address_move(uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.begin_vm_address_move(uuid,uuid,timestamptz,uuid,bigint,bigint,bigint,bigint,uuid,uuid),
  public.finish_vm_address_move(uuid,uuid,uuid,text) to service_role;
notify pgrst, 'reload schema';
commit;
