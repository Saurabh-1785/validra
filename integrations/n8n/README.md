# n8n feedback ingestion

n8n is optional. Validra's own ingestion (manual entry, CSV upload) and the
agent workflow work without it. When it is enabled, a self-hosted n8n
instance pulls feedback from a source and posts it to Validra's
authenticated ingestion endpoint. Validra deduplicates by `(source,
external_id)`, so re-running a sync never creates duplicates.

```
Google Sheet ──(schedule)──┐
                           ├─► n8n ─► POST /api/ingestion/n8n/events ─► feedback table
Form / tool ──(webhook)────┘          (X-Validra-Ingestion-Key)          │
                                                                          └─► batch analysis after
                                                                              N8N_BATCH_THRESHOLD new items
```

## Files

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Pinned `n8nio/n8n:2.50.9`, bound to `127.0.0.1:5678`, persistent volume |
| `.env.example` | n8n settings: copy to `.env` (gitignored) |
| `workflows/validra-google-sheets-sync.json` | Every 30 min: read a sheet, map rows, post to Validra, log counts |
| `workflows/validra-feedback-webhook.json` | Authenticated webhook: validate, map, post to Validra, respond with counts |

The workflow exports contain **no credentials**. You attach your own in n8n
after import.

## Setup

1. **Enable ingestion in Validra.** In the root `.env` set `N8N_ENABLED=true`
   and restart the backend. Apply `backend/src/db/migrations/001_agentic_integrations.sql`
   first if you have not (sync history is stored in `ingestion_syncs`).
2. **Create an ingestion token.** In Validra, open *Integrations → n8n
   feedback sources → Create token*. Copy it: it is shown once and stored
   only as a SHA-256 hash.
3. **Start n8n.**
   ```bash
   cp integrations/n8n/.env.example integrations/n8n/.env
   # set N8N_ENCRYPTION_KEY (openssl rand -hex 32) and VALIDRA_API_URL
   docker compose -f integrations/n8n/docker-compose.yml --env-file integrations/n8n/.env up -d
   ```
   Open http://localhost:5678 and create the owner account.
4. **Create the Validra credential in n8n.** *Credentials → New → Header
   Auth*. Name it `Validra ingestion key`, header name
   `X-Validra-Ingestion-Key`, value = the token from step 2.
5. **Import the workflows.** *Workflows → Import from file*, or from the CLI:
   ```bash
   docker compose -f integrations/n8n/docker-compose.yml exec n8n \
     n8n import:workflow --separate --input=/workflows
   ```
   Open each workflow and select your credentials on the nodes marked
   *Credential needed*.
6. **Google Sheets sync only.** Create a Google Sheets OAuth2 credential in
   n8n, then set the *Read sheet* node's document and sheet. The sheet needs a
   header row with these columns:

   | Column | Required | Notes |
   | --- | --- | --- |
   | `id` | yes | A stable id per response (e.g. a form response id). **Not** the row number: rows move. |
   | `feedback` | yes | The feedback text (≤ 10,000 chars) |
   | `author` | no | Name or handle; omitted → `anonymous` |
   | `rating` | no | Number 0–10 |
   | `submitted_at` | no | ISO-8601 timestamp |

   Rows missing `id` or `feedback` are skipped and counted, not sent.
7. **Webhook only.** Create a second *Header Auth* credential for callers of
   the webhook (for example header `X-Webhook-Token` with a long random value)
   and attach it to the *Feedback webhook* node. Callers send:
   ```http
   POST http://localhost:5678/webhook/validra-feedback
   X-Webhook-Token: <your webhook secret>
   Content-Type: application/json

   {"source": "typeform", "events": [{"id": "resp_123", "feedback": "Export to CSV is broken", "author": "dana", "rating": 3}]}
   ```
   A single object without `events` is also accepted.
8. **Activate** the workflows. Sync counts and errors appear on Validra's
   Integrations page.

## What Validra does with the events

- Authenticates the token by its SHA-256 hash (inactive tokens are refused),
  rate-limits to 60 requests/minute per token, and takes the owner from the
  token, never from the body.
- Validates each event: `source` (2–32 chars, `a-z0-9_`), `external_id`,
  `content` (≤ 10,000 chars), optional `rating` (0–10), `created_at`,
  `author`. At most 200 events per request.
- Inserts new rows and skips duplicates by `(user, source, external_id)`.
- After `N8N_BATCH_THRESHOLD` new items it clusters feedback and starts at
  most `N8N_MAX_RUNS_PER_BATCH` agent workflow runs. Every run pauses for
  human review before anything is published.

Response: `{"status":"ok"|"partial","accepted":n,"duplicates":n,"errors":[{"index":i,"error":"…"}],"batch_analysis":"not_triggered"|"triggered"|"already_running"}`.
HTTP 401 for a missing, invalid or deactivated token, 413 for more than 200
events, 422 when every event was invalid, 429 when rate limited, 503 when
`N8N_ENABLED=false`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `ECONNREFUSED` from the *Send to Validra* node | `VALIDRA_API_URL` must be reachable from inside the container: `http://host.docker.internal:8000` for a backend on the host |
| 401 `Missing or invalid ingestion credential` | Re-check the Header Auth credential value; create a new token if lost |
| 503 `n8n ingestion is disabled` | Set `N8N_ENABLED=true` and restart the backend |
| Every row counted as duplicate | Expected on re-runs. If new rows are skipped, your `id` column is not unique |
| `$env` access denied in an expression | Keep `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` (set in the compose file) or hard-code the URL in the HTTP node |

## Security notes

- n8n listens on `127.0.0.1` only. Use a TLS reverse proxy before exposing the
  webhook to the internet, and keep the webhook's Header Auth.
- The legacy unauthenticated `/api/ingestion/webhooks/*` endpoints return 410
  unless `LEGACY_WEBHOOKS_ENABLED=true`. Leave them off.
- Use synthetic or authorized data while testing.
