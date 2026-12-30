"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LineChart, CartesianGrid, ResponsiveContainer, XAxis, YAxis, Line, Tooltip } from "recharts";
import { Settings2, RefreshCw, TrendingUp, ChevronRight } from "lucide-react";
import { quotaHref } from "./quotaAccess";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlyErrorNotice, MonthlySelect } from "./MonthlyControls";

import { covers, box, column, hint, useStudioText, type Operations, type Workspace } from "./studio";

type Pool = Workspace["pools"][number];
type PoolTarget = Pool | NonNullable<Workspace["pool_requests"]>[number];

/** 从团队选择项中取出有查看权限的额度快照。仅可申请的团队只有名称和阻塞原因，不得展示推测金额或查询历史。 */
function readablePool(target: PoolTarget): target is Pool {
  return !("request_block" in target);
}
export type PoolSample = {
  at: string;
  start: string;
  limit: number | null;
  assigned: number;
  used: number;
  mode: string;
};
const series = [
  ["limit", "#347bd3"],
  ["assigned", "#8261cf"],
  ["used", "#0d9584"],
] as const;

/** 将服务端快照投影为图表点，保持时序，缺失上限留空。无效日期不替代为今天，同一时刻取最后一次观察。 */
export function poolPoints(samples: PoolSample[]) {
  const points = new Map<number, PoolSample & { time: number }>();
  for (const sample of samples) {
    const time = Date.parse(sample.at);
    if (Number.isFinite(time)) points.set(time, { ...sample, time });
  }
  return Array.from(points.values()).sort((a, b) => a.time - b.time);
}

/** 供设置对话框预览三种来源。输入为团队、模式和拟填金额；累计上限允许明确取消，未指定时沿用原值。
 * 返回无效输入、上限和本期最低需求。累计模式的历史支出与在途预留由后台按实时预算树校验。 */
export function poolPreview(p: Pool, mode: string, value: string, unlimited?: boolean) {
  const lifetime = mode === "cumulative";
  const custom = lifetime && unlimited === false;
  const base = mode === "fixed" || custom ? Number(value) : p.derived ?? 0;
  const validAmount = Number.isFinite(base) && base >= 0 && base <= 1e12;
  const amountInvalid = !value.trim() || !validAmount;
  const invalid = (mode === "fixed" || custom) && amountInvalid;
  let limit: number | null = base + p.extra;
  if (lifetime) limit = custom ? base : p.original ?? null;
  if (lifetime && unlimited) limit = null;
  const minimum = Math.max(p.used ?? 0, p.assigned);
  return { invalid, limit, minimum, blocked: !lifetime && limit !== null && limit + 1e-9 < minimum };
}

/** 接收当前授权内的团队，返回此时无法申请的原因键。无返回值表示有满足条件的生效方案，写入时仍重新校验。 */
export function raiseBlock(pool: PoolTarget) {
  if (!readablePool(pool)) {
    if (pool.request_block === "cumulative") return "raiseCumulative";
    return pool.request_block ? "raiseNoPlan" : "";
  }
  if (pool.mode === "cumulative") return "raiseCumulative";
  if (!pool.count) return "raiseNoPlan";
  return "";
}

/** 供团队列表和详情辨别唯一的上限来源。旧数据若没有实际计入项也没有累计上限，不推断为汇总模式。 */
export function poolMode(p: Pool) {
  return p.mode || (p.count > 0 ? "plan" : "unset");
}

/** 根据团队和天数读取真实序列，聚焦或悬停可查数值。表格供键盘用户查看，不用示例填补旧版本没有记录的时段。 */
function PoolTrend({ ops, p }: { ops: Operations; p: Pool }) {
  const { s, locale, money } = useStudioText();
  // 非活动团队先查询最长范围。完全没有历史时隐藏整个趋势区；主动切换到较短的空区间仍可切回。
  const [days, setDays] = useState(p.active ? 30 : 90);
  const query = useQuery({
    queryKey: ["pool-history", ops.accessToken, ops.org.id, p.team, days],
    queryFn: () => monthlyAPI.poolHistory(ops.accessToken, ops.org.id, p.team, days),
    retry: false,
    refetchInterval: 60000,
  });
  const points = poolPoints(query.data?.trend ?? []);
  const noHistory = days === 90 && query.isSuccess && !points.length;
  if (!p.active && noHistory) return null;
  // 同一天内可能先下发再提额。各变动点等距排布，精确时刻还可在明细中查阅。
  const clock = new Intl.DateTimeFormat(locale, {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  /** 以北京时间标识横轴、提示框和可访问表格中的同一观测时刻。 */
  const tick = (time: number) => clock.format(new Date(time));
  return (
    <section className="space-y-4 border-t pt-4">
      <div className="flex flex-wrap justify-between items-center gap-3">
        <h4 className="font-semibold">{s("poolTrend")}</h4>
        <div className="flex rounded-lg border bg-muted/40 p-1">
          {[7, 30, 90].map((n) => (
            <button
              type="button"
              key={n}
              aria-pressed={days === n}
              className="px-3 py-1 text-xs font-medium rounded-md text-muted-foreground aria-pressed:bg-card aria-pressed:shadow-sm aria-pressed:text-foreground"
              onClick={() => setDays(n)}
            >
              {s("days", { n })}
            </button>
          ))}
        </div>
      </div>
      {!query.isError && points.length > 0 && (
        <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
          {series.map(([key, color]) => (
            <span className="inline-flex items-center gap-2" key={key}>
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
              {s("trend_" + key)}
            </span>
          ))}
        </div>
      )}
      {query.isError && (
        <>
          <MonthlyErrorNotice error={query.error} />
          <Button variant="outline" size="sm" onClick={() => query.refetch()}>
            {s("refresh")}
          </Button>
        </>
      )}
      {query.isPending && (
        <p role="status" className={hint}>
          {s("loading")}
        </p>
      )}
      {!query.isError && points.length > 0 && (
        <>
          <div className={hint}>
            {s(points.some((x) => x.mode === "reconstructed") ? "historyDerived" : "historySequence")}
          </div>
          <div className="h-56 w-full min-w-0 text-xs" role="group" aria-label={s("poolTrend")}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={points} margin={{ top: 8, right: 22, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="var(--border)" vertical={false} strokeDasharray="4 4" />
                <XAxis
                  dataKey="time"
                  type="category"
                  padding={{ left: 22, right: 22 }}
                  tickFormatter={tick}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={30}
                  tick={{ fill: "var(--muted-foreground)" }}
                />
                <YAxis
                  tickFormatter={money}
                  width={72}
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: "var(--muted-foreground)" }}
                />
                <Tooltip
                  labelFormatter={(v) => tick(Number(v))}
                  formatter={(v) => money(Number(v))}
                  contentStyle={{ backgroundColor: "var(--card)", borderRadius: 10, borderColor: "var(--border)" }}
                />
                {series.map(([key, color]) => (
                  <Line
                    key={key}
                    name={s("trend_" + key)}
                    type={key === "used" ? "linear" : "stepAfter"}
                    dataKey={key}
                    stroke={color}
                    strokeWidth={2.5}
                    dot={{ r: 3, strokeWidth: 1.5 }}
                    isAnimationActive={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">{s("observations", { n: points.length })}</summary>
            <div className="mt-2 max-h-56 overflow-auto">
              <table className="w-full text-right tabular-nums">
                <thead>
                  <tr>
                    <th className="text-left">{s("zone")}</th>
                    {series.map(([key]) => (
                      <th key={key}>{s("trend_" + key)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {points
                    .slice()
                    .reverse()
                    .map((point) => (
                      <tr key={point.time} className="border-t">
                        <td className="py-2 text-left">{tick(point.time)}</td>
                        {series.map(([key]) => (
                          <td key={key}>{point[key] == null ? "—" : money(point[key]!)}</td>
                        ))}
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
      {query.isSuccess && !points.length && <p className={hint}>{s("emptyTrend")}</p>}
    </section>
  );
}

/** 根据团队快照和弹窗内选中的来源、固定值、累计值、无限额标记生成待保存配置。
 * 返回统一金额预览和变更状态。切换来源即使总额相同也要保存；空值、越界或未选来源不能提交。 */
export function poolSettingChange(
  p: Pool,
  mode: string,
  { fixed, ceiling, unlimited }: { fixed: string; ceiling: string; unlimited: boolean },
) {
  const lifetime = mode === "cumulative";
  const value = lifetime ? ceiling : fixed;
  const result = poolPreview(p, mode, value, unlimited);
  const editAmount = mode === "fixed" || (lifetime && !unlimited);
  let unchanged = mode === "unset";
  if (mode === p.mode) {
    if (lifetime) unchanged = result.limit === (p.original ?? null);
    else unchanged = mode !== "fixed" || Number(value) === p.fixed;
  }
  const inactive = unchanged || result.invalid || result.blocked;
  return { lifetime, value, result, editAmount, inactive };
}

/** 由组织管理员在额度池设置单个团队的上限来源，输入工作区、读取时的团队和成功关闭回调。返回带校验的表单，冲突时保留输入，不发放个人额度。 */
function PoolSettings({ ops, p, close }: { ops: Operations; p: Pool; close: () => void }) {
  const { s, money } = useStudioText();
  const [mode, setMode] = useState(poolMode(p)),
    [fixed, setFixed] = useState(p.mode === "fixed" ? String(p.fixed ?? 0) : ""),
    [ceiling, setCeiling] = useState(String(p.original ?? "")),
    [unlimited, setUnlimited] = useState(p.original == null),
    [reason, setReason] = useState("");
  const { lifetime, value, result, editAmount, inactive } = poolSettingChange(p, mode, { fixed, ceiling, unlimited });
  const disabled = inactive || !reason.trim() || !p.fingerprint;
  const fmt = (amount?: number | null) => (amount == null ? s("noCeiling") : money(amount));
  const lifetimeInput = unlimited ? { clear_limit: true } : { cumulative_limit: Number(value) };
  const changedText =
    result.limit === p.limit
      ? s("sameCeiling", { n: fmt(p.limit) })
      : s("poolImpact", { from: fmt(p.limit), to: fmt(result.limit) });
  /** 只提交当前预览的方案、原因和版本；失败保留表单以便重试。 */
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (disabled || ops.busy || !p.manage) return;
    const policy = {
      action: "pool_policy",
      team: p.team,
      reason: reason.trim(),
      amount: mode === "fixed" ? Number(value) : 0,
      ...(lifetime ? lifetimeInput : {}),
      kind: mode,
      version: p.version,
      previous: p.fingerprint,
    };
    if (await ops.send(policy)) close();
  }
  return (
    <form className="space-y-4 rounded-xl border bg-muted/15 p-4" onSubmit={submit}>
      <fieldset>
        <legend className="font-semibold">{s("budgetSource")}</legend>
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          {["cumulative", "fixed", "plan"].map((k) => (
            <label
              key={k}
              className="flex items-start gap-2 cursor-pointer bg-card rounded-lg border p-3 has-checked:border-primary has-checked:bg-primary/5"
            >
              <input
                className="mt-1 accent-primary"
                name="mode"
                type="radio"
                checked={mode === k}
                onChange={() => setMode(k)}
              />
              <span>
                <b className="text-sm">{s("mode_" + k)}</b>
                <span className="block mt-1 text-xs leading-5 text-muted-foreground">
                  {s("help_" + k, { n: fmt(k === "cumulative" ? p.original : p.derived) })}
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {lifetime && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={unlimited}
            className="accent-primary"
            onChange={(e) => setUnlimited(e.target.checked)}
          />
          {s("unlimitedChoice")}
        </label>
      )}
      {editAmount && (
        <label className={column}>
          {s(lifetime ? "lifetimeAmount" : "fixedAmount")}
          <Input
            className="max-w-xs"
            type="number"
            min="0"
            step="0.01"
            max="1000000000000"
            required
            value={value}
            onChange={(e) => (lifetime ? setCeiling : setFixed)(e.target.value)}
          />
        </label>
      )}
      {mode !== "unset" && !result.invalid && (
        <div className="text-sm space-y-1">
          <b>{poolMode(p) === "unset" ? s("newCeiling", { n: fmt(result.limit) }) : changedText}</b>
          {mode === "plan" && <PlanBreakdown pool={p} />}
          <p className={hint}>{s(lifetime || p.active ? "changeNow" : "nextOnly")}</p>
          {result.blocked && (
            <p role="alert" className="text-destructive">
              {s("poolBlock", { n: money(result.minimum) })}
            </p>
          )}
        </div>
      )}
      <label className={column}>
        {s("poolReason")}
        <Input value={reason} onChange={(e) => setReason(e.target.value)} required maxLength={1000} />
      </label>
      <div className="flex flex-wrap gap-2 justify-end">
        <Button type="button" variant="outline" onClick={close}>
          {s("cancelPool")}
        </Button>
        <Button type="submit" disabled={disabled}>
          {s("savePool")}
        </Button>
      </div>
    </form>
  );
}

/** 团队额度池的主操作。只接收可发起申请的团队和当前工作区，选择团队后展示申请影响。
 * 已撤权团队直接移除，无有效方案时显示不可用原因。提交成功后关闭；冲突和校验失败保留输入。 */
function PoolRequest({ ops, teams }: { ops: Operations; teams: PoolTarget[] }) {
  const { s, money, date } = useStudioText();
  const [open, setOpen] = useState(false);
  const [selected, setTeam] = useState("");
  if (!teams.length) return null;
  const eligible = teams.filter((item) => !raiseBlock(item));
  const blocked = eligible.length === 0;
  const current = selected ? teams.find((t) => t.team === selected) : eligible[0];
  const details = !!selected && current && readablePool(current);
  const showLimit = details && !raiseBlock(current);
  const explanation = teams.every((t) => raiseBlock(t) === "raiseCumulative") ? "raiseCumulative" : "raiseNoPlan";
  /** 在当前团队提交提额申请。金额必须大于零，未提交成功时不丢失理由，不提前修改额度。 */
  async function request(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!current || raiseBlock(current) || ops.busy) return;
    const fields = new FormData(e.currentTarget);
    const reason = String(fields.get("reason") ?? "").trim();
    const amount = Number(fields.get("amount"));
    if (!reason || !(amount > 0)) return;
    const application = { action: "submit", kind: "department", team: current.team, reason, amount };
    if (await ops.send(application)) {
      setOpen(false);
      setTeam("");
    }
  }
  return (
    <>
      <Button
        disabled={blocked || ops.busy}
        aria-describedby={blocked ? "pool-request-block" : undefined}
        onClick={() => {
          setTeam(eligible.length === 1 ? eligible[0].team : "");
          setOpen(true);
        }}
      >
        <TrendingUp aria-hidden />
        {s("requestTeam")}
      </Button>
      {blocked && (
        <p className="basis-full text-sm text-muted-foreground sm:text-right" id="pool-request-block">
          {s(explanation)}
        </p>
      )}
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!ops.busy) setOpen(v);
        }}
      >
        <DialogContent className="monthly-surface max-h-[88dvh] overflow-auto">
          <DialogHeader>
            <DialogTitle>{s("requestTeam")}</DialogTitle>
            <DialogDescription>{s("poolRaiseRule")}</DialogDescription>
          </DialogHeader>
          <MonthlyErrorNotice error={ops.error} />
          <form onSubmit={request}>
            <fieldset className="grid min-w-0 gap-4" disabled={ops.busy}>
              {teams.length > 1 ? (
                <label className={column}>
                  {s("team")}
                  <MonthlySelect value={selected} required onChange={(e) => setTeam(e.target.value)}>
                    <option value="">{s("pickRaiseTeam")}</option>
                    {eligible.map((x) => (
                      <option key={x.team} value={x.team}>
                        {x.name}
                      </option>
                    ))}
                  </MonthlySelect>
                </label>
              ) : (
                <strong>{teams[0].name}</strong>
              )}
              {showLimit && (
                <div className="space-y-1 rounded-lg bg-muted/45 p-3 text-sm">
                  <b>{s("currentTeamLimit", { n: money(current.base + current.extra) })}</b>
                  <p>{s("raiseEnd", { date: date(current.end) })}</p>
                </div>
              )}
              {(!current || !!raiseBlock(current)) && (
                <p role="alert" className="text-destructive">
                  {s(current ? raiseBlock(current) : "denied")}
                </p>
              )}
              <label className={column}>
                {s("delta")}
                <Input type="number" min="0.0001" step="any" name="amount" required />
              </label>
              <label className={column}>
                {s("requestWhy")}
                <Input name="reason" required pattern=".*\S.*" maxLength={1000} />
              </label>
              <div className="flex gap-2 justify-end">
                <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                  {s("cancelPool")}
                </Button>
                <Button disabled={!selected || !current || !!raiseBlock(current)} type="submit">
                  {s("submit")}
                </Button>
              </div>
            </fieldset>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** 显示单个团队的可分配额度和三项明细。输入为授权快照，未配置的团队只展示空状态，历史消费单独标识。 */
function PoolMetrics({ p }: { p: Pool }) {
  const { s, money } = useStudioText();
  const mode = poolMode(p);
  const quiet = mode === "unset" && !p.assigned && !p.used;
  const metrics = [
    ["trend_limit", p.limit],
    ["trend_assigned", p.assigned],
    [mode === "cumulative" ? "lifetimeSpent" : "trend_used", mode === "cumulative" ? p.team_spent : p.used],
  ] as const;
  // 预设来源没有产生可支配余额；与已生效但全部用完的零余额分开显示。
  if (!p.active && (mode === "fixed" || mode === "plan")) {
    return (
      <p className="font-medium">
        {mode === "fixed" ? s("fixedPending", { n: money(p.fixed ?? p.base) }) : s("planPending")}
      </p>
    );
  }
  if (quiet) return <p className="text-sm text-muted-foreground">{s("mode_unset")}</p>;
  /** 接口缺少累计限额表示未设上限。消费数据缺失保持空值，不误报为零。 */
  function metric(key: string, v?: number | null) {
    if (key === "trend_limit" && (mode === "unset" || v == null)) return s("noCeiling");
    return v == null ? "—" : money(v);
  }
  return (
    <dl className="grid gap-y-4 gap-x-3 grid-cols-2 md:grid-cols-4">
      <div className="min-w-0">
        <dt className="text-sm font-medium">{s("trend_available")}</dt>
        <dd className="mt-1 text-xl font-semibold tabular-nums break-words text-primary">
          {p.limit == null || mode === "unset" ? s("noCeiling") : money(p.available)}
        </dd>
      </div>
      {metrics.map(([key, v]) => (
        <div className="min-w-0" key={key}>
          <dt className="text-sm text-muted-foreground">{s(key)}</dt>
          <dd className="mt-1 text-lg font-semibold tabular-nums break-words">{metric(key, v)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 返回单个团队的容量风险。团队列表和明细共用，暂停与超额必须始终可见，不能埋入折叠区。 */
function PoolWarning({ p }: { p: Pool }) {
  const { s, money } = useStudioText();
  const key = p.suspended ? "poolSuspended" : capacityState(p);
  return key ? (
    <p role="alert" className="font-medium text-destructive">
      {s(key, { n: money(-p.available) })}
    </p>
  ) : null;
}

/** 全部团队的概览。choices 只包括后端筛选的团队，choose 返回用于切换到详情的回调。
 * 每个团队独立校验可见信息，只有申请权的条目不能展示汇总数字。 */
function PoolOverview({ choices, choose }: { choices: PoolTarget[]; choose: (team: string) => void }) {
  const { s } = useStudioText();
  return (
    <div className="divide-y rounded-xl border">
      {choices.map((team) => (
        <article key={team.team} className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-semibold break-words">{team.name}</h3>
              {readablePool(team) && poolMode(team) !== "unset" && (
                <span className="rounded-md bg-muted px-2 py-1 text-xs font-medium">{s("mode_" + poolMode(team))}</span>
              )}
            </div>
            <Button
              variant="outline"
              aria-label={s("openTeamPool", { name: team.name })}
              onClick={() => choose(team.team)}
            >
              {s(readablePool(team) ? "poolView" : "pickRaiseTeam")}
              <ChevronRight aria-hidden />
            </Button>
          </div>
          {readablePool(team) ? (
            <>
              <PoolMetrics p={team} />
              <PoolWarning p={team} />
            </>
          ) : (
            <p className={hint}>{s("requestOnly")}</p>
          )}
        </article>
      ))}
    </div>
  );
}

/** 可读团队的当前额度和管理弹窗。p 为本次授权快照；切换团队时由父组件关闭，再次进入后重新核对版本。
 * 未激活的按期方案不展示生效后的金额，超限或暂停始终不隐藏。 */
function PoolDetail({
  p,
  ops,
  edit,
  setEdit,
}: {
  p: Pool;
  ops: Operations;
  edit: boolean;
  setEdit: (value: boolean) => void;
}) {
  const { s, money } = useStudioText();
  const mode = poolMode(p);
  const showSource = mode !== "unset" && (p.active || mode === "cumulative");
  return (
    <>
      <div className="rounded-xl bg-muted/30 border p-4 space-y-3">
        <PoolMetrics p={p} />
        <PoolWarning p={p} />
        {showSource && (
          <details className="border-t pt-3">
            <summary className="cursor-pointer font-medium">{s("ceilingFrom", { mode: s("mode_" + mode) })}</summary>
            {mode === "cumulative" && <p className={hint}>{s("spentToDate", { n: money(p.team_spent ?? 0) })}</p>}
            {mode === "plan" && <PlanBreakdown pool={p} />}
            {mode === "fixed" && (
              <p className={hint}>{s("splitPool", { base: money(p.base), extra: money(p.extra) })}</p>
            )}
          </details>
        )}
      </div>
      {p.manage && (
        <Dialog
          open={edit}
          onOpenChange={(v) => {
            if (!ops.busy) setEdit(v);
          }}
        >
          <DialogContent className="monthly-surface max-h-[88dvh] overflow-auto sm:max-w-3xl motion-reduce:animate-none">
            <DialogHeader>
              <DialogTitle>
                {s("editPool")} · {p.name}
              </DialogTitle>
              <DialogDescription>{s("poolSettingsHelp")}</DialogDescription>
            </DialogHeader>
            <MonthlyErrorNotice error={ops.error} />
            <fieldset disabled={ops.busy} className="min-w-0">
              <PoolSettings key={p.team + p.fingerprint} p={p} ops={ops} close={() => setEdit(false)} />
            </fieldset>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/** 团队管理里的额度池页面，输入为授权工作区及可选团队定位，返回汇总或详情。
 * 保留失效定位的拒绝提示，切换团队时重置表单。仅获提额权的负责人不会发起历史和来源明细查询。 */
export function PoolDashboard(ops: Operations & { initialTeam?: string }) {
  const { s } = useStudioText();
  const [id, setID] = useState(ops.initialTeam ?? ""),
    [edit, setEdit] = useState(false);
  const choices: PoolTarget[] = [
    ...ops.data.pools,
    ...(ops.data.pool_options ?? []),
    ...(ops.data.pool_requests ?? []),
  ].sort((a, b) => a.name.localeCompare(b.name));
  const all = id === "*";
  const p = id && !all ? choices.find((pool) => pool.team === id) : choices[0];
  /** 用团队标识切换当前视图。关闭原团队未提交的设置，不在另一个团队继续编辑。 */
  function choose(team: string) {
    setEdit(false);
    setID(team);
  }
  if (!p && id && !all)
    return (
      <div className={box}>
        <p role="alert">{s("denied")}</p>
        {!!choices.length && (
          <Button variant="outline" onClick={() => choose("*")}>
            {s("everyTeam")}
          </Button>
        )}
      </div>
    );
  if (!p) return <p className={box}>{s("emptyPools")}</p>;
  const visible = all ? choices : [p];
  const canRead = readablePool(p) && covers(ops.org, "pool.read", p.team);
  const requestable = visible.filter(
    (x) => ops.data.request_routes?.department?.includes(x.team) && covers(ops.org, "pool.request", x.team),
  );
  const details = !all && canRead;
  const hasHistory = details && (poolMode(p) !== "unset" || !!p.sources?.length);
  return (
    <section className={box}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          <span className="text-sm font-medium">{s("team")}</span>
          <MonthlySelect aria-label={s("team")} value={all ? "*" : p.team} onChange={(e) => choose(e.target.value)}>
            <option value="*">{s("everyTeam")}</option>
            {choices.map((x) => (
              <option value={x.team} key={x.team}>
                {x.name}
              </option>
            ))}
          </MonthlySelect>
        </div>
        <div className="flex flex-wrap gap-2 sm:justify-end">
          <Button variant="outline" onClick={() => ops.refresh()}>
            <RefreshCw aria-hidden />
            {s("refresh")}
          </Button>
          {details && p.manage && (
            <Button variant="outline" onClick={() => setEdit(true)}>
              <Settings2 aria-hidden />
              {s("editPool")}
            </Button>
          )}
          <PoolRequest key={id} ops={ops} teams={requestable} />
        </div>
      </div>
      {all && <PoolOverview choices={choices} choose={choose} />}
      {!all && !canRead && <p className={hint}>{s("requestOnly")}</p>}
      {details && <PoolDetail p={p} ops={ops} edit={edit} setEdit={setEdit} />}
      <PoolLedger org={ops.org} key={"ledger:" + id} pools={visible.filter(readablePool)} />
      {hasHistory && <PoolTrend key={"trend:" + p.team} ops={ops} p={p} />}
    </section>
  );
}

/** 设置弹窗从团队来源中取已生效且可核对的计入项，重叠周期各自计入。旧响应缺少标记时只接受精确匹配。 */
export function formContributions(pool: Pool) {
  return (pool.sources ?? []).filter(
    (r) =>
      r.count > 0 &&
      r.amount != null &&
      (r.active ??
        (Date.parse(r.start) === Date.parse(pool.start ?? "") && Date.parse(r.end) === Date.parse(pool.end))),
  );
}
/** 在更换池策略前展示选项计入额和部门获批增量，避免将个人额度或团队累计上限混入推算。 */
function PlanBreakdown({ pool }: { pool: Pool }) {
  const { s, money } = useStudioText();
  const rows = formContributions(pool);
  return (
    <div className="mt-3 rounded-xl bg-muted/35 p-3 space-y-2">
      {rows.map((r) => (
        <div className="flex gap-3 flex-wrap justify-between" key={r.form + r.option}>
          <span>
            {r.title} / {r.option}
          </span>
          <b>{s("poolMath", { unit: money(r.amount!), n: r.count, subtotal: money(r.amount! * r.count) })}</b>
        </div>
      ))}
      <p className="font-medium">
        {s("poolEquation", {
          base: money(pool.derived ?? 0),
          extra: money(pool.extra),
          sum: money((pool.derived ?? 0) + pool.extra),
        })}
      </p>
    </div>
  );
}
/** 将授权范围内的选项明细按团队和表单折成一行，保持选项的乘数可核对。未发放只累计人数，缺少计入配置的表单不能冒充零元。 */
export function poolFormRows(pools: Pool[]) {
  type Item = NonNullable<Pool["sources"]>[number];
  const result = [];
  for (const pool of pools) {
    const groups = new Map<string, Item[]>();
    for (const item of pool.sources ?? []) {
      const group = groups.get(item.form) ?? [];
      group.push(item);
      groups.set(item.form, group);
    }
    for (const [form, group] of groups) {
      const issued = group.filter((o) => o.count > 0);
      const known = issued.length > 0 && issued.every((o) => o.amount != null);
      result.push({
        team: pool.team,
        name: pool.name,
        form,
        title: group[0].title,
        start: group[0].start,
        end: group[0].end,
        issued,
        pending: group.reduce((n, o) => n + o.pending, 0),
        amount: known ? issued.reduce((sum, o) => sum + o.amount! * o.count, 0) : null,
        assigned: issued.reduce((sum, o) => sum + o.assigned, 0),
        spent: issued.reduce((sum, o) => sum + o.spent, 0),
      });
    }
  }
  return result.sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
}

/** 在团队卡片和明细共用同一额度提示。无上限、未启用和尚有可分配金额时不提示；已超额显示差额。 */
export function capacityState(pool: Pool) {
  if (pool.limit == null || pool.suspended) return "";
  if (!pool.active && pool.mode !== "cumulative") return "";
  const configured = pool.mode === "fixed" || pool.mode === "cumulative";
  const hasBalance = pool.limit || pool.assigned || pool.used;
  if (!configured && !hasBalance && !pool.count) return "";
  if (pool.available < -1e-9) return "shortPool";
  return pool.available < 1e-9 ? "poolAtLimit" : "";
}

/** 按可见团队和表单列出来源、已下发与已结算。仅在当前组织对相应团队有方案查看权时提供详情链接。
 * 筛选只缩小明细范围，不能把不同团队的余额合并使用。点击链接后服务端继续按具体方案复核。 */
function PoolLedger({ pools, org }: { pools: Pool[]; org: Operations["org"] }) {
  const { s, date, money } = useStudioText();
  const [form, select] = useState("");
  const rows = poolFormRows(pools);
  if (!rows.length) return null;
  const list = rows.filter((r) => !form || r.form === form);
  const forms = new Map(rows.map((r) => [r.form, r.title]));
  return (
    <section className="border-t pt-5 space-y-3">
      <header className="flex items-center justify-between gap-3 flex-wrap">
        <h4 className="font-semibold">{s("sourceLedger")}</h4>
        <MonthlySelect aria-label={s("sourceForm")} value={form} onChange={(e) => select(e.target.value)}>
          <option value="">{s("everyForm")}</option>
          {Array.from(forms).map(([k, n]) => (
            <option key={k} value={k}>
              {n}
            </option>
          ))}
        </MonthlySelect>
      </header>
      <div className="rounded-xl border overflow-auto max-h-96">
        <table className="text-sm w-full text-left min-w-[650px]">
          <thead className="sticky top-0 bg-card shadow-sm">
            <tr>
              {["teamAndForm", "unitPool", "addedPool", "trend_assigned", "formSpent"].map((key, i) => (
                <th key={key} className={"p-3 text-muted-foreground font-medium " + (i > 1 ? "text-right" : "")}>
                  {s(key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {list.map((r) => (
              <tr key={r.team + ":" + r.form} className="tabular-nums">
                <td className="p-3">
                  <b>{r.name}</b>
                  <div>
                    {r.form && (covers(org, "form.read", r.team) || covers(org, "cycle.confirm", r.team)) ? (
                      <a href={quotaHref("plans", org.id, r.form)} className="font-medium text-primary hover:underline">
                        {r.title}
                        <span aria-hidden> ↗</span>
                      </a>
                    ) : (
                      r.title
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {date(r.start)} — {date(r.end)}
                  </p>
                </td>
                <td className="p-3">
                  {r.issued.map((o, i) => (
                    <div key={i} className="flex flex-wrap items-center justify-between gap-2 py-0.5">
                      <span>{o.option}</span>
                      <span className="text-muted-foreground">
                        {o.amount != null
                          ? s("optionMultiplier", { n: o.count, unit: money(o.amount) })
                          : s("issuedPeople", { n: o.count })}
                      </span>
                    </div>
                  ))}
                  {r.pending > 0 && <span className="text-muted-foreground">{s("unpaidRows", { n: r.pending })}</span>}
                </td>
                <td className="p-3 text-right font-semibold">{r.amount != null ? money(r.amount) : "—"}</td>
                <td className="p-3 text-right">{r.issued.length ? money(r.assigned) : "—"}</td>
                <td className="p-3 text-right">
                  {!r.issued.length && "—"}
                  {r.issued.length > 0 && (r.issued.some((o) => o.shared) ? s("sharedSpend") : money(r.spent))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details className="space-y-2 text-sm">
        <summary className="w-fit cursor-pointer font-medium text-muted-foreground">{s("sourceGuide")}</summary>
        <p className={hint}>{s("sourceHelp")}</p>
      </details>
    </section>
  );
}
