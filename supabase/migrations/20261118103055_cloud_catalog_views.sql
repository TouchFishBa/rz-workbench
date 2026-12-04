create schema mydesk_catalog;
revoke all on schema mydesk_catalog from public, anon, authenticated, service_role;
grant usage on schema mydesk_catalog to authenticated;

create table mydesk_catalog.project_lists (
  user_id uuid primary key references auth.users(id) on delete cascade,
  items jsonb not null,
  updated_at timestamptz not null default now()
);
alter table mydesk_catalog.project_lists enable row level security;
revoke all on mydesk_catalog.project_lists from public, anon, authenticated, service_role;

create function mydesk_catalog.project_list(p_items jsonb)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
  clean jsonb;
begin
  if account_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  if p_items is not null then
    if jsonb_typeof(p_items) <> 'array' then
      raise exception 'Invalid project list' using errcode = '22023';
    end if;
    if jsonb_array_length(p_items) > 10000 or octet_length(p_items::text) > 4194304 then
      raise exception 'Project list is too large' using errcode = '22023';
    end if;
    if exists (
      select 1 from jsonb_array_elements(p_items) as rows(entry)
      where jsonb_typeof(entry->'id') is distinct from 'string'
        or length(btrim(entry->>'id')) not between 1 and 256
        or jsonb_typeof(entry->'name') is distinct from 'string'
        or length(btrim(entry->>'name')) not between 1 and 200
    ) or exists (
      select 1 from jsonb_array_elements(p_items) as rows(entry)
      group by btrim(entry->>'id') having count(*) > 1
    ) then
      raise exception 'Invalid or duplicate project' using errcode = '22023';
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
      'id', btrim(entry->>'id'), 'name', btrim(entry->>'name'),
      'description', case when jsonb_typeof(entry->'description') = 'string' then left(entry->>'description', 2000) else '' end,
      'category', case when jsonb_typeof(entry->'category') = 'string' then left(entry->>'category', 200) else '' end
    ) order by ordinal), '[]'::jsonb) into clean
      from jsonb_array_elements(p_items) with ordinality as rows(entry, ordinal);

    insert into mydesk_catalog.project_lists as saved (user_id, items)
    values (account_id, clean)
    on conflict (user_id) do update set items = excluded.items, updated_at = now()
      where saved.items is distinct from excluded.items;

    if found then
      update public.mydesk_revisions set revision = revision + 1 where user_id = account_id;
    end if;
  end if;

  return coalesce((
    select jsonb_build_object('items', items, 'updatedAt', updated_at)
    from mydesk_catalog.project_lists where user_id = account_id
  ), '{"items":[],"updatedAt":null}'::jsonb);
end;
$$;

create function public.mydesk_project_list(p_items jsonb default null)
returns jsonb
language sql
set search_path = ''
as $$ select mydesk_catalog.project_list(p_items); $$;

create index mydesk_module_history_seq on mydesk_private.business_audit (user_id, seq desc)
  where kind = 'module';

create function mydesk_catalog.module_history()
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
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'revision', revision,
      'name', coalesce(after_payload #>> '{metadata,name}', before_payload #>> '{metadata,name}', id),
      'operation', case when after_payload is null then 'delete' when before_payload is null then 'create' else 'update' end,
      'byAgent', turn_id is not null,
      'undone', undone_revision is not null
    ) order by seq desc)
    from (
      select seq, revision, id, before_payload, after_payload, turn_id, undone_revision
      from mydesk_private.business_audit
      where user_id = account_id and kind = 'module'
      order by seq desc limit 60
    ) as recent
  ), '[]'::jsonb);
end;
$$;

create function public.mydesk_module_history()
returns jsonb
language sql stable
set search_path = ''
as $$ select mydesk_catalog.module_history(); $$;

revoke all on function mydesk_catalog.project_list(jsonb), mydesk_catalog.module_history(),
  public.mydesk_project_list(jsonb), public.mydesk_module_history() from public, anon, authenticated, service_role;
grant execute on function mydesk_catalog.project_list(jsonb), mydesk_catalog.module_history(),
  public.mydesk_project_list(jsonb), public.mydesk_module_history() to authenticated;
