'use strict';

function publicConfig(env, hosted = true) {
  let url;
  try { url = new URL((env.MYDESK_SUPABASE_URL || '').trim()); }
  catch { throw new Error('MYDESK_SUPABASE_URL must be the HTTPS origin of a Supabase project.'); }
  if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname)
      || url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('MYDESK_SUPABASE_URL must be the HTTPS origin of a Supabase project.');
  }
  const key = (env.MYDESK_SUPABASE_PUBLISHABLE_KEY || '').trim();
  let publishable = /^sb_publishable_[\w-]+$/.test(key);
  if (!publishable && /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) {
    try {
      const claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString());
      publishable = claims.role === 'anon';
    } catch { /* Unparseable keys fail below. */ }
  }
  if (!publishable) throw new Error('MYDESK_SUPABASE_PUBLISHABLE_KEY must be a publishable key or legacy anon key.');
  return { hosted, url: url.origin, key };
}

module.exports = { publicConfig };
