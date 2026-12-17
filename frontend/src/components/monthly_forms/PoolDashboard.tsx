"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LineChart, CartesianGrid, ResponsiveContainer, XAxis, YAxis, Line, Tooltip } from "recharts";
import { Settings2, RefreshCw } from "lucide-react";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlyErrorNotice, MonthlySelect } from "./MonthlyControls";
import { PoolCards } from "./StudioInbox";
import { box, column, hint, useStudioText, type Operations, type Workspace } from "./studio";

type Pool = Workspace["pools"][number];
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

/** 计算拟议上限与当前最低需要额，供管理员预览；历史累计不清零，最终容量仍由写事务复核。 */
export function poolPreview(p: Pool, mode: string, value: string) {
  const base = mode === "fixed" ? Number(value) : p.derived ?? 0;
  const invalid = mode === "fixed" && (!value.trim() || !Number.isFinite(base) || base < 0 || base > 1e12);
  const limit = mode === "cumulative" ? p.original ?? null : base + p.extra;
  const minimum = Math.max(p.used ?? 0, p.assigned);
  return { invalid, limit, minimum, blocked: mode !== "cumulative" && limit !== null && limit + 1e-9 < minimum };
}

/** 根据团队和天数读取真实序列，聚焦或悬停可查数值。表格供键盘用户查看，不用示例填补旧版本没有记录的时段。 */
function PoolTrend({ ops, p }: { ops: Operations; p: Pool }) {
  const { s, locale, money } = useStudioText();
  const [days, setDays] = useState(30);
  const query = useQuery({
    queryKey: ["pool-history", ops.accessToken, ops.org.id, p.team, days],
    queryFn: () => monthlyAPI.poolHistory(ops.accessToken, ops.org.id, p.team, days),
    retry: false,
    refetchInterval: 60000,
  });
  const points = poolPoints(query.data?.trend ?? []);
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
      <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
        {series.map(([key, color]) => (
          <span className="inline-flex items-center gap-2" key={key}>
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
            {s("trend_" + key)}
          </span>
        ))}
      </div>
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

/** 只允许组织管理员显式更换来源，使用版本、快照和原因保存；后台冲突时不关闭编辑区，不发放个人额度。 */
function PoolSettings({ ops, p, close }: { ops: Operations; p: Pool; close: () => void }) {
  const { s, money } = useStudioText();
  const [mode, setMode] = useState(p.mode || "plan"),
    [value, setValue] = useState(p.mode === "fixed" ? String(p.fixed ?? 0) : ""),
    [reason, setReason] = useState("");
  const result = poolPreview(p, mode, value);
  const fmt = (amount?: number | null) => (amount == null ? s("noCeiling") : money(amount));
  /** 只提交当前预览的方案、原因和版本；失败保留表单以便重试。 */
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (ops.busy || !reason.trim() || result.blocked || result.invalid || !p.manage || !p.fingerprint) return;
    if (
      await ops.send({
        action: "pool_policy",
        team: p.team,
        reason: reason.trim(),
        amount: mode === "fixed" ? Number(value) : 0,
        kind: mode,
        version: p.version,
        previous: p.fingerprint,
      })
    )
      close();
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
      {mode === "fixed" && (
        <label className={column}>
          {s("fixedAmount")}
          <Input
            className="max-w-xs"
            type="number"
            min="0"
            step="0.01"
            max="1000000000000"
            required
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
      )}
      {!result.invalid && (
        <div className="text-sm space-y-1">
          <b>{s("poolImpact", { from: fmt(p.limit), to: fmt(result.limit) })}</b>
          <p className={hint}>{s(p.active ? "changeNow" : "nextOnly")}</p>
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
        <Button type="submit" disabled={result.invalid || result.blocked || !reason.trim() || !p.fingerprint}>
          {s("savePool")}
        </Button>
      </div>
    </form>
  );
}

/** 工作区独立部门池。筛选同一时间只展示一个团队，切换时卸载旧输入，管理及提额分别按授权显示。 */
export function PoolDashboard(ops: Operations & { initialTeam?: string }) {
  const { s, date, money } = useStudioText();
  const [id, setID] = useState(ops.initialTeam ?? ""),
    [edit, setEdit] = useState(false);
  const choices = [...ops.data.pools, ...(ops.data.pool_options ?? [])];
  const p = choices.find((p) => p.team === id) ?? choices[0];
  if (!p) return <p className={box}>{s("emptyPools")}</p>;
  const cumulative = p.mode === "cumulative";
  const metrics = [
    ["limit", p.limit],
    ["assigned", p.assigned],
    ["used", p.used],
    ["available", p.limit === null ? null : p.available],
  ] as const;
  return (
    <section className={box}>
      <div className="flex flex-wrap justify-between items-center gap-3">
        <h3 className="font-semibold text-base">{s("pools")}</h3>
        <div className="flex gap-2 flex-wrap">
          <MonthlySelect
            aria-label={s("team")}
            value={p.team}
            onChange={(e) => {
              setID(e.target.value);
              setEdit(false);
            }}
          >
            {choices.map((x) => (
              <option key={x.team} value={x.team}>
                {x.name}
              </option>
            ))}
          </MonthlySelect>
          <Button size="sm" variant="outline" onClick={() => ops.refresh()}>
            <RefreshCw aria-hidden />
            {s("refresh")}
          </Button>
          {p.manage && (
            <Button size="sm" variant="outline" onClick={() => setEdit(!edit)}>
              <Settings2 aria-hidden />
              {s("editPool")}
            </Button>
          )}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 items-center text-xs text-muted-foreground">
        <span className="rounded-md bg-primary/10 px-2 py-1 font-medium text-primary">
          {s("mode_" + (p.mode || "legacy"))}
        </span>
        <span>{p.active ? date(p.start) + " — " + date(p.end) : s("poolInactive")}</span>
      </div>
      <dl className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {metrics.map(([key, value]) => (
          <div key={key} className="p-3 rounded-lg border bg-muted/15">
            <dt className="text-xs text-muted-foreground">{s("trend_" + key)}</dt>
            <dd className="mt-2 text-lg font-semibold tabular-nums break-words">
              {value == null ? "—" : money(value)}
            </dd>
          </div>
        ))}
      </dl>
      <p className={hint}>
        {cumulative
          ? s("spentToDate", { n: money(p.team_spent ?? 0) })
          : s("splitPool", { base: money(p.base), extra: money(p.extra) })}
      </p>
      {p.suspended && (
        <p role="alert" className="text-destructive">
          {s("poolSuspended")}
        </p>
      )}
      {p.available < 0 && (
        <p role="alert" className="text-destructive">
          {s("shortPool", { n: money(-p.available) })}
        </p>
      )}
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
              <DialogDescription>{s("poolTask")}</DialogDescription>
            </DialogHeader>
            <MonthlyErrorNotice error={ops.error} />
            <fieldset disabled={ops.busy} className="min-w-0">
              <PoolSettings key={p.team + p.fingerprint} p={p} ops={ops} close={() => setEdit(false)} />
            </fieldset>
          </DialogContent>
        </Dialog>
      )}
      <PoolTrend key={p.team} ops={ops} p={p} />
      <PoolCards {...ops} data={{ ...ops.data, pools: [p] }} />
    </section>
  );
}
