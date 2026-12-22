import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// A .sql file split into single statements (D1 exec/prepare want one at a
// time) — read here, in Node, so any schema.sql change flows straight into
// the tests. `--` comments are stripped first since some contain ';'.
function sqlStatements(file: string): string[] {
  const sql = readFileSync(new URL(file, import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
  // A trigger's body has its own ';'s: keep CREATE TRIGGER … END together.
  const statements: string[] = [];
  let trigger = '';
  for (const piece of sql.split(';').map((s) => s.trim()).filter(Boolean)) {
    if (trigger || /^CREATE TRIGGER/i.test(piece)) {
      trigger = trigger ? `${trigger}; ${piece}` : piece;
      if (/\bEND$/i.test(piece)) {
        statements.push(trigger);
        trigger = '';
      }
    } else statements.push(piece);
  }
  return statements;
}

// Stand-in for arcanum-devicehub / arcanum-mailer: records every call so a
// test can assert on it (GET /__calls), and never reaches a real Worker.
function recordingService(name: string) {
  const calls: { path: string; body: unknown }[] = [];
  return async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === '/__calls') return Response.json(calls);
    const text = await request.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    calls.push({ path, body });
    // devicehub's order hub tickets (self-order.ts): a recognisable stand-in.
    if (path === '/orders/ticket') return Response.json({ ticket: `ticket-for-${(body as { tab_id?: string })?.tab_id}` });
    return Response.json({ ok: true, stub: name });
  };
}

// Two projects (SELF_HOSTING.md): the Worker in the Workers runtime as on
// Cloudflare, and the self-hosted server (src/node.ts) on Node.
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              bindings: {
                // The Workers Free plan's D1 limit per invocation — see src/query-budget.ts.
                D1_QUERY_LIMIT: '50',
                TEST_SCHEMA: JSON.stringify(sqlStatements('./schema.sql')),
                // Its seed is org-specific — test/catalog-seed.test.ts runs it.
                TEST_MIGRATION_0013: JSON.stringify(sqlStatements('./migrations/0013_catalog.sql')),
                // Every migration file, in order — see test/installation.test.ts.
                TEST_MIGRATIONS: JSON.stringify(
                  readdirSync(new URL('./migrations/', import.meta.url))
                    .filter((f) => f.endsWith('.sql'))
                    .sort()
                    .map((name) => ({ name, sql: readFileSync(new URL(`./migrations/${name}`, import.meta.url), 'utf8') }))
                ),
                // A self-hosted installation's allowlist (see instance-admins.ts): test users are *@test.
                INSTANCE_ADMIN_EMAILS: '*@test, boss@example.test',
                // The installation's login provider's issuer — the test users' (helpers.ts).
                DEFAULT_IDP_ISSUER_URL: 'https://issuer.test/',
                // wrangler.jsonc is the demo instance's (internal); the suite runs
                // as the default kind — tests of the other modes pass their own env.
                ORG_CREATION: 'admins',
                DEMO_INSTALL_URL: 'https://start.test',
                BOOTSTRAP_API_KEY: 'test-bootstrap-key',
                // Test-only values — never real secrets. ENCRYPTION_KEY must be
                // base64 of 32 bytes (see CLAUDE.md: hex silently breaks crypto).
                ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
                INTERNAL_API_KEY: 'test-internal-key',
                BFF_INTERNAL_KEY: 'test-bff-key',
                MAILER_INTERNAL_KEY: 'test-mailer-key',
                PUBLIC_BASE_URL: 'https://arcanum.test',
                // A developer's own .dev.vars may point these at local Workers;
                // blank them so tests always go through the stub bindings below.
                DEVICEHUB_LOCAL_URL: '',
                MAILER_LOCAL_URL: '',
                // Unset as on older installations; test/installer-activity.test.ts passes its own.
                INSTALLER_INTERNAL_KEY: '',
                // The tests' installation is a box (node.ts sets it); the cloud in test/sync-push.test.ts blanks it.
                SYNC_SENDER: '1',
              },
              // A second installation's database: the cloud in the offline sync tests (test/sync-push.test.ts).
              d1Databases: { CLOUD_DB: 'cloud-test-db' },
              serviceBindings: {
                ARCANUM_DEVICEHUB_SERVICE: recordingService('devicehub'),
                ARCANUM_MAILER_SERVICE: recordingService('mailer'),
              },
            },
          }),
        ],
        test: {
          name: 'cloudflare',
          include: ['test/*.test.ts'],
          setupFiles: ['./test/setup.ts'],
          // The org export/import tests run hundreds of statements; on the release
          // workflow's shared runners they've gone past the 5 s default.
          testTimeout: 30_000,
        },
      },
      {
        resolve: { alias: { 'cloudflare:workers': fileURLToPath(new URL('./src/node/workers.ts', import.meta.url)) } },
        test: { name: 'node', environment: 'node', include: ['test/node/*.test.ts'] },
      },
    ],
  },
});
