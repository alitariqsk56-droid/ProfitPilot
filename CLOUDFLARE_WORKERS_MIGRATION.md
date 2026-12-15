# Cloudflare Workers migration — implementation plan and release gate

## Current status: NOT MIGRATED

This project is still a Node.js React Router application. The current `npm run build` output is intended for `react-router-serve`, not for a Workers runtime. Do not run `wrangler deploy` against the existing Node build and assume it is production-ready.

The `npm run audit:cloudflare` command performs a static scan of `app/` for known Node/runtime assumptions. It is intentionally a blocking audit: a clean result is necessary but not sufficient for release.

## Findings in this project

- `app/entry.server.tsx` uses `stream`, `PassThrough`, `renderToPipeableStream`, and `@react-router/node`.
- `app/shopify.server.ts` imports Shopify's Node adapter and Prisma session storage.
- `app/db.server.ts` creates a standard Prisma Client and encrypts session tokens with Node crypto and Buffer.
- Ad-platform token encryption, OAuth state generation, internal sync worker authorization, attribution hashing/HMAC, and customer privacy webhooks also use Node crypto/Buffer or `process.env`.
- Background order and ad synchronization currently run through protected HTTP worker routes; they are not yet Cloudflare scheduled handlers.

## Recommended target architecture

Keep the current Node deployment operational while building a separate Workers deployment target. Do not swap the production entry point until the Worker build, Shopify auth, session persistence, webhooks, and data sync have passed staging tests.

1. **React Router runtime:** add the Cloudflare Vite plugin and Workers entry point supported by the exact React Router 7 version in this repository. Replace the Node streaming entry with Web Streams/Workers rendering. Keep Node and Worker build configurations separate during migration.
2. **Shopify SDK:** the currently installed `@shopify/shopify-app-react-router` package is configured with the Node adapter. Verify a supported Cloudflare adapter for the exact installed package version before changing imports. Shopify's public SDK docs describe configurable session storage, but the Prisma session-storage package in this repo is not proven Workers-compatible. Build a tested storage adapter if needed.
3. **PostgreSQL:** preserve PostgreSQL and all existing tenant data. For Prisma 6.19, investigate the documented engine-less client (`engineType = "client"`) plus a supported edge driver adapter, or Hyperdrive with a supported TCP driver and `nodejs_compat`. The current standard generated client is not a drop-in Worker client. Validate transaction semantics, connection lifecycle, and pool behavior under concurrent requests. Do not migrate to D1 merely to make the deployment easier; the existing schema and financial data are PostgreSQL-based.
4. **Secrets and crypto:** move environment access to Worker bindings passed through request context. Replace Node crypto/Buffer operations with Web Crypto and `Uint8Array` helpers. Keep the existing AES-GCM envelope format readable, and write compatibility tests against already-encrypted `enc:v1:` session/ad tokens before cutover. Never log secrets or decrypted tokens.
5. **Background work:** move queue processing to a scheduled Worker/Cron Trigger or a supported queue consumer. Keep the current per-job lock token, retry/backoff, idempotency key, and bounded batch semantics. Webhook requests should enqueue and return quickly; do not perform historical Shopify imports inside a webhook request.
6. **Caching and tenant isolation:** retain per-shop cache keys and fencing tokens. Verify every cache read/write includes the canonical shop identifier and report range. Never share financial snapshots across shops. Invalidate or enqueue refreshes on relevant order/refund/cost changes.
7. **Observability and rate limits:** add structured request IDs, per-shop latency/error metrics, queue age/depth metrics, Shopify GraphQL throttle handling, and database timeout/pool metrics. Design against the actual Workers and Hyperdrive plan limits in the Cloudflare dashboard; quotas can change and are not a substitute for load tests.

## Required validation sequence

- [ ] Worker-specific dependency install and production build succeeds.
- [ ] Static audit has no unresolved blockers (`npm run audit:cloudflare`).
- [ ] Existing refund reconciliation and profit-quality tests pass.
- [ ] Encryption compatibility tests prove old encrypted session/ad tokens decrypt correctly and new values round-trip.
- [ ] Shopify OAuth install/reinstall and offline/online session behavior pass on a development shop.
- [ ] All configured webhooks pass signature verification and enqueue idempotently.
- [ ] Customer data request/redaction workflows pass against test records.
- [ ] Dashboard, refunds, product costs, attribution, ad connections, and TikTok Shop screens pass in Worker staging.
- [ ] Queue retries, expired leases, duplicate events, and scheduled processing pass.
- [ ] Load tests cover both a warm cache and cold cache, one shop and many shops, plus concurrent webhook/sync activity.
- [ ] Production cutover has rollback instructions and verified database backups.

## 500-user acceptance test

Use k6 from outside Cloudflare. Test 500 virtual users for at least 3 minutes, then repeat with a cold cache and a multi-shop distribution. Acceptance targets: less than 1% HTTP errors, dashboard p95 below 5 seconds for warm-cache requests, no tenant data leakage, no Shopify throttling spiral, no database pool exhaustion, and no missing/duplicated financial totals. Also measure daily Worker requests and database statements against the actual plan quotas. The current load script's single-session scenario is only a starting point; it does not prove 500 distinct merchant shops.

## Important platform references

- Cloudflare React Router framework guide: https://developers.cloudflare.com/workers/framework-guides/web-apps/react-router/
- Prisma ORM v6 Cloudflare deployment: https://www.prisma.io/docs/orm/v6/prisma-client/deployment/edge/deploy-to-cloudflare
- Cloudflare Hyperdrive + Prisma: https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/prisma-orm/
- Shopify React Router SDK: https://shopify.dev/docs/api/shopify-app-react-router/latest
- Shopify app deployment: https://shopify.dev/docs/apps/launch/deployment
