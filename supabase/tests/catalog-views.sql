begin;

insert into auth.users(id) values
  ('36000000-0000-0000-0000-000000000001'),
  ('36000000-0000-0000-0000-000000000002');

set local role authenticated;
select set_config('request.jwt.claim.sub', '36000000-0000-0000-0000-000000000001', true);

do $$
declare
  source constant jsonb := '[{"id":"p1","name":"项目一","description":"说明","category":"测试","path":"local-only","command":"private-command"}]';
  saved jsonb;
begin
  perform public.mydesk_apply(gen_random_uuid(), '[{"kind":"module","op":"put","id":"tasks","expected_version":0,"data":{"metadata":{"name":"任务清单"}}}]');
  if public.mydesk_module_history() #>> '{0,name}' is distinct from '任务清单' then
    raise exception 'Expected account module history';
  end if;
  saved := public.mydesk_project_list(source);
  if saved->'items' <> '[{"id":"p1","name":"项目一","description":"说明","category":"测试"}]'::jsonb then
    raise exception 'Project projection leaked private fields or lost visible values';
  end if;
  if public.mydesk_project_list(source) is distinct from saved or public.mydesk_snapshot()->>'revision' <> '2' then
    raise exception 'Expected repeated sync to preserve the timestamp and revision';
  end if;
  begin
    perform public.mydesk_project_list(source || source);
    raise exception 'Duplicate project should have been rejected';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform items from mydesk_catalog.project_lists;
    raise exception 'Direct project table access should have been denied';
  exception when insufficient_privilege then null;
  end;
end;
$$;

select set_config('request.jwt.claim.sub', '36000000-0000-0000-0000-000000000002', true);
do $$
begin
  if public.mydesk_module_history() <> '[]'::jsonb or public.mydesk_project_list()->'items' <> '[]'::jsonb then
    raise exception 'Different account can see private catalog data';
  end if;
end;
$$;

set local role anon;
do $$
begin
  begin
    perform public.mydesk_project_list();
    raise exception 'Anonymous catalog access should have been denied';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.mydesk_module_history();
    raise exception 'Anonymous history access should have been denied';
  exception when insufficient_privilege then null;
  end;
end;
$$;

rollback;
select true as catalog_isolation_and_idempotency_passed;
