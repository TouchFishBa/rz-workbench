create schema if not exists mydesk_private;
revoke all on schema mydesk_private from public, anon, authenticated, service_role;

create table public.mydesk_revisions (
  -- Realtime can emit delete keys without RLS checks. Keep account IDs out of those keys.
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  revision bigint not null default 0 check (revision >= 0)
);

alter table public.mydesk_revisions enable row level security;
revoke all on public.mydesk_revisions from public, anon, authenticated;
grant select on public.mydesk_revisions to authenticated;
create policy mydesk_own_revision on public.mydesk_revisions
  for select to authenticated using (user_id = (select auth.uid()));

-- Publish only an account's revision number. Clients fetch their own data via RPC.
alter publication supabase_realtime add table public.mydesk_revisions;

create table mydesk_private.business_objects (
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('module', 'record')),
  module_id text not null,
  id text not null check (octet_length(id) between 1 and 256),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  version bigint not null check (version > 0),
  parent_kind text generated always as (
    case when kind = 'record' then 'module' end
  ) stored,
  parent_module_id text generated always as (
    case when kind = 'record' then '' end
  ) stored,
  primary key (user_id, kind, module_id, id),
  check ((kind = 'module' and module_id = '') or
         (kind = 'record' and octet_length(module_id) between 1 and 256)),
  foreign key (user_id, parent_kind, parent_module_id, module_id)
    references mydesk_private.business_objects (user_id, kind, module_id, id)
);
create index business_objects_parent on mydesk_private.business_objects
  (user_id, parent_kind, parent_module_id, module_id)
  where parent_kind is not null;

create table mydesk_private.business_receipts (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  payload_hash bytea not null,
  result jsonb not null,
  primary key (user_id, request_id)
);

create table mydesk_private.business_audit (
  seq bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  revision bigint not null,
  turn_id uuid,
  kind text not null,
  module_id text not null,
  id text not null,
  before_payload jsonb,
  before_version bigint,
  after_payload jsonb,
  after_version bigint,
  undone_revision bigint
);
create index business_audit_user on mydesk_private.business_audit (user_id);
create index business_audit_turn on mydesk_private.business_audit (user_id, turn_id, seq desc)
  where turn_id is not null and undone_revision is null;
create index business_audit_object on mydesk_private.business_audit
  (user_id, kind, module_id, id, seq desc) where undone_revision is null;

alter table mydesk_private.business_objects enable row level security;
alter table mydesk_private.business_receipts enable row level security;
alter table mydesk_private.business_audit enable row level security;
revoke all on mydesk_private.business_objects, mydesk_private.business_receipts,
  mydesk_private.business_audit from public, anon, authenticated, service_role;

insert into storage.buckets (id, name, public, file_size_limit)
values ('mydesk-media', 'mydesk-media', false, 20971520);

-- The restrictive policy protects this bucket alongside other storage policies.
create policy mydesk_media_account_boundary on storage.objects
  as restrictive for all to public
  using (bucket_id <> 'mydesk-media' or (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id <> 'mydesk-media' or (storage.foldername(name))[1] = (select auth.uid())::text);
create policy mydesk_media_owner on storage.objects
  for all to authenticated
  using (bucket_id = 'mydesk-media' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'mydesk-media' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- The assistant migration replaces this hook with authorization and a turn lock.
create function mydesk_private.mydesk_assert_active_turn(p_turn_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Assistant turn writes are unavailable' using errcode = '42501';
end;
$$;
revoke all on function mydesk_private.mydesk_assert_active_turn(uuid) from public, anon, authenticated, service_role;

create function public.mydesk_snapshot(p_module_id text default null)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
begin
  if account_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_module_id is not null and octet_length(p_module_id) not between 1 and 256 then
    raise exception 'Invalid module ID' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'revision', coalesce((
      select revision from public.mydesk_revisions where user_id = account_id
    ), 0),
    'modules', coalesce((
      select jsonb_agg(jsonb_build_object('id', id, 'definition', payload, 'version', version)
        order by id)
      from mydesk_private.business_objects where user_id = account_id and kind = 'module'
    ), '[]'::jsonb),
    'records', coalesce((
      select jsonb_agg(jsonb_build_object('module_id', module_id, 'id', id,
        'data', payload, 'version', version) order by module_id, id)
      from mydesk_private.business_objects
      where user_id = account_id and kind = 'record'
        and (p_module_id is null or module_id = p_module_id)
    ), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.mydesk_snapshot(text) from public, anon, authenticated, service_role;
grant execute on function public.mydesk_snapshot(text) to authenticated;

create function public.mydesk_apply(p_request_id uuid, p_changes jsonb, p_turn_id uuid default null)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
  change_hash bytea;
  receipt mydesk_private.business_receipts%rowtype;
  change_item jsonb;
  item_kind text;
  item_op text;
  item_module_id text;
  item_id text;
  item_data jsonb;
  expected_version bigint;
  expected_module_version bigint;
  old_payload jsonb;
  old_version bigint;
  next_revision bigint;
  applied jsonb := '[]'::jsonb;
  response jsonb;
begin
  if account_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_request_id is null or jsonb_typeof(p_changes) is distinct from 'array' then
    raise exception 'A request ID and an array of changes are required' using errcode = '22023';
  end if;
  if jsonb_array_length(p_changes) not between 1 and 500 or
     octet_length(p_changes::text) > 8388608 then
    raise exception 'A batch must contain 1 to 500 changes and fit in 8 MiB' using errcode = '22023';
  end if;
  -- A committed exact replay is valid even after the assistant closes the turn.
  change_hash := sha256(convert_to(jsonb_build_array(p_turn_id, p_changes)::text, 'UTF8'));
  select * into receipt from mydesk_private.business_receipts
    where user_id = account_id and request_id = p_request_id;
  if found then
    if receipt.payload_hash <> change_hash then
      raise exception 'Request ID already used for different changes' using errcode = '22023';
    end if;
    return receipt.result;
  end if;

  -- A turn lock precedes the account lock, including during assistant rewind.
  if p_turn_id is not null then
    perform mydesk_private.mydesk_assert_active_turn(p_turn_id);
  end if;
  insert into public.mydesk_revisions (user_id) values (account_id)
    on conflict (user_id) do nothing;
  select revision + 1 into next_revision from public.mydesk_revisions
    where user_id = account_id for update;

  -- A concurrent request may have committed while this transaction acquired locks.
  select * into receipt from mydesk_private.business_receipts
    where user_id = account_id and request_id = p_request_id;
  if found then
    if receipt.payload_hash <> change_hash then
      raise exception 'Request ID already used for different changes' using errcode = '22023';
    end if;
    return receipt.result;
  end if;

  for change_item in select value from jsonb_array_elements(p_changes) loop
    item_kind := change_item ->> 'kind';
    item_op := change_item ->> 'op';
    item_id := change_item ->> 'id';
    item_module_id := case when item_kind = 'module' then '' else change_item ->> 'module_id' end;
    item_data := change_item -> 'data';
    if jsonb_typeof(change_item) is distinct from 'object' or
       item_kind is null or item_kind not in ('module', 'record') or
       item_op is null or item_op not in ('put', 'delete') or
       jsonb_typeof(change_item -> 'id') is distinct from 'string' or
       octet_length(item_id) not between 1 and 256 or
       (item_kind = 'record' and (
         jsonb_typeof(change_item -> 'module_id') is distinct from 'string' or
         octet_length(item_module_id) not between 1 and 256
       )) or
       jsonb_typeof(change_item -> 'expected_version') is distinct from 'number' or
       (change_item ->> 'expected_version') !~ '^(0|[1-9][0-9]{0,15})$' then
      raise exception 'Invalid change kind, operation, ID or expected version' using errcode = '22023';
    end if;
    expected_version := (change_item ->> 'expected_version')::bigint;
    if expected_version > 9007199254740991 or (item_op = 'delete' and expected_version = 0) then
      raise exception 'Invalid expected version' using errcode = '22023';
    end if;
    expected_module_version := null;
    if change_item ? 'expected_module_version' then
      if item_kind <> 'record' or
         jsonb_typeof(change_item -> 'expected_module_version') is distinct from 'number' or
         (change_item ->> 'expected_module_version') !~ '^[1-9][0-9]{0,15}$' then
        raise exception 'Invalid expected module version' using errcode = '22023';
      end if;
      expected_module_version := (change_item ->> 'expected_module_version')::bigint;
      if expected_module_version > 9007199254740991 then
        raise exception 'Invalid expected module version' using errcode = '22023';
      end if;
    end if;
    if item_op = 'put' and (jsonb_typeof(item_data) is distinct from 'object' or
       octet_length(item_data::text) > 1048576) then
      raise exception 'A put requires a JSON object up to 1 MiB' using errcode = '22023';
    end if;

    select payload, version into old_payload, old_version
      from mydesk_private.business_objects
      where user_id = account_id and kind = item_kind and module_id = item_module_id and id = item_id;
    if coalesce(old_version, 0) <> expected_version then
      raise exception 'Version conflict on % %', item_kind, item_id using errcode = '40001';
    end if;

    if item_kind = 'record' and (item_op = 'put' or expected_module_version is not null)
       and not exists (
         select 1 from mydesk_private.business_objects
         where user_id = account_id and kind = 'module' and module_id = '' and id = item_module_id
           and (expected_module_version is null or version = expected_module_version)
       ) then
      raise exception 'Module % no longer matches the record change', item_module_id using errcode = '40001';
    end if;

    if item_op = 'put' then
      insert into mydesk_private.business_objects (user_id, kind, module_id, id, payload, version)
        values (account_id, item_kind, item_module_id, item_id, item_data, next_revision)
        on conflict (user_id, kind, module_id, id)
        do update set payload = excluded.payload, version = excluded.version;
    else
      if item_kind = 'module' then
        -- Record removals come first so rewind can restore the module first.
        with removed as (
          delete from mydesk_private.business_objects
          where user_id = account_id and kind = 'record' and module_id = item_id
          returning id, payload, version
        )
        insert into mydesk_private.business_audit
          (user_id, revision, turn_id, kind, module_id, id, before_payload, before_version)
          select account_id, next_revision, p_turn_id, 'record', item_id, id, payload, version
          from removed order by id;
      end if;
      delete from mydesk_private.business_objects
        where user_id = account_id and kind = item_kind and module_id = item_module_id and id = item_id;
    end if;

    insert into mydesk_private.business_audit (
      user_id, revision, turn_id, kind, module_id, id, before_payload, before_version,
      after_payload, after_version
    ) values (
      account_id, next_revision, p_turn_id, item_kind, item_module_id, item_id, old_payload, old_version,
      case when item_op = 'put' then item_data end,
      case when item_op = 'put' then next_revision end
    );
    applied := applied || jsonb_build_array(
      jsonb_build_object('kind', item_kind, 'op', item_op, 'id', item_id,
        'version', case when item_op = 'put' then next_revision end)
      || case when item_kind = 'record' then jsonb_build_object('module_id', item_module_id)
         else '{}'::jsonb end
    );
  end loop;

  update public.mydesk_revisions set revision = next_revision where user_id = account_id;
  response := jsonb_build_object('revision', next_revision, 'applied', applied);
  insert into mydesk_private.business_receipts (user_id, request_id, payload_hash, result)
    values (account_id, p_request_id, change_hash, response);
  return response;
end;
$$;
revoke all on function public.mydesk_apply(uuid, jsonb, uuid) from public, anon, authenticated, service_role;
grant execute on function public.mydesk_apply(uuid, jsonb, uuid) to authenticated;

-- The chat RPC calls this in the same transaction as the conversation rewind.
create function mydesk_private.mydesk_rewind_business(p_turn_ids uuid[])
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
  current_revision bigint;
  next_revision bigint;
  entry mydesk_private.business_audit%rowtype;
  changed boolean := false;
begin
  if account_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  insert into public.mydesk_revisions (user_id) values (account_id)
    on conflict (user_id) do nothing;
  select revision into current_revision from public.mydesk_revisions
    where user_id = account_id for update;
  next_revision := current_revision + 1;

  for entry in
    select * from mydesk_private.business_audit
    where user_id = account_id and turn_id = any(p_turn_ids) and undone_revision is null
    order by seq desc
  loop
    if exists (
      select 1 from mydesk_private.business_audit later
      where later.user_id = account_id and later.kind = entry.kind
        and later.module_id = entry.module_id and later.id = entry.id
        and later.seq > entry.seq and later.undone_revision is null
    ) then
      raise exception 'Rewind conflicts with a later edit to % %', entry.kind, entry.id
        using errcode = '40001';
    end if;

    if entry.before_payload is null then
      delete from mydesk_private.business_objects
        where user_id = account_id and kind = entry.kind
          and module_id = entry.module_id and id = entry.id;
    else
      insert into mydesk_private.business_objects (user_id, kind, module_id, id, payload, version)
        values (account_id, entry.kind, entry.module_id, entry.id, entry.before_payload, next_revision)
        on conflict (user_id, kind, module_id, id)
        do update set payload = excluded.payload, version = excluded.version;
    end if;
    update mydesk_private.business_audit set undone_revision = next_revision where seq = entry.seq;
    changed := true;
  end loop;

  if changed then
    update public.mydesk_revisions set revision = next_revision where user_id = account_id;
    return next_revision;
  end if;
  return current_revision;
exception when foreign_key_violation then
  raise exception 'Rewind conflicts with a later change to a related module or record'
    using errcode = '40001';
end;
$$;
revoke all on function mydesk_private.mydesk_rewind_business(uuid[]) from public, anon, authenticated, service_role;
