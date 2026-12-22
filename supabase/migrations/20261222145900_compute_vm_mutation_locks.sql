-- One cross-process lease per VM. The service resolves ownership before claiming.
begin;
create table if not exists public.compute_vm_leases (
  server_id bigint primary key references public.servers(id) on delete cascade,
  token uuid not null,
  kind text not null,
  expires_at timestamptz not null
);
alter table public.compute_vm_leases enable row level security;
revoke all on public.compute_vm_leases from public, anon, authenticated;

create or replace function public.claim_vm_mutation(p_server_id bigint, p_kind text, p_token uuid, p_seconds integer)
returns text language plpgsql security definer set search_path = pg_catalog, public as $$
declare vm_status text; deleting boolean; occupied boolean;
begin
  if p_seconds is null or p_seconds not between 1 and 7200 or p_kind is null or length(p_kind) not between 1 and 80
     or p_token is null then raise exception 'Invalid lease parameters'; end if;
  select s.status,(to_jsonb(s)->>'customer_delete_started_at') is not null
    into vm_status,deleting from public.servers s where s.id=p_server_id for update;
  if not found then return 'missing'; end if;
  if deleting and p_kind <> 'delete' then return 'busy'; end if;
  if p_kind not in ('delete','recovery') and coalesce(vm_status,'') not in ('running','stopped') then
    return 'busy';
  end if;
  if exists(select 1 from public.compute_vm_leases where server_id=p_server_id and expires_at>clock_timestamp()) then
    return 'busy';
  end if;
  if to_regclass('public.vm_mobility_operations') is not null then
    execute 'select exists(select 1 from public.vm_mobility_operations where server_id=$1 and state in (''submitting'', ''observing'', ''review''))'
      into occupied using p_server_id;
    if occupied then return 'busy'; end if;
  end if;
  if p_kind in ('delete','migrate','upgrade','clone') then
    if to_regclass('public.compute_volumes') is not null then
      execute 'select exists(select 1 from public.compute_volumes where server_id=$1)'
        into occupied using p_server_id;
      if occupied then return 'volume'; end if;
    end if;
    if to_regclass('public.compute_vm_network_resources') is not null then
      execute 'select exists(select 1 from public.compute_vm_network_resources where server_id=$1 and state is distinct from ''removed'')'
        into occupied using p_server_id;
      if occupied then return 'network'; end if;
    end if;
  end if;
  insert into public.compute_vm_leases(server_id, token, kind, expires_at)
  values (p_server_id, p_token, p_kind, clock_timestamp() + make_interval(secs => p_seconds))
  on conflict(server_id) do update set token=excluded.token, kind=excluded.kind, expires_at=excluded.expires_at
  where compute_vm_leases.expires_at <= clock_timestamp();
  if not found then return 'busy'; end if;
  return 'acquired';
end;
$$;

create or replace function public.release_vm_mutation(p_server_id bigint, p_token uuid)
returns void language sql security definer set search_path = pg_catalog, public as $$
  delete from public.compute_vm_leases where server_id=p_server_id and token=p_token;
$$;
revoke all on function public.claim_vm_mutation(bigint,text,uuid,integer), public.release_vm_mutation(bigint,uuid) from public, anon, authenticated;
grant execute on function public.claim_vm_mutation(bigint,text,uuid,integer), public.release_vm_mutation(bigint,uuid) to service_role;
commit;
