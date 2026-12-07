package exportxlsx

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"io"
	"math"
	"strings"
	"testing"
)

// TestWorkbookRoundTrip 验证中英文、多工作表、数值及恶意公式前缀可安全读取；全部数据在内存中无需清理。
func TestWorkbookRoundTrip(t *testing.T) {
	data, err := Workbook([]Sheet{{Name: "员工选择", Rows: [][]Cell{{Text("姓名"), Text("Amount USD")}, {Text(`=HYPERLINK("https://example.com")`), Number(1000.25)}, {Text("中文 & <raw>\n\x00"), Text("+SUM(A1)")}}}, {Name: "Metadata", Rows: [][]Cell{{Text("Version"), Number(2)}}}})
	if err != nil {
		t.Fatal(err)
	}
	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, file := range reader.File {
		r, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(r)
		r.Close()
		if err != nil {
			t.Fatal(err)
		}
		decoder := xml.NewDecoder(bytes.NewReader(b))
		for {
			_, err := decoder.Token()
			if err == io.EOF {
				break
			}
			if err != nil {
				t.Fatalf("工作表 XML 不合法 %s: %v", file.Name, err)
			}
		}
		files[file.Name] = string(b)
	}
	sheet := files["xl/worksheets/sheet1.xml"]
	if strings.Contains(sheet, "<f>") || !strings.Contains(sheet, `<v>1000.25</v>`) || !strings.Contains(sheet, `t="inlineStr"`) || !strings.Contains(sheet, "中文 &amp; &lt;raw&gt;") || !strings.Contains(sheet, "�") {
		t.Fatalf("导出必须保留文本与金额且不能生成公式: %s", sheet)
	}
	if !strings.Contains(files["xl/workbook.xml"], `name="员工选择"`) || !strings.Contains(sheet, `ref="A1:B3"`) || len(files) != 6 {
		t.Fatal("缺少工作表关系、筛选区或中文工作表名称")
	}
}

// TestWorkbookRejectsInvalid 验证非法表名、重复名称和非有限金额被拒绝，避免生成损坏文件；无需外部依赖和清理。
func TestWorkbookRejectsInvalid(t *testing.T) {
	for name, sheets := range map[string][]Sheet{
		"empty": nil, "name": {{Name: "bad/name"}}, "duplicate": {{Name: "same"}, {Name: "SAME"}},
		"nan":      {{Name: "Data", Rows: [][]Cell{{Number(math.NaN())}}}},
		"infinite": {{Name: "Data", Rows: [][]Cell{{Number(math.Inf(1))}}}},
		"text":     {{Name: "Data", Rows: [][]Cell{{Text(strings.Repeat("x", 32768))}}}},
		"columns":  {{Name: "Data", Rows: [][]Cell{make([]Cell, 16385)}}},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Workbook(sheets); err == nil {
				t.Fatal("非法导出输入未被拒绝")
			}
		})
	}
}

// TestColumnName 验证 Excel 单字母、跨字母及最大列边界，前置为有效列号；无副作用。
func TestColumnName(t *testing.T) {
	for input, want := range map[int]string{1: "A", 26: "Z", 27: "AA", 702: "ZZ", 703: "AAA", 16384: "XFD"} {
		if got := columnName(input); got != want {
			t.Fatalf("列 %d: %s != %s", input, got, want)
		}
	}
}

// TestValidateText 验证独立预检与工作簿使用相同的文本边界，中文按字符计数；无文件或数据库清理。
func TestValidateText(t *testing.T) {
	for _, value := range []string{"", "原始姓名", strings.Repeat("中", 32767)} {
		if err := ValidateText(value); err != nil {
			t.Fatalf("合法单元格文本被拒绝: %v", err)
		}
	}
	if err := ValidateText(strings.Repeat("中", 32768)); err == nil {
		t.Fatal("超长原始文本必须在保存导出快照前可被识别")
	}
}

// TestWorkbookPreservesEscapedLiterals 验证 OOXML 保留用户的转义形状字面量，含相邻和共享下划线；无需外部文件。
func TestWorkbookPreservesEscapedLiterals(t *testing.T) {
	for input, want := range map[string]string{
		"A_x0041_B":     "A_x005F_x0041_B",
		"_x005F_":       "_x005F_x005F_",
		"_x0041_x000A_": "_x005F_x0041_x005F_x000A_",
		"_xGGGG_ & 中文":  "_xGGGG_ &amp; 中文",
	} {
		body, err := worksheet([][]Cell{{Text(input)}})
		if err != nil || !strings.Contains(body, ">"+want+"</t>") {
			t.Fatalf("Excel字面量 %q 被改变: %s / %v", input, body, err)
		}
	}
}
