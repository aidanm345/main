import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: { bindings: {
      TEST_MIGRATIONS: await readD1Migrations('./migrations'), BASE_URL: 'https://postdeck.test',
      ACCESS_KEY: 'test-key', ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
    } },
  })],
  test: { setupFiles: ['./test/setup.ts'] },
}));
