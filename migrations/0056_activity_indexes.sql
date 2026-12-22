-- Automatic updates (INSTALLER_PLAN.md): the installer asks GET
-- /internal/activity whether the installation is quiet - open shifts and
-- the latest order or payment across all orgs. These keep that an index
-- lookup instead of a full scan of the biggest tables.
-- Applied with: wrangler d1 migrations apply arcanum-backend --remote
CREATE INDEX IF NOT EXISTS idx_shifts_status ON shifts(status);
CREATE INDEX IF NOT EXISTS idx_orders_submitted_at ON orders(submitted_at);
CREATE INDEX IF NOT EXISTS idx_charges_created_at ON charges(created_at);
