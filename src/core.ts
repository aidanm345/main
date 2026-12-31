import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  MEDIA: KVNamespace;
  BASE_URL: string;
  LINKEDIN_VERSION: string;
  META_VERSION: string;
  ACCESS_KEY: string;
  ENC_KEY: string;
  OAUTH_PROVIDER: OAuthHelpers;
}

/** An error whose message is written for the person using Postdeck. */
export class UserError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const id = (bytes = 9) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

export function b64url(buf: Uint8Array | ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(buf as ArrayBuffer)) s += String.fromCharCode(b);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
const unb64 = (s: string) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
const utf8 = (s: string) => new TextEncoder().encode(s);
export const sha256 = (s: string) => crypto.subtle.digest('SHA-256', utf8(s));

export async function safeEqual(a: string, b: string): Promise<boolean> {
  return crypto.subtle.timingSafeEqual(await sha256(a), await sha256(b));
}

const encKey = (env: Env) => crypto.subtle.importKey('raw', unb64(env.ENC_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);

export async function seal(env: Env, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encKey(env), utf8(JSON.stringify(value)));
  return `${b64url(iv)}.${b64url(ct)}`;
}
export async function unseal<T>(env: Env, sealed: string): Promise<T> {
  const [iv, ct] = sealed.split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await encKey(env), unb64(ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

// ---- sign-in session: an HMAC-signed expiry in a cookie ----
const COOKIE = '__Host-postdeck';
async function mac(env: Env, msg: string) {
  const key = await crypto.subtle.importKey('raw', utf8(`session:${env.ACCESS_KEY}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, utf8(msg)));
}
export async function sessionCookie(env: Env, days = 30) {
  const exp = String(Date.now() + days * DAY);
  return `${COOKIE}=${exp}.${await mac(env, exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${days * 86400}`;
}
export const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
export async function signedIn(req: Request, env: Env): Promise<boolean> {
  const raw = (req.headers.get('Cookie') ?? '').split(/;\s*/).find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [exp, sig] = (raw ?? '').split('.');
  return !!sig && Number(exp) > Date.now() && (await safeEqual(sig, await mac(env, exp)));
}

// ---- settings and time zones ----
export async function getTz(env: Env): Promise<string> {
  return (await env.DB.prepare("SELECT value FROM settings WHERE key='tz'").first<string>('value')) ?? 'UTC';
}
export async function setTz(env: Env, tz: string) {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw new UserError(`"${tz}" isn't a time zone I know. Use a name like America/New_York.`); }
  await env.DB.prepare("INSERT INTO settings VALUES ('tz', ?) ON CONFLICT (key) DO UPDATE SET value=excluded.value").bind(tz).run();
}
export function zoned(ms: number, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
  }).formatToParts(ms).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), weekday: p.weekday, wall: Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) };
}
/** "2026-01-05T09:00" means 9:00 in the owner's time zone. With an offset or Z, it means exactly that. */
export function parseWhen(s: string, tz: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(s.trim());
  if (!m) throw new UserError(`I couldn't read the time "${s}". Use a form like 2027-01-05T09:00.`);
  const wall = Date.parse(`${m[1]}T${m[2]}${m[3] ?? 'Z'}`);
  if (Number.isNaN(wall)) throw new UserError(`"${s}" isn't a real date.`);
  if (m[3]) return wall;
  let t = wall;
  for (let i = 0; i < 2; i++) t += wall - zoned(t, tz).wall;
  return t;
}

// ---- HTTP to the social networks ----
export class NetError extends Error {
  constructor(message: string, public status: number, public code?: string) { super(message); }
  /** The request may not have been handled at all, so it is worth sending again. */
  get transient() { return this.status === 0 || this.status === 429 || this.status >= 500; }
}
type Init = Omit<RequestInit, 'body'> & { json?: unknown; form?: Record<string, string>; body?: BodyInit; token?: string; timeout?: number };

export async function request(url: string, init: Init = {}): Promise<Response> {
  const { json, form, token, timeout = 60_000, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let body = rest.body;
  if (json !== undefined) { body = JSON.stringify(json); headers.set('Content-Type', 'application/json; charset=UTF-8'); }
  if (form) body = new URLSearchParams(form);
  let res: Response;
  try {
    res = await fetch(url, { ...rest, method: rest.method ?? (body ? 'POST' : 'GET'), headers, body, signal: AbortSignal.timeout(timeout) } as RequestInit);
  } catch (e) {
    throw new NetError(`Couldn't reach ${new URL(url).hostname}: ${(e as Error).message}`, 0);
  }
  if (!res.ok) {
    const text = await res.text();
    let code: unknown;
    try { code = JSON.parse(text)?.error?.code; } catch { /* not JSON */ }
    throw new NetError(describe(text, res.status), res.status, typeof code === 'string' ? code : undefined);
  }
  return res;
}
export async function api<T = any>(url: string, init: Init = {}): Promise<T> {
  const res = await request(url, init);
  const text = await res.text();
  try { return (text ? JSON.parse(text) : {}) as T; } catch { throw new NetError(`${new URL(url).hostname} sent a reply that isn't JSON`, 502); }
}
function describe(body: string, status: number): string {
  let msg = '';
  try {
    const j = JSON.parse(body);
    const e = j.error;
    msg = (typeof e === 'object' && e ? e.error_user_msg || e.message : '') || j.error_description || j.detail || j.message || j.error_message
      || j.errors?.[0]?.message || (typeof e === 'string' ? e : '') || '';
  } catch { /* an HTML error page has nothing worth showing */ }
  return `${String(msg || 'No reason given').slice(0, 400)} (HTTP ${status})`;
}

// ---- media: stored in KV in 4 MiB pieces ----
// 4 MiB is LinkedIn's required part size and fits X's 5 MB limit, so one piece is one upload part there.
export const CHUNK = 4 * 1024 * 1024;
export const MAX_IMAGE = 15 * 1024 * 1024, MAX_VIDEO = 140 * 1024 * 1024;
export const EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov',
};
export interface Media { id: string; mime: string; size: number; chunks: number; alt: string | null; created_at: number }
export const isVideo = (m: Media) => m.mime.startsWith('video/');
export const mediaUrl = (env: Env, m: Pick<Media, 'id' | 'mime'>) => `${env.BASE_URL}/m/${m.id}.${EXT[m.mime]}`;

export async function saveMedia(env: Env, body: ReadableStream<Uint8Array>, mime: string, alt?: string | null): Promise<Media> {
  mime = mime.split(';')[0].trim().toLowerCase();
  if (!EXT[mime]) throw new UserError(`Files of type "${mime || 'unknown'}" aren't supported. Use JPEG, PNG, WebP, GIF, MP4 or MOV.`);
  const max = mime.startsWith('video/') ? MAX_VIDEO : MAX_IMAGE;
  const mid = id(18);
  let buf = new Uint8Array(CHUNK), fill = 0, size = 0, chunks = 0;
  const flush = async () => { await env.MEDIA.put(`${mid}:${chunks++}`, buf.slice(0, fill)); fill = 0; };
  try {
    for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length;
      if (size > max) throw new UserError(`That file is too big. The limit is ${max / 1048576} MB for ${mime.startsWith('video/') ? 'videos' : 'images'}.`);
      for (let o = 0; o < part.length;) {
        const n = Math.min(CHUNK - fill, part.length - o);
        buf.set(part.subarray(o, o + n), fill);
        fill += n; o += n;
        if (fill === CHUNK) await flush();
      }
    }
    if (fill) await flush();
    if (!size) throw new UserError('That file is empty.');
  } catch (e) {
    for (let i = 0; i < chunks; i++) await env.MEDIA.delete(`${mid}:${i}`);
    throw e;
  }
  const m: Media = { id: mid, mime, size, chunks, alt: alt || null, created_at: Date.now() };
  await env.DB.prepare('INSERT INTO media VALUES (?,?,?,?,?,?)').bind(m.id, m.mime, m.size, m.chunks, m.alt, m.created_at).run();
  return m;
}
export async function importMedia(env: Env, url: string): Promise<Media> {
  let u: URL;
  try { u = new URL(url); } catch { throw new UserError(`"${url}" isn't a link.`); }
  if (u.protocol !== 'https:') throw new UserError('Media links must start with https://');
  const res = await fetch(u, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!res?.ok || !res.body) throw new UserError(`Couldn't download ${u.hostname}${u.pathname}${res ? ` (HTTP ${res.status})` : ''}.`);
  return saveMedia(env, res.body, res.headers.get('Content-Type') ?? '');
}
export async function deleteMedia(env: Env, m: Media) {
  for (let i = 0; i < m.chunks; i++) await env.MEDIA.delete(`${m.id}:${i}`);
  await env.DB.prepare('DELETE FROM media WHERE id=?').bind(m.id).run();
}
export async function mediaChunk(env: Env, m: Media, i: number): Promise<ArrayBuffer> {
  const b = await env.MEDIA.get(`${m.id}:${i}`, 'arrayBuffer');
  if (!b) throw new UserError('A media file for this post is no longer stored. Add it again.');
  return b;
}
/** Bytes [start, end) as a stream of known length, so uploads carry a Content-Length. */
export function mediaStream(env: Env, m: Media, start = 0, end = m.size): ReadableStream {
  const { readable, writable } = new FixedLengthStream(end - start);
  (async () => {
    const w = writable.getWriter();
    try {
      for (let i = Math.floor(start / CHUNK); i * CHUNK < end; i++) {
        const c = new Uint8Array(await mediaChunk(env, m, i));
        await w.write(c.subarray(Math.max(0, start - i * CHUNK), Math.min(c.length, end - i * CHUNK)));
      }
      await w.close();
    } catch (e) { await w.abort(e).catch(() => {}); }
  })();
  return readable;
}
export const mediaBlob = async (env: Env, m: Media) =>
  new Blob(await Promise.all(Array.from({ length: m.chunks }, (_, i) => mediaChunk(env, m, i))), { type: m.mime });
