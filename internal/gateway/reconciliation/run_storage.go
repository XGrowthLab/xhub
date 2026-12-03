package reconciliation

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"

	"github.com/sunqirui1987/xhub/internal/store"
)

const (
	evidenceBlockKind        = "reconciliation_evidence_block"
	evidenceStorageVersion   = 1
	maxEvidenceBlockFindings = 64
	maxEvidenceBlockBytes    = 4 << 20
	maxEvidenceRunBytes      = 256 << 20
	maxEvidenceFindings      = 2 * maxRecords
)

// evidenceManifest 将完整明细替换为有序、不可变的共享块引用；总条数和总字节均用于读取完整性校验。
// 只存在于内部 KV，不进入 Run HTTP/导出协议；块哈希绑定来源，不能跨账号引用相同正文。
type evidenceManifest struct {
	Version int      `json:"version"`
	Count   int      `json:"count"`
	Bytes   int      `json:"bytes"`
	Blocks  []string `json:"blocks"`
}

// evidenceBlock 保存一个压缩明细块，元数据帮助拒绝损坏和解压炸弹；Data 是 gzip 的标准 Base64。
// ID 为来源与未压缩正文的 SHA-256；压缩参数变化不会改变证据身份，不包含授权令牌。
type evidenceBlock struct {
	ID       string `json:"id"`
	Version  int    `json:"version"`
	SourceID string `json:"source_id"`
	Count    int    `json:"count"`
	Bytes    int    `json:"bytes"`
	Data     string `json:"data"`
}

// storedRun 保留索引所需的原始顶层摘要，使用私有 manifest 代替 Findings 全文。
// SQL 摘要投影仍能直接读取原字段；旧的内联 Run 无需迁移即可继续读取。
type storedRun struct {
	Run
	Format   string            `json:"evidence_format"`
	Evidence *evidenceManifest `json:"evidence_storage"`
}

// evidenceID 根据来源和原始 JSON 计算内容地址；保存及读取共用，真实金额、状态或顺序变化必然改变块身份。
// 输入不会被修改；来源 ID 以长度明确的 JSON 数组编码，避免分隔符碰撞。
func evidenceID(source string, body []byte) string {
	prefix, _ := json.Marshal([]string{"reconciliation-evidence-v1", source})
	h := sha256.New()
	h.Write(prefix)
	h.Write(body)
	return hex.EncodeToString(h.Sum(nil))
}

// makeEvidenceBlock 压缩一段有序 Findings JSON 并生成来源隔离的内容地址，供 prepareStoredRun 使用。
// 参数必须满足单块条数及字节上限；编码或压缩失败返回稳定存储错误，不产生数据库副作用。
func makeEvidenceBlock(source string, body []byte, count int) (evidenceBlock, error) {
	if source == "" || count < 1 || count > maxEvidenceBlockFindings || len(body) > maxEvidenceBlockBytes {
		return evidenceBlock{}, failure("storage", 500)
	}
	var compressed bytes.Buffer
	w := gzip.NewWriter(&compressed)
	if _, err := w.Write(body); err != nil {
		return evidenceBlock{}, failure("storage", 500)
	}
	if err := w.Close(); err != nil {
		return evidenceBlock{}, failure("storage", 500)
	}
	return evidenceBlock{ID: evidenceID(source, body), Version: evidenceStorageVersion, SourceID: source, Count: count, Bytes: len(body), Data: base64.StdEncoding.EncodeToString(compressed.Bytes())}, nil
}

// prepareStoredRun 把有序明细划为内容边界块，返回轻量 Run JSON 和去重前的有序块，不访问数据库。
// 约每 32 条由当前 Finding 内容哈希触发边界；插入只影响下一内容边界以前的块，原明细顺序与金额字符串不变。
// 最多 64 条或 4 MiB 强制截断以限制解压开销；极端连续没有内容边界时复用率降低，但证据不会被丢弃。
func prepareStoredRun(run Run) (string, []evidenceBlock, error) {
	if run.SourceID == "" || len(run.Findings) > maxEvidenceFindings {
		return "", nil, failure("storage", 500)
	}
	manifest := &evidenceManifest{Version: evidenceStorageVersion, Count: len(run.Findings), Blocks: []string{}}
	blocks := []evidenceBlock{}
	seen := map[string]bool{}
	chunk := bytes.NewBufferString("[")
	count := 0
	// flush 只在非空块边界调用；重复整块意味着损坏/重复明细，不能生成含重复引用的 manifest。
	flush := func() error {
		if count == 0 {
			return nil
		}
		chunk.WriteByte(']')
		block, err := makeEvidenceBlock(run.SourceID, chunk.Bytes(), count)
		if err != nil || seen[block.ID] {
			return failure("storage", 500)
		}
		seen[block.ID] = true
		manifest.Bytes += block.Bytes
		if manifest.Bytes > maxEvidenceRunBytes {
			return failure("storage", 500)
		}
		manifest.Blocks = append(manifest.Blocks, block.ID)
		blocks = append(blocks, block)
		chunk.Reset()
		chunk.WriteByte('[')
		count = 0
		return nil
	}
	for _, finding := range run.Findings {
		body, err := json.Marshal(finding)
		if err != nil || len(body)+2 > maxEvidenceBlockBytes {
			return "", nil, failure("storage", 500)
		}
		if count > 0 && chunk.Len()+len(body)+2 > maxEvidenceBlockBytes {
			if err = flush(); err != nil {
				return "", nil, err
			}
		}
		if count > 0 {
			chunk.WriteByte(',')
		}
		chunk.Write(body)
		count++
		fingerprint := sha256.Sum256(body)
		if fingerprint[len(fingerprint)-1]&31 == 0 || count == maxEvidenceBlockFindings {
			if err = flush(); err != nil {
				return "", nil, err
			}
		}
	}
	if err := flush(); err != nil {
		return "", nil, err
	}
	run.Findings = nil
	body, err := encode(storedRun{Run: run, Format: "gzip-blocks-v1", Evidence: manifest})
	return body, blocks, err
}

// decodeEvidenceBlock 验证块元数据、压缩长度、解压上限、条数和内容哈希后恢复明细，供详情与写前复用验证。
// 输入来自数据库而非客户端；仍拒绝丢字段、跨来源、额外 gzip 流及尾随 JSON，失败绝不返回部分记录。
func decodeEvidenceBlock(row map[string]any, key, source string) ([]Finding, []byte, error) {
	var block evidenceBlock
	if decode(row, &block) != nil || block.ID != key || block.SourceID != source || block.Version != evidenceStorageVersion || block.Count < 1 || block.Count > maxEvidenceBlockFindings || block.Bytes < 2 || block.Bytes > maxEvidenceBlockBytes || len(block.Data) > base64.StdEncoding.EncodedLen(maxEvidenceBlockBytes+65536) {
		return nil, nil, failure("storage", 500)
	}
	compressed, err := base64.StdEncoding.DecodeString(block.Data)
	if err != nil {
		return nil, nil, failure("storage", 500)
	}
	input := bytes.NewReader(compressed)
	r, err := gzip.NewReader(input)
	if err != nil {
		return nil, nil, failure("storage", 500)
	}
	r.Multistream(false)
	body, readErr := io.ReadAll(io.LimitReader(r, int64(block.Bytes)+1))
	closeErr := r.Close()
	if readErr != nil || closeErr != nil || input.Len() != 0 || len(body) != block.Bytes || evidenceID(source, body) != key {
		return nil, nil, failure("storage", 500)
	}
	var findings []Finding
	d := json.NewDecoder(bytes.NewReader(body))
	d.UseNumber()
	if d.Decode(&findings) != nil || d.Decode(new(any)) != io.EOF || len(findings) != block.Count {
		return nil, nil, failure("storage", 500)
	}
	return findings, body, nil
}

// decodeStoredRun 兼容内联旧 Run，并在一个有界批量读取中重建新格式明细；公开 Run 不暴露存储格式。
// manifest 缺失、重复引用、未知版本、丢块及累计上限异常均为 500，不能把损坏证据显示为零费用。
func (s *Service) decodeStoredRun(ctx context.Context, row map[string]any) (Run, error) {
	var saved storedRun
	if err := decode(row, &saved); err != nil {
		return Run{}, err
	}
	if _, present := row["evidence_storage"]; !present {
		if saved.Format != "" || (len(saved.Findings) == 0 && (saved.RecordCount > 0 || saved.MatchedCount > 0)) {
			return Run{}, failure("storage", 500)
		}
		return saved.Run, nil
	}
	m := saved.Evidence
	if _, inline := row["findings"]; inline || saved.Format != "gzip-blocks-v1" || m == nil || m.Version != evidenceStorageVersion || saved.SourceID == "" || m.Count < 0 || m.Count > maxEvidenceFindings || m.Bytes < 0 || m.Bytes > maxEvidenceRunBytes || len(m.Blocks) > m.Count || (m.Count == 0 && (m.Bytes != 0 || len(m.Blocks) != 0)) || (m.Count > 0 && (m.Bytes == 0 || len(m.Blocks) == 0)) {
		return Run{}, failure("storage", 500)
	}
	seen := map[string]bool{}
	for _, key := range m.Blocks {
		decoded, err := hex.DecodeString(key)
		if err != nil || len(decoded) != sha256.Size || key != hex.EncodeToString(decoded) || seen[key] {
			return Run{}, failure("storage", 500)
		}
		seen[key] = true
	}
	if m.Count == 0 {
		return saved.Run, nil
	}
	reader, ok := s.Store.(store.KVBoundedBatchReader)
	if !ok {
		return Run{}, failure("storage", 500)
	}
	rows, err := reader.GetKVsBounded(ctx, evidenceBlockKind, m.Blocks, 2*maxEvidenceBlockBytes+1024, 2*m.Bytes+1024*len(m.Blocks))
	if err != nil || len(rows) != len(m.Blocks) {
		return Run{}, failure("storage", 500)
	}
	saved.Findings = make([]Finding, 0, m.Count)
	bytesRead := 0
	for _, key := range m.Blocks {
		findings, raw, err := decodeEvidenceBlock(rows[key], key, saved.SourceID)
		if err != nil {
			return Run{}, err
		}
		bytesRead += len(raw)
		if bytesRead > m.Bytes || len(saved.Findings)+len(findings) > m.Count {
			return Run{}, failure("storage", 500)
		}
		saved.Findings = append(saved.Findings, findings...)
	}
	if bytesRead != m.Bytes || len(saved.Findings) != m.Count {
		return Run{}, failure("storage", 500)
	}
	return saved.Run, nil
}

// saveEvidenceBlocks 在调用方来源事务里幂等新增内容块；相同内容只写一次，已有块必须通过完整性验证。
// 返回本事务新增块的 JSON 字节数及数量，供迁移报告使用；失败由外层事务撤销所有块和 Run，不留孤块。
func (s *Service) saveEvidenceBlocks(ctx context.Context, source string, blocks []evidenceBlock) (int, int, error) {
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
	existing, err := reader.GetKVsBounded(ctx, evidenceBlockKind, keys, 2*maxEvidenceBlockBytes+1024, budget)
	if err != nil {
		return 0, 0, failure("storage", 500)
	}
	newBytes, newCount := 0, 0
	for _, block := range blocks {
		if row, found := existing[block.ID]; found {
			if _, _, err = decodeEvidenceBlock(row, block.ID, source); err != nil {
				return 0, 0, err
			}
			continue
		}
		body, err := encode(block)
		if err != nil {
			return 0, 0, err
		}
		created, err := s.Store.CreateKVIfAbsent(ctx, evidenceBlockKind, block.ID, body)
		if err != nil {
			return 0, 0, failure("storage", 500)
		}
		if !created {
			// 正常路径已持来源锁；额外验证防止独立维护进程竞争时复用损坏值。
			row, err := s.Store.GetKV(evidenceBlockKind, block.ID)
			if err != nil {
				return 0, 0, failure("storage", 500)
			}
			if _, _, err = decodeEvidenceBlock(row, block.ID, source); err != nil {
				return 0, 0, err
			}
			continue
		}
		newBytes += len(body)
		newCount++
	}
	return newBytes, newCount, nil
}
