-- Replay the same runtime context only for internal model history reads.
-- Chat history, exports and rollback still use the original message body.
create or replace function mydesk_private.mydesk_agent_history_page(p_user_id uuid, p_input jsonb)
returns jsonb language sql stable set search_path = ''
as $$
  with options as (
    select greatest(1, least(coalesce((p_input->>'limit')::int, 60), 100)) as page_limit,
      coalesce(split_part(p_input->>'before', ':', 1)::bigint, 9223372036854775807) as before_ordinal,
      coalesce(split_part(p_input->>'before', ':', 2)::int, 4) as before_position,
      coalesce((p_input->>'all')::boolean, false) as archive_only,
      p_input->>'modelContext' = 'true' and current_setting('role', true) = 'service_role' as include_runtime
  ), combined as (
    select user_message_id::text as id, 'user'::text as role, message as content, user_occurred_at as occurred_at,
      null::jsonb as preview, ordinal, 1 as position, id as turn_id, null::text as source_id,
      case when (select include_runtime from options) then result->>'promptRuntime' end as prompt_runtime
      from mydesk_private.agent_turns
      where user_id = p_user_id and status in ('pending','complete','cancelled')
    union all
    select reply_message_id::text, 'assistant', result->>'reply', reply_occurred_at,
      case when status = 'pending' and not (select archive_only from options) then result->'preview' end,
      ordinal, 2, null, null, null
      from mydesk_private.agent_turns
      where user_id = p_user_id and status in ('pending','complete','cancelled')
    union all
    select action_message_id::text, 'assistant', action_result->>'reply', action_occurred_at, null, ordinal, 3, null, null, null
      from mydesk_private.agent_turns
      where user_id = p_user_id and status = 'complete' and action_result->>'reply' is not null
    union all
    select 'legacy:' || source_id, role, content, occurred_at, null, ordinal, 1, null, source_id, null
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
      jsonb_strip_nulls(jsonb_build_object('id', id, 'role', role, 'content', content, 'sourceId', source_id, 'preview', preview,
        'promptRuntime', prompt_runtime)) || jsonb_build_object('occurredAt', occurred_at) order by ordinal, position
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
