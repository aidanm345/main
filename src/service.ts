// Everything Postdeck does, shared by the dashboard and the Claude connector.
import { DAY, HOUR, MIN, NetError, UserError, deleteMedia, getTz, id, importMedia, isVideo, mediaUrl, parseWhen, seal, unseal, zoned, type Env, type Media } from './core.ts';
import { networks, needsApp } from './networks/index.ts';
import { finishHosted, hosted, hostedAccounts, isHosted, removeHosted, startHosted, verifyKey } from './networks/zernio.ts';
import type { AccountCtx, App, Connected, Creds, Network, Options, Step } from './networks/types.ts';

export interface Account {
  id: string; network: string; remote_id: string; handle: string; name: string | null; avatar: string | null;
  creds_enc: string; status: string; error: string | null; synced_at: number; created_at: number;
}
interface Post { id: string; text: string; media: string; options: string; status: string; scheduled_at: number | null; source: string; created_at: number; updated_at: number }
interface Target {
  id: string; post_id: string; account_id: string; text: string | null; status: string; state: string; attempts: number; next_at: number;
  lease_until: number; committed: number; remote_id: string | null; url: string | null; error: string | null; published_at: number | null;
}
const net = (n: string): Network => { const x = networks[n]; if (!x) throw new UserError(`Unknown network "${n}".`); return x; };
/** How this account is reached: straight to the network, or through one-click sign-in. */
const via = (a: Pick<Account, 'network' | 'remote_id'>): Network => (isHosted(a.remote_id) ? hosted(a.network, net(a.network)) : net(a.network));
const marks = (n: number) => Array(n).fill('?').join(',');
const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
export const redirectUri = (env: Env, network: string) => `${env.BASE_URL}/oauth/callback/${network}`;

// ---------- developer apps ----------
export async function getApp(env: Env, network: string): Promise<App | null> {
  const r = await env.DB.prepare('SELECT * FROM apps WHERE network=?').bind(network).first<any>();
  return r && { client_id: r.client_id, secret: await unseal<string>(env, r.secret_enc), extra: JSON.parse(r.extra) };
}
export async function saveApp(env: Env, network: string, clientId: string, secret: string, extra: Record<string, any> = {}) {
  net(network);
  if (!clientId?.trim() || !secret?.trim()) throw new UserError('Both the ID and the secret are needed.');
  await env.DB.prepare('INSERT INTO apps VALUES (?,?,?,?) ON CONFLICT (network) DO UPDATE SET client_id=excluded.client_id, secret_enc=excluded.secret_enc, extra=excluded.extra')
    .bind(network, clientId.trim(), await seal(env, secret.trim()), JSON.stringify(extra)).run();
}

// ---------- connecting accounts ----------
export async function startConnect(env: Env, network: string, input: Record<string, string>): Promise<string> {
  const n = net(network);
  if (!n.start) throw new UserError(`${n.label} connects with an app password.`);
  const state = id(24);
  const r = await n.start(env, needsApp(network) ? await getApp(env, network) : null, redirectUri(env, network), state, input);
  await env.DB.prepare('INSERT INTO oauth_states VALUES (?,?,?,?)').bind(state, network, await seal(env, r.data ?? {}), Date.now()).run();
  return r.url;
}
export async function finishConnect(env: Env, network: string, state: string, code: string) {
  const row = await env.DB.prepare('DELETE FROM oauth_states WHERE state=? AND network=? AND created_at>? RETURNING data_enc').bind(state, network, Date.now() - 15 * MIN).first<any>();
  if (!row) throw new UserError('That sign-in link has expired. Start again from Accounts.');
  const n = net(network);
  return addAccounts(env, network, await n.finish!(env, needsApp(network) ? await getApp(env, network) : null, redirectUri(env, network), code, await unseal(env, row.data_enc)));
}
export async function connectWith(env: Env, network: string, input: Record<string, string>) {
  const n = net(network);
  if (!n.connect) throw new UserError(`${n.label} doesn't support that way of connecting.`);
  return addAccounts(env, network, await n.connect(env, input));
}
/** One-click sign-in: save the key, and bring in whatever is already connected there. */
export async function saveHostedKey(env: Env, key: string) {
  const k = String(key ?? '').trim();
  if (!k) throw new UserError('Paste the API key.');
  const extra = await verifyKey(k);
  await env.DB.prepare("INSERT INTO apps VALUES ('zernio','zernio',?,?) ON CONFLICT (network) DO UPDATE SET secret_enc=excluded.secret_enc, extra=excluded.extra").bind(await seal(env, k), JSON.stringify(extra)).run();
  return { connected: await addHosted(env, await hostedAccounts(env)) };
}
export const hasHostedKey = async (env: Env) => !!(await env.DB.prepare("SELECT 1 FROM apps WHERE network='zernio'").first());
export async function connectHosted(env: Env, network: string): Promise<{ url: string } | { connected: string[] }> {
  net(network);
  const state = id(24);
  const r = await startHosted(env, network, `${redirectUri(env, 'zernio')}?state=${state}`);
  if (r.accounts) return { connected: await addHosted(env, r.accounts) };
  await env.DB.prepare('INSERT INTO oauth_states VALUES (?,?,?,?)').bind(state, 'zernio', await seal(env, { connection: r.connection }), Date.now()).run();
  return { url: r.url };
}
export async function finishConnectHosted(env: Env, state: string) {
  const row = await env.DB.prepare("DELETE FROM oauth_states WHERE state=? AND network='zernio' AND created_at>? RETURNING data_enc").bind(state, Date.now() - HOUR).first<any>();
  if (!row) throw new UserError('That sign-in link has expired. Start again from Accounts.');
  return addHosted(env, await finishHosted(env, (await unseal<{ connection: string }>(env, row.data_enc)).connection));
}
async function addHosted(env: Env, list: Awaited<ReturnType<typeof hostedAccounts>>) {
  const out: string[] = [];
  for (const { network, ...c } of list) out.push(...(await addAccounts(env, network, [c])));
  return out;
}
async function addAccounts(env: Env, network: string, list: Connected[]): Promise<string[]> {
  for (const c of list) {
    await env.DB.prepare(`INSERT INTO accounts (id,network,remote_id,handle,name,avatar,creds_enc,created_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT (network,remote_id) DO UPDATE SET handle=excluded.handle, name=excluded.name, avatar=excluded.avatar, creds_enc=excluded.creds_enc, status='ok', error=NULL, synced_at=0`)
      .bind(id(), network, c.remote_id, c.handle, c.name ?? null, c.avatar ?? null, await seal(env, c.creds), Date.now()).run();
  }
  return list.map(c => c.handle);
}
export async function removeAccount(env: Env, accountId: string) {
  const a = await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(accountId).first<Account>();
  // First, because an account left behind there could still be billed.
  if (a && isHosted(a.remote_id)) await removeHosted(env, a.remote_id);
  // Child rows first: this must hold whether or not the database enforces cascades.
  const r = await env.DB.batch([
    ...['targets', 'account_stats', 'remote_posts'].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE account_id=?`).bind(accountId)),
    env.DB.prepare('DELETE FROM accounts WHERE id=?').bind(accountId),
    env.DB.prepare("DELETE FROM posts WHERE status IN ('scheduled','draft') AND id NOT IN (SELECT post_id FROM targets)"),
  ]);
  if (!r[3].meta.changes) throw new UserError('No such account.', 404);
}
const rows = async (env: Env) => (await env.DB.prepare('SELECT * FROM accounts ORDER BY network, handle').all<Account>()).results;
export async function listAccounts(env: Env) {
  return (await rows(env)).map(a => ({
    id: a.id, network: a.network, label: net(a.network).label, handle: a.handle, name: a.name, avatar: a.avatar, status: a.status, error: a.error,
    has_analytics: !!via(a).stats, one_click: isHosted(a.remote_id), last_synced: iso(a.synced_at),
  }));
}

/** Working credentials, refreshed when close to expiry. Only one caller refreshes at a time: X and TikTok refresh tokens work once. */
async function credsFor(env: Env, a: Account): Promise<Creds> {
  const n = via(a);
  let creds = await unseal<Creds>(env, a.creds_enc);
  const due = (c: Creds) => !!n.refresh && !!c.expiresAt && c.expiresAt - Date.now() < (n.refreshBefore ?? 0);
  if (!due(creds)) {
    if (creds.expiresAt && creds.expiresAt < Date.now()) await expired(env, a, 'The sign-in has expired.');
    return creds;
  }
  for (let i = 0; i < 20; i++) {
    const now = Date.now();
    const won = await env.DB.prepare('UPDATE accounts SET refresh_lock=? WHERE id=? AND refresh_lock<? RETURNING creds_enc').bind(now + MIN, a.id, now).first<string>('creds_enc');
    if (won) {
      creds = await unseal<Creds>(env, won);
      try {
        if (due(creds)) {
          creds = await n.refresh!(env, needsApp(a.network) ? await getApp(env, a.network) : null, creds);
          await env.DB.prepare("UPDATE accounts SET creds_enc=?, status='ok', error=NULL WHERE id=?").bind(await seal(env, creds), a.id).run();
        }
        return creds;
      } catch (e) {
        if (creds.expiresAt! > Date.now()) return creds;
        if (e instanceof NetError && e.transient) throw e;
        return await expired(env, a, (e as Error).message);
      } finally {
        await env.DB.prepare('UPDATE accounts SET refresh_lock=0 WHERE id=?').bind(a.id).run();
      }
    }
    await new Promise(r => setTimeout(r, 500));
    creds = await unseal<Creds>(env, (await env.DB.prepare('SELECT creds_enc FROM accounts WHERE id=?').bind(a.id).first<string>('creds_enc'))!);
    if (!due(creds)) return creds;
  }
  throw new NetError('Another request is still renewing this sign-in.', 0);
}
async function expired(env: Env, a: Account, why: string): Promise<never> {
  await env.DB.prepare("UPDATE accounts SET status='reconnect', error=? WHERE id=?").bind(why, a.id).run();
  throw new UserError(`${net(a.network).label} ${a.handle} needs to be reconnected. ${why}`, 401);
}
const ctxFor = async (env: Env, a: Account): Promise<AccountCtx> => ({ env, remoteId: a.remote_id, handle: a.handle, creds: await credsFor(env, a) });

// ---------- writing posts ----------
export interface PostInput {
  text?: string; account_ids?: string[]; media_ids?: string[]; media_urls?: string[];
  /** Different wording for one account, by account id. */
  text_overrides?: Record<string, string>;
  options?: Options;
  /** "now", "draft", or a time. */
  when?: string;
}
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
export function textLength(network: string, text: string): number {
  if (network === 'x') {
    const t = text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)).normalize('NFC');
    let n = 0;
    for (const { segment } of segmenter.segment(t)) {
      if (/\p{Extended_Pictographic}/u.test(segment)) n += 2;
      else for (const ch of segment) { const p = ch.codePointAt(0)!; n += p <= 0x10ff || (p >= 0x2000 && p <= 0x200d) || (p >= 0x2010 && p <= 0x201f) || (p >= 0x2032 && p <= 0x2037) ? 1 : 2; }
    }
    return n;
  }
  if (network === 'bluesky') return [...segmenter.segment(text)].length;
  if (network === 'mastodon') return [...segmenter.segment(text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)))].length;
  return text.length;
}
export function check(network: string, text: string, media: Media[], options: Options, oneClick = false): { errors: string[]; warnings: string[] } {
  const n = net(network), errors: string[] = [], warnings: string[] = [];
  const videos = media.filter(isVideo), images = media.filter(m => !isVideo(m));
  const len = textLength(network, text);
  if (len > n.maxText) errors.push(`the text is ${len} characters and the limit is ${n.maxText}`);
  if (network === 'x' && len > 280 && len <= n.maxText) warnings.push(`X: ${len} characters only works on a Premium account; others stop at 280`);
  if (network === 'x' && /https?:\/\//.test(text)) warnings.push('X charges about $0.20 for a post with a link, against $0.015 without one');
  if (!text.trim() && !media.length) errors.push('there is nothing to post');
  if (n.needsMedia && !media.length) errors.push(n.maxImages ? 'it needs an image or video' : 'it needs a video');
  if (images.length > n.maxImages) errors.push(n.maxImages ? `it takes at most ${n.maxImages} images` : 'it only takes videos');
  const mixes = network === 'instagram' || network === 'threads';
  if (!mixes && (videos.length > 1 || (videos.length && images.length))) errors.push('it takes one video, or images, but not both');
  if (mixes && media.length > n.maxImages) errors.push(`it takes at most ${n.maxImages} items`);
  if (options.format === 'story' && network === 'instagram' && media.length > 1) errors.push('a story takes one image or video');
  if (options.format === 'reel' && network === 'instagram' && !(media.length === 1 && videos.length === 1)) errors.push('a reel needs one video');
  if (n.jpegOnly && images.some(m => m.mime !== 'image/jpeg')) errors.push('images must be JPEG (uploading in the dashboard converts them)');
  if (n.maxImageBytes && images.some(m => m.size > n.maxImageBytes!)) errors.push(`images must be under ${(n.maxImageBytes / 1e6).toFixed(0)} MB (uploading in the dashboard shrinks them)`);
  if (n.maxVideoBytes && videos.some(m => m.size > n.maxVideoBytes!)) errors.push(`videos must be under ${Math.round(n.maxVideoBytes / 1048576)} MB`);
  // TikTok's business posting makes videos public whatever is asked, so anything else is stopped here.
  if (network === 'tiktok' && oneClick && options.tiktok_privacy !== 'PUBLIC_TO_EVERYONE') errors.push('choose "Everyone" for who can see it (tiktok_privacy PUBLIC_TO_EVERYONE), because one-click sign-in only posts publicly');
  else if (network === 'tiktok' && !options.tiktok_privacy) warnings.push('TikTok: this will be visible only to you, because no tiktok_privacy was chosen');
  return { errors, warnings };
}
async function mediaRows(env: Env, ids: string[]): Promise<Media[]> {
  if (!ids.length) return [];
  const r = (await env.DB.prepare(`SELECT * FROM media WHERE id IN (${marks(ids.length)})`).bind(...ids).all<Media>()).results;
  return ids.map(i => r.find(m => m.id === i) ?? (() => { throw new UserError(`Media ${i} is no longer stored. Add it again.`); })());
}

export async function savePost(env: Env, input: PostInput, source: string, existing?: string) {
  const old = existing ? await mustPost(env, existing) : null;
  if (old && !['draft', 'scheduled'].includes(old.status)) throw new UserError(`This post is already ${old.status}, so it can't be edited.`, 409);
  const oldTargets = old ? await targetsOf(env, [old.id]) : [];

  const text = input.text ?? old?.text ?? '';
  const options: Options = { ...(old && JSON.parse(old.options)), ...input.options };
  const accountIds = [...new Set(input.account_ids ?? oldTargets.map(t => t.account_id))];
  if (!accountIds.length) throw new UserError('Choose at least one account.');
  const accounts = (await rows(env)).filter(a => accountIds.includes(a.id));
  const missing = accountIds.filter(i => !accounts.some(a => a.id === i));
  if (missing.length) throw new UserError(`No account with id ${missing.join(', ')}. Use list_accounts to see the ids.`);
  const overrides = input.text_overrides ?? Object.fromEntries(oldTargets.filter(t => t.text !== null).map(t => [t.account_id, t.text!]));

  const now = Date.now();
  let when = old?.scheduled_at ?? null, status = old?.status ?? 'draft';
  if (input.when === 'draft') { status = 'draft'; when = null; }
  else if (input.when === 'now') { status = 'scheduled'; when = now; }
  else if (input.when) {
    when = parseWhen(input.when, await getTz(env));
    if (when < now - MIN) throw new UserError(`${input.when} is in the past. Use "now" to post straight away.`);
    status = 'scheduled';
  }

  const ids = [...(input.media_ids ?? (input.media_urls ? [] : old ? JSON.parse(old.media) : []))];
  if ((input.media_urls?.length ?? 0) + ids.length > 35) throw new UserError('That is more media than any network takes.');
  for (const u of input.media_urls ?? []) ids.push((await importMedia(env, u)).id);
  const media = await mediaRows(env, ids);

  const errors: string[] = [], warnings: string[] = [];
  for (const a of accounts) {
    const r = check(a.network, overrides[a.id] ?? text, media, options, isHosted(a.remote_id));
    errors.push(...r.errors.map(e => `${net(a.network).label} ${a.handle}: ${e}`));
    warnings.push(...r.warnings);
    if (a.status !== 'ok') warnings.push(`${net(a.network).label} ${a.handle} needs to be reconnected before this can go out`);
  }
  if (errors.length && status !== 'draft') throw new UserError(`This can't be posted yet:\n- ${errors.join('\n- ')}`);
  if (status === 'draft') warnings.push(...errors);

  const pid = old?.id ?? id();
  const tStatus = status === 'draft' ? 'draft' : 'pending';
  const write = old
    ? env.DB.prepare("UPDATE posts SET text=?, media=?, options=?, status=?, scheduled_at=?, updated_at=? WHERE id=? AND status IN ('draft','scheduled')").bind(text, JSON.stringify(ids), JSON.stringify(options), status, when, now, pid)
    : env.DB.prepare('INSERT INTO posts (id,text,media,options,status,scheduled_at,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').bind(pid, text, JSON.stringify(ids), JSON.stringify(options), status, when, source, now, now);
  // The guard repeats in each statement so an edit can't rewrite a post that began publishing a moment ago.
  const guard = `EXISTS (SELECT 1 FROM posts WHERE id=? AND status IN ('draft','scheduled'))`;
  const res = await env.DB.batch([
    write,
    env.DB.prepare(`DELETE FROM targets WHERE post_id=? AND ${guard}`).bind(pid, pid),
    ...accounts.map(a => env.DB.prepare(`INSERT INTO targets (id,post_id,account_id,text,status,next_at) SELECT ?,?,?,?,?,? WHERE ${guard}`)
      .bind(id(12), pid, a.id, overrides[a.id] ?? null, tStatus, when ?? 0, pid)),
  ]);
  if (!res[0].meta.changes) throw new UserError('This post has just started publishing, so it can no longer be edited.', 409);
  return { post: await getPost(env, pid), warnings: [...new Set(warnings)], hasVideo: media.some(isVideo) };
}

async function mustPost(env: Env, pid: string) {
  const p = await env.DB.prepare('SELECT * FROM posts WHERE id=?').bind(pid).first<Post>();
  if (!p) throw new UserError(`No post with id ${pid}.`, 404);
  return p;
}
async function targetsOf(env: Env, ids: string[]): Promise<(Target & { network: string; handle: string })[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    out.push(...(await env.DB.prepare(`SELECT t.*, a.network, a.handle FROM targets t JOIN accounts a ON a.id=t.account_id WHERE post_id IN (${marks(part.length)}) ORDER BY a.network`).bind(...part).all()).results);
  }
  return out;
}
async function present(env: Env, posts: Post[]) {
  const targets = await targetsOf(env, posts.map(p => p.id));
  const mids = [...new Set(posts.flatMap(p => JSON.parse(p.media) as string[]))];
  const media = new Map<string, Media>();
  for (let i = 0; i < mids.length; i += 90) {
    const part = mids.slice(i, i + 90);
    for (const m of (await env.DB.prepare(`SELECT * FROM media WHERE id IN (${marks(part.length)})`).bind(...part).all<Media>()).results) media.set(m.id, m);
  }
  return posts.map(p => ({
    id: p.id, status: p.status, text: p.text, scheduled_at: iso(p.scheduled_at), source: p.source, options: JSON.parse(p.options) as Options,
    media: (JSON.parse(p.media) as string[]).map(i => { const m = media.get(i); return m ? { id: i, type: m.mime, url: mediaUrl(env, m) } : { id: i, removed: true }; }),
    accounts: targets.filter(t => t.post_id === p.id).map(t => ({
      account_id: t.account_id, network: t.network, handle: t.handle, status: t.status === 'working' ? 'processing' : t.status, text: t.text ?? undefined,
      url: t.url ?? undefined, error: t.error ?? undefined, published_at: iso(t.published_at) ?? undefined,
    })),
  }));
}
export const getPost = async (env: Env, pid: string) => (await present(env, [await mustPost(env, pid)]))[0];
export async function listPosts(env: Env, f: { status?: string; from?: number; to?: number; limit?: number }) {
  const where = ['1=1'], args: any[] = [];
  if (f.status) { where.push('status=?'); args.push(f.status); }
  if (f.from) { where.push('COALESCE(scheduled_at,updated_at)>=?'); args.push(f.from); }
  if (f.to) { where.push('COALESCE(scheduled_at,updated_at)<?'); args.push(f.to); }
  const order = f.status === 'scheduled' ? 'ASC' : 'DESC';
  const r = await env.DB.prepare(`SELECT * FROM posts WHERE ${where.join(' AND ')} ORDER BY COALESCE(scheduled_at,updated_at) ${order} LIMIT ?`).bind(...args, Math.min(f.limit ?? 50, 300)).all<Post>();
  return present(env, r.results);
}
export async function deletePost(env: Env, pid: string) {
  const p = await mustPost(env, pid);
  if (p.status === 'publishing') throw new UserError('This post is being published right now. Wait for it to finish.', 409);
  const guard = `EXISTS (SELECT 1 FROM posts WHERE id=? AND status<>'publishing')`;
  const r = await env.DB.batch([
    env.DB.prepare(`DELETE FROM targets WHERE post_id=? AND ${guard}`).bind(pid, pid),
    env.DB.prepare("DELETE FROM posts WHERE id=? AND status<>'publishing'").bind(pid),
  ]);
  if (!r[1].meta.changes) throw new UserError('This post has just started publishing.', 409);
}
export async function retryPost(env: Env, pid: string) {
  await mustPost(env, pid);
  const r = await env.DB.prepare("UPDATE targets SET status='pending', attempts=0, committed=0, error=NULL, next_at=? WHERE post_id=? AND status='failed'").bind(Date.now(), pid).run();
  if (!r.meta.changes) throw new UserError('Nothing in this post has failed.', 409);
  await settle(env, pid);
}

// ---------- publishing ----------
const LEASE = 15 * MIN;
/** Set the post's status from the state of its targets. */
async function settle(env: Env, pid: string) {
  await env.DB.prepare(`UPDATE posts SET updated_at=?1, status=(SELECT CASE
      WHEN SUM(status IN ('pending','processing','working'))>0 THEN 'publishing'
      WHEN SUM(status='failed')=0 THEN 'published'
      WHEN SUM(status='published')=0 THEN 'failed' ELSE 'partial' END FROM targets WHERE post_id=?2) WHERE id=?2`).bind(Date.now(), pid).run();
}
/** Publish what is due. Free-plan Workers get 50 outside requests per run, so a run stops while it still has room. */
export async function runDue(env: Env, onlyPost?: string) {
  const start = Date.now();
  // A run that died: safe to repeat only if it never reached the request that makes the post public.
  const dead = await env.DB.prepare(`UPDATE targets SET status=CASE WHEN committed=1 THEN 'failed' ELSE 'pending' END, state=CASE WHEN committed=1 THEN '{}' ELSE state END, committed=0,
      error=CASE WHEN committed=1 THEN 'Interrupted while posting. Check the account before retrying: it may have gone out.' ELSE NULL END
      WHERE status='working' AND lease_until<? RETURNING post_id`).bind(start).all<{ post_id: string }>();
  for (const d of dead.results) await settle(env, d.post_id);

  let budget = 45;
  while (budget > 0 && Date.now() - start < 8 * MIN) {
    const now = Date.now();
    const only = onlyPost ? 'AND t.post_id=?3' : '';
    const next = (cols: string) => `SELECT ${cols} FROM targets t WHERE t.status IN ('pending','processing') AND t.next_at<=?2 ${only} ORDER BY t.next_at, t.id LIMIT 1`;
    const args = onlyPost ? [now + LEASE, now, onlyPost] : [now + LEASE, now];
    // One transaction: once a target is claimed its post is already marked, so an edit can't slip in between.
    const [, claimed] = await env.DB.batch<Target>([
      env.DB.prepare(`UPDATE posts SET status='publishing', updated_at=MAX(updated_at, ?1-${LEASE}) WHERE id=(${next('t.post_id')})`).bind(...args),
      env.DB.prepare(`UPDATE targets SET status='working', lease_until=?1, committed=0, attempts=attempts+1 WHERE id=(${next('t.id')}) RETURNING *`).bind(...args),
    ]);
    const t = claimed.results[0];
    if (!t) break;
    const post = await mustPost(env, t.post_id);
    const n = (JSON.parse(post.media) as string[]).length;
    const media = n ? await mediaRows(env, JSON.parse(post.media)).catch(() => null) : [];
    const cost = 5 + n * 3 + (media ?? []).filter(isVideo).reduce((s, m) => s + m.chunks, 0);
    if (budget < 45 && cost > budget) {
      await env.DB.prepare("UPDATE targets SET status='pending', state=?, attempts=attempts-1 WHERE id=?").bind(t.state, t.id).run();
      break;
    }
    budget -= cost;
    await publishTarget(env, t, post, media);
    await settle(env, post.id);
  }
  return budget < 45;
}
async function publishTarget(env: Env, t: Target, post: Post, media: Media[] | null) {
  let committed = false, replaySafe = false;
  const put = (sql: string, ...args: any[]) => env.DB.prepare(`UPDATE targets SET ${sql} WHERE id=?`).bind(...args, t.id).run();
  try {
    if (!media) throw new UserError('A media file for this post is no longer stored.');
    const a = (await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(t.account_id).first<Account>())!;
    const state = JSON.parse(t.state);
    const n = via(a), patience = n.patience ?? 2 * HOUR;
    replaySafe = !!n.replaySafe;
    if (state.since && Date.now() - state.since > patience) throw new UserError(`The network was still processing this after ${patience / HOUR} hours, so I stopped waiting.${replaySafe ? ' It may still go out, so check the account before retrying.' : ''}`);
    const step: Step = await n.publish({
      ...(await ctxFor(env, a)), targetId: t.id, text: t.text ?? post.text, media, options: JSON.parse(post.options), state,
      commit: async () => { await put('committed=1'); committed = true; },
    });
    if (step.done) await put("status='published', state='{}', error=NULL, remote_id=?, url=?, published_at=?", step.id, step.url ?? null, Date.now());
    else await put("status='processing', committed=0, attempts=0, error=NULL, state=?, next_at=?", JSON.stringify({ ...step.state, since: state.since ?? Date.now() }), Date.now() + step.wait);
  } catch (e) {
    const err = e as Error, transient = err instanceof NetError && err.transient;
    console.error(JSON.stringify({ event: 'publish_failed', target: t.id, post: post.id, message: err.message, committed, attempt: t.attempts }));
    const status = err instanceof NetError ? err.status : -1;
    // A 429 is a clear "not handled", even on the final request.
    if (transient && (!committed || status === 429) && t.attempts < 6)
      await put("status='pending', committed=0, error=?, next_at=?", `${err.message}. Trying again soon.`, Date.now() + 2 ** t.attempts * MIN);
    else
      // A retry starts clean, except when it's unclear whether a repeat-safe request arrived: then the same key must be sent again.
      await put("status='failed', committed=0, state=?, error=?", transient && replaySafe ? t.state : JSON.stringify({ key: id() }), committed && transient ? `${err.message}. It may have gone out anyway, so check the account before retrying.` : err.message);
    if (status === 401) await env.DB.prepare("UPDATE accounts SET status='reconnect', error=? WHERE id=?").bind(err.message, t.account_id).run();
  }
}

// ---------- analytics ----------
export async function syncAccount(env: Env, accountId: string) {
  const a = await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(accountId).first<Account>();
  if (!a) throw new UserError('No such account.', 404);
  const n = via(a);
  await env.DB.prepare('UPDATE accounts SET synced_at=? WHERE id=?').bind(Date.now(), a.id).run();
  try {
    const c = await ctxFor(env, a);
    if (!n.stats) return;
    const s = await n.stats(c);
    await env.DB.prepare(`INSERT INTO account_stats VALUES (?,?,?,?) ON CONFLICT (account_id,day) DO UPDATE SET followers=COALESCE(excluded.followers,followers), posts=COALESCE(excluded.posts,posts)`)
      .bind(a.id, zoned(Date.now(), await getTz(env)).day, s.followers ?? null, s.posts ?? null).run();
    const posts = await n.recent!(c);
    const v = (x?: number) => x ?? null;
    if (posts.length) await env.DB.batch(posts.map(p => env.DB.prepare(`INSERT INTO remote_posts VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (account_id,remote_id) DO UPDATE SET
        text=excluded.text, url=excluded.url, views=COALESCE(excluded.views,views), reach=COALESCE(excluded.reach,reach), likes=COALESCE(excluded.likes,likes),
        comments=COALESCE(excluded.comments,comments), shares=COALESCE(excluded.shares,shares), saves=COALESCE(excluded.saves,saves), updated_at=excluded.updated_at`)
      .bind(a.id, p.id, p.text ?? null, p.url ?? null, p.at, v(p.views), v(p.reach), v(p.likes), v(p.comments), v(p.shares), v(p.saves), Date.now())));
    await env.DB.prepare("UPDATE accounts SET status='ok', error=NULL WHERE id=?").bind(a.id).run();
  } catch (e) {
    console.error(JSON.stringify({ event: 'sync_failed', account: a.id, network: a.network, message: (e as Error).message }));
    const gone = e instanceof NetError && e.status === 401;
    await env.DB.prepare(`UPDATE accounts SET error=? ${gone ? ", status='reconnect'" : ''} WHERE id=?`).bind((e as Error).message, a.id).run();
    throw e;
  }
}

const ENGAGE = '(COALESCE(p.likes,0)+COALESCE(p.comments,0)+COALESCE(p.shares,0)+COALESCE(p.saves,0))';
export async function analytics(env: Env, days = 30, accountId?: string) {
  days = Math.min(Math.max(Math.round(days) || 30, 1), 365);
  const tz = await getTz(env), since = Date.now() - days * DAY, sinceDay = zoned(since, tz).day;
  const accounts = (await rows(env)).filter(a => !accountId || a.id === accountId);
  if (accountId && !accounts.length) throw new UserError(`No account with id ${accountId}.`, 404);
  const only = accountId ? 'AND p.account_id=?2' : '';
  const bind = accountId ? [since, accountId] : [since];
  const [hist, totals, top, all] = await env.DB.batch<any>([
    env.DB.prepare(`SELECT p.account_id, p.day, p.followers FROM account_stats p WHERE p.day>=?1 ${only} AND p.followers IS NOT NULL ORDER BY p.day`).bind(sinceDay, ...bind.slice(1)),
    env.DB.prepare(`SELECT p.account_id, COUNT(*) posts, SUM(p.views) views, SUM(p.reach) reach, SUM(p.likes) likes, SUM(p.comments) comments, SUM(p.shares) shares, SUM(p.saves) saves, SUM(${ENGAGE}) engagement
      FROM remote_posts p WHERE p.published_at>=?1 ${only} GROUP BY p.account_id`).bind(...bind),
    env.DB.prepare(`SELECT p.*, ${ENGAGE} engagement, a.network, a.handle FROM remote_posts p JOIN accounts a ON a.id=p.account_id WHERE p.published_at>=?1 ${only} ORDER BY engagement DESC, p.views DESC LIMIT 10`).bind(...bind),
    env.DB.prepare(`SELECT p.account_id, p.published_at, ${ENGAGE} engagement FROM remote_posts p WHERE p.published_at>=?1 ${only}`).bind(...bind),
  ]);
  return {
    days, timezone: tz,
    accounts: accounts.map(a => {
      const h = hist.results.filter((r: any) => r.account_id === a.id);
      const t = totals.results.find((r: any) => r.account_id === a.id);
      return {
        account_id: a.id, network: a.network, handle: a.handle, available: !!via(a).stats, last_synced: iso(a.synced_at),
        followers: h.at(-1)?.followers ?? null,
        follower_change: h.length > 1 ? h.at(-1).followers - h[0].followers : null, tracked_since: h[0]?.day ?? null,
        posts: t?.posts ?? 0, views: t?.views ?? null, reach: t?.reach ?? null, likes: t?.likes ?? null, comments: t?.comments ?? null, shares: t?.shares ?? null, saves: t?.saves ?? null, engagement: t?.engagement ?? 0,
        history: h.map((r: any) => ({ day: r.day, followers: r.followers })),
      };
    }),
    top_posts: top.results.map((p: any) => ({ network: p.network, handle: p.handle, text: (p.text ?? '').slice(0, 280), url: p.url, published_at: iso(p.published_at), views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, saves: p.saves, engagement: p.engagement })),
    best_times: bestTimes(all.results, tz),
  };
}
/** Rank weekday + 3-hour slots. Each post is scored against its own account's average, so a big account can't drown out a small one. */
export function bestTimes(posts: { account_id: string; published_at: number; engagement: number }[], tz: string) {
  const mean = new Map<string, { n: number; sum: number }>();
  for (const p of posts) { const m = mean.get(p.account_id) ?? { n: 0, sum: 0 }; m.n++; m.sum += p.engagement; mean.set(p.account_id, m); }
  const slots = new Map<string, { n: number; sum: number }>();
  for (const p of posts) {
    const m = mean.get(p.account_id)!;
    if (!m.sum) continue;
    const z = zoned(p.published_at, tz), k = `${z.weekday}|${Math.floor(z.hour / 3) * 3}`;
    const s = slots.get(k) ?? { n: 0, sum: 0 }; s.n++; s.sum += p.engagement / (m.sum / m.n); slots.set(k, s);
  }
  return {
    based_on_posts: posts.length,
    slots: [...slots].filter(([, s]) => s.n >= 2).map(([k, s]) => {
      const [weekday, h] = k.split('|');
      return { weekday, from_hour: +h, to_hour: +h + 3, posts: s.n, vs_average: Math.round((s.sum / s.n) * 100) / 100 };
    }).sort((a, b) => b.vs_average - a.vs_average).slice(0, 5),
  };
}

// ---------- every minute ----------
export async function tick(env: Env) {
  const published = await runDue(env);
  // One account per minute, and none while publishing, keeps each run inside the free plan's request limit.
  if (!published) for (const a of await rows(env)) {
    if (a.status !== 'ok' || Date.now() - a.synced_at < via(a).syncEvery * 1000) continue;
    await syncAccount(env, a.id).catch(() => {});
    break;
  }
  await env.DB.prepare('DELETE FROM oauth_states WHERE created_at<?').bind(Date.now() - HOUR).run();
  const old = await env.DB.prepare(`SELECT * FROM media m WHERE created_at<? AND NOT EXISTS (
      SELECT 1 FROM posts p WHERE p.status NOT IN ('published') AND instr(p.media, m.id)>0) LIMIT 1`).bind(Date.now() - 30 * DAY).first<Media>();
  if (old) await deleteMedia(env, old);
}
