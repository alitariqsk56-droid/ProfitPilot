# eBay integration status — ported into the main app

The eBay source project remains available under `integrations/ebay-seller-operations-platform/` as a reference. The first integration slice has now been ported into the main React Router + Prisma application; the PHP/Next.js runtime is not required for the new eBay connection.

## Implemented in the main app source
- Shopify merchant authentication is used to identify the workspace for eBay connect, sync, view and disconnect actions.
- eBay OAuth 2.0 authorization start and callback routes with persisted, expiring, single-use state.
- Access and refresh tokens are encrypted at rest with AES-256-GCM using `APP_ENCRYPTION_KEY`.
- Prisma models and a PostgreSQL migration for eBay connections, order snapshots, order lines, inventory/listing snapshots and finance transactions.
- Server-side eBay Sell API adapter for access-token refresh, order sync (90-day window, up to 500 orders per sync), inventory/offer sync (up to 500 SKUs per sync), and finance transaction import (up to 1,000 per sync).
- Embedded `/app/ebay` dashboard with connection state, order and inventory tables, source-currency-aware order totals, sync and disconnect controls.
- Navigation entry added to the main app.
- Order snapshots intentionally omit buyer names and raw order payloads to reduce stored personal data.

## Still incomplete / not verified
- The database migration has been authored but has not been applied to a live database.
- eBay developer application credentials, production RuName and seller authorization have not been configured or tested.
- No live eBay sandbox/production API sync has been run from this environment.
- The sync uses bounded first-page windows; scheduled incremental sync, durable background jobs, full pagination/backfill and robust rate-limit retries are not implemented.
- Finance transactions are imported where the `sell.finances` scope is granted, but they are not yet reconciled into per-order net profit or a unified cross-channel profit ledger.
- Listing write operations, repricing, competitor checks, PDF invoices/reports, buyer messaging and AI listing assistance have not been ported.
- Shared customer identity, eBay line-level COGS capture and full refund/return reconciliation are not implemented.
- Typecheck, production build, migration deployment, OAuth, tenant-isolation and live API tests remain to be run.

## Required deployment configuration
- `EBAY_CLIENT_ID` — eBay application client ID.
- `EBAY_CLIENT_SECRET` — eBay application client secret.
- `EBAY_REDIRECT_URI` — the eBay RuName configured in the developer portal. Configure that RuName to redirect to `https://YOUR_APP_DOMAIN/auth/ebay/callback`.
- `EBAY_ENVIRONMENT` — `sandbox` for initial testing; switch to `production` only after approval and verification.
- `EBAY_SCOPES` — optional override; defaults include fulfillment read, inventory, finance and identity read scopes.
- `EBAY_MARKETPLACE_ID` — optional marketplace header for Finances API calls; defaults to `EBAY_US` (set to the seller's relevant marketplace where required).
- `APP_ENCRYPTION_KEY` — existing 32-byte hex encryption key used by the main app.

Upstream reference: https://github.com/Mehmood60/seller-operations-platform


## Added eBay seller tools (2026-12-10)
- Tenant-scoped PDF invoice download route: `/app/ebay/invoice/:orderId`.
- Cost-based repricing suggestions: seller enters unit cost, target gross margin and estimated fee rate; suggested price is calculated as `unitCost / (1 - feeRate - targetMargin)`. The app does not publish price changes to eBay.
- AI listing-copy assistant route uses the optional Groq OpenAI-compatible API; configure `GROQ_API_KEY` and optionally `GROQ_MODEL`. AI use may incur charges and generated copy requires seller review.
- Unified cross-channel contribution view: Shopify, WooCommerce and eBay orders grouped by currency; eBay negative finance transactions are treated as fees and saved eBay SKU costs are used when available. Shopify/WooCommerce cost and fee coverage is incomplete; this is not audited net profit.
- Apply the new Prisma migration `20261210010000_ebay_listing_tools` before running the app.


## eBay order/payment and payout reconciliation update (2026-12-15)
- Persist the Fulfillment API `orderPaymentStatus` separately from fulfillment status, so returned order records visibly distinguish payment state from shipping/fulfillment state. This does not create a complete unpaid-checkout feed: do not assume every pending/unpaid checkout is exposed by the Fulfillment order endpoint.
- Expand Finances API ingestion to persist transaction status, booking entry, payout ID and raw transaction payload for audit/reconciliation. Handle HTTP 204 (no matching transactions/funds) as an empty result, not a sync failure.
- Add separate payout snapshots from `GET /sell/finances/v1/payout` and pending-funds snapshots from `GET /sell/finances/v1/seller_funds_summary`. Show payout status, date, amount, transaction count and pending/available/processing/on-hold funds in the eBay dashboard.
- Add migration `20261215000000_ebay_payout_reconciliation`. Apply migrations before deployment.
- Payout amounts and seller funds are not treated as new sales revenue. Bank deposits are not independently verified; sellers should match eBay bank reference/payout information against their bank statement.
- Still requires eBay developer credentials, granted `sell.finances` scope, live/sandbox integration tests, database migration, and verification of the exact response payloads for the seller's marketplace. No live API test was possible in this editing environment.
