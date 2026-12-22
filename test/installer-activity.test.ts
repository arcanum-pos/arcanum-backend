// GET /internal/activity (INSTALLER_PLAN.md, "Automatic updates"): the
// installer's quiet check - open shifts and the latest order or payment,
// across every org, behind X-Installer-Key.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, apiWith, seedOrg } from './helpers';

const KEY = 'test-installer-key';
const withKey = { INSTALLER_INTERNAL_KEY: KEY };
const activity = (headers: Record<string, string> = { 'X-Installer-Key': KEY }, overrides: Record<string, unknown> = withKey, method = 'GET') =>
  apiWith(overrides as Record<string, string | undefined>, method, '/internal/activity', { headers });

async function shift(orgId: string, status: 'open' | 'closed') {
  const registerId = `reg-${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO registers (id, org_id, name, created_at) VALUES (?, ?, ?, ?)').bind(registerId, orgId, 'Toog', now),
    env.DB.prepare(
      `INSERT INTO shifts (id, org_id, register_id, number, status, opened_at, opening_float_cents, closed_at)
       VALUES (?, ?, ?, 1, ?, ?, 0, ?)`
    ).bind(`shift-${crypto.randomUUID()}`, orgId, registerId, status, now, status === 'closed' ? now : null),
  ]);
}

async function order(orgId: string, at: string) {
  const tabId = `tab-${crypto.randomUUID()}`;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO tabs (id, org_id, number, label, status, opened_at) VALUES (?, ?, 1, 'T', 'open', ?)`).bind(tabId, orgId, at),
    env.DB.prepare(`INSERT INTO orders (id, org_id, tab_id, source, submitted_at) VALUES (?, ?, ?, 'kassa', ?)`).bind(`order-${crypto.randomUUID()}`, orgId, tabId, at),
  ]);
}

const charge = (orgId: string, at: string) =>
  env.DB.prepare(`INSERT INTO charges (id, org_id, method, status, amount_cents, created_at) VALUES (?, ?, 'cash', 'succeeded', 100, ?)`)
    .bind(`charge-${crypto.randomUUID()}`, orgId, at)
    .run();

describe('GET /internal/activity - access', () => {
  it('needs the installer key', async () => {
    expect((await activity({})).status).toBe(401);
    expect((await activity({ 'X-Installer-Key': 'wrong' })).status).toBe(401);
    expect((await activity({ 'X-Installer-Key': `${KEY}x` })).status).toBe(401);
    expect((await activity({ 'X-Installer-Key': KEY.slice(0, -1) })).status).toBe(401);
    expect((await activity({ Authorization: `Bearer ${KEY}` })).status).toBe(401);
    const ok = await activity();
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ openShifts: expect.any(Number), lastActivityAt: expect.toSatisfy((v: unknown) => v === null || typeof v === 'string') });
  });

  it('does not exist without INSTALLER_INTERNAL_KEY (older installations), for other methods, or through the bff', async () => {
    expect((await activity({ 'X-Installer-Key': KEY }, { INSTALLER_INTERNAL_KEY: undefined })).status).toBe(404);
    expect((await activity({ 'X-Installer-Key': '' }, { INSTALLER_INTERNAL_KEY: '' })).status).toBe(404);
    expect((await activity({ 'X-Installer-Key': KEY }, withKey, 'POST')).status).toBe(404);
    // arcanum-bff's proxy always adds X-Forwarded-By.
    expect((await activity({ 'X-Installer-Key': KEY, 'X-Forwarded-By': 'bff' })).status).toBe(404);
    // The suite itself has no key set.
    expect((await api('GET', '/internal/activity')).status).toBe(404);
  });
});

describe('GET /internal/activity - what it reports', () => {
  it('counts open shifts only, across every org', async () => {
    const before = (await activity()).body.openShifts as number;
    const [a, b] = [await seedOrg(), await seedOrg()];
    await shift(a.orgId, 'open');
    await shift(b.orgId, 'open');
    await shift(a.orgId, 'closed');
    await shift(b.orgId, 'closed');
    expect((await activity()).body.openShifts).toBe(before + 2);
  });

  it('lastActivityAt is the latest order or payment across every org', async () => {
    const [a, b] = [await seedOrg(), await seedOrg()];
    // Far in the future, so nothing else in this database is later.
    await order(a.orgId, '2098-01-01T10:00:00.000Z');
    await charge(b.orgId, '2098-01-01T11:00:00.000Z');
    expect((await activity()).body.lastActivityAt).toBe('2098-01-01T11:00:00.000Z');
    await order(b.orgId, '2098-01-01T12:00:00.000Z');
    expect((await activity()).body.lastActivityAt).toBe('2098-01-01T12:00:00.000Z');
    await charge(a.orgId, '2098-01-01T12:30:00.000Z');
    expect((await activity()).body.lastActivityAt).toBe('2098-01-01T12:30:00.000Z');
  });

  it('is null and zero on an installation without any', async () => {
    // A database of its own (the offline sync tests' cloud), emptied of these.
    await env.CLOUD_DB.batch(['DELETE FROM charges', 'DELETE FROM orders', 'DELETE FROM shifts'].map((sql) => env.CLOUD_DB.prepare(sql)));
    const res = await activity({ 'X-Installer-Key': KEY }, { ...withKey, DB: env.CLOUD_DB });
    expect(res).toEqual({ status: 200, body: { openShifts: 0, lastActivityAt: null } });
  });
});
