# API and API keys

Other programs can use every business endpoint the app uses. The reference is the public page
**<https://payments.youthnic.shop/docs>**: how to call the API, which endpoint does what, and the parameters and returned
fields of each. The same content for programs:

| Address | For |
|---|---|
| `/llms.txt` | AI agents: how to call the API, its limits, and one line for each endpoint a key can call, except deprecated ones. Start here |
| `/docs/<section>.md` | One section in full, linked from `/llms.txt` |
| `/docs.md` | Everything as one Markdown page |
| `/api/openapi.json` | OpenAPI 3.1, for Postman, Insomnia and code generators |

`/docs` also works without JavaScript (the overview is in the page itself) and answers `Accept: text/markdown` with Markdown.

## Create a key

Admin Center → API keys (administrators only). Give each program its own key with the lowest role that works:

| Role | Can do |
|---|---|
| Viewer | Read reports |
| Analyst | Also read exports, SOR invoices and import jobs |
| Operator | Also upload files and change data |

No key can call an administrator's endpoint, manage people or keys, or read a stored marketplace password. Those need an
administrator who is signed in. The key is shown once. If it is lost or leaked, revoke it and create another; a revoked key
stops working on its next request.

## Call the API

```bash
curl "https://payments.youthnic.shop/api/summary?startDate=2026-04-01&endDate=2026-04-30" -H "Authorization: Bearer $RECONCENTRAL_API_KEY"
```

- Call it from a server or a script, never from a web page or a mobile app: whoever has the key can read the reports.
- Each key has its own limit of requests a minute: 60 unless the administrator chose another number, from 1 to 600, when
  creating the key or later in the key list. A changed limit applies within a minute.
- Once a key is accepted, its answers say where it stands: `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`
  (seconds). A 401 for a wrong key never has them. A 429 answer says in `Retry-After` how many seconds to wait.
- At most 4 requests from keys run at the same time, over all keys; the others wait in line. This keeps database connections
  free for people using the app.
- A failed request answers `{ "error": "...", "code": "..." }`. `code` is present when a program needs to tell errors apart:

| Status | `code` | Meaning |
|---|---|---|
| 400 | `INVALID_VALUE` | A date or number is not valid, or a filter was sent more than once |
| 401 | `INVALID_API_KEY` | The key is wrong, expired or revoked |
| 403 | `API_KEY_NOT_ALLOWED` | The endpoint does not accept keys |
| 403 | | The key's role is too low |
| 429 | `RATE_LIMITED` | Too many requests |
| 503 | `API_KEYS_UNAVAILABLE`, `DB_UNAVAILABLE`, `DATABASE_STARTING` | Try again shortly |

## How it is built

| Part | File |
|---|---|
| List of endpoints, roles, parameters; OpenAPI document | `backend/services/apiCatalog.js` |
| Fields each endpoint returns | `backend/services/apiResponses.js` |
| Markdown for AI agents; the public documentation addresses | `backend/services/apiMarkdown.js`, `backend/routes/apiDocs.js` |
| Key creation, check, limits, waiting line | `backend/services/apiKeys.js` |
| Admin endpoints | `backend/routes/apiKeys.js` |
| Table | `backend/db/apiKeysMigration.js` |
| Entry point for keys, before the Firebase check | `backend/utils/authMiddleware.js` |
| Admin page, public page | `frontend/src/pages/ApiKeysPanel.jsx`, `frontend/src/pages/ApiDocsPage.jsx` |

After adding or changing a route, edit `apiCatalog.js`, and `apiResponses.js` when it returns other fields.
`backend/tests/apiCatalog.test.js` compares the catalogue with the routes that are really mounted and with the role each one
really enforces, and fails when a report has no field list or a listed field is no longer anywhere in the backend. It cannot
notice a field that was added.

Load check (2026-12-31, local PostgreSQL with 300,000 orders): with one key asking for heavy reports at full speed, a signed-in
person's order page took 0.08 s typically and 0.5 s at worst, with 7 of 20 database connections in use; without the waiting
line it took up to 12 s, with all 20 in use.

Known limits: the request counters and the waiting line live in the API process, so they reset on a restart and would count
separately if the API ever ran as more than one instance. Programs behind one address share the limit on bad keys. Threat model:
[`SECURITY_AUDIT_2026-10-03.md`](SECURITY_AUDIT_2026-10-03.md).
