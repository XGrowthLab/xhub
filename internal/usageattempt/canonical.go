package usageattempt

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"strings"
)

// MarshalJSON 规范化价格证据中的对象键与十进制数，再编码尝试快照，供磁盘、Redis 与 PostgreSQL 共用。
// PostgreSQL JSONB 会重排对象键和展开指数；同一冻结事实必须产生相同账单指纹，否则并发重放会误判冲突。
// 不转换为 float64，保持超过双精度范围的价格差异；非法证据返回错误，不删字段或放松账单一致性检查。
func (r Record) MarshalJSON() ([]byte, error) {
	type plain Record
	out := plain(r)
	var err error
	if out.PriceSource, err = canonicalEvidence(r.PriceSource); err != nil {
		return nil, err
	}
	if out.PriceSnapshot, err = canonicalEvidence(r.PriceSnapshot); err != nil {
		return nil, err
	}
	return json.Marshal(out)
}

// canonicalEvidence 按 JSON 语义稳定编码嵌套价格证据；空值保持省略，尾随或损坏内容必须失败。
// 调用者为 Record.MarshalJSON，返回独立字节且不修改原始证据；仅处理内部生成的有界价格快照。
func canonicalEvidence(raw json.RawMessage) (json.RawMessage, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var value, extra any
	if err := d.Decode(&value); err != nil {
		return nil, err
	}
	if d.Decode(&extra) != io.EOF {
		return nil, fmt.Errorf("invalid price evidence suffix")
	}
	value, err := normalizeEvidenceNumbers(value)
	if err != nil {
		return nil, err
	}
	return json.Marshal(value)
}

// normalizeEvidenceNumbers 将 JSON 十进制数规范为无指数的精确有限小数，递归保留字符串、数组和对象类型。
// 原对象来自独立解码；数字过长或异常返回错误，不能让不同价格被浮点舍入成相同指纹。
func normalizeEvidenceNumbers(value any) (any, error) {
	switch v := value.(type) {
	case json.Number:
		if len(v.String()) > 2048 {
			return nil, fmt.Errorf("price evidence number too long")
		}
		// 价格来源为 float64/整数。限制指数幅度，防止损坏持久化记录申请不受控的大整数内存。
		parts := strings.FieldsFunc(v.String(), func(r rune) bool { return r == 'e' || r == 'E' })
		if len(parts) > 1 {
			exponent, ok := new(big.Int).SetString(parts[1], 10)
			if !ok || !exponent.IsInt64() || exponent.Int64() < -400 || exponent.Int64() > 400 {
				return nil, fmt.Errorf("invalid price evidence exponent")
			}
		}
		number, ok := new(big.Rat).SetString(v.String())
		if !ok {
			return nil, fmt.Errorf("invalid price evidence number")
		}
		denominator := new(big.Int).Set(number.Denom())
		scale := 0
		for _, factor := range []int64{2, 5} {
			count := 0
			base := big.NewInt(factor)
			for {
				quotient, remainder := new(big.Int), new(big.Int)
				quotient.QuoRem(denominator, base, remainder)
				if remainder.Sign() != 0 {
					break
				}
				denominator = quotient
				count++
			}
			scale = max(scale, count)
		}
		if denominator.Cmp(big.NewInt(1)) != 0 {
			return nil, fmt.Errorf("nondecimal price evidence")
		}
		text := number.FloatString(scale)
		if scale > 0 {
			text = strings.TrimRight(strings.TrimRight(text, "0"), ".")
		}
		return json.Number(text), nil
	case map[string]any:
		for key, item := range v {
			normalized, err := normalizeEvidenceNumbers(item)
			if err != nil {
				return nil, err
			}
			v[key] = normalized
		}
	case []any:
		for index, item := range v {
			normalized, err := normalizeEvidenceNumbers(item)
			if err != nil {
				return nil, err
			}
			v[index] = normalized
		}
	}
	return value, nil
}
