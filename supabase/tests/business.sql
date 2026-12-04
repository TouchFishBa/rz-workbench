-- Run with psql against a disposable migrated database.
begin;

insert into auth.users(id) values
  ('11000000-0000-0000-0000-000000000001'),
  ('11000000-0000-0000-0000-000000000002');

-- Exercise the business contract independently of the assistant lifecycle.
create or replace function mydesk_private.mydesk_assert_active_turn(p_turn_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_turn_id <> '22000000-0000-0000-0000-000000000001'::uuid then
    raise exception 'Invalid testing turn' using errcode = '42501';
  end if;
end;
$$;

select set_config('request.jwt.claim.sub', '11000000-0000-0000-0000-000000000001', true);

set local role authenticated;
insert into storage.objects (bucket_id, name)
values ('mydesk-media', '11000000-0000-0000-0000-000000000001/chat/fixture.txt');

do $$
declare
  request_id constant uuid := '33000000-0000-0000-0000-000000000001';
  seed constant jsonb := '[
    {"kind":"module","op":"put","id":"legacy/工作","expected_version":0,"data":{"name":"Tasks"}},
    {"kind":"record","op":"put","module_id":"legacy/工作","id":"r1","expected_version":0,"data":{"title":"Review"}}
  ]';
  result jsonb;
begin
  if public.mydesk_snapshot() <> '{"revision":0,"modules":[],"records":[]}'::jsonb then
    raise exception 'Expected an empty initial snapshot';
  end if;
  result := public.mydesk_apply(request_id, seed);
  if result ->> 'revision' <> '1' or result #>> '{applied,1,version}' <> '1' then
    raise exception 'Expected both objects to share revision 1';
  end if;
  if public.mydesk_apply(request_id, seed) <> result then
    raise exception 'Expected an exact replay';
  end if;
  begin
    perform public.mydesk_apply(request_id, seed - 1);
    raise exception 'Expected request ID reuse rejection';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.mydesk_apply(gen_random_uuid(), '[
      {"kind":"record","op":"put","module_id":"legacy/工作","id":"r2","expected_version":0,"data":{}},
      {"kind":"record","op":"delete","module_id":"legacy/工作","id":"r1","expected_version":9}
    ]');
    raise exception 'Expected a conflict';
  exception when serialization_failure then null;
  end;
  if public.mydesk_snapshot('legacy/工作') #>> '{records,0,data,title}' <> 'Review' or
     jsonb_array_length(public.mydesk_snapshot() -> 'records') <> 1 or
     public.mydesk_snapshot('other') -> 'records' <> '[]'::jsonb then
    raise exception 'Expected unchanged records and proper module filtering';
  end if;
  if has_schema_privilege(current_user, 'mydesk_private', 'USAGE') or exists (
    select 1 from pg_proc
    where pronamespace = 'mydesk_private'::regnamespace and proname = 'mydesk_rewind_business'
      and has_function_privilege(current_user, oid, 'EXECUTE')
  ) then
    raise exception 'Private rewind should be inaccessible from authenticated';
  end if;
end;
$$;

select set_config('request.jwt.claim.sub', '11000000-0000-0000-0000-000000000002', true);
do $$
begin
  if public.mydesk_snapshot() <> '{"revision":0,"modules":[],"records":[]}'::jsonb or
     exists (select 1 from public.mydesk_revisions) or
     exists (select 1 from storage.objects where bucket_id = 'mydesk-media' and
       name = '11000000-0000-0000-0000-000000000001/chat/fixture.txt') then
    raise exception 'The second user can see the first user''s data';
  end if;
  begin
    insert into storage.objects (bucket_id, name)
      values ('mydesk-media', '11000000-0000-0000-0000-000000000001/chat/other.txt');
    raise exception 'Expected a cross-account upload rejection';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;

select set_config('request.jwt.claim.sub', '11000000-0000-0000-0000-000000000001', true);
do $$
declare
  turn_id constant uuid := '22000000-0000-0000-0000-000000000001';
  result jsonb;
begin
  perform public.mydesk_apply(gen_random_uuid(), '[
    {"kind":"module","op":"delete","id":"legacy/工作","expected_version":1}
  ]', turn_id);
  if public.mydesk_snapshot() <> '{"revision":2,"modules":[],"records":[]}'::jsonb then
    raise exception 'Expected module deletion to remove child records';
  end if;
  if mydesk_private.mydesk_rewind_business(array[turn_id]) <> 3 then
    raise exception 'Expected module rewind to advance revision';
  end if;
  result := public.mydesk_snapshot();
  if result #>> '{modules,0,version}' <> '3' or result #>> '{records,0,version}' <> '3'
     or result #>> '{records,0,data,title}' <> 'Review' then
    raise exception 'Expected restored records with new versions';
  end if;
  if mydesk_private.mydesk_rewind_business(array[turn_id]) <> 3 then
    raise exception 'Expected a second rewind to leave revision unchanged';
  end if;

  begin
    perform public.mydesk_apply(gen_random_uuid(), '[
      {"kind":"record","op":"put","module_id":"legacy/工作","id":"r1","expected_version":3,"expected_module_version":1,"data":{}}
    ]', turn_id);
    raise exception 'Expected the stale module version to reject the change';
  exception when serialization_failure then null;
  end;
  perform public.mydesk_apply(gen_random_uuid(), '[
    {"kind":"record","op":"put","module_id":"legacy/工作","id":"r1","expected_version":3,"expected_module_version":3,"data":{"title":"Agent"}},
    {"kind":"record","op":"put","module_id":"legacy/工作","id":"r2","expected_version":0,"data":{}}
  ]', turn_id);
  perform public.mydesk_apply(gen_random_uuid(), '[
    {"kind":"record","op":"put","module_id":"legacy/工作","id":"r1","expected_version":4,"data":{"title":"Manual"}}
  ]');
  begin
    perform mydesk_private.mydesk_rewind_business(array[turn_id]);
    raise exception 'Expected rewind conflict';
  exception when serialization_failure then null;
  end;
  if public.mydesk_snapshot() #>> '{records,0,data,title}' <> 'Manual' or
     jsonb_array_length(public.mydesk_snapshot() -> 'records') <> 2 then
    raise exception 'Expected a conflicting rewind to be atomic';
  end if;
end;
$$;

rollback;
