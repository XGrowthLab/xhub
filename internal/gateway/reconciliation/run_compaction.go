package reconciliation

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"

	"github.com/sunqirui1987/xhub/internal/store"
)

// RunStorageChange 是本地维护命令的有界容量报告；字节均为逻辑 JSON 大小，不代表磁盘文件立即缩小。
// EvidenceSHA256 基于公开 Run 的规范 JSON，迁移前后必须相等；不包含任何账单正文或访问凭据。
type RunStorageChange struct {
	RunID                    string `json:"run_id"`
	Format                   string `json:"format"`
	Changed                  bool   `json:"changed"`
	Executed                 bool   `json:"executed"`
	OriginalJSONBytes        int    `json:"original_json_bytes"`
	ResultJSONBytes          int    `json:"result_json_bytes"`
	ReferencedBlockJSONBytes int    `json:"referenced_block_json_bytes"`
	NewBlockJSONBytes        int    `json:"new_block_json_bytes"`
	BlockCount               int    `json:"block_count"`
	NewBlockCount            int    `json:"new_block_count"`
	EvidenceSHA256           string `json:"evidence_sha256"`
}

// RewriteRunStorage 供本地维护命令单条预览/执行压缩或还原；不注册 HTTP 路由，不扫描历史，不删除旧引用或共享块。
// execute=false 只读校验并估算；execute=true 以单 Run、来源锁和一个事务写入，公开 JSON 哈希不一致或审计失败全部回滚。
// 还原模式保留共享块供其他 Run 使用；降级前须停止新格式写入并还原所有目标 Run，旧二进制不能直接读压缩格式。
func (s *Service) RewriteRunStorage(ctx context.Context, key string, inline, execute bool) (RunStorageChange, error) {
	result := RunStorageChange{RunID: key, Format: "compact"}
	if inline {
		result.Format = "inline"
	}
	if key == "" || len(key) > 512 {
		return result, failure("invalid", 400)
	}
	err := s.Store.WithKVLock(ctx, "reconciliation-storage:"+key, func(tx Store) error {
		row, err := tx.GetKV(runKind, key)
		if errors.Is(err, sql.ErrNoRows) {
			return failure("not_found", 404)
		}
		if err != nil {
			return failure("storage", 500)
		}
		bound := *s
		bound.Store = tx
		run, err := bound.decodeStoredRun(ctx, row)
		if err != nil || run.ID != key || run.SourceID == "" {
			return failure("storage", 500)
		}
		return tx.WithKVLock(ctx, authLock(run.SourceID), func(locked Store) error {
			bound.Store = locked
			original, err := encode(row)
			if err != nil {
				return err
			}
			before, err := encode(run)
			if err != nil {
				return err
			}
			digest := sha256.Sum256([]byte(before))
			result.EvidenceSHA256 = hex.EncodeToString(digest[:])
			result.OriginalJSONBytes, result.ResultJSONBytes = len(original), len(original)
			_, compact := row["evidence_storage"]
			if compact != inline {
				return nil
			}
			result.Changed = true
			body := before
			var blocks []evidenceBlock
			if !inline {
				body, blocks, err = prepareStoredRun(run)
				if err != nil {
					return err
				}
				result.BlockCount = len(blocks)
				for _, block := range blocks {
					encoded, err := encode(block)
					if err != nil {
						return err
					}
					result.ReferencedBlockJSONBytes += len(encoded)
				}
				result.NewBlockJSONBytes, result.NewBlockCount, err = bound.evidenceGrowth(ctx, run.SourceID, blocks)
				if err != nil {
					return err
				}
			}
			result.ResultJSONBytes = len(body)
			if !execute {
				return nil
			}
			if _, _, err = bound.saveEvidenceBlocks(ctx, run.SourceID, blocks); err != nil {
				return err
			}
			if err = locked.PutKV(runKind, key, body); err != nil {
				return failure("storage", 500)
			}
			after, err := bound.GetRun(key)
			if err != nil {
				return err
			}
			verified, err := encode(after)
			if err != nil || verified != before {
				return failure("storage", 500)
			}
			if err = bound.audit(ctx, "run.storage", "reconciliation_run", key, map[string]any{"format": result.Format, "evidence_sha256": result.EvidenceSHA256, "original_json_bytes": result.OriginalJSONBytes, "result_json_bytes": result.ResultJSONBytes, "new_block_json_bytes": result.NewBlockJSONBytes}); err != nil {
				return err
			}
			result.Executed = true
			return nil
		})
	})
	if err != nil {
		result.Executed = false
	}
	return result, err
}

// evidenceGrowth 对一组准备好的块只读计算新增 JSON 字节和数量；缺失块作为待新增，已有块必须校验通过。
// 供维护预览调用；批量查询限定内容地址，不扫描其他来源、不修改引用计数或原始账本。
func (s *Service) evidenceGrowth(ctx context.Context, source string, blocks []evidenceBlock) (int, int, error) {
	if len(blocks) == 0 {
		return 0, 0, nil
	}
	reader, ok := s.Store.(store.KVBoundedBatchReader)
	if !ok {
		return 0, 0, failure("storage", 500)
	}
	keys := make([]string, len(blocks))
	budget := 0
	for i, block := range blocks {
		keys[i] = block.ID
		budget += 2*block.Bytes + 1024
	}
	rows, err := reader.GetKVsBounded(ctx, evidenceBlockKind, keys, 2*maxEvidenceBlockBytes+1024, budget)
	if err != nil {
		return 0, 0, failure("storage", 500)
	}
	size, count := 0, 0
	for _, block := range blocks {
		if row, found := rows[block.ID]; found {
			if _, _, err = decodeEvidenceBlock(row, block.ID, source); err != nil {
				return 0, 0, err
			}
			continue
		}
		body, err := encode(block)
		if err != nil {
			return 0, 0, err
		}
		size += len(body)
		count++
	}
	return size, count, nil
}
