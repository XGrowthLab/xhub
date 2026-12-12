package store

import (
	"bytes"
	"compress/zlib"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

// historyBlock 是同一隔离范围内可复用的完整历史项；JSON 只用于向 PostgreSQL 批量传输。
type historyBlock struct {
	Digest     string `json:"digest"`
	Payload    []byte `json:"payload"`
	Size       int    `json:"size"`
	Compressed bool   `json:"compressed"`
}

// initPackedHistoryColumns 在首次部署时为热表锁做非等待尝试，避免排队的 DDL 堵住正常请求。
// 参数是启动上下文和数据库；仅遇到锁冲突时短暂退避重试，其他错误直接返回。已建好字段的实例不请求排他锁。
func initPackedHistoryColumns(ctx context.Context, db *sql.DB) error {
	const ddl = `DO $$ BEGIN IF (SELECT count(*) FROM pg_attribute WHERE attrelid='kv'::regclass AND attname IN ('history_frame','history_raw_size','history_sha256') AND NOT attisdropped)<3 THEN
		   LOCK TABLE kv IN ACCESS EXCLUSIVE MODE NOWAIT;
		   ALTER TABLE kv ADD COLUMN IF NOT EXISTS history_frame BYTEA, ADD COLUMN IF NOT EXISTS history_raw_size INTEGER, ADD COLUMN IF NOT EXISTS history_sha256 BYTEA;
		 END IF; END $$`
	for attempt := 0; ; attempt++ {
		_, err := db.ExecContext(ctx, ddl)
		var pg *pgconn.PgError
		if !errors.As(err, &pg) || pg.Code != "55P03" || attempt >= 3 {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(45+attempt*40+rand.IntN(35)) * time.Millisecond):
		}
	}
}

// initHistoryTables 创建新格式的内容块和响应索引；调用方为 Store.Open，失败时不启动半成品存储。
// 初始化还为旧 kv 添加可空历史字段。已有库只修改目录元数据，已有字段的重启绕过热表 DDL。
func initHistoryTables(ctx context.Context, db *sql.DB) error {
	if err := initPackedHistoryColumns(ctx, db); err != nil {
		return fmt.Errorf("initialize packed history columns: %w", err)
	}
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS conversation_history_blocks (scope TEXT NOT NULL, digest TEXT NOT NULL, payload BYTEA NOT NULL, raw_size BIGINT NOT NULL CHECK(raw_size >= 0), compressed BOOLEAN NOT NULL, PRIMARY KEY(scope,digest))`,
		`CREATE TABLE IF NOT EXISTS conversation_history_manifests (id TEXT PRIMARY KEY, scope TEXT NOT NULL, digests JSONB NOT NULL)`,
	} {
		if _, err := db.ExecContext(ctx, q); err != nil {
			return fmt.Errorf("initialize conversation history storage: %w", err)
		}
	}
	return nil
}

// legacyHistoryScope 为旧记录构建独立作用域；参数是旧历史键，返回不可逆摘要。
// 迁移时无法从旧键恢复用户范围，因此不能把不同旧记录的内容合并到同一作用域。
func legacyHistoryScope(key string) string {
	sum := sha256.Sum256([]byte(key))
	return "legacy:" + hex.EncodeToString(sum[:])
}

// indexHistory 从完整历史得到有序摘要及唯一原文。数组顺序和重复引用保留，无效输入返回错误。
// 原文引用 json.RawMessage 自持的缓冲区，供同一次事务挑选缺失块；这里无需复制或压缩已存在的前文。
func indexHistory(value string) ([]string, map[string]json.RawMessage, error) {
	var items []json.RawMessage
	if err := json.Unmarshal([]byte(value), &items); err != nil || items == nil {
		return nil, nil, errors.New("conversation history must be a JSON array")
	}
	ids := make([]string, 0, len(items))
	unique := make(map[string]json.RawMessage, len(items))
	for _, item := range items {
		sum := sha256.Sum256(item)
		id := hex.EncodeToString(sum[:])
		ids = append(ids, id)
		unique[id] = item
	}
	return ids, unique, nil
}

// historyEncoder 仅用于当前事务的一组缺失块。压缩器复用工作区，各块始终有独立输出和压缩字典。
type historyEncoder struct {
	writer *zlib.Writer
}

// encode 将缺失的原文 item 及摘要 digest 编码为现有块格式，供 missingHistoryBlocks 保存。
// 小块或压缩收益为负时返回原文。失败时调用方终止本次事务，不会发布部分清单。
func (e *historyEncoder) encode(digest string, item json.RawMessage) (historyBlock, error) {
	block := historyBlock{Digest: digest, Payload: item, Size: len(item)}
	if len(item) < 256 {
		return block, nil
	}
	var out bytes.Buffer
	if e.writer == nil {
		zw, err := zlib.NewWriterLevel(&out, zlib.BestSpeed)
		if err != nil {
			return historyBlock{}, err
		}
		e.writer = zw
	} else {
		// 上一块可能仍被批量 INSERT 持有，只重置编码器，不能覆盖其输出切片。
		e.writer.Reset(&out)
	}
	if _, err := e.writer.Write(item); err != nil {
		return historyBlock{}, err
	}
	if err := e.writer.Close(); err != nil {
		return historyBlock{}, err
	}
	if out.Len() < len(item) {
		block.Payload = out.Bytes()
		block.Compressed = true
	}
	return block, nil
}

// missingHistoryBlocks 在写清单的事务内按可信 scope 找出缺失摘要，只编码这些块。数据库按一致顺序返回，
// 并发写入者同时发现缺失时，后续 INSERT 的唯一约束负责仲裁；查询或编码失败交由调用方回滚。
func missingHistoryBlocks(ctx context.Context, tx *sql.Tx, scope string, unique map[string]json.RawMessage) ([]historyBlock, error) {
	if len(unique) == 0 {
		return nil, nil
	}
	keys := make([]string, 0, len(unique))
	for key := range unique {
		keys = append(keys, key)
	}
	rows, err := tx.QueryContext(ctx, `SELECT k.digest FROM unnest($2::text[]) AS k(digest)
 WHERE NOT EXISTS (SELECT 1 FROM conversation_history_blocks b WHERE b.scope=$1 AND b.digest=k.digest)
 ORDER BY k.digest COLLATE "C"`, scope, keys)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var encoder historyEncoder
	var blocks []historyBlock
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			return nil, err
		}
		block, err := encoder.encode(id, unique[id])
		if err != nil {
			return nil, err
		}
		blocks = append(blocks, block)
	}
	return blocks, rows.Err()
}

// historyDecoder 与单次续聊读取同生命周期。每块独立解码，不能把解码状态留给其他请求。
type historyDecoder struct {
	reader io.ReadCloser
}

// decode 为 reconstructHistoryTx 读取存储行 b，返回校验过的原始 JSON 字节。
// 解压受声明长度约束，版本损坏、长度、摘要或结构不符时整个读取失败，不退回缺失历史。
func (d *historyDecoder) decode(b historyBlock) ([]byte, error) {
	if b.Size < 0 || int64(b.Size) == int64(^uint64(0)>>1) {
		return nil, errors.New("invalid history block size")
	}
	data := b.Payload
	if b.Compressed {
		src := bytes.NewReader(b.Payload)
		if d.reader == nil {
			r, err := zlib.NewReader(src)
			if err != nil {
				return nil, fmt.Errorf("invalid history compression: %w", err)
			}
			d.reader = r
		} else if err := d.reader.(zlib.Resetter).Reset(src, nil); err != nil {
			return nil, fmt.Errorf("invalid history compression: %w", err)
		}
		// 声明长度可能损坏，预分配至多 1 MiB。额外读取一个字节以区分恰好读完和超长。
		var out bytes.Buffer
		out.Grow(min(b.Size, 1<<20) + bytes.MinRead)
		_, err := out.ReadFrom(io.LimitReader(d.reader, int64(b.Size)+1))
		closeErr := d.reader.Close()
		if err != nil {
			return nil, err
		}
		if closeErr != nil {
			return nil, closeErr
		}
		data = out.Bytes()
	}
	if len(data) != b.Size {
		return nil, errors.New("history block length mismatch")
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != b.Digest {
		return nil, errors.New("history block digest mismatch")
	}
	if !json.Valid(data) {
		return nil, errors.New("invalid history block JSON")
	}
	return data, nil
}

// putHistoryTx 在调用方事务中写入块和索引；参数分别是作用域、响应键及完整历史。
// 所有块和索引同一事务发布，已有块只复用不覆盖；编码或数据库出错由调用方回滚。
func putHistoryTx(ctx context.Context, tx *sql.Tx, key, scope, value string, onlyNew bool) (bool, error) {
	// 调用方已持响应键事务锁。重复迁移直接返回，避免重新处理整段历史。
	if onlyNew {
		var present bool
		err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM conversation_history_manifests WHERE id=$1)`, key).Scan(&present)
		if err != nil {
			return false, err
		}
		if present {
			return false, nil
		}
	}
	ids, unique, err := indexHistory(value)
	if err != nil {
		return false, err
	}
	blocks, err := missingHistoryBlocks(ctx, tx, scope, unique)
	if err != nil {
		return false, err
	}
	if len(blocks) > 0 {
		payload, err := json.Marshal(blocks)
		if err != nil {
			return false, err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO conversation_history_blocks(scope,digest,payload,raw_size,compressed)
 SELECT $1, b->>'digest', decode(b->>'payload','base64'), (b->>'size')::bigint, (b->>'compressed')::boolean
 FROM jsonb_array_elements($2::jsonb) AS b ON CONFLICT(scope,digest) DO NOTHING`, scope, string(payload))
		if err != nil {
			return false, err
		}
	}
	manifest, err := json.Marshal(ids)
	if err != nil {
		return false, err
	}
	if onlyNew {
		res, err := tx.ExecContext(ctx, `INSERT INTO conversation_history_manifests(id,scope,digests) VALUES($1,$2,$3::jsonb) ON CONFLICT(id) DO NOTHING`, key, scope, string(manifest))
		if err != nil {
			return false, err
		}
		n, err := res.RowsAffected()
		return n == 1, err
	}
	_, err = tx.ExecContext(ctx, `WITH invalidated AS (DELETE FROM kv WHERE kind='conversation_state' AND id=$1 AND history_frame IS NOT NULL) INSERT INTO conversation_history_manifests(id,scope,digests) VALUES($1,$2,$3::jsonb) ON CONFLICT(id) DO UPDATE SET scope=EXCLUDED.scope,digests=EXCLUDED.digests`, key, scope, string(manifest))
	return err == nil, err
}

// lockHistoryKey 在事务内按响应键串行化迁移和新旧写入，避免并发切换时留下过期索引。
// 参数 tx 必须是正在执行的事务；锁随事务提交或回滚释放，数据库错误原样返回。
func lockHistoryKey(ctx context.Context, tx *sql.Tx, key string) error {
	_, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, key)
	return err
}

// WriteHistory 保存一份完整续聊历史；key 是身份隔离后的响应键，scope 是可信隔离范围。
// compact 由可信路由计划选择；切回旧写入时事务删除同键的新格式索引，避免重读过期副本。
func (s *Store) WriteHistory(ctx context.Context, key, scope, value string, compact bool) error {
	if s == nil || s.DB == nil {
		return errors.New("conversation storage unavailable")
	}
	if key == "" || scope == "" {
		return errors.New("conversation history scope required")
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = lockHistoryKey(ctx, tx, key); err != nil {
		return err
	}
	if compact {
		if _, err = putHistoryTx(ctx, tx, key, scope, value, false); err != nil {
			return err
		}
	} else {
		if _, err = tx.ExecContext(ctx, `DELETE FROM conversation_history_manifests WHERE id=$1`, key); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO kv(kind,id,body,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(kind,id) DO UPDATE SET body=EXCLUDED.body,history_frame=NULL,history_raw_size=NULL,history_sha256=NULL`, conversationKind, key, value, time.Now().UTC().Format(time.RFC3339)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ReadHistory 按响应键读取并验证新格式，未命中时读取旧 kv；scope 是调用链计算的可信范围。
// 所有索引及块在同一快照读取；缺块、损坏或范围不匹配返回错误，不退化成空历史或旧数据。
func (s *Store) ReadHistory(ctx context.Context, key, scope string) (string, error) {
	if s == nil || s.DB == nil {
		return "", errors.New("conversation storage unavailable")
	}
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var actual string
	var manifest []byte
	err = tx.QueryRowContext(ctx, `SELECT scope,digests FROM conversation_history_manifests WHERE id=$1`, key).Scan(&actual, &manifest)
	if errors.Is(err, sql.ErrNoRows) {
		return readConversationRow(ctx, tx.QueryRowContext(ctx, selectConversation, conversationKind, key), key)
	}
	if err != nil {
		return "", err
	}
	if actual != scope && actual != legacyHistoryScope(key) {
		return "", errors.New("conversation history scope mismatch")
	}
	var ids []string
	if err = json.Unmarshal(manifest, &ids); err != nil || ids == nil {
		return "", errors.New("invalid history manifest")
	}
	value, err := reconstructHistoryTx(ctx, tx, actual, ids)
	if err != nil {
		return "", err
	}
	if err = tx.Commit(); err != nil {
		return "", err
	}
	return value, nil
}

// reconstructHistoryTx 按索引批量读块并验证完整性；调用方事务保证快照一致。
// scope 和 ids 指向一个响应的有序内容；任一块缺失或校验失败时返回错误。
func reconstructHistoryTx(ctx context.Context, tx *sql.Tx, scope string, ids []string) (string, error) {
	decoded := make(map[string][]byte, len(ids))
	var decoder historyDecoder
	capacity := 2 + max(0, len(ids)-1)
	if len(ids) > 0 {
		rows, err := tx.QueryContext(ctx, `SELECT digest,payload,raw_size,compressed FROM conversation_history_blocks WHERE scope=$1 AND digest=ANY($2::text[])`, scope, ids)
		if err != nil {
			return "", err
		}
		defer rows.Close()
		for rows.Next() {
			var b historyBlock
			if err = rows.Scan(&b.Digest, &b.Payload, &b.Size, &b.Compressed); err != nil {
				return "", err
			}
			data, e := decoder.decode(b)
			if e != nil {
				return "", e
			}
			decoded[b.Digest] = data
			capacity += len(data)
		}
		if err = rows.Err(); err != nil {
			return "", err
		}
	}
	// 只按已验证的唯一块预分配，避免损坏的重复引用把首次分配放大。重复项仍按原顺序追加。
	var out strings.Builder
	out.Grow(capacity)
	out.WriteByte('[')
	for i, id := range ids {
		b, ok := decoded[id]
		if !ok {
			return "", errors.New("conversation history block missing")
		}
		if i > 0 {
			out.WriteByte(',')
		}
		out.Write(b)
	}
	out.WriteByte(']')
	return out.String(), nil
}

// MigrateLegacyHistories 迁移最多 limit 条旧历史；after 是上次返回的键，空串从头开始。
// 每条独立事务并锁定旧值，新格式已存在则跳过；保留全部旧副本，失败返回已完成进度及错误。
func (s *Store) MigrateLegacyHistories(ctx context.Context, after string, limit int) (string, int, error) {
	if s == nil || s.DB == nil {
		return after, 0, errors.New("conversation storage unavailable")
	}
	if limit < 1 || limit > 1000 {
		return after, 0, errors.New("migration limit must be between 1 and 1000")
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT k.id FROM kv k WHERE k.kind=$1 AND k.id LIKE 'session_route:v1:history:%' AND k.id>$2 AND k.history_frame IS NULL AND NOT EXISTS(SELECT 1 FROM conversation_history_manifests m WHERE m.id=k.id) ORDER BY k.id LIMIT $3`, conversationKind, after, limit)
	if err != nil {
		return after, 0, err
	}
	var keys []string
	for rows.Next() {
		var key string
		if err = rows.Scan(&key); err != nil {
			rows.Close()
			return after, 0, err
		}
		keys = append(keys, key)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return after, 0, err
	}
	done := 0
	for _, key := range keys {
		tx, e := s.DB.BeginTx(ctx, nil)
		if e != nil {
			return after, done, e
		}
		e = lockHistoryKey(ctx, tx, key)
		var value string
		if e == nil {
			e = tx.QueryRowContext(ctx, `SELECT body FROM kv WHERE kind=$1 AND id=$2 AND history_frame IS NULL FOR UPDATE`, conversationKind, key).Scan(&value)
		}
		var inserted bool
		if errors.Is(e, sql.ErrNoRows) {
			// 首次分页后网关可能已切换到分块格式，或另一维护事务已压缩原行。
			e = nil
		} else if e == nil {
			inserted, e = putHistoryTx(ctx, tx, key, legacyHistoryScope(key), value, true)
		}
		if e == nil && inserted {
			var ids []string
			var manifest []byte
			e = tx.QueryRowContext(ctx, `SELECT digests FROM conversation_history_manifests WHERE id=$1`, key).Scan(&manifest)
			if e == nil {
				e = json.Unmarshal(manifest, &ids)
			}
			var restored string
			if e == nil {
				restored, e = reconstructHistoryTx(ctx, tx, legacyHistoryScope(key), ids)
			}
			if e == nil {
				var before, after bytes.Buffer
				e = json.Compact(&before, []byte(value))
				if e == nil {
					e = json.Compact(&after, []byte(restored))
				}
				if e == nil && !bytes.Equal(before.Bytes(), after.Bytes()) {
					e = errors.New("migrated history mismatch")
				}
			}
		}
		if e == nil {
			e = tx.Commit()
		} else {
			tx.Rollback()
		}
		if e != nil {
			return after, done, e
		}
		if inserted {
			done++
		}
		after = key
	}
	return after, done, nil
}
