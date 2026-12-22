// The installer's quiet check for automatic updates (INSTALLER_PLAN.md,
// "Automatic updates"): it updates an installation only when nobody is
// selling, so it asks first.
//
//   GET /internal/activity   X-Installer-Key: <INSTALLER_INTERNAL_KEY>
//     → 200 { openShifts, lastActivityAt }
//
// openShifts: shifts still open, across every org. lastActivityAt: the
// latest order or payment (charge) across every org, ISO, or null when
// there has been none. One query, each part an index lookup (migration 0056).
//
// INSTALLER_INTERNAL_KEY is optional (older installations don't have it):
// unset, the route doesn't exist (404). A wrong or missing key: 401.
//
// Not reachable through arcanum-bff: its proxy only forwards the paths in
// its router (none under /internal), and anything it forwards carries
// X-Forwarded-By, which is turned away here as if the route didn't exist.
import type { Env } from './env';
import { json } from './http';
import { sameKey } from './keys';

export interface Activity {
  openShifts: number;
  lastActivityAt: string | null;
}

export async function installationActivity(env: Env): Promise<Activity> {
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM shifts WHERE status = 'open') AS open_shifts,
            (SELECT MAX(submitted_at) FROM orders) AS last_order,
            (SELECT MAX(created_at) FROM charges) AS last_charge`
  ).first<{ open_shifts: number; last_order: string | null; last_charge: string | null }>();
  const times = [row?.last_order, row?.last_charge]
    .filter((t): t is string => Boolean(t))
    .map((t) => Date.parse(t))
    .filter((t) => Number.isFinite(t));
  return {
    openShifts: Number(row?.open_shifts ?? 0),
    lastActivityAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
  };
}

export async function dispatchInstallerActivityRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  if (pathname !== '/internal/activity' || request.method !== 'GET') return null;
  if (!env.INSTALLER_INTERNAL_KEY || request.headers.has('X-Forwarded-By')) return null;
  if (!sameKey(request.headers.get('X-Installer-Key') ?? '', env.INSTALLER_INTERNAL_KEY)) return json({ error: 'Unauthorized' }, 401);
  return json(await installationActivity(env));
}
