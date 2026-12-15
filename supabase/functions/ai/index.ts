// ClickSaver AI function (Supabase Edge Function "ai").
// Every AI feature in the app calls this. It checks who is asking, their role and plan limits,
// adds the brand's AI brief, calls Claude, logs the call to ai_usage and returns the result.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   ANTHROPIC_API_KEY   required
//   AI_MODEL_QUICK / AI_MODEL_DEFAULT / AI_MODEL_COMPLEX   optional model overrides
//   OPENAI_API_KEY      required for "Create image with AI" (Instagram images)
//   OPENAI_IMAGE_MODEL  optional, default gpt-image-2.6-flare
// Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY automatically.
// Deploy with "Verify JWT" turned OFF: this function checks the user's sign-in itself.

const TASKS = new Set([
  'brand_brain', 'weekly_replan', 'explain_chart', 'report_summary', 'inbox_reply', 'repurpose',
  'adapt', 'improve', 'shorten', 'expand', 'hashtags', 'calendar_30', 'agenda_draft', 'assistant',
  'daily_batch', 'regenerate', 'image',
]);
const QUICK_TASKS = new Set(['hashtags', 'explain_chart']);
const MODELS = { quick: 'claude-haiku-5-5', default: 'claude-sonnet-5-5', complex: 'claude-sonnet-5-5' };
const MAX_TOKENS = { quick: 1024, default: 4096, complex: 8192 };
// USD per million tokens (input, output), from Anthropic's pricing page, December 2026
const PRICES: Record<string, [number, number]> = {
  'claude-haiku-5-5': [0.10, 0.50], 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20],
};
const MAX_PROMPT_CHARS = 40000;
const IMAGE_MODEL = 'gpt-image-2.6-flare';
const IMAGE_BUCKET = 'post-images';
// USD per million tokens (text input, image output) for OpenAI image models, December 2026
const IMAGE_PRICES: Record<string, [number, number]> = { 'gpt-image-2.6': [5, 30], 'gpt-image-2.5': [5, 30] };
const IMAGE_SIZES: Record<string, string> = { portrait: '1088x1360', square: '1024x1024' }; // 4:5 and 1:1 for Instagram
export const IMAGE_STYLES: Record<string, string> = {
  minimal: 'Minimal: clean composition, generous empty space, one clear subject, a restrained palette of one or two colours, simple modern sans-serif type if any text.',
  playful: 'Funky and playful: bold saturated colours, playful shapes and stickers, energetic composition, fun chunky typography, a sense of humour.',
  aesthetic: 'Aesthetic: a curated lifestyle look, soft natural light, warm muted tones, gentle textures, mood-led and photographic, like a well-styled Instagram grid.',
  educational: 'Educational: a clear tip-card or infographic slide with a short bold headline and two or three very short points, high contrast and easy to read on a phone.',
};
const PER_MINUTE = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

class Fail extends Error {
  status: number; kind: string;
  constructor(status: number, message: string, kind = 'error') { super(message); this.status = status; this.kind = kind; }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

export const SYSTEM_BASE = [
  'You are the writing engine inside ClickSaver, an AI social media manager for small businesses.',
  'Write in the brand\'s voice as described in the brand brief. Be specific to this business; avoid generic filler, clichés and empty hype.',
  'Never invent facts about the business (prices, opening hours, offers, awards, statistics). If a fact is needed and not given, write around it.',
  'Respect each platform\'s character limits and conventions exactly when they are given.',
  'Never write content that is unlawful, hateful, harassing, sexual, deceptive or that impersonates someone. If asked, reply briefly that ClickSaver can\'t write that.',
  'Follow the output format the request asks for exactly, with no preface or explanation unless asked.',
].join('\n');

export function priceOf(model: string, inTok: number, outTok: number) {
  let p = PRICES[model];
  if (!p) return null;
  if (model === 'claude-haiku-5-5' && inTok > 100000) p = [0.5, 2.5];
  return Math.round(((inTok * p[0] + outTok * p[1]) / 1e6) * 1e6) / 1e6;
}

export function extractJson(text: string) {
  let t = String(text || '').trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const start = t.search(/[\[{]/);
  if (start > 0) t = t.slice(start);
  const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (end >= 0) t = t.slice(0, end + 1);
  return JSON.parse(t);
}

// ---------------------------------------------------------------- dependencies (real ones at the bottom; tests pass fakes)
export type Deps = {
  env: (k: string) => string | undefined;
  fetch: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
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
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`; // legacy JWT keys also go in Authorization
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await deps.fetch(`${url}${path}`, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (!r.ok) throw new Fail(500, `The database did not answer (${r.status}). Try again in a moment.`, 'db');
    return r;
  };
  return {
    async select(table: string, query: string) { return await (await call(`/rest/v1/${table}?${query}`)).json(); },
    async rpc(fn: string, args: unknown) {
      return await (await call(`/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })).json();
    },
    async insert(table: string, row: unknown) {
      await call(`/rest/v1/${table}`, { method: 'POST', body: JSON.stringify(row), headers: { Prefer: 'return=minimal' } });
    },
    async count(table: string, query: string) {
      const r = await call(`/rest/v1/${table}?${query}&select=id`, { headers: { Prefer: 'count=exact', Range: '0-0' } });
      const cr = r.headers.get('content-range') || '';
      return Number(cr.split('/')[1] || 0);
    },
    async upload(bucket: string, path: string, bytes: Uint8Array, type: string) {
      await call(`/storage/v1/object/${bucket}/${path}`, { method: 'POST', body: bytes, headers: { 'Content-Type': type, 'x-upsert': 'false' } });
    },
    async sign(bucket: string, path: string, seconds: number) {
      const r = await call(`/storage/v1/object/sign/${bucket}/${path}`, { method: 'POST', body: JSON.stringify({ expiresIn: seconds }) });
      const d = await r.json();
      const rel = d.signedURL || d.signedUrl || '';
      return rel.startsWith('http') ? rel : `${url}/storage/v1${rel.startsWith('/') ? '' : '/'}${rel}`;
    },
    async user(token: string) {
      const r = await deps.fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
      if (!r.ok) return null;
      const u = await r.json();
      return u && u.id ? u : null;
    },
  };
}

// ---------------------------------------------------------------- Claude
async function claude(deps: Deps, model: string, system: string, messages: unknown[], maxTokens: number) {
  const key = deps.env('ANTHROPIC_API_KEY');
  if (!key) throw new Fail(503, 'AI isn\'t set up on the server yet.', 'not_configured');
  let last: Fail | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90000);
    try {
      const r = await deps.fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: maxTokens, system, messages }),
      });
      if (r.ok) {
        const data = await r.json();
        const text = (data.content || []).filter((b: { type: string }) => b.type === 'text').map((b: { text: string }) => b.text).join('');
        return { text, inTok: data.usage?.input_tokens || 0, outTok: data.usage?.output_tokens || 0, stop: data.stop_reason };
      }
      if (r.status === 401 || r.status === 403) throw new Fail(503, 'The AI key on the server was rejected. Check ANTHROPIC_API_KEY.', 'bad_key');
      if (r.status === 400) throw new Fail(400, 'That request was too large or not valid for the AI. Try a shorter text.', 'bad_request');
      last = new Fail(r.status === 429 ? 429 : 502, r.status === 429 ? 'The AI is busy right now. Try again in a minute.' : 'The AI provider did not answer.', r.status === 429 ? 'rate_limited' : 'provider');
    } catch (e) {
      if (e instanceof Fail && (e.kind === 'bad_key' || e.kind === 'bad_request' || e.kind === 'not_configured')) throw e;
      last = e instanceof Fail ? e : new Fail(504, 'The AI took too long to answer.', 'timeout');
    } finally { clearTimeout(timer); }
    if (attempt === 0) await deps.sleep(1500);
  }
  throw last!;
}

// ---------------------------------------------------------------- images: Claude writes the prompt, OpenAI draws it
function b64ToBytes(b64: string) {
  const bin = atob(b64); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function openaiImage(deps: Deps, model: string, prompt: string, size: string) {
  const key = deps.env('OPENAI_API_KEY');
  if (!key) throw new Fail(503, 'Image creation isn\'t set up on the server yet.', 'not_configured_image');
  const send = (sz: string) => deps.fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, size: sz, quality: 'medium', output_format: 'jpeg', output_compression: 90, moderation: 'auto', n: 1 }),
  });
  let r = await send(size), used = size;
  if (r.status === 400 && size !== '1024x1024') {
    const err = await r.clone().json().catch(() => ({}));
    if (/size/i.test(JSON.stringify(err))) { used = '1024x1024'; r = await send(used); }
  }
  if (r.status === 429) { await deps.sleep(2000); r = await send(used); }
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    const msg = String(err?.error?.message || ''); const code = String(err?.error?.code || '');
    if (r.status === 401) throw new Fail(503, 'The OpenAI key on the server was rejected. Check OPENAI_API_KEY.', 'bad_key');
    if (r.status === 403 || /verif/i.test(msg)) throw new Fail(503, 'OpenAI needs your organization to be verified before it makes images (OpenAI dashboard → Settings → Organization).', 'openai_verify');
    if (code === 'moderation_blocked' || /safety|moderation/i.test(msg)) throw new Fail(422, 'The image request was blocked by the safety filter. Try different wording.', 'blocked');
    if (r.status === 429) throw new Fail(429, 'The image service is busy. Try again in a minute.', 'rate_limited');
    throw new Fail(502, 'The image service did not answer. Try again.', 'provider');
  }
  const data = await r.json();
  const b64 = data?.data?.[0]?.b64_json;
  if (!b64) throw new Fail(502, 'The image service returned no image. Try again.', 'empty');
  const [w, h] = used.split('x').map(Number);
  return { bytes: b64ToBytes(b64), width: w, height: h, inTok: data?.usage?.input_tokens || 0, outTok: data?.usage?.output_tokens || 0 };
}

export function imagePrice(model: string, inTok: number, outTok: number) {
  const k = Object.keys(IMAGE_PRICES).find((p) => model.startsWith(p));
  if (!k || (!inTok && !outTok)) return null;
  const [pi, po] = IMAGE_PRICES[k];
  return Math.round(((inTok * pi + outTok * po) / 1e6) * 1e6) / 1e6;
}

async function makeImage(deps: Deps, D: ReturnType<typeof db>, body: Record<string, unknown>, system: string,
  userId: string, wsId: string, brandId: string | null, rec: Record<string, unknown>, t0: number) {
  const imageModel = deps.env('OPENAI_IMAGE_MODEL') || IMAGE_MODEL;
  rec.model = imageModel;
  if (!deps.env('OPENAI_API_KEY')) throw new Fail(503, 'Image creation isn\'t set up on the server yet.', 'not_configured_image');
  // monthly image allowance (separate from AI writing credits)
  const limit = Number(await D.rpc('plan_limit', { ws: wsId, key: 'images' })) || 0;
  const used = Number(await D.rpc('images_used_this_month', { p_ws: wsId })) || 0;
  if (used >= limit) throw new Fail(402, `You've used all ${limit} AI images this month. Upgrade to make more.`, 'limit');

  const style = IMAGE_STYLES[String(body.style)] ? String(body.style) : 'minimal';
  const shape = body.shape === 'square' ? 'square' : 'portrait';
  let prompt = typeof body.image_prompt === 'string' ? body.image_prompt.trim().slice(0, 4000) : '';
  let alt = '';
  if (!prompt) {
    // Claude writes the image prompt from the brand brief, the chosen style and the post
    const ask = [
      'Write a prompt for an AI image generator to create the image for an Instagram post.',
      `Visual style: ${IMAGE_STYLES[style]}`,
      `Format: ${shape === 'square' ? 'square 1:1' : 'portrait 4:5'} Instagram feed image.`,
      body.prompt ? `The post caption:\n${String(body.prompt).slice(0, 3000)}` : 'There is no caption yet: choose a strong idea for this business from the brand brief.',
      body.note ? `The user asked for: ${String(body.note).slice(0, 500)}` : '',
      'Rules: describe the scene, subject, composition, colours, lighting and mood precisely. If the image needs words on it, give the exact words in quotes, at most 8 words. No logos or trademarks of other companies, no real or famous people, no copyrighted characters, nothing that misrepresents the business\'s real products or prices.',
      'Return JSON: {"prompt": the full image prompt (60-150 words), "alt_text": a one-sentence description of the image for screen readers}.',
    ].filter(Boolean).join('\n\n');
    const model = deps.env('AI_MODEL_DEFAULT') || MODELS.default;
    const sys = system + '\n\nReturn only valid JSON. No markdown fences, no text before or after the JSON.';
    const tc = deps.now();
    const res = await claude(deps, model, sys, [{ role: 'user', content: ask }], 1024);
    let out: { prompt?: string; alt_text?: string };
    try { out = extractJson(res.text); } catch { throw new Fail(502, 'The AI couldn\'t write an image prompt. Try again.', 'bad_output'); }
    prompt = String(out.prompt || '').trim(); alt = String(out.alt_text || '').trim().slice(0, 300);
    if (!prompt) throw new Fail(502, 'The AI couldn\'t write an image prompt. Try again.', 'bad_output');
    await D.insert('ai_usage', { workspace_id: wsId, brand_id: brandId, user_id: userId, task: 'image_prompt', model, input_tokens: res.inTok,
      output_tokens: res.outTok, cost_usd: priceOf(model, res.inTok, res.outTok), latency_ms: deps.now() - tc, success: true }).catch(() => {});
  }

  const img = await openaiImage(deps, imageModel, prompt, IMAGE_SIZES[shape]);
  const path = `${wsId}/${brandId || 'workspace'}/${crypto.randomUUID()}.jpg`;
  await D.upload(IMAGE_BUCKET, path, img.bytes, 'image/jpeg');
  const url = await D.sign(IMAGE_BUCKET, path, 60 * 60 * 24 * 7);
  Object.assign(rec, { success: true, input_tokens: img.inTok, output_tokens: img.outTok, cost_usd: imagePrice(imageModel, img.inTok, img.outTok), latency_ms: deps.now() - t0 });
  await D.insert('ai_usage', rec).catch(() => {});
  return json(200, { output: { url, path, prompt, alt_text: alt, width: img.width, height: img.height }, usage: { ...rec, created_at: new Date(deps.now()).toISOString() } });
}

// ---------------------------------------------------------------- the request
export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return json(405, { error: { message: 'Use POST.' } });
  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > 200000) throw new Error();
    body = JSON.parse(raw);
  } catch { return json(400, { error: { message: 'The request was not valid.' } }); }

  // anyone may ask whether AI is configured (used to show "AI not set up" in the app)
  if (body.task === 'status') return json(200, { configured: !!deps.env('ANTHROPIC_API_KEY') });

  const D = db(deps);
  const t0 = deps.now();
  const rec: Record<string, unknown> = { task: String(body.task || ''), model: '', input_tokens: 0, output_tokens: 0, success: false };
  let logIt = false;
  try {
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const user = token ? await D.user(token) : null;
    if (!user) throw new Fail(401, 'Sign in again to use AI.', 'auth');

    const task = String(body.task || '');
    if (!TASKS.has(task)) throw new Fail(400, 'Unknown AI task.', 'bad_request');
    const wsId = String(body.workspace_id || '');
    const brandId = body.brand_id ? String(body.brand_id) : null;
    if (!UUID.test(wsId) || (brandId && !UUID.test(brandId))) throw new Fail(400, 'Missing workspace.', 'bad_request');
    const tier = QUICK_TASKS.has(task) ? 'quick' : (['quick', 'default', 'complex'].includes(String(body.tier)) ? String(body.tier) : 'default');

    // the request: one prompt, or a short conversation (assistant)
    let messages: { role: string; content: string }[];
    if (Array.isArray(body.messages)) {
      messages = (body.messages as { role: string; content: unknown }[]).slice(-20)
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content)
        .map((m) => ({ role: m.role, content: String(m.content) }));
      while (messages.length && messages[0].role !== 'user') messages.shift();
    } else {
      messages = [{ role: 'user', content: String(body.prompt || '') }];
    }
    const size = messages.reduce((a, m) => a + m.content.length, 0);
    if (task === 'image' && !messages[0]?.content.trim()) messages = [{ role: 'user', content: '(image request)' }];
    if (!messages.length || !messages[0].content.trim()) throw new Fail(400, 'There was nothing to send to the AI.', 'bad_request');
    if (size > MAX_PROMPT_CHARS) throw new Fail(413, 'That text is too long for one AI request. Shorten it and try again.', 'too_long');

    // who may use AI here
    const mem = await D.select('workspace_members', `workspace_id=eq.${wsId}&user_id=eq.${user.id}&select=id,role,brand_access`);
    const m = mem[0];
    if (!m) throw new Fail(403, 'You\'re not a member of this workspace.', 'forbidden');
    if (!['owner', 'admin', 'editor'].includes(m.role)) throw new Fail(403, 'Your role can\'t use AI tools in this workspace.', 'forbidden');
    rec.workspace_id = wsId; rec.user_id = user.id;
    if (brandId) {
      const br = await D.select('brands', `id=eq.${brandId}&workspace_id=eq.${wsId}&select=id`);
      if (!br.length) throw new Fail(404, 'That brand doesn\'t exist in this workspace.', 'forbidden');
      if (m.role === 'editor' && m.brand_access === 'selected') {
        const a = await D.select('member_brand_access', `member_id=eq.${m.id}&brand_id=eq.${brandId}&select=brand_id`);
        if (!a.length) throw new Fail(403, 'You don\'t have access to this brand.', 'forbidden');
      }
      rec.brand_id = brandId;
    }

    // plan, trial and limits
    const ws = (await D.select('workspaces', `id=eq.${wsId}&select=plan_id,trial_ends_at`))[0];
    if (ws?.plan_id === 'trial' && ws.trial_ends_at && Date.parse(ws.trial_ends_at) < deps.now()) {
      throw new Fail(402, 'Your free trial has ended. Choose a plan to keep using AI.', 'limit');
    }
    const limit = Number(await D.rpc('plan_limit', { ws: wsId, key: 'ai' })) || 0;
    const used = Number(await D.rpc('ai_used_this_month', { p_ws: wsId })) || 0;
    if (used >= limit) throw new Fail(402, `You've used all ${limit} AI credits this month. Upgrade to keep using AI.`, 'limit');
    const since = new Date(deps.now() - 60000).toISOString();
    if (await D.count('ai_usage', `user_id=eq.${user.id}&created_at=gte.${since}`) >= PER_MINUTE) {
      throw new Fail(429, 'That\'s a lot of AI requests in a minute. Wait a moment and try again.', 'rate_limited');
    }

    // the brand brief makes every answer specific to this business
    let system = SYSTEM_BASE;
    if (brandId) {
      const brief = await D.rpc('build_brief', { p_brand: brandId });
      if (typeof brief === 'string' && brief.trim()) system += '\n\n=== BRAND BRIEF ===\n' + brief.trim();
    }
    if (task === 'image') { logIt = true; return await makeImage(deps, D, body, system, user.id, wsId, brandId, rec, t0); }
    const wantJson = !!body.json;
    if (wantJson) system += '\n\nReturn only valid JSON. No markdown fences, no text before or after the JSON.';

    const model = deps.env('AI_MODEL_' + tier.toUpperCase()) || MODELS[tier as keyof typeof MODELS];
    rec.model = model; logIt = true;
    let res = await claude(deps, model, system, messages, MAX_TOKENS[tier as keyof typeof MAX_TOKENS]);
    let inTok = res.inTok, outTok = res.outTok;
    let output: unknown = res.text;
    if (wantJson) {
      try { output = extractJson(res.text); } catch {
        res = await claude(deps, model, system, [...messages, { role: 'assistant', content: res.text },
          { role: 'user', content: 'That was not valid JSON. Send the same answer again as valid JSON only.' }], MAX_TOKENS[tier as keyof typeof MAX_TOKENS]);
        inTok += res.inTok; outTok += res.outTok;
        try { output = extractJson(res.text); } catch { throw new Fail(502, 'The AI answer was not in the expected format. Try again.', 'bad_output'); }
      }
    }
    if (!wantJson && !String(output).trim()) throw new Fail(502, 'The AI returned nothing. Try again.', 'empty');
    Object.assign(rec, { success: true, input_tokens: inTok, output_tokens: outTok, cost_usd: priceOf(model, inTok, outTok) });
    rec.latency_ms = deps.now() - t0;
    await D.insert('ai_usage', rec).catch(() => {});
    return json(200, { output, usage: { ...rec, created_at: new Date(deps.now()).toISOString() } });
  } catch (e) {
    const f = e instanceof Fail ? e : new Fail(500, 'Something went wrong with AI. Try again.', 'error');
    if (logIt && rec.workspace_id) {
      Object.assign(rec, { success: false, failure_kind: f.kind, failure_summary: f.message.slice(0, 300), latency_ms: deps.now() - t0 });
      await D.insert('ai_usage', rec).catch(() => {});
    }
    return json(f.status, { error: { message: f.message, kind: f.kind } });
  }
}

// ---------------------------------------------------------------- Supabase runtime
type DenoLike = { serve: (h: (r: Request) => Promise<Response>) => void; env: { get: (k: string) => string | undefined } };
const DenoRT = (globalThis as unknown as { Deno?: DenoLike }).Deno;
if (DenoRT) {
  const deps: Deps = { env: (k) => DenoRT.env.get(k), fetch: (...a) => fetch(...a), now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  DenoRT.serve((req) => handle(req, deps));
}
