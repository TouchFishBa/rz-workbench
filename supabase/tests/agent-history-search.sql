-- Run against a disposable migrated database.
begin;
insert into auth.users(id) values
  ('19000000-0000-0000-0000-000000000001'), ('19000000-0000-0000-0000-000000000002');
insert into mydesk_private.agent_turns(user_id, id, message, request_hash, status, result) values
  ('19000000-0000-0000-0000-000000000001', gen_random_uuid(), repeat('长', 1500) || '旧编号 X%7', 'own', 'complete',
    '{"reply":"收到旧编号。","promptRuntime":"仅内部时间"}'),
  ('19000000-0000-0000-0000-000000000001', gen_random_uuid(), 'X%7 已回撤', 'removed', 'removed', '{}'),
  ('19000000-0000-0000-0000-000000000001', gen_random_uuid(), 'X%7 正在生成', 'current', 'running', '{}'),
  ('19000000-0000-0000-0000-000000000002', gen_random_uuid(), 'X%7 他人内容', 'other', 'complete', '{}');
insert into mydesk_private.agent_imported_messages(user_id, source_id, ordinal, payload_hash, role, content) values
  ('19000000-0000-0000-0000-000000000001', 'early', nextval('mydesk_private.agent_turns_ordinal_seq'),
    sha256('fixture'::bytea), 'user', '导入历史 Y_3');

set local role authenticated;
do $$
begin
  begin
    perform public.mydesk_agent_history_search_internal('19000000-0000-0000-0000-000000000001', 'X%7');
    raise exception 'Browser must not execute internal search';
  exception when insufficient_privilege then null;
  end;
end
$$;

set local role service_role;
do $$
declare
  account constant uuid := '19000000-0000-0000-0000-000000000001';
  response jsonb;
begin
  response := public.mydesk_agent_history_search_internal(account, 'x%7');
  if (response->>'total')::int <> 1 or response->'items'->0->>'role' <> 'user'
      or not (response->'items'->0->>'truncated')::boolean
      or position('旧编号 X%7' in response->'items'->0->>'excerpt') = 0
      or char_length(response->'items'->0->>'excerpt') > 1200 then
    raise exception 'Expected an account-scoped original excerpt';
  end if;
  if (public.mydesk_agent_history_search_internal(account, 'Y_3')->'items'->0->>'id') <> 'legacy:early'
      or (public.mydesk_agent_history_search_internal(account, 'YQ3')->>'total')::int <> 0 then
    raise exception 'Imported history and literal underscore must be handled';
  end if;
end
$$;
reset role;

update mydesk_private.agent_turns set status = 'removed', message = null, result = null where request_hash = 'own';
update mydesk_private.agent_imported_messages set content = null where source_id = 'early';
set local role service_role;
do $$
begin
  if (public.mydesk_agent_history_search_internal('19000000-0000-0000-0000-000000000001', 'X%7')->>'total')::int <> 0
      or (public.mydesk_agent_history_search_internal('19000000-0000-0000-0000-000000000001', 'Y_3')->>'total')::int <> 0 then
    raise exception 'Removed messages must stop appearing in recall';
  end if;
end
$$;
rollback;
