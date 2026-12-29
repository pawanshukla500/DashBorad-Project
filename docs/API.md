# API and API keys

Other programs can use every business endpoint the app uses. The reference is the public page
**<https://payments.youthnic.shop/docs>**; the same content as an OpenAPI 3.1 file is at `/api/openapi.json`, which Postman,
Insomnia and code generators can import.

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
- 60 requests a minute for each key. A 429 answer says in `Retry-After` how many seconds to wait.
- A failed request answers `{ "error": "...", "code": "..." }`. `code` is present when a program needs to tell errors apart:

| Status | `code` | Meaning |
|---|---|---|
| 400 | `INVALID_VALUE` | A date or number is not valid |
| 401 | `INVALID_API_KEY` | The key is wrong, expired or revoked |
| 403 | `API_KEY_NOT_ALLOWED` | The endpoint does not accept keys |
| 403 | | The key's role is too low |
| 429 | `RATE_LIMITED` | Too many requests |
| 503 | `API_KEYS_UNAVAILABLE`, `DB_UNAVAILABLE`, `DATABASE_STARTING` | Try again shortly |

## How it is built

| Part | File |
|---|---|
| List of endpoints, roles, parameters; OpenAPI document | `backend/services/apiCatalog.js` |
| Key creation, check, limits | `backend/services/apiKeys.js` |
| Admin endpoints | `backend/routes/apiKeys.js` |
| Table | `backend/db/apiKeysMigration.js` |
| Entry point for keys, before the Firebase check | `backend/utils/authMiddleware.js` |
| Admin page, public page | `frontend/src/pages/ApiKeysPanel.jsx`, `frontend/src/pages/ApiDocsPage.jsx` |

After adding or changing a route, edit `apiCatalog.js`. `backend/tests/apiCatalog.test.js` compares it with the routes that are
really mounted and with the role each one really enforces.

Known limits: the request counters live in the API process, so they reset on a restart and would count separately if the API
ever ran as more than one instance. Programs behind one address share the limit on bad keys. Threat model:
[`SECURITY_AUDIT_2026-10-03.md`](SECURITY_AUDIT_2026-10-03.md).
