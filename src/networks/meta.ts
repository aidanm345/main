// Instagram, Threads and Facebook Pages.
import { api, DAY, isVideo, mediaUrl, NetError, UserError, type Env } from '../core.ts';
import { expiry, later, qs, type AccountCtx, type Connected, type Network, type PublishCtx } from './types.ts';

const needApp = <T>(app: T | null): T => { if (!app) throw new UserError('Add your developer app keys for this network first.'); return app; };
const count = (n: any) => (typeof n === 'number' ? n : undefined);
/** Insight replies hold each figure as total_value.value or values[0].value, depending on the metric. */
export const metrics = (r: any): Record<string, number> =>
  Object.fromEntries((r?.data ?? []).map((m: any) => [m.name, m.total_value?.value ?? m.values?.at(-1)?.value]).filter(([, v]: any) => typeof v === 'number'));
/** A post that has no insights yet, or a metric Meta has retired, must not sink the whole sync. */
const soft = (e: unknown) => { if (e instanceof NetError && e.status === 400) return { data: [] }; throw e; };

// ---------- Instagram (professional accounts, "Instagram API with Instagram Login") ----------
const ig = (env: Env, path: string) => `https://graph.instagram.com/${env.META_VERSION}/${path}`;
async function igAccount(env: Env, access: string, expiresAt?: number): Promise<Connected[]> {
  const me = await api(`${ig(env, 'me')}?${qs({ fields: 'user_id,username,name,profile_picture_url', access_token: access })}`);
  return [{ remote_id: String(me.user_id ?? me.id), handle: `@${me.username}`, name: me.name, avatar: me.profile_picture_url, creds: { access, expiresAt: expiresAt ?? Date.now() + 59 * DAY } }];
}
export const instagram: Network = {
  label: 'Instagram', maxText: 2200, maxImages: 10, video: true, needsMedia: true, jpegOnly: true, maxImageBytes: 8 * 1048576, syncEvery: 12 * 3600, refreshBefore: 20 * DAY,
  async start(_env, app, redirect, state) {
    return { url: `https://www.instagram.com/oauth/authorize?${qs({ client_id: needApp(app).client_id, redirect_uri: redirect, response_type: 'code', state, scope: 'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_insights' })}` };
  },
  async finish(env, app, redirect, code) {
    const a = needApp(app);
    const r = await api('https://api.instagram.com/oauth/access_token', { form: { client_id: a.client_id, client_secret: a.secret, grant_type: 'authorization_code', redirect_uri: redirect, code: code.replace(/#_$/, '') } });
    const l = await api(`https://graph.instagram.com/access_token?${qs({ grant_type: 'ig_exchange_token', client_secret: a.secret, access_token: (r.data?.[0] ?? r).access_token })}`);
    return igAccount(env, l.access_token, expiry(l.expires_in));
  },
  connect: (env, { token }) => { if (!token) throw new UserError('Paste the access token.'); return igAccount(env, token.trim()); },
  async refresh(_env, _app, c) {
    const r = await api(`https://graph.instagram.com/refresh_access_token?${qs({ grant_type: 'ig_refresh_token', access_token: c.access })}`);
    return { ...c, access: r.access_token, expiresAt: expiry(r.expires_in) };
  },
  async publish(c) {
    const access_token = c.creds.access;
    const make = async (body: Record<string, any>) => (await api(ig(c.env, `${c.remoteId}/media`), { json: { ...body, access_token } })).id as string;
    const ready = async (cid: string) => {
      const s = await api(`${ig(c.env, cid)}?${qs({ fields: 'status_code,status', access_token })}`);
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new UserError(`Instagram couldn't process the media: ${s.status ?? s.status_code}`);
      return s.status_code !== 'IN_PROGRESS';
    };
    let { container, children } = c.state as { container?: string; children?: string[] };
    if (!container) {
      const src = (m: PublishCtx['media'][number]) => (isVideo(m) ? { video_url: mediaUrl(c.env, m) } : { image_url: mediaUrl(c.env, m), ...(m.alt && c.options.format !== 'story' && { alt_text: m.alt }) });
      if (c.media.length > 1) {
        if (!children) {
          children = [];
          for (const m of c.media) children.push(await make({ ...src(m), is_carousel_item: true, ...(isVideo(m) && { media_type: 'VIDEO' }) }));
        }
        for (const ch of children) if (!(await ready(ch))) return later({ children });
        container = await make({ media_type: 'CAROUSEL', children: children.join(','), caption: c.text });
      } else {
        const m = c.media[0];
        const media_type = c.options.format === 'story' ? 'STORIES' : isVideo(m) ? 'REELS' : undefined;
        container = await make({ ...src(m), ...(media_type && { media_type }), ...(media_type !== 'STORIES' && { caption: c.text }) });
      }
    }
    if (!(await ready(container))) return later({ container });
    await c.commit();
    const r = await api(ig(c.env, `${c.remoteId}/media_publish`), { json: { creation_id: container, access_token } });
    const link = await api(`${ig(c.env, r.id)}?${qs({ fields: 'permalink', access_token })}`).catch(() => null);
    return { done: true, id: r.id, url: link?.permalink };
  },
  async stats(c) {
    const me = await api(`${ig(c.env, 'me')}?${qs({ fields: 'followers_count,media_count', access_token: c.creds.access })}`);
    return { followers: me.followers_count, posts: me.media_count };
  },
  async recent(c) {
    const access_token = c.creds.access;
    const r = await api(`${ig(c.env, 'me/media')}?${qs({ fields: 'id,caption,permalink,timestamp,like_count,comments_count', limit: 25, access_token })}`);
    return Promise.all(r.data.map(async (p: any) => {
      const m = metrics(await api(`${ig(c.env, `${p.id}/insights`)}?${qs({ metric: 'views,reach,shares,saved', access_token })}`).catch(soft));
      return { id: p.id, text: p.caption, url: p.permalink, at: Date.parse(p.timestamp), likes: count(p.like_count), comments: count(p.comments_count), views: m.views, reach: m.reach, shares: m.shares, saves: m.saved };
    }));
  },
};

// ---------- Threads ----------
const TH = 'https://graph.threads.com';
async function threadsAccount(access: string, expiresAt?: number): Promise<Connected[]> {
  const me = await api(`${TH}/v1.0/me?${qs({ fields: 'id,username,name,threads_profile_picture_url', access_token: access })}`);
  return [{ remote_id: String(me.id), handle: `@${me.username}`, name: me.name, avatar: me.threads_profile_picture_url, creds: { access, expiresAt: expiresAt ?? Date.now() + 59 * DAY } }];
}
export const threads: Network = {
  label: 'Threads', maxText: 500, maxImages: 20, video: true, jpegOnly: false, maxImageBytes: 8 * 1048576, syncEvery: 12 * 3600, refreshBefore: 20 * DAY,
  async start(_env, app, redirect, state) {
    return { url: `https://threads.com/oauth/authorize?${qs({ client_id: needApp(app).client_id, redirect_uri: redirect, response_type: 'code', state, scope: 'threads_basic,threads_content_publish,threads_manage_insights' })}` };
  },
  async finish(_env, app, redirect, code) {
    const a = needApp(app);
    const s = await api(`${TH}/oauth/access_token`, { form: { client_id: a.client_id, client_secret: a.secret, grant_type: 'authorization_code', redirect_uri: redirect, code: code.replace(/#_$/, '') } });
    const l = await api(`${TH}/access_token?${qs({ grant_type: 'th_exchange_token', client_secret: a.secret, access_token: s.access_token })}`);
    return threadsAccount(l.access_token, expiry(l.expires_in));
  },
  connect: (_env, { token }) => { if (!token) throw new UserError('Paste the access token.'); return threadsAccount(token.trim()); },
  async refresh(_env, _app, c) {
    const r = await api(`${TH}/refresh_access_token?${qs({ grant_type: 'th_refresh_token', access_token: c.access })}`);
    return { ...c, access: r.access_token, expiresAt: expiry(r.expires_in) };
  },
  async publish(c) {
    const access_token = c.creds.access;
    const make = async (body: Record<string, string>) => (await api(`${TH}/v1.0/${c.remoteId}/threads`, { form: { ...body, access_token } })).id as string;
    const ready = async (cid: string) => {
      const s = await api(`${TH}/v1.0/${cid}?${qs({ fields: 'status,error_message', access_token })}`);
      if (s.status === 'ERROR' || s.status === 'EXPIRED') throw new UserError(`Threads couldn't process the media: ${s.error_message ?? s.status}`);
      return s.status !== 'IN_PROGRESS';
    };
    const src = (m: PublishCtx['media'][number]): Record<string, string> => ({ ...(isVideo(m) ? { media_type: 'VIDEO', video_url: mediaUrl(c.env, m) } : { media_type: 'IMAGE', image_url: mediaUrl(c.env, m) }), ...(m.alt && { alt_text: m.alt }) });
    let { container, children } = c.state as { container?: string; children?: string[] };
    if (!container) {
      if (c.media.length > 1) {
        if (!children) {
          children = [];
          for (const m of c.media) children.push(await make({ ...src(m), is_carousel_item: 'true' }));
        }
        for (const ch of children) if (!(await ready(ch))) return later({ children });
        container = await make({ media_type: 'CAROUSEL', children: children.join(','), text: c.text });
      } else container = await make({ ...(c.media.length ? src(c.media[0]) : { media_type: 'TEXT' }), text: c.text });
    }
    if (!(await ready(container))) return later({ container });
    await c.commit();
    const r = await api(`${TH}/v1.0/${c.remoteId}/threads_publish`, { form: { creation_id: container, access_token } });
    const link = await api(`${TH}/v1.0/${r.id}?${qs({ fields: 'permalink', access_token })}`).catch(() => null);
    return { done: true, id: r.id, url: link?.permalink };
  },
  async stats(c) {
    const m = metrics(await api(`${TH}/v1.0/${c.remoteId}/threads_insights?${qs({ metric: 'followers_count', access_token: c.creds.access })}`));
    return { followers: m.followers_count };
  },
  async recent(c) {
    const access_token = c.creds.access;
    const r = await api(`${TH}/v1.0/me/threads?${qs({ fields: 'id,text,permalink,timestamp,media_type', limit: 25, access_token })}`);
    return Promise.all(r.data.filter((p: any) => p.media_type !== 'REPOST_FACADE').map(async (p: any) => {
      const m = metrics(await api(`${TH}/v1.0/${p.id}/insights?${qs({ metric: 'views,likes,replies,reposts,quotes,shares', access_token })}`).catch(soft));
      const shared = [m.reposts, m.quotes, m.shares].filter(x => x !== undefined);
      return { id: p.id, text: p.text, url: p.permalink, at: Date.parse(p.timestamp), views: m.views, likes: m.likes, comments: m.replies, shares: shared.length ? shared.reduce((a, b) => a + b, 0) : undefined };
    }));
  },
};

// ---------- Facebook Pages ----------
const fb = (env: Env, path: string) => `https://graph.facebook.com/${env.META_VERSION}/${path}`;
export const facebook: Network = {
  label: 'Facebook Page', maxText: 63206, maxImages: 10, video: true, maxImageBytes: 10 * 1048576, syncEvery: 12 * 3600,
  async start(env, app, redirect, state) {
    return { url: `https://www.facebook.com/${env.META_VERSION}/dialog/oauth?${qs({ client_id: needApp(app).client_id, redirect_uri: redirect, response_type: 'code', state, scope: 'pages_show_list,pages_manage_posts,pages_read_engagement,read_insights' })}` };
  },
  async finish(env, app, redirect, code) {
    const a = needApp(app);
    const base = { client_id: a.client_id, client_secret: a.secret };
    const s = await api(`${fb(env, 'oauth/access_token')}?${qs({ ...base, redirect_uri: redirect, code })}`);
    const l = await api(`${fb(env, 'oauth/access_token')}?${qs({ ...base, grant_type: 'fb_exchange_token', fb_exchange_token: s.access_token })}`);
    const pages = await api(`${fb(env, 'me/accounts')}?${qs({ fields: 'id,name,access_token,picture', limit: 100, access_token: l.access_token })}`);
    if (!pages.data?.length) throw new UserError('Facebook shared no Pages. Connect again and tick the Pages you want.');
    // Page tokens made from a long-lived user token don't expire.
    return pages.data.map((p: any) => ({ remote_id: p.id, handle: p.name, name: p.name, avatar: p.picture?.data?.url, creds: { access: p.access_token } }));
  },
  async publish(c) {
    const access_token = c.creds.access;
    const post = (path: string, body: Record<string, any>) => api(fb(c.env, `${c.remoteId}/${path}`), { json: { ...body, access_token }, timeout: 180_000 });
    if (c.media.length && isVideo(c.media[0])) {
      await c.commit();
      const v = await post('videos', { file_url: mediaUrl(c.env, c.media[0]), description: c.text, ...(c.options.title && { title: c.options.title }) });
      return { done: true, id: v.id, url: `https://www.facebook.com/${v.id}` };
    }
    const attached_media = [];
    for (const m of c.media) attached_media.push({ media_fbid: (await post('photos', { url: mediaUrl(c.env, m), published: false, ...(m.alt && { alt_text_custom: m.alt }) })).id });
    const link = attached_media.length ? undefined : /https?:\/\/\S+/.exec(c.text)?.[0];
    await c.commit();
    const r = await post('feed', { message: c.text, ...(attached_media.length && { attached_media }), ...(link && { link }) });
    return { done: true, id: r.id, url: `https://www.facebook.com/${r.id}` };
  },
  async stats(c) {
    return { followers: (await api(`${fb(c.env, c.remoteId)}?${qs({ fields: 'followers_count', access_token: c.creds.access })}`)).followers_count };
  },
  async recent(c: AccountCtx) {
    const access_token = c.creds.access;
    const fields = 'id,message,permalink_url,created_time,shares,reactions.summary(true).limit(0),comments.summary(true).limit(0)';
    const get = (f: string) => api(`${fb(c.env, `${c.remoteId}/posts`)}?${qs({ fields: f, limit: 25, access_token })}`);
    const r = await get(`${fields},insights.metric(post_media_view)`).catch(e => { if (e instanceof NetError && e.status === 400) return get(fields); throw e; });
    return r.data.map((p: any) => ({
      id: p.id, text: p.message, url: p.permalink_url, at: Date.parse(p.created_time), views: metrics(p.insights).post_media_view,
      likes: p.reactions?.summary?.total_count, comments: p.comments?.summary?.total_count, shares: p.shares?.count ?? 0,
    }));
  },
};
