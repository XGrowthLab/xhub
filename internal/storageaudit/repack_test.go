package storageaudit

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
	"math/rand/v2"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/internal/store"
)

// repackFixture 用 t 的独立库创建两份可复现的合成工具输出，先用原打包流程压缩，再生成原文字节清单。
// 返回库、读取器、有清单的参数、键及原文。调用方检查重压缩的原键可读性，退出时自动删除 schema。
func repackFixture(t *testing.T) (*sql.DB, *store.Store, PlanOptions, []string, string) {
	t.Helper()
	db, s, o, keys, _ := packFixture(t)
	var input strings.Builder
	input.WriteString(`[{"role":"user","content":"`)
	for i := 0; i < 1800; i++ {
		fmt.Fprintf(&input, "File-%d: test output group-%d value-%d. ", i, i%13, i%113)
	}
	input.WriteString(`"},{"n":9007199254740993}]`)
	value := input.String()
	if _, err := db.Exec("UPDATE kv SET body=$1 WHERE id IN ($2,$3)", value, keys[0], keys[1]); err != nil {
		t.Fatal(err)
	}
	if p, err := Convert(t.Context(), db, o, "pack"); err != nil || p.Selected != 2 {
		t.Fatalf("旧版打包失败 %+v %v", p, err)
	}
	var manifest strings.Builder
	for _, key := range keys {
		fmt.Fprintf(&manifest, "%s %x\n", strings.TrimPrefix(key, historyPrefix), sha256.Sum256([]byte(value)))
	}
	var err error
	o.Preimages, err = ReadPreimages(strings.NewReader(manifest.String()))
	if err != nil {
		t.Fatal(err)
	}
	return db, s, o, keys, value
}

// TestRepackVerifiedHistory 在隔离 PostgreSQL 对比试算与实写，检查分批、只读、摘要、可重跑和原版还原。
// t 提供上下文与自动清理。计量 history_frame 列的物理字节，不把字段缩小当成文件系统缩小。
func TestRepackVerifiedHistory(t *testing.T) {
	db, s, o, keys, value := repackFixture(t)
	ctx := t.Context()
	// size 只测两条合成记录的帧列字节总量，数据库异常时终止本例。
	size := func() int64 {
		t.Helper()
		var n int64
		if err := db.QueryRow("SELECT SUM(pg_column_size(history_frame)) FROM kv").Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := size()
	preview := o
	preview.Preimages = nil
	if p, err := Convert(ctx, db, preview, "repack"); err == nil || p != nil {
		t.Fatal("无清单仍可执行重压缩")
	}
	plan, err := EstimateRepack(ctx, db, preview)
	if err != nil || plan.Selected != 2 || plan.Savings <= 0 || size() != before {
		t.Fatalf("试算错误或写入了旧历史 %+v %v", plan, err)
	}
	o.Cursor = plan.Next
	if _, err = Convert(ctx, db, o, "repack"); err == nil {
		t.Fatal("写入接受了只读游标")
	}
	o.Cursor = ""
	o.BatchBytes = int64(len(value))
	o.RecordBytes = o.BatchBytes
	first, err := Convert(ctx, db, o, "repack")
	if err != nil || first.Selected != 1 || !first.More {
		t.Fatalf("首批字节上限错误 %+v %v", first, err)
	}
	o.Cursor = first.Next
	last, err := Convert(ctx, db, o, "repack")
	if err != nil || last.Selected != 1 || last.More || first.Savings+last.Savings != plan.Savings {
		t.Fatalf("续批进度或收益错误 %+v %v", last, err)
	}
	after := size()
	t.Logf("原文 %d B，原帧 %d B，新帧 %d B，节省 %.2f%%", len(value)*2, before, after, 100*float64(before-after)/float64(before))
	if before-after < plan.Savings {
		t.Fatal("实际缩减小于预留后估算")
	}
	o.Cursor = ""
	o.BatchBytes = 2 * o.RecordBytes
	if p, e := Convert(ctx, db, o, "repack"); e != nil || p.Selected != 0 || p.Kept != 2 || size() != after {
		t.Fatalf("重跑重复写入 %+v %v", p, e)
	}
	for _, key := range keys {
		if v, e := s.ReadHistory(ctx, key, "fixture"); e != nil || v != value {
			t.Fatal("重压缩改变了原文", e)
		}
	}
	o.Preimages = nil
	if p, e := Convert(ctx, db, o, "restore"); e != nil || p.Restored != 2 {
		t.Fatal("原还原路径失败", p, e)
	}
	for _, key := range keys {
		if v, e := s.ReadHistory(ctx, key, "fixture"); e != nil || v != value {
			t.Fatal("反向还原丢失原始字节", e)
		}
	}
}

// TestRepackSkipsReplacedHistory 在 t 的隔离 PostgreSQL 中持有网关键锁，使重压缩在编码后等待。
// 先提交另一版本，验证批次跳过该键并仍能处理同批其他记录。事务和 schema 由 defer 与夹具回收。
func TestRepackSkipsReplacedHistory(t *testing.T) {
	db, s, o, keys, value := repackFixture(t)
	ctx := t.Context()
	writer, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback()
	if _, err = writer.Exec("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", keys[0]); err != nil {
		t.Fatal(err)
	}
	type outcome struct {
		p   *Plan
		err error
	}
	done := make(chan outcome, 1)
	go func() {
		p, err := Convert(ctx, db, o, "repack")
		done <- outcome{p, err}
	}()
	waitForHistoryLock(t, writer)
	if _, err = writer.Exec(`UPDATE kv SET body='[]',history_frame=NULL,history_sha256=NULL,history_raw_size=NULL WHERE id=$1`, keys[0]); err != nil {
		t.Fatal(err)
	}
	if err = writer.Commit(); err != nil {
		t.Fatal(err)
	}
	got := <-done
	if got.err != nil || got.p.Selected != 1 || got.p.Changed != 1 {
		t.Fatalf("并发改写应跳过一条且写入另一条，实际 %+v %v", got.p, got.err)
	}
	for i, want := range []string{"[]", value} {
		if v, e := s.ReadHistory(ctx, keys[i], "fixture"); e != nil || v != want {
			t.Fatalf("第 %d 条历史被覆盖 %v", i, e)
		}
	}
}

// TestRepackRejectsInvalidFrames 由 t 创建独立数据库，验证旧摘要不符、损坏数据和写后异常。
// 前两种情况分别跳过无备份版本和拒绝坏帧，最后一行触发故障必须回滚整批、不发布游标。退出回收 schema。
func TestRepackRejectsInvalidFrames(t *testing.T) {
	db, _, o, keys, _ := repackFixture(t)
	ctx := t.Context()
	invalid := o
	var err error
	invalid.Preimages, err = ReadPreimages(strings.NewReader(strings.TrimPrefix(keys[0], historyPrefix) + " " + strings.Repeat("0", 64)))
	if err != nil {
		t.Fatal(err)
	}
	if p, e := Convert(ctx, db, invalid, "repack"); e != nil || p.Unbacked != 2 || p.Selected != 0 {
		t.Fatal("无有效备份的行被更新", p, e)
	}
	var original []byte
	if err = db.QueryRow("SELECT history_frame FROM kv WHERE id=$1", keys[0]).Scan(&original); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`CREATE FUNCTION reject_second_frame() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN IF right(NEW.id,1)='2' THEN NEW.history_sha256='bad'::bytea; END IF; RETURN NEW; END $$;
		CREATE TRIGGER reject_frame BEFORE UPDATE ON kv FOR EACH ROW EXECUTE FUNCTION reject_second_frame()`); err != nil {
		t.Fatal(err)
	}
	if p, e := Convert(ctx, db, o, "repack"); e == nil || p != nil {
		t.Fatal("写回损坏未中断批次")
	}
	var same bool
	if err = db.QueryRow("SELECT history_frame=$1 FROM kv WHERE id=$2", original, keys[0]).Scan(&same); err != nil || !same {
		t.Fatal("前一行没有随批次回滚", err)
	}
	if _, err = db.Exec("UPDATE kv SET history_sha256='bad'::bytea WHERE id=$1", keys[0]); err != nil {
		t.Fatal(err)
	}
	if p, e := EstimateRepack(ctx, db, o); e == nil || p != nil {
		t.Fatal("损坏摘要被当成有效试算")
	}
}

// TestRepackImageHistory 以固定种子的噪声 PNG 模拟带上下文的内联图片，验证不会放大存储。
// t 提供单独 PostgreSQL，记录试算前后的帧大小并校验原文和图像字节完全一致，退出后移除合成数据。
func TestRepackImageHistory(t *testing.T) {
	db, s, o, keys, _ := packFixture(t)
	img := image.NewGray(image.Rect(0, 0, 768, 768))
	random := rand.New(rand.NewPCG(41, 315))
	for i := range img.Pix {
		img.Pix[i] = byte(random.Uint32())
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	// 单张高熵 PNG 的 Base64 可能被首轮编码原样保留。添加多轮文字前缀，确保进入真实的已打包路径。
	value := `[{"type":"input_text","text":"` + strings.Repeat("Read the attached image. ", 2000) + `"},{"type":"input_image","image_url":"data:image/png;base64,` + base64.StdEncoding.EncodeToString(data.Bytes()) + `"}]`
	o.OnlyDigest = strings.TrimPrefix(keys[0], historyPrefix)
	o.RecordBytes = o.BatchBytes
	if _, err := db.Exec("UPDATE kv SET body=$1 WHERE id=$2", value, keys[0]); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	p, err := Convert(ctx, db, o, "pack")
	if err != nil || p.Selected != 1 {
		t.Fatalf("初次压缩失败 %+v %v", p, err)
	}
	o.Preimages, err = ReadPreimages(strings.NewReader(fmt.Sprintf("%s %x", o.OnlyDigest, sha256.Sum256([]byte(value)))))
	if err != nil {
		t.Fatal(err)
	}
	r, err := Convert(ctx, db, o, "repack")
	if err != nil || r.Kept+r.Selected != 1 {
		t.Fatal("图片处理异常", r, err)
	}
	var n int64
	if err = db.QueryRow("SELECT octet_length(history_frame) FROM kv WHERE id=$1", keys[0]).Scan(&n); err != nil || n > p.Frame {
		t.Fatal("图片帧变大", n, err)
	}
	if v, e := s.ReadHistory(ctx, keys[0], "fixture"); e != nil || v != value {
		t.Fatal("图片无法原样读取", e)
	}
	t.Logf("图片历史原文 %d B，原帧 %d B，维护后 %d B，写入 %d，保留 %d", len(value), p.Frame, n, r.Selected, r.Kept)
}
