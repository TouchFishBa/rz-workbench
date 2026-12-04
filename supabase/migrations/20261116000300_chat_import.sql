alter table mydesk_private.agent_turns add column user_occurred_at bigint;
alter table mydesk_private.agent_turns alter column user_occurred_at
  set default (extract(epoch from clock_timestamp()) * 1000)::bigint;
alter table mydesk_private.agent_turns add column reply_occurred_at bigint;
alter table mydesk_private.agent_turns add column action_occurred_at bigint;

create table mydesk_private.agent_imported_messages (
  user_id uuid not null references auth.users(id) on delete cascade,
  source_id text not null check (octet_length(source_id) between 1 and 256),
  ordinal bigint not null,
  payload_hash bytea not null,
  role text not null check (role in ('user', 'assistant')),
  content text,
  occurred_at bigint,
  primary key (user_id, source_id)
);
create index agent_imported_messages_user_ordinal on mydesk_private.agent_imported_messages(user_id, ordinal desc);
alter table mydesk_private.agent_imported_messages enable row level security;
revoke all on mydesk_private.agent_imported_messages from public, anon, authenticated, service_role;

create function mydesk_private.mydesk_agent_history_page(p_user_id uuid, p_input jsonb)
returns jsonb language sql stable set search_path = ''
as $$
  with options as (
    select greatest(1, least(coalesce((p_input->>'limit')::int, 60), 100)) as page_limit,
      coalesce(split_part(p_input->>'before', ':', 1)::bigint, 9223372036854775807) as before_ordinal,
      coalesce(split_part(p_input->>'before', ':', 2)::int, 4) as before_position,
      coalesce((p_input->>'all')::boolean, false) as archive_only
  ), combined as (
    select user_message_id::text as id, 'user'::text as role, message as content, user_occurred_at as occurred_at,
      null::jsonb as preview, ordinal, 1 as position, id as turn_id, null::text as source_id
      from mydesk_private.agent_turns
      where user_id = p_user_id and status in ('pending','complete','cancelled')
    union all
    select reply_message_id::text, 'assistant', result->>'reply', reply_occurred_at,
      case when status = 'pending' and not (select archive_only from options) then result->'preview' end,
      ordinal, 2, null, null
      from mydesk_private.agent_turns
      where user_id = p_user_id and status in ('pending','complete','cancelled')
    union all
    select action_message_id::text, 'assistant', action_result->>'reply', action_occurred_at, null, ordinal, 3, null, null
      from mydesk_private.agent_turns
      where user_id = p_user_id and status = 'complete' and action_result->>'reply' is not null
    union all
    select 'legacy:' || source_id, role, content, occurred_at, null, ordinal, 1, null, source_id
      from mydesk_private.agent_imported_messages
      where user_id = p_user_id and content is not null
  ), lookahead as (
    select * from combined cross join options
      where (ordinal, position) < (before_ordinal, before_position)
      order by ordinal desc, position desc
      limit (select page_limit + 1 from options)
  ), page as (
    select * from lookahead order by ordinal desc, position desc limit (select page_limit from options)
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object('id', id, 'role', role, 'content', content, 'sourceId', source_id, 'preview', preview))
        || jsonb_build_object('occurredAt', occurred_at) order by ordinal, position
    ) from page), '[]'::jsonb),
    'checkpoints', coalesce((select jsonb_agg(
      jsonb_build_object('id', turn_id, 'messageId', id) order by ordinal
    ) from page where turn_id is not null and not archive_only), '[]'::jsonb),
    'nextBefore', case when (select count(*) from lookahead) > (select page_limit from options)
      then (select ordinal::text || ':' || position::text from page order by ordinal, position limit 1)
    end
  );
$$;
revoke all on function mydesk_private.mydesk_agent_history_page(uuid, jsonb) from public, anon, authenticated, service_role;

create function public.mydesk_agent_archive_internal(p_user_id uuid, p_action text, p_input jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  v_item jsonb;
  v_id text;
  v_payload_hash bytea;
  v_existing_hash bytea;
  v_imported int := 0;
  v_conflicts jsonb := '[]';
  v_result jsonb;
  v_removed jsonb;
  v_cutoff bigint;
  v_turn_id uuid;
begin
  if p_user_id is null or current_setting('role', true) is distinct from 'service_role' then
    raise exception 'agent_unauthorized' using errcode = '42501';
  end if;
  if p_action = 'history' then
    return mydesk_private.mydesk_agent_history_page(p_user_id, p_input);
  end if;
  -- Same per-account lock as native chat, including for archive sequence assignment.
  perform pg_advisory_xact_lock(hashtextextended('mydesk/agent/' || p_user_id::text, 0));

  if p_action = 'import' then
    if jsonb_typeof(p_input->'items') is distinct from 'array'
      or jsonb_array_length(p_input->'items') not between 1 and 100 then
      raise exception 'agent_invalid_import' using errcode = '22023';
    end if;
    for v_item in select value from jsonb_array_elements(p_input->'items') loop
      v_id := v_item->>'id';
      if jsonb_typeof(v_item->'id') is distinct from 'string' or octet_length(v_id) not between 1 and 256
        or jsonb_typeof(v_item->'content') is distinct from 'string' or char_length(v_item->>'content') > 20000
        or coalesce(v_item->>'role', '') not in ('user','assistant')
        or coalesce(v_item->>'occurredAt', '0') !~ '^(0|[1-9][0-9]{0,15})$' then
        raise exception 'agent_invalid_import' using errcode = '22023';
      end if;
      v_payload_hash := sha256(convert_to(jsonb_build_array(
        v_item->>'role', v_item->>'content', (v_item->>'occurredAt')::bigint
      )::text, 'UTF8'));
      select payload_hash into v_existing_hash from mydesk_private.agent_imported_messages
        where user_id = p_user_id and source_id = v_id;
      if found then
        if v_existing_hash <> v_payload_hash then
          v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object('id', v_id, 'reason', 'content_mismatch'));
        end if;
      else
        insert into mydesk_private.agent_imported_messages(user_id, source_id, ordinal, payload_hash, role, content, occurred_at)
          values (p_user_id, v_id, nextval('mydesk_private.agent_turns_ordinal_seq'), v_payload_hash,
            v_item->>'role', v_item->>'content', (v_item->>'occurredAt')::bigint);
        v_imported := v_imported + 1;
      end if;
    end loop;
    if v_imported > 0 then
      insert into public.mydesk_revisions(user_id, revision) values (p_user_id, 1)
        on conflict (user_id) do update set revision = mydesk_revisions.revision + 1;
    end if;
    return jsonb_build_object('imported', v_imported, 'conflicts', v_conflicts);
  end if;

  v_result := public.mydesk_agent_internal(p_user_id, p_action, p_input);
  if p_action = 'begin' and not (v_result ? 'cached') then
    return v_result || mydesk_private.mydesk_agent_history_page(p_user_id, '{"limit":20,"all":true}');
  elsif p_action = 'finish' then
    update mydesk_private.agent_turns set reply_occurred_at = (extract(epoch from clock_timestamp()) * 1000)::bigint
      where user_id = p_user_id and id = (p_input->>'id')::uuid;
  elsif p_action = 'confirm' then
    update mydesk_private.agent_turns set action_occurred_at = (extract(epoch from clock_timestamp()) * 1000)::bigint
      where user_id = p_user_id and id = (p_input->>'id')::uuid and action_occurred_at is null;
  elsif p_action = 'rewind' then
    v_turn_id := (p_input->>'id')::uuid;
    select ordinal into v_cutoff from mydesk_private.agent_turns where user_id = p_user_id and id = v_turn_id;
    with removed as (
      update mydesk_private.agent_imported_messages set content = null, occurred_at = null
        where user_id = p_user_id and ordinal >= v_cutoff and content is not null
        returning ordinal, source_id
    )
    select jsonb_agg('legacy:' || source_id order by ordinal) into v_removed from removed;
    if v_removed is not null then
      v_result := v_result || jsonb_build_object('removedMessageIds', (v_result->'removedMessageIds') || v_removed);
      update mydesk_private.agent_turns set rewind_result = v_result - 'revision'
        where user_id = p_user_id and id = v_turn_id;
    end if;
  elsif p_action = 'clear' then
    update mydesk_private.agent_imported_messages set content = null, occurred_at = null
      where user_id = p_user_id and content is not null;
    if found then
      insert into public.mydesk_revisions(user_id, revision) values (p_user_id, 1)
        on conflict (user_id) do update set revision = mydesk_revisions.revision + 1;
    end if;
  end if;
  return v_result;
end;
$$;
revoke execute on function public.mydesk_agent_archive_internal(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.mydesk_agent_archive_internal(uuid, text, jsonb) to service_role;
