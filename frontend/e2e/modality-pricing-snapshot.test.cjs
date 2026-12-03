const assert = require("node:assert/strict");
const test = require("node:test");
const { legacyModalitySnapshot } = require("./modality-pricing-snapshot.cjs");

const options = {
  runDir: "/tmp/isolated-modality",
  database: "xhub",
  modelID: "model_test123",
  modelName: "modality-catalog-123",
};

/** 验证旧快照夹具的合法读/删仅限定当前 schema、部署 ID、名称和目录身份；注入执行器，不接触真实数据库，无需清理。 */
test("legacy snapshot targets only the isolated matching deployment", () => {
  const calls = [];
  const fixture = legacyModalitySnapshot(options, {
    readFile: () => "e2e_123_456\n",
    execute: (command, args, config) => {
      calls.push({ command, args, config });
      return config.input.includes("UPDATE proxy_models")
        ? "1\n"
        : JSON.stringify({ rates: [{}, {}, {}, {}], revision: "frozen" });
    },
  });
  fixture.remove();
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.command, "docker");
    assert.ok(call.args.includes("ON_ERROR_STOP=1"));
    assert.match(call.config.input, /^SET search_path TO "e2e_123_456";/);
    assert.match(call.config.input, /WHERE id='model_test123' AND model_name='modality-catalog-123'/);
    assert.match(call.config.input, /base_model'='google\/gemini-3.1-flash-lite'/);
    assert.match(call.config.input, /pricing_source'='catalog'/);
    assert.doesNotMatch(call.config.input, /usage_events|request_logs/);
  }
});

/** 验证非测试 schema、库名/ID 注入和非本例部署名全部在执行 SQL 前失败；纯内存依赖，无文件或数据库副作用。 */
test("legacy snapshot refuses unsafe schemas and deployment identities", () => {
  for (const [overrides, schema] of [
    [{}, "public"],
    [{ database: "xhub;drop" }, "e2e_1_2"],
    [{ modelID: "model_' OR true" }, "e2e_1_2"],
    [{ modelName: "existing-customer-model" }, "e2e_1_2"],
    [{ runDir: "" }, "e2e_1_2"],
  ]) {
    assert.throws(
      () =>
        legacyModalitySnapshot(
          { ...options, ...overrides },
          { readFile: () => schema, execute: () => assert.fail("Unsafe SQL was executed") },
        ),
      /Invalid isolated|dedicated E2E/,
    );
  }
});

/** 验证缺少原快照或影响行数异常时不会伪装成功；仅模拟 SQL 返回值，正常浏览器流程负责最终删除部署。 */
test("legacy snapshot rejects missing evidence and unmatched writes", () => {
  for (const before of [
    { rates: null, revision: null },
    { rates: [{}, {}, {}, {}], revision: "" },
  ]) {
    const fixture = legacyModalitySnapshot(options, {
      readFile: () => "e2e_1_2",
      execute: (_command, _args, config) => {
        assert.doesNotMatch(config.input, /UPDATE/);
        return JSON.stringify(before);
      },
    });
    assert.throws(() => fixture.remove(), /existing four-rate/);
  }
  const fixture = legacyModalitySnapshot(options, {
    readFile: () => "e2e_1_2",
    execute: (_command, _args, config) =>
      config.input.includes("UPDATE") ? "" : JSON.stringify({ rates: [{}, {}, {}, {}], revision: "frozen" }),
  });
  assert.throws(() => fixture.remove(), /exactly one/);
});
