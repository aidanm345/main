// Bluesky and Mastodon: open networks, no developer app needed.
import { api, HOUR, isVideo, mediaBlob, mediaStream, request, UserError } from '../core.ts';
import { later, qs, type AccountCtx, type Creds, type Network, type PublishCtx } from './types.ts';

const origin = (s: string) => {
  try { return new URL(/^https?:/.test(s) ? s.replace(/^http:/, 'https:') : `https://${s}`).origin; } catch { throw new UserError(`"${s}" isn't a server address.`); }
};

// ---------- Bluesky ----------
const xrpc = (c: { creds: Creds }, method: string) => `${c.creds.pds}/xrpc/${method}`;
const session = (s: any, service: string, password: string): Creds => ({
  access: s.accessJwt, refresh: s.refreshJwt, did: s.did, service, password, expiresAt: Date.now() + 1.5 * HOUR,
  pds: s.didDoc?.service?.find((x: any) => x.id === '#atproto_pds' || x.type === 'AtprotoPersonalDataServer')?.serviceEndpoint ?? service,
});

/** Links, mentions and hashtags, marked by byte offset as the protocol wants. */
export async function facets(text: string, resolve: (handle: string) => Promise<string | null>) {
  const out: any[] = [];
  const len = (s: string) => new TextEncoder().encode(s).length;
  const add = (from: number, s: string, feature: any) => {
    const byteStart = len(text.slice(0, from));
    out.push({ index: { byteStart, byteEnd: byteStart + len(s) }, features: [feature] });
  };
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const url = m[0].replace(/[.,;:!?'")\]]+$/, '');
    add(m.index, url, { $type: 'app.bsky.richtext.facet#link', uri: url });
  }
  for (const m of text.matchAll(/(^|[\s(])@((?:[a-z0-9-]+\.)+[a-z]{2,})/gi)) {
    const did = await resolve(m[2]);
    if (did) add(m.index + m[1].length, `@${m[2]}`, { $type: 'app.bsky.richtext.facet#mention', did });
  }
  for (const m of text.matchAll(/(^|\s)#([\p{L}\p{N}_]*[\p{L}_][\p{L}\p{N}_]*)/gu))
    add(m.index + m[1].length, `#${m[2]}`, { $type: 'app.bsky.richtext.facet#tag', tag: m[2] });
  return out;
}

export const bluesky: Network = {
  label: 'Bluesky', maxText: 300, maxImages: 4, video: true, maxImageBytes: 1_000_000, maxVideoBytes: 50 * 1048576, syncEvery: 6 * 3600, refreshBefore: 10 * 60_000,
  async connect(_env, { handle, password, server }) {
    if (!handle || !password) throw new UserError('Enter your handle and an app password.');
    const service = origin(server || 'https://bsky.social');
    const s = await api(`${service}/xrpc/com.atproto.server.createSession`, { json: { identifier: handle.trim().replace(/^@/, ''), password: password.trim() } });
    const creds = session(s, service, password.trim());
    const p = await api(`${xrpc({ creds }, 'app.bsky.actor.getProfile')}?${qs({ actor: s.did })}`, { token: creds.access });
    return [{ remote_id: s.did, handle: `@${s.handle}`, name: p.displayName, avatar: p.avatar, creds }];
  },
  async refresh(_env, _app, c) {
    try {
      return session(await api(`${c.service}/xrpc/com.atproto.server.refreshSession`, { method: 'POST', token: c.refresh }), c.service, c.password);
    } catch {
      return session(await api(`${c.service}/xrpc/com.atproto.server.createSession`, { json: { identifier: c.did, password: c.password } }), c.service, c.password);
    }
  },
  async publish(c) {
    const upload = async (m: PublishCtx['media'][number]) => (await api(xrpc(c, 'com.atproto.repo.uploadBlob'), {
      method: 'POST', token: c.creds.access, headers: { 'Content-Type': m.mime }, body: mediaStream(c.env, m), timeout: 300_000,
    })).blob;
    let embed: any;
    if (c.media.length && isVideo(c.media[0])) embed = { $type: 'app.bsky.embed.video', video: await upload(c.media[0]), alt: c.media[0].alt ?? undefined };
    else if (c.media.length) {
      const images = [];
      for (const m of c.media) images.push({ image: await upload(m), alt: m.alt ?? '' });
      embed = { $type: 'app.bsky.embed.images', images };
    }
    const marks = await facets(c.text, h => api(`${xrpc(c, 'com.atproto.identity.resolveHandle')}?${qs({ handle: h })}`).then(r => r.did, () => null));
    await c.commit();
    const r = await api(xrpc(c, 'com.atproto.repo.createRecord'), { token: c.creds.access, json: {
      repo: c.remoteId, collection: 'app.bsky.feed.post',
      record: { $type: 'app.bsky.feed.post', text: c.text, createdAt: new Date().toISOString(), ...(marks.length && { facets: marks }), ...(embed && { embed }) },
    } });
    return { done: true, id: r.uri, url: bskyUrl(r.uri) };
  },
  async stats(c) {
    const p = await api(`${xrpc(c, 'app.bsky.actor.getProfile')}?${qs({ actor: c.remoteId })}`, { token: c.creds.access });
    return { followers: p.followersCount, posts: p.postsCount };
  },
  async recent(c) {
    const r = await api(`${xrpc(c, 'app.bsky.feed.getAuthorFeed')}?${qs({ actor: c.remoteId, limit: 50, filter: 'posts_no_replies' })}`, { token: c.creds.access });
    return r.feed.filter((f: any) => !f.reason).map(({ post: p }: any) => ({
      id: p.uri, text: p.record.text, url: bskyUrl(p.uri), at: Date.parse(p.record.createdAt),
      likes: p.likeCount, comments: p.replyCount, shares: (p.repostCount ?? 0) + (p.quoteCount ?? 0),
    }));
  },
};
const bskyUrl = (uri: string) => `https://bsky.app/profile/${uri.split('/')[2]}/post/${uri.split('/').pop()}`;

// ---------- Mastodon ----------
const SCOPES = 'read:accounts read:statuses write:media write:statuses';
export const strip = (html: string) => html.replace(/<br\s*\/?>|<\/p>/g, '\n').replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();

export const mastodon: Network = {
  label: 'Mastodon', maxText: 500, maxImages: 4, video: true, maxVideoBytes: 40 * 1048576, syncEvery: 6 * 3600,
  async start(_env, _app, redirect, state, { server }) {
    if (!server) throw new UserError('Enter your server, for example mastodon.social.');
    const base = origin(server.replace(/^@?[^@\s]+@/, ''));
    const a = await api(`${base}/api/v1/apps`, { json: { client_name: 'Postdeck', redirect_uris: redirect, scopes: SCOPES } });
    return {
      url: `${base}/oauth/authorize?${qs({ response_type: 'code', client_id: a.client_id, redirect_uri: redirect, scope: SCOPES, state })}`,
      data: { base, client_id: a.client_id, client_secret: a.client_secret },
    };
  },
  async finish(_env, _app, redirect, code, d) {
    const t = await api(`${d.base}/oauth/token`, { form: { grant_type: 'authorization_code', code, client_id: d.client_id, client_secret: d.client_secret, redirect_uri: redirect, scope: SCOPES } });
    const me = await api(`${d.base}/api/v1/accounts/verify_credentials`, { token: t.access_token });
    const host = new URL(d.base).host;
    return [{ remote_id: `${me.id}@${host}`, handle: `@${me.username}@${host}`, name: me.display_name, avatar: me.avatar, creds: { access: t.access_token, base: d.base, uid: me.id } }];
  },
  async publish(c) {
    const { base, access: token } = c.creds;
    const ids: string[] = c.state.ids ?? [];
    if (!c.state.ids) for (const m of c.media) {
      const f = new FormData();
      f.set('file', await mediaBlob(c.env, m), `upload.${m.mime.split('/')[1]}`);
      if (m.alt) f.set('description', m.alt);
      ids.push((await api(`${base}/api/v2/media`, { method: 'POST', token, body: f, timeout: 180_000 })).id);
    }
    for (const mid of ids) if ((await request(`${base}/api/v1/media/${mid}`, { token })).status === 206) return later({ ids }, 10);
    await c.commit();
    const s = await api(`${base}/api/v1/statuses`, { token, headers: { 'Idempotency-Key': c.targetId }, json: { status: c.text, media_ids: ids } });
    return { done: true, id: s.id, url: s.url };
  },
  async stats(c: AccountCtx) {
    const me = await api(`${c.creds.base}/api/v1/accounts/verify_credentials`, { token: c.creds.access });
    return { followers: me.followers_count, posts: me.statuses_count };
  },
  async recent(c) {
    const r = await api<any[]>(`${c.creds.base}/api/v1/accounts/${c.creds.uid}/statuses?${qs({ limit: 40, exclude_reblogs: 'true', exclude_replies: 'true' })}`, { token: c.creds.access });
    return r.map(s => ({ id: s.id, text: strip(s.content), url: s.url, at: Date.parse(s.created_at), likes: s.favourites_count, comments: s.replies_count, shares: s.reblogs_count }));
  },
};
