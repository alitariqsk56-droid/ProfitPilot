# Business Operations Center status — 2026-12-10

## Added in this source revision

- Embedded `/app/operations` page in the authenticated merchant workspace.
- Supplier directory records, scoped to the Shopify merchant workspace.
- Draft purchase orders with merchandise, freight, duties and other-cost totals.
- Manual payout-vs-bank-deposit reconciliation records, with currency-specific differences and review status.
- Inventory adjustment audit notes (no marketplace write-back).
- Manual competitor-price observations (no scraper or scheduled monitoring).
- Low-stock alerts from imported WooCommerce products and eBay listing snapshots.
- Rule-based Control Tower alerts for low stock, payout differences and elevated imported refund ratios.
- Basic channel snapshot for WooCommerce/eBay, with links to existing Shopify dashboard and cross-channel contribution pages.
- TikTok Shop removed from customer-facing embedded navigation. Backend code and data models are retained.

## Not complete / requires a separate implementation

- True per-order net profit across all channels, including complete COGS, carrier charges, payment fees, ad allocation, taxes and refund fee reversals.
- Automated marketplace settlement imports and bank-feed connections.
- Automatic stock synchronization and marketplace inventory write-back.
- Supplier email/EDI transmission, goods-received workflow and per-SKU landed-cost allocation.
- Automatic competitor price collection and repricing decisions.
- Return reason classification, reverse logistics, restockability and recovery workflows.
- Full cash-flow forecasting using actual payout dates, liabilities, inventory commitments and bank balances.
- Product lifecycle/cohort scoring and tax/accounting integrations.
- AI diagnosis, scheduled hourly AI reports and automatic AI actions. The Control Tower in this revision is rule-based, not generative AI.

## Deployment and verification

1. Back up the production database.
2. Install dependencies using the repository's lockfile/package manager.
3. Run `npx prisma generate` and `npx prisma migrate deploy` (or the project's documented setup command).
4. Run `npm run typecheck`, `npm run lint`, and `npm run build`.
5. Test tenant isolation with two separate Shopify workspaces.
6. Verify supplier, purchase-order, settlement, inventory-adjustment and competitor-observation create/read flows.
7. Confirm Shopify, WooCommerce and eBay data in the Operations Center against each platform's own records.

The source archive was ZIP-integrity checked. A production build, Prisma validation, live API tests and deployment were not run in this environment because dependencies were not installed and the package registry was unavailable offline.
