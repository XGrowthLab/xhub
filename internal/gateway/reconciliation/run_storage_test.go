package reconciliation

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

// compactFixture 构造有序、含精确金额与 Sub2API 客户端前缀的隔离明细；调用方指定条数，无外部数据和清理副作用。
func compactFixture(count int) Run {
	run := Run{ID: "compact-run", SourceID: "compact-source", CreatedAt: "2026-12-03T01:00:00Z", From: "2026-12-01T00:00:00Z", To: "2026-12-02T00:00:00Z", RecordCount: count, Totals: Totals{XHubUSD: "0.132946023219999999974", SupplierUSD: "0.1329460232", DifferenceUSD: "-0.000000000019999999974"}}
	run.Source = fixtureSource()
	run.Source.ID = run.SourceID
	for i := range count {
		run.Findings = append(run.Findings, Finding{ID: fmt.Sprintf("finding-%05d", i), RequestID: fmt.Sprintf("client:request-%05d", i), Model: "fixture-chat", Status: "amounts_equal", Difference: "0", SupplierAmount: "0.000000000001", XHubAmount: "0.000000000001", SupplierRecord: map[string]any{"id": json.Number(fmt.Sprint(i + 1)), "request_id": fmt.Sprintf("client:request-%05d", i), "quota": json.Number("9007199254740993"), "pricing": strings.Repeat("shared pricing reference;", 8)}})
	}
	return run
}

// saveCompactFixture 把夹具按新格式写入独立内存，返回服务及存储；后续损坏测试可安全修改自己的副本。
func saveCompactFixture(t *testing.T, run Run) (*Service, memoryStore) {
	t.Helper()
	memory := memoryStore{}
	svc := &Service{Store: memory}
	body, blocks, err := prepareStoredRun(run)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = svc.saveEvidenceBlocks(t.Context(), run.SourceID, blocks); err != nil {
		t.Fatal(err)
	}
	if err = memory.PutKV(runKind, run.ID, body); err != nil {
		t.Fatal(err)
	}
	return svc, memory
}

// TestCompactRunRoundTrip 验证空明细、单条及跨块数据无损恢复，原顺序、精确金额和请求前缀保留；内存夹具自动释放。
func TestCompactRunRoundTrip(t *testing.T) {
	for _, count := range []int{0, 1, 130} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			run := compactFixture(count)
			svc, memory := saveCompactFixture(t, run)
			got, err := svc.GetRun(run.ID)
			wantJSON, _ := encode(run)
			gotJSON, _ := encode(got)
			if err != nil || gotJSON != wantJSON {
				t.Fatalf("压缩存取改变公开账单: err=%v", err)
			}
			row, _ := memory.GetKV(runKind, run.ID)
			if _, has := row["findings"]; has || row["evidence_storage"] == nil {
				t.Fatal("新 Run 仍然复制完整明细")
			}
			if count > 0 && !strings.HasPrefix(got.Findings[0].RequestID, "client:") {
				t.Fatal("Sub2API 客户端标记丢失")
			}
		})
	}
}

// TestCompactRunIncrementalReuse 验证大型结果中插入/追加少量明细仍复用绝大多数旧块，金额变化和来源变化不能误复用。
// 同时记录块数与实际压缩 JSON 大小供容量评估；只使用合成数据，无数据库清理需求。
func TestCompactRunIncrementalReuse(t *testing.T) {
	run := compactFixture(2048)
	_, before, err := prepareStoredRun(run)
	if err != nil {
		t.Fatal(err)
	}
	old := map[string]bool{}
	oldSize := 0
	for _, block := range before {
		old[block.ID] = true
		b, _ := encode(block)
		oldSize += len(b)
	}
	modified := run
	modified.Findings = append([]Finding{}, run.Findings[:17]...)
	extra := compactFixture(1).Findings[0]
	extra.ID, extra.RequestID = "inserted", "client:inserted"
	modified.Findings = append(modified.Findings, extra)
	modified.Findings = append(modified.Findings, run.Findings[17:]...)
	extra.ID, extra.RequestID = "appended", "client:appended"
	modified.Findings = append(modified.Findings, extra)
	_, after, err := prepareStoredRun(modified)
	if err != nil {
		t.Fatal(err)
	}
	reused, newSize := 0, 0
	for _, block := range after {
		if old[block.ID] {
			reused++
		} else {
			b, _ := encode(block)
			newSize += len(b)
		}
	}
	if reused*10 < len(before)*9 || newSize*5 > oldSize {
		t.Fatalf("少量插入导致全量重写: 旧%d 新%d 复用%d 新字节%d 旧字节%d", len(before), len(after), reused, newSize, oldSize)
	}
	t.Logf("2048条明细: %d块/%dB；插入与追加2条: 复用%d块，新增%dB", len(before), oldSize, reused, newSize)
	svc, _ := saveCompactFixture(t, modified)
	got, err := svc.GetRun(run.ID)
	if err != nil || got.Findings[17].ID != "inserted" || got.Findings[len(got.Findings)-1].ID != "appended" {
		t.Fatal("分块改变证据顺序", err)
	}
	changed := run
	changed.Findings = append([]Finding{}, run.Findings...)
	changed.Findings[17].Difference = "0.001"
	changed.Findings[17].Status = "difference"
	_, different, err := prepareStoredRun(changed)
	if err != nil {
		t.Fatal(err)
	}
	allReused := true
	for _, block := range different {
		allReused = allReused && old[block.ID]
	}
	if allReused {
		t.Fatal("真实金额/状态变化被当成旧块")
	}
	other := run
	other.SourceID = "another-account"
	_, isolated, err := prepareStoredRun(other)
	if err != nil {
		t.Fatal(err)
	}
	for _, block := range isolated {
		if old[block.ID] {
			t.Fatal("证据跨来源复用")
		}
	}
}

// TestCompactNewAPIDisplaySequence 保留 NewAPI 非稳定展示序号，验证序号整体变化会产生新证据而非篡改历史以提升复用率。
// 请求 ID 与 Sub2API 前缀仍保持原样；这个上游行为是增量复用的明确边界，内存数据无需清理。
func TestCompactNewAPIDisplaySequence(t *testing.T) {
	run := compactFixture(130)
	_, before, _ := prepareStoredRun(run)
	old := map[string]bool{}
	for _, block := range before {
		old[block.ID] = true
	}
	for i := range run.Findings {
		run.Findings[i].SupplierRecord["id"] = json.Number(fmt.Sprint(i + 11))
	}
	_, after, err := prepareStoredRun(run)
	if err != nil {
		t.Fatal(err)
	}
	for _, block := range after {
		if old[block.ID] {
			t.Fatal("展示序号变化后的正文被错误复用")
		}
	}
	svc, _ := saveCompactFixture(t, run)
	got, err := svc.GetRun(run.ID)
	if err != nil || textValue(got.Findings[0].SupplierRecord["id"]) != "11" || got.Findings[0].RequestID != "client:request-00000" {
		t.Fatal("存储优化改写了上游证据", err)
	}
}

// TestCompactRunCorruption 覆盖 manifest、缺块、压缩损坏和解压上限；任何异常必须返回 500 而不是部分明细或空账单。
// 每个分支重新创建独立内存副本，错误注入不会污染其他测试及真实数据。
func TestCompactRunCorruption(t *testing.T) {
	cases := map[string]func(map[string]any, map[string]any, memoryStore){
		"missing_manifest":    func(r, _ map[string]any, _ memoryStore) { delete(r, "evidence_storage") },
		"missing_format":      func(r, _ map[string]any, _ memoryStore) { delete(r, "evidence_format") },
		"null_manifest":       func(r, _ map[string]any, _ memoryStore) { r["evidence_storage"] = nil },
		"unknown_version":     func(r, _ map[string]any, _ memoryStore) { r["evidence_storage"].(map[string]any)["version"] = 99 },
		"inline_and_manifest": func(r, _ map[string]any, _ memoryStore) { r["findings"] = []any{} },
		"negative_count":      func(r, _ map[string]any, _ memoryStore) { r["evidence_storage"].(map[string]any)["count"] = -1 },
		"count_mismatch":      func(r, _ map[string]any, _ memoryStore) { r["evidence_storage"].(map[string]any)["count"] = 131 },
		"byte_mismatch":       func(r, _ map[string]any, _ memoryStore) { r["evidence_storage"].(map[string]any)["bytes"] = 1 },
		"total_byte_limit": func(r, _ map[string]any, _ memoryStore) {
			r["evidence_storage"].(map[string]any)["bytes"] = maxEvidenceRunBytes + 1
		},
		"duplicate_reference": func(r, _ map[string]any, _ memoryStore) {
			m := r["evidence_storage"].(map[string]any)
			refs := m["blocks"].([]any)
			refs[1] = refs[0]
		},
		"invalid_hash": func(r, _ map[string]any, _ memoryStore) {
			r["evidence_storage"].(map[string]any)["blocks"].([]any)[0] = "invalid"
		},
		"missing_block":         func(_, b map[string]any, s memoryStore) { delete(s, evidenceBlockKind+":"+b["id"].(string)) },
		"cross_source":          func(_, b map[string]any, _ memoryStore) { b["source_id"] = "other" },
		"block_count":           func(_, b map[string]any, _ memoryStore) { b["count"] = 0 },
		"block_bytes":           func(_, b map[string]any, _ memoryStore) { b["bytes"] = maxEvidenceBlockBytes + 1 },
		"uncompressed_mismatch": func(_, b map[string]any, _ memoryStore) { b["bytes"] = 2 },
		"invalid_base64":        func(_, b map[string]any, _ memoryStore) { b["data"] = "%%%" },
		"bad_gzip": func(_, b map[string]any, _ memoryStore) {
			b["data"] = base64.StdEncoding.EncodeToString([]byte("not gzip"))
		},
		"gzip_trailing": func(_, b map[string]any, _ memoryStore) {
			raw, _ := base64.StdEncoding.DecodeString(b["data"].(string))
			b["data"] = base64.StdEncoding.EncodeToString(append(raw, 1))
		},
		"gzip_truncated": func(_, b map[string]any, _ memoryStore) {
			raw, _ := base64.StdEncoding.DecodeString(b["data"].(string))
			b["data"] = base64.StdEncoding.EncodeToString(raw[:len(raw)-5])
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			run := compactFixture(130)
			svc, memory := saveCompactFixture(t, run)
			row, _ := memory.GetKV(runKind, run.ID)
			key := row["evidence_storage"].(map[string]any)["blocks"].([]any)[0].(string)
			block, _ := memory.GetKV(evidenceBlockKind, key)
			change(row, block, memory)
			got, err := svc.GetRun(run.ID)
			status, _ := StringError(err)
			if err == nil || status != 500 || len(got.Findings) != 0 {
				t.Fatalf("损坏证据未整体失败: %v", err)
			}
		})
	}
}

// compactBatchFailure 仅替换批量读取错误，测试新格式不得回退为全库扫描或无明细成功；其余行为委托内存。
type compactBatchFailure struct{ Store }

// GetKVs 返回确定性故障供存储失败路径使用，参数不触发读写；真实 SQL 错误另由后台回归覆盖。
func (compactBatchFailure) GetKVs(context.Context, string, []string) (map[string]map[string]any, error) {
	return nil, errors.New("fixture failure")
}

// GetKVsBounded 在有界读取入口返回同一故障，验证真实服务不会退回无上限查询或局部成功。
func (compactBatchFailure) GetKVsBounded(context.Context, string, []string, int, int) (map[string]map[string]any, error) {
	return nil, errors.New("fixture failure")
}

// TestCompactRunStorageFailures 验证无批量能力、批量错误、超量条数、超大单条和不可编码字段均失败；不创建外部资源。
func TestCompactRunStorageFailures(t *testing.T) {
	run := compactFixture(1)
	svc, memory := saveCompactFixture(t, run)
	for _, st := range []Store{struct{ Store }{memory}, compactBatchFailure{memory}} {
		svc.Store = st
		if _, err := svc.GetRun(run.ID); err == nil {
			t.Fatal("批量读取失败被掩盖")
		}
	}
	for _, bad := range []Run{{SourceID: "s", Findings: make([]Finding, maxEvidenceFindings+1)}, {SourceID: "s", Findings: []Finding{{Model: strings.Repeat("a", maxEvidenceBlockBytes)}}}, {SourceID: "s", Findings: []Finding{{SupplierRecord: map[string]any{"invalid": func() {}}}}}, {Findings: []Finding{{ID: "missing-source"}}}} {
		if _, _, err := prepareStoredRun(bad); err == nil {
			t.Fatal("非法压缩输入被接受")
		}
	}
}

// TestRunStorageRewrite 验证旧格式预览不写、压缩和还原保持公开 JSON 哈希、重跑幂等且共享块不删除；独立内存自动释放。
func TestRunStorageRewrite(t *testing.T) {
	run := compactFixture(130)
	memory := memoryStore{}
	svc := Service{Store: memory}
	body, _ := encode(run)
	if err := memory.PutKV(runKind, run.ID, body); err != nil {
		t.Fatal(err)
	}
	before, _ := svc.GetRun(run.ID)
	want, _ := encode(before)
	preview, err := svc.RewriteRunStorage(t.Context(), run.ID, false, false)
	if err != nil || !preview.Changed || preview.Executed || len(memory) != 1 {
		t.Fatal("预览不应修改存储", preview, err)
	}
	packed, err := svc.RewriteRunStorage(t.Context(), run.ID, false, true)
	if err != nil || !packed.Executed || packed.NewBlockCount == 0 || packed.EvidenceSHA256 != preview.EvidenceSHA256 {
		t.Fatal("旧格式压缩失败", packed, err)
	}
	again, err := svc.RewriteRunStorage(t.Context(), run.ID, false, true)
	if err != nil || again.Changed || again.Executed {
		t.Fatal("重复迁移不应新增审计或证据", again, err)
	}
	count := len(memory)
	restored, err := svc.RewriteRunStorage(t.Context(), run.ID, true, true)
	got, _ := svc.GetRun(run.ID)
	gotJSON, _ := encode(got)
	if err != nil || !restored.Executed || gotJSON != want || restored.EvidenceSHA256 != packed.EvidenceSHA256 || len(memory) != count+1 {
		t.Fatal("还原改变账单或删除共享证据", restored, err)
	}
	row, _ := memory.GetKV(runKind, run.ID)
	if row["evidence_storage"] != nil {
		t.Fatal("还原后旧二进制仍无法读取")
	}
	if _, err := svc.RewriteRunStorage(t.Context(), "absent", false, false); err == nil {
		t.Fatal("不存在的 Run 未拒绝")
	}
}
