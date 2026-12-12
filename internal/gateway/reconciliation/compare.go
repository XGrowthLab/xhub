package reconciliation

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation/pricing"
)

var decimalPattern = regexp.MustCompile(`^-?[0-9]{1,24}(\.[0-9]{1,24})?([eE][+-]?[0-9]{1,2})?$`)

// textValue 保留 JSON 数字原文；对象、布尔和 nil 不可被当作合法标识或金额。
func textValue(v any) string {
	switch n := v.(type) {
	case string:
		return n
	case json.Number:
		return n.String()
	case float64:
		return strconv.FormatFloat(n, 'g', -1, 64)
	case int:
		return strconv.Itoa(n)
	default:
		return ""
	}
}

// decimal 验证有界十进制金额并返回精确有理数；拒绝分数文本和无穷等输入。
func decimal(s string) (*big.Rat, error) {
	if !decimalPattern.MatchString(s) {
		return nil, failure("invalid", 400)
	}
	n, ok := new(big.Rat).SetString(s)
	if !ok {
		return nil, failure("invalid", 400)
	}
	return n, nil
}

// positiveDecimal 用于 quota 单位，零或负单位必须拒绝，避免除零和符号反转。
func positiveDecimal(s string) (*big.Rat, error) {
	v, e := decimal(s)
	if e != nil || v.Sign() <= 0 {
		return nil, failure("invalid", 400)
	}
	return v, nil
}

// amountText 返回有理数的完整有限十进制，保留超过十八位的小额尾差；不使用浮点或隐式量化。
// decimal 输入和可表示的 quota 换算保证有限小数；非有限值返回分数证据而非伪造精确金额。
func amountText(n *big.Rat) string {
	scale, ok := decimalScale(n)
	if !ok {
		return n.RatString()
	}
	v := n.FloatString(scale)
	if scale > 0 {
		v = strings.TrimRight(strings.TrimRight(v, "0"), ".")
	}
	if v == "-0" || v == "" {
		return "0"
	}
	return v
}

// decimalScale 计算分母仅含 2/5 时的有限小数位数；用于金额输出和拒绝无规则的循环小数换算。
func decimalScale(n *big.Rat) (int, bool) {
	d := new(big.Int).Set(n.Denom())
	counts := []int{0, 0}
	for i, factor := range []int64{2, 5} {
		f := big.NewInt(factor)
		for {
			q, r := new(big.Int), new(big.Int)
			q.QuoRem(d, f, r)
			if r.Sign() != 0 {
				break
			}
			d = q
			counts[i]++
		}
	}
	return max(counts[0], counts[1]), d.Cmp(big.NewInt(1)) == 0
}

// scalarEvidence 将已允许账单字段中的数值保存为原始十进制文本，防止 KV JSON 再解码损失精度。
func scalarEvidence(v any) any {
	switch n := v.(type) {
	case json.Number:
		return n.String()
	case float64:
		return strconv.FormatFloat(n, 'g', -1, 64)
	case int:
		return strconv.Itoa(n)
	case string, bool, nil:
		return v
	default:
		return nil
	}
}

// numericEvidence 保留已知用量分桶中的数字，只接受有界一层字段，不能夹带请求正文或令牌。
func numericEvidence(v any) map[string]any {
	out := map[string]any{}
	row, ok := v.(map[string]any)
	if !ok {
		return out
	}
	for k, v := range row {
		if _, e := decimal(textValue(v)); e == nil && len(k) <= 80 {
			out[k] = scalarEvidence(v)
		}
	}
	return out
}

// evidence 对导入和采集的原始行 row 提取可持久化账单字段与原文哈希，不改变原始数据。
// 未知字段可能包含正文或秘密。损坏的用量语义只记 null，导出后重新试算也不能误判为合法省略。
func evidence(row map[string]any) map[string]any {
	out := map[string]any{}
	for _, k := range strings.Fields("id request_id upstream_request_id user_id token_id api_key_id created_at model model_name type quota total_cost actual_cost input_tokens output_tokens prompt_tokens completion_tokens cache_read_tokens cache_creation_tokens cache_creation_5m_tokens cache_creation_1h_tokens cache_creation_30m_tokens cache_creation_12h_tokens input_cost output_cost cache_creation_cost cache_read_cost image_input_cost image_output_cost image_count image_input_tokens image_output_tokens image_tokens audio_tokens audio_input_tokens audio_output_tokens image_size media_type long_context_billing_applied cache_ttl_overridden rate_multiplier service_tier billing_type billing_mode response_model currency") {
		if v, ok := row[k]; ok {
			out[k] = scalarEvidence(v)
		}
	}
	other, otherValid := pricing.DecodeUsageObject(row["other"])
	clean := map[string]any{}
	for _, k := range strings.Fields("model_ratio group_ratio completion_ratio cache_tokens cache_ratio cache_creation_tokens cache_creation_tokens_5m cache_creation_tokens_1h cache_creation_tokens_30m cache_creation_tokens_12h cache_creation_ratio_5m cache_creation_ratio_1h cache_creation_ratio_30m cache_creation_ratio_12h cache_creation_ratio model_price user_group_ratio billing_mode billing_source matched_tier billing_unit fixed_price expr_b64 image_count image_input_tokens image_output_tokens image_tokens audio_tokens audio_input_tokens audio_output_tokens") {
		if v, ok := other[k]; ok {
			switch v.(type) {
			case string, json.Number, float64, int, bool:
				clean[k] = scalarEvidence(v)
			}
		}
	}
	if value, present := other["usage_semantic"]; present {
		// 保留字段存在性，不存储可能夹带正文的对象，也不把数字转换成字符串。
		clean["usage_semantic"] = nil
		if semantic, valid := value.(string); valid {
			clean["usage_semantic"] = semantic
		}
	}
	for _, key := range []string{"billing_tokens", "prompt_tokens_details", "completion_tokens_details", "cache_write_tokens_details"} {
		if fields := numericEvidence(other[key]); len(fields) > 0 {
			clean[key] = fields
		}
	}
	for _, key := range []string{"prompt_tokens_details", "completion_tokens_details", "cache_write_tokens_details", "cache_creation"} {
		if fields := numericEvidence(row[key]); len(fields) > 0 {
			out[key] = fields
		}
	}
	// 保留合法空对象与损坏/缺失的区别；失败原文可能带秘密，只保留null，不把解析失败伪装成零缓存。
	if otherValid {
		out["other"] = clean
	} else if _, present := row["other"]; present {
		out["other"] = nil
	}
	raw, _ := json.Marshal(row)
	hash := sha256.Sum256(raw)
	out["evidence_sha256"] = hex.EncodeToString(hash[:])
	return out
}

// eventFingerprint 生成来源、账号和平台隔离的账单内容指纹，供去重和批次幂等使用。
// NewAPI 的 self 日志 id 是动态展示序号，不能参与事件身份；Sub2API 持久 id 保留。
// 除展示序号外所有原始字段均参与指纹，同 request_id 的费用或其他证据变化仍产生冲突。
// 调用不修改输入，原始整行哈希另由 evidence 保存，不能用规范化指纹冒充原文哈希。
func eventFingerprint(src Source, row map[string]any) string {
	canonical := make(map[string]any, len(row))
	for key, value := range row {
		if src.Platform == "newapi" && key == "id" {
			continue
		}
		canonical[key] = value
	}
	raw, _ := json.Marshal(struct {
		SourceID, Platform, AccountID string
		Record                        map[string]any
	}{src.ID, src.Platform, src.AccountID, canonical})
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
}

// eventFingerprints 返回去重并排序的内容指纹集合，避免上游展示序号、导入重排和重叠行改变批次身份。
// 同 request_id 的不同内容仍保留多个指纹，让 compare 明确报告歧义；输入记录不受修改。
func eventFingerprints(src Source, rows []map[string]any) []string {
	seen := make(map[string]bool, len(rows))
	result := make([]string, 0, len(rows))
	for _, row := range rows {
		fingerprint := eventFingerprint(src, row)
		if !seen[fingerprint] {
			result = append(result, fingerprint)
			seen[fingerprint] = true
		}
	}
	sort.Strings(result)
	return result
}

// recordTime 读取原始发生时刻；数字是 Unix 秒，字符串为带时区 RFC3339，缺时区拒绝推断。
func recordTime(v any) (time.Time, error) {
	text := textValue(v)
	if n, e := strconv.ParseInt(text, 10, 64); e == nil {
		return time.Unix(n, 0), nil
	}
	return time.Parse(time.RFC3339Nano, text)
}

// contains 进行精确标识范围判断，不使用模型名或模糊包含关系扩充账号范围。
func contains(values []string, x string) bool {
	for _, v := range values {
		if v == x {
			return true
		}
	}
	return false
}

// usdCurrency 只接受显式 USD（忽略大小写与外侧空格）；缺字段沿用受支持网关的美元契约。
// 空、null 或其他币种均不可推测汇率；原始币种和金额继续保存在证据中。
func usdCurrency(row map[string]any) bool {
	value, present := row["currency"]
	return !present || strings.EqualFold(strings.TrimSpace(textValue(value)), "USD")
}

// normalizedAmount 按平台解释美元金额，显式非美元、缺 quota 单位或 actual_cost 不回退到估算费用。
func normalizedAmount(src Source, row map[string]any, unit string) (*big.Rat, error) {
	if !usdCurrency(row) {
		return nil, failure("unsupported_currency", 422)
	}
	if src.Platform == "sub2api" {
		return decimal(textValue(row["actual_cost"]))
	}
	q, e := decimal(textValue(row["quota"]))
	if e != nil {
		return nil, e
	}
	u, e := positiveDecimal(unit)
	if e != nil {
		return nil, e
	}
	q.Quo(q, u)
	if _, ok := decimalScale(q); !ok {
		return nil, failure("unsupported_precision", 422)
	}
	return q, nil
}

// Execute 保留直接采集和文件导入契约；计算在锁外完成，发布前复核来源范围，避免编辑期间发布错范围结果。
// 参数 key/input 为已授权来源与账期；返回不可变批次，来源变更或存储失败不会留下半次发布。
func (s *Service) Execute(ctx context.Context, key string, input RunInput) (Run, error) {
	run, e := s.PrepareRun(ctx, key, input, "")
	if e != nil {
		return Run{}, e
	}
	var saved Run
	e = s.Store.WithKVLock(ctx, authLock(key), func(tx Store) error {
		bound := *s
		bound.Store = tx
		current, _, e := bound.Source(key)
		if e != nil {
			return e
		}
		if SourceScopeRevision(current) != SourceScopeRevision(run.Source) {
			return failure("source_changed", 409)
		}
		saved, e = bound.PersistRun(ctx, run)
		return e
	})
	if e != nil {
		if _, ok := e.(*Error); !ok {
			e = failure("storage", 500)
		}
	}
	return saved, e
}

// PrepareRun 冻结一次来源/授权读取后计算批次但不落库；Collector 在任务租约事务中负责发布。
// expectedScope 为空表示直接调用，否则必须匹配排队时的范围哈希；网络和本地账单读取均不持配置锁。
func (s *Service) PrepareRun(ctx context.Context, key string, input RunInput, expectedScope string) (Run, error) {
	src, row, e := s.Source(key)
	if e != nil {
		return Run{}, e
	}
	if expectedScope != "" && SourceScopeRevision(src) != expectedScope {
		return Run{}, failure("source_changed", 409)
	}
	from, to, e := parseRange(src.Timezone, input.From, input.To)
	if e != nil {
		return Run{}, e
	}
	// 新快照统一冻结 UTC 文本，账期、采集任务与原 Run 可逐字段对照；不重写任何既有历史快照。
	from, to = from.UTC(), to.UTC()
	records := input.Records
	unit := input.QuotaPerUnit
	complete := false
	var collectionStartedAt time.Time
	limitations := []string{"attempt_history_incomplete", "pricing_rule_not_verified"}
	if records == nil {
		// 进行中账期允许查询至自然期末，但整个窗口尚未开始时不得向上游发起空的未来采集。
		if from.After(time.Now()) {
			return Run{}, failure("period_not_started", 400)
		}
		collectionStartedAt = time.Now().UTC()
		records, unit, complete, e = s.collect(ctx, src, row, from, to)
		if e != nil {
			return Run{}, e
		}
		limitations = append(limitations, "upstream_logs_not_financial_receipts")
		if src.Platform == "newapi" {
			limitations = append(limitations, "current_quota_unit")
		}
	} else {
		// 文件内容指纹去重保证重叠导入幂等，但不能证明原始资金事件唯一，始终显式保留限制。
		limitations = append(limitations, "import_completeness_unverified", "import_event_deduplication")
	}
	if len(records) > maxRecords {
		return Run{}, failure("limit", 422)
	}
	if src.Platform == "newapi" {
		if _, e = positiveDecimal(unit); e != nil {
			return Run{}, failure("missing_unit", 422)
		}
	}
	local, e := s.ReadLocal(ctx, src, from, to)
	if e != nil {
		return Run{}, e
	}
	if len(local) > maxRecords {
		return Run{}, failure("limit", 422)
	}
	run := compare(src, records, local, unit, from, to)
	run.collectionStartedAt = collectionStartedAt
	run.CollectionComplete = complete
	run.Limitations = limitations
	run.Status = "review"
	if !complete {
		run.Status = "incomplete"
	}
	// 哈希包括价格快照、本地证据及来源映射版本；同流水在映射修改后会生成独立批次，不覆盖旧判断。
	hashInput := struct {
		Source         Source
		PricingVersion string
		From, To, Unit string
		Events         []string
		Local          []LocalRecord
	}{src, pricing.AnalysisVersion, run.From, run.To, unit, eventFingerprints(src, records), local}
	b, e := json.Marshal(hashInput)
	if e != nil {
		return Run{}, failure("invalid", 400)
	}
	digest := sha256.Sum256(b)
	run.ID = hex.EncodeToString(digest[:])
	run.CreatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return run, nil
}

// PersistRun 幂等保存已经计算完成的不可变批次；调用方必须在来源/任务围栏事务中调用，不执行外部I/O。
// 相同ID返回原始证据，完整采集另外更新账期指针；任一存储或审计失败均由外层事务回滚。
func (s *Service) PersistRun(ctx context.Context, run Run) (Run, error) {
	saved, err := s.persistRunRecord(ctx, run)
	if err != nil {
		return Run{}, err
	}
	// 旧哈希未区分导入与完整采集；不改旧导出，用稳定派生ID保存在线全量结果，之后重采仍可幂等复用。
	if run.CollectionComplete && !saved.CollectionComplete {
		digest := sha256.Sum256([]byte("reconciliation-complete-run-v1\x00" + run.ID))
		run.ID = hex.EncodeToString(digest[:])
		saved, err = s.persistRunRecord(ctx, run)
		if err != nil {
			return Run{}, err
		}
	}
	if run.CollectionComplete {
		if err = s.publishPeriodSnapshot(ctx, run, saved); err != nil {
			return Run{}, err
		}
	}
	return saved, nil
}

// persistRunRecord 新增轻量 Run 与共享压缩证据，或读取既有相同 ID；新增时同步记录原有审计。
// 供 PersistRun 的正常及导入哈希兼容路径使用；调用者负责整个发布事务，失败不留孤块，不修改已有快照。
func (s *Service) persistRunRecord(ctx context.Context, run Run) (Run, error) {
	// 先检查幂等 ID，避免旧格式或兼容哈希已存在时无谓写入一份永远不会引用的块。
	if row, err := s.Store.GetKV(runKind, run.ID); err == nil {
		return s.decodeStoredRun(ctx, row)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return Run{}, failure("storage", 500)
	}
	body, blocks, e := prepareStoredRun(run)
	if e != nil {
		return Run{}, e
	}
	if _, _, e = s.saveEvidenceBlocks(ctx, run.SourceID, blocks); e != nil {
		return Run{}, e
	}
	created, e := s.Store.CreateKVIfAbsent(ctx, runKind, run.ID, body)
	if e != nil {
		return Run{}, failure("storage", 500)
	}
	if !created {
		return s.GetRun(run.ID)
	}
	if e = s.audit(ctx, "run.create", "reconciliation_run", run.ID, map[string]any{"source_id": run.SourceID, "record_count": run.RecordCount, "matched_count": run.MatchedCount, "from": run.From, "to": run.To}); e != nil {
		return Run{}, e
	}
	return run, nil
}

// compare 将精确 ID 与来源映射结合比较金额；未验证用量语义和完整尝试时只标 amounts_equal。
// 参数只读，返回完整证据快照与已知金额汇总，不写数据库，也不修改任何已入账金额。
func compare(src Source, records []map[string]any, local []LocalRecord, unit string, from, to time.Time) Run {
	run := Run{SourceID: src.ID, Source: publicSource(src), From: from.Format(time.RFC3339Nano), To: to.Format(time.RFC3339Nano), Findings: []Finding{}}
	index := map[string][]int{}
	for i, r := range local {
		if contains(supplierNames(src), r.Supplier) && r.UpstreamID != "" {
			index[r.UpstreamID] = append(index[r.UpstreamID], i)
		}
	}
	counts := map[string]int{}
	countSeen := map[string]bool{}
	for _, r := range records {
		if !rowInScope(src, r, from, to) {
			continue
		}
		fingerprint := eventFingerprint(src, r)
		if !countSeen[fingerprint] {
			counts[textValue(r["request_id"])]++
			countSeen[fingerprint] = true
		}
	}

	used := map[int]bool{}
	seen := map[string]bool{}
	sx, ss, currencyExcludedLocal := new(big.Rat), new(big.Rat), new(big.Rat)
	for _, raw := range records {
		ev := evidence(raw)
		fingerprint := eventFingerprint(src, raw)
		ev["event_sha256"] = fingerprint
		if seen[fingerprint] {
			continue
		}
		seen[fingerprint] = true
		request := textValue(raw["request_id"])
		model := textValue(raw["model_name"])
		if model == "" {
			model = textValue(raw["model"])
		}
		f := Finding{ID: fingerprint, RequestID: request, Model: model, Status: "unsupported", Reasons: []string{}, SupplierRecord: ev}
		// 账号和时间缺失不能由来源配置补造事实，范围未验证记录不纳入金额汇总。
		if !rowInScope(src, raw, from, to) {
			f.Reasons = append(f.Reasons, "out_of_scope")
			run.Findings = append(run.Findings, f)
			continue
		}
		run.RecordCount++
		amount, ae := normalizedAmount(src, raw, unit)
		currencyUnsupported := !usdCurrency(raw)
		if currencyUnsupported {
			run.Totals.NoncomparableCurrencyRecords++
		}
		if ae != nil {
			reason := "missing_amount"
			if typed, ok := ae.(*Error); ok {
				switch typed.Code {
				case "reconciliation_unsupported_precision":
					reason = "unsupported_precision"
				case "reconciliation_unsupported_currency":
					reason = "unsupported_currency"
				}
			}
			f.Reasons = append(f.Reasons, reason)
			run.Totals.UnknownAmounts++
		} else {
			f.SupplierAmount = amountText(amount)
			ss.Add(ss, amount)
		}
		analysis := pricing.Analyze(pricingInput(src, raw, f.SupplierAmount))
		f.PricingAnalysis = &analysis
		candidates := index[request]
		switch {
		case request == "":
			f.Reasons = append(f.Reasons, "missing_request_id")
		case counts[request] > 1 || len(candidates) > 1:
			f.Status = "ambiguous"
			f.Reasons = append(f.Reasons, "duplicate_request_id")
		case len(candidates) == 0:
			f.Status = "unmatched_supplier"
		default:
			i := candidates[0]
			used[i] = true
			r := local[i]
			f.XHubRequestID = r.RequestID
			f.XHubRecord = &r
			pricing.AttachSnapshot(f.PricingAnalysis, r.Model, r.PriceSnapshot, r.Amount, localPricingContext(r))
			run.MatchedCount++
			x, xe := decimal(r.Amount)
			if xe != nil {
				f.Reasons = append(f.Reasons, "missing_amount")
				run.Totals.UnknownAmounts++
			} else {
				f.XHubAmount = amountText(x)
				sx.Add(sx, x)
				// 本地USD账单仍列入实际费用总额，但关联外币的记录不参与美元差额，避免制造假少记。
				if currencyUnsupported {
					currencyExcludedLocal.Add(currencyExcludedLocal, x)
				}
			}
			if ae == nil && xe == nil {
				diff := new(big.Rat).Sub(amount, x)
				f.Difference = amountText(diff)
				f.Status = "amounts_equal"
				if diff.Sign() != 0 {
					f.Status = "difference"
					f.Reasons = append(f.Reasons, "amount_difference")
				}
			}
			if model != "" && model != r.Model {
				f.Reasons = append(f.Reasons, "model_difference")
			}
			f.Reasons = append(f.Reasons, "usage_semantics_unverified", "pricing_rule_not_verified")
			if r.AttemptID == "" {
				f.Reasons = append(f.Reasons, "attempt_history_incomplete")
			} else if !r.AttemptFinalized {
				f.Reasons = append(f.Reasons, "attempt_result_unconfirmed")
			}
		}
		if currencyUnsupported {
			f.Status = "unsupported"
		}
		run.Findings = append(run.Findings, f)
	}
	for i, r := range local {
		if used[i] || !contains(supplierNames(src), r.Supplier) {
			continue
		}
		v := r
		findingID := r.RequestID
		reasons := []string{}
		if r.AttemptID != "" {
			findingID = r.AttemptID
			if !r.AttemptFinalized {
				reasons = append(reasons, "attempt_result_unconfirmed")
			}
		} else {
			reasons = append(reasons, "attempt_history_incomplete")
		}
		f := Finding{ID: "xhub:" + findingID, Status: "unmatched_xhub", RequestID: r.UpstreamID, XHubRequestID: r.RequestID, Model: r.Model, XHubRecord: &v, Reasons: reasons}
		if amount, e := decimal(r.Amount); e == nil {
			sx.Add(sx, amount)
			f.XHubAmount = amountText(amount)
		} else {
			run.Totals.UnknownAmounts++
		}
		run.Findings = append(run.Findings, f)
	}
	run.Totals.XHubUSD = amountText(sx)
	run.Totals.SupplierUSD = amountText(ss)
	run.Totals.DifferenceUSD = amountText(new(big.Rat).Sub(ss, new(big.Rat).Sub(sx, currencyExcludedLocal)))
	return run
}

// SafeLocalUsage 保留计量字段；原始 usage 中可能出现模型供应商扩展正文，不能无条件公开。
func SafeLocalUsage(raw map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range raw {
		if strings.Contains(k, "token") {
			switch v.(type) {
			case json.Number, float64, int:
				out[k] = v
			}
		}
	}
	return out
}

// StringError 为外层 HTTP 适配器提供固定错误码和状态，未知错误一律归类存储故障。
func StringError(err error) (int, string) {
	if e, ok := err.(*Error); ok {
		return e.Status, e.Code
	}
	return 500, "reconciliation_storage"
}

// parseRange 接受来源时区的包含起止日期或明确时区的半开 RFC3339；日期结束用日历加一天以正确处理 DST。
// 返回可用于 SQL 的时刻，范围最多 31 个来源日，混合格式或非法日期明确失败。
func parseRange(zone, start, end string) (time.Time, time.Time, error) {
	loc, e := time.LoadLocation(zone)
	if e != nil {
		return time.Time{}, time.Time{}, failure("invalid", 400)
	}
	var from, to time.Time
	if len(start) == 10 && len(end) == 10 {
		from, e = time.ParseInLocation("2006-01-02", start, loc)
		if e == nil {
			to, e = time.ParseInLocation("2006-01-02", end, loc)
			to = to.AddDate(0, 0, 1)
		}
	} else {
		from, e = time.Parse(time.RFC3339Nano, start)
		if e == nil {
			to, e = time.Parse(time.RFC3339Nano, end)
		}
	}
	if e != nil || !to.After(from) || to.After(from.In(loc).AddDate(0, 0, 31)) {
		return time.Time{}, time.Time{}, failure("invalid", 400)
	}
	return from, to, nil
}

// supplierNames 使用来源确认时冻结的账单身份；缺旧快照的测试/迁移记录回退到原标识，绝不模糊匹配。
func supplierNames(src Source) []string {
	if len(src.SupplierNames) > 0 {
		return src.SupplierNames
	}
	return src.SupplierIDs
}

// rowInScope 对原始账单执行账号、Key、事件和半开时段过滤；缺字段不能从配置推断。
func rowInScope(src Source, row map[string]any, from, to time.Time) bool {
	account := textValue(row["user_id"])
	key := textValue(row["token_id"])
	if src.Platform == "sub2api" {
		key = textValue(row["api_key_id"])
	}
	stamp, e := recordTime(row["created_at"])
	return account == src.AccountID && e == nil && !stamp.Before(from) && stamp.Before(to) && (len(src.UpstreamKeyIDs) == 0 || contains(src.UpstreamKeyIDs, key)) && (src.Platform != "newapi" || textValue(row["type"]) == "2")
}
