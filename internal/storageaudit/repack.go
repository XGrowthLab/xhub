package storageaudit

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"
	"github.com/sunqirui1987/xhub/internal/historypack"
)

// 只在离线维护进程中按需创建单线程编码器。线上读写与首次打包沿用原编码策略和版本。
var repackEncoder = sync.OnceValues(func() (*zstd.Encoder, error) {
	return zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedBetterCompression), zstd.WithEncoderConcurrency(1))
})

// repackFrame 只在当前批次保留较小的新帧和旧版本指纹，不缓存整批原文。
// 写入时比对旧帧字节摘要和原文摘要，避免覆盖同一键上并发产生的另一版本。
type repackFrame struct {
	candidate
	created          string
	digest, previous [sha256.Size]byte
	frame            []byte
}

// prepareRepack 在 tx 的当前快照中读取候选 c，核对版本、原长、原文摘要和可选的备份摘要 expected。
// 由试算和执行共用，更新 p 的批次计数。返回已验证且有收益的帧，无收益或不适用时返回 nil。
// 不获取响应键锁也不写数据库，ctx 取消或内容损坏时中止批次。
func prepareRepack(ctx context.Context, tx *sql.Tx, c candidate, p *Plan, expected *[sha256.Size]byte) (*repackFrame, error) {
	var created, marker string
	var previous, digest []byte
	// 初筛和读取之间可能发生正常网关改写，读取时再次约束版本和大小，防止载入超出预算的替代行。
	err := tx.QueryRowContext(ctx, `SELECT created_at,
		CASE WHEN octet_length(body)<=128 THEN body ELSE '' END,
		CASE WHEN octet_length(history_frame)::bigint <= history_raw_size::bigint+128 THEN history_frame END,
		CASE WHEN octet_length(history_sha256)=32 THEN history_sha256 END FROM kv
		WHERE kind='conversation_state' AND id=$1 AND history_raw_size=$2 AND history_frame IS NOT NULL
		AND created_at < $3 AND created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
		AND pg_column_size(history_frame)=$4`,
		c.key, c.raw, p.Before.UTC().Format(time.RFC3339), c.stored).Scan(&created, &marker, &previous, &digest)
	if errors.Is(err, sql.ErrNoRows) {
		p.Changed++
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	p.Read += c.raw
	raw, err := historypack.Decode(ctx, marker, previous, c.raw, digest)
	if err != nil {
		return nil, err
	}
	if expected != nil && !bytes.Equal(expected[:], digest) {
		p.Unbacked++
		return nil, nil
	}
	if !json.Valid(raw) || !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("[")) {
		p.Malformed++
		return nil, nil
	}
	e, err := repackEncoder()
	if err != nil {
		return nil, err
	}
	frame := e.EncodeAll(raw, nil)
	// 对已压缩列仍保留最小收益余量，避免为几个字节制造整行 WAL 和旧版本。
	if int64(len(frame))+max(p.Reserve, int64(64)) >= c.stored || len(frame) >= len(previous) || int64(len(frame)) >= c.raw {
		p.Kept++
		return nil, nil
	}
	check, err := historypack.Decode(ctx, marker, frame, c.raw, digest)
	if err != nil || !bytes.Equal(check, raw) {
		return nil, errors.New("history recompression verification failed")
	}
	next := &repackFrame{candidate: c, created: created, digest: [sha256.Size]byte(digest), previous: sha256.Sum256(previous), frame: frame}
	if p.Mode == "repack-plan" {
		next.record(p)
	}
	return next, nil
}

// record 把已验证的新帧计入 p。只读试算在编码后调用，写入批次在数据库回读一致后调用。
// 收益按旧帧物理列大小减去新帧及预留量估算，不包含可复用空间或文件系统回收。
func (next repackFrame) record(p *Plan) {
	size := int64(len(next.frame))
	total := size + max(p.Reserve, int64(64))
	p.Selected++
	p.Frame += size
	p.Candidate += total
	p.Savings += next.stored - total
}

// applyRepack 供有备份清单的写入批次在 tx 内提交 next。按网关相同顺序锁定响应键，
// 再比对原版本与分块历史归属；并发改写只更新 p 的跳过数。ctx 取消或回读异常时返回错误，由上层回滚整批。
func applyRepack(ctx context.Context, tx *sql.Tx, next repackFrame, p *Plan) error {
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", next.key); err != nil {
		return err
	}
	const match = ` WHERE kind='conversation_state' AND id=$1 AND created_at=$2 AND body=$3
		AND history_raw_size=$4 AND history_sha256=$5 AND sha256(history_frame)=$6
		AND NOT EXISTS (SELECT 1 FROM conversation_history_manifests WHERE id=$1)`
	res, err := tx.ExecContext(ctx, "UPDATE kv SET history_frame=$7"+match, next.key, next.created, historypack.Marker, next.raw, next.digest[:], next.previous[:], next.frame)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		p.Changed++
		return nil
	}
	// 使用下一条语句确认 AFTER 触发器执行完毕后的精确帧摘要、原始摘要和版本，不依赖 UPDATE RETURNING。
	written := sha256.Sum256(next.frame)
	var same bool
	if err = tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM kv"+match+")", next.key, next.created, historypack.Marker, next.raw, next.digest[:], written[:]).Scan(&same); err != nil {
		return err
	}
	if !same || n != 1 {
		return errors.New("repacked history readback failed")
	}
	next.record(p)
	return nil
}
