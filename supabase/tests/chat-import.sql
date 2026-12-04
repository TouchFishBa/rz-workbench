-- Run with psql -v ON_ERROR_STOP=1 against a disposable migrated database.
begin;
insert into auth.users(id) values ('12000000-0000-0000-0000-000000000001');
set local role service_role;
do $$
declare
  account constant uuid := '12000000-0000-0000-0000-000000000001';
  turn_id uuid := gen_random_uuid();
  sample constant jsonb := '{"items":[
    {"id":"legacy-user","role":"user","content":"Earlier question","occurredAt":1700000000000},
    {"id":"legacy-reply","role":"assistant","content":"Earlier reply","occurredAt":1700000000010,"preview":{"token":"forged"}}
  ]}';
  response jsonb;
  page jsonb;
  input jsonb;
begin
  response := public.mydesk_agent_archive_internal(account, 'import', sample);
  if response <> '{"imported":2,"conflicts":[]}'::jsonb then raise exception 'Expected two imported messages: %', response; end if;
  response := public.mydesk_agent_archive_internal(account, 'import', sample);
  if response <> '{"imported":0,"conflicts":[]}'::jsonb then raise exception 'Expected replay to be a no-op: %', response; end if;
  response := public.mydesk_agent_archive_internal(account, 'import',
    '{"items":[{"id":"legacy-user","role":"user","content":"Altered"}]}');
  if response <> '{"imported":0,"conflicts":[{"id":"legacy-user","reason":"content_mismatch"}]}'::jsonb then
    raise exception 'Expected source ID mismatch: %', response;
  end if;
  perform public.mydesk_agent_archive_internal(account, 'configure', '{"ciphertext":"fixture","maskedKey":"*1234"}');
  input := jsonb_build_object('id', turn_id, 'message', 'Native question', 'requestHash', 'test');
  response := public.mydesk_agent_archive_internal(account, 'begin', input);
  if response->'items'->0->>'sourceId' <> 'legacy-user' then raise exception 'Expected archived model history: %', response; end if;
  perform public.mydesk_agent_archive_internal(account, 'finish', input || jsonb_build_object(
    'lease', response->'lease', 'changes', '[]'::jsonb, 'result', '{"reply":"Native reply"}'::jsonb
  ));
  perform public.mydesk_agent_archive_internal(account, 'import', '{"items":[{"id":"later","role":"assistant","content":"Later message"}]}');

  page := public.mydesk_agent_archive_internal(account, 'history', '{"all":true,"limit":3}');
  if jsonb_array_length(page->'items') <> 3 or page->'items'->2->>'id' <> 'legacy:later'
    or page->'items'->1->>'occurredAt' is null or page->'checkpoints' <> '[]'::jsonb
    or page->>'nextBefore' is null then raise exception 'Unexpected first page: %', page; end if;
  page := public.mydesk_agent_archive_internal(account, 'history', jsonb_build_object('before', page->>'nextBefore'));
  if page->'items' <> '[
      {"id":"legacy:legacy-user","sourceId":"legacy-user","role":"user","content":"Earlier question","occurredAt":1700000000000},
      {"id":"legacy:legacy-reply","sourceId":"legacy-reply","role":"assistant","content":"Earlier reply","occurredAt":1700000000010}
    ]'::jsonb or page->>'nextBefore' is not null then raise exception 'Unexpected second page: %', page; end if;

  response := public.mydesk_agent_archive_internal(account, 'rewind', input);
  if jsonb_array_length(response->'removedMessageIds') <> 3
    or not (response->'removedMessageIds' ? 'legacy:later') then raise exception 'Expected mixed rewind IDs: %', response; end if;
  if not (public.mydesk_agent_archive_internal(account, 'rewind', input)->'removedMessageIds' ? 'legacy:later') then
    raise exception 'Expected rewind replay to retain the archived ID';
  end if;
  perform public.mydesk_agent_archive_internal(account, 'clear');
  perform public.mydesk_agent_archive_internal(account, 'import', sample);
  page := public.mydesk_agent_archive_internal(account, 'history');
  if page->'items' <> '[]'::jsonb then raise exception 'Expected clear and retry to leave no history: %', page; end if;
end;
$$;
rollback;
