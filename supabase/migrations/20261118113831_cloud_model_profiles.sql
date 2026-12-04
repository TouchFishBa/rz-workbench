create function public.mydesk_agent_model_profiles_internal(
  p_user_id uuid, p_expected text, p_ciphertext text, p_mask text
) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  saved text;
begin
  if p_user_id is null or current_setting('role', true) is distinct from 'service_role' then
    raise exception 'agent_unauthorized' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('mydesk/agent/' || p_user_id::text, 0));
  select ciphertext into saved from mydesk_private.agent_model_keys where user_id = p_user_id;
  if saved is distinct from p_expected then
    raise exception 'agent_profile_conflict' using errcode = '40001';
  end if;
  if p_ciphertext is null then
    return public.mydesk_agent_archive_internal(p_user_id, 'configure', '{"remove":true}');
  end if;
  return public.mydesk_agent_archive_internal(p_user_id, 'configure',
    jsonb_build_object('ciphertext', p_ciphertext, 'maskedKey', p_mask));
end;
$$;

revoke all on function public.mydesk_agent_model_profiles_internal(uuid,text,text,text) from public, anon, authenticated, service_role;
grant execute on function public.mydesk_agent_model_profiles_internal(uuid,text,text,text) to service_role;
