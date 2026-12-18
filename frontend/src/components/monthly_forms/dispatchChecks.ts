import type { Dispatch, Operations } from "./studio";
import type { MonthlyForm } from "./types";
/** 根据可见的选项和团队池估算本批缺口，供发放员先复核基础方案。缺少权限、跨期累计或缺失快照时不猜测，实际结果仍由后台预检决定。 */
export function poolRisks(rows: Dispatch[], pools: Operations["data"]["pools"], forms: MonthlyForm[]) {
  const index = new Map(pools.map((p) => [p.team, p]));
  const choices = new Map(forms.map((f) => [f.id, new Map(f.options.map((o) => [o.id, o.pool_usd]))]));
  const groups = new Map<string, { name: string; cost: number; available: number; unknown: boolean }>();
  for (const row of rows) {
    const p = index.get(row.team);
    if (!p || row.granted || !row.confirm) continue;
    const key = JSON.stringify([row.team, row.start]);
    const here = Date.parse(row.start) === Date.parse(p.start ?? "");
    if (p.mode === "cumulative" && (!here || p.limit == null)) continue;
    const nextBase = p.mode === "fixed" ? p.fixed ?? 0 : 0;
    const group = groups.get(key) ?? {
      name: row.team_name,
      cost: 0,
      available: here ? p.available : nextBase,
      unknown: false,
    };
    group.cost += row.amount;
    if (p.mode !== "fixed" && p.mode !== "cumulative") {
      const contribution = choices.get(row.form)?.get(row.option);
      if (contribution == null) group.unknown = true;
      else group.available += contribution;
    }
    groups.set(key, group);
  }
  return Array.from(groups.values())
    .filter((x) => !x.unknown && x.cost > x.available + 1e-9)
    .map(({ name, cost, available }) => ({ name, cost, available }));
}

type RecordItem = Operations["data"]["history"][number];
/** 仅匹配同表同人、不同批次且成功的回执；不以金额或姓名猜测恢复来源。相同时间戳由服务端当前状态兜底。 */
export function deliveryProof(failed: RecordItem, items: RecordItem[]) {
  return items.find(
    (x) =>
      x.form === failed.form &&
      x.user === failed.user &&
      x.batch !== failed.batch &&
      x.state === "applied" &&
      Date.parse(x.updated_at) >= Date.parse(failed.updated_at),
  );
}

/** 在发布前按已授权名单和选项估算最坏情况。固定上限按下期整额，累计模式只看尚未消费额。方案池比较同一选项的下发值与计入值。
 * 不读取未授权团队、不推算个人选择，不把本期获批增量带到下期。本次试算不替代跨表预检。
 */
export function draftRisks(
  org: Operations["org"],
  form: MonthlyForm,
  options: MonthlyForm["options"],
  pools: Operations["data"]["pools"],
) {
  const ids = new Set(form.user_ids),
    scoped = new Set(form.team_ids);
  const members =
    form.preview ??
    org.members?.filter((m) => (!ids.size || ids.has(m.id)) && (!scoped.size || scoped.has(m.team_id ?? "")));
  if (!members || !options.length) return [];
  const counts = new Map<string, number>();
  for (const member of members) if (member.team_id) counts.set(member.team_id, 1 + (counts.get(member.team_id) ?? 0));
  const risks: { id: string; name: string; choice: string; count: number; gap: number }[] = [];
  for (const team of pools) {
    const count = counts.get(team.team);
    if (!count) continue;
    let limit: number | undefined;
    if (team.mode === "fixed") limit = team.fixed ?? 0;
    if (team.mode === "cumulative") {
      if (team.limit == null) continue;
      limit = Math.max(0, team.limit - (team.team_spent ?? 0));
    }
    let gap = 1e-9,
      choice = "";
    for (const o of options) {
      if (o.amount_usd == null || (limit == null && o.pool_usd == null)) continue;
      const delta = o.amount_usd * count - (limit ?? (o.pool_usd ?? 0) * count);
      if (delta > gap) {
        gap = delta;
        choice = o.label;
      }
    }
    if (choice) risks.push({ id: team.team, name: team.name, choice, count, gap });
  }
  return risks;
}

/** 列表缩短时保住视口内的原有占位，防止浏览器强制回滚。输入状态、页面中面板的坐标和可视高度；无面板或清空筛选返回零。 */
export function retainedHeight(filter: string, bounds: Pick<DOMRect, "top" | "height"> | undefined, viewport: number) {
  if (!bounds || !filter) return 0;
  return Math.max(0, Math.ceil(Math.min(bounds.height, viewport - bounds.top)));
}
