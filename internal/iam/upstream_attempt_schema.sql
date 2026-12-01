-- 出站前写入结果未知标记；终态与 usage_events 在同一事务确认，不改变资金表或原始费用。
CREATE TABLE IF NOT EXISTS upstream_attempts (
 id TEXT PRIMARY KEY,
 request_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK (ordinal > 0),
 supplier TEXT NOT NULL,
 started_at TIMESTAMPTZ NOT NULL,
 finalized BOOLEAN NOT NULL DEFAULT FALSE,
 snapshot JSONB NOT NULL,
 UNIQUE (request_id, ordinal)
);
CREATE INDEX IF NOT EXISTS upstream_attempt_supplier_time ON upstream_attempts(supplier, started_at);
