import { describe, expect, it } from "vitest";
import { parseRecords, splitScope } from "./importRecords";

describe("账单导入解析", () => {
  /** 验证 JSON 与 NDJSON 的大整数、微额、科学计数和字符串转义均保留；纯解析，不创建外部资源。 */
  it.each(["bills.json", "bills.ndjson"])("preserves exact numeric evidence in %s", (filename) => {
    const record =
      '{"id":9007199254740993,"actual_cost":0.000000000000000000123456789,"quota":1.25e+3,"zero":0,"note":"用户\\"123"}';
    const rows = parseRecords(filename.endsWith(".ndjson") ? record + "\n" + record : "[" + record + "]", filename);
    const expected = {
      id: "9007199254740993",
      actual_cost: "0.000000000000000000123456789",
      quota: "1.25e+3",
      zero: "0",
      note: '用户"123',
    };
    expect(rows[0]).toEqual(expected);
  });
  /** 验证 CSV 十进制原文和用户文字不被改写；纯内存输入，无外部资源需清理。 */
  it("preserves CSV money, zero and original text", () => {
    expect(
      parseRecords("request_id,actual_cost,model\na,0.000000000123,用户模型\nb,0,English model", "bills.csv"),
    ).toEqual([
      { request_id: "a", actual_cost: "0.000000000123", model: "用户模型" },
      { request_id: "b", actual_cost: "0", model: "English model" },
    ]);
  });
  /** 验证 JSON 数组和 NDJSON 不补缺失字段；正常与 BOM 边界均在内存处理。 */
  it("reads JSON and NDJSON without inventing missing fields", () => {
    expect(parseRecords('\uFEFF[{"request_id":"a"}]', "bills.json")).toEqual([{ request_id: "a" }]);
    expect(parseRecords('{"id":"a"}\n{"id":"b"}', "bills.ndjson")).toHaveLength(2);
  });
  /** 验证空文件、损坏数据、标量和超限失败；错误不产生部分成功记录，无清理副作用。 */
  it.each(["", "not JSON", "null", "3", "[null]", "[]", "[[]]"])("rejects invalid input %s", (value) => {
    expect(() => parseRecords(value, "bills.json")).toThrow("invalidFile");
  });
  /** 验证大文件和超过行数上限不进入导入；临时字符串由测试结束回收。 */
  it("rejects oversized data", () => {
    expect(() => parseRecords(" ".repeat(10_000_001), "bills.csv")).toThrow("importTooLarge");
    expect(() =>
      parseRecords(JSON.stringify(Array.from({ length: 10001 }, () => ({ id: "a" }))), "bills.json"),
    ).toThrow("invalidFile");
  });
  /** 验证范围去空白、去重且保留用户文字；空输入为显式空范围，纯内存无需清理。 */
  it("normalizes scope without changing identifiers", () => {
    expect(splitScope(" one,one， 用户\ntwo ")).toEqual(["one", "用户", "two"]);
    expect(splitScope(" , \n")).toEqual([]);
  });
});
