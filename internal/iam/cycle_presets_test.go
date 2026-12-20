package iam

import "testing"

// TestStudioPresetRevision 用空记录、已保存和删除后的旧版本验证并发写保护；纯内存数据，无清理操作。
func TestStudioPresetRevision(t *testing.T) {
	for _, c := range []struct {
		last    int64
		hidden  bool
		version int64
		ok      bool
	}{{0, false, 0, true}, {3, false, 2, false}, {3, false, 3, true}, {3, true, 3, false}, {3, true, 0, true}, {5, false, 0, false}} {
		if presetVersionMatches(CycleTemplate{Version: c.last, Archived: c.hidden}, c.version) != c.ok {
			t.Fatalf("模板版本保护错误: %+v", c)
		}
	}
}
