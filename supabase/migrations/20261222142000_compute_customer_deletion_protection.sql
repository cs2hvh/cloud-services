-- Customer-initiated VM deletion protection. Applies to both customer DELETE
-- routes. Service operations (admin, grace expiry, rollback) remain possible.
--
-- Rollout: deploy the guarded customer DELETE routes to all replicas, apply
-- this migration, drain old requests, then set VM_DELETION_PROTECTION=on.
-- This setting controls NEW opt-ins only. Never roll back to unguarded
-- customer DELETE handlers while protected rows exist.
begin;

alter table public.servers
  add column if not exists customer_delete_protection uuid,
  add column if not exists customer_delete_started_at timestamptz;

comment on column public.servers.customer_delete_protection is
  'A non-null revision prevents customer deletion. Disable using the current revision and server name.';
comment on column public.servers.customer_delete_started_at is
  'Customer teardown claim. An outstanding claim prevents concurrent activation of protection.';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.servers'::regclass
      and conname = 'servers_delete_guard_exclusive'
  ) then
    alter table public.servers add constraint servers_delete_guard_exclusive
      check (customer_delete_protection is null or customer_delete_started_at is null);
  end if;
end $$;

-- Preserve the existing owner-scoped SELECT policy and restricted UPDATE
-- grants (20260905180529). Only service-side routes change these fields.
revoke update (customer_delete_protection, customer_delete_started_at)
  on public.servers from public, anon, authenticated;
grant select (customer_delete_protection, customer_delete_started_at),
      update (customer_delete_protection, customer_delete_started_at)
  on public.servers to service_role;

notify pgrst, 'reload schema';
commit;
