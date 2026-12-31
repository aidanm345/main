import { createExecutionContext, env as rawEnv } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { b64url, CHUNK, mediaStream, parseWhen, saveMedia, seal, sha256, unseal, type Env } from '../src/core.ts';
import worker from '../src/index.ts';
import { facets } from '../src/networks/open.ts';
import { liEscape, ttChunks } from '../src/networks/oauth.ts';
import { analytics, bestTimes, check, connectHosted, connectWith, deletePost, finishConnect, finishConnectHosted, getPost, listAccounts, removeAccount, retryPost, runDue, saveApp, saveHostedKey, savePost, startConnect, syncAccount } from '../src/service.ts';

const env = rawEnv as unknown as Env;
type Call = { url: string; method: string; body: string; headers: Headers };
let calls: Call[] = [];
type Route = [RegExp, (c: Call) => Response | object];
function mock(...routes: Route[]) {
  calls = [];
  vi.stubGlobal('fetch', async (u: string | URL, init: RequestInit = {}) => {
    const req = new Request(u, init as any);
    const c = { url: String(u), method: req.method, headers: req.headers, body: req.body ? new TextDecoder('latin1').decode(await req.arrayBuffer()) : '' };
    calls.push(c);
    const r = routes.find(([re]) => re.test(c.url));
    if (!r) throw new Error(`unexpected request ${c.url}`);
    const out = r[1](c);
    return out instanceof Response ? out : Response.json(out);
  });
}
const jwt = { accessJwt: 'a1', refreshJwt: 'r1', did: 'did:plc:me', handle: 'me.bsky.social' };
const bsky: Route[] = [
  [/createSession/, () => jwt], [/getProfile/, () => ({ displayName: 'Me', followersCount: 120, postsCount: 9 })],
];
const bytes = (n: number) => new Response(new Uint8Array(n).map((_, i) => i % 251)).body!;
async function bluesky() { mock(...bsky); await connectWith(env, 'bluesky', { handle: 'me', password: 'pw' }); return (await listAccounts(env)).find(a => a.network === 'bluesky')!.id; }
async function insta() {
  mock([/me\?/, () => ({ user_id: '77', username: 'me' })]);
  await connectWith(env, 'instagram', { token: 't' });
  return (await listAccounts(env)).find(a => a.network === 'instagram')!.id;
}
const makeDue = () => env.DB.prepare('UPDATE targets SET next_at=0').run();

beforeEach(async () => { for (const t of ['targets', 'posts', 'account_stats', 'remote_posts', 'accounts', 'apps', 'media', 'settings', 'oauth_states']) await env.DB.prepare(`DELETE FROM ${t}`).run(); });
afterEach(() => vi.unstubAllGlobals());

const zAccount = (platform = 'instagram', extra = {}) => ({ id: 'acc1', platform, username: 'me', displayName: 'Me', profilePicture: null, status: 'connected', isEnabled: true, needsReconnection: false, ...extra });
const zProfiles: Route = [/zernio\.com\/v2\/profiles/, () => ({ data: [{ id: 'p1', isDefault: false }, { id: 'p2', isDefault: true }] })];
const leg = (status: string, extra = {}) => ({ id: 'zp1', platforms: [{ status, platformPostId: null, platformPostUrl: null, error: null, ...extra }] });
async function hostedOn(platform = 'instagram') {
  mock(zProfiles, [/v2\/accounts\?/, () => ({ data: [zAccount(platform)] })]);
  await saveHostedKey(env, ' key ');
  return (await listAccounts(env))[0].id;
}
const sentKeys = () => calls.filter(c => c.url.endsWith('/v2/posts') && c.method === 'POST').map(c => c.headers.get('Idempotency-Key'));

describe('one-click sign-in', () => {
  it('saves the key, picks the default profile and brings in connected accounts', async () => {
    await hostedOn();
    expect(await listAccounts(env)).toMatchObject([{ network: 'instagram', handle: '@me', one_click: true }]);
    expect(calls[0].headers.get('Authorization')).toBe('Bearer key');
    expect(JSON.stringify((await env.DB.prepare('SELECT * FROM apps').all()).results)).not.toContain('"key"');
    mock([/profiles/, () => Response.json({ error: { code: 'invalid_credentials', message: 'no' } }, { status: 401 })]);
    await expect(saveHostedKey(env, 'bad')).rejects.toThrow('didn\'t accept that key');
  });
  it('sends the owner to sign in and connects what comes back, once', async () => {
    mock(zProfiles, [/accounts\?/, () => ({ data: [] })]);
    await saveHostedKey(env, 'key');
    mock([/v2\/connections$/, () => ({ id: 'c1', status: 'awaiting_authorization', authUrl: 'https://login.example/', accountIds: [] })],
      [/v2\/connections\/c1/, () => ({ id: 'c1', status: 'connected', accountIds: ['acc1'] })], [/v2\/accounts\/acc1/, () => zAccount('twitter')]);
    expect(await connectHosted(env, 'x')).toEqual({ url: 'https://login.example/' });
    const sent = JSON.parse(calls[0].body), state = new URL(sent.redirectUrl).searchParams.get('state')!;
    expect(sent).toMatchObject({ platform: 'twitter', profileId: 'p2', hostedSelection: true });
    expect(await finishConnectHosted(env, state)).toEqual(['@me']);
    await expect(finishConnectHosted(env, state)).rejects.toThrow('expired');
    expect((await listAccounts(env))[0].network).toBe('x');
  });
  it('publishes, waits for processing, and keeps the link', async () => {
    const acc = await hostedOn('youtube'), m = await saveMedia(env, bytes(2000), 'video/mp4');
    const { post } = await savePost(env, { text: 'hi', media_ids: [m.id], account_ids: [acc], when: 'now', options: { title: 'T' } }, 'test');
    mock([/v2\/posts$/, () => leg('pending')], [/v2\/posts\/zp1/, () => leg('published', { platformPostId: 'v9', platformPostUrl: 'https://youtu.be/v9' })]);
    await runDue(env);
    const body = JSON.parse(calls[0].body);
    expect(body).toMatchObject({ publishNow: true, content: 'hi', mediaItems: [{ type: 'video' }], platforms: [{ platform: 'youtube', accountId: 'acc1', platformOptions: { title: 'T', visibility: 'public' } }] });
    expect((await getPost(env, post.id)).accounts[0].status).toBe('processing');
    await makeDue(); await runDue(env);
    expect((await getPost(env, post.id)).accounts[0]).toMatchObject({ status: 'published', url: 'https://youtu.be/v9' });
    expect(sentKeys()).toHaveLength(1);
  });
  it('repeats an unclear request with the same key, even after a manual retry', async () => {
    const acc = await hostedOn('threads');
    const { post } = await savePost(env, { text: 'hi', account_ids: [acc], when: 'now' }, 'test');
    mock([/v2\/posts$/, () => new Response('', { status: 502 })]);
    for (let i = 0; i < 6; i++) { await makeDue(); await runDue(env); }
    expect((await getPost(env, post.id)).status).toBe('failed');
    await retryPost(env, post.id); await runDue(env);
    expect(sentKeys()).toHaveLength(7);
    expect(new Set(sentKeys()).size).toBe(1);
  });
  it('uses a new key when a refused post is retried', async () => {
    const acc = await hostedOn('threads');
    const { post } = await savePost(env, { text: 'hi', account_ids: [acc], when: 'now' }, 'test');
    mock([/v2\/posts$/, () => leg('failed', { error: { message: 'Too spicy' } })]);
    await runDue(env);
    expect((await getPost(env, post.id)).accounts[0]).toMatchObject({ status: 'failed', error: 'Too spicy' });
    await retryPost(env, post.id); await runDue(env);
    expect(new Set(sentKeys()).size).toBe(2);
  });
  it('waits when the first request is still being handled', async () => {
    const acc = await hostedOn('threads');
    const { post } = await savePost(env, { text: 'hi', account_ids: [acc], when: 'now' }, 'test');
    mock([/v2\/posts$/, () => Response.json({ error: { code: 'idempotency_conflict', message: 'busy' } }, { status: 409 })]);
    await runDue(env);
    expect((await getPost(env, post.id)).accounts[0].status).toBe('pending');
  });
  it('never lets a private TikTok go out publicly', async () => {
    const acc = await hostedOn('tiktok'), m = await saveMedia(env, bytes(2000), 'video/mp4');
    const p = (o: any) => savePost(env, { text: 'hi', media_ids: [m.id], account_ids: [acc], when: 'now', options: o }, 'test');
    await expect(p({})).rejects.toThrow('Everyone');
    await expect(p({ tiktok_privacy: 'SELF_ONLY' })).rejects.toThrow('Everyone');
    await p({ tiktok_privacy: 'PUBLIC_TO_EVERYONE' });
  });
  it('reads figures', async () => {
    const acc = await hostedOn();
    mock([/v2\/accounts\/acc1/, () => zAccount()], [/metrics\/accounts/, () => ({ data: [{ metrics: { followers: 50 } }] })],
      [/metrics\/posts/, () => ({ data: [{ platformPostId: 'i1', platformPostUrl: 'https://i/1', publishedAt: new Date().toISOString(), metrics: { likes: 3, views: null, impressions: 9 }, post: { content: 'yo' } }] })]);
    await syncAccount(env, acc);
    const r = await analytics(env);
    expect(r.accounts[0]).toMatchObject({ followers: 50, likes: 3, views: 9, reach: null });
    expect(r.top_posts[0]).toMatchObject({ text: 'yo', url: 'https://i/1' });
  });
  it('disconnects there too, and keeps the account here if that fails', async () => {
    const acc = await hostedOn();
    mock([/accounts\/acc1/, () => new Response('', { status: 500 })]);
    await expect(removeAccount(env, acc)).rejects.toThrow();
    expect(await listAccounts(env)).toHaveLength(1);
    mock([/accounts\/acc1/, () => ({})]);
    await removeAccount(env, acc);
    expect(calls[0].method).toBe('DELETE');
    expect(await listAccounts(env)).toHaveLength(0);
  });
});

describe('basics', () => {
  it('seals and unseals', async () => {
    const s = await seal(env, { access: 'secret' });
    expect(s).not.toContain('secret');
    expect(await unseal(env, s)).toEqual({ access: 'secret' });
  });
  it('reads times in the owner\'s zone, across daylight saving', () => {
    expect(new Date(parseWhen('2027-01-05T09:00', 'America/New_York')).toISOString()).toBe('2027-01-05T14:00:00.000Z');
    expect(new Date(parseWhen('2027-07-05T09:00', 'America/New_York')).toISOString()).toBe('2027-07-05T13:00:00.000Z');
    expect(new Date(parseWhen('2027-01-05T09:00+02:00', 'America/New_York')).toISOString()).toBe('2027-01-05T07:00:00.000Z');
    expect(() => parseWhen('tomorrow', 'UTC')).toThrow();
  });
  it('stores media in pieces and streams any range', async () => {
    const m = await saveMedia(env, bytes(CHUNK + 1000), 'video/mp4');
    expect(m.chunks).toBe(2);
    const got = new Uint8Array(await new Response(mediaStream(env, m, CHUNK - 3, CHUNK + 3)).arrayBuffer());
    expect([...got]).toEqual([-3, -2, -1, 0, 1, 2].map(d => (CHUNK + d) % 251));
  });
  it('marks links, mentions and tags by byte', async () => {
    const f = await facets('héy @a.bsky.social see https://x.com/a. #tag', async () => 'did:1');
    expect(f.map(x => [x.index.byteStart, x.index.byteEnd])).toEqual([[24, 39], [5, 19], [41, 45]]);
  });
  it('escapes LinkedIn text but keeps hashtags', () => expect(liEscape('a (b) #c_d # 1')).toBe('a \\(b\\) #c\\_d \\# 1'));
  it('splits TikTok uploads within its limits', () => {
    const mb = 1048576;
    expect(ttChunks(10 * mb)).toEqual({ chunk_size: 10 * mb, total_chunk_count: 1 });
    expect(ttChunks(100 * mb)).toEqual({ chunk_size: 32 * mb, total_chunk_count: 3 });
  });
  it('checks each network\'s limits', () => {
    expect(check('bluesky', 'x'.repeat(301), [], {}).errors).toHaveLength(1);
    expect(check('x', 'x'.repeat(281), [], {}).warnings).toHaveLength(1);
    expect(check('x', `${'x'.repeat(250)} https://example.com/${'y'.repeat(200)}`, [], {}).warnings.join()).not.toContain('Premium');
    expect(check('instagram', 'hi', [], {}).errors[0]).toContain('image or video');
  });
  it('ranks times against each account\'s own average', () => {
    const at = Date.parse('2027-01-04T10:00Z'), off = at + 6 * 3600e3;
    const r = bestTimes([{ account_id: 'a', published_at: at, engagement: 30 }, { account_id: 'a', published_at: at, engagement: 30 }, { account_id: 'a', published_at: off, engagement: 10 }, { account_id: 'a', published_at: off, engagement: 10 }], 'UTC');
    expect(r.slots[0]).toMatchObject({ weekday: 'Mon', from_hour: 9, vs_average: 1.5 });
  });
});

describe('publishing', () => {
  it('publishes once and records the link', async () => {
    const a = await bluesky();
    mock([/createRecord/, () => ({ uri: 'at://did:plc:me/app.bsky.feed.post/abc' })]);
    const { post } = await savePost(env, { text: 'hello', account_ids: [a], when: 'now' }, 'test');
    await Promise.all([runDue(env), runDue(env), runDue(env)]);
    expect(calls).toHaveLength(1);
    expect(await getPost(env, post.id)).toMatchObject({ status: 'published', accounts: [{ url: 'https://bsky.app/profile/did:plc:me/post/abc' }] });
  });
  it('leaves future posts and drafts alone', async () => {
    const a = await bluesky(); mock();
    await savePost(env, { text: 'later', account_ids: [a], when: '2099-01-01T09:00' }, 'test');
    await savePost(env, { text: 'draft', account_ids: [a], when: 'draft' }, 'test');
    await runDue(env);
    expect(calls).toHaveLength(0);
  });
  it('tries again after a rate limit', async () => {
    const a = await bluesky();
    let n = 0;
    mock([/createRecord/, () => (n++ ? { uri: 'at://d/c/1' } : Response.json({ message: 'slow down' }, { status: 429 }))]);
    const { post } = await savePost(env, { text: 'hi', account_ids: [a], when: 'now' }, 'test');
    await runDue(env);
    expect((await getPost(env, post.id)).status).toBe('publishing');
    await makeDue(); await runDue(env);
    expect((await getPost(env, post.id)).status).toBe('published');
  });
  it('never repeats a post whose outcome is unknown', async () => {
    const a = await bluesky();
    mock([/createRecord/, () => new Response('oops', { status: 502 })]);
    const { post } = await savePost(env, { text: 'hi', account_ids: [a], when: 'now' }, 'test');
    await runDue(env); await makeDue(); await runDue(env);
    expect(calls).toHaveLength(1);
    const p = await getPost(env, post.id);
    expect(p.status).toBe('failed');
    expect(p.accounts[0].error).toContain('may have gone out');
    mock([/createRecord/, () => ({ uri: 'at://d/c/1' })]);
    await retryPost(env, post.id); await runDue(env);
    expect((await getPost(env, post.id)).status).toBe('published');
  });
  it('recovers a run that died, by how far it got', async () => {
    const a = await bluesky();
    const one = await savePost(env, { text: '1', account_ids: [a], when: 'now' }, 'test'), two = await savePost(env, { text: '2', account_ids: [a], when: 'now' }, 'test');
    await env.DB.prepare("UPDATE targets SET status='working', lease_until=1, committed=(post_id=?)").bind(two.post.id).run();
    mock([/createRecord/, () => ({ uri: 'at://d/c/1' })]);
    await runDue(env);
    expect((await getPost(env, one.post.id)).status).toBe('published');
    expect((await getPost(env, two.post.id)).status).toBe('failed');
  });
  it('refuses to edit a post that has gone out', async () => {
    const a = await bluesky();
    mock([/createRecord/, () => ({ uri: 'at://d/c/1' })]);
    const { post } = await savePost(env, { text: 'hi', account_ids: [a], when: 'now' }, 'test');
    await runDue(env);
    await expect(savePost(env, { text: 'new' }, 'test', post.id)).rejects.toThrow('already published');
    await deletePost(env, post.id);
  });
  it('waits for Instagram to process a reel, then publishes it', async () => {
    const a = await insta(), m = await saveMedia(env, bytes(5000), 'video/mp4');
    let ready = false;
    mock([/77\/media$/, () => ({ id: 'c1' })], [/c1\?/, () => ({ status_code: ready ? 'FINISHED' : 'IN_PROGRESS' })], [/media_publish/, () => ({ id: 'p1' })], [/p1\?/, () => ({ permalink: 'https://www.instagram.com/reel/x/' })]);
    const { post } = await savePost(env, { text: 'reel', account_ids: [a], media_ids: [m.id], when: 'now' }, 'test');
    await runDue(env);
    expect(JSON.parse(calls[0].body)).toMatchObject({ media_type: 'REELS', video_url: `https://postdeck.test/m/${m.id}.mp4`, caption: 'reel' });
    expect((await getPost(env, post.id)).accounts[0].status).toBe('processing');
    ready = true; await makeDue(); await runDue(env);
    expect((await getPost(env, post.id)).accounts[0]).toMatchObject({ status: 'published', url: 'https://www.instagram.com/reel/x/' });
    expect(calls.filter(c => c.url.endsWith('/77/media'))).toHaveLength(1);
  });
  it('carries on with other accounts when one fails', async () => {
    const a = await bluesky(), b = await insta(), m = await saveMedia(env, bytes(500), 'image/jpeg');
    mock([/uploadBlob/, () => ({ blob: {} })], [/createRecord/, () => ({ uri: 'at://d/c/1' })], [/77\/media$/, () => Response.json({ error: { message: 'Bad ratio' } }, { status: 400 })]);
    const { post } = await savePost(env, { text: 'both', account_ids: [a, b], media_ids: [m.id], when: 'now' }, 'test');
    await runDue(env);
    const p = await getPost(env, post.id);
    expect(p.status).toBe('partial');
    expect(p.accounts.find(x => x.network === 'instagram')!.error).toContain('Bad ratio');
  });
});

describe('X', () => {
  const connect = async (expires_in = 7200) => {
    await saveApp(env, 'x', 'cid', 'sec');
    const url = new URL(await startConnect(env, 'x', {}));
    let n = 0;
    mock([/oauth2\/token/, () => ({ access_token: `a${++n}`, refresh_token: `r${n}`, expires_in })], [/users\/me/, () => ({ data: { id: '5', username: 'me', name: 'Me' } })]);
    await finishConnect(env, 'x', url.searchParams.get('state')!, 'code');
    return { url, id: (await listAccounts(env))[0].id };
  };
  it('signs in with PKCE, and a state works once', async () => {
    const { url } = await connect();
    const verifier = new URLSearchParams(calls[0].body).get('code_verifier')!;
    expect(b64url(await sha256(verifier))).toBe(url.searchParams.get('code_challenge'));
    await expect(finishConnect(env, 'x', url.searchParams.get('state')!, 'code')).rejects.toThrow('expired');
  });
  it('spends a refresh token only once when several requests need it', async () => {
    const { id } = await connect(1);
    let refreshed = 0;
    mock([/oauth2\/token/, () => { refreshed++; return { access_token: 'new', refresh_token: 'r2', expires_in: 7200 }; }], [/users\/me/, () => ({ data: { public_metrics: { followers_count: 1, tweet_count: 1 } } })], [/tweets\?/, () => ({})]);
    await Promise.all([syncAccount(env, id), syncAccount(env, id), syncAccount(env, id)]);
    expect(refreshed).toBe(1);
    expect(calls.filter(c => c.url.includes('users/me')).every(c => c.headers.get('Authorization') === 'Bearer new')).toBe(true);
  });
  it('uploads a video in parts', async () => {
    const { id } = await connect(), m = await saveMedia(env, bytes(CHUNK + 10), 'video/mp4');
    mock([/initialize/, () => ({ data: { id: 'm1' } })], [/append/, () => ({})], [/finalize/, () => ({ data: { processing_info: { check_after_secs: 1 } } })], [/STATUS/, () => ({ data: { processing_info: { state: 'succeeded' } } })], [/tweets$/, () => ({ data: { id: '9' } })]);
    const { post } = await savePost(env, { text: 'v', account_ids: [id], media_ids: [m.id], when: 'now' }, 'test');
    await runDue(env); await makeDue(); await runDue(env);
    expect((await getPost(env, post.id)).status).toBe('published');
    expect(calls.filter(c => c.url.includes('append'))).toHaveLength(2);
    expect(JSON.parse(calls.at(-1)!.body)).toEqual({ text: 'v', media: { media_ids: ['m1'] } });
  });
});

describe('analytics', () => {
  it('collects figures and keeps unknown ones as null', async () => {
    const a = await bluesky();
    mock(...bsky, [/getAuthorFeed/, () => ({ feed: [{ post: { uri: 'at://d/c/1', record: { text: 'top', createdAt: new Date().toISOString() }, likeCount: 5, replyCount: 1, repostCount: 2, quoteCount: 0 } }, { reason: {}, post: {} }] })]);
    await syncAccount(env, a);
    const r = await analytics(env, 30);
    expect(r.accounts[0]).toMatchObject({ followers: 120, follower_change: null, posts: 1, likes: 5, views: null, engagement: 8 });
    expect(r.top_posts[0].text).toBe('top');
  });
});

describe('over HTTP', () => {
  const go = (path: string, init: RequestInit = {}) => worker.fetch!(new Request(`https://postdeck.test${path}`, { redirect: 'manual', ...init }) as any, env, createExecutionContext());
  const login = async (key = 'test-key') => go('/login', { method: 'POST', body: new URLSearchParams({ key, next: '//evil.com' }) });
  const cookieOf = (r: Response) => r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

  it('keeps everything behind the access key', async () => {
    expect(await (await go('/')).text()).toContain('Access key');
    expect((await go('/api/state')).status).toBe(401);
    expect((await go('/mcp', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await login('nope')).status).toBe(401);
    const ok = await login();
    expect(ok.headers.get('Location')).toBe('/');
    const Cookie = cookieOf(ok);
    expect((await go('/api/state', { headers: { Cookie } })).status).toBe(200);
    expect((await go('/api/posts', { method: 'POST', body: '{}', headers: { Cookie } })).status).toBe(403);
    expect((await go('/api/state', { headers: { Cookie: Cookie.replace(/=\d+/, '=99999999999999') } })).status).toBe(401);
  });
  it('serves media with ranges', async () => {
    const m = await saveMedia(env, bytes(1000), 'image/jpeg');
    const r = await go(`/m/${m.id}.jpg`, { headers: { Range: 'bytes=10-19' } });
    expect([r.status, r.headers.get('Content-Range'), (await r.arrayBuffer()).byteLength]).toEqual([206, 'bytes 10-19/1000', 10]);
  });
  it('connects Claude: register, approve, exchange, call tools', async () => {
    const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
    const meta: any = await (await go('/.well-known/oauth-protected-resource/mcp')).json();
    expect(meta.resource).toBe('https://postdeck.test/mcp');
    const client: any = await (await go('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude <b>', redirect_uris: [redirect_uri], token_endpoint_auth_method: 'none' }) })).json();
    const verifier = 'v'.repeat(50);
    const q = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri, state: 's', scope: 'postdeck', code_challenge: b64url(await sha256(verifier)), code_challenge_method: 'S256', resource: 'https://postdeck.test/mcp' });
    expect(await (await go(`/authorize?${q}`)).text()).toContain('Access key');
    const Cookie = cookieOf(await login());
    const consent = await go(`/authorize?${q}`, { headers: { Cookie } }), html = await consent.text();
    expect(html).toContain('Claude &#60;b&#62;');
    const handle = /name="handle" value="([^"]+)"/.exec(html)![1];
    const approved = await go(`/authorize?${q}`, { method: 'POST', headers: { Cookie: `${Cookie}; ${cookieOf(consent)}`, Origin: 'https://postdeck.test' }, body: new URLSearchParams({ handle, decision: 'approve' }) });
    const back = new URL(approved.headers.get('Location')!);
    expect(back.origin + back.pathname).toBe(redirect_uri);
    const tok: any = await (await go('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, client_id: client.client_id, redirect_uri, code_verifier: verifier, resource: 'https://postdeck.test/mcp' }) })).json();
    const rpc = async (method: string, params: object = {}) => (await go('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json() as any;
    expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion).toBe('2025-06-18');
    expect((await rpc('tools/list')).result.tools.map((t: any) => t.name)).toContain('create_post');

    const a = await bluesky();
    mock([/createRecord/, () => ({ uri: 'at://d/c/1' })]);
    const call = async (name: string, args: object) => { const r = (await rpc('tools/call', { name, arguments: args })).result; return { isError: r.isError, text: r.content[0].text }; };
    const made = await call('create_post', { text: 'from claude', account_ids: [a], when: 'now' });
    expect(JSON.parse(made.text).post.status).toBe('published');
    expect((await call('list_accounts', {})).text).not.toContain('enc');
    expect(await call('create_post', { text: 'x'.repeat(400), account_ids: [a], when: 'now' })).toMatchObject({ isError: true });
    expect((await call('create_post', { text: 5 })).text).toContain('must be of type string');
  });
});
