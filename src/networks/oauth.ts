// X, LinkedIn, TikTok and YouTube.
import { api, b64url, id, isVideo, mediaChunk, mediaStream, mediaUrl, request, sha256, UserError, type Env } from '../core.ts';
import { expiry, later, qs, type App, type Creds, type Network } from './types.ts';

const needApp = (app: App | null): App => { if (!app) throw new UserError('Add your developer app keys for this network first.'); return app; };
const tokens = (t: any, old?: Creds): Creds => ({ ...old, access: t.access_token, refresh: t.refresh_token ?? old?.refresh, expiresAt: expiry(t.expires_in) });

// ---------- X ----------
const X = 'https://api.x.com/2';
const xToken = (a: App, form: Record<string, string>) => api(`${X}/oauth2/token`, { headers: { Authorization: `Basic ${btoa(`${a.client_id}:${a.secret}`)}` }, form });
export const x: Network = {
  // Premium accounts may go past 280, so the composer warns there and only 25,000 is a hard stop.
  label: 'X', maxText: 25000, maxImages: 4, video: true, maxImageBytes: 5 * 1048576, syncEvery: 24 * 3600, refreshBefore: 10 * 60_000,
  async start(_env, app, redirect, state) {
    const verifier = id(32);
    return {
      url: `https://x.com/i/oauth2/authorize?${qs({ response_type: 'code', client_id: needApp(app).client_id, redirect_uri: redirect, state, scope: 'tweet.read tweet.write users.read media offline.access', code_challenge: b64url(await sha256(verifier)), code_challenge_method: 'S256' })}`,
      data: { verifier },
    };
  },
  async finish(_env, app, redirect, code, d) {
    const creds = tokens(await xToken(needApp(app), { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: d.verifier }));
    const { data: me } = await api(`${X}/users/me?user.fields=profile_image_url`, { token: creds.access });
    return [{ remote_id: me.id, handle: `@${me.username}`, name: me.name, avatar: me.profile_image_url, creds }];
  },
  refresh: async (_env, app, c) => tokens(await xToken(needApp(app), { grant_type: 'refresh_token', refresh_token: c.refresh! }), c),
  async publish(c) {
    const token = c.creds.access;
    const ids: string[] = c.state.ids ?? [];
    let wait = 0;
    if (!c.state.ids) for (const m of c.media) {
      const { data } = await api(`${X}/media/upload/initialize`, { token, json: { media_type: m.mime, total_bytes: m.size, media_category: isVideo(m) ? 'tweet_video' : m.mime === 'image/gif' ? 'tweet_gif' : 'tweet_image' } });
      for (let i = 0; i < m.chunks; i++) {
        const f = new FormData();
        f.set('segment_index', String(i));
        f.set('media', new Blob([await mediaChunk(c.env, m, i)]), 'part');
        await api(`${X}/media/upload/${data.id}/append`, { method: 'POST', token, body: f, timeout: 120_000 });
      }
      const fin = await api(`${X}/media/upload/${data.id}/finalize`, { method: 'POST', token });
      ids.push(data.id);
      if (fin.data?.processing_info) wait = Math.max(wait, fin.data.processing_info.check_after_secs ?? 5);
    }
    if (wait) return later({ ids, poll: true }, wait);
    if (c.state.poll) for (const mid of ids) {
      const p = (await api(`${X}/media/upload?${qs({ command: 'STATUS', media_id: mid })}`, { token })).data?.processing_info;
      if (p?.state === 'failed') throw new UserError(`X couldn't process the media: ${p.error?.message ?? 'no reason given'}`);
      if (p && p.state !== 'succeeded') return later(c.state, p.check_after_secs ?? 10);
    }
    await c.commit();
    const r = await api(`${X}/tweets`, { token, json: { text: c.text, ...(ids.length && { media: { media_ids: ids } }) } });
    return { done: true, id: r.data.id, url: `https://x.com/i/web/status/${r.data.id}` };
  },
  async stats(c) {
    const m = (await api(`${X}/users/me?user.fields=public_metrics`, { token: c.creds.access })).data.public_metrics;
    return { followers: m.followers_count, posts: m.tweet_count };
  },
  async recent(c) {
    // X bills per post read, so this stays small and runs once a day.
    const r = await api(`${X}/users/${c.remoteId}/tweets?${qs({ max_results: 20, exclude: 'replies,retweets', 'tweet.fields': 'public_metrics,created_at' })}`, { token: c.creds.access });
    return (r.data ?? []).map((t: any) => ({
      id: t.id, text: t.text, url: `https://x.com/i/web/status/${t.id}`, at: Date.parse(t.created_at), views: t.public_metrics.impression_count, likes: t.public_metrics.like_count,
      comments: t.public_metrics.reply_count, shares: t.public_metrics.retweet_count + t.public_metrics.quote_count, saves: t.public_metrics.bookmark_count,
    }));
  },
};

// ---------- LinkedIn (personal profile) ----------
const LI = 'https://api.linkedin.com';
const liHeaders = (env: Env) => ({ 'Linkedin-Version': env.LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' });
/** Characters LinkedIn's post format reserves. "#" stays bare when it starts a hashtag. */
export const liEscape = (s: string) => s.replace(/[\\|{}@[\]()<>*_~]|#(?![\p{L}\p{N}])/gu, '\\$&');
export const linkedin: Network = {
  label: 'LinkedIn', maxText: 3000, maxImages: 20, video: true, syncEvery: 24 * 3600,
  async start(_env, app, redirect, state) {
    return { url: `https://www.linkedin.com/oauth/v2/authorization?${qs({ response_type: 'code', client_id: needApp(app).client_id, redirect_uri: redirect, state, scope: 'openid profile w_member_social' })}` };
  },
  async finish(_env, app, redirect, code) {
    const a = needApp(app);
    const creds = tokens(await api('https://www.linkedin.com/oauth/v2/accessToken', { form: { grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: a.client_id, client_secret: a.secret } }));
    const me = await api(`${LI}/v2/userinfo`, { token: creds.access });
    return [{ remote_id: me.sub, handle: me.name, name: me.name, avatar: me.picture, creds }];
  },
  async publish(c) {
    const token = c.creds.access, headers = liHeaders(c.env), owner = `urn:li:person:${c.remoteId}`;
    let content: any;
    if (c.media.length && isVideo(c.media[0])) {
      let video = c.state.video as string | undefined;
      const m = c.media[0];
      if (!video) {
        const { value } = await api(`${LI}/rest/videos?action=initializeUpload`, { token, headers, json: { initializeUploadRequest: { owner, fileSizeBytes: m.size, uploadCaptions: false, uploadThumbnail: false } } });
        const parts: string[] = [];
        for (const u of value.uploadInstructions) {
          const res = await request(u.uploadUrl, { method: 'PUT', token, headers: { 'Content-Type': 'application/octet-stream' }, body: mediaStream(c.env, m, u.firstByte, u.lastByte + 1), timeout: 120_000 });
          parts.push((res.headers.get('ETag') ?? '').replaceAll('"', ''));
        }
        await api(`${LI}/rest/videos?action=finalizeUpload`, { token, headers, json: { finalizeUploadRequest: { video: value.video, uploadToken: value.uploadToken ?? '', uploadedPartIds: parts } } });
        video = value.video as string;
        return later({ video }, 15);
      }
      const v = await api(`${LI}/rest/videos/${encodeURIComponent(video)}`, { token, headers });
      if (v.status === 'PROCESSING_FAILED') throw new UserError(`LinkedIn couldn't process the video: ${v.processingFailureReason ?? 'no reason given'}`);
      if (v.status !== 'AVAILABLE') return later(c.state);
      content = { media: { id: video, title: c.options.title } };
    } else if (c.media.length) {
      const images: { id: string; altText?: string }[] = [];
      for (const m of c.media) {
        const { value } = await api(`${LI}/rest/images?action=initializeUpload`, { token, headers, json: { initializeUploadRequest: { owner } } });
        await request(value.uploadUrl, { method: 'PUT', token, headers: { 'Content-Type': m.mime }, body: mediaStream(c.env, m), timeout: 120_000 });
        images.push({ id: value.image, altText: m.alt ?? undefined });
      }
      content = images.length === 1 ? { media: images[0] } : { multiImage: { images } };
    }
    await c.commit();
    const res = await request(`${LI}/rest/posts`, { token, headers, json: {
      author: owner, commentary: liEscape(c.text), visibility: 'PUBLIC', lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] }, ...(content && { content }),
    } });
    const urn = res.headers.get('x-restli-id') ?? '';
    return { done: true, id: urn, url: urn ? `https://www.linkedin.com/feed/update/${urn}/` : undefined };
  },
};

// ---------- TikTok ----------
const TT = 'https://open.tiktokapis.com/v2';
/** TikTok answers 200 with an error object inside. */
const tt = async (path: string, token: string, json: unknown = {}) => {
  const r = await api(`${TT}${path}`, { token, json });
  if (r.error && r.error.code !== 'ok') throw new UserError(`TikTok: ${r.error.message || r.error.code}`);
  return r.data;
};
const ttToken = async (form: Record<string, string>) => {
  const t = await api(`${TT}/oauth/token/`, { form });
  if (t.error) throw new UserError(`TikTok: ${t.error_description ?? t.error}`);
  return t;
};
/** Pieces of 5 to 64 MB; the last one also takes the remainder. */
export function ttChunks(size: number) {
  const max = 64 * 1048576, part = 32 * 1048576;
  if (size <= max) return { chunk_size: size, total_chunk_count: 1 };
  return { chunk_size: part, total_chunk_count: Math.floor(size / part) };
}
export const tiktok: Network = {
  label: 'TikTok', maxText: 2200, maxImages: 35, video: true, needsMedia: true, syncEvery: 12 * 3600, refreshBefore: 30 * 60_000,
  async start(_env, app, redirect, state) {
    return { url: `https://www.tiktok.com/v2/auth/authorize/?${qs({ client_key: needApp(app).client_id, response_type: 'code', scope: 'user.info.basic,user.info.profile,user.info.stats,video.list,video.publish', redirect_uri: redirect, state })}` };
  },
  async finish(_env, app, redirect, code) {
    const a = needApp(app);
    const t = await ttToken({ client_key: a.client_id, client_secret: a.secret, code, grant_type: 'authorization_code', redirect_uri: redirect });
    const { data } = await api(`${TT}/user/info/?fields=open_id,username,display_name,avatar_url`, { token: t.access_token });
    return [{ remote_id: t.open_id, handle: `@${data.user.username ?? data.user.display_name}`, name: data.user.display_name, avatar: data.user.avatar_url, creds: tokens(t) }];
  },
  async refresh(_env, app, c) {
    const a = needApp(app);
    return tokens(await ttToken({ client_key: a.client_id, client_secret: a.secret, grant_type: 'refresh_token', refresh_token: c.refresh! }), c);
  },
  async publish(c) {
    const token = c.creds.access;
    if (c.state.publish_id) {
      const s = await tt('/post/publish/status/fetch/', token, { publish_id: c.state.publish_id });
      if (s.status === 'FAILED') throw new UserError(`TikTok couldn't publish it: ${s.fail_reason}`);
      if (s.status !== 'PUBLISH_COMPLETE') return later(c.state, 30);
      const vid = s.publicaly_available_post_id?.[0];
      return { done: true, id: String(vid ?? c.state.publish_id), url: vid ? `https://www.tiktok.com/${c.handle}/video/${vid}` : undefined };
    }
    const info = await tt('/post/publish/creator_info/query/', token);
    const privacy_level = c.options.tiktok_privacy ?? 'SELF_ONLY';
    if (!info.privacy_level_options?.includes(privacy_level)) throw new UserError(`TikTok doesn't allow "${privacy_level}" for this account. Choose one of: ${info.privacy_level_options?.join(', ')}.`);
    const m = c.media[0];
    const flags = { privacy_level, disable_comment: !!info.comment_disabled, brand_content_toggle: false, brand_organic_toggle: false };
    await c.commit();
    if (!isVideo(m)) {
      const r = await tt('/post/publish/content/init/', token, {
        media_type: 'PHOTO', post_mode: 'DIRECT_POST', post_info: { ...flags, title: (c.options.title ?? '').slice(0, 90), description: c.text },
        source_info: { source: 'PULL_FROM_URL', photo_images: c.media.map(p => mediaUrl(c.env, p)), photo_cover_index: 0 },
      });
      return later({ publish_id: r.publish_id }, 30);
    }
    const plan = ttChunks(m.size);
    const r = await tt('/post/publish/video/init/', token, {
      post_info: { ...flags, title: c.text, disable_duet: !!info.duet_disabled, disable_stitch: !!info.stitch_disabled },
      source_info: { source: 'FILE_UPLOAD', video_size: m.size, ...plan },
    });
    for (let i = 0; i < plan.total_chunk_count; i++) {
      const from = i * plan.chunk_size, to = i === plan.total_chunk_count - 1 ? m.size : from + plan.chunk_size;
      await request(r.upload_url, { method: 'PUT', headers: { 'Content-Type': m.mime, 'Content-Range': `bytes ${from}-${to - 1}/${m.size}` }, body: mediaStream(c.env, m, from, to), timeout: 300_000 });
    }
    return later({ publish_id: r.publish_id }, 30);
  },
  async stats(c) {
    const { data } = await api(`${TT}/user/info/?fields=follower_count,video_count`, { token: c.creds.access });
    return { followers: data.user.follower_count, posts: data.user.video_count };
  },
  async recent(c) {
    const d = await tt('/video/list/?fields=id,title,video_description,share_url,create_time,view_count,like_count,comment_count,share_count', c.creds.access, { max_count: 20 });
    return (d.videos ?? []).map((v: any) => ({ id: v.id, text: v.video_description || v.title, url: v.share_url, at: v.create_time * 1000, views: v.view_count, likes: v.like_count, comments: v.comment_count, shares: v.share_count }));
  },
};

// ---------- YouTube ----------
const YT = 'https://www.googleapis.com/youtube/v3';
const gToken = (form: Record<string, string>) => api('https://oauth2.googleapis.com/token', { form });
export const youtube: Network = {
  label: 'YouTube', maxText: 5000, maxImages: 0, video: true, needsMedia: true, syncEvery: 12 * 3600, refreshBefore: 10 * 60_000,
  async start(_env, app, redirect, state) {
    return { url: `https://accounts.google.com/o/oauth2/v2/auth?${qs({ client_id: needApp(app).client_id, redirect_uri: redirect, response_type: 'code', access_type: 'offline', prompt: 'consent', state, scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly' })}` };
  },
  async finish(_env, app, redirect, code) {
    const a = needApp(app);
    const creds = tokens(await gToken({ client_id: a.client_id, client_secret: a.secret, code, grant_type: 'authorization_code', redirect_uri: redirect }));
    const r = await api(`${YT}/channels?part=snippet,contentDetails&mine=true`, { token: creds.access });
    if (!r.items?.length) throw new UserError('That Google account has no YouTube channel.');
    return r.items.map((ch: any) => ({ remote_id: ch.id, handle: ch.snippet.customUrl ?? ch.snippet.title, name: ch.snippet.title, avatar: ch.snippet.thumbnails?.default?.url, creds: { ...creds, uploads: ch.contentDetails.relatedPlaylists.uploads } }));
  },
  async refresh(_env, app, c) {
    const a = needApp(app);
    return tokens(await gToken({ client_id: a.client_id, client_secret: a.secret, grant_type: 'refresh_token', refresh_token: c.refresh! }), c);
  },
  async publish(c) {
    const m = c.media[0], token = c.creds.access;
    const title = (c.options.title || c.text.split('\n')[0] || 'Untitled').replace(/[<>]/g, '').slice(0, 100);
    const init = await request('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      token, headers: { 'X-Upload-Content-Length': String(m.size), 'X-Upload-Content-Type': m.mime },
      json: { snippet: { title, description: c.text.replace(/[<>]/g, '') }, status: { privacyStatus: c.options.youtube_privacy ?? 'public', selfDeclaredMadeForKids: false } },
    });
    await c.commit();
    const v = await api(init.headers.get('Location')!, { method: 'PUT', headers: { 'Content-Type': m.mime }, body: mediaStream(c.env, m), timeout: 600_000 });
    return { done: true, id: v.id, url: `https://www.youtube.com/watch?v=${v.id}` };
  },
  async stats(c) {
    const s = (await api(`${YT}/channels?part=statistics&id=${c.remoteId}`, { token: c.creds.access })).items[0].statistics;
    return { followers: s.hiddenSubscriberCount ? undefined : Number(s.subscriberCount), posts: Number(s.videoCount) };
  },
  async recent(c) {
    const token = c.creds.access;
    const list = await api(`${YT}/playlistItems?${qs({ part: 'contentDetails', maxResults: 25, playlistId: c.creds.uploads })}`, { token });
    const ids = list.items.map((i: any) => i.contentDetails.videoId);
    if (!ids.length) return [];
    const r = await api(`${YT}/videos?${qs({ part: 'snippet,statistics', id: ids.join(',') })}`, { token });
    const n = (v?: string) => (v === undefined ? undefined : Number(v));
    return r.items.map((v: any) => ({ id: v.id, text: v.snippet.title, url: `https://www.youtube.com/watch?v=${v.id}`, at: Date.parse(v.snippet.publishedAt), views: n(v.statistics.viewCount), likes: n(v.statistics.likeCount), comments: n(v.statistics.commentCount) }));
  },
};
