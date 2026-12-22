// Thin router — the actual domains live in their own modules:
//   payments/bancontact.ts, payments/sumup.ts   — payment processing
//   payments/charges.ts                          — shared in-flight payment tracking
//   payments/poller.ts                           — ChargePoller DO, fallback for missed callbacks
//   transactions.ts                              — the shared D1 sales ledger
//   tabs.ts                                      — tabs (rekeningen), orders, order lines
//   prep-tickets.ts                              — prep tickets (bonnen) for station screens
//   self-order.ts                                — self-ordering guests (public, no sign-in)
//   catalog.ts                                   — categories, products, catalogs (menukaarten)
//   catalog-import.ts                            — menukaart import/export (spreadsheet rows)
//   reports.ts                                   — sales report
//   org-transfer.ts                              — org data export / import (self-hosting move)
//   demo-orgs.ts                                 — demo orgs for the bootstrapper (internal, bearer key)
//   sync/                                        — offline: a box's outbox, a cloud's backup (OFFLINE.md)
//   devicehub-client.ts                          — outbound calls to arcanum-devicehub
//   organizations/                                — multi-tenant admin portal backend
// Kept as file-level modules within one deployed Worker rather than split into
// separate Workers — see the 2026-09 discussion: Transactions, tabs and
// catalogs aren't coupled to payment processing in a way that tolerates
// network failure, and don't justify the operational cost of separate
// deployments yet.
import { dispatchTablesRoute } from './tables';
import { dispatchShiftsRoute } from './shifts';
import type { Env } from './env';
export type { Env };

import { json, CORS_HEADERS } from './http';
import { createPayment, postBancontactCallback } from './payments/bancontact';
import { createSumupCharge, postSumupAppReturn, postSumupCallback, confirmChargeFromPos, getSumupStatus, listSumupReadersForOrg, pairSumupReaderForOrg, removeSumupReaderForOrg } from './payments/sumup';
import { ChargePoller } from './payments/poller';
import { createTransaction, listTransactions } from './transactions';
import { dispatchOrganizationsRoute } from './organizations/router';
import { dispatchTabsRoute } from './tabs';
import { dispatchCatalogRoute } from './catalog';
import { dispatchCatalogImportRoute } from './catalog-import';
import { dispatchReportsRoute } from './reports';
import { dispatchOrgTransferRoute } from './org-transfer';
import { dispatchDemoOrgsRoute } from './demo-orgs';
import { dispatchInstallerActivityRoute } from './installer-activity';
import { dispatchSelfOrderRoute } from './self-order';
import { dispatchPrintingRoute, dispatchPublicPrintRoute } from './printing';
import { dispatchPrepTicketsRoute } from './prep-tickets';
import { dispatchStaffRoute } from './staff';
import { dispatchPublicDeviceRoute } from './devices';
import { dispatchOrgIconRoute, dispatchPublicIconRoute } from './org-icons';
import { dispatchBrandingRoute, dispatchPublicBrandingRoute } from './branding';
import { dispatchPublicTapRoute } from './tap-to-pay';
import { QueryBudgetExceeded, withQueryBudget } from './query-budget';
import { dispatchSyncRoute } from './sync/replica';
import { dispatchBackupRoute } from './sync/push';
import { deleteOrganization } from './organizations/delete';
import { READ_ONLY_ERROR } from './sync/spec';
import { errorJson } from './errors';

// Durable Object classes must be a named export of the Worker's main entry
// file — re-exported here since it actually lives in payments/poller.ts.
export { ChargePoller };
export { SyncWatch } from './sync/watch';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Free-plan D1 limit enforcement — only active when D1_QUERY_LIMIT is set (tests).
    env = withQueryBudget(env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    try {
      if (request.method === 'POST' && url.pathname === '/payments') {
        return await createPayment(request, env);
      }

      if (request.method === 'POST' && url.pathname === '/sumup/charge') {
        return await createSumupCharge(request, env);
      }

      if (request.method === 'POST' && url.pathname === '/sumup/app-return') {
        return await postSumupAppReturn(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/sumup/confirm') {
        return await confirmChargeFromPos(request, env);
      }

      const sumupStatusMatch = url.pathname.match(/^\/sumup\/status\/([^/]+)$/);
      if (request.method === 'GET' && sumupStatusMatch) {
        return await getSumupStatus(request, sumupStatusMatch[1], env);
      }

      if (request.method === 'GET' && url.pathname === '/sumup/readers') {
        return await listSumupReadersForOrg(request, env);
      }

      if (request.method === 'POST' && url.pathname === '/sumup/readers') {
        return await pairSumupReaderForOrg(request, env);
      }

      const sumupReaderMatch = url.pathname.match(/^\/sumup\/readers\/([^/]+)$/);
      if (request.method === 'DELETE' && sumupReaderMatch) {
        return await removeSumupReaderForOrg(request, env, decodeURIComponent(sumupReaderMatch[1]));
      }

      // Payment-provider webhook callbacks — reached via the BFF's
      // unauthenticated /api/callback/* passthrough (see arcanum-bff's
      // router.ts), never called directly by a browser. Each verifies its
      // own authenticity (SumUp: a per-charge token embedded in the URL;
      // Bancontact: a JWS signature) rather than relying on this being
      // unauthenticated-by-design at the BFF layer alone.
      const sumupCallbackMatch = url.pathname.match(/^\/callback\/sumup\/([^/]+)\/([^/]+)$/);
      if (request.method === 'POST' && sumupCallbackMatch) {
        return await postSumupCallback(request, env, sumupCallbackMatch[1], sumupCallbackMatch[2]);
      }

      if (request.method === 'POST' && url.pathname === '/callback/bancontact') {
        return await postBancontactCallback(request, env);
      }

      if (request.method === 'POST' && url.pathname === '/transactions') {
        return await createTransaction(request, env);
      }

      if (request.method === 'GET' && url.pathname === '/transactions') {
        return await listTransactions(request, env);
      }

      // The bootstrapper's service-binding calls — gated by BOOTSTRAP_API_KEY
      // and ORG_CREATION=internal, never reachable with a browser session
      // (see demo-orgs.ts's header for why the bff can't get a caller here).

      if (url.pathname.startsWith('/internal/')) {
        const demoResponse = await dispatchDemoOrgsRoute(request, env, url.pathname);
        if (demoResponse) return demoResponse;
        // The installer's quiet check before an automatic update (X-Installer-Key).
        const activityResponse = await dispatchInstallerActivityRoute(request, env, url.pathname);
        if (activityResponse) return activityResponse;
      }

      // Self-ordering guests (not signed in) — arcanum-bff's /api/public/*.
      if (url.pathname.startsWith('/public/')) {
        // A station screen or customer display paired with its code alone.
        // A ticket printer asking for its work (Server Direct Print).
        const printResponse = await dispatchPublicPrintRoute(request, env, url.pathname);
        if (printResponse) return printResponse;
        const pairResponse = await dispatchPublicDeviceRoute(request, env, url.pathname);
        if (pairResponse) return pairResponse;
        // An organisation's own app icons (org-icons.ts), for arcanum-bff's /icons/org/….
        const iconResponse = await dispatchPublicIconRoute(request, env, url.pathname);
        if (iconResponse) return iconResponse;
        // The customer display's logo and colours (branding.ts).
        const brandingResponse = await dispatchPublicBrandingRoute(request, env, url);
        if (brandingResponse) return brandingResponse;
        // A kassa's Tap to Pay payment, by its QR (tap-to-pay.ts).
        const tapResponse = await dispatchPublicTapRoute(request, env, url.pathname);
        if (tapResponse) return tapResponse;
        const publicResponse = await dispatchSelfOrderRoute(request, env, url.pathname);
        if (publicResponse) return publicResponse;
        // A guest who scanned a table's QR (release C).
        const tableResponse = await dispatchTablesRoute(request, env, url.pathname);
        if (tableResponse) return tableResponse;
      }

      // Offline sync (sync/replica.ts): the box's calls with its sync key, and
      // a backup's link code - before the org routes, which would read
      // 'backups' as an org id.
      if (url.pathname.startsWith('/sync/') || url.pathname === '/organizations/backups') {
        const syncResponse = await dispatchSyncRoute(request, env, url.pathname);
        if (syncResponse) return syncResponse;
      }

      if (url.pathname.startsWith('/organizations')) {
        // First: /organizations/import/start would otherwise be read as an org id.
        const transferResponse = await dispatchOrgTransferRoute(request, env, url.pathname);
        if (transferResponse) return transferResponse;
        // An org's backup (sync/push.ts): link, status, unlink.
        const backupResponse = await dispatchBackupRoute(request, env, url.pathname);
        if (backupResponse) return backupResponse;
        // Deleting an org (organizations/delete.ts), in steps.
        const deleteMatch = request.method === 'DELETE' && url.pathname.match(/^\/organizations\/([^/]+)$/);
        if (deleteMatch) return deleteOrganization(request, env, decodeURIComponent(deleteMatch[1]));
        const iconsResponse = await dispatchOrgIconRoute(request, env, url.pathname);
        if (iconsResponse) return iconsResponse;
        const brandingResponse = await dispatchBrandingRoute(request, env, url.pathname);
        if (brandingResponse) return brandingResponse;
        // Tabs live under the org path (so they share its BFF route and
        // membership check) but aren't admin-portal code — own module.
        const tabsResponse = await dispatchTabsRoute(request, env, url.pathname);
        if (tabsResponse) return tabsResponse;
        // Before the prep tickets: stations/:id/printer is ours.
        const printingResponse = await dispatchPrintingRoute(request, env, url.pathname);
        if (printingResponse) return printingResponse;
        const ticketsResponse = await dispatchPrepTicketsRoute(request, env, url.pathname);
        if (ticketsResponse) return ticketsResponse;
        const staffResponse = await dispatchStaffRoute(request, env, url.pathname);
        if (staffResponse) return staffResponse;
        const shiftsResponse = await dispatchShiftsRoute(request, env, url.pathname);
        if (shiftsResponse) return shiftsResponse;
        const tablesResponse = await dispatchTablesRoute(request, env, url.pathname);
        if (tablesResponse) return tablesResponse;
        // Before the generic catalog routes, which would read 'import' as a catalog id.
        const importResponse = await dispatchCatalogImportRoute(request, env, url.pathname);
        if (importResponse) return importResponse;
        const catalogResponse = await dispatchCatalogRoute(request, env, url.pathname);
        if (catalogResponse) return catalogResponse;
        const reportsResponse = await dispatchReportsRoute(request, env, url.pathname);
        if (reportsResponse) return reportsResponse;
        const response = await dispatchOrganizationsRoute(request, env, url.pathname);
        if (response) return response;
      }

      return json({ error: 'Not found' }, 404);
    } catch (err) {
      // A replica org's guard triggers (sync/spec.ts): read-only until promoted.
      if ((err as Error)?.message?.includes(READ_ONLY_ERROR)) return errorJson('org_read_only', 403);
      if (err instanceof QueryBudgetExceeded) return json({ error: 'Query budget exceeded', details: err.message }, 500);
      return json({ error: 'Unexpected worker error', details: (err as Error).message }, 502);
    }
  },
};
