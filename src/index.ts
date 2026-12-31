import { AuthorizationError, CimdFetchError, OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { env as globals } from 'cloudflare:workers';
import { clearCookie, EXT, getTz, HOUR, id, mediaStream, NetError, safeEqual, saveMedia, sessionCookie, setTz, signedIn, UserError, type Env, type Media } from './core.ts';
import { mcpHandler, saveAndMaybePublish } from './mcp.ts';
import { networks, needsApp } from './networks/index.ts';
import { hostedNetworks } from './networks/zernio.ts';
import { analytics, connectHosted, connectWith, deletePost, finishConnect, finishConnectHosted, getApp, hasHostedKey, listAccounts, listPosts, redirectUri, removeAccount, retryPost, saveApp, saveHostedKey, startConnect, syncAccount, tick } from './service.ts';
import page from './ui.html';

const BASE = (globals as unknown as Env).BASE_URL;
const esc = (v: string) => v.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const base = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' };

function small(title: string, body: string, status = 200, headers = new Headers()) {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  for (const [k, v] of Object.entries(base)) headers.set(k, v);
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><style>
    :root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem}h1{font-size:1.4rem;line-height:1.25}
    input[type=password]{font:inherit;width:100%;box-sizing:border-box;padding:.65rem;margin:.4rem 0 1rem;border:1px solid #888;border-radius:6px}
    button{font:inherit;padding:.6rem 1.1rem;border-radius:6px;border:1px solid #888;background:none;color:inherit;cursor:pointer}button.main{background:#1d4d3f;border-color:#1d4d3f;color:#fff}
    :focus-visible{outline:2px solid #2f8f73;outline-offset:2px}.warn{border-left:3px solid #b7791f;padding-left:.8rem}</style>${body}</html>`, { status, headers });
}
const loginPage = (next: string, wrong = false) => small('Sign in to Postdeck', `<h1>Sign in to Postdeck</h1>${wrong ? '<p class="warn" role="alert">That key isn\'t right.</p>' : ''}
  <form method="post" action="/login"><input type="hidden" name="next" value="${esc(next)}"><label>Access key<input type="password" name="key" autocomplete="current-password" autofocus required></label><button class="main">Sign in</button></form>`, wrong ? 401 : 200);
const localPath = (p: string) => { try { const u = new URL(p, BASE); return u.origin === new URL(BASE).origin ? u.pathname + u.search + u.hash : '/'; } catch { return '/'; } };

// ---------- approving Claude ----------
async function authorize(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url), oauth = env.OAUTH_PROVIDER;
  if (!(await signedIn(req, env))) return req.method === 'GET' ? loginPage(url.pathname + url.search) : small('Signed out', '<h1>You were signed out</h1><p>Start again from Claude.</p>', 401);
  try {
    if (req.method === 'POST') {
      const form = await req.formData(), handle = String(form.get('handle'));
      if (form.get('decision') !== 'approve') return new Response(null, { status: 302, headers: (await oauth.denyConsent(req, handle)).headers });
      const ok = await oauth.approveConsent(req, handle, { scope: ['postdeck'] });
      const { redirectTo } = await oauth.completeAuthorization({ request: ok.request, userId: 'owner', metadata: {}, scope: ok.request.scope, props: { userId: 'owner' } });
      ok.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: ok.headers });
    }
    const r = await oauth.parseAuthRequest(req), d = await oauth.describeConsent(r), consent = await oauth.beginConsent(r);
    return small('Connect to Postdeck', `<h1>Let ${esc(d.clientName)} use Postdeck?</h1>
      <p>It will be able to publish, schedule and delete posts for every account you've connected, and read their analytics.</p>
      <p>${d.clientDomain ? `Published by <b>${esc(d.clientDomain)}</b>.` : 'This app registered itself, so its name isn\'t verified.'} Access goes to <b>${esc(d.redirectHost)}</b>.</p>
      ${d.redirectIsLoopback ? '<p class="warn">That is an app on your own computer. Continue only if you just started this from there.</p>' : ''}
      <form method="post"><input type="hidden" name="handle" value="${esc(consent.handle)}"><button class="main" name="decision" value="approve">Allow</button> <button name="decision" value="deny">Don't allow</button></form>`, 200, consent.headers);
  } catch (e) {
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError || e instanceof CimdFetchError) return small('Can\'t connect', `<h1>Can't connect</h1><p>${esc(e instanceof AuthorizationError ? e.description : 'That app could not be verified.')}</p>`, 400);
    throw e;
  }
}

// ---------- media, public by unguessable link so the networks can fetch it ----------
async function media(req: Request, env: Env, mid: string): Promise<Response> {
  const m = await env.DB.prepare('SELECT * FROM media WHERE id=?').bind(mid).first<Media>();
  if (!m) return new Response('Not found', { status: 404 });
  const headers = new Headers({ 'Content-Type': m.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
  let from = 0, to = m.size, status = 200;
  const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range') ?? '');
  if (r && (r[1] || r[2])) {
    from = r[1] ? +r[1] : Math.max(0, m.size - +r[2]);
    to = r[1] && r[2] ? Math.min(+r[2] + 1, m.size) : m.size;
    if (from >= to) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${m.size}` } });
    headers.set('Content-Range', `bytes ${from}-${to - 1}/${m.size}`);
    status = 206;
  }
  headers.set('Content-Length', String(to - from));
  return new Response(req.method === 'HEAD' ? null : mediaStream(env, m, from, to), { status, headers });
}

// ---------- dashboard API ----------
async function dashboard(req: Request, env: Env, ctx: ExecutionContext, path: string): Promise<unknown> {
  const q = new URL(req.url).searchParams;
  const body = async () => (await req.json().catch(() => { throw new UserError('Bad request.'); })) as any;
  const [what, arg, act] = path.split('/').map(decodeURIComponent);
  switch (`${req.method} ${what}`) {
    case 'GET state': {
      const apps = (await env.DB.prepare('SELECT network, client_id, extra FROM apps').all<any>()).results;
      return {
        tz: await getTz(env), tzSet: !!(await env.DB.prepare("SELECT 1 FROM settings WHERE key='tz'").first()), mcp: `${env.BASE_URL}/mcp`, oneClick: await hasHostedKey(env), accounts: await listAccounts(env),
        networks: Object.entries(networks).map(([key, n]) => {
          const a = apps.find(x => x.network === key);
          return { id: key, label: n.label, needsApp: needsApp(key), oneClick: hostedNetworks.includes(key), app: a && { client_id: a.client_id, extra: JSON.parse(a.extra) }, redirect: redirectUri(env, key), token: !!n.connect && needsApp(key), maxText: key === 'x' ? 280 : n.maxText };
        }),
      };
    }
    case 'PUT settings': return setTz(env, (await body()).tz);
    case 'PUT apps': { const b = await body(); return saveApp(env, arg, b.client_id, b.secret, { verify: String(b.verify ?? '').replace(/^.*=/, '').trim() || undefined }); }
    case 'PUT oneclick': return saveHostedKey(env, (await body()).key);
    case 'POST connect': { const n = networks[arg]; const b = await body(); if (b.oneClick) return connectHosted(env, arg); return n?.start && !b.token ? { url: await startConnect(env, arg, b) } : { connected: await connectWith(env, arg, b) }; }
    case 'DELETE accounts': return removeAccount(env, arg);
    case 'POST accounts': return syncAccount(env, arg);
    case 'GET posts': return listPosts(env, { status: q.get('status') ?? undefined, from: Number(q.get('from')) || undefined, to: Number(q.get('to')) || undefined, limit: 300 });
    case 'POST posts':
      if (arg && act === 'retry') return retryPost(env, arg);
      return saveAndMaybePublish(env, await body(), 'dashboard', arg, ctx);
    case 'DELETE posts': return deletePost(env, arg);
    case 'POST media': if (!req.body) throw new UserError('That file is empty.'); return saveMedia(env, req.body, req.headers.get('Content-Type') ?? '', q.get('alt')).then(m => ({ id: m.id, type: m.mime, url: `/m/${m.id}.${EXT[m.mime]}` }));
    case 'GET analytics': return analytics(env, Number(q.get('days')) || 30);
  }
  throw new UserError('Not found.', 404);
}

const site = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url), path = url.pathname;
    try {
      if (path === '/authorize') return await authorize(req, env);
      if (path.startsWith('/m/') && ['GET', 'HEAD'].includes(req.method)) return await media(req, env, path.slice(3).replace(/\.\w+$/, ''));
      const tk = /^\/(?:m\/)?tiktok(\w+)\.txt$/.exec(path);
      if (tk) return (await getApp(env, 'tiktok'))?.extra.verify === tk[1] ? new Response(`tiktok-developers-site-verification=${tk[1]}`) : new Response('Not found', { status: 404 });
      if (path === '/login' && req.method === 'POST') {
        const f = await req.formData(), next = localPath(String(f.get('next') ?? '/'));
        if (!(await safeEqual(String(f.get('key') ?? '').trim(), env.ACCESS_KEY))) return loginPage(next, true);
        return new Response(null, { status: 303, headers: { Location: next, 'Set-Cookie': await sessionCookie(env) } });
      }
      const mine = await signedIn(req, env);
      if (path.startsWith('/oauth/callback/')) {
        if (!mine) return loginPage(path + url.search);
        const why = url.searchParams.get('error_message') ?? url.searchParams.get('error_description') ?? url.searchParams.get('error');
        if (why) throw new UserError(`The network said: ${why}`);
        const state = url.searchParams.get('state') ?? '';
        if (path === '/oauth/callback/zernio') await finishConnectHosted(env, state);
        else await finishConnect(env, path.slice(16), state, url.searchParams.get('code') ?? '');
        return new Response(null, { status: 303, headers: { Location: '/#accounts' } });
      }
      if (path.startsWith('/api/')) {
        if (!mine) return Response.json({ error: 'You were signed out. Reload the page.' }, { status: 401, headers: base });
        // Other sites can't set this header on a request that carries the session cookie.
        if (req.method !== 'GET' && req.headers.get('X-Postdeck') !== '1') return Response.json({ error: 'Blocked.' }, { status: 403, headers: base });
        return Response.json((await dashboard(req, env, ctx, path.slice(5))) ?? { ok: true }, { headers: base });
      }
      if (path === '/logout' && req.method === 'POST') return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': clearCookie } });
      if (path !== '/') return new Response('Not found', { status: 404 });
      if (!mine) return loginPage('/');
      const nonce = id(16);
      return new Response(page.replaceAll('__NONCE__', nonce), { headers: { ...base, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' https: data: blob:; media-src 'self' blob:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` } });
    } catch (e) {
      const err = e as Error, status = e instanceof UserError ? e.status : e instanceof NetError ? 502 : 500;
      if (status === 500) console.error(JSON.stringify({ event: 'request_failed', path, message: err.message }));
      const message = status === 500 ? 'Something broke on our side. The Worker\'s logs have the details.' : err.message;
      // 401 is kept for "signed out": a network rejecting its own sign-in is a different thing.
      if (path.startsWith('/api/')) return Response.json({ error: message }, { status: status === 401 ? 409 : status, headers: base });
      return small('That didn\'t work', `<h1>That didn't work</h1><p>${esc(message)}</p><p><a href="/#accounts">Back to accounts</a></p>`, status);
    }
  },
};

const provider = new OAuthProvider<Env>({
  apiRoute: '/mcp', apiHandler: mcpHandler as any, defaultHandler: site as any,
  authorizeEndpoint: '/authorize', tokenEndpoint: '/token', clientRegistrationEndpoint: '/register',
  scopesSupported: ['postdeck'], requiredScopes: ['postdeck'],
  resourceMetadata: { resource: `${BASE}/mcp`, authorization_servers: [BASE] },
  clientIdMetadataDocumentEnabled: true, accessTokenTTL: HOUR / 1000, refreshTokenTTL: 90 * 86400,
});

export default {
  fetch: (req, env, ctx) => provider.fetch(req, env, ctx),
  scheduled: (_c, env) => tick(env),
} satisfies ExportedHandler<Env>;
