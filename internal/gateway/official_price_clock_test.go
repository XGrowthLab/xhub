package gateway

import (
	"testing"
	"time"
)

// TestOfficialPriceTime 验证生产默认实时 UTC、注入仅影响官方核验且统一时区；纯内存测试无网络或持久化数据。
func TestOfficialPriceTime(t *testing.T) {
	s := &Server{}
	before := time.Now()
	got := s.OfficialPriceTime()
	if got.Before(before) || got.After(time.Now()) || got.Location() != time.UTC {
		t.Fatalf("默认时钟不是当前UTC: %v", got)
	}
	at := time.Date(2026, 12, 1, 8, 0, 0, 0, time.FixedZone("fixture", 8*3600))
	s.OfficialPriceClock = func() time.Time { return at }
	if !s.OfficialPriceTime().Equal(at) || s.OfficialPriceTime().Location() != time.UTC {
		t.Fatal("注入核验时钟改变时刻或未归一UTC")
	}
}
