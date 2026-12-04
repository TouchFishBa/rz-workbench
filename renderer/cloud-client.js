'use strict';

;(function (root) {
  const CONNECTION = 'mydesk.cloud.connection';
  const SESSION = 'mydesk.cloud.session';
  const AUTH_ERRORS = {
    invalid_credentials: '邮箱或密码不正确',
    email_not_confirmed: '请先验证注册邮箱，再登录',
    email_address_invalid: '请输入有效的邮箱地址',
    email_address_not_authorized: '云端发信服务尚未开放给此邮箱',
    email_exists: '该邮箱已注册，请登录或找回密码',
    user_already_exists: '该邮箱已注册，请登录或找回密码',
    otp_disabled: '该邮箱暂时无法使用验证码登录，请确认已注册或使用密码登录',
    otp_expired: '验证码或邮件链接无效或已过期，请重新获取',
    over_email_send_rate_limit: '邮件发送太频繁，请稍后重试',
    over_request_rate_limit: '操作太频繁，请稍后重试',
    same_password: '新密码需要与当前密码不同',
    weak_password: '密码不符合要求，请使用更强的密码',
    signup_disabled: '当前暂停注册，请稍后重试',
    session_expired: '登录已失效，请重新登录',
    session_not_found: '登录已失效，请重新登录',
    refresh_token_not_found: '登录已失效，请重新登录',
  };
  const LEGACY_AUTH_ERRORS = {
    'Invalid login credentials': 'invalid_credentials',
    'Email not confirmed': 'email_not_confirmed',
    'Token has expired or is invalid': 'otp_expired',
  };

  function cloudError(message, code, status = 0) {
    return Object.assign(new Error(message), { code, status });
  }

  function connection(url, key) {
    const origin = new URL(String(url ?? '').trim());
    if (origin.protocol !== 'https:' || !/^[a-z0-9-]+\.supabase\.co$/.test(origin.hostname) ||
        origin.port || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
      throw cloudError('请输入 Supabase 项目的 HTTPS 地址', 'INVALID_CONFIG');
    }
    const value = String(key ?? '').trim();
    let publicKey = /^sb_publishable_[\w-]+$/.test(value);
    if (!publicKey && /^eyJ[\w.-]+\.[\w-]+$/.test(value)) {
      try {
        const claims = JSON.parse(atob(value.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')));
        publicKey = claims.role === 'anon';
      } catch { /* Invalid keys fail below. */ }
    }
    if (!publicKey) throw cloudError('请输入 Supabase publishable 或 anon 公钥', 'INVALID_CONFIG');
    return { url: origin.origin, key: value };
  }

  function validSession(session) {
    return !!(session?.user?.id && session?.access_token && session?.refresh_token);
  }

  class CloudClient {
    constructor(env = root) {
      this.env = env;
      this.desktop = !!env.workbench;
      this.hosted = env.MYDESK_CLOUD_CONFIG?.hosted === true;
      this.mode = this.hosted ? 'cloud' : 'local';
      this.desktopModeChosen = false;
      this.session = null;
      this.project = null;
      this.epoch = 0;
      this.listeners = new Set();
      this.revisions = new Set();
    }

    get available() { return !!this.project; }
    get hasSession() { return validSession(this.session); }
    get needsDesktopEntry() { return this.desktop && (!this.desktopModeChosen || (this.mode === 'cloud' && !this.hasSession)); }
    get user() { return this.session?.user || null; }
    get config() { return this.project && { ...this.project }; }

    read(key) {
      try { return this.env.localStorage?.getItem(key) ?? null; } catch { return null; }
    }

    write(key, value) {
      try {
        if (value === null) this.env.localStorage?.removeItem(key);
        else this.env.localStorage?.setItem(key, value);
      } catch { /* A browser with disabled storage can use this session in memory. */ }
    }

    async init() {
      if (this.desktop) {
        try {
          const result = await this.env.workbench.invoke('cloud.mode.get');
          if (result?.ok && (result.data === 'cloud' || result.data === 'local')) {
            this.mode = result.data;
            this.desktopModeChosen = true;
          }
        } catch { /* Leave the initial choice available. */ }
      }
      const settings = this.env.MYDESK_CLOUD_CONFIG || {};
      try {
        if (settings.url && settings.key) this.project = connection(settings.url, settings.key);
      } catch { /* A bad or unavailable configuration stays on the account screen. */ }
      if (this.desktop) {
        try {
          const saved = JSON.parse(this.read(CONNECTION));
          if (saved) {
            const previous = connection(saved.url, saved.key);
            if (this.project && previous.url === settings.replaceDesktopConnectionFrom && this.project.url !== previous.url) {
              this.write(CONNECTION, null);
            } else this.project = previous;
          }
        } catch { /* An invalid override falls back to the bundled project. */ }
      }
      if (!this.project) return;
      try {
        const stored = this.desktop ? (await this.env.workbench.invoke('cloud.session.get')).data : JSON.parse(this.read(SESSION));
        if (stored?.url === this.project.url && validSession(stored.session)) {
          this.session = stored.session;
          if (this.mode === 'cloud') await this.token();
        }
      } catch { /* Transient connection failures remain retryable. */ }
      if (this.mode === 'cloud') this.watch();
    }

    subscribeSession(callback) {
      this.listeners.add(callback);
      return () => this.listeners.delete(callback);
    }

    subscribeRevision(callback) {
      this.revisions.add(callback);
      return () => this.revisions.delete(callback);
    }

    notify() {
      for (const callback of this.listeners) callback();
    }

    async storeSession(session) {
      const record = session ? { url: this.project.url, session } : null;
      if (this.desktop) {
        try { await this.env.workbench.invoke('cloud.session.set', record); }
        catch { /* The current session stays available in memory. */ }
      } else this.write(SESSION, record && JSON.stringify(record));
    }

    async setSession(value) {
      this.session = validSession(value) ? value : null;
      const epoch = ++this.epoch;
      await this.storeSession(this.session);
      if (this.epoch === epoch) {
        this.watch();
        this.notify();
      }
    }

    async setMode(mode) {
      if (mode !== 'cloud' && !(mode === 'local' && this.desktop)) throw cloudError('此设备不支持该模式', 'INVALID_MODE');
      if (this.desktop) {
        const saved = await this.env.workbench.invoke('cloud.mode.set', mode);
        if (!saved?.ok) throw cloudError(saved?.error?.message || '无法保存使用模式，请重试。', 'MODE_SAVE_FAILED');
        this.desktopModeChosen = true;
      }
      this.mode = mode;
      this.watch();
      this.notify();
    }

    async setCloudConnection(url, key) {
      if (!this.desktop) throw cloudError('手机网页使用已部署的云端项目', 'FORBIDDEN');
      const next = connection(url, key);
      if (next.url === this.project?.url && next.key === this.project.key) return;
      await this.setSession(null);
      this.project = next;
      this.write(CONNECTION, JSON.stringify(next));
      this.notify();
    }

    async request(path, { body, token, method = body === undefined ? 'GET' : 'POST', headers = {}, raw = false, onProgress } = {}) {
      if (!this.project) throw cloudError('尚未配置 Supabase 项目', 'INVALID_CONFIG');
      let response;
      try {
        response = await this.env.fetch(this.project.url + path, {
          method, headers: {
            apikey: this.project.key, ...(token ? { Authorization: 'Bearer ' + token } : {}),
            ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}), ...headers,
          },
          body: body === undefined || raw ? body : JSON.stringify(body),
          signal: AbortSignal.timeout(path.startsWith('/functions/') ? 110000 : 25000), redirect: 'error',
        });
      } catch (err) {
        throw cloudError(err.name === 'TimeoutError' ? '云端响应超时，请核对后重试' : '无法连接云端，请检查网络后重试', 'NETWORK_ERROR');
      }
      if (response.ok && onProgress && response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
        const reader = response.body.getReader(), decoder = new TextDecoder();
        let pending = '';
        try {
          for (;;) {
            const { value, done } = await reader.read();
            pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
            const parts = pending.split('\n');
            pending = done ? '' : parts.pop();
            for (const line of parts) {
              if (!line.startsWith('data:')) continue;
              const event = JSON.parse(line.slice(5).trim());
              if (event.requestId !== body.requestId) continue;
              if (event.phase === 'done') return event.result;
              if (event.phase === 'error') throw cloudError(event.error, event.code, event.status);
              onProgress(event);
            }
            if (done) throw cloudError('云端回复流已中断，请重试。', 'STREAM_INTERRUPTED');
          }
        } catch (err) {
          if (err.code && !(err instanceof DOMException)) throw err;
          throw cloudError('云端回复流已中断，请重试。', 'STREAM_INTERRUPTED');
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = result?.message || result?.msg || result?.error_description ||
          (typeof result?.error === 'string' ? result.error : '');
        const fallbackCode = response.status === 401 ? 'UNAUTHORIZED' : 'CLOUD_ERROR';
        if (path.startsWith('/auth/v1/')) {
          const code = result?.error_code || LEGACY_AUTH_ERRORS[detail] || result?.code || fallbackCode;
          let fallback = '账号操作失败，请稍后重试';
          if (response.status === 429) fallback = '操作太频繁，请稍后重试';
          else if (/^Error sending\b.*\bemail\b/i.test(detail)) fallback = '邮件发送失败，请稍后重试';
          throw cloudError(Object.hasOwn(AUTH_ERRORS, code) ? AUTH_ERRORS[code] : fallback, code, response.status);
        }
        const code = result?.code || result?.error_code || fallbackCode;
        const message = code === '40001' ? '云端数据已发生变化，请刷新后重新提交' : detail || '云端请求失败';
        throw cloudError(message, code, response.status);
      }
      return result;
    }

    async token() {
      if (!this.hasSession) throw cloudError('请先登录云端账号', 'UNAUTHORIZED');
      if (Number(this.session.expires_at) * 1000 > Date.now() + 45000) return this.session.access_token;
      if (this.refreshing) return this.refreshing;
      const epoch = this.epoch;
      const refresh = (async () => {
        try {
          const result = await this.request('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: this.session.refresh_token } });
          if (epoch !== this.epoch) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
          if (!validSession(result)) throw cloudError('登录已失效，请重新登录', 'UNAUTHORIZED');
          this.session = result;
          await this.storeSession(result);
          if (epoch !== this.epoch) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
          if (this.socket?.readyState === 1) this.socket.send(JSON.stringify({
            topic: 'realtime:mydesk', event: 'access_token', payload: { access_token: result.access_token }, ref: 'token',
          }));
          return result.access_token;
        } catch (err) {
          if (epoch === this.epoch && (err.status === 400 || err.status === 401)) await this.setSession(null);
          throw err;
        }
      })();
      this.refreshing = refresh;
      try { return await refresh; } finally { if (this.refreshing === refresh) this.refreshing = null; }
    }

    async authenticated(path, options) {
      const epoch = this.epoch;
      const token = await this.token();
      if (epoch !== this.epoch) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
      const value = await this.request(path, { ...options, token, onProgress: options?.onProgress && (event => {
        if (epoch !== this.epoch) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
        options.onProgress(event);
      }) });
      if (epoch !== this.epoch) throw cloudError('登录会话已变更，请重试', 'SESSION_CHANGED');
      return value;
    }

    async signIn(email, password) {
      const session = await this.request('/auth/v1/token?grant_type=password', { body: { email, password } });
      await this.setSession(session);
    }

    async signUp(email, password) {
      const response = await this.request('/auth/v1/signup', { body: { email, password } });
      if (validSession(response)) await this.setSession(response);
    }

    requestLoginCode(email) {
      return this.request('/auth/v1/otp', { body: { email, create_user: false } });
    }

    resendSignupCode(email) {
      return this.request('/auth/v1/resend', { body: { email, type: 'signup' } });
    }

    async verifyEmail(email, token) {
      const session = await this.request('/auth/v1/verify', { body: { email, token, type: 'email' } });
      await this.setSession(session);
    }

    requestReset(email) {
      return this.request('/auth/v1/recover', { body: { email } });
    }

    async recover(tokenHash, password) {
      // A recovery session is used only for the password change.
      const result = await this.request('/auth/v1/verify', { body: { token_hash: tokenHash, type: 'recovery' } });
      await this.request('/auth/v1/user', { body: { password }, method: 'PUT', token: result.access_token });
      if (this.hasSession) await this.signOut();
    }

    async signOut() {
      const access = this.session?.access_token;
      await this.setSession(null);
      if (access) await this.request('/auth/v1/logout?scope=local', { method: 'POST', token: access }).catch(() => {});
    }

    rpc(name, body = {}) { return this.authenticated('/rest/v1/rpc/' + name, { body }); }
    assistant(body, onProgress) { return this.authenticated('/functions/v1/mydesk-agent', { body, onProgress }); }

    watch() {
      const previous = this.socket;
      this.socket = null;
      previous?.close();
      this.refreshing = this.hasSession ? this.refreshing : null;
      if (this.retry) this.env.clearTimeout(this.retry);
      if (this.heartbeat) this.env.clearInterval(this.heartbeat);
      if (this.mode !== 'cloud' || !this.hasSession || !this.env.WebSocket) return;
      const owner = this.user.id;
      const url = new URL('/realtime/v1/websocket', this.project.url);
      url.protocol = 'wss:';
      url.searchParams.set('apikey', this.project.key);
      url.searchParams.set('vsn', '1.0.0');
      const socket = new this.env.WebSocket(url);
      this.socket = socket;
      let ref = 0;
      const send = (topic, event, payload) => socket.send(JSON.stringify({ topic, event, payload, ref: String(++ref) }));
      socket.addEventListener('open', async () => {
        try {
          const token = await this.token();
          if (socket !== this.socket || socket.readyState !== 1) return;
          send('realtime:mydesk', 'phx_join', { access_token: token, config: {
            broadcast: { self: false, ack: false }, presence: { key: '' },
            postgres_changes: ['INSERT', 'UPDATE'].map(event => ({ event, schema: 'public', table: 'mydesk_revisions', filter: 'user_id=eq.' + owner })),
          } });
          this.heartbeat = this.env.setInterval(() => {
            if (socket.readyState === 1) {
              send('phoenix', 'heartbeat', {});
              this.token().catch(() => {});
            }
          }, 25000);
        } catch { socket.close(); }
      });
      socket.addEventListener('message', (event) => {
        if (socket !== this.socket) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.event === 'postgres_changes' || (message.topic === 'realtime:mydesk' && message.event === 'phx_reply' && message.payload?.status === 'ok')) {
          for (const callback of this.revisions) callback();
        }
      });
      socket.addEventListener('close', () => {
        if (socket !== this.socket) return;
        if (this.heartbeat) this.env.clearInterval(this.heartbeat);
        this.retry = this.env.setTimeout(() => this.watch(), 6000);
      });
    }
  }

  if (typeof module === 'object' && module.exports) module.exports = { CloudClient, cloudError, connection };
  else root.MyDeskCloud = { CloudClient, cloudError, connection };
})(typeof globalThis !== 'undefined' ? globalThis : this);
