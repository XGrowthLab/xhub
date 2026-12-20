"use client";
import { useState } from "react";
import { ChevronDown, Plus, RefreshCw, Send, SlidersHorizontal, WalletCards } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { box, covers, hint, useStudioText } from "./studio";
import { activeMembers, creditLineMonth, type CreditLine } from "./credit";
import { RaiseRequest, IssueCredits, WarningSettings, type WalletOps } from "./CreditActions";

const rowTitle = "flex flex-wrap items-center justify-between gap-3";
const caption = "text-sm font-medium text-muted-foreground";
const badge = "inline-flex rounded-md bg-primary/10 px-2 py-1 text-xs font-semibold text-primary";

/** 将额度指标按名称和值拆列，个人与团队共用。values 为已授权的本月金额或格式化日期，第一项为主要余额。 */
function CreditMetrics({ values }: { values: [string, string][] }) {
  const { s } = useStudioText();

  return (
    <dl className="grid gap-3 sm:grid-cols-3">
      {values.map(([key, value], i) => (
        <div key={key} className={"min-w-0 rounded-xl px-4 py-3 " + (i === 0 ? "bg-primary/[.07]" : "bg-muted/40")}>
          <dt className={caption}>{s("credits." + key)}</dt>
          <dd
            role="definition"
            aria-label={s("credits." + key)}
            className={
              "mt-1 break-words font-semibold tabular-nums " +
              (key === "until" || key === "expiresFirst" ? "text-base" : "text-xl") +
              (i === 0 ? " text-primary" : "")
            }
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** 在个人明细、团队发放记录及成员展开行中显示一笔来源。个人只看自己的获发和实耗。纯团队入账不推算未分配金额。 */
function SourceLine({ line: r, personal = false }: { line: CreditLine; personal?: boolean }) {
  const { s, date, money } = useStudioText();
  const assigned = !!r.member;
  const direct = { team: "fromTeam", organization: "fromOrg", new: "adminGrant", legacy: "legacy" }[r.funding];
  const source = {
    team: "credits.creditTeam",
    organization: "credits.creditOrganization",
    legacy: "credits.legacy",
    new: "credits.creditNew",
  }[r.funding];
  const title = r.title || s("credits." + (r.kind === "direct" ? direct : r.kind));
  const granted = assigned ? r.personal : r.amount;
  const charged = assigned && (r.state === "applied" || r.state === "expired");
  return (
    <li className="min-w-0 space-y-2 py-3">
      <div className={rowTitle}>
        <div className="flex flex-wrap items-center gap-2">
          <strong className="break-words">{title}</strong>
          <span className={r.state === "applied" ? badge : "rounded-md bg-muted px-2 py-1 text-xs font-medium"}>
            {s("credits." + r.state)}
          </span>
          {!personal && r.kind !== "legacy" && r.kind !== "carried" && r.kind !== "direct" && (
            <span className="text-muted-foreground">{s(source)}</span>
          )}
        </div>
        <span className="text-base font-semibold tabular-nums">{money(granted)}</span>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {!!r.team_name && <span>{r.team_name}</span>}
        {!personal && <strong>{r.name || (!r.team ? s("credits.org") : s("credits.grantToTeam"))}</strong>}
        <span className={caption}>
          {date(r.starts)} — {date(r.ends)}
        </span>
      </div>
      {(charged || (!personal && r.kind === "plan")) && (
        <dl className="flex flex-wrap gap-x-6 gap-y-1">
          {!personal && r.kind === "plan" && (
            <div className="flex flex-wrap gap-x-2">
              <dt className={caption}>{s("credits.teamAmount")}</dt>
              <dd className="font-medium tabular-nums">{money(r.amount)}</dd>
            </div>
          )}
          {charged && (
            <>
              <div className="flex gap-2">
                <dt className={caption}>{s("credits.spent")}</dt>
                <dd className="font-medium tabular-nums">{money(r.spent)}</dd>
              </div>
              <div className="flex gap-2">
                <dt className={caption}>{s(r.state === "expired" ? "credits.expiredAmount" : "credits.balance")}</dt>
                <dd className="font-medium tabular-nums">{money(Math.max(0, r.personal - r.spent))}</dd>
              </div>
            </>
          )}
        </dl>
      )}
    </li>
  );
}

/** 只筛选已获授权的行。以实际生效月而非创建时间过滤，默认保留历史和预约，长列表分段渲染。 */
export function SourceList({ lines, personal }: { lines: CreditLine[]; personal?: boolean }) {
  const { s } = useStudioText(),
    [month, select] = useState(""),
    [size, more] = useState(10);
  const months = [...new Set(lines.map((r) => creditLineMonth(r.starts)).filter(Boolean))].sort().reverse();
  const current = months.includes(month) ? month : "";
  const rows = current ? lines.filter((r) => creditLineMonth(r.starts) === current) : lines;
  return (
    <>
      {months.length > 1 && (
        <div className="flex justify-end">
          <MonthlySelect
            aria-label={s("credits.totalMonths")}
            value={current}
            onChange={(e) => {
              select(e.target.value);
              more(10);
            }}
          >
            <option value="">{s("credits.allMonths")}</option>
            {months.map((key) => (
              <option key={key} value={key}>
                {key}
              </option>
            ))}
          </MonthlySelect>
        </div>
      )}
      {rows.length === 0 ? (
        <p className={hint}>{s("credits.noRecords")}</p>
      ) : (
        <ul className="divide-y">
          {rows.slice(0, size).map((r) => (
            <SourceLine key={r.id} line={r} personal={personal} />
          ))}
        </ul>
      )}
      {rows.length > size && (
        <Button type="button" variant="outline" onClick={() => more((n) => n + 20)}>
          {s("credits.more")}
        </Button>
      )}
    </>
  );
}

/** 员工在没有任何方案时也能从自己的额度卡发起申请。后台不返回可申请值时收起入口，不根据剩余额度猜测权限。 */
export function PersonalWallet(ops: WalletOps) {
  const { s, money, date } = useStudioText(),
    { wallet: w } = ops,
    [show, set] = useState(false);
  const current = w.mine.filter((line) => line.state === "applied" && line.personal > line.spent);
  const expires = current.reduce(
    (soonest, line) => (Date.parse(line.ends) < Date.parse(soonest) ? line.ends : soonest),
    current[0]?.ends ?? w.ends,
  );
  return (
    <section className={box} aria-label={s("credits.wallet")}>
      <div className={rowTitle}>
        <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold">
          <WalletCards className="size-5 text-primary" aria-hidden />
          {s("credits.wallet")}
          <span className={badge}>{w.month}</span>
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" type="button" onClick={ops.refresh}>
            <RefreshCw aria-hidden />
            {s("credits.refresh")}
          </Button>
          {w.requestable != null && (
            <Button type="button" onClick={() => set(true)}>
              <Plus aria-hidden />
              {s("credits.requestMine")}
            </Button>
          )}
        </div>
      </div>
      <CreditMetrics
        values={[
          ["remaining", money(w.available)],
          ["spent", money(w.spent)],
          [
            current.some((line) => Date.parse(line.ends) !== Date.parse(expires)) ? "expiresFirst" : "until",
            current.length ? date(expires) : "—",
          ],
        ]}
      />
      {!!w.mine.length && (
        <details className="group/details border-t pt-3">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-2 font-semibold">
            <ChevronDown aria-hidden className="size-4 transition-transform group-open/details:rotate-180" />
            {s("credits.details")}
          </summary>
          <SourceList lines={w.mine} personal />
        </details>
      )}
      {show && w.requestable != null && <RaiseRequest ops={ops} close={() => set(false)} />}
    </section>
  );
}

/** 团队按成员查看当前月份实耗，每人一行，可展开追到原方案，额度的消费不会按参加的方案数量重复计算。 */
function MemberUsage({ lines }: { lines: CreditLine[] }) {
  const { s, money } = useStudioText(),
    [search, find] = useState("");
  const members = activeMembers(lines);
  const list = members.filter((m) => m.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return (
    <>
      {members.length > 1 && (
        <Input
          type="search"
          aria-label={s("credits.searchPerson")}
          placeholder={s("credits.searchPerson")}
          value={search}
          onChange={(e) => find(e.target.value)}
          className="max-w-xs"
        />
      )}
      {!list.length ? (
        <p className={hint}>{s(members.length ? "credits.noMatch" : "credits.nothingUsed")}</p>
      ) : (
        <div className="divide-y">
          {list.map((item) => (
            <details key={item.lines[0].id} className="group/member">
              <summary className="grid cursor-pointer list-none grid-cols-[auto_1fr] items-center gap-3 py-3 md:grid-cols-[auto_1fr_2fr]">
                <ChevronDown className="size-4 transition-transform group-open/member:rotate-180" aria-hidden />
                <span className="min-w-0 break-words font-semibold">
                  <span>{item.name}</span>
                  <span className="mt-0.5 block font-normal text-muted-foreground">{item.team}</span>
                </span>
                <span className="col-span-2 grid grid-cols-3 gap-2 md:col-span-1">
                  {(
                    [
                      ["granted", item.total],
                      ["spent", item.spent],
                      ["balance", Math.max(0, item.total - item.spent)],
                    ] as const
                  ).map(([key, n]) => (
                    <span key={key} className="min-w-0">
                      <span className={caption}>{s("credits." + key)}</span>
                      <strong className="mt-1 block break-words tabular-nums">{money(n)}</strong>
                    </span>
                  ))}
                </span>
              </summary>
              <ul className="divide-y rounded-xl bg-muted/30 px-4">
                {item.lines.map((r) => (
                  <SourceLine key={r.id} line={r} personal />
                ))}
              </ul>
            </details>
          ))}
        </div>
      )}
    </>
  );
}

/** 只在组织概览展示月度预警。接收同一组织的工作区与写操作，按后端授权返回当月新增和预警值。
 * 缺少授权或当月数据时不显示设置。保存只改阈值，默认不展示无关的预约额及任何团队明细。 */
export function OrganizationWarning(ops: WalletOps) {
  const { wallet } = ops;
  const { s, money } = useStudioText();
  const [editing, edit] = useState(false);
  const totals = wallet.totals?.find((item) => item.month === wallet.month);
  if (!wallet.admin || !totals) return null;
  return (
    <section className="mt-4 space-y-3 border-t pt-3" aria-label={s("credits.monthlyWarning")}>
      <div className={rowTitle}>
        <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          {s("credits.monthlyWarning")}
          {!!wallet.warning && totals.added >= wallet.warning && (
            <span className="rounded-md bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-900 dark:text-amber-200">
              {s("credits.alerts")}
            </span>
          )}
        </h3>
        <Button type="button" size="sm" variant="outline" onClick={() => edit(true)}>
          <SlidersHorizontal aria-hidden />
          {s("credits.setWarning")}
        </Button>
      </div>
      <dl className="grid grid-cols-2 gap-3">
        <div>
          <dt className={caption}>{s("credits.monthTotal")}</dt>
          <dd className="mt-1 break-words font-semibold tabular-nums">{money(totals.added)}</dd>
        </div>
        <div>
          <dt className={caption}>{s("credits.monthTotalNote")}</dt>
          <dd className="mt-1 break-words font-semibold tabular-nums">
            {wallet.warning ? money(wallet.warning) : s("credits.disabled")}
          </dd>
        </div>
      </dl>
      {editing && <WarningSettings ops={ops} close={() => edit(false)} />}
    </section>
  );
}

/** 从团队列表或详情进入月度额度池。initialTeam 仅用作定位，权限由组织范围与后台快照共同决定。
 * 申请、分配和查看明细互相独立。无团队时不可发放；仅展示团队范围的金额，预警设置由组织概览承接。 */
export function TeamWallet(ops: WalletOps & { initialTeam?: string }) {
  const { org, data, wallet: w } = ops,
    { s, money } = useStudioText();
  const [scope, pick] = useState(ops.initialTeam ?? "");
  const [action, show] = useState(""),
    [tab, select] = useState("byMember");
  // 明细只读的财务可在授权团队之间切换，不借目录权限展示余额或申请。未在账本出现的空团队也可选。
  const selectable: { team: string; name: string }[] = [...data.pools, ...(data.pool_requests ?? [])];
  const represented = new Set(selectable.map((p) => p.team));
  for (const t of org.teams) {
    if (!represented.has(t.id) && covers(org, "cycle.read", t.id)) selectable.push({ team: t.id, name: t.name });
  }
  const teams = selectable.sort((a, b) => a.name.localeCompare(b.name));
  const current = teams.find((p) => p.team === scope) ?? (teams.length === 1 ? teams[0] : undefined);
  const chosen = current?.team ?? "";
  const selected = teams.filter((p) => !chosen || chosen === p.team);
  const requests = selected.filter((t) => covers(org, "pool.request", t.team));
  const allocate = w.admin ? org.teams.length > 0 : selected.some((t) => covers(org, "pool.allocate", t.team));
  const pools = data.pools.filter((p) => !chosen || chosen === p.team);
  const read = pools.length > 0 && pools.every((p) => covers(org, "pool.read", p.team));
  // “全部团队”只汇总有团队归属的记录，旧版无团队的组织入账留在原始账本中。
  const allowed = (w.records ?? []).filter((r) => r.team && (!chosen || chosen === r.team));
  const canSeeRecords = chosen ? covers(org, "cycle.read", chosen) : org.permissions.includes("cycle.read");
  const close = () => show("");
  return (
    <>
      <section className={box} aria-label={s("credits.teamWallet")}>
        <div className={rowTitle}>
          <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold">
            {teams.length === 1 && current ? current.name : s("credits.monthRollup")}
            <span className={badge}>{w.month}</span>
          </h2>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {teams.length > 1 && (
              <MonthlySelect aria-label={s("credits.selectTeam")} value={chosen} onChange={(e) => pick(e.target.value)}>
                <option value="">{s("credits.allTeams")}</option>
                {teams.map((p) => (
                  <option value={p.team} key={p.team}>
                    {p.name}
                  </option>
                ))}
              </MonthlySelect>
            )}
            <Button type="button" variant="outline" onClick={ops.refresh}>
              <RefreshCw aria-hidden />
              {s("credits.refresh")}
            </Button>
            {allocate && (
              <Button type="button" variant={requests.length ? "outline" : "default"} onClick={() => show("grant")}>
                <Send aria-hidden />
                {s("credits.direct")}
              </Button>
            )}
            {!!requests.length && (
              <Button type="button" onClick={() => show("request")}>
                <Plus aria-hidden />
                {s("credits.requestTeam")}
              </Button>
            )}
          </div>
        </div>
        {read && (
          <CreditMetrics
            values={[
              ["available", money(pools.reduce((n, p) => n + p.available, 0))],
              ["issued", money(pools.reduce((n, p) => n + p.assigned, 0))],
              ["spent", money(pools.reduce((n, p) => n + (p.used ?? 0), 0))],
            ]}
          />
        )}
        {!teams.length && <p className={hint}>{s("credits.noPool")}</p>}
        {(!chosen || !read) && pools.length > 0 && (
          <div className="divide-y">
            {pools.map((p) => (
              <button
                type="button"
                className="grid w-full grid-cols-2 items-center gap-2 rounded-md py-3 text-left hover:bg-muted/30 sm:grid-cols-4"
                key={p.team}
                onClick={() => pick(p.team)}
              >
                <strong className="break-words">{p.name}</strong>
                <span>
                  <span className={caption}>{s("credits.available")}</span>
                  <strong className="block tabular-nums text-primary">{money(p.available)}</strong>
                </span>
                {covers(org, "pool.read", p.team) && (
                  <>
                    <span>
                      <span className={caption}>{s("credits.issued")}</span>
                      <span className="block font-medium tabular-nums">{money(p.assigned)}</span>
                    </span>
                    <span>
                      <span className={caption}>{s("credits.spent")}</span>
                      <span className="block font-medium tabular-nums">{money(p.used ?? 0)}</span>
                    </span>
                  </>
                )}
              </button>
            ))}
          </div>
        )}
      </section>
      {canSeeRecords && (
        <section className={box}>
          <div
            aria-label={s("credits.selectMetrics")}
            role="group"
            className="flex w-fit flex-wrap gap-1 rounded-xl border bg-muted/40 p-1"
          >
            {["byMember", "records"].map((k) => (
              <Button
                type="button"
                key={k}
                variant="ghost"
                aria-pressed={tab === k}
                onClick={() => select(k)}
                className="text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
              >
                {s("credits." + k)}
              </Button>
            ))}
          </div>
          {tab === "records" ? (
            <SourceList key={chosen} lines={allowed} />
          ) : (
            <MemberUsage key={chosen} lines={allowed} />
          )}
        </section>
      )}
      {action === "grant" && allocate && <IssueCredits ops={ops} initial={chosen} close={close} />}
      {action === "request" && !!requests.length && (
        <RaiseRequest ops={ops} teams={requests} initial={chosen} close={close} />
      )}
    </>
  );
}
