// Package exportxlsx 生成不包含公式、宏或外部链接的轻量 XLSX，供管理报表导出使用。
package exportxlsx

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Cell 表示文本或数值单元格；Number 非空时写数值，Text 始终作为原样文本而非公式解释。
type Cell struct {
	Text   string
	Number *float64
}

// Sheet 是一张工作表；第一行为列标题，Rows 包括标题和数据，调用者负责数据授权及本地化。
type Sheet struct {
	Name string
	Rows [][]Cell
}

// Text 创建安全的文本单元格；参数原样保留，导出时清理 XML 不允许的控制字符，无副作用。
func Text(value string) Cell { return Cell{Text: value} }

// Number 创建数值单元格；参数必须有限，非有限值在 Workbook 返回错误，不静默转成零。
func Number(value float64) Cell { return Cell{Number: &value} }

// ValidateText 校验 Excel 单元格可承载的原始文本长度；领域导出在持久化快照前调用，避免保存不可下载版本。
// 返回超限错误或 nil；不截断、不翻译原始值，与 Workbook 使用相同规则，无副作用。
func ValidateText(value string) error {
	if utf8.RuneCountInString(value) > 32767 {
		return errors.New("worksheet cell length exceeded")
	}
	return nil
}

var ooxmlLiteralToken = regexp.MustCompile(`^_x[0-9a-fA-F]{4}_$`)

// Workbook 将已授权且已本地化的工作表编码成 XLSX；返回完整文件或验证/编码错误。
// 报表 HTTP 下载调用；仅在内存中生成 ZIP，不触碰磁盘、不执行公式、不写任何业务数据。
func Workbook(sheets []Sheet) ([]byte, error) {
	if len(sheets) == 0 || len(sheets) > 32 {
		return nil, errors.New("invalid worksheet count")
	}
	var out bytes.Buffer
	writer := zip.NewWriter(&out)
	add := func(name, body string) error {
		file, err := writer.Create(name)
		if err == nil {
			_, err = file.Write([]byte(body))
		}
		return err
	}
	const declaration = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
	const ns = `http://schemas.openxmlformats.org/spreadsheetml/2006/main`
	types := declaration + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
	book := declaration + `<workbook xmlns="` + ns + `" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>`
	rels := declaration + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
	seen := map[string]bool{}
	for index, sheet := range sheets {
		key := strings.ToLower(sheet.Name)
		if sheet.Name == "" || utf8.RuneCountInString(sheet.Name) > 31 || strings.ContainsAny(sheet.Name, `[]:*?/\`) || seen[key] {
			return nil, errors.New("invalid or duplicate worksheet name")
		}
		seen[key] = true
		body, err := worksheet(sheet.Rows)
		if err != nil {
			return nil, err
		}
		id := index + 1
		if err := add(fmt.Sprintf("xl/worksheets/sheet%d.xml", id), declaration+body); err != nil {
			return nil, err
		}
		types += fmt.Sprintf(`<Override PartName="/xl/worksheets/sheet%d.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`, id)
		book += fmt.Sprintf(`<sheet name="%s" sheetId="%d" r:id="rId%d"/>`, escape(sheet.Name), id, id)
		rels += fmt.Sprintf(`<Relationship Id="rId%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet%d.xml"/>`, id, id)
	}
	files := []struct{ name, body string }{
		{"[Content_Types].xml", types + `</Types>`},
		{"xl/workbook.xml", book + `</sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", rels + `</Relationships>`},
		{"_rels/.rels", declaration + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`},
	}
	for _, file := range files {
		if err := add(file.name, file.body); err != nil {
			return nil, err
		}
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// worksheet 编码一张工作表并冻结标题行；参数必须在 XLSX 行列及文本长度限制内。
// Workbook 调用，数值非法时返回错误；文本以 inlineStr 编码，避免员工输入触发 Excel 公式。
func worksheet(rows [][]Cell) (string, error) {
	if len(rows) > 1048576 {
		return "", errors.New("worksheet row limit exceeded")
	}
	var out strings.Builder
	out.WriteString(`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>`)
	maxCols := 0
	for rowIndex, row := range rows {
		if len(row) > 16384 {
			return "", errors.New("worksheet column limit exceeded")
		}
		maxCols = max(maxCols, len(row))
		fmt.Fprintf(&out, `<row r="%d">`, rowIndex+1)
		for colIndex, cell := range row {
			ref := columnName(colIndex+1) + strconv.Itoa(rowIndex+1)
			if cell.Number != nil {
				if math.IsNaN(*cell.Number) || math.IsInf(*cell.Number, 0) {
					return "", errors.New("non-finite worksheet number")
				}
				fmt.Fprintf(&out, `<c r="%s"><v>%s</v></c>`, ref, strconv.FormatFloat(*cell.Number, 'f', -1, 64))
			} else {
				if err := ValidateText(cell.Text); err != nil {
					return "", err
				}
				fmt.Fprintf(&out, `<c r="%s" t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>`, ref, escape(cell.Text))
			}
		}
		out.WriteString(`</row>`)
	}
	out.WriteString(`</sheetData>`)
	if len(rows) > 1 && maxCols > 0 {
		fmt.Fprintf(&out, `<autoFilter ref="A1:%s%d"/>`, columnName(maxCols), len(rows))
	}
	out.WriteString(`</worksheet>`)
	return out.String(), nil
}

// columnName 将从 1 开始的列号转换为 Excel 地址；仅由已校验范围的 worksheet 调用，无副作用。
func columnName(column int) string {
	var result string
	for column > 0 {
		column--
		result = string(rune('A'+column%26)) + result
		column /= 26
	}
	return result
}

// escape 转义 XML 文本和属性；非法控制字符替换为 U+FFFD，保留中文、换行和空白。
// 类似 _x0041_ 的用户字面量须额外转义前导下划线，避免 Excel 将其解码成其他字符。
// Workbook 与 worksheet 调用；返回可安全写入 XML 的字符串，不改变调用方原始数据。
func escape(value string) string {
	value = strings.Map(func(r rune) rune {
		if r == '\t' || r == '\n' || r == '\r' || r >= 0x20 && r <= 0xd7ff || r >= 0xe000 && r <= 0xfffd || r >= 0x10000 && r <= 0x10ffff {
			return r
		}
		return '\ufffd'
	}, value)
	var literal strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] == '_' && i+7 <= len(value) && ooxmlLiteralToken.MatchString(value[i:i+7]) {
			literal.WriteString("_x005F_")
		} else {
			literal.WriteByte(value[i])
		}
	}
	var out bytes.Buffer
	_ = xml.EscapeText(&out, []byte(literal.String()))
	return out.String()
}
