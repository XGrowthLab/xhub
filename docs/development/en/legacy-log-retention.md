# Cleanup of legacy request log bodies

Older gateway versions could store the request body, response body, and proxy request together in `request_logs`. After the introduction of personal capture settings, new bodies use `request_log_captures`, where each row carries its own expiry. Changing the global retention setting affects future captures.

## Identify the source of disk use

Use PostgreSQL's `pg_total_relation_size` to measure large relations, including their indexes and TOAST storage. Check WAL, the durable billing spool, container logs, object storage and backup retention separately. Continuation history can live in the legacy `kv` table or the newer history tables. Deleting legacy request bodies leaves continuation history intact. An ordinary vacuum makes space reusable within PostgreSQL. Preallocated files may retain their size, and backup copies follow the existing rotation policy.

## Check the expiry of captured bodies

Set `XHUB_DATABASE_URL` to the PostgreSQL schema to inspect. Run this read-only check off peak.

```sh
go run ./cmd/storage-report retention
```

The command scans metadata in `request_log_captures` and the global counter in one snapshot. It groups personal opt-ins (`personal`) separately from administrator captures (`global`). It returns no user, request ID or body. This scan runs independently of the regular `snapshot`. It creates no tables and changes no limits or expiry dates. Each SQL statement has a 15-second timeout with up to 750 ms of lock wait. A timeout or read error leaves the backlog unknown.

| Question | Fields to check |
| --- | --- |
| How much is stored? | Check `records` and `logical_bytes`. Compare the sum of the two byte totals with `all_sources_counter_bytes`. A missing counter appears as `null`. Investigate writes and cleanup if totals disagree. |
| What has expired but awaits removal? | `expired` and `expired_logical_bytes` include rows expiring exactly at the observation time. Check again after the gateway clears a batch. |
| What has been stored for more than 30 days? | `stored_over_30_days` counts rows older than 720 hours. A 31-day-old row with a 45-day term can still be valid. |
| Which rows have a longer term? | `term_over_30_days` counts rows whose expiry is more than 720 hours after creation. This includes fresh rows with a 45-day term. |
| Do any timestamps need investigation? | `invalid_times` counts future creation times and expiries at or before creation. |

Categories can overlap. Logical bytes use recorded capture sizes. Check `snapshot` for physical table sizes. Legacy embedded copies, continuation history, archives and backups have separate lifecycles and are outside this report.

## Preview and run in batches

Set `XHUB_DATABASE_URL` to a read-only connection for an existing, upgraded PostgreSQL database. Set `RETENTION_CUTOFF` to a fixed RFC 3339 timestamp at least 30 days in the past. Test against an isolated instance or a restored backup. The command runs independently of the gateway and creates no tables or indexes.

```sh
go run ./cmd/log-body-retention --before="$RETENTION_CUTOFF" --limit=100
```

Each batch returns a JSON record with scanned rows, eligible rows, committed changes, uncompressed bytes in the three legacy body columns, diagnostic rows requiring review, and a cursor. The uncompressed byte count estimates logical data volume. Pass `next` as the next `--after` value and continue until `done` is true, including pages with zero matches. A subsequent pass starting from zero can find late writes with old timestamps.

To apply the reviewed boundary, use a connection with update permissions, start from zero, keep the same cutoff, and pass `--execute`. A batch checks at most 500 usage events in a short transaction. If a connection, lock, or update fails, retry from the same cursor. For large databases, apply in stages and observe billing write latency and WAL growth.

## Data affected

Cleanup applies to requests at or before the cutoff that lack a modern capture status. It clears the three legacy body columns and marks the body expired. Legacy raw errors become bounded summaries. If the sole copy is inside recognized upstream diagnostics, the tool summarizes the embedded error and keeps the prior capture status. Other diagnostic attributes, billing, usage, continuation history and modern captures are preserved. Old diagnostic payloads over 64 KiB or in unrecognized formats are kept and counted under `unchanged_diagnostics` for separate review. Command output contains no bodies, account identifiers or connection details.

## Lossless storage for complete diagnostics

The maintenance command pages by `usage_events.id` and considers complete upstream diagnostics in the selected window. The default minimum original size is 16 KiB. It preserves original bytes, length and SHA-256 across Chat, Messages, Responses and explicit bypass traffic. Error-message search, scoped detail reads, cross-account audit, capture expiration and subsequent asynchronous updates retain their existing behavior.

```sh
go run ./cmd/diagnostic-pack plan --before="$CUTOFF" --rows=50
go run ./cmd/diagnostic-pack pack --execute --before="$CUTOFF" --rows=50 --backup-manifest="$VERIFIED_MANIFEST"
go run ./cmd/diagnostic-pack restore --execute --before="$CUTOFF" --rows=50
```

Deploy compatible readers to all serving instances and rehearse in isolation. Establish a temporary encrypted recovery point for the production batch. A diagnostic manifest contains the SHA-256 of the request ID and the SHA-256 of the original UTF-8 diagnostic, separated by a space and sorted by the first digest. Resume a committed batch with `--cursor` set to its `next_cursor` and stop when `has_more=false`. The cursor binds the database, schema, mode, cutoff, record bounds and manifest. To start a separate inclusive range use `--from-event` and `--through`. Defaults are 16 MiB per batch and 8 MiB per record. Oversized records are counted separately. Keep the cutoff second and size limits fixed. Conversion verifies the value read back from PostgreSQL and reports measured field sizes in `selected_stored_before` and `selected_stored_after`. Start restoration with a fresh cursor and expand packed diagnostics before downgrading readers.

For a damaged frame, authenticate and decrypt the temporary backup on the trusted host. Pipe one exact original diagnostic to `diagnostic-pack recover --execute --event=… --backup-manifest=…`. It locks the current row and checks its version header, request identity and independent manifest. Conflicting metadata leaves the current record available for review.

Planning supports a read-only connection. Pack, restore and recover require write access. With a backup manifest, review `changed_or_unbacked` before proceeding. Plan and pack count malformed existing headers in `malformed_packed`. Restore reports the affected event ID. Recovery rejects a mismatched manifest or original digest. It returns `recovered=false` when the current version no longer matches or the row is absent.
