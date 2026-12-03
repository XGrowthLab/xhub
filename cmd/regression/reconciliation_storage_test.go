package regression

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation"
)

// storageKVCount 仅用于验证不可观察的存储复用及事务回滚，返回隔离测试库指定类别的行数，不读取任何生产数据。
func storageKVCount(t *testing.T, h *harness, kind string) int {
	t.Helper()
	var count int
	if err := h.store.DB.QueryRow(`SELECT count(*) FROM kv WHERE kind=$1`, kind).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

// TestReconciliationEvidenceStorageHTTP 验证真实推理入账后跨范围采集共享证据，旧导出/处理记录/列表游标在迁移和还原后保持一致。
// 同时检查丢块返回500、审计失败无孤块及账本不变；本地上游与 PostgreSQL 私有 schema 均由 harness 清理。
func TestReconciliationEvidenceStorageHTTP(t *testing.T) {
	h, admin, source, first := resolutionFixture(t)
	h.store.DB.SetMaxOpenConns(1)
	path := "/reconciliation/sources/" + source["id"].(string)
	now := time.Now().UTC()
	day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	records := []any{}
	for i := 0; i < 130; i++ {
		request := fmt.Sprintf("storage-%04d", i)
		if i == 0 {
			request = "resolution-upstream"
		}
		records = append(records, map[string]any{"id": i + 1, "request_id": request, "user_id": 7, "token_id": 3, "type": 2, "created_at": now.Format(time.RFC3339Nano), "model_name": "fixture", "quota": 100})
	}
	input := map[string]any{"from": day.Format(time.RFC3339), "to": day.AddDate(0, 0, 1).Format(time.RFC3339), "quota_per_unit": "500000", "records": records}
	run := h.ok("POST", path+"/runs", admin, input).json()
	runPath := "/reconciliation/runs/" + run["id"].(string)
	if run["record_count"] != float64(130) || run["matched_count"] != float64(1) {
		t.Fatal("真实调用未关联到压缩批次")
	}
	blocks := storageKVCount(t, h, "reconciliation_evidence_block")
	if blocks < 2 {
		t.Fatal("多条真实HTTP证据没有分块存储")
	}
	input["from"] = day.AddDate(0, 0, -1).Format(time.RFC3339)
	other := h.ok("POST", path+"/runs", admin, input).json()
	if other["id"] == run["id"] || storageKVCount(t, h, "reconciliation_evidence_block") != blocks {
		t.Fatal("不同账期的相同证据被重复保存")
	}
	again := h.ok("POST", path+"/runs", admin, input).json()
	if again["id"] != other["id"] || storageKVCount(t, h, "reconciliation_evidence_block") != blocks {
		t.Fatal("重复采集没有幂等复用")
	}
	if !strings.Contains(h.ok("GET", runPath, admin, nil).text(), "resolution-upstream") {
		t.Fatal("详情缺少真实上游请求证据")
	}
	listPath := "/reconciliation/runs?source_id=" + source["id"].(string) + "&limit=1"
	list := h.ok("GET", listPath, admin, nil).json()
	if list["next_cursor"] == nil || strings.Contains(h.ok("GET", listPath, admin, nil).text(), "evidence_storage") {
		t.Fatal("压缩字段泄漏到摘要或分页失效")
	}
	h.ok("GET", listPath+"&cursor="+url.QueryEscape(list["next_cursor"].(string)), admin, nil)
	// 模拟升级前持久化格式，先冻结导出和人工处理，迁移只替换存储表达。
	firstID := first["id"].(string)
	firstPath := "/reconciliation/runs/" + firstID
	legacy, _ := json.Marshal(first)
	if err := h.store.PutKV("reconciliation_run", firstID, string(legacy)); err != nil {
		t.Fatal(err)
	}
	exported := h.ok("GET", firstPath+"/export", admin, nil).text()
	finding := first["findings"].([]any)[0].(map[string]any)["id"].(string)
	h.ok("POST", firstPath+"/resolutions", admin, map[string]any{"finding_id": finding, "action": "accept_difference", "category": "rounding", "reason": "Verified historical rounding", "expected_revision": 0})
	var ledgerBefore, ledgerAfter int
	if err := h.store.DB.QueryRow(`SELECT count(*) FROM usage_events`).Scan(&ledgerBefore); err != nil {
		t.Fatal(err)
	}
	svc := reconciliation.Service{Store: h.store, Actor: reconciliation.ResolutionActor{ID: "storage-test", Kind: "system"}}
	preview, err := svc.RewriteRunStorage(t.Context(), firstID, false, false)
	if err != nil || !preview.Changed || preview.Executed {
		t.Fatal("预览失败", preview, err)
	}
	changed, err := svc.RewriteRunStorage(t.Context(), firstID, false, true)
	if err != nil || !changed.Executed || changed.EvidenceSHA256 != preview.EvidenceSHA256 {
		t.Fatal("迁移失败", changed, err)
	}
	if h.ok("GET", firstPath+"/export", admin, nil).text() != exported {
		t.Fatal("旧导出哈希被迁移改变")
	}
	if history := h.ok("GET", firstPath+"/resolutions?finding_id="+finding, admin, nil).json(); len(history["data"].([]any)) != 1 {
		t.Fatal("旧人工处理引用丢失")
	}
	if _, err = svc.RewriteRunStorage(t.Context(), firstID, true, true); err != nil {
		t.Fatal("还原失败", err)
	}
	if h.ok("GET", firstPath+"/export", admin, nil).text() != exported {
		t.Fatal("还原改变旧导出")
	}
	// 失败审计必须连同新块、新摘要全部撤销，不能留下孤证据。
	beforeRuns := storageKVCount(t, h, "reconciliation_run")
	beforeBlocks := storageKVCount(t, h, "reconciliation_evidence_block")
	if _, err = h.store.DB.Exec(`ALTER TABLE audit_logs ADD CONSTRAINT reject_storage_run CHECK (action <> 'reconciliation.run.create') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	records[0].(map[string]any)["quota"] = 333
	if reply := h.do("POST", path+"/runs", admin, input); reply.status != 500 {
		t.Fatalf("审计故障未失败: %s", reply.describe())
	}
	if storageKVCount(t, h, "reconciliation_run") != beforeRuns || storageKVCount(t, h, "reconciliation_evidence_block") != beforeBlocks {
		t.Fatal("失败事务留下 Run 或孤块")
	}
	if _, err = h.store.DB.Exec(`ALTER TABLE audit_logs DROP CONSTRAINT reject_storage_run`); err != nil {
		t.Fatal(err)
	}
	if err = h.store.DB.QueryRow(`SELECT count(*) FROM usage_events`).Scan(&ledgerAfter); err != nil || ledgerAfter != ledgerBefore {
		t.Fatal("存储优化修改原始入账", err)
	}
	var runBytes, blockBytes int
	if err = h.store.DB.QueryRow(`SELECT coalesce(sum(octet_length(body)),0) FROM kv WHERE kind='reconciliation_run'`).Scan(&runBytes); err != nil {
		t.Fatal(err)
	}
	if err = h.store.DB.QueryRow(`SELECT coalesce(sum(octet_length(body)),0) FROM kv WHERE kind='reconciliation_evidence_block'`).Scan(&blockBytes); err != nil {
		t.Fatal(err)
	}
	t.Logf("PG实际逻辑JSON: Runs=%dB,共享块=%dB,块数=%d", runBytes, blockBytes, beforeBlocks)
	// 只破坏本例某个引用块；详情和导出必须失败，列表摘要仍可读取用于定位。
	stored, err := h.store.GetKV("reconciliation_run", run["id"].(string))
	if err != nil {
		t.Fatal(err)
	}
	key := stored["evidence_storage"].(map[string]any)["blocks"].([]any)[0].(string)
	if err = h.store.DeleteKV("reconciliation_evidence_block", key); err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []string{runPath, runPath + "/export"} {
		reply := h.do("GET", endpoint, admin, nil)
		if reply.status != 500 || reply.header("Content-Disposition") != "" {
			t.Fatalf("缺块不应返回空账单/附件: %s", reply.describe())
		}
	}
	h.ok("GET", listPath, admin, nil)
}

// TestReconciliationEvidenceConcurrency 验证同来源并发采集只写一份内容和一次 Run 审计；真实 PostgreSQL 锁与唯一键均参与执行。
// 依赖合成账单与真实推理入账，所有线程结束后由 harness 删除测试 schema，不共享演示数据。
func TestReconciliationEvidenceConcurrency(t *testing.T) {
	h, admin, source, _ := resolutionFixture(t)
	path := "/reconciliation/sources/" + source["id"].(string) + "/runs"
	now := time.Now().UTC()
	body := map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "quota_per_unit": "500000", "records": []any{map[string]any{"request_id": "concurrent-storage", "created_at": now.Unix(), "user_id": 7, "type": 2, "quota": 123}}}
	var wg sync.WaitGroup
	replies := make(chan reply, 4)
	for range 4 {
		wg.Add(1)
		go func() { defer wg.Done(); replies <- h.do("POST", path, admin, body) }()
	}
	wg.Wait()
	close(replies)
	id := ""
	for reply := range replies {
		if reply.status != 200 {
			t.Fatal("并发采集失败", reply.describe())
		}
		got := reply.json()["id"].(string)
		if id != "" && id != got {
			t.Fatal("相同证据产生多个Run")
		}
		id = got
	}
	var audits int
	if err := h.store.DB.QueryRow(`SELECT count(*) FROM audit_logs WHERE action='reconciliation.run.create' AND object_id=$1`, id).Scan(&audits); err != nil || audits != 1 {
		t.Fatal("并发采集重复审计", audits, err)
	}
	if storageKVCount(t, h, "reconciliation_run") != 2 {
		t.Fatal("并发采集产生多份Run")
	}
}
