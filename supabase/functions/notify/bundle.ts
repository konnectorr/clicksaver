// Single-file build of index.ts + layout.ts for pasting into the Supabase dashboard editor. Regenerate after edits.
// ClickSaver notify function (Supabase Edge Function "notify"): sends ClickSaver's own emails through Resend.
//   welcome  { user_id }                  after a user confirms their email (database trigger on auth.users)
//   invite   { invitation_id, token }     when an owner or admin invites someone (called by the app)
//   plan     { workspace_id }             when a workspace moves to a paid plan (database trigger on workspaces)
// Every request is checked against the database before anything is sent, so a caller can only ever trigger
// the real email for the real current state, once. Deploy with "Verify JWT" OFF (database triggers call it).
// Secrets: RESEND_API_KEY (Resend → API keys). Optional: MAIL_FROM, APP_URL (first address is used in links).
// Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY automatically.
// ---- layout (same as layout.ts) ----
// ClickSaver email layout: table-based HTML with inline styles so it renders the same in Gmail, Outlook and Apple Mail.
// Used by the notify function and by scripts/email-templates.ts (which writes the Supabase Auth templates).

const BRAND = {
  ink: '#23213A', ink2: '#5D5976', ink3: '#8B87A3', line: '#E3DFEF', milk: '#F7F6FB', plum: '#6B4FD8',
  logo: 'https://clicksaver.org/assets/brand/social/logo.png', site: 'https://clicksaver.org',
  font: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
};

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const B = BRAND;
const p = (html: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:${B.ink2}">${html}</p>`;
const button = (href: string, label: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="border-radius:12px;background:${B.ink}"><a href="${href}" style="display:inline-block;padding:14px 26px;font-family:${B.font};font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:12px">${esc(label)}</a></td></tr></table>`;
const code = (c: string, note = 'This code expires in 1 hour.') =>
  `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:4px 0 24px"><tr><td style="background:${B.milk};border:1px solid ${B.line};border-radius:14px;padding:18px 20px;text-align:center">
<div style="font-size:13px;color:${B.ink3};margin-bottom:6px">Or enter this code</div>
<div style="font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:30px;letter-spacing:8px;font-weight:700;color:${B.ink}">${c}</div>
<div style="font-size:12.5px;color:${B.ink3};margin-top:6px">${esc(note)}</div></td></tr></table>`;
const rows = (items: [string, string][]) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:4px 0 24px;border:1px solid ${B.line};border-radius:14px;border-collapse:separate">${items.map(([k, v], i) =>
    `<tr><td style="padding:12px 16px;font-size:14px;color:${B.ink3};${i ? `border-top:1px solid ${B.line};` : ''}">${esc(k)}</td><td style="padding:12px 16px;font-size:14px;font-weight:600;color:${B.ink};text-align:right;${i ? `border-top:1px solid ${B.line};` : ''}">${v}</td></tr>`).join('')}</table>`;
const small = (html: string) => `<p style="margin:0 0 12px;font-size:13px;line-height:1.55;color:${B.ink3}">${html}</p>`;
const linkFallback = (href: string) => small(`Button not working? Paste this link into your browser:<br><a href="${href}" style="color:${B.plum};word-break:break-all">${href}</a>`);

function layout({ preheader, title, body, footer }: { preheader: string; title: string; body: string; footer?: string }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:${B.milk};font-family:${B.font};-webkit-font-smoothing:antialiased">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${B.milk}"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:560px">
<tr><td style="padding:0 4px 20px"><a href="${B.site}" style="text-decoration:none;color:${B.ink}"><img src="${B.logo}" width="32" height="32" alt="" style="vertical-align:middle;border-radius:9px;border:0"> <span style="vertical-align:middle;font-size:19px;font-weight:700;letter-spacing:-0.3px;color:${B.ink}">clicksaver</span></a></td></tr>
<tr><td style="background:#ffffff;border:1px solid ${B.line};border-radius:20px;padding:36px 36px 22px">
<h1 style="margin:0 0 16px;font-size:26px;line-height:1.2;letter-spacing:-0.4px;color:${B.ink};font-weight:700">${esc(title)}</h1>
${body}
</td></tr>
<tr><td style="padding:20px 8px 0;font-size:12.5px;line-height:1.6;color:${B.ink3};text-align:center">${footer ?? 'You’re getting this because of your ClickSaver account.'}<br>ClickSaver · <a href="${B.site}" style="color:${B.ink3}">clicksaver.org</a> · <a href="${B.site}/#privacy" style="color:${B.ink3}">Privacy</a></td></tr>
</table></td></tr></table></body></html>`;
}
// ---- end layout ----


const env = (k: string) => Deno.env.get(k);
const SB = env('SUPABASE_URL')!;
const SR = env('SUPABASE_SERVICE_ROLE_KEY')!;
const APP = (env('APP_URL') || 'https://clicksaver.org').split(',')[0].trim().replace(/\/+$/, '');
const FROM = env('MAIL_FROM') || 'ClickSaver <hello@clicksaver.org>';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

async function db(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { ...init, headers: { apikey: SR, Authorization: `Bearer ${SR}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(`database ${r.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}
const one = async (path: string) => ((await db(path)) || [])[0] || null;

// Records the email before sending; returns false if this exact email was already sent.
async function claim(kind: string, ref: string, meta: Record<string, unknown> = {}) {
  const rows = await db('email_log?on_conflict=kind,ref', { method: 'POST', headers: { Prefer: 'return=representation,resolution=ignore-duplicates' }, body: JSON.stringify({ kind, ref, meta }) });
  return Array.isArray(rows) && rows.length > 0;
}
const unclaim = (kind: string, ref: string) => db(`email_log?kind=eq.${encodeURIComponent(kind)}&ref=eq.${encodeURIComponent(ref)}`, { method: 'DELETE' }).catch(() => null);

async function send(to: string | string[], subject: string, html: string, idem: string) {
  const key = env('RESEND_API_KEY');
  if (!key) throw new Error('RESEND_API_KEY is not set');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': idem.slice(0, 256) },
    body: JSON.stringify({ from: FROM, to, subject, html }),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).id as string;
}
async function sendOnce(kind: string, ref: string, meta: Record<string, unknown>, to: string | string[], subject: string, html: string) {
  if (!(await claim(kind, ref, meta))) return { skipped: 'already sent' };
  try { return { sent: true, id: await send(to, subject, html, `${kind}:${ref}`) }; }
  catch (e) { await unclaim(kind, ref); throw e; }
}

const firstName = (n: string) => (n || '').trim().split(/\s+/)[0] || '';
async function sha256hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------- welcome
async function welcome(userId: string) {
  if (!UUID.test(userId)) return { skipped: 'bad id' };
  const r = await fetch(`${SB}/auth/v1/admin/users/${userId}`, { headers: { apikey: SR, Authorization: `Bearer ${SR}` } });
  if (!r.ok) return { skipped: 'no user' };
  const u = await r.json();
  if (!u.email || !u.email_confirmed_at) return { skipped: 'not confirmed' };
  const prof = await one(`profiles?id=eq.${userId}&select=name`);
  const name = firstName(prof?.name || u.user_metadata?.name || u.user_metadata?.full_name || '');
  const html = layout({
    preheader: 'Three steps and your first week of posts is ready to approve.',
    title: name ? `Welcome to ClickSaver, ${name}` : 'Welcome to ClickSaver',
    body: p('Your account is ready. Here’s how to get your first week of posts:') +
      rows([
        ['1. Tell us about your business', 'About 3 minutes'],
        ['2. Connect your social accounts', 'Instagram, Facebook, LinkedIn, X'],
        ['3. Approve your first posts', 'Ready by morning'],
      ]) +
      p('Your 14-day free trial starts when you create your workspace. No card is needed.') +
      button(`${APP}/#app`, 'Open ClickSaver') +
      small('Questions? Just reply to this email.'),
  });
  return sendOnce('welcome', userId, {}, u.email, name ? `Welcome to ClickSaver, ${name}` : 'Welcome to ClickSaver', html);
}

// ---------------------------------------------------------------- invitation
const ROLE: Record<string, string> = { owner: 'Owner', admin: 'Admin', editor: 'Editor', client_viewer: 'Client (view and approve)' };
async function invite(id: string, token: string) {
  if (!UUID.test(id) || !/^[0-9a-f]{16,128}$/.test(token || '')) return { skipped: 'bad request' };
  const inv = await one(`invitations?id=eq.${id}&select=id,email,role,status,expires_at,token_hash,workspace_id,invited_by`);
  if (!inv || inv.status !== 'pending' || new Date(inv.expires_at) <= new Date()) return { skipped: 'not pending' };
  if ((await sha256hex(token)) !== inv.token_hash) return { skipped: 'token mismatch' };
  const ws = await one(`workspaces?id=eq.${inv.workspace_id}&select=name`);
  const by = inv.invited_by ? await one(`profiles?id=eq.${inv.invited_by}&select=name,email`) : null;
  const who = by?.name || by?.email || 'A teammate';
  const link = `${APP}/#invite-${token}`;
  const days = Math.max(1, Math.round((new Date(inv.expires_at).getTime() - Date.now()) / 864e5));
  const html = layout({
    preheader: `${who} invited you to ${ws?.name || 'a ClickSaver workspace'}.`,
    title: `Join ${ws?.name || 'your team'} on ClickSaver`,
    body: p(`<b style="color:#23213A">${esc(who)}</b> invited you to the <b style="color:#23213A">${esc(ws?.name || '')}</b> workspace on ClickSaver.`) +
      rows([['Your role', esc(ROLE[inv.role] || inv.role)], ['Invitation for', esc(inv.email)], ['Link expires', `in ${days} day${days === 1 ? '' : 's'}`]]) +
      button(link, 'Accept invitation') + linkFallback(link) +
      small(`Sign in or create an account with ${esc(inv.email)}. The invitation only works for that address. Not expecting this? You can ignore it.`),
    footer: `You’re getting this because ${esc(who)} invited ${esc(inv.email)} to ClickSaver.`,
  });
  return sendOnce('invite', `${id}:${inv.token_hash}`, { workspace_id: inv.workspace_id }, inv.email, `${who} invited you to ${ws?.name || 'ClickSaver'}`, html);
}

// ---------------------------------------------------------------- plan / subscription
const yes = (b: unknown) => (b ? 'Included' : '—');
const num = (n: unknown) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
const bytes = (n: unknown) => { const v = Number(n) || 0; return v >= 1e9 ? `${Math.round(v / 1e9)} GB` : `${Math.round(v / 1e6)} MB`; };
async function plan(wsId: string) {
  if (!UUID.test(wsId)) return { skipped: 'bad id' };
  const ws = await one(`workspaces?id=eq.${wsId}&select=id,name,plan_id`);
  if (!ws || !ws.plan_id || ws.plan_id === 'trial') return { skipped: 'no paid plan' };
  const last = await one(`email_log?kind=eq.plan&meta->>workspace_id=eq.${wsId}&order=sent_at.desc&limit=1&select=meta`);
  if (last?.meta?.plan_id === ws.plan_id) return { skipped: 'already sent for this plan' };
  const pl = await one(`plans?id=eq.${encodeURIComponent(ws.plan_id)}&select=id,name,price,currency,billing_interval,limits`);
  if (!pl) return { skipped: 'unknown plan' };
  const owners = (await db(`workspace_members?workspace_id=eq.${wsId}&role=eq.owner&select=user_id`)) || [];
  if (!owners.length) return { skipped: 'no owner' };
  const people = (await db(`profiles?id=in.(${owners.map((o: { user_id: string }) => o.user_id).join(',')})&select=email,name`)) || [];
  const to = people.map((x: { email: string }) => x.email).filter(Boolean);
  if (!to.length) return { skipped: 'no owner email' };
  const L = pl.limits || {};
  const price = pl.price == null ? 'Price not set' : `${pl.currency === 'USD' ? '$' : (pl.currency || '') + ' '}${Number(pl.price).toLocaleString('en-US')} / ${esc(pl.billing_interval || 'month')}`;
  const html = layout({
    preheader: `${ws.name} is now on ClickSaver ${pl.name}. Here’s what your plan includes.`,
    title: `You’re on ClickSaver ${pl.name}`,
    body: p(`<b style="color:#23213A">${esc(ws.name)}</b> is now on the <b style="color:#23213A">${esc(pl.name)}</b> plan. Thanks for choosing ClickSaver. Here’s everything it includes:`) +
      rows([
        ['Plan', esc(pl.name)], ['Price', price],
        ['Brands', num(L.brands)], ['Social accounts', num(L.channels)],
        ['Scheduled posts per month', num(L.posts)], ['AI credits per month', num(L.ai)], ['AI images per month', num(L.images)],
        ['Team seats', num(L.seats)], ['Storage', bytes(L.storage)],
        ['Autopilot (30-day planning, auto-publish)', yes(L.autopilot)], ['Client approval links', yes(L.client_links)], ['White-label client pages', yes(L.white_label)],
      ]) +
      button(`${APP}/#app-billing`, 'View plan and usage') +
      small('Your plan, usage and invoices are always on the Billing page in ClickSaver. Questions about billing? Reply to this email.'),
    footer: `You’re getting this because you own the ${esc(ws.name)} workspace on ClickSaver.`,
  });
  return sendOnce('plan', `${wsId}:${ws.plan_id}:${Date.now()}`, { workspace_id: wsId, plan_id: ws.plan_id }, to, `You’re on ClickSaver ${pl.name}`, html);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json(405, { error: { message: 'Use POST.' } });
  let b: Record<string, string> = {};
  try { b = await req.json(); } catch { return json(400, { error: { message: 'Send JSON.' } }); }
  try {
    if (b.type === 'welcome') return json(200, await welcome(String(b.user_id || '')));
    if (b.type === 'invite') return json(200, await invite(String(b.invitation_id || ''), String(b.token || '')));
    if (b.type === 'plan') return json(200, await plan(String(b.workspace_id || '')));
    return json(400, { error: { message: 'Unknown type.' } });
  } catch (e) {
    console.error('notify', b.type, e instanceof Error ? e.message : e);
    return json(502, { error: { message: 'The email could not be sent.' } });
  }
});
