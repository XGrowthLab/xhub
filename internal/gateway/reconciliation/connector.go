package reconciliation

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// requestHTTP 向已配置来源发送固定接口请求，拒绝重定向并限制响应大小；不会返回上游错误正文。
// 调用方指定允许的账单或授权路径，返回状态码供一次刷新判断；任何外部请求都在存储锁之外。
func (s *Service) requestHTTP(ctx context.Context, src Source, method, path string, body []byte, token string, limit int64) ([]byte, int, error) {
	client := http.Client{Timeout: 30 * time.Second}
	if s.Client != nil {
		client = *s.Client
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if client.Timeout == 0 {
		client.Timeout = 30 * time.Second
	}
	req, e := http.NewRequestWithContext(ctx, method, src.BaseURL+path, bytes.NewReader(body))
	if e != nil {
		return nil, 0, failure("invalid", 400)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, e := client.Do(req)
	if e != nil {
		return nil, 0, failure("upstream", 502)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, resp.StatusCode, nil
	}
	b, e := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if e != nil {
		return nil, resp.StatusCode, failure("upstream", 502)
	}
	if int64(len(b)) > limit {
		return nil, resp.StatusCode, failure("limit", 422)
	}
	return b, resp.StatusCode, nil
}

// get 读取账单；Sub2API 每页使用最新授权，401最多执行一次已配置 refresh 轮换并重试该页。
// refresh 竞争和重新授权返回稳定错误；二次401不继续轮换，不回退旧token，也不暴露上游响应。
func (s *Service) get(ctx context.Context, src Source, token, path string) ([]byte, error) {
	var e error
	if src.Platform == "sub2api" && token != "" {
		token, e = s.currentAccess(ctx, src)
		if e != nil {
			return nil, e
		}
	}
	body, status, e := s.requestHTTP(ctx, src, http.MethodGet, path, nil, token, 32<<20)
	if e != nil {
		return nil, e
	}
	if status == http.StatusUnauthorized && token != "" {
		if src.Platform != "sub2api" {
			return nil, failure("reauthorization_required", 401)
		}
		token, e = s.refreshAccess(ctx, src, token)
		if e != nil {
			return nil, e
		}
		body, status, e = s.requestHTTP(ctx, src, http.MethodGet, path, nil, token, 32<<20)
		if e != nil {
			return nil, e
		}
		if status == http.StatusUnauthorized {
			return nil, s.invalidateAccess(ctx, src, token)
		}
	}
	if status < 200 || status >= 300 {
		return nil, failure("upstream", 502)
	}
	return body, nil
}

// object 使用 json.Number 解码外部金额和整数，拒绝尾随垃圾；不会把缺失 JSON 视为空对象。
func object(b []byte) (map[string]any, error) {
	var v map[string]any
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	if d.Decode(&v) != nil || v == nil {
		return nil, failure("upstream", 502)
	}
	var trailing any
	if d.Decode(&trailing) != io.EOF {
		return nil, failure("upstream", 502)
	}
	return v, nil
}

// items 提取两种网关的分页包络；成功标志为假、缺 total/items 等均不能宣称完成。
func items(b []byte) ([]map[string]any, int, error) {
	v, e := object(b)
	if e != nil {
		return nil, 0, e
	}
	if ok, present := v["success"].(bool); present && !ok {
		return nil, 0, failure("upstream", 502)
	}
	if c, ok := v["code"]; ok && textValue(c) != "0" {
		return nil, 0, failure("upstream", 502)
	}
	data, ok := v["data"].(map[string]any)
	if !ok {
		return nil, 0, failure("upstream", 502)
	}
	a, ok := data["items"].([]any)
	if !ok {
		return nil, 0, failure("upstream", 502)
	}
	n, e := strconv.Atoi(textValue(data["total"]))
	if e != nil || n < 0 {
		return nil, 0, failure("upstream", 502)
	}
	out := []map[string]any{}
	for _, r := range a {
		m, ok := r.(map[string]any)
		if !ok {
			return nil, 0, failure("upstream", 502)
		}
		out = append(out, m)
	}
	return out, n, nil
}

// Verify 只验证逐笔读取及明确记录的限制，不声明已经验证全部账期或计费规则。
func (s *Service) Verify(ctx context.Context, key string) (Capability, error) {
	src, row, e := s.Source(key)
	if e != nil {
		return Capability{}, e
	}
	cap := Capability{Platform: src.Platform, Level: "logs", CanImport: true, VerifiedAt: time.Now().UTC().Format(time.RFC3339Nano), Limitations: []string{"attempt_history_incomplete", "pricing_rule_not_verified"}}
	if src.AuthorizationStatus == "reauthorization_required" {
		return cap, failure("reauthorization_required", 401)
	}
	if !src.HasCredential {
		cap.Limitations = append(cap.Limitations, "credential_required")
		return cap, nil
	}
	token, e := s.credential(key, row)
	if e != nil {
		return cap, e
	}
	path := "/api/log/self?p=0&page_size=1"
	if src.Platform == "sub2api" {
		path = "/api/v1/usage?page=1&page_size=1"
	}
	b, e := s.get(ctx, src, token, path)
	if e != nil {
		return cap, e
	}
	rows, _, e := items(b)
	if e != nil {
		return cap, e
	}
	for _, r := range rows {
		if account := textValue(r["user_id"]); account != "" && account != src.AccountID {
			return cap, failure("scope_conflict", 409)
		}
	}
	cap.CanSync = true
	cap.SampleCount = len(rows)
	if len(rows) == 0 {
		cap.Limitations = append(cap.Limitations, "no_sample_records")
	}
	cap.UpstreamVersion, cap.UpstreamVersionSource = s.reportedVersion(ctx, src)
	return cap, nil
}

// collect 读取有限账期全部记录；NewAPI要求终止行与单批内容唯一，Sub2API按稳定主键分页并客户端精确裁剪。
// 返回原始账单、单位与采集完成状态；即使 API 完整，仍不保证其日志与全部资金事务原子一致。
func (s *Service) collect(ctx context.Context, src Source, row map[string]any, from, to time.Time) ([]map[string]any, string, bool, error) {
	token, e := s.credential(src.ID, row)
	if e != nil {
		return nil, "", false, e
	}
	if src.Platform == "newapi" {
		meta, e := s.get(ctx, src, "", "/api/status")
		if e != nil {
			return nil, "", false, e
		}
		v, e := object(meta)
		if e != nil {
			return nil, "", false, e
		}
		data, _ := v["data"].(map[string]any)
		unit := textValue(data["quota_per_unit"])
		if _, e = positiveDecimal(unit); e != nil {
			return nil, "", false, failure("missing_unit", 422)
		}
		q := url.Values{"start_timestamp": {strconv.FormatInt(from.Unix(), 10)}, "end_timestamp": {strconv.FormatInt(to.Add(-time.Nanosecond).Unix(), 10)}, "type": {"2"}}
		b, e := s.get(ctx, src, token, "/api/log/self/export?"+q.Encode())
		if e != nil {
			return nil, "", false, e
		}
		rows := []map[string]any{}
		seen := map[string]bool{}
		scan := bufio.NewScanner(bytes.NewReader(b))
		scan.Buffer(make([]byte, 4096), 1<<20)
		ended := false
		for scan.Scan() {
			if ended {
				return nil, "", false, failure("upstream", 502)
			}
			if strings.TrimSpace(scan.Text()) == "" {
				continue
			}
			v, e := object(scan.Bytes())
			if e != nil {
				return nil, "", false, e
			}
			if success, present := v["success"].(bool); present {
				if !success {
					return nil, "", false, failure("upstream", 502)
				}
				d, _ := v["data"].(map[string]any)
				count, e := strconv.Atoi(textValue(d["count"]))
				if e != nil || count != len(rows) {
					return nil, "", false, failure("upstream", 502)
				}
				ended = true
				continue
			}
			// NewAPI的id只是展示序号；单次API导出中内容相同的两行无法证明是重传还是两笔收费。
			// 必须拒绝发布完整批次，不能沿用文件重叠导入的幂等去重并吞掉不可区分的事件。
			fingerprint := eventFingerprint(src, v)
			if seen[fingerprint] {
				return nil, "", false, failure("collection_incomplete", 502)
			}
			seen[fingerprint] = true
			rows = append(rows, v)
			if len(rows) > maxRecords {
				return nil, "", false, failure("limit", 422)
			}
		}
		if scan.Err() != nil || !ended {
			return nil, "", false, failure("upstream", 502)
		}
		return rows, unit, true, nil
	}
	loc, _ := time.LoadLocation(src.Timezone)
	q := url.Values{"start_date": {from.In(loc).Format("2006-01-02")}, "end_date": {to.Add(-time.Nanosecond).In(loc).Format("2006-01-02")}, "timezone": {src.Timezone}, "page_size": {"100"}}
	rows := []map[string]any{}
	total := -1
	seenIDs := map[string]bool{}
	for page := 1; page <= maxRecords/100+1; page++ {
		q.Set("page", strconv.Itoa(page))
		b, e := s.get(ctx, src, token, "/api/v1/usage?"+q.Encode())
		if e != nil {
			return nil, "", false, e
		}
		part, n, e := items(b)
		if e != nil {
			return nil, "", false, e
		}
		if n > maxRecords {
			return nil, "", false, failure("limit", 422)
		}
		if total >= 0 && total != n {
			return nil, "", false, failure("upstream", 502)
		}
		total = n
		// Sub2API 的 id 是持久主键；同页/跨页重复、缺失或非法主键意味着分页覆盖未经证明。
		// 不能先按内容去重再用累计长度满足total；NewAPI展示序号不适用此规则。
		for _, record := range part {
			key := textValue(record["id"])
			number, parseErr := strconv.ParseUint(key, 10, 64)
			if parseErr != nil || number == 0 {
				return nil, "", false, failure("collection_incomplete", 502)
			}
			canonicalID := strconv.FormatUint(number, 10)
			if seenIDs[canonicalID] {
				return nil, "", false, failure("collection_incomplete", 502)
			}
			seenIDs[canonicalID] = true
		}
		rows = append(rows, part...)
		if len(rows) == total {
			return rows, "", true, nil
		}
		if len(part) == 0 || len(rows) > total {
			return nil, "", false, failure("upstream", 502)
		}
	}
	return nil, "", false, failure("limit", 422)
}
