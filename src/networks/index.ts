import { bluesky, mastodon } from './open.ts';
import { facebook, instagram, threads } from './meta.ts';
import { linkedin, tiktok, x, youtube } from './oauth.ts';
import type { Network } from './types.ts';

export const networks: Record<string, Network> = { instagram, threads, facebook, tiktok, youtube, x, linkedin, bluesky, mastodon };
/** Networks that make each owner register a developer app before anyone can sign in. */
export const needsApp = (n: string) => !['bluesky', 'mastodon'].includes(n);
