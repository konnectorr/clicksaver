// ClickSaver social function (Supabase Edge Function "social"): connects social accounts and publishes.
// Instagram first, through Meta's "Instagram API with Instagram Login".
//
// Secrets (Supabase → Edge Functions → Secrets):
//   IG_APP_ID, IG_APP_SECRET   from Meta App Dashboard → Instagram → API setup with Instagram login
//   IG_API_VERSION             optional, default v26.0
//   APP_URL                    optional, your site address; if set, sign-ins can only return there
// Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY automatically.
// Deploy with "Verify JWT" OFF: Instagram calls the callback without a Supabase sign-in; every other action checks the user itself.
// Instagram redirect URI to register: https://<project>.supabase.co/functions/v1/social/callback/instagram

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IG_SCOPES = ['instagram_business_basic', 'instagram_business_content_publish'];
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

class Fail extends Error {
  status: number; kind: string;
  constructor(status: number, message: string, kind = 'error') { super(message); this.status = status; this.kind = kind; }
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

export type Deps = {
  env: (k: string) => string | undefined;
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => string;
};

function db(deps: Deps) {
  const url = deps.env('SUPABASE_URL')!;
  const key = deps.env('SUPABASE_SERVICE_ROLE_KEY') || deps.env('SUPABASE_SECRET_KEY') || '';
  const headers: Record<string, string> = { apikey: key, 'Content-Type': 'application/json' };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await deps.fetch(`${url}${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (!r.ok) throw new Fail(500, 'The database did not answer. Try again in a moment.', 'db');
    return r;
  };
  return {
    url,
    async select(table: string, query: string) { return await (await call(`/rest/v1/${table}?${query}`)).json(); },
    async rpc(fn: string, args: unknown) {
      const r = await call(`/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
      const t = await r.text(); return t ? JSON.parse(t) : null;
    },
    async insert(table: string, row: unknown, prefer = 'return=minimal', query = '') {
      const r = await call(`/rest/v1/${table}${query}`, { method: 'POST', body: JSON.stringify(row), headers: { Prefer: prefer } });
      const t = await r.text(); return t ? JSON.parse(t) : null;
    },
    async update(table: string, query: string, patch: unknown) {
      await call(`/rest/v1/${table}?${query}`, { method: 'PATCH', body: JSON.stringify(patch), headers: { Prefer: 'return=minimal' } });
    },
    async remove(table: string, query: string) { await call(`/rest/v1/${table}?${query}`, { method: 'DELETE' }); },
    async count(table: string, query: string) {
      const r = await call(`/rest/v1/${table}?${query}&select=id`, { headers: { Prefer: 'count=exact', Range: '0-0' } });
      return Number((r.headers.get('content-range') || '').split('/')[1] || 0);
    },
    async sign(bucket: string, path: string, seconds: number) {
      const r = await call(`/storage/v1/object/sign/${bucket}/${path}`, { method: 'POST', body: JSON.stringify({ expiresIn: seconds }) });
      const d = await r.json(); const rel = d.signedURL || d.signedUrl || '';
      return rel.startsWith('http') ? rel : `${url}/storage/v1${rel.startsWith('/') ? '' : '/'}${rel}`;
    },
    async user(token: string) {
      const r = await deps.fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
      if (!r.ok) return null; const u = await r.json(); return u && u.id ? u : null;
    },
  };
}
type DB = ReturnType<typeof db>;

// ---------------------------------------------------------------- Instagram API
const igVersion = (deps: Deps) => deps.env('IG_API_VERSION') || 'v26.0';
export const igRedirectUri = (deps: Deps) => `${deps.env('SUPABASE_URL')}/functions/v1/social/callback/instagram`;

async function igCall(deps: Deps, method: string, path: string, token: string, params: Record<string, string> = {}) {
  const u = new URL(path.startsWith('http') ? path : `https://graph.instagram.com/${igVersion(deps)}/${path}`);
  const init: RequestInit = { method, headers: { Authorization: `Bearer ${token}` } };
  const all = { ...params, access_token: token };
  if (method === 'GET') Object.entries(all).forEach(([k, v]) => u.searchParams.set(k, v));
  else { init.body = new URLSearchParams(all); }
  const r = await deps.fetch(u.toString(), init);
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) {
    const e = d.error || {};
    const msg = String(e.error_user_msg || e.message || 'Instagram did not accept the request.').slice(0, 280);
    if (e.code === 190 || r.status === 401) throw new Fail(401, 'Instagram sign-in expired or was removed. Reconnect the account.', 'reauth');
    if ([4, 9, 17, 32, 613].includes(Number(e.code)) || r.status === 429) throw new Fail(429, 'Instagram limits how often accounts can post. Try again later.', 'rate_limited');
    throw new Fail(r.status >= 500 ? 502 : 400, `Instagram: ${msg}`, 'platform');
  }
  return d;
}

// ---------------------------------------------------------------- helpers
async function member(D: DB, wsId: string, userId: string) {
  const m = (await D.select('workspace_members', `workspace_id=eq.${wsId}&user_id=eq.${userId}&select=id,role,brand_access`))[0];
  if (!m) throw new Fail(403, 'You\'re not a member of this workspace.', 'forbidden');
  return m;
}
async function brandAccess(D: DB, m: { id: string; role: string; brand_access: string }, brandId: string) {
  if (m.role === 'editor' && m.brand_access === 'selected') {
    const a = await D.select('member_brand_access', `member_id=eq.${m.id}&brand_id=eq.${brandId}&select=brand_id`);
    if (!a.length) throw new Fail(403, 'You don\'t have access to this brand.', 'forbidden');
  }
}
const monthStartIso = (now: number) => { const d = new Date(now); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString(); };

export function safeReturn(deps: Deps, raw: unknown) {
  let u: URL;
  try { u = new URL(String(raw || '')); } catch { throw new Fail(400, 'Missing return address.', 'bad_request'); }
  const local = u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) throw new Fail(400, 'The app must run on https to connect accounts.', 'bad_request');
  const app = deps.env('APP_URL');
  if (app) { let a: URL; try { a = new URL(app); } catch { a = u; } if (a.origin !== u.origin) throw new Fail(400, 'Sign-ins can only return to the ClickSaver site.', 'bad_request'); }
  return u.origin + u.pathname;
}
const back = (returnTo: string, params: Record<string, string>) => {
  const u = new URL(returnTo);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  return new Response(null, { status: 302, headers: { Location: u.toString() + '#app-channels' } });
};

// ---------------------------------------------------------------- actions
async function start(deps: Deps, D: DB, userId: string, body: Record<string, unknown>) {
  if (body.platform !== 'instagram') throw new Fail(400, 'Only Instagram can be connected so far. Facebook, X and LinkedIn come next.', 'bad_request');
  if (!deps.env('IG_APP_ID') || !deps.env('IG_APP_SECRET')) throw new Fail(503, 'Instagram isn\'t set up on the server yet (IG_APP_ID and IG_APP_SECRET).', 'not_configured');
  const wsId = String(body.workspace_id || ''), brandId = String(body.brand_id || '');
  if (!UUID.test(wsId) || !UUID.test(brandId)) throw new Fail(400, 'Missing brand.', 'bad_request');
  const m = await member(D, wsId, userId);
  if (!['owner', 'admin'].includes(m.role)) throw new Fail(403, 'Only owners and admins can connect accounts.', 'forbidden');
  if (!(await D.select('brands', `id=eq.${brandId}&workspace_id=eq.${wsId}&select=id`)).length) throw new Fail(404, 'That brand doesn\'t exist in this workspace.', 'forbidden');
  const limit = Number(await D.rpc('plan_limit', { ws: wsId, key: 'channels' })) || 0;
  const used = await D.count('social_connections', `workspace_id=eq.${wsId}&status=neq.revoked`);
  if (used >= limit) throw new Fail(402, `Your plan includes ${limit} social accounts. Upgrade to connect more.`, 'limit');
  const returnTo = safeReturn(deps, body.return_to);
  const state = deps.random();
  await D.remove('oauth_states', `expires_at=lt.${new Date(deps.now()).toISOString()}`).catch(() => {});
  await D.insert('oauth_states', { state, user_id: userId, workspace_id: wsId, brand_id: brandId, platform: 'instagram', return_to: returnTo });
  const u = new URL('https://www.instagram.com/oauth/authorize');
  u.searchParams.set('client_id', deps.env('IG_APP_ID')!);
  u.searchParams.set('redirect_uri', igRedirectUri(deps));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', IG_SCOPES.join(','));
  u.searchParams.set('state', state);
  return json(200, { url: u.toString() });
}

async function callbackInstagram(deps: Deps, D: DB, q: URLSearchParams) {
  const state = q.get('state') || '';
  const row = state ? (await D.select('oauth_states', `state=eq.${encodeURIComponent(state)}&select=*`))[0] : null;
  if (!row) return new Response('This sign-in link has expired. Go back to ClickSaver and click Connect again.', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  await D.remove('oauth_states', `state=eq.${encodeURIComponent(state)}`).catch(() => {});
  const fail = (msg: string) => back(row.return_to, { social_error: msg.slice(0, 200) });
  if (Date.parse(row.expires_at) < deps.now()) return fail('The Instagram sign-in took too long. Try again.');
  if (q.get('error')) return fail(q.get('error_reason') === 'user_denied' ? 'Instagram connection was cancelled.' : 'Instagram did not allow the connection.');
  const code = (q.get('code') || '').replace(/#_$/, '');
  if (!code) return fail('Instagram did not send a sign-in code. Try again.');
  try {
    // 1. code → short-lived token
    const r = await deps.fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: deps.env('IG_APP_ID')!, client_secret: deps.env('IG_APP_SECRET')!, grant_type: 'authorization_code', redirect_uri: igRedirectUri(deps), code }),
    });
    const t = await r.json().catch(() => ({}));
    const short = (Array.isArray(t.data) ? t.data[0] : t) || {};
    if (!r.ok || !short.access_token) return fail('Instagram sign-in failed. Check the app settings and try again.');
    const granted: string[] = Array.isArray(short.permissions) ? short.permissions : String(short.permissions || '').split(',').filter(Boolean);
    if (granted.length && !granted.includes('instagram_business_content_publish')) return fail('ClickSaver needs permission to publish. Connect again and allow posting.');
    // 2. short → long-lived token (60 days)
    const ll = await igCall(deps, 'GET', 'https://graph.instagram.com/access_token', short.access_token, { grant_type: 'ig_exchange_token', client_secret: deps.env('IG_APP_SECRET')! });
    const token = ll.access_token || short.access_token;
    const expires = new Date(deps.now() + (Number(ll.expires_in) || 5183944) * 1000).toISOString();
    // 3. who is it
    const me = await igCall(deps, 'GET', 'me', token, { fields: 'user_id,username,name,profile_picture_url,account_type' });
    const igId = String(me.user_id || short.user_id || me.id || '');
    if (!igId) return fail('Instagram did not return the account. Try again.');
    // 4. plan limit (reconnecting the same account is always allowed)
    const existing = (await D.select('social_connections', `brand_id=eq.${row.brand_id}&platform=eq.instagram&external_id=eq.${igId}&select=id,status`))[0];
    if (!existing || existing.status === 'revoked') {
      const limit = Number(await D.rpc('plan_limit', { ws: row.workspace_id, key: 'channels' })) || 0;
      const used = await D.count('social_connections', `workspace_id=eq.${row.workspace_id}&status=neq.revoked`);
      if (used >= limit) return fail(`Your plan includes ${limit} social accounts. Upgrade to connect more.`);
    }
    // 5. save the account, then its token in Vault
    const saved = await D.insert('social_connections', {
      workspace_id: row.workspace_id, brand_id: row.brand_id, platform: 'instagram', route: 'native', external_id: igId,
      handle: '@' + String(me.username || ''), display_name: String(me.name || me.username || 'Instagram'), avatar_url: me.profile_picture_url || null,
      account_type: me.account_type || null, scopes: granted.length ? granted : IG_SCOPES, status: 'active',
      last_checked_at: new Date(deps.now()).toISOString(), last_error: null, connected_by: row.user_id, updated_at: new Date(deps.now()).toISOString(),
    }, 'resolution=merge-duplicates,return=representation', '?on_conflict=brand_id,platform,external_id');
    const connId = (Array.isArray(saved) ? saved[0] : saved)?.id;
    if (!connId) return fail('Couldn\'t save the account. Try again.');
    await D.rpc('social_save_token', { p_conn: connId, p_token: token, p_expires: expires });
    return back(row.return_to, { social: 'instagram_connected', handle: String(me.username || '') });
  } catch (e) {
    return fail(e instanceof Fail ? e.message : 'Instagram sign-in failed. Try again.');
  }
}

async function connectionFor(D: DB, userId: string, connId: unknown, roles: string[]) {
  if (!UUID.test(String(connId || ''))) throw new Fail(400, 'Missing account.', 'bad_request');
  const c = (await D.select('social_connections', `id=eq.${connId}&select=*`))[0];
  if (!c) throw new Fail(404, 'That account isn\'t connected.', 'forbidden');
  const m = await member(D, c.workspace_id, userId);
  if (!roles.includes(m.role)) throw new Fail(403, 'Your role can\'t do that for this account.', 'forbidden');
  await brandAccess(D, m, c.brand_id);
  return c;
}

async function tokenFor(D: DB, c: { id: string }) {
  const t = await D.rpc('social_get_token', { p_conn: c.id });
  if (!t) throw new Fail(401, 'This account needs to be reconnected.', 'reauth');
  return String(t);
}

async function markReauth(deps: Deps, D: DB, c: { id: string }, msg: string) {
  await D.update('social_connections', `id=eq.${c.id}`, { status: 'needs_reauth', last_error: msg.slice(0, 300), updated_at: new Date(deps.now()).toISOString() }).catch(() => {});
}

async function publishInstagram(deps: Deps, D: DB, userId: string, body: Record<string, unknown>) {
  const c = await connectionFor(D, userId, body.connection_id, ['owner', 'admin', 'editor']);
  if (c.platform !== 'instagram') throw new Fail(400, 'This account isn\'t Instagram.', 'bad_request');
  if (c.status !== 'active') throw new Fail(409, 'Reconnect this Instagram account before posting.', 'reauth');
  const caption = String(body.caption || '');
  if (caption.length > 2200) throw new Fail(400, 'Instagram captions can be at most 2,200 characters.', 'bad_request');
  const path = String(body.image_path || '');
  if (!path.startsWith(`${c.workspace_id}/`) || path.includes('..')) throw new Fail(400, 'Instagram posts need an image.', 'bad_request');
  // monthly post allowance
  const limit = Number(await D.rpc('plan_limit', { ws: c.workspace_id, key: 'posts' })) || 0;
  const used = await D.count('social_publishes', `workspace_id=eq.${c.workspace_id}&status=eq.published&created_at=gte.${monthStartIso(deps.now())}`);
  if (used >= limit) throw new Fail(402, `You've published all ${limit} posts in your plan this month. Upgrade to post more.`, 'limit');

  // one publish per post and account, even if two devices (or the scheduler) try at once
  const key = body.idempotency_key ? String(body.idempotency_key).slice(0, 120) : '';
  const stamp = () => new Date(deps.now()).toISOString();
  const base = { workspace_id: c.workspace_id, brand_id: c.brand_id, connection_id: c.id, platform: 'instagram', caption, image_path: path, created_by: userId,
    post_id: body.post_id ? String(body.post_id).slice(0, 80) : null, target_id: body.target_id ? String(body.target_id).slice(0, 80) : null };
  let pubId = '';
  if (key) {
    const prev = (await D.select('social_publishes', `idempotency_key=eq.${encodeURIComponent(key)}&select=id,status,permalink,external_post_id,updated_at`))[0];
    if (prev && prev.status === 'published') return json(200, { ok: true, media_id: prev.external_post_id, permalink: prev.permalink || '', already: true });
    if (prev && prev.status === 'publishing' && deps.now() - Date.parse(prev.updated_at) < 10 * 60e3) throw new Fail(409, 'This post is already being published.', 'busy');
    if (prev) { await D.update('social_publishes', `id=eq.${prev.id}`, { status: 'publishing', error: null, updated_at: stamp() }); pubId = prev.id; }
    else {
      try {
        const row = await D.insert('social_publishes', { ...base, status: 'publishing', idempotency_key: key, updated_at: stamp() }, 'return=representation');
        pubId = (Array.isArray(row) ? row[0] : row)?.id || '';
      } catch { throw new Fail(409, 'This post is already being published.', 'busy'); }
    }
  }
  const log = async (status: string, extra: Record<string, unknown>) => (pubId
    ? D.update('social_publishes', `id=eq.${pubId}`, { status, ...extra, updated_at: stamp() })
    : D.insert('social_publishes', { ...base, status, ...extra })).catch(() => {});
  try {
    const token = await tokenFor(D, c);
    const imageUrl = await D.sign('post-images', path, 3600);
    const params: Record<string, string> = { image_url: imageUrl, caption };
    if (body.ai_generated) params.is_ai_generated = 'true';
    const container = await igCall(deps, 'POST', `${c.external_id}/media`, token, params);
    let ready = false;
    for (let i = 0; i < 20 && !ready; i++) {
      const s = await igCall(deps, 'GET', String(container.id), token, { fields: 'status_code' });
      if (s.status_code === 'FINISHED') ready = true;
      else if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Fail(400, 'Instagram couldn\'t process the image. Use a JPEG between 4:5 and 1.91:1.', 'platform');
      else await deps.sleep(3000);
    }
    if (!ready) throw new Fail(504, 'Instagram is still processing the image. Try again in a minute.', 'timeout');
    const pub = await igCall(deps, 'POST', `${c.external_id}/media_publish`, token, { creation_id: String(container.id) });
    let permalink = '';
    try { permalink = (await igCall(deps, 'GET', String(pub.id), token, { fields: 'permalink' })).permalink || ''; } catch { /* the post is live even without its link */ }
    await log('published', { external_post_id: String(pub.id), permalink });
    return json(200, { ok: true, media_id: String(pub.id), permalink });
  } catch (e) {
    const f = e instanceof Fail ? e : new Fail(502, 'Instagram did not answer. Try again.', 'platform');
    if (f.kind === 'reauth') await markReauth(deps, D, c, f.message);
    await log('failed', { error: f.message.slice(0, 300) });
    throw f;
  }
}

async function check(deps: Deps, D: DB, userId: string, body: Record<string, unknown>) {
  const c = await connectionFor(D, userId, body.connection_id, ['owner', 'admin', 'editor']);
  if (c.status === 'revoked') throw new Fail(409, 'This account was disconnected.', 'reauth');
  const now = new Date(deps.now()).toISOString();
  try {
    let token = await tokenFor(D, c);
    const me = await igCall(deps, 'GET', 'me', token, { fields: 'user_id,username,name,profile_picture_url' });
    // renew the 60-day token when it has under 30 days left (Instagram allows this after 24 hours)
    const left = c.token_expires_at ? Date.parse(c.token_expires_at) - deps.now() : 0;
    const age = c.updated_at ? deps.now() - Date.parse(c.updated_at) : 0;
    let renewed = false;
    if (left < 30 * 864e5 && age > 864e5) {
      const r = await igCall(deps, 'GET', 'https://graph.instagram.com/refresh_access_token', token, { grant_type: 'ig_refresh_token' });
      if (r.access_token) {
        token = r.access_token; renewed = true;
        await D.rpc('social_save_token', { p_conn: c.id, p_token: token, p_expires: new Date(deps.now() + (Number(r.expires_in) || 5183944) * 1000).toISOString() });
      }
    }
    await D.update('social_connections', `id=eq.${c.id}`, { handle: '@' + String(me.username || c.handle.replace(/^@/, '')), display_name: String(me.name || me.username || c.display_name), avatar_url: me.profile_picture_url || c.avatar_url, status: 'active', last_checked_at: now, last_error: null });
    return json(200, { ok: true, renewed });
  } catch (e) {
    const f = e instanceof Fail ? e : new Fail(502, 'Instagram did not answer.', 'platform');
    if (f.kind === 'reauth') await markReauth(deps, D, c, f.message);
    else await D.update('social_connections', `id=eq.${c.id}`, { last_checked_at: now, last_error: f.message.slice(0, 300) }).catch(() => {});
    throw f;
  }
}

async function disconnect(D: DB, userId: string, body: Record<string, unknown>) {
  const c = await connectionFor(D, userId, body.connection_id, ['owner', 'admin']);
  await D.rpc('social_forget_token', { p_conn: c.id });
  return json(200, { ok: true });
}

// ---------------------------------------------------------------- the request
export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const D = db(deps);
  const u = new URL(req.url);
  try {
    if (req.method === 'GET' && /\/callback\/instagram\/?$/.test(u.pathname)) return await callbackInstagram(deps, D, u.searchParams);
    if (req.method !== 'POST') return json(405, { error: { message: 'Use POST.' } });
    let body: Record<string, unknown>;
    try { const raw = await req.text(); if (raw.length > 20000) throw new Error(); body = JSON.parse(raw); } catch { return json(400, { error: { message: 'The request was not valid.' } }); }
    if (body.action === 'status') return json(200, { instagram: !!(deps.env('IG_APP_ID') && deps.env('IG_APP_SECRET')), redirect_uri: igRedirectUri(deps) });
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const user = token ? await D.user(token) : null;
    if (!user) throw new Fail(401, 'Sign in again to continue.', 'auth');
    switch (body.action) {
      case 'start': return await start(deps, D, user.id, body);
      case 'publish': return await publishInstagram(deps, D, user.id, body);
      case 'check': return await check(deps, D, user.id, body);
      case 'disconnect': return await disconnect(D, user.id, body);
      default: throw new Fail(400, 'Unknown action.', 'bad_request');
    }
  } catch (e) {
    const f = e instanceof Fail ? e : new Fail(500, 'Something went wrong. Try again.', 'error');
    return json(f.status, { error: { message: f.message, kind: f.kind } });
  }
}

// ---------------------------------------------------------------- Supabase runtime
type DenoLike = { serve: (h: (r: Request) => Promise<Response>) => void; env: { get: (k: string) => string | undefined } };
const DenoRT = (globalThis as unknown as { Deno?: DenoLike }).Deno;
if (DenoRT) {
  const deps: Deps = {
    env: (k) => DenoRT.env.get(k), fetch: (...a) => fetch(...a), now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    random: () => { const b = new Uint8Array(32); crypto.getRandomValues(b); return btoa(String.fromCharCode(...b)).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' }[c] as string)); },
  };
  DenoRT.serve((req) => handle(req, deps));
}
