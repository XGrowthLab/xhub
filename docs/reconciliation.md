# Reconcile NewAPI and Sub2API bills

**English** | [简体中文](reconciliation.zh-CN.md) · [Documentation](README.md)

Platform administrators open **Platform management → Reconciliation** (`/reconciliation`) to compare XHub accounting with a supplier's NewAPI or Sub2API usage logs. A run preserves the selected account, connections, period, recorded amounts and evidence. Reconciliation does not change charges, provider balances or deployment prices.

The result separates request matching, recorded-amount comparison, and usage/price-rule verification. **Amounts equal** does not certify all pricing dimensions or make a usage log a financial receipt.

## Use the reconciliation workspace

The page compares a source over calendar days, weeks or months. Historical runs remain in Collection history. Four tabs separate the work:

| Tab | Actions |
| --- | --- |
| Results | Select a day, week or month, inspect amounts, filter upstream-only, XHub-only or matched bills, and export evidence |
| Collection & schedule | Choose a billing window; expand daily collection, job history or file import as needed |
| Source | Inspect account scope, edit the connection, verify access or delete the source; create/edit forms open in a dialog |
| Pricing reference | Inspect reference profiles, deployment coverage and adapter capabilities without changing actual billing |

Results group upstream-only bills, XHub-only bills and matched bills, with 20 records per page. Matched records then show equal amounts, different amounts or pending comparison. Amounts show at most 6 decimal places without trailing zeros; evidence and exports keep full precision. An absolute residual strictly below $0.000001, with no other conflict, displays as equal with a zero row delta; a single summary retains small residuals. This does not hide missing bills, unknown amounts, model conflicts or incompatible currencies. Filtering and pagination do not change the export scope.

### Interpreting review information

These are supporting conclusions in evidence and review history, not additional relationship tabs on the main page.

| Review information | Meaning |
| --- | --- |
| To review | Unexplained unmatched bills, unknown amounts, identity conflicts, unconfirmed attempts or missing scope evidence; these may represent missing accounting |
| Amount differences | Both amounts are known and exceed the display tolerance; categories identify price configuration, pricing rules, usage, rounding or unexplained differences. Identifying a cause does not fix the bill. |
| Failed requests | Finalized failures with zero XHub accounting and no reported billable usage; the known supplier amount is also zero, or complete collection found no consumption record |
| Explained | An administrator has documented an accepted difference or a direct upstream call that bypassed XHub; it can be reopened |
| Matching amounts | Matched equal amounts or eligible residuals below the six-decimal tolerance |
| Excluded this period | Sufficient evidence places a record outside the selected time, account or key, or identifies a non-consumption event; evidence remains available |

HTTP failures with charges, reported usage, unfinished attempts or only an incomplete file remain reviewable. A generic `502` does not distinguish an unavailable service from insufficient balance; a specific cause requires error logs or verified manual evidence. Automatic classification describes this batch's observed billing, not final upstream settlement. A recorded reopen takes precedence over automatic classification. If the review summary cannot be read, the page reports the failure and keeps records conservatively reviewable.

**Excluded this period** replaces the vague “Out of scope” label. Each record shows why: before the period, at or after its end, another account/key, or a non-consumption event, together with its timestamp and the batch timezone. Windows include their start and exclude their end. Sub2API usage collection returns calendar-day records, so selecting a shorter hourly/minute window can also fetch other times on the same day. XHub retains those records as evidence but excludes them from this period's totals. Missing accounts, invalid timestamps, missing required keys and unverifiable legacy scope are insufficient evidence and belong in To review rather than normal exclusions.

**View evidence** opens a side panel with overview, pricing/usage analysis, raw evidence and manual review tabs. Closing it returns to the same list position. Source changes load only that source's history, and polling does not replace a manually selected run with an old collection result.

One-sided records show **No matching XHub bill** or **No matching supplier bill**, with **Cannot compare** for the difference. An existing bill with a missing amount still shows **Unknown**; a known zero remains zero. Details explain the matching scope of this run and show a known HTTP failure status. A missing match alone does not prove a direct upstream call, a lost bill or zero cost.

## Configure a billing source

First configure the XHub provider and model deployment using the [customer guide](user-guide.md#2-connect-models-correctly). Select **Add source** in Reconciliation.

| Field | What to enter |
| --- | --- |
| Name | A recognizable label, such as `Supplier A production` |
| Platform | NewAPI or Sub2API |
| Billing backend URL | The backend origin, for example `https://billing.example.invalid`; this is separate from an inference URL ending in `/v1` |
| Upstream user ID | The numeric account ID belonging to this billing authorization, corresponding to `user_id`; not a username or XHub user ID |
| Billing key IDs | NewAPI `token_id` or Sub2API `api_key_id`, such as `8,9`, never a secret `sk-…` key. Empty includes all keys in this account. |
| XHub model providers | Existing Model providers connections that actually use the specified account and keys. Select multiple connections only when they share that account. |
| Billing timezone | An IANA timezone, such as `Asia/Shanghai` or `UTC` |
| Usage parsing rules | An advanced option selected after confirming field semantics; otherwise keep unknown. This does not lock the upstream version. |

Use one source for a billing account shared by several XHub connections, selecting all relevant connections. Separate accounts or installations need separate sources. Do not add totals from overlapping sources: the same charge can appear in both. Narrow key IDs when other applications share the account; an unmatched supplier record may belong to another application.

A run freezes its source mapping. Renaming a source or rotating its token preserves the scope. Changing the platform, address, account, key filters, supplier mapping, timezone or usage contract changes the scope: review it and save the daily plan again. An old-scope job cannot publish under the new scope. Deleting a source cancels its pending jobs and removes its schedule; saved runs remain historical evidence.

### Authorize NewAPI or Sub2API

| Platform | Credential and interfaces |
| --- | --- |
| NewAPI | Use the same account's personal access token (PAT) with `usage:read`. The connector reads `/api/status`, `/api/log/self` and `/api/log/self/export`. An inference key is not a billing PAT. |
| Sub2API | Use the account's access JWT, optionally with its corresponding refresh token. The connector reads `/api/v1/auth/me` and `/api/v1/usage`; authorized renewal uses `/api/v1/auth/refresh`. An inference key is not an access JWT. |

Complete Billing connection, then Comparison scope, save, and select **Verify connection**. Timezone, refresh token and usage parsing rules are advanced options. Verification reads one sample page and checks any sample account IDs. Empty logs establish interface readability only, not account identity. Missing credentials cannot report successful synchronization; editing a source or retrying verification clears the previous success state. Stored tokens are encrypted and not returned by source lists or exports; XHub needs a configured master key. File-only sources may omit credentials.

The short verification note describes its scope, not detected billing errors: full retry history, amount differences and official prices require their respective evidence. The minimal NewAPI `usage:read` scope cannot list profiles or keys, so automatic ID discovery is not a prerequisite. Sub2API key listings include secret inference keys and must not be forwarded directly into the form.

### Versions and upgrades

XHub does not remotely lock or update a customer's upstream. Connection verification can anonymously read NewAPI `/api/status` or Sub2API `/api/v1/settings/public`, displayed as a **Reported upstream version**. Hidden endpoints, timeouts and unrecognized text produce an unknown version without invalidating successful log access. This diagnostic neither changes usage parsing rules nor certifies the binary or all billing rules.

Release review as of 2026-12-03:

| Platform | Fixed test baseline and release boundary |
| --- | --- |
| NewAPI | Tested `v1.0.0-rc.52` / `04dfcbb7`. Upstream marks it Latest, but its name remains RC. The latest non-RC tag, `v0.13.2`, lacks the current read-only PAT and full `/api/log/self/export` interface and is not directly compatible with automatic collection. File import can still compare evidenced fields and units; automatic support for that version needs separate authorization and complete-pagination work. |
| Sub2API | Upgraded from `v0.2.26` and pinned to release `v0.2.27` / `4f41f253`, verified against a database copy, unchanged historical ledgers and live GPT/Claude/Gemini reconciliation. Pin the tag, commit and official artifact SHA256. |

Both upstream security policies support only the latest version and do not promise an LTS branch: [NewAPI security policy](https://github.com/QuantumNous/new-api/security/policy), [Sub2API security policy](https://github.com/Wei-Shaw/sub2api/security/policy). Pinning is not a promise of indefinite security support. Avoid unattended replacement through a floating `latest` tag.

This demo selects the current official Latest releases: the explicitly identified NewAPI RC above and the Sub2API release. Both use pinned artifacts; choosing the latest version does not enable unvalidated automatic upgrades.

An upstream release does not always require an XHub release. Check authorization, log endpoints, complete pagination/export, amount units, usage fields and billing semantics. Compatible releases can retain the adapter; relevant changes require implementation and regression checks. Back up, test upgrades in isolation, compare old ledgers and new requests, then pin the new artifact. There is no automatic upstream release tracker or automatic certification of new versions.

On a Sub2API `401`, XHub can refresh once, save the rotated pair, then retry. **Refreshing authorization** is temporary; **Reauthorization required** needs new administrator-supplied authorization. Do not reuse a consumed refresh token. Leaving both fields blank preserves existing authorization when address/account are unchanged. Entering a new access token without a new refresh token clears the previous refresh token. Changing the backend or account also prevents reuse of old authorization.

### Choose the usage contract conservatively

| Contract | Meaning and boundary |
| --- | --- |
| `unknown` | No field-semantics assertion. Amounts can still be compared when their unit is known; normalized usage remains unknown. |
| `newapi_04dfcbb7` | Tested against NewAPI `04dfcbb7128982d78b63a2ecb15f6d20c7305f44`. Claude requires explicit `usage_semantic` evidence; expression `billing_tokens` are not automatically disjoint raw usage. |
| `sub2api_f53641e5` | Tested against Sub2API `f53641e53c8da5efd959595c1eac696bdc0a3a57`. Self-log `input_tokens` already excludes cache buckets; subtracting cache again undercounts input. |

A contract describes log fields, not every model supported by a gateway. Missing cache TTL, an unknown alias or absent semantic evidence remains unknown.

NewAPI `other` must be a valid JSON object (including an empty object). Missing, malformed or `null` evidence cannot mean “zero cache”; normalized usage and reference cost remain unknown. Under a confirmed OpenAI usage contract, total cache creation plus one explicit `30m` or `12h` bucket can determine the other bucket by conservation. Missing both buckets or inconsistent totals do not establish a TTL. This derivation applies only to the OpenAI two-bucket contract above; provided Anthropic 5m/1h buckets must still sum to total creation. Sub2API cache counters follow that version’s optional-zero semantics and are not required on every row.

Under `newapi_04dfcbb7`, older logs for recognized GPT and DeepSeek model IDs may omit `other.usage_semantic`. An explicit null, boolean, number, array or object shows “Usage semantics or version contract is unknown”. The supplier charge stays visible. No reference amount or price difference is calculated for that row. Exports mark the invalid field as null and omit the original object.

## Collect or import a period

Dates include both selected days in the source timezone. For example, `2026-12-01` to `2026-12-01` means that local calendar day. API callers may use RFC3339 timestamps with a half-open interval: start included, end excluded. The limit is 31 source-calendar days and 10,000 supplier records; exceeding it fails instead of silently truncating a successful result.

**Sync and reconcile** queues an asynchronous job. The page shows queued, running, retry-wait, succeeded, failed, needs-authorization or canceled status. Closing the page does not cancel it. Transient failures are attempted at most three times. A canceled or unsuccessful job does not publish a successful run. Resolve the cause, then use **Retry this window**.

**Daily collection is disabled by default.** Enable it explicitly, choose an hour from 0–23 and a lookback of 1–31 days, then save. It uses the source timezone and reviews complete days before the scheduled day, excluding that day. A lookback helps revisit late usage but does not prove all refunds or financial adjustments are exposed. Task metadata is retained for 90 days; this does not delete saved billing evidence. Editing a schedule while it remains enabled preserves already registered jobs, including in-flight collection. Explicitly disabling it cancels unfinished scheduled jobs; manual jobs and saved runs remain. Temporary queue conflicts retry after a persistent delay (1 minute, doubling up to 1 hour) without changing the original billing window. An invalid source scope or damaged schedule pauses collection; review the audit record, enable daily collection again, and save. Corrupt rows are retained and audited once by content digest while healthy sources continue.

### Import a file

Select a JSON array, NDJSON or CSV file, inspect its fields, then **Confirm import and reconcile**. The limit is 10 MB / 10,000 records. Export XLSX to CSV first. Preserve account/key/request IDs, timestamps, models and original amount precision. Keep the source file separately: a run stores selected evidence and hashes, not a complete archival copy of the spreadsheet. File completeness is explicitly unverified.

For NewAPI, API collection reads current `quota_per_unit`; a historical import needs an explicit **Quota per USD** and verification that it applied then. This fictional CSV assumes `500000` quota per USD:

```csv
user_id,token_id,type,request_id,created_at,model_name,quota
42,8,2,example-request-001,2026-12-01T09:00:00+08:00,example-model,500
```

The configured source must actually select account `42`, key `8`, the matching supplier and period. Missing amount or unit evidence is unknown, never zero. The workflow does not perform foreign-exchange conversion; do not relabel a non-USD amount as USD.

### Management API example

Use a platform administrator's session token, not an inference key. These values are placeholders:

```bash
export XHUB_BASE="http://localhost:4000"
export XHUB_SESSION_TOKEN="YOUR_ADMIN_SESSION_TOKEN"
export SOURCE_ID="YOUR_SAVED_SOURCE_ID"

curl --fail-with-body "$XHUB_BASE/reconciliation/sources/$SOURCE_ID/jobs" \
  -H "Authorization: Bearer $XHUB_SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"from":"2026-12-01","to":"2026-12-01"}'
```

The response is `202` with a job ID. Read `GET /reconciliation/jobs/{id}` to terminal status, then `GET /reconciliation/runs/{run_id}` or its `/export` endpoint. File ingestion uses `POST /reconciliation/sources/{id}/runs` with `from`, `to`, `records` and, when needed, `quota_per_unit`. Source, job, run, export and resolution management require platform-administrator permission.

## Browse historical runs

Run history loads 50 summaries at a time, newest first. Select **Load more runs** to see older batches. Opening a run or exporting it still returns its complete evidence. Switching sources starts a new history page; a cursor from another source is rejected.

`GET /reconciliation/runs?source_id=SOURCE_ID&limit=50` returns `data` and, when more rows exist, `next_cursor`. Pass that cursor with the same `source_id` in the next request. The maximum `limit` is 100. Summaries omit findings and credentials; they preserve the run's frozen scope and totals without recalculation.

An upgrade creates a separate summary index in the same database. New runs and their summaries commit together. Existing evidence is projected in resumable batches without loading full historical findings into application memory. If initialization fails or its startup time budget expires, run lists and new reconciliation batches report a storage error, while inference and existing run details remain available. Check the server's `reconciliation_storage` log, resolve the database issue if present, and restart to resume from the saved position. Original evidence is retained.

## Read amounts and evidence

| Value | Meaning |
| --- | --- |
| XHub booked amount | Actual local accounting and its historical price snapshot where available; reference calculations do not overwrite it |
| Supplier bill | NewAPI quota converted using the recorded unit, or Sub2API `actual_cost`. Sub2API `total_cost` is a separate base-cost reference and may differ due to a multiplier. |
| Difference | Supplier amount minus XHub amount; positive means the supplier amount is greater |
| Official reference | A separate versioned, conditional calculation, not a third paid invoice or a replacement for recorded amounts |

Totals include known in-scope amounts, including one-sided records; out-of-scope records are excluded. An unknown-amount count means the total is partial. Supplier amounts explicitly labeled with a non-USD currency remain in their original evidence and are excluded from the supplier USD total and paired difference. The corresponding known XHub USD charge remains visible and included. When the page reports incomparable currencies, do not subtract the two totals to derive the difference total. Equal totals can conceal offsetting row differences: inspect findings.

- **Amounts equal (rules require verification):** linked amounts agree; usage, pricing and completeness still need evidence.
- **Difference:** inspect the exact delta. NewAPI integer-quota rounding or an older floating-point ledger can explain tiny differences; the page applies the explicit six-decimal presentation tolerance above, while backend status, accounting and original exports remain unchanged. A difference equal to the threshold remains in Amount differences.
- **Supplier record without a match / XHub record without a match:** check key scope, IDs, timing and other applications before alleging missing accounting. Request start and provider completion can cross a period boundary; retry with an appropriate overlapping period.
- **Ambiguous:** duplicate or conflicting identities prevent safe one-to-one matching.
- **Insufficient evidence / unknown:** a missing amount or unsupported billing dimension is not free. An XHub snapshot marked unpriced is explained separately, even when its recorded amount is zero or the model has no official price profile.

Pricing analysis shows disjoint usage, cache TTLs, reasoning as part of output, reference components, local applied rates and difference decomposition. Reference sources, check dates and rule versions remain visible. `reference_only` is a conditional snapshot calculation; `billed_reference_only` uses quantities XHub charged, not independently measured provider usage. Missing historical effective dates, execution tier, region, holiday evidence and unsupported dimensions remain limitations. This is not certification of current official prices for every model.

Each side uses its own evidence: supplier estimates use its log timestamp and execution conditions; XHub estimates use the local pricing plan’s frozen timestamp and billing snapshot, falling back to the local ledger timestamp only for older records without a frozen clock. Matching the same request does not turn the supplier's settlement timestamp, service tier or holiday assertion into XHub execution evidence. Crossing a peak/off-peak boundary can produce different reference results. Conditions not independently recorded by XHub remain unknown.

### A tariff contains text, batch or audio prices

Regular dialogue uses real-time token prices, even when the same tariff lists batch discounts. Soft billing may exclude an unused `a_input` quote only when the final outgoing Chat, Responses or Messages request is recognized as standard non-audio dialogue and measured usage contains no audio or video dimension. Image input is billed as a reported subset of input tokens; no separate image rate is invented. Unknown extensions, audio requests, measured audio and missing required dimensions remain unpriced. A zero recorded amount does not mean free usage.

`ex_cache` is charged once with ordinary `cache` only when their per-token USD rates are exactly equal and there are no time-window cache overrides or higher-priority `input/cached` prices. The frozen snapshot retains the original tariff and request facts. Strict budgets separately support verified equivalent aliases in raw catalog tiers. This fix extends manual rates only for soft billing; strict flat rates still conservatively reject that variant, and earlier bills remain unchanged.

An explicit zero audio/video count differs from `null`: zero establishes no usage in that dimension; `null` does not. Soft token billing leaves nonzero, null or malformed audio/video measurements unpriced instead of substituting a text rate.

A single-tier `t_input` / `a_input` / `output` catalog tariff retains both text and audio input quotes. Text billing requires a recognized text-only Chat, Responses or Messages request and an explicit upstream `text_tokens` count equal to total input tokens. Image, audio or cached input, missing modality details and unknown measurements remain unpriced. This does not add audio billing, combined modality/context tiers or strict-budget support. Existing deployments require an administrator to confirm the price update; historical unpriced records are not recalculated.

## Retries, caches and multiple suppliers

One client call can create multiple XHub outbound attempts, possibly switching connections or models. Match each attempt with its supplier and provider request ID. A dispatch marker proves entry into the send boundary, not provider acceptance or payment. An unconfirmed attempt keeps an unknown result.

An XHub local response-cache hit creates no outbound attempt or new supplier bill. A provider prompt-cache hit still calls upstream and may charge cache reads, writes and output. NewAPI or Sub2API may also retry internally: XHub records **XHub → gateway** attempts while self logs may expose only the final charge. A match cannot prove complete internal-attempt disclosure. Older XHub records may lack attempt evidence too.

## Record decisions without rewriting history

For a finding, append evidence to confirm a failed request, confirm a direct upstream call, accept an explained difference, wait for the supplier or reopen review. Failure confirmation requires a finalized HTTP failure, known zero local cost and no positive usage, and records a verified failure cause. Direct-call confirmation applies only to unmatched supplier records with known amounts. Explained differences can specify price configuration, pricing rules, usage, rounding or another cause. History records the administrator, time and revision. A concurrent edit requires a refresh before resubmission. Original amounts, matching and evidence remain unchanged; accepting a difference does not make it equal or adjust a balance.

`GET /reconciliation/runs/{run_id}/review-summary` reads the latest decisions and scope reasons for the current batch in one response. This mutable review view is separate from the frozen run and `/export`. `POST /reconciliation/runs/{run_id}/resolutions` supports `confirm_failure`, `confirm_direct_call`, `accept_difference`, `waiting_supplier` and `reopen`, with `finding_id`, `reason`, `expected_revision` and applicable `category`/`cause` values. These endpoints require platform-administrator permission.

NewAPI separates consumption (type `2`) and error (type `5`) logs in the tested version. Error logging additionally depends on `ERROR_LOG_ENABLED`, which defaults to false. An absent failed call in the consumption list therefore does not itself indicate lost accounting. Sub2API stores consumption in `usage_logs` and errors in separate `ops_error_logs`; user error access depends on permissions and configuration, and partial streaming failures can still carry billable usage. The current collectors read consumption endpoints rather than all error logs. Administrators can inspect authorized error evidence and append a verified cause. Neither failure nor the absence of an error log proves zero billing.

Export evidence and retain original supplier files where applicable. Exports contain selected billing evidence, not provider secrets or request/response bodies. Free-text decision reasons are review history: never paste credentials or private prompts. Changed facts create a new collection snapshot; an old decision is not automatic proof that a new revision is resolved.

## Keep Modelink price maintenance separate

**AI Model Marketplace → Deployment price updates** uses Qiniu Modelink data and its own policy. Reconciliation sources read NewAPI or Sub2API billing evidence. Adding a source does not change the Modelink feed, enable price following or rewrite charges.

If a price or cache rule is wrong, preserve evidence, confirm the actual model and intended rate, then use deployment price management for future requests. Official execution conditions, supplier multipliers and quota rounding are separate explanations. See [pricing behavior](development/en/pricing.md) and [usage and logs](user-guide.md#8-read-usage-costs-and-logs).

## Evidence storage and maintenance

New collections store a lightweight summary with ordered, shared evidence blocks instead of copying all findings for every daily, weekly or monthly result. Source-scoped content hashes and gzip compression reuse identical content. Changes to amounts, statuses or original logs create new evidence. Small insertions usually affect nearby blocks; each block is limited to 64 findings or 4 MiB, and each result to 20000 findings and 256 MiB of uncompressed evidence. If NewAPI renumbers every log row, the preserved original display IDs change too, so those collections cannot be guaranteed to reuse earlier blocks.

The original inference ledger, run IDs, review history and export contents stay unchanged. Calendar periods still use their latest valid result. Historical results written in the new format keep lightweight summaries and shared references; references are not automatically deleted. Old inline runs remain readable. Missing, corrupt or oversized evidence fails with a storage error instead of appearing as a zero bill. The database checks per-block and total byte budgets before returning block bodies to the process.

Existing records are not rewritten automatically at startup. Back up the original `reconciliation_run` bodies and export hashes first. Upgrade every reader before using the bounded local command. Supply `XHUB_DATABASE_URL` through a secure environment, never command arguments or reports:

```sh
go run ./cmd/reconciliation-compact --limit=20
go run ./cmd/reconciliation-compact --limit=20 --execute --confirm-compatible-readers
```

The first command only previews; it does not create tables or write data. Each batch handles at most 100 runs. Pass the reported `next` as `--after` for the next batch, or use `--run-id` for one run. Each run is committed in its own transaction only after its public JSON SHA-256 matches. Failure preserves the last completed cursor, and retries do not duplicate evidence. Reports show canonical JSON sizes, referenced/new block sizes and hashes. Measure physical live-value storage separately with `pg_column_size`. The command does not run `VACUUM FULL`; lower live-data usage does not imply immediate database file shrinkage.

**Stop compact-format writers before downgrading.** Older binaries cannot directly read shared blocks. After stopping writers and retaining backups, expand all runs:

```sh
go run ./cmd/reconciliation-compact --restore --limit=20
go run ./cmd/reconciliation-compact --restore --limit=20 --execute --confirm-writers-stopped
```

Restoration also verifies each hash and retains shared blocks that other runs may reference. If new evidence contains numbers the old reader cannot represent exactly, such as integers above the JavaScript safe-integer range, restoration fails and rolls back instead of rounding to permit a downgrade. Keep a compatible version running, or use a verified original backup for the corresponding historical records.
