// Sign in without developer apps: Zernio's approved apps do the network sign-in and the posting.
import { api, DAY, id, isVideo, mediaUrl, NetError, unseal, UserError, type Env } from '../core.ts';
import { later, qs, type AccountCtx, type Connected, type Network, type PublishCtx, type Step } from './types.ts';

const API = 'https://api.zernio.com/v2';
/** Our name for a network, and Zernio's. */
const PLATFORM: Record<string, string> = { instagram: 'instagram', tiktok: 'tiktok', youtube: 'youtube', x: 'twitter', facebook: 'facebook', linkedin: 'linkedin', threads: 'threads', bluesky: 'bluesky' };
/** Bluesky works directly with an app password, so it needn't use up a Zernio account. */
export const hostedNetworks = Object.keys(PLATFORM).filter(n => n !== 'bluesky');
export const isHosted = (remoteId: string) => remoteId.startsWith('z:');
const real = (remoteId: string) => remoteId.slice(2);
const AT = ['instagram', 'threads', 'x', 'tiktok', 'bluesky'];

async function keyOf(env: Env): Promise<{ key: string; profile: string }> {
  const r = await env.DB.prepare("SELECT secret_enc, extra FROM apps WHERE network='zernio'").first<any>();
  if (!r) throw new UserError('Turn on one-click sign-in under Accounts first.');
  return { key: await unseal<string>(env, r.secret_enc), profile: JSON.parse(r.extra).profile };
}
const call = async (env: Env, path: string, init: Parameters<typeof api>[1] = {}) => api(`${API}${path}`, { ...init, token: (await keyOf(env)).key });

/** Check a key and find the profile that accounts are added to. */
export async function verifyKey(token: string): Promise<{ profile: string }> {
  let r: any;
  try { r = await api(`${API}/profiles?limit=100`, { token }); } catch (e) {
    if (e instanceof NetError && e.status === 401) throw new UserError('Zernio didn\'t accept that key. Copy the whole key and try again.');
    throw e;
  }
  const p = r.data.find((x: any) => x.isDefault) ?? r.data[0] ?? await api(`${API}/profiles`, { token, json: { name: 'Postdeck' }, headers: { 'Idempotency-Key': id(18) } });
  return { profile: p.id };
}

function account(a: any): (Connected & { network: string }) | null {
  const network = Object.keys(PLATFORM).find(n => PLATFORM[n] === a.platform);
  if (!network || a.isEnabled === false || a.status !== 'connected') return null;
  const name = a.displayName || a.username;
  return { network, remote_id: `z:${a.id}`, handle: AT.includes(network) ? `@${String(a.username).replace(/^@/, '')}` : name, name, avatar: a.profilePicture ?? undefined, creds: { access: '' } };
}
export async function hostedAccounts(env: Env) {
  const r = await call(env, '/accounts?limit=100&status=connected');
  return (r.data as any[]).map(account).filter(a => a !== null);
}
const byIds = async (env: Env, ids: string[]) => (await Promise.all(ids.map(async i => account(await call(env, `/accounts/${i}`))))).filter(a => a !== null);

/** Either a page to send the owner to, or accounts Zernio could switch back on without a new sign-in. */
export async function startHosted(env: Env, network: string, redirect: string) {
  if (!hostedNetworks.includes(network)) throw new UserError('One-click sign-in doesn\'t cover this network.');
  const { profile } = await keyOf(env);
  const r = await call(env, '/connections', { json: { platform: PLATFORM[network], profileId: profile, redirectUrl: redirect, hostedSelection: true } });
  if (r.status === 'connected') return { accounts: await byIds(env, r.accountIds) };
  if (!r.authUrl) throw new UserError(r.error?.message ?? 'Zernio didn\'t give a sign-in page. Try again.');
  return { url: r.authUrl as string, connection: r.id as string };
}
export async function finishHosted(env: Env, connection: string) {
  const r = await call(env, `/connections/${connection}`);
  if (r.status !== 'connected') throw new UserError(r.error?.message ?? 'The sign-in wasn\'t finished. Start again from Accounts.');
  return byIds(env, r.accountIds);
}
export async function removeHosted(env: Env, remoteId: string) {
  try {
    await call(env, `/accounts/${real(remoteId)}`, { method: 'DELETE', headers: { 'Idempotency-Key': `remove-${real(remoteId)}-${id()}` } });
  } catch (e) {
    // Already gone there, or the key no longer works: either way there is nothing left to undo from here.
    if (!(e instanceof UserError) && !(e instanceof NetError && [401, 404].includes(e.status))) throw e;
  }
}

function result(post: any, tries = 0): Step {
  const leg = post.platforms?.[0];
  if (leg?.status === 'published') return { done: true, id: String(leg.platformPostId ?? post.id), url: leg.platformPostUrl ?? undefined };
  if (leg?.status === 'failed' || leg?.status === 'cancelled') throw new UserError(leg.error?.message ?? `The post was ${leg.status}.`);
  return later({ zpost: post.id, tries: tries + 1 }, tries < 15 ? 20 : 300);
}
function options(network: string, c: PublishCtx) {
  const o = c.options;
  if (network === 'instagram' && o.format === 'story') return { contentType: 'story' };
  if (network === 'youtube') return { ...(o.title && { title: o.title }), visibility: o.youtube_privacy ?? 'public' };
  if (network === 'tiktok') return { privacyLevel: o.tiktok_privacy, contentPreviewConfirmed: true, expressConsentGiven: true };
  return undefined;
}

export const hosted = (network: string, base: Network): Network => ({
  label: base.label, maxText: base.maxText, maxImages: base.maxImages, video: base.video, syncEvery: 6 * 3600,
  // Zernio itself keeps trying Instagram for several hours after a hiccup.
  patience: 12 * 3600_000, replaySafe: true,
  async publish(c) {
    if (c.state.zpost) return result(await call(c.env, `/posts/${c.state.zpost}`), c.state.tries);
    const platformOptions = options(network, c);
    let r: any;
    try {
      r = await call(c.env, '/posts', {
        // Zernio answers a repeated key with the first post for 24 hours, so sending this again can't post twice.
        headers: { 'Idempotency-Key': `${c.targetId}-${c.state.key ?? 0}` },
        json: {
          content: c.text, publishNow: true,
          ...(c.options.title && { title: c.options.title }),
          ...(c.media.length && { mediaItems: c.media.map(m => ({ type: isVideo(m) ? 'video' : m.mime === 'image/gif' ? 'gif' : 'image', url: mediaUrl(c.env, m), mimeType: m.mime, ...(m.alt && { altText: m.alt }) })) }),
          platforms: [{ platform: PLATFORM[network], accountId: real(c.remoteId), ...(platformOptions && { platformOptions }) }],
        },
      });
    } catch (e) {
      if (e instanceof NetError && e.code === 'idempotency_conflict') throw new NetError(e.message, 0);
      throw e;
    }
    return result(r.post ?? r);
  },
  async stats(c: AccountCtx) {
    const [a, m] = await Promise.all([
      call(c.env, `/accounts/${real(c.remoteId)}`),
      call(c.env, `/metrics/accounts?${qs({ accountId: real(c.remoteId), groupBy: 'account', granularity: 'total', metrics: 'followers' })}`),
    ]);
    if (a.needsReconnection || a.status === 'disconnected') throw new NetError('The sign-in has expired.', 401);
    return { followers: m.data[0]?.metrics?.followers ?? undefined };
  },
  async recent(c: AccountCtx) {
    const r = await call(c.env, `/metrics/posts?${qs({ accountId: real(c.remoteId), include: 'post', sort: 'published-desc', limit: 50, fromDate: new Date(Date.now() - 90 * DAY).toISOString().slice(0, 10) })}`);
    return r.data.filter((p: any) => p.publishedAt && (p.platformPostId ?? p.externalPostId)).map((p: any) => {
      const m = p.metrics ?? {}, v = (x: any) => (typeof x === 'number' ? x : undefined);
      return { id: String(p.platformPostId ?? p.externalPostId), text: p.post?.content ?? undefined, url: p.platformPostUrl ?? undefined, at: Date.parse(p.publishedAt), views: v(m.views) ?? v(m.impressions), reach: v(m.reach), likes: v(m.likes), comments: v(m.comments), shares: v(m.shares), saves: v(m.saves) };
    });
  },
});
