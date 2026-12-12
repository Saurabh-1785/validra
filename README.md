# Validra — Automated Product Engineering AI

Validra turns raw, multi-source user feedback into structured engineering work —
BRDs, PRDs, user stories and technical tasks — with a human review gate before
anything reaches your tracker.

- **Backend:** Node.js 22+ · Express · TypeScript (`backend/`)
- **Frontend:** Next.js 14 (App Router) · Tailwind CSS · TypeScript (`frontend/`)
- **Data:** Supabase (PostgreSQL + pgvector + Auth + Storage)
- **AI:** Google Gemini — `gemini-embedding-001` (768-dim) for embeddings,
  `gemini-3.5-flash-lite` (JSON mode) for generation, called through one
  **LangChain.js** model service (schema validation, evidence grounding, retries)
- **Workflow:** **LangGraph.js** state graph with human-review interrupts and
  PostgreSQL checkpoints
- **Optional integrations:** **n8n** (feedback ingestion), **Prune** (AI
  gateway), **Adaption Labs** (dataset adaptation). All off by default; the
  core product runs without them. See [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).
- **Publishing:** Jira Cloud (GitHub and Linear are not implemented yet)

![Validra Architecture](/docs/product_ops_architecture.svg)

---

## How it works

```mermaid
graph TD
    Raw[Ingested feedback] -->|gemini-embedding-001| Emb[Embeddings - pgvector]
    Emb -->|cosine similarity| Clust[Clusters]
    Clust --> Sum[AI summary + confidence score]
    Sum --> BRD[BRD]
    BRD --> PRD[PRD]
    PRD --> Stories[User stories]
    Stories --> Tasks[Tasks for every story]
    Tasks --> Review{Human review: edit / approve / reject}
    Review -->|approved| Publish[Publish to Jira]
    Clust -.->|similar published ticket found| Dup[Append to existing ticket]
```

### Agent workflow

The pipeline can also run as one LangGraph workflow per cluster
(*Pipeline → Agent workflow*). It is a background job, not a request: it
survives page reloads and, with `LANGGRAPH_DATABASE_URL` set, server restarts.

```mermaid
graph LR
    LE[load_evidence] -->|score < threshold| NE{{needs_evidence<br/>founder: recheck / acknowledge / cancel}}
    LE -->|enough evidence| S[summarize]
    NE --> LE
    S --> B[BRD] --> P[PRD] --> ST[stories] --> T[tasks] --> V[validate]
    V -->|invalid, retries left| B
    V --> C[critic] --> HR{{human_review<br/>approve / revise / reject}}
    HR -->|revise| V
    HR -->|approve| VA[validate_approval] --> PUB[publish approved docs] --> Done[complete]
    HR -->|reject| R[rejected]
```

Every model call goes through `services/ai/modelService.ts`: a versioned
prompt, the cluster's feedback as labelled evidence (`F1…Fn`, PII redacted),
zod schema validation with one bounded correction turn, and a check that every
cited label exists. Labels are mapped to feedback ids on the server; the model
never writes ids. Each call is logged in `ai_invocations` (model, latency,
tokens, gateway receipt status) and shown under *AI usage & governance*.

### Layer 1 — Ingestion
Every source is normalized into one `feedback` row (`source`, `author`,
`content`, `timestamp`, `external_id`, `metadata`).

| Source | Endpoint | Auth |
|---|---|---|
| Manual paste | `POST /feedback/manual` | user token |
| CSV upload (≤ 5 MB, needs a `content` column; optional `author`, `source`, `date`) | `POST /feedback/csv` | user token |
| App Store / Google Play | `POST /api/ingestion/appstore` | user token |
| Reddit | `POST /api/ingestion/reddit` | user token |
| Connector simulator (demo data) | `POST /api/ingestion/simulate/:source` | user token |
| n8n (Google Sheets sync, authenticated webhook) | `POST /api/ingestion/n8n/events` | per-user ingestion token (`X-Validra-Ingestion-Key`) — see [integrations/n8n](integrations/n8n/README.md) |
| Intercom / Zendesk, Fireflies / Zoom, Sentry / PostHog | `POST /api/ingestion/webhooks/*` | **disabled (410)** unless `LEGACY_WEBHOOKS_ENABLED=true` (see *Known limitations*) |

Items that carry an `external_id` are de-duplicated per user and source, so
re-sending the same review or re-running the simulator does not create copies.

> The polling connectors (`appStoreClient`, `redditClient`, `sentryClient`,
> `intercomClient`) are **stubs that return mock data** even when credentials
> are configured.

### Layer 2 — Storage
Tables: `feedback`, `embeddings`, `clusters`, `cluster_feedback`, `documents`,
`approvals`, `integrations`, `ticket_links`, `profiles`. Clusters, documents
and integrations belong to a user (`user_id`), and every API call is scoped
to the signed-in user.

Embeddings record the model that produced them. If the embedding model
changes, stale vectors are regenerated automatically on the next clustering
run (vectors from different models are not comparable).

### Layer 3 — AI pipeline
1. **Clustering** (`POST /pipeline/cluster`) — each unclustered item joins the
   cluster of its most similar already-clustered neighbour above a per-type
   threshold, otherwise it starts a new cluster. Items that could not be
   embedded fall back to keyword grouping.
2. **Summary & Evidence** — title, summary, and a 0–100 **evidence strength score**
   broken down by feedback volume, semantic agreement, and feedback specificity,
   linking every recommendation back to its supporting feedback quotes.
3. **AI Decision Challenger (Devil's Advocate)** — before a founder approves a
   feature, an independent AI critique surfaces supporting evidence, counterarguments,
   simpler alternatives, and critical-thinking questions.
4. **Founder Decision Layer** — modified RICE prioritization (Reach, Impact,
   Confidence, Effort) to rank what is actually worth building before generating specs.
5. **BRD → PRD → stories → tasks** — every model response is parsed and
   shape-checked before it is stored. Each step is idempotent: running it
   again returns the existing document instead of creating duplicates.
   Tasks are generated for **every** story.

Cluster status only moves forward:
`new → clustered → brd_generated → prd_generated → stories_generated → tasks_generated → tickets_created` (`archived` is terminal).

### Layer 4 — Review & publishing
- Documents start as `draft`. Reviewers edit the JSON (or use the clean view),
  then **approve** (optionally with edits) or **reject** via `POST /approvals`.
  The reviewer is always the signed-in user.
- Editing an approved document sends it back to `draft`.
- **Version-bound approvals.** An approval records the hash of the exact
  title + content approved. Publishing re-checks it, so a document edited
  after approval cannot be published until it is approved again. Children of
  a changed parent (e.g. stories under an edited PRD) are flagged `stale`.
- Approval and publishing are refused if a document cites feedback outside
  its cluster, or cites a label that has no evidence record.
- Only `approved` documents can be published (`POST /publish/jira/:documentId`).
  A unique `(document_id, integration_id)` constraint plus a status check
  prevent duplicate tickets — even if recording the link fails after Jira
  created the issue. Each publish is also a durable `publish_operations`
  row whose id is added to the Jira issue as a `validra-op-…` label; an
  interrupted publish is reconciled by searching for that label before
  anything is created again.
- **Duplicate detection:** `GET /clusters/:id/duplicates` finds published
  tickets similar to a cluster; `POST /clusters/:id/append` moves the
  cluster's feedback into that ticket's cluster and archives it.

### Layer 5 — Frontend
Upload, feedback inbox, Founder Decision Dashboard (`/decisions`) with RICE
prioritization, Time-saving analytics (`/analytics`) with controlled experiment
calculator, per-cluster pipeline stepper (with "Generate All", evidence
traceability, and AI Decision Challenger), a review workspace that lists every
story and task set, and Jira integration settings.

---

## Local setup

### Prerequisites
- Node.js 22+ and npm (LangChain.js and the OpenAI-compatible client require Node 22)
- A Supabase project (free tier works)
- A Google AI Studio API key — <https://aistudio.google.com/app/apikey>

### 1. Database
1. Supabase Dashboard → **SQL Editor** → **New query**.
2. Paste the contents of [`backend/src/db/schema.sql`](backend/src/db/schema.sql) and **Run**.

The script is idempotent and also upgrades older Validra databases:
- creates or updates every table, index and `updated_at` trigger;
- adds `user_id` columns and backfills `documents.user_id` from clusters;
- removes duplicate rows, then adds the unique constraints;
- replaces `match_feedback` / `match_tickets` with user-scoped versions;
- enables **Row Level Security**. App tables can only be reached by the backend
  (service role); the browser can read and write only its own `profiles` row
  and `avatars/<user id>/…` files.

> Rows created before ownership existed (`user_id IS NULL`) are not visible to
> any user. Assign them with `UPDATE clusters SET user_id = '<uuid>' WHERE user_id IS NULL;`
> (and the same for `feedback` / `integrations`), then re-run the schema to
> backfill documents.

> Free-tier Supabase projects pause when inactive. If every request returns
> `503 Service Unavailable`, resume the project in the dashboard.

3. Apply the integration migration: paste
   [`backend/src/db/migrations/001_agentic_integrations.sql`](backend/src/db/migrations/001_agentic_integrations.sql)
   into the SQL editor and **Run**. It only adds columns and tables
   (`workflow_runs`, `ai_invocations`, `publish_operations`, `ingestion_syncs`,
   `correction_examples`, `dataset_versions`, `reference_examples`,
   `evaluation_runs`) and is safe to re-run. To undo it, run
   [`001_agentic_integrations.rollback.sql`](backend/src/db/migrations/001_agentic_integrations.rollback.sql)
   — this deletes the data in those tables.

   Without this migration the original pipeline keeps working; the agent
   workflow, learning pages and sync history return a clear 503 asking for it.

### 2. Environment
```bash
cp .env.example .env
```

| Variable | Used by | Notes |
|---|---|---|
| `SUPABASE_URL` | backend | Project URL |
| `SUPABASE_KEY` | backend | **service_role** key. Server-only — never expose it to the browser. |
| `NEXT_PUBLIC_SUPABASE_URL` | frontend | Same project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | frontend | **anon / public** key |
| `GOOGLE_API_KEY` | backend | Gemini |
| `APP_PORT` | backend | Default `8000` |
| `NEXT_PUBLIC_API_URL` | frontend | Default `/api` (proxied by Next.js) |
| `BACKEND_URL` | frontend | Proxy target for `/api`, default `http://127.0.0.1:8000` |

The frontend reads the root `.env` via `frontend/next.config.js`. It never
falls back to `SUPABASE_KEY`.

Optional settings (all documented in [`.env.example`](.env.example)):

| Variable | Default | Purpose |
|---|---|---|
| `LANGGRAPH_DATABASE_URL` | unset → in-memory | Postgres URL for durable workflow checkpoints. Use the Supabase **session pooler** (port 5432) or direct connection, not the transaction pooler (6543). |
| `INTEGRATION_ENCRYPTION_KEY` | unset | 32-byte key; encrypts Jira tokens at rest (AES-256-GCM). Recommended. |
| `GEMINI_PRIMARY_MODEL` / `GEMINI_FAST_MODEL` | `gemini-3.5-flash-lite` | Generation models |
| `AI_MAX_REQUESTS_PER_RUN` | `20` | Hard AI-call budget per workflow run |
| `EVIDENCE_THRESHOLD` | `40` | Evidence score that pauses the workflow for founder input |
| `N8N_ENABLED` | `false` | Authenticated n8n ingestion |
| `PRUNE_ENABLED` | `false` | Route generation through the Prune gateway |
| `ADAPTION_ENABLED` | `false` | Adaption Labs dataset jobs (external upload also needs `ADAPTION_ALLOW_EXTERNAL_UPLOAD=true` and per-dataset approval) |
| `REFERENCE_EXAMPLES_ENABLED` | `false` | Add approved reference examples to prompts |

At startup the backend prints the state of each integration
(`enabled` / `disabled` / `misconfigured`) without printing secrets.

### 3. Backend
```bash
cd backend
npm install
npm run dev          # tsx watch on http://localhost:8000
# production: npm run build && npm start
```
Check: `curl http://localhost:8000/health`

Tests (no network, no Supabase; an in-memory database fake and mocked models):
```bash
npm test                  # unit + integration suites
npm run typecheck
# durable-restart test (kills a worker mid-run, resumes from Postgres checkpoints):
LANGGRAPH_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/lgtest npm run test:durable
```

### 4. Frontend
```bash
cd frontend
npm install
npm run dev          # http://localhost:3000
```

### 5. A test account (optional)
Skip email verification while developing. This creates `admin@validra.test` with a
confirmed email and a random password, then prints it. Run it again to reset the password.
```bash
cd backend
npm run create-user
# TEST_USER_EMAIL=you@company.com TEST_USER_PASSWORD='…' npm run create-user
```
It uses the service_role key on your machine only. Signing in from the browser
still needs `NEXT_PUBLIC_SUPABASE_ANON_KEY` in the root `.env`.

### Deploying the frontend (e.g. Vercel)
Set `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, and either
`NEXT_PUBLIC_API_URL=https://<your-backend>` or `BACKEND_URL=https://<your-backend>`.
Add the frontend origin to the CORS list in `backend/src/index.ts`.

---

## API overview
All routes except `/`, `/health`, `/api/ingestion/status`, the n8n
ingestion endpoints (ingestion token) and the legacy webhook endpoints require
`Authorization: Bearer <Supabase access token>`.

| Area | Routes |
|---|---|
| Feedback | `POST /feedback/manual`, `POST /feedback/csv`, `GET /feedback/recent`, `GET /feedback/stats` |
| Embeddings | `POST /embeddings/create`, `POST /embeddings/batch`, `POST /embeddings/search`, `GET /embeddings/stats` |
| Clusters | `GET/POST /clusters`, `GET /clusters/stats`, `GET/PATCH/DELETE /clusters/:id`, `POST/DELETE /clusters/:id/feedback`, `GET /clusters/:id/duplicates`, `GET /clusters/:id/evidence`, `POST /clusters/:id/append` |
| Pipeline | `GET /pipeline/status`, `POST /pipeline/cluster`, `POST /pipeline/summarize/:clusterId`, `POST /pipeline/generate-brd/:clusterId`, `POST /pipeline/generate-prd/:clusterId?brd_id=`, `POST /pipeline/generate-stories/:clusterId?prd_id=`, `POST /pipeline/generate-tasks/:storyId?cluster_id=`, `GET/POST /pipeline/devils-advocate/:clusterId` |
| Intelligence | `GET /intelligence/dashboard`, `GET /intelligence/clusters/:clusterId/evidence`, `PATCH /intelligence/clusters/:clusterId/rice`, `GET/POST /intelligence/clusters/:clusterId/devils-advocate`, `GET /intelligence/time-savings`, `POST /intelligence/time-savings/calculate` |
| Documents | `GET/POST /documents`, `GET/PATCH/DELETE /documents/:id` (PATCH may set status only to `draft`/`review`) |
| Review | `POST /approvals` (`{ document_id, approved, review_notes?, edited_content? }`), `GET /approvals` |
| Integrations | `GET/POST /integrations`, `PATCH/DELETE /integrations/:id` (API keys are masked in responses) |
| Publishing | `POST /publish/jira/:documentId[?integration_id=]`, `GET/POST /ticket-links` |
| Agent workflow | `GET/POST /workflows`, `GET /workflows/:id`, `POST /workflows/:id/resume`, `POST /workflows/:id/retry`, `POST /workflows/:id/cancel`, `GET /workflows/:id/governance` |
| System | `GET /system/integrations`, `GET /system/governance` |
| n8n | `POST /api/ingestion/n8n/events`, `POST /api/ingestion/n8n/trigger-analysis` (ingestion token); `GET /api/ingestion/n8n/status`, `POST /api/ingestion/n8n/credentials`, `POST /api/ingestion/n8n/analyze` (user token) |
| Learning | `GET /learning/summary`, `GET /learning/corrections`, `POST /learning/corrections/consent`, `DELETE /learning/corrections/:id`, `POST /learning/corrections/:id/promote`, `GET/POST /learning/datasets`, `GET /learning/datasets/:id/download`, `POST /learning/datasets/:id/approve-upload`, `POST /learning/datasets/:id/adaption/estimate`, `POST /learning/datasets/:id/adaption/start`, `GET /learning/reference-examples`, `POST /learning/reference-examples/:id/review`, `GET/POST /learning/evaluations`, `POST /learning/evaluations/:id/score` |

Errors are JSON `{ "detail": "..." }` with a meaningful status code
(400/401/404/409/413/422/429/502/503). AI failures add an `ai_error`
field (`rate_limited`, `quota_exhausted`, `spend_limited`, `security_rejected`,
`budget_exceeded`, `gateway_unavailable`, `invalid_output`, …).

---

## AI use and human oversight
- [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) — architecture, setup and verification status of each integration
- [docs/AI_DISCLOSURE.md](docs/AI_DISCLOSURE.md) — where AI is used and what it may not do
- [docs/HUMAN_JUDGMENT.md](docs/HUMAN_JUDGMENT.md) — decisions that stay with a person, and how they are enforced
- [docs/RESPONSIBLE_AI.md](docs/RESPONSIBLE_AI.md) — grounding, privacy, prompt-injection and cost controls
- [docs/TIME_SAVED.md](docs/TIME_SAVED.md) — time-saved report (pending measurement)

---

## Known limitations
- **Legacy webhooks** (`/api/ingestion/webhooks/*`) are disabled by default
  (410). If re-enabled they still have no user, so their feedback has no
  owner, and signature checks are skipped when the secret env var is unset.
  Use the authenticated n8n endpoint instead.
- **Polling connectors and scheduler** return mock data only.
- **GitHub / Linear** publishing is not implemented.
- Jira tokens are encrypted only when `INTEGRATION_ENCRYPTION_KEY` is set;
  tokens saved before it was set stay readable as plain text until the Jira
  connection is re-saved.
- With in-memory checkpoints (no `LANGGRAPH_DATABASE_URL`) a server restart
  re-runs an active workflow from the start (existing drafts are reused, not
  duplicated).
- Prune receipt signatures are stored but **not verified** (the verification
  format is not documented for Node.js); they are shown as "unverified".
- The analytics page's time-saved figures use fixed per-step estimates, not
  measurements. See [docs/TIME_SAVED.md](docs/TIME_SAVED.md).
