// ClickSaver social function (Supabase Edge Function "social"): connects social accounts and publishes.
// Instagram, Facebook Pages, LinkedIn (profile, and company pages once LinkedIn approves) and X.
//
// Secrets (Supabase → Edge Functions → Secrets). A platform switches on when its pair is set:
//   IG_APP_ID, IG_APP_SECRET       optional: older Meta apps with "API setup with Instagram login"
//                                  (without them, Instagram connects through Facebook login using FB_APP_ID/FB_APP_SECRET)
//   FB_APP_ID, FB_APP_SECRET       Meta App Dashboard → App settings → Basic (Facebook Login for Business)
//   FB_CONFIG_ID                   Facebook Login for Business → Configurations (needed by business-type apps)
//   LI_CLIENT_ID, LI_CLIENT_SECRET LinkedIn developer app → Auth
//   X_CLIENT_ID, X_CLIENT_SECRET   X developer portal → your app → Keys and tokens → OAuth 2.0
//   optional: IG_API_VERSION / FB_API_VERSION (default v26.0), LI_SCOPES, LI_VERSION (YYYYMM)
//   APP_URL                        optional, your site address(es), comma-separated; if set, sign-ins can only return there
// Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY automatically.
// Deploy with "Verify JWT" OFF: Instagram calls the callback without a Supabase sign-in; every other action checks the user itself.
// Redirect URIs to register: https://<project>.supabase.co/functions/v1/social/callback/{instagram|facebook|linkedin|x}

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

function serverKey(get: (k: string) => string | undefined) {
  // new projects: SUPABASE_SECRET_KEYS = {"default":"sb_secret_..."}; older projects: SUPABASE_SERVICE_ROLE_KEY
  try { const all = JSON.parse(get('SUPABASE_SECRET_KEYS') || '{}'); const k = all.default || Object.values(all)[0]; if (k) return String(k); } catch { /* fall back */ }
  return get('SUPABASE_SERVICE_ROLE_KEY') || get('SUPABASE_SECRET_KEY') || '';
}
function db(deps: Deps) {
  const url = deps.env('SUPABASE_URL')!;
  const key = serverKey(deps.env);
  const headers: Record<string, string> = { apikey: key, 'Content-Type': 'application/json' };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await deps.fetch(`${url}${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (!r.ok) throw new Fail(500, `The database did not answer (${r.status}). Try again in a moment.`, 'db');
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
    async claim(table: string, query: string, patch: unknown) {
      const r = await call(`/rest/v1/${table}?${query}`, { method: 'PATCH', body: JSON.stringify(patch), headers: { Prefer: 'return=representation' } });
      const t = await r.text(); return t ? JSON.parse(t) : [];
    },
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


// ---------------------------------------------------------------- shared
const NAME: Record<string, string> = { instagram: 'Instagram', facebook_page: 'Facebook', linkedin_profile: 'LinkedIn', linkedin_page: 'LinkedIn', x: 'X' };
const MAXLEN: Record<string, number> = { instagram: 2200, facebook_page: 63206, linkedin_profile: 3000, linkedin_page: 3000, x: 280 };
export const redirectUri = (deps: Deps, p: string) => `${deps.env('SUPABASE_URL')}/functions/v1/social/callback/${p}`;
export const switchedOn = (deps: Deps) => ({
  instagram: !!(deps.env('IG_APP_ID') && deps.env('IG_APP_SECRET')) || !!(deps.env('FB_APP_ID') && deps.env('FB_APP_SECRET')),
  facebook: !!(deps.env('FB_APP_ID') && deps.env('FB_APP_SECRET')),
  linkedin: !!(deps.env('LI_CLIENT_ID') && deps.env('LI_CLIENT_SECRET')),
  x: !!(deps.env('X_CLIENT_ID') && deps.env('X_CLIENT_SECRET')),
});
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function sha256url(text: string) { return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))); }
async function bytesOf(deps: Deps, D: DB, path: string) {
  const r = await deps.fetch(await D.sign('post-images', path, 600));
  if (!r.ok) throw new Fail(404, 'The image for this post couldn\'t be found.', 'bad_request');
  return new Uint8Array(await r.arrayBuffer());
}
function apiFail(platform: string, status: number, msg: string, reauth: boolean, rate: boolean): never {
  if (reauth) throw new Fail(401, `${platform} sign-in expired or was removed. Reconnect the account.`, 'reauth');
  if (rate) throw new Fail(429, `${platform} limits how often accounts can post. Try again later.`, 'rate_limited');
  throw new Fail(status >= 500 ? 502 : 400, `${platform}: ${String(msg || 'the request was not accepted').slice(0, 260)}`, 'platform');
}

// ---------------------------------------------------------------- Facebook Pages (Graph API)
const fbVersion = (deps: Deps) => deps.env('FB_API_VERSION') || 'v26.0';
const FB_SCOPES = ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'business_management'];
const IG_FB_SCOPES = ['instagram_basic', 'instagram_content_publish'];
// Instagram goes through Facebook login unless the older Instagram-login keys are set
const igViaFb = (deps: Deps) => !(deps.env('IG_APP_ID') && deps.env('IG_APP_SECRET'));
async function fbCall(deps: Deps, method: string, path: string, token: string, params: Record<string, string> = {}) {
  const u = new URL(path.startsWith('http') ? path : `https://graph.facebook.com/${fbVersion(deps)}/${path}`);
  const all = { ...params, access_token: token };
  const init: RequestInit = { method };
  if (method === 'GET') Object.entries(all).forEach(([k, v]) => u.searchParams.set(k, v)); else init.body = new URLSearchParams(all);
  const r = await deps.fetch(u.toString(), init);
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) { const e = d.error || {}; apiFail('Facebook', r.status, e.error_user_msg || e.message, e.code === 190 || r.status === 401, [4, 17, 32, 368, 613].includes(Number(e.code)) || r.status === 429); }
  return d;
}

// ---------------------------------------------------------------- LinkedIn (Posts API)
const liVersion = (deps: Deps) => { const v = deps.env('LI_VERSION'); if (v) return v; const d = new Date(deps.now()); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 2); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };
const liScopes = (deps: Deps) => (deps.env('LI_SCOPES') || 'openid profile w_member_social').split(/[\s,]+/).filter(Boolean);
async function liCall(deps: Deps, method: string, url: string, token: string, body?: unknown) {
  const r = await deps.fetch(url.startsWith('http') ? url : `https://api.linkedin.com/rest/${url}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'LinkedIn-Version': liVersion(deps), 'X-Restli-Protocol-Version': '2.0.0', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text(); let d: Record<string, unknown> = {}; try { d = t ? JSON.parse(t) : {}; } catch { /* empty */ }
  if (!r.ok) apiFail('LinkedIn', r.status, String(d.message || ''), r.status === 401, r.status === 429);
  return { d, headers: r.headers };
}
// LinkedIn's post text treats these characters as markup, so they are escaped
export const liText = (s: string) => s.replace(/[\\|{}@\[\]()<>#*_~]/g, (c) => '\\' + c);

// ---------------------------------------------------------------- X (API v2, OAuth 2.0 with PKCE)
const X_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'];
async function xCall(deps: Deps, method: string, url: string, token: string, body?: BodyInit, json = true) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body && json) headers['Content-Type'] = 'application/json';
  const r = await deps.fetch(url.startsWith('http') ? url : `https://api.x.com/2/${url}`, { method, headers, body });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || (d.errors && !d.data)) { const e = (d.errors && d.errors[0]) || {}; apiFail('X', r.status, d.detail || e.message || d.title, r.status === 401, r.status === 429); }
  return d;
}
async function xTokenRequest(deps: Deps, params: Record<string, string>) {
  const basic = btoa(`${deps.env('X_CLIENT_ID')}:${deps.env('X_CLIENT_SECRET')}`);
  const r = await deps.fetch('https://api.x.com/2/oauth2/token', { method: 'POST', headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...params, client_id: deps.env('X_CLIENT_ID')! }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Fail(401, 'X sign-in expired or was removed. Reconnect the account.', 'reauth');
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
  // APP_URL may list several site addresses, separated by commas
  const apps = (deps.env('APP_URL') || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (apps.length && !apps.some((x) => { try { return new URL(x).origin === u.origin; } catch { return false; } })) throw new Fail(400, 'Sign-ins can only return to the ClickSaver site.', 'bad_request');
  return u.origin + u.pathname;
}
const back = (returnTo: string, params: Record<string, string>) => {
  const u = new URL(returnTo);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  return new Response(null, { status: 302, headers: { Location: u.toString() + '#app-channels' } });
};

// ---------------------------------------------------------------- actions
async function start(deps: Deps, D: DB, userId: string, body: Record<string, unknown>) {
  const platform = String(body.platform || '');
  const on = switchedOn(deps) as Record<string, boolean>;
  const label: Record<string, string> = { instagram: 'Instagram (IG_APP_ID, IG_APP_SECRET)', facebook: 'Facebook (FB_APP_ID, FB_APP_SECRET)', linkedin: 'LinkedIn (LI_CLIENT_ID, LI_CLIENT_SECRET)', x: 'X (X_CLIENT_ID, X_CLIENT_SECRET)' };
  if (!(platform in on)) throw new Fail(400, 'Choose Instagram, Facebook, LinkedIn or X.', 'bad_request');
  if (!on[platform]) throw new Fail(503, `${label[platform]} isn't set up on the server yet.`, 'not_configured');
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
  const verifier = platform === 'x' ? deps.random() + deps.random() : null;
  await D.remove('oauth_states', `expires_at=lt.${new Date(deps.now()).toISOString()}`).catch(() => {});
  await D.insert('oauth_states', { state, user_id: userId, workspace_id: wsId, brand_id: brandId, platform, return_to: returnTo, ...(verifier ? { code_verifier: verifier } : {}) });
  let u: URL;
  let back_to = platform;
  if (platform === 'instagram' && !igViaFb(deps)) {
    u = new URL('https://www.instagram.com/oauth/authorize');
    u.searchParams.set('client_id', deps.env('IG_APP_ID')!); u.searchParams.set('scope', IG_SCOPES.join(','));
  } else if (platform === 'facebook' || platform === 'instagram') {
    back_to = 'facebook';
    u = new URL(`https://www.facebook.com/${fbVersion(deps)}/dialog/oauth`);
    u.searchParams.set('client_id', deps.env('FB_APP_ID')!);
    const cfg = deps.env('FB_CONFIG_ID');
    if (cfg) { u.searchParams.set('config_id', cfg); u.searchParams.set('override_default_response_type', 'true'); }
    else u.searchParams.set('scope', [...FB_SCOPES, ...(platform === 'instagram' ? IG_FB_SCOPES : [])].join(','));
  } else if (platform === 'linkedin') {
    u = new URL('https://www.linkedin.com/oauth/v2/authorization');
    u.searchParams.set('client_id', deps.env('LI_CLIENT_ID')!); u.searchParams.set('scope', liScopes(deps).join(' '));
  } else {
    u = new URL('https://x.com/i/oauth2/authorize');
    u.searchParams.set('client_id', deps.env('X_CLIENT_ID')!); u.searchParams.set('scope', X_SCOPES.join(' '));
    u.searchParams.set('code_challenge', await sha256url(verifier!)); u.searchParams.set('code_challenge_method', 'S256');
  }
  u.searchParams.set('redirect_uri', redirectUri(deps, back_to));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('state', state);
  return json(200, { url: u.toString() });
}

// one sign-in attempt, used once
async function takeState(deps: Deps, D: DB, q: URLSearchParams) {
  const state = q.get('state') || '';
  const row = state ? (await D.select('oauth_states', `state=eq.${encodeURIComponent(state)}&select=*`))[0] : null;
  if (!row) return null;
  await D.remove('oauth_states', `state=eq.${encodeURIComponent(state)}`).catch(() => {});
  return row;
}
const expired = () => new Response('This sign-in link has expired. Go back to ClickSaver and click Connect again.', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

// save (or refresh) one connected account and its token; new accounts count against the plan
async function saveAccount(deps: Deps, D: DB, row: Record<string, string>, acct: Record<string, unknown>, token: string, expires: string | null) {
  const existing = (await D.select('social_connections', `brand_id=eq.${row.brand_id}&platform=eq.${acct.platform}&external_id=eq.${encodeURIComponent(String(acct.external_id))}&select=id,status`))[0];
  if (!existing || existing.status === 'revoked') {
    const limit = Number(await D.rpc('plan_limit', { ws: row.workspace_id, key: 'channels' })) || 0;
    const used = await D.count('social_connections', `workspace_id=eq.${row.workspace_id}&status=neq.revoked`);
    if (used >= limit) throw new Fail(402, `Your plan includes ${limit} social accounts. Upgrade to connect more.`, 'limit');
  }
  const now = new Date(deps.now()).toISOString();
  const saved = await D.insert('social_connections', {
    workspace_id: row.workspace_id, brand_id: row.brand_id, route: 'native', status: 'active', last_checked_at: now, last_error: null,
    connected_by: row.user_id, updated_at: now, avatar_url: null, account_type: null, scopes: [], ...acct,
  }, 'resolution=merge-duplicates,return=representation', '?on_conflict=brand_id,platform,external_id');
  const id = (Array.isArray(saved) ? saved[0] : saved)?.id;
  if (!id) throw new Fail(500, 'Couldn\'t save the account. Try again.', 'db');
  await D.rpc('social_save_token', { p_conn: id, p_token: token, p_expires: expires });
  return id;
}

async function callbackFacebook(deps: Deps, D: DB, q: URLSearchParams) {
  const row = await takeState(deps, D, q); if (!row) return expired();
  const fail = (msg: string) => back(row.return_to, { social_error: msg.slice(0, 200) });
  if (Date.parse(row.expires_at) < deps.now()) return fail('The Facebook sign-in took too long. Try again.');
  if (q.get('error')) return fail(q.get('error_reason') === 'user_denied' ? 'Facebook connection was cancelled.' : 'Facebook did not allow the connection.');
  const code = q.get('code') || ''; if (!code) return fail('Facebook did not send a sign-in code. Try again.');
  try {
    const t = await fbCall(deps, 'GET', 'oauth/access_token', '', { client_id: deps.env('FB_APP_ID')!, client_secret: deps.env('FB_APP_SECRET')!, redirect_uri: redirectUri(deps, 'facebook'), code });
    const ll = await fbCall(deps, 'GET', 'oauth/access_token', '', { grant_type: 'fb_exchange_token', client_id: deps.env('FB_APP_ID')!, client_secret: deps.env('FB_APP_SECRET')!, fb_exchange_token: t.access_token });
    const pages = await fbCall(deps, 'GET', 'me/accounts', ll.access_token || t.access_token, { fields: 'id,name,access_token,tasks,picture{url},instagram_business_account{id,username,name,profile_picture_url}', limit: '100' });
    const list = (pages.data || []).filter((pg: Record<string, unknown>) => pg.access_token && (!Array.isArray(pg.tasks) || (pg.tasks as string[]).some((x) => ['CREATE_CONTENT', 'MANAGE'].includes(x))));
    if (row.platform === 'instagram') {
      const igs = list.filter((pg: Record<string, any>) => pg.instagram_business_account?.id);
      if (!igs.length) return fail(list.length ? 'None of the shared Pages has an Instagram professional account linked. Link Instagram to your Facebook Page, then connect again.' : 'No Facebook Pages were shared. Connect again and tick the Page linked to your Instagram account.');
      let n = 0, limited = false, first = '';
      for (const pg of igs) {
        const ig = pg.instagram_business_account;
        try {
          await saveAccount(deps, D, row, { platform: 'instagram', external_id: String(ig.id), handle: '@' + String(ig.username || ''), display_name: String(ig.name || ig.username || 'Instagram'), avatar_url: ig.profile_picture_url || null, account_type: 'facebook_login', scopes: IG_FB_SCOPES }, String(pg.access_token), null);
          n++; if (!first) first = String(ig.username || '');
        } catch (e) { if (e instanceof Fail && e.kind === 'limit') { limited = true; break; } throw e; }
      }
      if (!n) return fail('Your plan has no room for more social accounts. Upgrade to connect more.');
      return back(row.return_to, { social: 'instagram_connected', handle: n === 1 ? first : `${n} accounts${limited ? ' (plan limit reached)' : ''}` });
    }
    if (!list.length) return fail('No Facebook Pages were shared. Connect again and tick the Pages ClickSaver may post to.');
    let n = 0, limited = false;
    for (const pg of list) {
      try {
        await saveAccount(deps, D, row, { platform: 'facebook_page', external_id: String(pg.id), handle: String(pg.name || ''), display_name: String(pg.name || 'Facebook Page'), avatar_url: pg.picture?.data?.url || null, scopes: FB_SCOPES }, String(pg.access_token), null);
        n++;
      } catch (e) { if (e instanceof Fail && e.kind === 'limit') { limited = true; break; } throw e; }
    }
    if (!n) return fail('Your plan has no room for more social accounts. Upgrade to connect more.');
    return back(row.return_to, { social: 'facebook_connected', handle: `${n} Page${n === 1 ? '' : 's'}${limited ? ' (plan limit reached)' : ''}` });
  } catch (e) { return fail(e instanceof Fail ? e.message : 'Facebook sign-in failed. Try again.'); }
}

async function callbackLinkedIn(deps: Deps, D: DB, q: URLSearchParams) {
  const row = await takeState(deps, D, q); if (!row) return expired();
  const fail = (msg: string) => back(row.return_to, { social_error: msg.slice(0, 200) });
  if (Date.parse(row.expires_at) < deps.now()) return fail('The LinkedIn sign-in took too long. Try again.');
  if (q.get('error')) return fail(q.get('error') === 'user_cancelled_authorize' || q.get('error') === 'user_cancelled_login' ? 'LinkedIn connection was cancelled.' : 'LinkedIn did not allow the connection.');
  const code = q.get('code') || ''; if (!code) return fail('LinkedIn did not send a sign-in code. Try again.');
  try {
    const r = await deps.fetch('https://www.linkedin.com/oauth/v2/accessToken', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(deps, 'linkedin'), client_id: deps.env('LI_CLIENT_ID')!, client_secret: deps.env('LI_CLIENT_SECRET')! }) });
    const t = await r.json().catch(() => ({}));
    if (!r.ok || !t.access_token) return fail('LinkedIn sign-in failed. Check the app settings and try again.');
    const scopes = String(t.scope || liScopes(deps).join(',')).split(/[\s,]+/).filter(Boolean);
    const expires = new Date(deps.now() + (Number(t.expires_in) || 5184000) * 1000).toISOString();
    const me = (await liCall(deps, 'GET', 'https://api.linkedin.com/v2/userinfo', t.access_token)).d as Record<string, string>;
    if (!me.sub) return fail('LinkedIn did not return the account. Try again.');
    let n = 0;
    if (scopes.includes('w_member_social')) { await saveAccount(deps, D, row, { platform: 'linkedin_profile', external_id: me.sub, handle: String(me.name || ''), display_name: String(me.name || 'LinkedIn'), avatar_url: me.picture || null, scopes }, t.access_token, expires); n++; }
    if (scopes.includes('w_organization_social')) {
      const acl = (await liCall(deps, 'GET', 'organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED', t.access_token)).d as { elements?: { organization?: string }[] };
      for (const el of (acl.elements || []).slice(0, 25)) {
        const orgId = String(el.organization || '').split(':').pop() || ''; if (!/^\d+$/.test(orgId)) continue;
        let name = 'LinkedIn Page'; try { name = String(((await liCall(deps, 'GET', `organizations/${orgId}`, t.access_token)).d as Record<string, unknown>).localizedName || name); } catch { /* keep default */ }
        try { await saveAccount(deps, D, row, { platform: 'linkedin_page', external_id: orgId, handle: name, display_name: name, scopes }, t.access_token, expires); n++; } catch (e) { if (e instanceof Fail && e.kind === 'limit') break; throw e; }
      }
    }
    if (!n) return fail('LinkedIn didn’t give permission to post. Connect again and allow posting.');
    return back(row.return_to, { social: 'linkedin_connected', handle: String(me.name || '') });
  } catch (e) { return fail(e instanceof Fail ? e.message : 'LinkedIn sign-in failed. Try again.'); }
}

async function callbackX(deps: Deps, D: DB, q: URLSearchParams) {
  const row = await takeState(deps, D, q); if (!row) return expired();
  const fail = (msg: string) => back(row.return_to, { social_error: msg.slice(0, 200) });
  if (Date.parse(row.expires_at) < deps.now()) return fail('The X sign-in took too long. Try again.');
  if (q.get('error')) return fail(q.get('error') === 'access_denied' ? 'X connection was cancelled.' : 'X did not allow the connection.');
  const code = q.get('code') || ''; if (!code || !row.code_verifier) return fail('X did not send a sign-in code. Try again.');
  try {
    const t = await xTokenRequest(deps, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(deps, 'x'), code_verifier: row.code_verifier });
    const me = (await xCall(deps, 'GET', 'users/me?user.fields=profile_image_url,username,name', t.access_token)).data || {};
    if (!me.id) return fail('X did not return the account. Try again.');
    const tok = JSON.stringify({ a: t.access_token, r: t.refresh_token || null, e: deps.now() + (Number(t.expires_in) || 7200) * 1000 });
    await saveAccount(deps, D, row, { platform: 'x', external_id: String(me.id), handle: '@' + String(me.username || ''), display_name: String(me.name || me.username || 'X'), avatar_url: me.profile_image_url || null, scopes: String(t.scope || X_SCOPES.join(' ')).split(' ') }, tok, null);
    return back(row.return_to, { social: 'x_connected', handle: String(me.username || '') });
  } catch (e) { return fail(e instanceof Fail ? e.message : 'X sign-in failed. Try again.'); }
}

// X access lasts 2 hours; the refresh token (which changes every time) gets a new one
async function xToken(deps: Deps, D: DB, c: { id: string }) {
  const raw = await tokenFor(D, c); let t: { a: string; r: string | null; e: number };
  try { t = JSON.parse(raw); } catch { throw new Fail(401, 'X sign-in expired or was removed. Reconnect the account.', 'reauth'); }
  if (t.e - deps.now() > 120e3) return t.a;
  if (!t.r) throw new Fail(401, 'X sign-in expired or was removed. Reconnect the account.', 'reauth');
  const n = await xTokenRequest(deps, { grant_type: 'refresh_token', refresh_token: t.r });
  const next = { a: n.access_token, r: n.refresh_token || t.r, e: deps.now() + (Number(n.expires_in) || 7200) * 1000 };
  await D.rpc('social_save_token', { p_conn: c.id, p_token: JSON.stringify(next), p_expires: null });
  return next.a;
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

async function publish(deps: Deps, D: DB, userId: string, body: Record<string, unknown>) {
  const c = await connectionFor(D, userId, body.connection_id, ['owner', 'admin', 'editor']);
  const out = await publishConn(deps, D, c, userId, body);
  return json(200, { ok: true, media_id: out.id, permalink: out.permalink, ...(out.already ? { already: true } : {}) });
}

// Meta sends a signed_request to these two URLs: "deauthorize" when a user removes the app, and "data-deletion" when a user asks for their data to be deleted.
// The signature is checked with FB_APP_SECRET. Requests are logged for follow-up; see the notes in the PR.
async function readSignedRequest(deps: Deps, sr: string): Promise<Record<string, any> | null> {
  const secret = deps.env('FB_APP_SECRET');
  const [encSig, payload] = sr.split('.');
  if (!secret || !encSig || !payload) return null;
  const b64 = (s: string) => {
    const t = s.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(t + '='.repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
  };
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  if (!(await crypto.subtle.verify('HMAC', key, b64(encSig), enc.encode(payload)))) return null;
  try { return JSON.parse(new TextDecoder().decode(b64(payload))); } catch { return null; }
}

async function metaCallback(deps: Deps, path: string, raw: string) {
  const sr = new URLSearchParams(raw).get('signed_request') || '';
  const data = await readSignedRequest(deps, sr);
  if (!data) return json(400, { error: { message: 'Invalid signed request.' } });
  const userId = String(data.user_id || '');
  if (/deauthorize/.test(path)) {
    console.log(JSON.stringify({ event: 'meta_deauthorize', meta_user_id: userId, at: new Date(deps.now()).toISOString() }));
    return json(200, {});
  }
  const code = crypto.randomUUID();
  console.log(JSON.stringify({ event: 'meta_data_deletion', meta_user_id: userId, confirmation_code: code, at: new Date(deps.now()).toISOString() }));
  const base = (deps.env('APP_URL') || 'https://www.clicksaver.org').split(',')[0].trim().replace(/\/$/, '');
  return json(200, { url: `${base}/#data-deletion`, confirmation_code: code });
}

// edit the text of, or delete, a post ClickSaver published to a Facebook Page (Graph API)
async function managePost(deps: Deps, D: DB, userId: string, body: Record<string, unknown>, mode: 'edit' | 'delete') {
  const id = String(body.publish_id || '');
  if (!UUID.test(id)) throw new Fail(400, 'Missing post.', 'bad_request');
  const row = (await D.select('social_publishes', `id=eq.${id}&select=id,connection_id,platform,external_post_id,status`))[0];
  if (!row || row.platform !== 'facebook_page' || !row.external_post_id) throw new Fail(404, 'That Facebook post can\'t be changed here.', 'bad_request');
  if (row.status !== 'published') throw new Fail(409, 'Only published posts can be changed.', 'bad_request');
  const c = await connectionFor(D, userId, row.connection_id, ['owner', 'admin', 'editor']);
  if (c.status !== 'active') throw new Fail(409, 'Reconnect this Facebook account before changing posts.', 'reauth');
  const token = await tokenFor(D, c);
  const now = new Date(deps.now()).toISOString();
  if (mode === 'delete') {
    await fbCall(deps, 'DELETE', String(row.external_post_id), token);
    await D.update('social_publishes', `id=eq.${id}`, { status: 'deleted', updated_at: now });
    return json(200, { ok: true, deleted: true });
  }
  const caption = String(body.caption ?? '').trim();
  if (!caption) throw new Fail(400, 'The post text can\'t be empty.', 'bad_request');
  if (caption.length > MAXLEN.facebook_page) throw new Fail(400, `Facebook posts can be up to ${MAXLEN.facebook_page} characters.`, 'bad_request');
  await fbCall(deps, 'POST', String(row.external_post_id), token, { message: caption });
  await D.update('social_publishes', `id=eq.${id}`, { caption: caption.slice(0, 5000), updated_at: now });
  return json(200, { ok: true, edited: true });
}

// publish to one connected account; used by the app (publish) and by the server schedule (tick)
async function publishConn(deps: Deps, D: DB, c: Record<string, any>, userId: string | null, body: Record<string, unknown>): Promise<Out & { already?: boolean }> {
  const P = NAME[c.platform] || 'This platform';
  if (c.status !== 'active') throw new Fail(409, `Reconnect this ${P} account before posting.`, 'reauth');
  const caption = String(body.caption || '');
  const max = MAXLEN[c.platform] || 2200;
  if ([...caption].length > max) throw new Fail(400, `${P} posts can be at most ${max.toLocaleString('en')} characters.`, 'bad_request');
  const path = String(body.image_path || '');
  if (path && (!path.startsWith(`${c.workspace_id}/`) || path.includes('..'))) throw new Fail(400, 'That image isn\'t in this workspace.', 'bad_request');
  if (!path && c.platform === 'instagram') throw new Fail(400, 'Instagram posts need an image.', 'bad_request');
  if (!path && !caption.trim()) throw new Fail(400, 'Write something or add an image.', 'bad_request');
  // monthly post allowance
  const limit = Number(await D.rpc('plan_limit', { ws: c.workspace_id, key: 'posts' })) || 0;
  const used = await D.count('social_publishes', `workspace_id=eq.${c.workspace_id}&status=eq.published&created_at=gte.${monthStartIso(deps.now())}`);
  if (used >= limit) throw new Fail(402, `You've published all ${limit} posts in your plan this month. Upgrade to post more.`, 'limit');

  // one publish per post and account, even if two devices (or the scheduler) try at once
  const key = body.idempotency_key ? String(body.idempotency_key).slice(0, 120) : '';
  const stamp = () => new Date(deps.now()).toISOString();
  const base = { workspace_id: c.workspace_id, brand_id: c.brand_id, connection_id: c.id, platform: c.platform, caption, image_path: path || null, created_by: userId,
    post_id: body.post_id ? String(body.post_id).slice(0, 80) : null, target_id: body.target_id ? String(body.target_id).slice(0, 80) : null };
  let pubId = '';
  if (key) {
    const prev = (await D.select('social_publishes', `idempotency_key=eq.${encodeURIComponent(key)}&select=id,status,permalink,external_post_id,updated_at`))[0];
    if (prev && prev.status === 'published') return { id: prev.external_post_id, permalink: prev.permalink || '', already: true };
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
    const out = await PUBLISH[c.platform](deps, D, c, caption, path, !!body.ai_generated);
    await log('published', { external_post_id: out.id, permalink: out.permalink });
    return out;
  } catch (e) {
    const f = e instanceof Fail ? e : new Fail(502, `${P} did not answer. Try again.`, 'platform');
    if (f.kind === 'reauth') await markReauth(deps, D, c, f.message);
    await log('failed', { error: f.message.slice(0, 300) });
    throw f;
  }
}


type Conn = { id: string; platform: string; external_id: string; handle: string; workspace_id: string; account_type?: string | null };
type Out = { id: string; permalink: string };
const PUBLISH: Record<string, (deps: Deps, D: DB, c: Conn, caption: string, path: string, ai: boolean) => Promise<Out>> = {
  async instagram(deps, D, c, caption, path, ai) {
    if (c.account_type === 'facebook_login') return await igFbPublish(deps, D, c, caption, path, ai);
    const token = await tokenFor(D, c);
    const params: Record<string, string> = { image_url: await D.sign('post-images', path, 3600), caption };
    if (ai) params.is_ai_generated = 'true';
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
    try { permalink = (await igCall(deps, 'GET', String(pub.id), token, { fields: 'permalink' })).permalink || ''; } catch { /* live even without its link */ }
    return { id: String(pub.id), permalink };
  },
  async facebook_page(deps, D, c, caption, path) {
    const token = await tokenFor(D, c);
    const d = path
      ? await fbCall(deps, 'POST', `${c.external_id}/photos`, token, { url: await D.sign('post-images', path, 3600), caption, published: 'true' })
      : await fbCall(deps, 'POST', `${c.external_id}/feed`, token, { message: caption });
    const id = String(d.post_id || d.id);
    return { id, permalink: `https://www.facebook.com/${id}` };
  },
  async linkedin_profile(deps, D, c, caption, path) { return await liPublish(deps, D, c, caption, path, `urn:li:person:${c.external_id}`); },
  async linkedin_page(deps, D, c, caption, path) { return await liPublish(deps, D, c, caption, path, `urn:li:organization:${c.external_id}`); },
  async x(deps, D, c, caption, path) {
    const token = await xToken(deps, D, c);
    const tweet: Record<string, unknown> = { text: caption };
    if (path) {
      const bytes = await bytesOf(deps, D, path);
      if (bytes.length > 5 * 1024 * 1024) throw new Fail(400, 'X images can be up to 5 MB.', 'bad_request');
      const fd = new FormData(); fd.append('media', new Blob([bytes], { type: 'image/jpeg' }), 'post.jpg'); fd.append('media_category', 'tweet_image');
      const m = await xCall(deps, 'POST', 'media/upload', token, fd, false);
      const mid = String(m.data?.id || m.media_id_string || '');
      if (!mid) throw new Fail(502, 'X didn\'t accept the image. Try again.', 'platform');
      tweet.media = { media_ids: [mid] };
    }
    const d = await xCall(deps, 'POST', 'tweets', token, JSON.stringify(tweet));
    const id = String(d.data?.id || '');
    return { id, permalink: `https://x.com/${String(c.handle || '').replace(/^@/, '') || 'i'}/status/${id}` };
  },
};
// Instagram professional account reached through its Facebook Page (Page token, graph.facebook.com)
async function igFbPublish(deps: Deps, D: DB, c: Conn, caption: string, path: string, ai: boolean): Promise<Out> {
  const token = await tokenFor(D, c);
  const params: Record<string, string> = { image_url: await D.sign('post-images', path, 3600), caption };
  if (ai) params.is_ai_generated = 'true';
  const call = (m: string, p: string, q: Record<string, string>) => fbCall(deps, m, p, token, q).catch((e) => { if (e instanceof Fail && e.message.startsWith('Facebook')) throw new Fail(e.status, e.message.replace(/^Facebook/, 'Instagram'), e.kind); throw e; });
  const container = await call('POST', `${c.external_id}/media`, params);
  let ready = false;
  for (let i = 0; i < 20 && !ready; i++) {
    const s = await call('GET', String(container.id), { fields: 'status_code' });
    if (s.status_code === 'FINISHED') ready = true;
    else if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Fail(400, 'Instagram couldn\'t process the image. Use a JPEG between 4:5 and 1.91:1.', 'platform');
    else await deps.sleep(3000);
  }
  if (!ready) throw new Fail(504, 'Instagram is still processing the image. Try again in a minute.', 'timeout');
  const pub = await call('POST', `${c.external_id}/media_publish`, { creation_id: String(container.id) });
  let permalink = '';
  try { permalink = (await call('GET', String(pub.id), { fields: 'permalink' })).permalink || ''; } catch { /* live even without its link */ }
  return { id: String(pub.id), permalink };
}
async function liPublish(deps: Deps, D: DB, c: Conn, caption: string, path: string, author: string): Promise<Out> {
  const token = await tokenFor(D, c);
  const post: Record<string, unknown> = {
    author, commentary: liText(caption), visibility: 'PUBLIC', lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
  };
  if (path) {
    const init = (await liCall(deps, 'POST', 'images?action=initializeUpload', token, { initializeUploadRequest: { owner: author } })).d as { value?: { uploadUrl?: string; image?: string } };
    const up = init.value || {};
    if (!up.uploadUrl || !up.image) throw new Fail(502, 'LinkedIn didn\'t accept the image. Try again.', 'platform');
    const r = await deps.fetch(up.uploadUrl, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' }, body: await bytesOf(deps, D, path) });
    if (!r.ok) apiFail('LinkedIn', r.status, 'the image upload failed', r.status === 401, r.status === 429);
    post.content = { media: { id: up.image } };
  }
  const res = await liCall(deps, 'POST', 'posts', token, post);
  const urn = res.headers.get('x-restli-id') || String((res.d as Record<string, unknown>).id || '');
  return { id: urn, permalink: urn ? `https://www.linkedin.com/feed/update/${urn}` : '' };
}

// ---------------------------------------------------------------- server schedule
// Called every minute by pg_cron. Publishes scheduled posts whose time has come, so posts go out
// even when nobody has ClickSaver open. It takes no input and only does what is already due.
const TICK_BATCH = 8;
async function tick(deps: Deps, D: DB) {
  const now = deps.now(), iso = new Date(now).toISOString();
  const due = await D.select('content_items', `kind=eq.target&status=in.(scheduled,publishing)&scheduled_at=lte.${iso}&select=id,brand_id,workspace_id,data,status&order=scheduled_at.asc&limit=40`);
  const out = { checked: due.length, published: 0, failed: 0, held: 0, skipped: 0 };
  let done = 0;
  for (const row of due) {
    if (done >= TICK_BATCH) break;
    const t = row.data || {};
    // a post another worker started in the last 10 minutes is left alone
    if (row.status === 'publishing' && now - Date.parse(t.publishing_since || 0) < 10 * 60e3) { out.skipped++; continue; }
    if (!UUID.test(String(t.channel_id || ''))) { out.skipped++; continue; }
    const c = (await D.select('social_connections', `id=eq.${t.channel_id}&select=*`))[0];
    if (!c) { out.skipped++; continue; } // not a connected account (yet): the app holds it
    const save = (data: Record<string, unknown>) => D.claim('content_items', `kind=eq.target&id=eq.${encodeURIComponent(row.id)}`, { data: { ...t, ...data } }).catch(() => []);
    if (c.status !== 'active') { await save({ status: 'held', held_reason: 'channel', error_message: 'The account is paused or needs reconnecting.' }); out.held++; await settlePost(D, t.post_id); continue; }
    // claim it: only one worker moves it from scheduled (or stale publishing) to publishing
    const claimed = await D.claim('content_items', `kind=eq.target&id=eq.${encodeURIComponent(row.id)}&status=eq.${row.status}`,
      { data: { ...t, status: 'publishing', publishing_since: iso, attempts: (Number(t.attempts) || 0) + 1 } });
    if (!claimed.length) { out.skipped++; continue; }
    done++;
    try {
      const post = (await D.select('content_items', `kind=eq.post&id=eq.${encodeURIComponent(String(t.post_id || ''))}&select=data`))[0]?.data;
      if (!post) throw new Fail(404, 'The post was deleted.', 'bad_request');
      const v = (post.variants || []).find((x: Record<string, unknown>) => x.channel_id === c.id) || {};
      const caption = String(v.text ?? post.body ?? '');
      const path = await imageFor(D, c, row, t, v);
      const r = await publishConn(deps, D, c, post.created_by && UUID.test(post.created_by) ? post.created_by : null,
        { caption, image_path: path, ai_generated: !!t.ai_image, idempotency_key: t.idempotency_key || `${t.post_id}:${c.id}`, post_id: t.post_id, target_id: row.id });
      await save({ status: 'published', provider_post_id: r.id || null, published_url: r.permalink || null, published_at: new Date(deps.now()).toISOString(), error_message: null, error_code: null, published_by: 'server' });
      out.published++;
    } catch (e) {
      const f = e instanceof Fail ? e : new Fail(502, 'The platform did not answer. Try again.', 'platform');
      if (f.kind === 'busy') { out.skipped++; continue; }
      await save({ status: 'failed', error_message: f.message.slice(0, 300), error_code: f.status });
      out.failed++;
    }
    await settlePost(D, t.post_id);
  }
  return out;
}
// the image to publish: the copy the app prepared for this account, else the original upload
async function imageFor(D: DB, c: Record<string, any>, row: Record<string, any>, t: Record<string, any>, v: Record<string, any>) {
  if (t.image_path && String(t.image_path).startsWith(`${row.workspace_id}/`)) return String(t.image_path);
  for (const id of (v.media_ids || []) as string[]) {
    const m = (await D.select('content_items', `kind=eq.media&id=eq.${encodeURIComponent(id)}&select=data`))[0]?.data;
    if (!m || !String(m.mime_type || '').startsWith('image/')) continue;
    if (c.platform === 'instagram' && !/jpe?g/.test(m.mime_type)) throw new Fail(400, 'Open ClickSaver once so it can prepare this image for Instagram, or attach a JPEG.', 'bad_request');
    return `${row.workspace_id}/${row.brand_id}/media/o-${id}`;
  }
  return '';
}
// a post's status follows its targets (same rule as the app)
async function settlePost(D: DB, postId: unknown) {
  if (!postId) return;
  const pid = encodeURIComponent(String(postId));
  const ts = (await D.select('content_items', `kind=eq.target&data->>post_id=eq.${pid}&select=status`)).map((x: { status: string }) => x.status).filter((x: string) => x !== 'cancelled');
  if (!ts.length) return;
  const st = ts.every((x: string) => x === 'published') ? 'published' : ts.includes('failed') ? 'failed' : ts.includes('publishing') ? 'publishing'
    : ts.includes('scheduled') ? 'scheduled' : ts.includes('held') ? 'held' : ts.includes('published') ? 'published' : 'scheduled';
  const p = (await D.select('content_items', `kind=eq.post&id=eq.${pid}&select=data`))[0];
  if (p && p.data.status !== st) await D.claim('content_items', `kind=eq.post&id=eq.${pid}`, { data: { ...p.data, status: st } }).catch(() => []);
}

async function check(deps: Deps, D: DB, userId: string, body: Record<string, unknown>) {
  const c = await connectionFor(D, userId, body.connection_id, ['owner', 'admin', 'editor']);
  if (c.status === 'revoked') throw new Fail(409, 'This account was disconnected.', 'reauth');
  const now = new Date(deps.now()).toISOString();
  if (c.platform !== 'instagram' || c.account_type === 'facebook_login') {
    try {
      let who: { handle?: string; display_name?: string; avatar_url?: string | null } = {};
      if (c.platform === 'instagram') { let d; try { d = await fbCall(deps, 'GET', String(c.external_id), await tokenFor(D, c), { fields: 'username,name,profile_picture_url' }); } catch (e) { if (e instanceof Fail) throw new Fail(e.status, e.message.replace(/^Facebook/, 'Instagram'), e.kind); throw e; } who = { handle: '@' + d.username, display_name: d.name || d.username, avatar_url: d.profile_picture_url || c.avatar_url }; }
      else if (c.platform === 'facebook_page') { const d = await fbCall(deps, 'GET', String(c.external_id), await tokenFor(D, c), { fields: 'name,picture{url}' }); who = { handle: d.name, display_name: d.name, avatar_url: d.picture?.data?.url || c.avatar_url }; }
      else if (c.platform === 'x') { const d = (await xCall(deps, 'GET', 'users/me?user.fields=profile_image_url,username,name', await xToken(deps, D, c))).data || {}; who = { handle: '@' + d.username, display_name: d.name, avatar_url: d.profile_image_url || c.avatar_url }; }
      else { await liCall(deps, 'GET', 'https://api.linkedin.com/v2/userinfo', await tokenFor(D, c));
        if (c.token_expires_at && Date.parse(c.token_expires_at) - deps.now() < 7 * 864e5) throw new Fail(401, 'LinkedIn access ends within a week. Reconnect the account to renew it.', 'reauth'); }
      await D.update('social_connections', `id=eq.${c.id}`, { ...Object.fromEntries(Object.entries(who).filter(([, v]) => v)), status: 'active', last_checked_at: now, last_error: null });
      return json(200, { ok: true, renewed: false });
    } catch (e) {
      const f = e instanceof Fail ? e : new Fail(502, `${NAME[c.platform]} did not answer.`, 'platform');
      if (f.kind === 'reauth') await markReauth(deps, D, c, f.message);
      else await D.update('social_connections', `id=eq.${c.id}`, { last_checked_at: now, last_error: f.message.slice(0, 300) }).catch(() => {});
      throw f;
    }
  }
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
    if (req.method === 'POST' && /\/meta\/(deauthorize|data-deletion)\/?$/.test(u.pathname)) return await metaCallback(deps, u.pathname, await req.text());
    if (req.method === 'GET' && /\/callback\/instagram\/?$/.test(u.pathname)) return await callbackInstagram(deps, D, u.searchParams);
    if (req.method === 'GET' && /\/callback\/facebook\/?$/.test(u.pathname)) return await callbackFacebook(deps, D, u.searchParams);
    if (req.method === 'GET' && /\/callback\/linkedin\/?$/.test(u.pathname)) return await callbackLinkedIn(deps, D, u.searchParams);
    if (req.method === 'GET' && /\/callback\/x\/?$/.test(u.pathname)) return await callbackX(deps, D, u.searchParams);
    if (req.method !== 'POST') return json(405, { error: { message: 'Use POST.' } });
    let body: Record<string, unknown>;
    try { const raw = await req.text(); if (raw.length > 20000) throw new Error(); body = JSON.parse(raw); } catch { return json(400, { error: { message: 'The request was not valid.' } }); }
    if (body.action === 'status') return json(200, { ...switchedOn(deps), redirect_uri: igRedirectUri(deps), redirect_uris: Object.fromEntries(['instagram', 'facebook', 'linkedin', 'x'].map((p) => [p, redirectUri(deps, p)])) });
    if (body.action === 'tick') return json(200, await tick(deps, D));
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const user = token ? await D.user(token) : null;
    if (!user) throw new Fail(401, 'Sign in again to continue.', 'auth');
    switch (body.action) {
      case 'start': return await start(deps, D, user.id, body);
      case 'publish': return await publish(deps, D, user.id, body);
      case 'edit': return await managePost(deps, D, user.id, body, 'edit');
      case 'delete': return await managePost(deps, D, user.id, body, 'delete');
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
