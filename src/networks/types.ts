import type { Env, Media } from '../core.ts';

export type Creds = { access: string; refresh?: string; expiresAt?: number; [k: string]: any };
export interface App { client_id: string; secret: string; extra: Record<string, any> }
export interface Connected { remote_id: string; handle: string; name?: string; avatar?: string; creds: Creds }
export interface Options { title?: string; format?: 'feed' | 'reel' | 'story'; youtube_privacy?: 'public' | 'unlisted' | 'private'; tiktok_privacy?: string }
export type Step = { done: true; id: string; url?: string } | { done: false; state: Record<string, any>; wait: number };

export interface AccountCtx { env: Env; remoteId: string; handle: string; creds: Creds }
export interface PublishCtx extends AccountCtx {
  targetId: string; text: string; media: Media[]; options: Options; state: Record<string, any>;
  /** Call right before the request that makes the post public. After it, a failure is never retried on its own. */
  commit(): Promise<void>;
}
export interface RemotePost {
  id: string; text?: string; url?: string; at: number;
  views?: number; reach?: number; likes?: number; comments?: number; shares?: number; saves?: number;
}
export interface OAuthStart { url: string; data?: Record<string, any> }

export interface Network {
  label: string;
  maxText: number;
  maxImages: number;
  video: boolean;
  needsMedia?: boolean;
  jpegOnly?: boolean;
  maxImageBytes?: number;
  maxVideoBytes?: number;
  /** Seconds to leave between automatic stat refreshes. */
  syncEvery: number;
  /** Refresh the token when it has less than this left, in ms. */
  refreshBefore?: number;
  /** How long a post may stay in processing, in ms. Two hours unless set. */
  patience?: number;
  /** Sending the same post again returns the first one, so an unclear failure can be repeated. */
  replaySafe?: boolean;
  start?(env: Env, app: App | null, redirect: string, state: string, input: Record<string, string>): Promise<OAuthStart>;
  finish?(env: Env, app: App | null, redirect: string, code: string, data: Record<string, any>): Promise<Connected[]>;
  /** Connect with something typed in: an app password or a pasted token. */
  connect?(env: Env, input: Record<string, string>): Promise<Connected[]>;
  refresh?(env: Env, app: App | null, creds: Creds): Promise<Creds>;
  publish(c: PublishCtx): Promise<Step>;
  /** Absent where the network gives third-party apps no figures. */
  stats?(c: AccountCtx): Promise<{ followers?: number; posts?: number }>;
  recent?(c: AccountCtx): Promise<RemotePost[]>;
}
export const later = (state: Record<string, any>, seconds = 20): Step => ({ done: false, state, wait: seconds * 1000 });
export const qs = (o: Record<string, string | number | undefined>) =>
  new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
export const expiry = (seconds?: number) => (seconds ? Date.now() + seconds * 1000 : undefined);
