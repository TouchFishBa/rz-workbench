-- Run with psql -v ON_ERROR_STOP=1 against a disposable migrated database.
begin;

insert into auth.users(id) values ('11000000-0000-0000-0000-000000000001');
select set_config('request.jwt.claim.sub', '11000000-0000-0000-0000-000000000001', true);

do $$
declare
  account constant uuid := '11000000-0000-0000-0000-000000000001';
  confirmed_turn uuid := gen_random_uuid();
  automatic_turn uuid := gen_random_uuid();
  input jsonb;
  result jsonb;
begin
  set local role authenticated;
  begin
    perform public.mydesk_agent_internal(account, 'config');
    raise exception 'Expected service role authorization';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.mydesk_apply(gen_random_uuid(), '[
      {"kind":"module","op":"put","id":"forged","expected_version":0,"data":{}}
    ]', confirmed_turn);
    raise exception 'Expected untrusted turn rejection';
  exception when insufficient_privilege then null;
  end;

  set local role service_role;
  perform public.mydesk_agent_internal(account, 'configure',
    '{"ciphertext":"fixture","maskedKey":"*1234","mode":"confirm"}');
  input := jsonb_build_object('id', confirmed_turn, 'message', 'Add tasks', 'requestHash', 'confirm');
  result := public.mydesk_agent_internal(account, 'begin', input);
  perform public.mydesk_agent_internal(account, 'finish', input || jsonb_build_object(
    'lease', result -> 'lease',
    'result', '{"reply":"Plan","preview":{"summary":"Add tasks"}}'::jsonb,
    'changes', '[{"kind":"module","op":"put","id":"tasks","expected_version":0,"data":{"name":"Tasks"}}]'::jsonb
  ));

  set local role authenticated;
  if public.mydesk_snapshot() -> 'modules' <> '[]'::jsonb then
    raise exception 'Expected confirmation before writing';
  end if;

  set local role service_role;
  result := public.mydesk_agent_internal(account, 'confirm', input);
  if public.mydesk_agent_internal(account, 'confirm', input) ->> 'id' is distinct from result ->> 'id' then
    raise exception 'Confirm replay should reuse the previous action';
  end if;

  set local role authenticated;
  if public.mydesk_snapshot() #>> '{modules,0,id}' is distinct from 'tasks' then
    raise exception 'Expected confirmed business write';
  end if;

  set local role service_role;
  result := public.mydesk_agent_internal(account, 'rewind', input);
  if result ->> 'draft' is distinct from 'Add tasks' or
     public.mydesk_agent_internal(account, 'history') -> 'items' <> '[]'::jsonb then
    raise exception 'Expected rewind to restore draft and remove messages';
  end if;

  set local role authenticated;
  if public.mydesk_snapshot() -> 'modules' <> '[]'::jsonb then
    raise exception 'Expected rewind to undo confirmed business write';
  end if;

  set local role service_role;
  perform public.mydesk_agent_internal(account, 'configure', '{"mode":"auto"}');
  input := jsonb_build_object('id', automatic_turn, 'message', 'Set up projects', 'requestHash', 'auto');
  result := public.mydesk_agent_internal(account, 'begin', input);
  result := public.mydesk_agent_internal(account, 'finish', input || jsonb_build_object(
    'lease', result -> 'lease',
    'result', '{"reply":"Plan","preview":{"summary":"Set up projects"}}'::jsonb,
    'changes', '[
      {"kind":"module","op":"put","id":"projects","expected_version":0,"data":{"name":"Projects"}},
      {"kind":"record","op":"put","module_id":"projects","id":"r1","expected_version":0,"data":{}}
    ]'::jsonb
  ));
  if result ->> 'autoApplied' is distinct from 'true' then
    raise exception 'Expected automatic commit';
  end if;

  set local role authenticated;
  result := public.mydesk_snapshot();
  perform public.mydesk_apply(gen_random_uuid(), jsonb_build_array(jsonb_build_object(
    'kind', 'module', 'op', 'put', 'id', 'projects',
    'expected_version', result #> '{modules,0,version}', 'data', '{"name":"Manual change"}'::jsonb
  )));

  set local role service_role;
  begin
    perform public.mydesk_agent_internal(account, 'rewind', input);
    raise exception 'Expected an independent change to block rewind';
  exception when serialization_failure then null;
  end;
  if jsonb_array_length(public.mydesk_agent_internal(account, 'history') -> 'items') <> 2 then
    raise exception 'A conflicting rewind must keep the conversation';
  end if;

  set local role authenticated;
  result := public.mydesk_snapshot();
  if result #>> '{modules,0,definition,name}' is distinct from 'Manual change' or
     result #>> '{records,0,id}' is distinct from 'r1' then
    raise exception 'A conflicting rewind must keep the independent edit and every other record';
  end if;
  reset role;
end;
$$;

rollback;
