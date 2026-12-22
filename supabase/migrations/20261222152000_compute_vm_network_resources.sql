-- VM networking is opt-in. Apply to the same database as public.servers.
-- Requires the compute mutation lease and deletion/migration interlock across
-- ALL runtimes. Grant only after checking those runtimes and included costs.
-- Never grant client roles access to these tables. One active item per kind/VM.
begin;

create table if not exists public.compute_vm_network_allowances (
  server_id bigint not null references public.servers(id) on delete cascade,
  owner_id uuid not null,
  kind text not null check (kind in ('firewall','vpc','vlan','public_ipv4','private_ipv4','lb_node','upgrade')),
  included boolean not null default false,
  config jsonb not null default '{}'::jsonb check (jsonb_typeof(config) = 'object'),
  approved_by text not null check (length(trim(approved_by)) > 0),
  created_at timestamptz not null default now(),
  primary key (server_id, kind)
);

create table if not exists public.compute_vm_network_resources (
  id uuid primary key default gen_random_uuid(),
  server_id bigint not null,
  owner_id uuid not null,
  instance_id bigint not null check (instance_id > 0),
  region text not null,
  kind text not null check (kind in ('firewall','vpc','vpc_link','vlan','public_ipv4','private_ipv4','lb_node','upgrade')),
  state text not null check (state in ('pending','active','review','removed')),
  action text not null,
  provider_ref text,
  meta jsonb not null default '{}'::jsonb check (jsonb_typeof(meta) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (state <> 'active' or provider_ref is not null)
);

-- Retain retired records for audit even after a server is removed.
create unique index if not exists compute_vm_network_one_per_vm
  on public.compute_vm_network_resources(server_id, kind) where state <> 'removed';
create unique index if not exists compute_vm_network_unique_provider
  on public.compute_vm_network_resources(kind, provider_ref)
  where state <> 'removed' and provider_ref is not null and kind in ('firewall','vpc','public_ipv4');
create unique index if not exists compute_vm_network_one_vpc_per_region
  on public.compute_vm_network_resources(owner_id, region)
  where state <> 'removed' and kind = 'vpc';
create unique index if not exists compute_vm_network_vlan_host
  on public.compute_vm_network_resources(owner_id, region, (meta->>'ip'))
  where state <> 'removed' and kind = 'vlan';

alter table public.compute_vm_network_resources enable row level security;
alter table public.compute_vm_network_allowances enable row level security;
revoke all on public.compute_vm_network_resources, public.compute_vm_network_allowances from public, anon, authenticated;
grant select, insert, update on public.compute_vm_network_resources to service_role;
grant select on public.compute_vm_network_allowances to service_role;

comment on table public.compute_vm_network_allowances is
  'Operator-included costs per VM. No row means no new resource. Never enable a paid product without funding it and reviewing quotas. Configuration guidance in network-registry.ts.';
comment on table public.compute_vm_network_resources is
  'Service-owned records. A pending or review state blocks replay. Compare provider inventory and audit before manually resolving to active with a verified provider_ref and matching metadata, or removed after confirmed absence. Do not silently clear old requests.';
notify pgrst, 'reload schema';
commit;
