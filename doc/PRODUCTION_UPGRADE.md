# Production upgrade verification

Upstream source: `maillab/cloud-mail@20662c510dc575c93c630cbf4fbff8264d4aaa0f`, with the retained custom API, multi-administrator, SMTP2GO and SMTP2HTTP features.

## Targets

| Cloudflare profile | Existing site | Deployed Worker version | Original users | Original mailboxes | Original messages | Original attachment records |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `default` | `https://wyattzheng.eu.org` | `b6b7d491-6349-4a84-8a1b-8f1be910149a` | 5 | 1113 | 4474 | 1 |
| `siemens` | `https://mail.iwyatt.com` | `7e1c90fa-78d7-41be-a60b-3e76ac7c4117` | 6 | 1885 | 1815 | 14 |

Both deployments used the existing account-specific D1 IDs, KV namespace IDs and `email` R2 buckets. No replacement production database or storage namespace was created. Runtime variables, JWT secrets and the inbound secret binding were preserved and compared after deployment. An existing user API token on each deployment was successfully verified without rotating it.

Before deployment, both complete D1 SQL exports were restored locally. Every original row and field was compared after two initialization passes; no lost rows were found. The only intended setting conversion is `auto_refresh_time` to the upstream `auto_refresh` switch. Existing password hashes, API tokens, role permissions, quota counters, provider configuration and attachment references were preserved.

Production schedules were temporarily omitted during deployment. Automatic mail cleanup was verified as disabled (`auto_clean_days = 0`) before enabling the hourly schedule required by the new upstream reset logic. No external test emails were sent.

## Backups

Backups are retained locally under:

```text
.local-backups/cloud-mail-upgrade-20261211/
```

The directory is Git-ignored and must never be published. It contains private mail data and sensitive configuration. `backup-manifest.json` records byte counts and SHA-256 checksums. Pre-upgrade exports are approximately 85.8 MB and 57.1 MB. KV values, original Worker metadata/code, R2 object metadata and all existing R2 objects were also saved. Keep an additional encrypted copy on a separate device.

## Deployment policy

`SMTP2GO-enhanced` remains the primary project branch. GitHub production deployment is now manual rather than push-triggered. Cloudflare Workers Builds could not be fully inspected with the available OAuth scopes; its default Wrangler build path is guarded by `mail-worker/scripts/build.cjs`, which rejects `WORKERS_CI` unless explicitly opted in. A custom dashboard deploy command that bypasses this build still requires separate review.

Do not deploy the generic ID-less configuration to production blindly. Use an explicit account-specific configuration, preserve all existing bindings and secrets, export D1 first, and compare production data after migration. Restoring only an old Worker version does not roll back database schema changes.

## Remaining limits

- A browser session from the old version may require signing in again. This is not lost account data.
- SMTP2GO real external delivery, bounce callbacks and rendered inline attachments require provider-side validation; the original project does not include a verified SMTP2GO delivery webhook.
- Existing quota counter concurrency limitations are unchanged.
