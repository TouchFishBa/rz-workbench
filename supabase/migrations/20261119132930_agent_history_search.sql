create function public.mydesk_agent_history_search_internal(p_user_id uuid, p_query text)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  needle text := lower(btrim(p_query));
  matches jsonb;
begin
  if p_user_id is null or current_setting('role', true) is distinct from 'service_role' then
    raise exception 'agent_unauthorized' using errcode = '42501';
  end if;
  if needle is null or char_length(needle) not between 1 and 120 then
    raise exception 'agent_invalid_history_query' using errcode = '22023';
  end if;

  with messages as (
    select user_message_id::text as id, 'user'::text as role, message as content, user_occurred_at as occurred_at, ordinal, 1 as position
      from mydesk_private.agent_turns
      where user_id = p_user_id and status in ('pending', 'complete', 'cancelled')
    union all
    select reply_message_id::text, 'assistant', result->>'reply', reply_occurred_at, ordinal, 2
      from mydesk_private.agent_turns
      where user_id = p_user_id and status in ('pending', 'complete', 'cancelled')
    union all
    select action_message_id::text, 'assistant', action_result->>'reply', action_occurred_at, ordinal, 3
      from mydesk_private.agent_turns
      where user_id = p_user_id and status = 'complete' and action_result->>'reply' is not null
    union all
    select 'legacy:' || source_id, role, content, occurred_at, ordinal, 1
      from mydesk_private.agent_imported_messages
      where user_id = p_user_id and content is not null
  ), found as (
    select messages.*, greatest(1, hit.location - 240) as excerpt_from
      from messages cross join lateral (select strpos(lower(content), needle) as location) hit
      where hit.location > 0
      order by ordinal desc, position desc
      limit 6
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'role', role, 'occurredAt', occurred_at,
    'excerpt', substr(content, excerpt_from, 1200),
    'truncated', excerpt_from > 1 or excerpt_from + 1199 < char_length(content)
  ) order by ordinal desc, position desc), '[]'::jsonb)
  into matches from found;
  return jsonb_build_object('items', matches, 'total', jsonb_array_length(matches));
end;
$$;
revoke all on function public.mydesk_agent_history_search_internal(uuid,text) from public, anon, authenticated, service_role;
grant execute on function public.mydesk_agent_history_search_internal(uuid,text) to service_role;
