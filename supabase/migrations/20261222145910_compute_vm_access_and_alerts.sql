-- Service APIs resolve the authenticated caller. No direct grants to browser roles.
begin;
create table if not exists public.vm_members (
  server_id bigint not null references public.servers(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  member_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('viewer','operator')),
  updated_at timestamptz not null default now(),
  primary key(server_id,member_id),
  check (owner_id <> member_id)
);
create index if not exists vm_members_user_idx on public.vm_members(member_id,server_id);
create table if not exists public.vm_alert_rules (
  server_id bigint primary key references public.servers(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  cpu_percent integer check (cpu_percent between 1 and 100),
  transfer_gb integer check (transfer_gb between 1 and 10000000),
  maintenance boolean not null default true,
  last_checked_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);
create index if not exists vm_alert_pending on public.vm_alert_rules(last_checked_at nulls first);
create table if not exists public.vm_alert_receipts (
  server_id bigint not null references public.servers(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  event_key text not null,
  delivered_at timestamptz not null default now(),
  primary key(server_id,owner_id,event_key)
);
alter table public.vm_members enable row level security;
alter table public.vm_alert_rules enable row level security;
alter table public.vm_alert_receipts enable row level security;
revoke all on public.vm_members, public.vm_alert_rules, public.vm_alert_receipts from public, anon, authenticated;
grant select, insert, update, delete on public.vm_members, public.vm_alert_rules, public.vm_alert_receipts to service_role;

-- Reassignment must not silently carry grants, thresholds or notifications forward.
create or replace function public.clear_vm_access() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  delete from public.vm_members where server_id=old.id;
  delete from public.vm_alert_rules where server_id=old.id;
  delete from public.vm_alert_receipts where server_id=old.id;
  return new;
end;
$$;
drop trigger if exists clear_vm_access on public.servers;
create trigger clear_vm_access after update of owner_id on public.servers
for each row when (old.owner_id is distinct from new.owner_id) execute function public.clear_vm_access();

create or replace function public.set_vm_member(p_server_id bigint, p_owner uuid, p_member uuid, p_role text)
returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  perform id from public.servers where id=p_server_id and owner_id=p_owner and billing_end is null
    and provider='linode' for update;
  if not found or p_member=p_owner then return false; end if;
  if p_role='remove' then
    delete from public.vm_members where server_id=p_server_id and owner_id=p_owner and member_id=p_member;
    return found;
  end if;
  if p_role not in ('operator','viewer') or not exists(select 1 from auth.users where id=p_member and email_confirmed_at is not null)
    then return false; end if;
  insert into public.vm_members(server_id, owner_id, member_id, role)
    values(p_server_id,p_owner,p_member,p_role)
    on conflict(server_id,member_id) do update set role=excluded.role,owner_id=excluded.owner_id,updated_at=now();
  return true;
end;
$$;

-- Notification and deduplication receipt commit together, including retries.
create or replace function public.emit_vm_alert(p_server_id bigint,p_owner uuid,p_event_key text,p_title text,p_message text)
returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  perform s.id from public.servers s join public.vm_alert_rules r on r.server_id=s.id and r.owner_id=s.owner_id
    where s.id=p_server_id and s.owner_id=p_owner and s.billing_end is null for share of s,r;
  if not found then return false; end if;
  insert into public.vm_alert_receipts(server_id,owner_id,event_key)
    values(p_server_id,p_owner,p_event_key) on conflict do nothing;
  if not found then return false; end if;
  insert into public.notifications(user_id,type,title,message,service_type,action,metadata)
    values(p_owner,'warning',p_title,p_message,'compute','updated',
      jsonb_build_object('server_id',p_server_id,'event',p_event_key,
        'url','/dashboard/services/compute/vps/' || p_server_id || '#monitoring'));
  return true;
end;
$$;

revoke all on function public.clear_vm_access(),
 public.set_vm_member(bigint,uuid,uuid,text),public.emit_vm_alert(bigint,uuid,text,text,text)
 from public,anon,authenticated;
grant execute on function public.set_vm_member(bigint,uuid,uuid,text),public.emit_vm_alert(bigint,uuid,text,text,text) to service_role;
notify pgrst, 'reload schema';
commit;
