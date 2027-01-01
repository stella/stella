# Self-hosting

stella is designed to be self-hosted. You retain full control over your data
and infrastructure.

## Overview

The repository includes a production-oriented Compose file for the stella API,
its document-processing worker, and
[Gotenberg](https://gotenberg.dev/), which stella uses for document conversion.
Supporting services are intentionally not bundled into that file: bring your
own Postgres, Redis-compatible cache, and RustFS object storage, then
point stella at them with environment variables.

This keeps the application container simple while letting operators use
existing services or a platform such as
[Dokploy](https://docs.dokploy.com/docs/core). Deploy RustFS separately using
its [production checklist](https://docs.rustfs.com/en/installation/requirement/checklists)
and connect stella through the S3 environment variables below.
For Railway, see the dedicated [Railway deployment guide](./railway.md).

Deploy the API, document-processing worker, and Gotenberg with
`docker-compose.selfhost.yml` (see below). Deploy the web app as its own
long-running server process. The web app is a TanStack Start SSR app, so
serving `apps/web/dist` as static files is not enough.

<!-- BEGIN GENERATED SELF-HOST CONTRACT -->

The production Compose contract contains exactly these services:

- `api`: HTTP API and the authoritative scheduled-job loop; readiness `/ready`.
- `document-processing-worker`: Durable document-processing queue consumer; readiness `api-ready`.
- `file-derivative-worker`: Durable file-derivative queue consumer; readiness `api-ready`.
- `gotenberg`: Private authenticated document-conversion sidecar; readiness `/health`.

Its generated environment template is `deploy/selfhost/.env.example`.

Non-RDS, self-hosted and local databases must set `DB_LOAD_GATE_EBS_SIGNAL=disabled` to explicitly disable the EBS signal. The logged not_configured signal allows other health gates to govern maintenance. If neither setting is supplied, migrate fails before connecting, and background maintenance holds with an error event naming the missing configuration.
<!-- END GENERATED SELF-HOST CONTRACT -->

```bash
cp apps/web/.env.example apps/web/.env
# edit apps/web/.env (at minimum VITE_API_URL)

bun install
```

## Feature grants

Promote the image that registers a feature before setting its
`API_FEATURE_ACCESS_GRANTS`; before rolling back, set grants to `{}`.
Unknown feature IDs are dropped at startup and emit the count-only ERROR event
`feature_access.unknown_grant`. Invalid JSON or malformed grant shapes remain
fatal configuration errors.

Self-serve features (`time-billing`, `activity-timeline`, `local-agents`)
ignore grants: each member turns them on under Settings > Profile > Beta
features. Organization invitation grants use the same parameter as member
grants:

```json
{ "invoice-links": [{ "type": "organization", "organizationId": "org-id" }] }
```

Invoice links require this organization grant and `FEATURE_INVOICE_LINKS=true`.
`FEATURE_TIME_BILLING` must also be enabled, and sending requires the caller's time-billing enrolment.
History and revocation require normal invoice access and time-billing availability,
without an invoice-links grant or personal enrolment. Member grants for invoice-links
are rejected as invalid configuration. Removing the organization grant prevents delivery and makes existing links
unavailable without deleting data. Public recipients need no account. Grant
changes take effect when the configured parameter refresh is applied.

Keep invoice payment instructions disabled for one full release after
the readers and issue guards are present on all live and rollback targets.
Check a rendered invoice, the warning before selection and the complete list
of affected invoices in a refused XML export before enabling writes.

Leave `FEATURE_INVOICE_PAYMENT_INSTRUCTIONS` off until every API instance
and every rollback target supports the separate payment-instructions PUT,
checks the requested method and reviewed version at issue, and preserves
the method on replacement drafts. Install the invoice payment instruction
migration and verify PDF and invoice link readers before enabling writes.
A reader-only version can display these invoices but cannot enforce review
when issuing one. Never roll back to that version once writes have begun.

With time billing enabled, setting the flag to `true` lets members with
billing and invoice permissions request cash or card on domestic CZK
invoices for a single matter. The request replaces the bank details and
payment QR code. It records no payment. XML exports are unavailable for
these invoices. Turn the flag off to pause creation, issue and correction
of invoices with these instructions. Existing documents remain readable.

The optional layout preview for generated views is available only in stella's
cloud; on a self-hosted instance the assistant is told the preview is
unavailable and the view is still published.

## Frontend (web app)

The web app under `apps/web` is a TanStack Start SSR app built by Vite. For a
production self-hosted build, set these web build variables in `apps/web/.env`
before building from source:

```bash
VITE_API_URL="https://api.stella.example.com"
VITE_PUBLIC_APP_URL="https://stella.example.com"
VITE_SELFHOST="true"
# Optional: use when the web origin reverse-proxies /api to the API service.
VITE_BROWSER_API_URL="https://stella.example.com/api"
```

`VITE_API_URL` must point at the public API, aligned with `PUBLIC_URL` on the
API. `VITE_PUBLIC_APP_URL` should match the public web origin, aligned with
`FRONTEND_URL` on the API. These values are baked into the web build.

When the web origin reverse-proxies `/api`, set `VITE_BROWSER_API_URL` to that
exact same-origin path and set API `BETTER_AUTH_URL` to the web origin. Keep
`PUBLIC_URL` on the direct API origin so machine OAuth issuers remain stable.
Provider callback URLs then use the web origin under `/api/auth/callback/*`.

From the repository root, after `cp` / `bun install` as above, produce a
production bundle with:

```bash
bun --filter @stll/web build
```

The build writes both server and client artifacts:

- `apps/web/dist/server/server.js`: the SSR fetch handler.
- `apps/web/dist/client/`: client assets served by the web runtime.
- `apps/web/dist/runtime.js`: the Bun runtime entry point.

Do not upload `apps/web/dist` to a static host. Run the web runtime instead:

```bash
cd apps/web
HOST=0.0.0.0 PORT=3002 bun dist/runtime.js
```

`HOST` defaults to `0.0.0.0`, `PORT` defaults to `3002`, and `/health` returns
`ok` for load balancer checks.

You can also build the web container from source:

```bash
docker build -f apps/web/Dockerfile \
  --build-arg PUBLIC_API_URL=https://api.stella.example.com \
  --build-arg PUBLIC_BROWSER_API_URL=https://stella.example.com/api \
  --build-arg PUBLIC_APP_URL=https://stella.example.com \
  --build-arg VITE_SELFHOST=true \
  -t stella-web:local .

docker run --detach \
  --name stella-web \
  --publish 3002:3002 \
  stella-web:local
```

`PUBLIC_API_URL` maps to `VITE_API_URL`; `PUBLIC_BROWSER_API_URL` maps to
`VITE_BROWSER_API_URL`; `PUBLIC_APP_URL` maps to `VITE_PUBLIC_APP_URL`. Other
optional web build arguments are listed in `apps/web/Dockerfile` and mirror
`apps/web/.env.example`.

## Required Services

- PostgreSQL 18 or newer.
- Redis-compatible storage for queues, rate limits, and cross-instance events.
  Valkey works. Configure `maxmemory-policy noeviction` for durable
  coordination, including queues, locks, claims, counters, admission,
  publisher reservations, budgets, and MCP read fences. API and collaboration
  clients inspect `INFO memory` before durable operations and refresh policy
  after reconnect and at bounded intervals. A reported evicting policy refuses
  durable commands while caches remain available. Rate limiters retain their
  configured fallback policies. Permit `INFO memory` for the service identities
  when possible. If INFO is denied or omits the policy, the services warn and
  permit operations; operators must verify `noeviction`.
- RustFS object storage for files.
- Gotenberg for document conversion. The Compose file runs this next to the API
  on the private Docker Compose network.

RustFS is the supported self-hosted object store. Run it with TLS, persistent
local storage, and a tested backup-and-restore plan. Never use RustFS's default
`rustfsadmin` credentials. Give stella a dedicated, non-default IAM identity
restricted to its configured buckets and the object read, write, delete, and
bucket-list actions it needs. Single-node, single-disk mode has no storage
redundancy. For production data that must survive a host or disk failure, follow
RustFS's [production checklist](https://docs.rustfs.com/en/installation/requirement/checklists)
and place erasure-set drives across independent node and disk failure domains.
Set `RUSTFS_CORS_ALLOWED_ORIGINS` to the exact stella web origins so browsers
can use presigned upload and download URLs; do not use a wildcard in production.
Put the service URLs and credentials in `deploy/selfhost/.env`.

## Configure The API

Start from the generated production profile, not the local-development API
example:

```bash
cp deploy/selfhost/.env.example deploy/selfhost/.env
```

The profile is regenerated from the API schemas by `bun run
selfhost:generate`. Active blank values are operator-owned inputs.
Copy the API digest from the release manifest, and generate independent values
for each secret. For example:

```bash
openssl rand -base64 48 # BETTER_AUTH_SECRET
openssl rand -hex 32    # CONTENT_ENCRYPTION_KEY (exactly 64 hex characters)
openssl rand -base64 48 # SELFHOST_BOOTSTRAP_TOKEN
openssl rand -base64 48 # GOTENBERG_PASSWORD
```

Replace the example Postgres, Redis, object-storage, and public URL values.
When using `S3_CREDENTIALS_PROVIDER="env"`, both S3 credential variables are
required. Validate the completed file through the real production schemas
before contacting any service:

```bash
bun run selfhost:doctor
```

#### Model servers on your network

An organization can run stella's AI on its own OpenAI-compatible server
(Settings > AI > Models and providers > OpenAI-compatible server): the API root that
ends in `/v1`, an optional API key, and the server's model ids, each with its
context window and whether it calls tools. stella checks the settings on save
with `GET <API root>/models` and refuses a model id the server does not list.

By default the API reaches such a server only over HTTPS at a public address.
To let organizations use a server on the deployment's own network, list its
origins (scheme, host and port, comma-separated) in the API environment:

```bash
OPENAI_COMPATIBLE_PRIVATE_ORIGINS="http://model-server:8000,https://llm.internal.example:8443"
```

A listed origin may use plain HTTP and resolve to a private (RFC 1918,
carrier-grade NAT, IPv6 unique local) or loopback address. Link-local
addresses and cloud metadata and credential endpoints in any range stay
refused, every other
origin is still held to public HTTPS, and no request follows a redirect. The
API refuses to start with this setting when `HOSTED_USAGE_PROVIDER` bills
hosted usage. Removing an origin later stops organizations that use it until
an admin saves a reachable endpoint.

Time billing requires the API deployment flag `FEATURE_TIME_BILLING="true"`
and each user's enrolment in Settings > Profile > Beta features. The web follows that server
response; a web build variable cannot enable it.

The stock profile enables local email/password authentication and requires the
setup token when the first account is created. The web sign-up form prompts for
that token. After the first account exists, remove
`SELFHOST_BOOTSTRAP_TOKEN`; later sign-ins continue to use the account's
password. Transactional email is optional. To add email OTP, invitations, or
security mail, configure either the documented SMTP variables or SES variables
together. The template does not point at an unbundled local SMTP service.

#### Web session lifetime

By default, web sessions expire seven days after sign-in or renewal. A request
can renew a session once a day. No renewal extends a session beyond 90 days
from sign-in.

To use a 24-hour lifetime with hourly renewal, set both API variables and
restart the API.

```dotenv
SESSION_LIFETIME_SECONDS=86400
SESSION_UPDATE_AGE_SECONDS=3600
```

Both values must be positive whole seconds. The API refuses to start if the
lifetime exceeds 7776000 seconds (90 days) or the update age is greater than
or equal to the lifetime. Requests before the update age do not reset expiry.
Changing the settings does not rewrite existing expiration timestamps.

#### Email authentication and security-mail isolation

When transactional email is enabled, isolate security-critical mail (sign-in and
confirmation OTPs, new-device notices, and account security alerts) onto a
dedicated subdomain via `SECURITY_EMAIL_FROM` (for example,
`security@security.example.com`) while keeping invitations, invoices, and report
notices on `TRANSACTIONAL_EMAIL_FROM`. Separating the sender subdomain keeps
security-mail reputation and DMARC enforcement independent from general or
corporate mail. When `SECURITY_EMAIL_FROM` is unset, security mail falls back to
`TRANSACTIONAL_EMAIL_FROM`.

Configure DNS authentication on the sending subdomain(s) before enforcing
rejection:

1. **SPF and aligned `MAIL FROM`:** configure a custom `MAIL FROM` (Return-Path)
   subdomain under the security-mail subdomain (for example,
   `bounce.security.example.com`) and publish your SPF record
   (`v=spf1 include:<provider> -all`) on that exact `MAIL FROM` subdomain.
   Because a child `MAIL FROM` subdomain is a subdomain of the `From:` domain,
   it aligns under relaxed SPF (`aspf=r`), not strict SPF (`aspf=s`).
2. **DKIM:** publish 2048-bit DKIM keys signing the exact `From:` subdomain
   (`security.example.com`) so strict DKIM alignment (`adkim=s`) is the primary
   DMARC pass path.
3. **Staged DMARC rollout to `p=reject`:**
   - **Monitor:** publish
     `v=DMARC1; p=none; rua=mailto:dmarc@example.com; adkim=s; aspf=r` on
     `_dmarc.security.example.com` and verify 100% pass and alignment in
     aggregate (`rua`) reports across all sending paths.
   - **Quarantine:** step up to
     `v=DMARC1; p=quarantine; pct=25; rua=mailto:dmarc@example.com; adkim=s; aspf=r`,
     then `pct=100` once aggregate reports show zero legitimate failures.
   - **Enforce:** move to
     `v=DMARC1; p=reject; sp=reject; rua=mailto:dmarc@example.com; adkim=s; aspf=r`.
     Publish `v=DMARC1; p=reject; sp=reject;` on any non-sending subdomains to
     block spoofing.
4. **Transport and verification:** non-local deployments enforce TLS on outbound
   SMTP; publishing MTA-STS and TLS-RPT on the sending domain is recommended.
   Account holders can also review sign-in activity and recent security alerts
   directly in **Settings > Sign-in** without relying on links in the message.

Mock AI is available only to local development processes. The profile
sets `USE_MOCK_AI="false"` and `REQUIRE_PERSONAL_AI_KEY="true"`; organizations
provide an AI provider key in Settings. An operator may instead configure a
real instance-wide provider in `deploy/selfhost/.env`.

The self-host Compose file starts a versioned, digest-pinned Gotenberg container
next to the API. The API reads `GOTENBERG_URL` from
`deploy/selfhost/.env`; use
`http://gotenberg:3000` for Docker Compose because `localhost` inside the API
container means the API container itself. Services on the private Compose
network can reach Gotenberg at `gotenberg:3000` ([Gotenberg
installation](https://gotenberg.dev/docs/getting-started/installation)).
The same `GOTENBERG_USERNAME` and `GOTENBERG_PASSWORD` values are passed to
Gotenberg as basic-auth credentials, and the API uses them on conversion
requests.

Previews of HEIC and HEIF photos (the iPhone camera's default format) are
made by the API itself, not by Gotenberg: the sandboxed PDF worker decodes
them with a WebAssembly decoder bundled in the API image. This is off unless
`HEIC_PREVIEW_DECODING_ENABLED="true"`. Off, such a photo is stored and
downloads as uploaded, and its viewer says this server makes no previews of
the format.

Do not expose Gotenberg to the public internet. Gotenberg's installation guide
recommends treating it like a database: keep it behind your firewall. The
self-host Compose file intentionally does not publish a `ports` entry for the
Gotenberg service.

The Compose file starts the document-processing worker from the API image. The
worker stays idle when no OCR work is queued. The API owns the scheduled-job
loop and releases queued requests every
`DOCUMENT_OCR_BATCH_INTERVAL_MINUTES` (minimum 5, maximum 10080); there is no
standalone scheduler service to omit accidentally. OCR uses the CPU ONNX models
bundled in the API image. AnyDoc first inspects each PDF and queues OCR only
when the document has no usable text layer. Set
`DOCUMENT_PROCESSING_IDLE_EXIT_MINUTES` on batch workers that should exit after
the queue stays empty. Manual OCR requests are accepted while a worker is
running or has run within the last two batch intervals; otherwise the action
reports OCR as unavailable.
The original PDF remains unchanged: stella stores and indexes only the derived
searchable text.

### Request budgets

Auth, API, account-attempt, and MCP quotas are configured through the validated
API environment. Omitted variables retain the defaults below; invalid values
refuse startup. Set request maxima from 1 to 1,000,000, concurrency from 1 to
10,000, windows in seconds from 1 to 604,800, and durations in milliseconds from
1,000 to 604,800,000. Changes take effect when the API restarts.

The variables change quota sizes and windows, while each limiter keeps its
identity and storage policy: authenticated users and credentials retain their
own budgets; anonymous traffic uses the applicable client or address budget.
Account-attempt limits count failures and attempts in flight; successful attempts
return their reserved slot. OTP delivery limits count requests for delivery.

The shared-address default of 1,200/minute admits concurrent sign-ins and token
exchanges from many users behind one assistant egress. Token requests reserve a slot atomically
before grant lookup and return it after successful exchanges; failed exchanges
retain their charge. Recognized grants also use the 20/minute user-and-client
budget. Anonymous registration allows 300/minute per callback set and 3,000/minute
per address, so a hosted callback can register clients for many users.

MCP allows 600/minute per bearer. Its 3,000/minute address budget counts only
failed authentication and attempts in flight. Each request reserves a slot
before verification; successful requests and verification exceptions return it. Once exhausted,
admission rejects requests at that address before credential verification until
a slot is returned or the window resets. Source-fetch work has its own 10/minute
user budget.

Every quota rejection emits a `rate_limit.rejected` structured log with `budget`,
`budget.keyKind`, `budget.windowMs`, and `client.address_source` (`page_build` for a
read made while the web server built a page), plus a `RateLimitRejected` counter
labelled by `budgetName`. These observations contain no caller identifiers or
addresses.

| Environment variables                                                                                                            |       Default maximum |                                               Default window |
| -------------------------------------------------------------------------------------------------------------------------------- | --------------------: | -----------------------------------------------------------: |
| `RATE_LIMIT_AUTH_DEFAULT_SENSITIVE_MAX` / `RATE_LIMIT_AUTH_DEFAULT_SENSITIVE_WINDOW_SECONDS`                                     |                     3 |                                                         10 s |
| `RATE_LIMIT_AUTH_DEFAULT_EMAIL_MAX` / `RATE_LIMIT_AUTH_DEFAULT_EMAIL_WINDOW_SECONDS`                                             |                     3 |                                                         60 s |
| `RATE_LIMIT_AUTH_TWO_FACTOR_MAX` / `RATE_LIMIT_AUTH_TWO_FACTOR_WINDOW_SECONDS`                                                   |                     3 |                                                         10 s |
| `RATE_LIMIT_AUTH_GLOBAL_MAX` / `RATE_LIMIT_AUTH_GLOBAL_WINDOW_SECONDS`                                                           |                   100 |                                                         60 s |
| `RATE_LIMIT_AUTH_SIGN_IN_MAX` / `RATE_LIMIT_AUTH_SIGN_IN_WINDOW_SECONDS`                                                         |                     5 |                                                         60 s |
| `RATE_LIMIT_AUTH_SIGN_UP_MAX` / `RATE_LIMIT_AUTH_SIGN_UP_WINDOW_SECONDS`                                                         |                     3 |                                                         60 s |
| `RATE_LIMIT_AUTH_SEND_OTP_MAX` / `RATE_LIMIT_AUTH_SEND_OTP_WINDOW_SECONDS`                                                       |                     5 |                                                         60 s |
| `RATE_LIMIT_AUTH_VERIFY_OTP_MAX` / `RATE_LIMIT_AUTH_VERIFY_OTP_WINDOW_SECONDS`                                                   |                     5 |                                                         60 s |
| `RATE_LIMIT_AUTH_FORGET_PASSWORD_MAX` / `RATE_LIMIT_AUTH_FORGET_PASSWORD_WINDOW_SECONDS`                                         |                     3 |                                                         60 s |
| `RATE_LIMIT_AUTH_RESET_PASSWORD_MAX` / `RATE_LIMIT_AUTH_RESET_PASSWORD_WINDOW_SECONDS`                                           |                     5 |                                                         60 s |
| `RATE_LIMIT_AUTH_OAUTH_TOKEN_MAX` / `RATE_LIMIT_AUTH_OAUTH_TOKEN_WINDOW_SECONDS`                                                 |                    20 |                                                         60 s |
| `RATE_LIMIT_AUTH_OAUTH_AUTHORIZATION_MAX` / `RATE_LIMIT_AUTH_OAUTH_AUTHORIZATION_WINDOW_SECONDS`                                 |                    30 |                                                         60 s |
| `RATE_LIMIT_AUTH_OAUTH_CLIENT_REGISTRATION_MAX` / `RATE_LIMIT_AUTH_OAUTH_CLIENT_REGISTRATION_WINDOW_SECONDS`                     |                    30 |                                                         60 s |
| `RATE_LIMIT_AUTH_AUTH_SHARED_ADDRESS_MAX` / `RATE_LIMIT_AUTH_AUTH_SHARED_ADDRESS_WINDOW_SECONDS`                                 |                 1,200 |                                                         60 s |
| `RATE_LIMIT_AUTH_OAUTH_ANONYMOUS_CLIENT_REGISTRATION_MAX` / `RATE_LIMIT_AUTH_OAUTH_ANONYMOUS_CLIENT_REGISTRATION_WINDOW_SECONDS` |                   300 |                                                         60 s |
| `RATE_LIMIT_AUTH_OAUTH_ANONYMOUS_ADDRESS_MAX` / `RATE_LIMIT_AUTH_OAUTH_ANONYMOUS_ADDRESS_WINDOW_SECONDS`                         |                 3,000 |                                                         60 s |
| `RATE_LIMIT_API_API_MAX` / `RATE_LIMIT_API_API_DURATION_MS`                                                                      |                 1,000 |                                                    60,000 ms |
| `RATE_LIMIT_API_SIGNED_IN_ADDRESS_MAX` / `RATE_LIMIT_API_SIGNED_IN_ADDRESS_DURATION_MS`                                          |                 4,000 |                                                    60,000 ms |
| `RATE_LIMIT_API_USER_MAX` / `RATE_LIMIT_API_USER_DURATION_MS`                                                                    |                 1,000 |                                                    60,000 ms |
| `RATE_LIMIT_API_LEGAL_RESOLVE_MAX` / `RATE_LIMIT_API_LEGAL_RESOLVE_DURATION_MS`                                                  |                   120 |                                                    60,000 ms |
| `RATE_LIMIT_API_PUBLIC_SANCTIONS_SEARCH_MAX` / `RATE_LIMIT_API_PUBLIC_SANCTIONS_SEARCH_DURATION_MS`                              |                    20 |                                                    60,000 ms |
| `RATE_LIMIT_API_PUBLIC_SANCTIONS_SEARCH_MAX_CONCURRENT`                                                                          | 2 concurrent requests |                        Public sanctions search window above. |
| `RATE_LIMIT_API_SKILL_SOURCE_MAX` / `RATE_LIMIT_API_SKILL_SOURCE_DURATION_MS`                                                    |                    10 |                                                    60,000 ms |
| `RATE_LIMIT_API_UPLOAD_MAX` / `RATE_LIMIT_API_UPLOAD_DURATION_MS`                                                                |                   500 |                                                    60,000 ms |
| `RATE_LIMIT_API_MCP_TRANSPORT_MAX` / `RATE_LIMIT_API_MCP_TRANSPORT_DURATION_MS`                                                  |                   600 |                                                    60,000 ms |
| `RATE_LIMIT_API_MCP_TRANSPORT_ADDRESS_MAX` / `RATE_LIMIT_API_MCP_TRANSPORT_ADDRESS_DURATION_MS`                                  |                 3,000 |                                                    60,000 ms |
| `RATE_LIMIT_API_FOLIO_COLLAB_MAX` / `RATE_LIMIT_API_FOLIO_COLLAB_DURATION_MS`                                                    |                    30 |                                                    60,000 ms |
| `RATE_LIMIT_API_AGENT_AUTH_MAX` / `RATE_LIMIT_API_AGENT_AUTH_DURATION_MS`                                                        |                    60 |                                                    60,000 ms |
| `RATE_LIMIT_API_TRANSLATE_MAX` / `RATE_LIMIT_API_TRANSLATE_DURATION_MS`                                                          |                    30 |                                                    60,000 ms |
| `RATE_LIMIT_API_INVOICE_LINK_MAX` / `RATE_LIMIT_API_INVOICE_LINK_DURATION_MS`                                                    |                    30 |                                                    60,000 ms |
| `RATE_LIMIT_API_HOSTED_USAGE_WEBHOOK_MAX` / `RATE_LIMIT_API_HOSTED_USAGE_WEBHOOK_DURATION_MS`                                    |                   300 |                                                    60,000 ms |
| `RATE_LIMIT_API_DELETE_ACCOUNT_OTP_MAX` / `RATE_LIMIT_API_DELETE_ACCOUNT_OTP_DURATION_MS`                                        |                     5 |                                                    60,000 ms |
| `RATE_LIMIT_API_TWO_FACTOR_MANAGE_OTP_MAX` / `RATE_LIMIT_API_TWO_FACTOR_MANAGE_OTP_DURATION_MS`                                  |                     5 |                                                    60,000 ms |
| `RATE_LIMIT_ACCOUNT_OTP_MAX` / `RATE_LIMIT_ACCOUNT_OTP_DURATION_MS`                                                              |                    10 |                                                   900,000 ms |
| `RATE_LIMIT_ACCOUNT_OTP_DAILY_MAX` / `RATE_LIMIT_ACCOUNT_OTP_DAILY_DURATION_MS`                                                  |                    30 |                                                86,400,000 ms |
| `RATE_LIMIT_ACCOUNT_VERIFICATION_FAILURE_ALARM_MAX` / `RATE_LIMIT_ACCOUNT_VERIFICATION_FAILURE_ALARM_DURATION_MS`                |                   500 |                                                   300,000 ms |
| `RATE_LIMIT_ACCOUNT_DEMO_OTP_MAX` / `RATE_LIMIT_ACCOUNT_DEMO_OTP_DURATION_MS`                                                    |                     5 |                                                   900,000 ms |
| `RATE_LIMIT_ACCOUNT_PASSWORD_MAX` / `RATE_LIMIT_ACCOUNT_PASSWORD_DURATION_MS`                                                    |                    10 |                                                 3,600,000 ms |
| `RATE_LIMIT_MCP_CAPABILITY_MAX` / `RATE_LIMIT_MCP_CAPABILITY_WINDOW_MS`                                                          |                    60 |                                                    60,000 ms |
| `RATE_LIMIT_MCP_GATEWAY_MAX` / `RATE_LIMIT_MCP_GATEWAY_WINDOW_MS`                                                                |                    60 |                                                    60,000 ms |
| `RATE_LIMIT_DEMO_ACTION_MAX` / `RATE_LIMIT_DEMO_ACTION_DURATION_MS`                                                              |                   200 |                                                86,400,000 ms |
| `RATE_LIMIT_API_KEY_MACHINE_MAX` / `RATE_LIMIT_API_KEY_MACHINE_WINDOW_MS`                                                        |                   600 |                                                    60,000 ms |
| `RATE_LIMIT_API_KEY_DESKTOP_MAX` / `RATE_LIMIT_API_KEY_DESKTOP_WINDOW_MS`                                                        |                    60 |                                                    60,000 ms |
| `RATE_LIMIT_OTP_DELIVERY_NEW_ACCOUNT_EMAIL_MAX` / `RATE_LIMIT_OTP_DELIVERY_NEW_ACCOUNT_EMAIL_DURATION_MS`                        |                     3 |                                                 3,600,000 ms |
| `RATE_LIMIT_OTP_DELIVERY_NEW_ACCOUNT_ADDRESS_MAX` / `RATE_LIMIT_OTP_DELIVERY_NEW_ACCOUNT_ADDRESS_DURATION_MS`                    |                    25 |                                                10,800,000 ms |
| `RATE_LIMIT_OTP_DELIVERY_EXISTING_ACCOUNT_EMAIL_MAX`                                                                             |                    10 | Existing-account delivery uses the new-account email window. |
| `RATE_LIMIT_OTP_DELIVERY_TARGET_MAX` / `RATE_LIMIT_OTP_DELIVERY_TARGET_DURATION_MS`                                              |                     5 |                                                 3,600,000 ms |
| `RATE_LIMIT_OTP_DELIVERY_TARGET_DAILY_MAX` / `RATE_LIMIT_OTP_DELIVERY_TARGET_DAILY_DURATION_MS`                                  |                    20 |                                                86,400,000 ms |

For example, `RATE_LIMIT_API_MCP_TRANSPORT_MAX="1200"` and
`RATE_LIMIT_API_MCP_TRANSPORT_DURATION_MS="60000"` admit up to 1,200 MCP
transport requests per credential per minute. Keep the account-failure limits
separate from broad shared-address limits when tuning a deployment.

The demo action budget resets at epoch-aligned multiples of its configured
duration; its default is one UTC day.

API-key settings configure defaults for newly minted credentials. Existing keys
retain the request ceiling and window stored with each key.

## Desktop editing

Self-hosted installs can use the signed stella desktop app without rebuilding
it and without configuration. Users install stella desktop, open **Settings → Connections** in the self-hosted
web app, and click **It's installed, connect** on the stella desktop row. The desktop app shows a local approval prompt and
stores the exact trusted web/API origin before accepting Office file handoffs.

Each release refuses desktop builds below its desktop support floor (see
[Desktop Support](./releases.md#desktop-support)). On a self-hosted server the
floor moves only when the server is upgraded, and it never exceeds the newest
published desktop build. A desktop that updates itself is therefore accepted
after every upgrade: its updater reads the public download feed, not this
server. A server older than the desktop app accepts it. Where in-app updates are
turned off or the download feed is unreachable, deploy a desktop build at or
above the new release's floor before upgrading the server. No server setting
lowers or disables the floor.

### Proxies and the request header limit

stella desktop signs its requests with an ML-DSA-65 device key. The signature
travels in one `DPoP` request header of about 8.3 KB, which is over the default
limit of some proxies for HTTP/1.1: nginx and Apache httpd then answer 400
before the request reaches stella, and the app says that a proxy refused the
connection. Raise the limit to 16 KB:

- nginx: `large_client_header_buffers 4 16k;` in the `http` block or the
  default `server` block.
- Apache httpd: `LimitRequestFieldSize 16384` in the first virtual host for the
  address.

If the limit cannot be raised, set `DESKTOP_LINK_KEY_ALGORITHM=ES256` for the
API. New links then use a P-256 key, whose header is under 1 KB. The setting
chooses only the key of a new link: the API always accepts both kinds, so
existing links keep working after a change in either direction. To move a
computer to the other key, disconnect its account in stella desktop and connect
it again.

## Database migrations

Apply SQL migrations from `apps/api/drizzle/` before running the API against a
new database, and before each application upgrade. The release image contains
the exact migration bundle for that release:

```bash
docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml pull
docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml run --rm --no-deps api \
  bun /app/apps/api/src/db/migrate.js
```

When a migration stops, the line with `"event":"migrate.schema_step"` and
`"outcome":"failed"` names it. From `v0.9.149`, `hint` in that line holds the
instruction if the migration gives one.

A database last migrated by a release before `v0.9.82` first needs `v0.9.141`:
run the migration command with that image until it completes, then upgrade to
the newest release. That release numbers the chat turns stored earlier; a newer
one requires the numbers, and its migration stops without changing anything when
one is missing.

Before this chat content upgrade, stop and drain all API instances running the
old release, including any workers that write chat history. Run the migration
with the new release image, and restart the API only after migration succeeds.
The database rejects legacy chat content writes as soon as this migration starts.

Chat content upgrades run automatically through the migration entrypoint. The
version 3 repair converts stored version 1 and 2 messages and revision snapshots
in adaptive keyset batches of 1 to 50 rows, with durable progress. Every processed row
has an owner-only receipt in `chat_content_v3_backfill_receipts`: source, row and
message identifiers, prior version, outcome, fixed reason, and timestamp. Receipts
contain no message content and retain repair history after message deletion; an
organization foreign key removes its receipts when the organization is deleted. If a
parent message is deleted during a batch, its row receives a `deleted-concurrently`
outcome with the fixed reason `parent-deleted`; message and revision repair both
continue without referencing a deleted parent through a foreign key. Existing
converted receipts retain their original conversion provenance. A row holding a
number beyond double precision is never rewritten with a rounded value: it fails
with the reason `lossy-json-number`.

From a source checkout, preview the repair without writes:

```bash
bun --filter @stll/api db:backfill-chat-content-v3 --dry-run
```

The preview reports counts by stored version. The migration must finish the
repair and verify that no legacy content remains before the upgrade proceeds;
unfinished or failed rows block deployment. After an interruption, rerun the
migration command above (or `bun --filter @stll/api db:migrate` from source).
If a receipt records a failed row, repair its stored data, then run
`bun --filter @stll/api db:backfill-chat-content-v3 --apply --retry-failed` and rerun
the migration command. Successful rows are not converted again. When the
database is too busy to validate the content constraints, the backfill exits
with code 75 and names the step it stopped at; rerun it after the delay it
prints.

After migrations, run the usage policy seed explicitly inside the API image with `STELLA_USAGE_POLICY_SEEDS` set to the deployment's JSON configuration; it never runs on API startup.

<!-- usage-policy-seed-command -->

```bash
docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml run --rm --no-deps api \
  bun /app/seed-usage-policies.js --results /tmp/policy-results.jsonl
```

The results file stays inside the one-off API container and is removed with it by `--rm`; capture stdout to retain the printed results.

The seed writes JSON Lines containing each policy key, its `mode` (`apply` or `dry_run`), and its `inserted`, `updated`, `unchanged`, `hidden`, `deactivated`, or `failed` outcome (with a redacted failure reason), even when its transaction rolls back; failures exit non-zero. A free policy absent from the configuration is deactivated, including when the configuration is empty (`[]`); an empty configuration hides no other policy. Add `--dry-run` to preview a configuration: the seed performs the same writes inside a transaction it then rolls back, so it reports the outcomes and exit code a real run would produce and changes nothing. Omit `--results` for a timestamped path in `/tmp`; an existing results file is never overwritten. The command prints the path and the same rows in a fenced JSON Lines block, so operators can retrieve one-off ECS task results from its CloudWatch stdout logs after the container exits.

### Move the public API origin

OAuth resource registrations use the origin of `PUBLIC_URL` (or
`BETTER_AUTH_URL` when `PUBLIC_URL` is unset). Changing that origin on an
existing installation requires an explicit database update. Skip this step if
only the web address changes and the public API origin stays the same.

Back up the database, stop all API instances and workers, and run the normal
migrations above. With those services still stopped, run the following command
once with the old and new API origins. Include any nonstandard port and omit
paths, query strings and credentials.

```bash
docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml run --rm --no-deps api \
  bun /app/apps/api/src/db/migrate.js --move-oauth-origin \
  https://old-api.example.com https://new-api.example.com
```

The command updates registered resources and their existing client links in
one transaction. It verifies the policy on retry and refuses mixed or
unexpected origins. If it fails, keep services stopped and verify the database,
release and origin arguments before retrying.

Update the API configuration and web build as described above, then start the
services and check readiness. Reconnect OAuth clients to the new address and
authorize them again. Existing tokens and consents retain their old audiences.

## Container images

Releases publish multi-architecture API and web images to GitHub Container
Registry. The API image is portable and is the image used by Compose:

```bash
docker pull ghcr.io/stella/stella-api@sha256:<digest-from-release-manifest>
```

The published web image is built for the release workflow's selected hosted
target environment, so its public URLs are not portable. Self-hosted operators
must build `apps/web/Dockerfile` with their own public URLs, or run
`apps/web/dist/runtime.js` from a source checkout after building the web app.

## Run With Docker Compose

From the repository root, validate the production profile, inspect the resolved
Compose model, migrate, then start the declared services. Run the web SSR
server separately as described above.

<!-- BEGIN GENERATED SELF-HOST RUN COMMANDS -->

```bash
bun run selfhost:doctor
docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml config --quiet
docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml run --rm --no-deps api \
  bun /app/apps/api/src/db/migrate.js
docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml up -d
```

<!-- END GENERATED SELF-HOST RUN COMMANDS -->

`STELLA_API_IMAGE` has no default. Copy the digest-qualified API reference from
the release's `release-manifest.json`; Compose fails interpolation when it is
absent, and `selfhost:doctor` rejects tags, including version and `latest` tags.
To upgrade, copy the new digest-qualified reference into the environment, pull
it, run that image's migrations, then recreate the services.

```bash
docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml pull
```

To use a different env file, set `STELLA_API_ENV_FILE` in that file:

```bash
STELLA_API_ENV_FILE=/run/secrets/stella.env \
  docker compose --env-file /run/secrets/stella.env \
  -f docker-compose.selfhost.yml up -d
```

The API listens on port `3001` by default. To publish it on a different host
port:

```bash
STELLA_API_HOST_PORT=8080 \
  docker compose --env-file deploy/selfhost/.env \
  -f docker-compose.selfhost.yml up -d
```

## Health and readiness

- `/live` reports only that the API process can serve HTTP. Use it for a
  liveness probe.
- `/ready` checks Postgres, Redis/Valkey, object storage, authenticated
  Gotenberg health, and scheduled-job registration. It returns 503 if any
  required component is unavailable.
- `/started` reports whether readiness has passed at least once since the
  process started. It returns 503 until then and 200 afterwards for the life
  of the process, so a rollout can tell a failed start apart from a later
  dependency blip. Use it for a startup probe, never for readiness.
- `/health` is a compatibility alias for `/live` and carries the same build
  metadata used by release verification. Do not use it as a readiness probe.

Compose uses `/ready` for the API. The worker healthcheck runs only while the
worker process is alive and also requires API readiness. Queue latency and
worker error logs remain the authoritative signals that work is draining; the
healthcheck does not claim to execute a synthetic document job.

## OAuth refusal counts

The API emits one `auth.request_refused` event per refused auth request.
For `/oauth2/token` refresh and authorization-code grants, `oauth.refusal_reason`
records the provider decision, alongside `oauth.client_id`, `oauth.grant_type`,
`http.status_code` and the ambient `request.id` when present.
`oauth.grant_family` is SHA-256 of
`stella:oauth:grant-family:v1:` followed by the stored authorization-code
identifier (also carried into each rotated refresh row). It correlates a
family across rotations without exposing credentials or database identifiers.
It is `"none"` when the refresh row or its authorization-code identifier is absent.
An unavailable public client id is also recorded as `"none"`.

`unknown_token` includes refresh rows deleted by consent revocation or member
removal; those actions have separate audit records. `code_invalid` combines
absent, expired and already consumed codes because atomic consumption returns
the same result for each. No tombstones or additional retention are introduced.
`revoked` applies only when a revoked refresh row remains available, and
`rotated_outside_replay` applies to a rotated row past its replay interval.
`rotation_replay_mismatch` records a rotated row whose replay response cannot
be returned inside that interval. `oauth.refusal_unclassified = true` identifies
a refusal requiring a provider-mapping review.

For CloudWatch Logs Insights, select the API log group and desired time range,
then count refusals by day, reason and public client id (no additional metrics):

```text
filter message = "auth.request_refused" and `auth.path` = "/oauth2/token"
| filter ispresent(`oauth.refusal_reason`)
| stats count(*) as refusals by bin(1d), `oauth.refusal_reason`, `oauth.client_id`
| sort refusals desc
```

## Requirements

- PostgreSQL 18+
- Redis-compatible service (Redis or Valkey)
- RustFS object storage
- 2 GB RAM minimum

## Security canary

Operators can plant a decoy Stella machine API key in an infrastructure honey
resource. The API stores only its SHA-256 digest. If any request presents the
decoy, Stella stops it before authentication, emits an ERROR log named
`security.canary_triggered`, and returns a 403 response with the warning in both
the JSON body and `x-stella-agent-warning` header. Repeated events are
deduplicated across API replicas for five minutes.

Generate a normal-looking decoy and its digest:

```bash
STELLA_CANARY_KEY="stella_mk_$(openssl rand -hex 32)"
printf '%s' "$STELLA_CANARY_KEY" | shasum -a 256
```

Set the resulting digest as `SECURITY_CANARY_API_KEY_SHA256`. Put the plaintext
key only in a decoy secret that normal application, backup, indexing, and
support workflows never read. Configure the deployment's log platform to alert
on the event name. Never put the decoy in customer documents or normal
workspace data.

The canary is detection and optional agent disruption, not authentication or
authorization. Leaving the variable unset disables it without changing normal
requests.

## Stay informed about updates

stella publishes a [GitHub Release](https://github.com/stella/stella/releases)
for every version. Three ways to keep up with it:

- **GitHub Releases** — click _Watch → Custom → Releases_ on the repo to get
  emailed when a new version ships.
- **RSS / Atom feed** — subscribe to
  [`https://github.com/stella/stella/releases.atom`](https://github.com/stella/stella/releases.atom)
  in your reader of choice, or wire it into your release tooling.
  Registry watchers like [Diun](https://crazymax.dev/diun/) can also
  monitor the published image at `ghcr.io/stella/stella-api`.
- **In-app banner**: when you set `VITE_SELFHOST="true"` in
  `apps/web/.env` and rebuild the web app, stella checks the GitHub Releases
  API once a day and surfaces newer versions to logged-in users with a
  one-click link to the release notes. Off by default; the public
  hosted app on stll.app does not enable it.

For security-relevant fixes, watch
[Security Advisories](https://github.com/stella/stella/security/advisories)
on the repo.
