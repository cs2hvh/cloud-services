-- One durable record per submission. Unknown provider outcomes are never
-- resubmitted by a scheduler. The shared VM lease also checks active records.
begin;

create table if not exists public.vm_mobility_operations (
    id uuid primary key default gen_random_uuid(),
    request_id uuid not null,
    owner_id uuid not null,
    server_id bigint not null,
    provider_id bigint not null,
    lease_token uuid not null,
    action text not null check (action in ('clone','migrate','upgrade')),
    state text not null default 'submitting'
        check (state in ('submitting','observing','review','completed','failed')),
    -- The writer that actually advances state owns the corresponding audit.
    -- Concurrent or replayed calls return that same writer's receipt.
    transition_token uuid,
    source_region text not null,
    source_type text not null,
    source_rate numeric not null,
    source_ip inet not null,
    target jsonb not null,
    layout jsonb not null,
    requested_label text,
    target_label text,
    target_provider_id bigint,
    target_server_id bigint,
    held numeric not null default 0 check (held >= 0),
    released_at timestamptz,
    created_at timestamptz not null default now(),
    checked_at timestamptz not null default now(),
    finished_at timestamptz,
    unique (owner_id, request_id)
);
create unique index if not exists vm_mobility_one_active on public.vm_mobility_operations(server_id)
    where state in ('submitting','observing','review');
create unique index if not exists vm_mobility_clone_identity on public.vm_mobility_operations(target_label)
    where target_label is not null;
create index if not exists vm_mobility_check on public.vm_mobility_operations(checked_at)
    where state in ('submitting','observing','review');
alter table public.vm_mobility_operations enable row level security;
revoke all on public.vm_mobility_operations from public, anon, authenticated, service_role;
grant select on public.vm_mobility_operations to service_role;

create or replace function public.begin_vm_mobility(p jsonb)
returns public.vm_mobility_operations
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
    src public.servers;
    op public.vm_mobility_operations;
    operation text := p->>'action';
    quote jsonb := p->'target';
    rate numeric := (quote->>'hourlyUSD')::numeric;
    stored_rate public.servers.hourly_cost%type := rate;
    amount numeric := 0;
    remaining numeric;
begin
    select * into src from public.servers
    where id=(p->>'server_id')::bigint and owner_id=(p->>'owner_id')::uuid
      and provider='linode' and linode_id=(p->>'provider_id')::bigint
      and status='stopped' and name=p->>'confirm_name'
      and location=p->>'source_region' and plan_slug='linode:' || (p->>'source_type')
      and hourly_cost=(p->>'source_rate')::numeric and ip=(p->>'source_ip')::inet
      and billing_end is null
    for update;
    if not found or not exists (
       select 1 from public.compute_vm_leases where server_id=src.id
         and token=(p->>'lease_token')::uuid and kind=operation and expires_at>clock_timestamp()
    ) then raise exception 'source changed'; end if;
    if rate is null or rate <= 0 or rate::text='NaN' or stored_rate <> rate or
       (operation='upgrade' and rate<>src.hourly_cost) or
       (operation<>'migrate' and quote->>'region' is distinct from src.location) or
       (operation<>'upgrade' and ('linode:' || (quote->>'type')) is distinct from src.plan_slug) then
        raise exception 'invalid quote';
    end if;
    if not exists (select 1 from billing.service_meters where service_id=src.billing_service_id
      and service_type='compute' and user_id=src.owner_id and status='active' and ended_at is null)
    then raise exception 'unverified meter'; end if;
    if operation='clone' then
        perform pg_advisory_xact_lock(hashtextextended('vm-clone:' || src.owner_id::text,0));
        if ((select count(*) from public.servers where owner_id=src.owner_id
              and status in ('provisioning','running','stopped','suspended')) +
            (select count(*) from public.vm_mobility_operations where owner_id=src.owner_id
              and action='clone' and state in ('submitting','observing','review'))) >= 25 then
            raise exception 'instance quota'; end if;
        if nullif(p->>'target_label','') is null or nullif(p->>'requested_label','') is null then
            raise exception 'invalid target'; end if;
        -- A temporary one-hour hold, not another service charge. The debit
        -- and operation either commit together or are both rolled back.
        amount := rate;
        remaining := public.billing_deduct(src.owner_id, amount);
        if remaining is null or remaining < 0 then raise exception 'insufficient credit'; end if;
    end if;
    insert into public.vm_mobility_operations (
      request_id, owner_id, server_id, provider_id, lease_token, action, source_region,
      source_type, source_rate, source_ip, target, layout, requested_label, target_label, held
    ) values (
      (p->>'request_id')::uuid,src.owner_id,src.id,src.linode_id,(p->>'lease_token')::uuid,
      operation,src.location,p->>'source_type',src.hourly_cost,src.ip,quote,p->'layout',
      p->>'requested_label',p->>'target_label',amount
    ) returning * into op;
    return op;
end;
$$;

create or replace function public.record_vm_mobility(p_id uuid, p_state text, p_result jsonb)
returns public.vm_mobility_operations
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
    op public.vm_mobility_operations;
    src public.servers;
    dst public.servers;
    provider_id bigint := (p_result->>'provider_id')::bigint;
    rate numeric;
    provider_data jsonb;
    vm_class text;
    target_tier text;
    result_status text := p_result->>'status';
    completed boolean := p_state='completed';
begin
    select * into strict op from public.vm_mobility_operations where id=p_id for update;
    if op.state in ('completed','failed') then return op; end if;
    if p_state is null or p_state not in ('observing','review','completed','failed')
        then raise exception 'invalid state'; end if;
    if op.state='review' and p_state='observing' then p_state:='review'; end if;
    if op.action='clone' and provider_id is not null then
        if provider_id <= 0 or provider_id=op.provider_id or
          (op.target_provider_id is not null and op.target_provider_id<>provider_id) then
            raise exception 'invalid clone target';
        end if;
        op.target_provider_id:=provider_id;
    end if;
    if completed then
        select * into src from public.servers where id=op.server_id and owner_id=op.owner_id
          and provider='linode' and linode_id=op.provider_id and status='stopped'
          and location=op.source_region and plan_slug='linode:' || op.source_type
          and hourly_cost=op.source_rate and billing_end is null
          for update;
        if not found then raise exception 'source changed'; end if;
        if provider_id is null or result_status is null or result_status not in ('running','stopped')
          or (op.action<>'clone' and provider_id<>op.provider_id)
          or (op.action='clone' and (result_status<>'stopped' or p_result->>'label' is distinct from op.target_label))
          or p_result->>'type' is distinct from op.target->>'type'
          or p_result->>'region' is distinct from op.target->>'region'
          or nullif(p_result->>'ip','') is null
          or (op.action in ('clone','migrate') and host((p_result->>'ip')::inet)=host(op.source_ip))
          then raise exception 'unconfirmed target'; end if;
        rate := (op.target->>'hourlyUSD')::numeric;
        vm_class := op.target->>'planClass';
        target_tier := case when vm_class in ('standard','nanode') then 'shared' else 'dedicated' end;
        provider_data := jsonb_build_object(
          'type',op.target->>'type','class',vm_class,'region',op.target->>'region',
          'region_label',op.target->>'regionLabel','ipv6',p_result->>'ipv6',
          'backups_enabled',false,'disk_encryption',true
        );
        if op.action='clone' then
            -- New target only. A duplicate provider identity fails the entire
            -- transaction rather than adopting or overwriting a foreign row.
            insert into public.servers (
              provider,linode_id,name,ip,os,location,cpu_cores,memory_mb,disk_gb,tier,
              plan_slug,status,owner_id,owner_email,hourly_cost,monthly_cost,billing_start,details
            ) values (
              'linode',provider_id,op.requested_label,(p_result->>'ip')::inet,src.os,
              op.target->>'region',(op.target->>'vcpus')::integer,(op.target->>'memoryMB')::integer,
              (op.target->>'diskGB')::integer,target_tier,'linode:' || (op.target->>'type'),
              'stopped',op.owner_id,src.owner_email,rate,round(rate*720,2),now(),
              jsonb_build_object('linode',provider_data || jsonb_build_object(
                'cloned_from_server_id',src.id,'image',src.details->'linode'->'image',
                'image_label',src.os,'has_user_data',false
              ))
            ) returning * into dst;
            insert into billing.active_compute(user_id,service_id,hourly_rate,status,last_billed_at)
                values(op.owner_id,dst.billing_service_id,rate,'active',now());
            insert into billing.service_meters(user_id,service_type,service_id,plan_key,units,status)
                values(op.owner_id,'compute',dst.billing_service_id,op.target->>'type',1,'active');
        else
            update public.servers set
              location=op.target->>'region',ip=(p_result->>'ip')::inet,
              cpu_cores=(op.target->>'vcpus')::int,memory_mb=(op.target->>'memoryMB')::int,
              disk_gb=(op.target->>'diskGB')::int,plan_slug='linode:' || (op.target->>'type'),
              tier=target_tier,status=result_status,hourly_cost=rate,monthly_cost=round(rate*720,2),
              details=jsonb_set(coalesce(details,'{}'),'{linode}',
                coalesce(details->'linode','{}') || provider_data)
              where id=src.id returning * into dst;
            update billing.active_compute set hourly_rate=rate,last_billed_at=now()
                where service_id=dst.billing_service_id and user_id=op.owner_id and status='active';
            update billing.service_meters set plan_key=op.target->>'type',updated_at=now()
                where service_type='compute' and service_id=dst.billing_service_id and user_id=op.owner_id
                  and status='active' and ended_at is null;
            if not found then raise exception 'unverified meter'; end if;
        end if;
        if dst.hourly_cost<>rate then raise exception 'invalid quote'; end if;
        op.target_server_id := dst.id;
    end if;
    if p_state in ('completed','failed','review') and op.held>0 and op.released_at is null then
        perform public.billing_topup(op.owner_id,op.held);
        op.released_at := now();
    end if;
    if p_state in ('completed','failed') then
        op.finished_at := now();
        perform public.release_vm_mutation(op.server_id,op.lease_token);
    end if;
    update public.vm_mobility_operations set
      state=p_state,
      transition_token=case when op.state<>p_state then (p_result->>'transition_token')::uuid
                            else op.transition_token end,
      target_provider_id=op.target_provider_id, target_server_id=op.target_server_id,
      checked_at=clock_timestamp(), finished_at=op.finished_at, released_at=op.released_at
      where id=op.id returning * into op;
    return op;
end;
$$;

revoke all on function public.begin_vm_mobility(jsonb), public.record_vm_mobility(uuid,text,jsonb)
    from public, anon, authenticated;
grant execute on function public.begin_vm_mobility(jsonb), public.record_vm_mobility(uuid,text,jsonb)
    to service_role;
notify pgrst, 'reload schema';
commit;
