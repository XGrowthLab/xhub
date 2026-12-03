package gateway

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation"
	"github.com/sunqirui1987/xhub/internal/usageattempt"
	"github.com/sunqirui1987/xhub/internal/util"
)

// reconciliationModule 在平台管理挂载独立账单管理入口；所有请求必须具有平台管理员会话。
// 参数 s 为网关，返回路由模块；不注册推理路径或修改价格同步行为。
func reconciliationModule(s *Server) util.Module {
	return util.Bind("reconciliation", func(reg util.Registrar) {
		mountReconciliationPricing(s, reg)
		reg.Handle("GET /reconciliation/sources/{id}/period", s.reconciliationHTTP)
		for _, path := range []string{"GET /reconciliation/sources", "POST /reconciliation/sources", "PUT /reconciliation/sources/{id}", "DELETE /reconciliation/sources/{id}", "POST /reconciliation/sources/{id}/verify", "POST /reconciliation/sources/{id}/runs", "GET /reconciliation/runs", "GET /reconciliation/runs/{id}", "GET /reconciliation/runs/{id}/export", "GET /reconciliation/runs/{id}/resolutions", "POST /reconciliation/runs/{id}/resolutions", "GET /reconciliation/runs/{id}/review-summary"} {
			reg.Handle(path, s.reconciliationHTTP)
		}
	})
}

// reconciliationService 组装已存在的持久化库和专用账单读取器，凭据加密与推理凭据完全分离。
func (s *Server) reconciliationService() *reconciliation.Service {
	return &reconciliation.Service{Store: s.Store, Key: s.Cfg.GeneralSettings.MasterKey, ReadLocal: s.reconciliationLocal, ResolveSuppliers: s.reconciliationSuppliers}
}

// reconciliationHTTP 解码有界 JSON 并映射稳定错误码；拒绝未知字段/尾随数据，不返回内部或上游秘密。
func (s *Server) reconciliationHTTP(w http.ResponseWriter, r *http.Request) {
	principal := s.requireManage(w, r)
	if principal == nil {
		return
	}
	svc := s.reconciliationService()
	svc.Actor = reconciliation.ResolutionActor{ID: principal.UserID, Kind: "session"}
	key := r.PathValue("id")
	var result any
	var err error
	read := func(out any) bool {
		r.Body = http.MaxBytesReader(w, r.Body, 32<<20)
		d := json.NewDecoder(r.Body)
		d.UseNumber()
		d.DisallowUnknownFields()
		if d.Decode(out) != nil {
			util.WriteError(w, 400, "reconciliation_invalid", "reconciliation_invalid")
			return false
		}
		var more any
		if d.Decode(&more) != io.EOF {
			util.WriteError(w, 400, "reconciliation_invalid", "reconciliation_invalid")
			return false
		}
		return true
	}
	switch {
	case strings.HasSuffix(r.URL.Path, "/period"):
		result, err = svc.Period(r.Context(), key, r.URL.Query().Get("granularity"), r.URL.Query().Get("date"), time.Now())
	case strings.HasSuffix(r.URL.Path, "/review-summary"):
		result, err = svc.ReviewSummary(r.Context(), key)
	case strings.HasSuffix(r.URL.Path, "/resolutions"):
		if r.Method == http.MethodPost {
			var input reconciliation.ResolutionInput
			if !read(&input) {
				return
			}
			// 操作者名称仅从本机已鉴权身份读取，客户端无法伪造；失败不保存半条处理记录。
			user, userErr := s.IAM.GetUser(r.Context(), principal.UserID)
			if userErr != nil {
				util.WriteError(w, 500, "reconciliation_storage", "reconciliation_storage")
				return
			}
			svc.Actor.Name = user.Name
			result, err = svc.AddResolution(r.Context(), key, input)
		} else {
			before, limit := 0, 0
			for name, dest := range map[string]*int{"before_revision": &before, "limit": &limit} {
				if value := r.URL.Query().Get(name); value != "" {
					parsed, parseErr := strconv.Atoi(value)
					if parseErr != nil {
						util.WriteError(w, 400, "reconciliation_invalid", "reconciliation_invalid")
						return
					}
					*dest = parsed
				}
			}
			result, err = svc.Resolutions(r.Context(), key, r.URL.Query().Get("finding_id"), before, limit)
		}
	case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/sources"):
		var rows []reconciliation.Source
		rows, err = svc.Sources()
		result = map[string]any{"data": rows}
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/verify"):
		var capability reconciliation.Capability
		capability, err = svc.Verify(r.Context(), key)
		if err == nil {
			err = svc.AuditVerification(r.Context(), key, capability)
		}
		result = capability
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/runs"):
		var body reconciliation.RunInput
		if !read(&body) {
			return
		}
		result, err = svc.Execute(r.Context(), key, body)
	case r.Method == http.MethodGet && r.URL.Path == "/reconciliation/runs":
		limit := 0
		if raw := r.URL.Query().Get("limit"); raw != "" {
			limit, err = strconv.Atoi(raw)
			if err != nil || limit < 1 || limit > 100 {
				err = &reconciliation.Error{Code: "reconciliation_invalid", Status: 400}
				break
			}
		}
		result, err = svc.RunsPage(r.Context(), r.URL.Query().Get("source_id"), r.URL.Query().Get("cursor"), limit)
	case r.Method == http.MethodGet:
		if strings.HasSuffix(r.URL.Path, "/export") {
			result, err = svc.ExportRun(r.Context(), key)
			if err == nil {
				w.Header().Set("Content-Disposition", `attachment; filename="reconciliation.json"`)
			}
		} else {
			result, err = svc.GetRun(key)
		}
	case r.Method == http.MethodDelete:
		err = svc.Delete(key)
		result = map[string]any{"deleted": err == nil}
	default:
		var body reconciliation.Source
		if !read(&body) {
			return
		}
		result, err = svc.Save(r.Context(), key, body)
	}
	if err != nil {
		status, code := reconciliation.StringError(err)
		util.WriteError(w, status, code, code)
		return
	}
	util.WriteJSON(w, 200, result)
}

// reconciliationLocal 从持久化账单和诊断中只读取成本、模型、用量与关联头，排除请求/响应正文。
// 调用方已经检查管理员权限；按配置的连接 ID 和半开账期在 SQL 中限制范围，超限失败。
func (s *Server) reconciliationLocal(ctx context.Context, src reconciliation.Source, from, to time.Time) ([]reconciliation.LocalRecord, error) {
	if len(src.SupplierNames) == 0 {
		return nil, &reconciliation.Error{Code: "reconciliation_invalid", Status: 400}
	}
	args := []any{from, to}
	marks := make([]string, len(src.SupplierNames))
	for i, key := range src.SupplierNames {
		marks[i] = "?"
		args = append(args, key)
	}
	query := `SELECT u.request_id, u.supplier, u.upstream_model, u.cost::text AS amount, u.ts, u.price_snapshot, COALESCE(l.upstream_response,'') AS diagnostic FROM usage_events u LEFT JOIN request_logs l ON l.request_id=u.request_id WHERE u.ts >= ? AND u.ts < ? AND NOT EXISTS (SELECT 1 FROM upstream_attempts a WHERE a.request_id=u.request_id) AND u.supplier IN (` + strings.Join(marks, ",") + `) ORDER BY u.ts,u.request_id LIMIT 10001`
	rows, e := s.IAM.Engine.Context(ctx).SQL(query, args...).QueryString()
	if e != nil {
		return nil, &reconciliation.Error{Code: "reconciliation_storage", Status: 500}
	}
	if len(rows) > 10000 {
		return nil, &reconciliation.Error{Code: "reconciliation_limit", Status: 422}
	}
	out := []reconciliation.LocalRecord{}
	for _, row := range rows {
		var diagnostic struct {
			Headers http.Header    `json:"headers"`
			Usage   map[string]any `json:"usage"`
		}
		_ = json.Unmarshal([]byte(row["diagnostic"]), &diagnostic)
		upstream := ""
		if src.Platform == "newapi" {
			upstream = diagnostic.Headers.Get("X-Oneapi-Request-Id")
		} else {
			if id := diagnostic.Headers.Get("X-Client-Request-ID"); id != "" {
				upstream = "client:" + id
			}
		}
		// 数据库驱动格式包含时区；已有账单时间筛选在 SQL 中完成，解析失败不影响范围但不能补造时间。
		stamp, _ := time.Parse(time.RFC3339Nano, row["ts"])
		snapshot := json.RawMessage(nil)
		if json.Valid([]byte(row["price_snapshot"])) {
			snapshot = json.RawMessage(row["price_snapshot"])
		}
		out = append(out, reconciliation.LocalRecord{RequestID: row["request_id"], Supplier: row["supplier"], Model: row["upstream_model"], Amount: row["amount"], Timestamp: stamp, UpstreamID: upstream, Usage: reconciliation.SafeLocalUsage(diagnostic.Usage), PriceSnapshot: snapshot})
	}
	// 新记录逐次读取发送边界事实；没有最终账单的崩溃/在途标记仍可见，金额保持未知。
	attemptRows, e := s.IAM.Engine.Context(ctx).SQL(`SELECT a.snapshot::text AS snapshot,
 CASE WHEN a.finalized AND u.request_id IS NOT NULL THEN
   CASE WHEN a.ordinal=(SELECT MAX(last.ordinal) FROM upstream_attempts last WHERE last.request_id=a.request_id)
        THEN u.cost::text ELSE '0' END ELSE '' END AS amount,
 CASE WHEN a.ordinal=(SELECT MAX(last.ordinal) FROM upstream_attempts last WHERE last.request_id=a.request_id)
      THEN COALESCE(u.price_snapshot,'') ELSE '' END AS billed_price
 FROM upstream_attempts a LEFT JOIN usage_events u ON u.request_id=a.request_id
 WHERE a.started_at>=? AND a.started_at<? AND a.supplier IN (`+strings.Join(marks, ",")+`) ORDER BY a.started_at,a.id LIMIT 10001`, args...).QueryString()
	if e != nil {
		return nil, &reconciliation.Error{Code: "reconciliation_storage", Status: 500}
	}
	if len(out)+len(attemptRows) > 10000 {
		return nil, &reconciliation.Error{Code: "reconciliation_limit", Status: 422}
	}
	for _, row := range attemptRows {
		var a usageattempt.Record
		decoder := json.NewDecoder(strings.NewReader(row["snapshot"]))
		decoder.UseNumber()
		if decoder.Decode(&a) != nil {
			return nil, &reconciliation.Error{Code: "reconciliation_storage", Status: 500}
		}
		upstream := a.NewAPIRequestID
		if src.Platform == "sub2api" {
			upstream = ""
			if a.ClientRequestID != "" {
				upstream = "client:" + a.ClientRequestID
			}
		}
		usage := a.BillingUsage
		if len(usage) == 0 {
			usage = a.Usage
		}
		// 客户写出失败可能取消原费用，实际分项以同事务账本为准，不能回显预先计算的正费用快照。
		actualPrice := json.RawMessage(nil)
		if json.Valid([]byte(row["billed_price"])) {
			actualPrice = json.RawMessage(row["billed_price"])
		}
		out = append(out, reconciliation.LocalRecord{RequestID: a.RequestID, Supplier: a.Supplier, Model: a.Model, Amount: row["amount"], Timestamp: a.StartedAt, UpstreamID: upstream, Usage: usage, PriceSnapshot: actualPrice, AttemptID: a.ID, AttemptOrdinal: a.Ordinal, AttemptState: a.State, AttemptFinalized: a.Finalized, StatusCode: a.StatusCode, Protocol: a.Protocol, UsageReported: a.UsageReported, RawUsage: a.Usage, PriceSource: a.PriceSource})
	}
	return out, nil
}

// reconciliationSuppliers 解析现有供应商稳定 ID 为其运行时 credential_name，支持历史 id/name 分离记录。
// 管理员保存来源时调用；不存在或歧义映射必须失败，连接重命名不会重写已保存来源快照。
func (s *Server) reconciliationSuppliers(ctx context.Context, ids []string) ([]string, error) {
	names := map[string]string{}
	for _, kind := range []string{"credentials", "credential"} {
		rows, e := s.Store.ListKV(kind)
		if e != nil {
			return nil, &reconciliation.Error{Code: "reconciliation_storage", Status: 500}
		}
		for _, row := range rows {
			id, _ := row["id"].(string)
			name, _ := row["credential_name"].(string)
			if name == "" {
				name = id
			}
			if old, exists := names[id]; exists && old != name {
				return nil, &reconciliation.Error{Code: "reconciliation_scope_conflict", Status: 409}
			}
			names[id] = name
		}
	}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		name, ok := names[id]
		if !ok || name == "" {
			return nil, &reconciliation.Error{Code: "reconciliation_invalid", Status: 400}
		}
		out = append(out, name)
	}
	return out, nil
}
