const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

/** 生成只操作本轮专属部署的旧快照夹具；参数含运行目录、数据库名和真实创建返回的身份，依赖仅供单元隔离。
 * 返回 read/remove 方法；拒绝非 e2e schema、非法库名/身份和未冻结部署，绝不回落 public 或输出凭据。
 * 浏览器回归调用后仍通过真实价格确认接口更新；最终删除该部署，运行器回收整个专属 schema。 */
function legacyModalitySnapshot(options, dependencies = {}) {
  const readFile = dependencies.readFile || readFileSync;
  const execute = dependencies.execute || execFileSync;
  const { runDir, database = "xhub", modelID, modelName } = options;
  const invalidDatabase = !runDir || !/^[a-z][a-z0-9_]*$/.test(database);
  const invalidModel = !/^model_[a-zA-Z0-9_-]+$/.test(modelID) || !/^modality-catalog-\d+$/.test(modelName);
  if (invalidDatabase || invalidModel) {
    throw new Error("Invalid isolated modality fixture identity");
  }
  const schema = readFile(join(runDir, "schema.txt"), "utf8").trim();
  if (!/^e2e_\d+_\d+$/.test(schema)) throw new Error("Expected a dedicated E2E schema");
  const where = `id='${modelID}' AND model_name='${modelName}' AND model_info_json::jsonb->>'base_model'='google/gemini-3.1-flash-lite' AND model_info_json::jsonb->>'pricing_source'='catalog'`;
  /** 在已验证的单一 schema 执行固定 SQL，返回去空白输出；仅内部 read/remove 调用，错误直接阻止测试。 */
  const sql = (statement) =>
    execute(
      "docker",
      ["exec", "-i", "xhub-postgres", "psql", "-X", "-U", "xhub", "-d", database, "-qAt", "-v", "ON_ERROR_STOP=1"],
      {
        input: `SET search_path TO "${schema}";\n${statement}`,
        encoding: "utf8",
      },
    ).trim();
  /** 读取当前部署的价格证据，不返回 api_key 等参数；空行或非法 JSON 立即失败，不作免费或缺价推断。 */
  const read = () =>
    JSON.parse(
      sql(
        `SELECT json_build_object('rates',litellm_params_json::jsonb->'rates','revision',model_info_json::jsonb->>'market_price_revision')::text FROM proxy_models WHERE ${where};`,
      ),
    );
  /** 仅移除本例部署的 rates/revision 模拟升级前数据；前置必须已冻结，影响行数严格为一，原用量账单保持不动。 */
  const remove = () => {
    const before = read();
    const missingRates = !Array.isArray(before.rates) || before.rates.length !== 4;
    const missingRevision = typeof before.revision !== "string" || !before.revision;
    if (missingRates || missingRevision) throw new Error("Expected an existing four-rate deployment snapshot");
    const changed = sql(
      `UPDATE proxy_models SET litellm_params_json=(litellm_params_json::jsonb - 'rates')::text,model_info_json=(model_info_json::jsonb - 'market_price_revision')::text WHERE ${where} RETURNING 1;`,
    );
    if (changed !== "1") throw new Error("Expected exactly one isolated deployment to change");
  };
  return { read, remove };
}

module.exports = { legacyModalitySnapshot };
