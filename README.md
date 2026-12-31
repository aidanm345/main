# Postdeck

A self-hosted social media planner you can also run from Claude. One Cloudflare Worker serves:

- a dashboard: calendar, composer, results, account setup
- a Claude connector (MCP) at `/mcp`, protected by OAuth
- a job that runs every minute to publish what is due and refresh figures

Networks: Instagram, Threads, Facebook Pages, TikTok, YouTube, X, LinkedIn, Bluesky, Mastodon.

## Connecting accounts

- **One-click sign-in.** Networks only let approved apps post. Save a [Zernio](https://zernio.com) API key once under Accounts, and each network gets a plain "Sign in" button that uses Zernio's approved apps. Posts, media links and figures for those accounts pass through Zernio, which charges per account after the first two.
- **Your own developer app.** Works without Zernio, but each network needs its own app, and some need a review.
- **Bluesky and Mastodon** need neither.

## Code

| Path | What it holds |
| --- | --- |
| `src/index.ts` | Routes, sign-in, OAuth consent, dashboard API |
| `src/service.ts` | Accounts, posts, publishing, analytics |
| `src/mcp.ts` | Tools Claude can use |
| `src/networks/` | One adapter per network |
| `src/ui.html` | The dashboard |
| `migrations/` | D1 schema |

## Run and deploy

```sh
npm install
npm test
npm run typecheck
npm run dev      # needs .dev.vars with ACCESS_KEY, ENC_KEY and BASE_URL=http://localhost:8787
npm run deploy   # applies migrations, then deploys
```

To host your own copy, create the D1 database and two KV namespaces, put their ids and your address in `wrangler.jsonc`, and set two secrets with `wrangler secret put`:

- `ACCESS_KEY`: a long random string. It is the only thing that signs you in, and replacing it signs every browser out.
- `ENC_KEY`: 32 random bytes in base64. It encrypts saved tokens, so changing it means reconnecting every account.

## How publishing avoids double posts

Each account in a post is claimed by one run at a time. The adapter marks the moment right before the request that makes a post public. A failure before that mark is retried. A failure after it, other than a rate limit, is reported and waits for you, because the post may have gone out.

One-click accounts work differently: every post carries a key, and Zernio answers a repeated key with the first post for 24 hours. An unclear failure is therefore sent again with the same key.

## Limits

- Images up to 15 MB and videos up to 140 MB, less on some networks. Media is stored in KV and deleted after 30 days once nothing needs it.
- LinkedIn shares no figures for personal profiles.
- `LINKEDIN_VERSION` and `META_VERSION` in `wrangler.jsonc` need raising about once a year, when those versions are retired.
