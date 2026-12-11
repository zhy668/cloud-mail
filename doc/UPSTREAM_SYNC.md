# Upstream synchronization

## Source and compatibility

- Upstream: `https://github.com/maillab/cloud-mail`, commit `20662c510dc575c93c630cbf4fbff8264d4aaa0f` (after v3.6.1).
- Original custom branch: `SMTP2GO-enhanced`, commit `7b09207e090fdf8840a921a5e09fb19cb55e7a83`.
- Local backup: `backup/smtp2go-before-maillab-sync-20261211`.
- Integration branch: `sync/maillab-3.6.1-preserve-api`.
- The upstream history was rewritten. The historical commits `f730dbf` and `e6400f6` have the identical tree `70213aa25eaf88cfad65322bfe6c756a278c6dc9`. History bridge commits connect the rewritten lineage; the integration then uses the newer pre-custom upstream baseline `d7c9bf4` to avoid replaying unrelated old changes. Future merges can use the imported upstream ancestry normally.

The synchronization retains upstream real-time mail notifications, advanced search, CC/BCC, external-image proxying, HTML sanitization, OAuth providers, login verification, webhook delivery, automatic cleanup and initialization. Custom functionality remains available:

- UUID user API tokens, credential-based generation/revocation, live role permissions and mailbox quotas.
- Existing `/api/user/account/*`, `/api/user/email/list`, `/api/user/api/status` and `/api/my/apiStatus` contracts.
- Public-token mailbox management and user deletion by email, user ID or mixed batch identifiers.
- Multiple administrators, role-limit exemptions, user mailbox management and exact-user mail filtering.
- SMTP2GO sending, provider fallback, attachments and inline images.
- SMTP2HTTP ingestion, domain restrictions, API-key authentication and optional IP allowlists. `/api/inbound` remains supported; `/inbound` is an alias.

Compatibility fixes also invalidate rotated/revoked cached tokens, reject disabled users, prevent cross-user plus-address ownership, and preserve unmasked provider secrets when reading management settings.

## Deployment safety

1. **Back up the production D1 database before deploying.** New upstream code automatically runs initialization/migrations on the first API request when the settings cache version changes. `run_init=false` does not disable this behavior. The former `/init/:secret` route was removed upstream; the optional workflow check now uses `/api/setting/websiteConfig` instead.
2. Preserve existing D1/KV IDs, the `email` R2 bucket and Worker variables/secrets. The GitHub workflow still uses `D1_DATABASE_ID` and `KV_NAMESPACE_ID`; it does not recreate these resources. Direct deployments using ID-less bindings must be reviewed against existing dashboard resources before execution.
3. Deploy the `MailHub` Durable Object binding named `ws` and its SQLite migration together with the Worker. All Wrangler configurations include them and the new forwarding binding.
4. Keep `INBOUND_API_KEYS` or KV key `inbound_api_keys` configured. Ingestion intentionally refuses requests when no key is configured; the former hardcoded default key is not accepted. Never commit real keys.
5. Existing API tokens and quota fields are preserved by additive migrations. The legacy `auto_refresh_time` column is migrated to `auto_refresh`; missing columns are added individually to tolerate partially upgraded databases. Ordinary JWT browser sessions may require a new login because upstream introduces an authentication generation check.
6. GitHub production deployment is now manual (`workflow_dispatch`) so synchronizing `SMTP2GO-enhanced` does not implicitly deploy to one of the two accounts. The default Wrangler build also refuses Cloudflare Workers Builds (`WORKERS_CI`) unless `ALLOW_CLOUDFLARE_AUTO_DEPLOY=true` is explicitly configured. Do not opt in without account-specific resource bindings and a backup procedure.
7. Use Node.js 24 and pnpm 11.5.2 for reproducible installs with the imported lockfiles. `pnpm --prefix mail-worker test` now runs tests; the old test-deployment command is explicitly named `deploy:test`.

## Verification

```powershell
pnpm --prefix mail-worker install --frozen-lockfile
pnpm --prefix mail-vue install --frozen-lockfile
pnpm --prefix mail-worker test
pnpm --prefix mail-vue build
pnpm --prefix mail-worker exec wrangler deploy --dry-run
```

The regression suite runs inside the Workers runtime with isolated local D1/KV/R2 bindings, synthetic credentials and mocked SMTP2GO calls. It covers old-schema upgrades, token persistence/rotation/revocation, login sessions, user isolation, exact-user deletion, role permissions, quota boundaries, plus-alias ownership, settings secret masking and provider attachment formats. Independent local HTTP smoke checks additionally exercise JSON-string domain configuration, multiple administrators and SMTP2HTTP ingestion with a plus-address and attachment.

## Known limitations

- SMTP2GO delivery webhooks were not implemented in the original custom branch and are not added here. `/api/webhooks` remains the Resend callback; do not point SMTP2GO events at it. SMTP2GO real delivery, bounce tracking and provider-side attachment rendering still require a configured staging account for external integration testing.
- API quota counters retain the original read-then-update behavior. Concurrent account creation can exceed the configured quota, and a failed creation after quota reservation may consume a count. Strict accounting needs an atomic quota-and-account transaction as a separate change.
- Upstream migration methods may log duplicate-column messages when replayed. The additive schema repair covers missing columns; regression checks verify repeatability and preservation of custom values.
- A successful dry run or local UI test is not evidence of production delivery. No production database, mailbox, external provider account or deployment was modified during this synchronization.
