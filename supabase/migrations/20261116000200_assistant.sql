create table mydesk_private.agent_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  mode text not null default 'confirm' check (mode in ('confirm', 'auto'))
);

create table mydesk_private.agent_model_keys (
  user_id uuid primary key references auth.users(id) on delete cascade,
  ciphertext text not null,
  masked_key text not null
);

create table mydesk_private.agent_turns (
  user_id uuid not null references auth.users(id) on delete cascade,
  id uuid not null,
  ordinal bigint generated always as identity,
  request_hash text not null,
  user_message_id uuid not null default gen_random_uuid(),
  write_request_id uuid not null default gen_random_uuid(),
  reply_message_id uuid not null default gen_random_uuid(),
  action_message_id uuid not null default gen_random_uuid(),
  message text,
  auto_allowed boolean not null default false,
  status text not null check (status in ('running','failed','pending','complete','cancelled','removed')),
  lease uuid,
  lease_until timestamptz,
  result jsonb,
  changes jsonb,
  action_result jsonb,
  rewind_result jsonb,
  primary key (user_id, id)
);
create index agent_turns_user_ordinal on mydesk_private.agent_turns(user_id, ordinal desc);

alter table mydesk_private.agent_preferences enable row level security;
alter table mydesk_private.agent_model_keys enable row level security;
alter table mydesk_private.agent_turns enable row level security;
revoke all on mydesk_private.agent_preferences, mydesk_private.agent_model_keys, mydesk_private.agent_turns
  from public, anon, authenticated, service_role;

create or replace function mydesk_private.mydesk_assert_active_turn(p_turn_id uuid)
returns void language plpgsql set search_path = ''
as $$
begin
  if current_setting('role', true) is distinct from 'service_role'
    or not exists (
      select 1 from mydesk_private.agent_turns
        where user_id = auth.uid() and id = p_turn_id and status = 'running'
    )
  then
    raise exception 'agent_invalid_turn' using errcode = '42501';
  end if;
end;
$$;

create function public.mydesk_agent_internal(p_user_id uuid, p_action text, p_input jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  v_turn mydesk_private.agent_turns%rowtype;
  v_turn_id uuid := (p_input->>'id')::uuid;
  v_mode text;
  v_mask text;
  v_key text;
  v_result jsonb;
  v_changes jsonb;
  v_action_result jsonb;
  v_turn_ids uuid[];
  v_removed_ids uuid[];
  v_revision bigint;
begin
  if p_user_id is null or current_setting('role', true) is distinct from 'service_role' then
    raise exception 'agent_unauthorized' using errcode = '42501';
  end if;
  -- Business functions derive ownership from the verified user's JWT subject.
  perform set_config('request.jwt.claim.sub', p_user_id::text, true);
  -- Serialize all chat mutations before taking the business revision lock.
  perform pg_advisory_xact_lock(hashtextextended('mydesk/agent/' || p_user_id::text, 0));

  if p_action = 'configure' then
    if p_input ? 'mode' then
      insert into mydesk_private.agent_preferences(user_id, mode) values (p_user_id, p_input->>'mode')
        on conflict (user_id) do update set mode = excluded.mode;
    end if;
    if p_input->>'remove' = 'true' then
      delete from mydesk_private.agent_model_keys where user_id = p_user_id;
    elsif p_input ? 'ciphertext' then
      insert into mydesk_private.agent_model_keys(user_id, ciphertext, masked_key)
        values (p_user_id, p_input->>'ciphertext', p_input->>'maskedKey')
        on conflict (user_id) do update set ciphertext = excluded.ciphertext, masked_key = excluded.masked_key;
    end if;
    insert into public.mydesk_revisions(user_id, revision) values (p_user_id, 1)
      on conflict (user_id) do update set revision = mydesk_revisions.revision + 1;
  end if;

  select coalesce(
    (select mode from mydesk_private.agent_preferences where user_id = p_user_id), 'confirm'
  ) into v_mode;
  if p_action in ('config', 'configure', 'key', 'begin') then
    select ciphertext, masked_key into v_key, v_mask from mydesk_private.agent_model_keys where user_id = p_user_id;
  end if;
  if p_action in ('config', 'configure') then
    return jsonb_build_object('configured', v_mask is not null, 'maskedKey', v_mask, 'mode', v_mode, 'model', 'deepseek-flash');
  elsif p_action = 'key' then
    return jsonb_build_object('ciphertext', v_key);
  end if;

  if p_action in ('history', 'begin') then
    with turns as (
      select * from mydesk_private.agent_turns where user_id = p_user_id and status in ('pending','complete','cancelled')
        order by ordinal desc limit 120
    ), messages as (
      select user_message_id as id, 'user' as role, message as content, null::jsonb as preview, ordinal, 1 as sequence from turns
      union all
      select reply_message_id, 'assistant', result->>'reply', case when status = 'pending' then result->'preview' end, ordinal, 2 from turns
      union all
      select action_message_id, 'assistant', action_result->>'reply', null, ordinal, 3
        from turns where action_result->>'reply' is not null
    )
    select jsonb_build_object(
      'items', coalesce((
        select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', id, 'role', role, 'content', content, 'preview', preview)) order by ordinal, sequence)
        from (select * from messages order by ordinal desc, sequence desc limit
          greatest(1, least(coalesce((p_input->>'limit')::int, 60), 240))) limited
      ), '[]'::jsonb),
      'checkpoints', coalesce((
        select jsonb_agg(jsonb_build_object('id', id, 'messageId', user_message_id) order by ordinal) from turns
      ), '[]'::jsonb)
    ) into v_result;
    if p_action = 'history' then return v_result; end if;
  end if;

  if p_action = 'clear' then
    update mydesk_private.agent_turns set
      status = 'removed', message = null, result = null, changes = null, action_result = null,
      rewind_result = null, lease = null, lease_until = null
      where user_id = p_user_id and (status <> 'removed' or rewind_result is not null);
    if found then
      insert into public.mydesk_revisions(user_id, revision) values (p_user_id, 1)
        on conflict (user_id) do update set revision = mydesk_revisions.revision + 1;
    end if;
    return jsonb_build_object('ok', true);
  end if;

  select * into v_turn from mydesk_private.agent_turns where user_id = p_user_id and id = v_turn_id;
  if p_action = 'begin' then
    if v_turn.id is not null then
      if v_turn.request_hash is distinct from p_input->>'requestHash' then
        raise exception 'agent_request_conflict';
      end if;
      if v_turn.status = 'removed' then raise exception 'agent_turn_removed'; end if;
      if v_turn.status in ('pending', 'complete', 'cancelled') then
        return jsonb_build_object('cached', case when v_turn.status = 'pending' then v_turn.result
          else v_turn.result || jsonb_build_object('preview', null, 'needsConfirm', false) end);
      end if;
    end if;
    if v_key is null then raise exception 'agent_key_required'; end if;
    if exists (select 1 from mydesk_private.agent_turns where user_id = p_user_id
      and status = 'running' and lease_until > now()) then
      raise exception 'agent_turn_busy';
    end if;
    update mydesk_private.agent_turns set status = 'failed', lease = null, lease_until = null
      where user_id = p_user_id and status = 'running';
    if v_turn.id is not null and exists (
      select 1 from mydesk_private.agent_turns where user_id = p_user_id and ordinal > v_turn.ordinal and status <> 'removed'
    ) then raise exception 'agent_request_stale'; end if;
    insert into mydesk_private.agent_turns(user_id, id, request_hash, message, auto_allowed, status, lease, lease_until)
      values (p_user_id, v_turn_id, p_input->>'requestHash', p_input->>'message', v_mode = 'auto', 'running', gen_random_uuid(), now() + interval '110 seconds')
      on conflict (user_id, id) do update set status = 'running', auto_allowed = excluded.auto_allowed,
        lease = excluded.lease, lease_until = excluded.lease_until
      returning * into v_turn;
    return v_result || jsonb_build_object('ciphertext', v_key, 'lease', v_turn.lease,
      'userMsgId', v_turn.user_message_id, 'replyMsgId', v_turn.reply_message_id);
  end if;

  if v_turn.id is null then raise exception 'agent_unknown_turn'; end if;
  if p_action = 'rewind' and v_turn.rewind_result is not null then return v_turn.rewind_result; end if;
  if v_turn.status = 'removed' then raise exception 'agent_turn_removed'; end if;

  if p_action in ('finish', 'fail') then
    if v_turn.lease is distinct from (p_input->>'lease')::uuid or v_turn.status <> 'running' or v_turn.lease_until <= now() then
      raise exception 'agent_expired_turn';
    end if;
    if p_action = 'fail' then
      update mydesk_private.agent_turns set status = 'failed', lease = null, lease_until = null
        where user_id = p_user_id and id = v_turn_id;
      return jsonb_build_object('ok', true);
    end if;
    v_result := p_input->'result';
    v_changes := p_input->'changes';
    if jsonb_array_length(v_changes) > 0 and v_turn.auto_allowed and v_mode = 'auto' then
      perform public.mydesk_apply(v_turn.write_request_id, v_changes, v_turn_id);
      v_result := v_result || jsonb_build_object('preview', null, 'needsConfirm', false, 'autoApplied', true,
        'autoAppliedCount', jsonb_array_length(v_changes), 'reply', v_result->>'reply' || E'\n\n已写入云端工作台。');
      v_changes := '[]'::jsonb;
    end if;
    update mydesk_private.agent_turns set
      status = case when jsonb_array_length(v_changes) > 0 then 'pending' else 'complete' end,
      result = v_result, changes = v_changes, lease = null, lease_until = null
      where user_id = p_user_id and id = v_turn_id;
  elsif p_action in ('confirm', 'cancel') then
    if v_turn.action_result is not null then
      if v_turn.action_result->>'action' is distinct from p_action then raise exception 'agent_turn_resolved'; end if;
      return v_turn.action_result;
    end if;
    if v_turn.status <> 'pending' then raise exception 'agent_no_pending_change'; end if;
    if p_action = 'confirm' then
      update mydesk_private.agent_turns set status = 'running' where user_id = p_user_id and id = v_turn_id;
      perform public.mydesk_apply(v_turn.write_request_id, v_turn.changes, v_turn_id);
      v_action_result := jsonb_build_object('ok', true, 'reply', '已写入云端工作台。', 'id', v_turn.action_message_id, 'action', 'confirm');
    else
      v_action_result := jsonb_build_object('ok', true, 'action', 'cancel');
    end if;
    update mydesk_private.agent_turns set
      status = case when p_action = 'confirm' then 'complete' else 'cancelled' end,
      changes = null, action_result = v_action_result
      where user_id = p_user_id and id = v_turn_id;
    v_result := v_action_result;
  elsif p_action = 'rewind' then
    if v_turn.status in ('running', 'failed') then raise exception 'agent_unknown_turn'; end if;
    select array_agg(id order by ordinal desc) into v_turn_ids
      from mydesk_private.agent_turns where user_id = p_user_id and ordinal >= v_turn.ordinal and status <> 'removed';
    select coalesce(array_agg(message_id order by ordinal), '{}'::uuid[]) into v_removed_ids from (
      select user_message_id as message_id, ordinal from mydesk_private.agent_turns
        where user_id = p_user_id and id = any(v_turn_ids) and status in ('pending','complete','cancelled')
      union all
      select reply_message_id, ordinal from mydesk_private.agent_turns
        where user_id = p_user_id and id = any(v_turn_ids) and status in ('pending','complete','cancelled')
      union all
      select action_message_id, ordinal from mydesk_private.agent_turns
        where user_id = p_user_id and id = any(v_turn_ids) and action_result->>'reply' is not null
    ) removed;
    perform mydesk_private.mydesk_rewind_business(v_turn_ids);
    v_result := jsonb_build_object('messageId', v_turn.user_message_id, 'draft', v_turn.message, 'removedMessageIds', v_removed_ids);
    update mydesk_private.agent_turns set status = 'removed', message = null, result = null, changes = null,
      action_result = null, lease = null, lease_until = null, rewind_result = case when id = v_turn_id then v_result end
      where user_id = p_user_id and id = any(v_turn_ids);
  else
    raise exception 'agent_unknown_action';
  end if;

  insert into public.mydesk_revisions(user_id, revision) values (p_user_id, 1)
    on conflict (user_id) do update set revision = mydesk_revisions.revision + 1 returning revision into v_revision;
  return v_result || jsonb_build_object('revision', v_revision);
end;
$$;

revoke execute on function public.mydesk_agent_internal(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.mydesk_agent_internal(uuid, text, jsonb) to service_role;
