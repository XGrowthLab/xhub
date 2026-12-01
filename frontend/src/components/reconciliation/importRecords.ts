import Papa from "papaparse";

/** 读取 JSON 并保留数字词法原文；参数是单个 JSON 文本，返回数字字段均为字符串的对象。
 * 导入预览调用；先仅验证语法，再跳过完整字符串并引用数值，避免金额/大整数经过 IEEE-754 后提交。
 * 非法 JSON 直接抛错，不修复用户文件；字符串内数字、转义和用户文字均保持不变。 */
function parseExactJson(text: string): unknown {
  JSON.parse(text);
  const tokens = /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  return JSON.parse(text.replace(tokens, (token) => (token.startsWith('"') ? token : JSON.stringify(token))));
}

/** 解析管理员选取的账单文件；参数为正文与文件名，返回保持原字段的对象数组。
 * 供导入预览调用；不补零、不自动改金额，格式错误或超限抛出语义错误码，无网络副作用。 */
export function parseRecords(text: string, filename: string): Record<string, unknown>[] {
  if (text.length > 10_000_000) throw new Error("importTooLarge");
  const clean = text.replace(/^\uFEFF/, "").trim();
  if (!clean) throw new Error("invalidFile");
  let rows: unknown;
  if (/\.csv$/i.test(filename)) {
    const parsed = Papa.parse<Record<string, string>>(clean, { header: true, skipEmptyLines: "greedy" });
    if (parsed.errors.length) throw new Error("invalidFile");
    rows = parsed.data;
  } else {
    try {
      const parsed = parseExactJson(clean);
      rows = Array.isArray(parsed) ? parsed : (parsed as { data?: unknown })?.data;
      if (!Array.isArray(rows) && parsed && typeof parsed === "object") rows = [parsed];
    } catch {
      try {
        rows = clean
          .split(/\r?\n/)
          .filter((line) => line.trim())
          .map((line) => parseExactJson(line));
      } catch {
        throw new Error("invalidFile");
      }
    }
  }
  if (!Array.isArray(rows) || !rows.length || rows.length > 10000) throw new Error("invalidFile");
  if (rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("invalidFile");
  return rows as Record<string, unknown>[];
}

/** 将逗号分隔的范围输入规范为唯一非空值；参数为用户文本，返回稳定顺序数组，不修改原输入。 */
export function splitScope(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,，\n]/)
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
}
