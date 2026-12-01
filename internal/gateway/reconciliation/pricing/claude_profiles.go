package pricing

// claudeProfiles 返回官方逐型号页面登记的精确Claude API身份及标准文本价；参数无，返回独立价卡切片。
// Profiles调用后补统一单位和证据哈希；只接收明确型号，不把短别名、Bedrock/Vertex标识或退役旧版混为同一身份。
func claudeProfiles() []Profile {
	rows := []struct {
		id, model, page, input, read, write5m, write1h, output string
		context, maxOutput                                     int64
	}{
		{"fable52", "claude-fable-5-2", "fable-5-2", "8", "0.2", "10", "16", "40", 1000000, 128000},
		{"opus55", "claude-opus-5-5", "opus-5-5", "4", "0.2", "5", "8", "20", 1000000, 128000},
		{"sonnet55", "claude-sonnet-5-5", "sonnet-5-5", "2", "0.1", "2.5", "4", "10", 1000000, 128000},
		{"mythos52", "claude-mythos-5-2", "mythos-5-2", "8", "0.2", "10", "16", "40", 1000000, 128000},
		{"fable51", "claude-fable-5-1", "fable-5-1", "10", "0.25", "12.5", "20", "50", 1000000, 128000},
		{"mythos51", "claude-mythos-5-1", "mythos-5-1", "10", "0.25", "12.5", "20", "50", 1000000, 128000},
		{"fable5", "claude-fable-5", "fable-5", "10", "1", "12.5", "20", "50", 1000000, 128000},
		{"mythos5", "claude-mythos-5", "mythos-5", "10", "1", "12.5", "20", "50", 1000000, 128000},
		{"opus5", "claude-opus-5", "opus-5", "5", "0.5", "6.25", "10", "25", 1000000, 128000},
		{"opus48", "claude-opus-4-8", "opus-4-8", "5", "0.5", "6.25", "10", "25", 1000000, 128000},
		{"opus47", "claude-opus-4-7", "opus-4-7", "5", "0.5", "6.25", "10", "25", 1000000, 128000},
		{"opus46", "claude-opus-4-6", "opus-4-6", "5", "0.5", "6.25", "10", "25", 1000000, 128000},
		{"opus45", "claude-opus-4-5-20251101", "opus-4-5", "5", "0.5", "6.25", "10", "25", 200000, 64000},
		{"sonnet5", "claude-sonnet-5", "sonnet-5", "2", "0.2", "2.5", "4", "10", 1000000, 128000},
	}
	out := make([]Profile, 0, len(rows))
	for _, r := range rows {
		out = append(out, Profile{ID: r.id, Provider: "anthropic", ModelVersion: r.model, MaxContextTokens: r.context, MaxOutputTokens: r.maxOutput,
			Rates:     map[string]string{"ordinary_input": r.input, "cache_read": r.read, "cache_write_5m": r.write5m, "cache_write_1h": r.write1h, "output_total": r.output},
			Reference: Reference{SourceURLs: []string{"https://platform.claude.com/docs/en/models/" + r.page + "/overview", "https://platform.claude.com/docs/en/about-claude/pricing"}}})
	}
	return out
}
