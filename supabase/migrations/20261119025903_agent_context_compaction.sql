create table mydesk_private.agent_context_checkpoints (
  user_id uuid primary key references auth.users(id) on delete cascade,
  checkpoint jsonb not null
);
alter table mydesk_private.agent_context_checkpoints enable row level security;
revoke all on mydesk_private.agent_context_checkpoints from public, anon, authenticated, service_role;

create function public.mydesk_agent_context_internal(p_user_id uuid, p_checkpoint jsonb default null,
  p_revision bigint default null, p_turn_id uuid default null, p_lease uuid default null)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  current_revision bigint;
begin
  if p_user_id is null or current_setting('role', true) is distinct from 'service_role' then
    raise exception 'agent_unauthorized' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('mydesk/agent/' || p_user_id::text, 0));
  current_revision := coalesce((select revision from public.mydesk_revisions where user_id = p_user_id), 0);
  if p_checkpoint is null then
    return jsonb_build_object('revision', current_revision,
      'checkpoint', (select checkpoint from mydesk_private.agent_context_checkpoints where user_id = p_user_id));
  end if;
  if p_revision is distinct from current_revision then
    raise exception 'agent_context_stale' using errcode = '40001';
  end if;
  if p_turn_id is not null then
    if not exists (select 1 from mydesk_private.agent_turns where user_id = p_user_id and id = p_turn_id
      and lease = p_lease and status = 'running' and lease_until > now()) then
      raise exception 'agent_context_stale' using errcode = '40001';
    end if;
  elsif exists (select 1 from mydesk_private.agent_turns where user_id = p_user_id and status = 'running' and lease_until > now()) then
    raise exception 'agent_turn_busy' using errcode = '40001';
  end if;
  if jsonb_typeof(p_checkpoint->'through') is distinct from 'string' or length(p_checkpoint->>'through') not between 1 and 264
    or jsonb_typeof(p_checkpoint->'summary') is distinct from 'string' or length(p_checkpoint->>'summary') not between 1 and 32000 then
    raise exception 'agent_context_invalid' using errcode = '22023';
  end if;
  insert into mydesk_private.agent_context_checkpoints(user_id, checkpoint)
    values (p_user_id, jsonb_build_object('through', p_checkpoint->>'through', 'summary', p_checkpoint->>'summary'))
    on conflict (user_id) do update set checkpoint = excluded.checkpoint;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.mydesk_agent_context_internal(uuid,jsonb,bigint,uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function public.mydesk_agent_context_internal(uuid,jsonb,bigint,uuid,uuid) to service_role;

create function mydesk_private.invalidate_agent_context()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  delete from mydesk_private.agent_context_checkpoints where user_id = new.user_id;
  return new;
end;
$$;
revoke all on function mydesk_private.invalidate_agent_context() from public, anon, authenticated, service_role;

create trigger agent_context_removed_turn after update of status on mydesk_private.agent_turns
  for each row when (new.status = 'removed' and old.status is distinct from new.status)
  execute function mydesk_private.invalidate_agent_context();
create trigger agent_context_removed_import after update of content on mydesk_private.agent_imported_messages
  for each row when (new.content is null and old.content is not null)
  execute function mydesk_private.invalidate_agent_context();
