# Private mail for onceupontoday.site

Run all commands from workers/email-service. This standalone npm package targets the existing email-destination Worker. src/index.mts handles Email Routing, Hono HTTP and scheduled events. Its .mts extension keeps it outside the website TypeScript globs. wrangler.jsonc binds only the mail database. migrations/0001_mail.sql creates the schema. tests/mail.mts runs the handlers against in-memory SQLite with simulated Cloudflare bindings.

## Local checks

Use Node 22.23.5 or newer. On Windows the repository's .tools/node-v22.23.5-win-x64 directory can be prepended to PATH.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run migrate:local
npm run deploy -- --dry-run
cp .dev.vars.example .dev.vars
npm run dev
```

Before dev, fill ADMIN_API_KEY locally with 32 random bytes encoded as hex (generate with openssl rand -hex 32). Keep .dev.vars private. Use http://localhost:8787/api/v1 locally. The simulated database failure intentionally prints "Mail storage failed". Local tests do not deliver email.

## Storage and privacy

mailboxes has a UUID primary key, unique random email_address, SHA-256 access_token_hash, created_at, expires_at and status. emails has a UUID primary key, cascading mailbox_id reference, message_id (raw SHA-256 fallback), envelope sender and recipient, subject, text_body, html_body, received_at and expires_at. Unique mailbox_id plus message_id suppresses repeats while stored. IDs are sender-controlled and may collide. Indexes cover inbox ordering, recipient, receipt time and both expirations. All timestamps are Unix milliseconds.

EMAIL_DOMAIN is onceupontoday.site. MAX_EMAIL_SIZE_BYTES defaults to 1048576 for storage. Only registered envelope addresses are parsed. Attachments are discarded after MIME parsing. FORWARD_TO must remain the existing verified Gmail destination. Forwarding runs independently for all recipients including oversized messages. A failure raises a generic error. Delivery and retries are controlled by Cloudflare. Resource exhaustion can still interrupt both paths.

MAILBOX_RETENTION_HOURS (24) is the default and maximum. EMAIL_RETENTION_HOURS (24) is capped by mailbox expiry and by 15 minutes for likely codes or authentication mail. Keyword and digit matching can miss sensitive content or shorten retention unnecessarily. Set EMAIL_RETENTION_HOURS to 0.25 for uniformly short storage. Cron runs every five minutes, removing up to 500 expired messages and 100 empty expired boxes per invocation. Monitor backlog. Gmail copies have separate retention.

Use only for authorized accounts. Keep tokens server-side, out of URLs, logs and source control. Treat sender and bodies as untrusted. No UI is provided. Display text via textContent and sanitize any HTML with a maintained allowlist sanitizer before rendering, blocking external resources. Browser Origin requests are denied. Responses use no-store. Cloudflare limits each IP to 60 requests per minute per location. Bearer tokens can be replayed until deletion or expiry. Delete compromised boxes and rotate a compromised admin key.

## API

Prefix /api/v1. Success wraps data in {"data":...}, errors use {"error":"..."}. Health is public. Creation requires the admin bearer key (32-256 printable non-space ASCII characters). All other routes require the specific mailbox bearer token returned once on creation. Missing credentials return 401, inaccessible or expired records 404, invalid filters 400, denied origins 403, throttling 429 and service failures 503.

| Method | Path | Result |
|---|---|---|
| GET | /health | Liveness only |
| POST | /mailboxes?hours=1 | 201 with id, email_address, access_token, expires_at. Optional integer hours, no body |
| GET | /mailboxes/:id | Metadata |
| GET | /mailboxes/:id/messages | Newest first, metadata only |
| GET | /mailboxes/:id/messages/latest | Latest matching full message |
| GET | /mailboxes/:id/messages/:messageId | Full message by API id, distinct from MIME message_id |
| DELETE | /mailboxes/:id/messages/:messageId | deleted flag |
| DELETE | /mailboxes/:id | Immediately deletes box and contents |

List accepts limit (1-50, default 20) and offset (0-10000). List and latest accept sender and subject substrings (ASCII case insensitive), since inclusive and until exclusive. Poll with backoff and stop at expiry.

Shell examples use a private environment with ADMIN_API_KEY set and jq installed. Disable shell tracing.

```sh
base=https://mail-api.onceupontoday.site/api/v1
curl -fsS "$base/health"
box=$(curl -fsS -X POST -H "Authorization: Bearer $ADMIN_API_KEY" "$base/mailboxes?hours=1")
export BOX_ID=$(echo "$box" | jq -r .data.id)
export BOX_TOKEN=$(echo "$box" | jq -r .data.access_token)
echo "$box" | jq -r .data.email_address
curl -fsS -H "Authorization: Bearer $BOX_TOKEN" "$base/mailboxes/$BOX_ID/messages?subject=Synthetic&limit=5"
```

Python retrieval after delivery

```python
import json, os, urllib.request
url = f"https://mail-api.onceupontoday.site/api/v1/mailboxes/{os.environ['BOX_ID']}/messages/latest"
req = urllib.request.Request(url, headers={"Authorization": "Bearer " + os.environ["BOX_TOKEN"]})
with urllib.request.urlopen(req, timeout=10) as response:
    message = json.load(response)["data"]
```

Node.js retrieval

```js
const {BOX_ID, BOX_TOKEN} = process.env
const res = await fetch("https://mail-api.onceupontoday.site/api/v1/mailboxes/" + BOX_ID + "/messages/latest", {
  headers: {Authorization: "Bearer " + BOX_TOKEN}
})
if (!res.ok) throw new Error(String(res.status))
const {data: message} = await res.json()
```

## Release only after explicit authorization

1. Confirm the Cloudflare account with npx wrangler whoami. In the dashboard save the current email-destination version ID, source, settings, routes, schedules, bindings and secret names. Verify the current FORWARD_TO and verified destination, and compare forwarding logic. Merge any existing behavior and configuration into this package before releasing. keep_vars alone cannot preserve omitted routes or bindings. Stop on any conflict including DB, LIMIT, rate namespace, existing domain ownership or a missing Worker. The template disables workers.dev and preview URLs. Preserve existing settings if different.
2. Run npx wrangler d1 create onceupontoday-mail-db. If already present, verify ownership and contents before proceeding. Replace the all-zero database_id in wrangler.jsonc with the new ID. Verify DB points exclusively to that database. Never run from the site root.
3. Run npm run migrate:remote and verify only 0001_mail.sql is pending before confirming. Run npm run deploy -- --dry-run and review bindings.
4. Run npm run secret and enter a strong ADMIN_API_KEY interactively. Secret changes can immediately publish a version. Leave FORWARD_TO intact. Confirm the existing Worker still forwards.
5. Verify mail-api.onceupontoday.site is available. Run npm run deploy to update email-destination and attach the configured custom domain and cron. Confirm TLS, bindings and triggers in the dashboard. Do not modify the apex, MX, website Worker or R2.
6. Under Email Routing verify Catch-all still sends to email-destination. Run the shell examples above. Send an external synthetic message with subject Synthetic and a harmless marker to the returned address, preferably via Bcc. Check Gmail and retrieve latest via the examples. Verify marker and envelope recipient privately. Create a second box and verify its token returns 404 against the first. Delete test boxes with DELETE /mailboxes/:id and their respective tokens. Send a synthetic message to an unregistered address and verify forwarding too.

## Troubleshooting and rollback

For missing mail check Email Routing activity, verified destination, size, expiry, envelope and D1 migration status. For 401 check token type and formatting. For 503 inspect binding names and service health without logging requests or mail. If forwarding regresses, immediately restore the saved Worker version via dashboard rollback, restore prior triggers, routes, variables and bindings separately, and retest Catch-all delivery. Remove only newly added API exposure if necessary. Keep D1 isolated and arrange expiry cleanup if cron is stopped. Do not roll back the website or drop tables.
