"use client";
import { useState } from "react";
import { useMonthlyPage } from "./MonthlyPager";
import { ChevronDown, Plus, RefreshCw, Send, WalletCards } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { box, covers, hint, useStudioText } from "./studio";
import { activeMembers, creditLineMonth, type CreditLine } from "./credit";

import { TeamPlanBalances } from "./TeamPlanBalances";
import { RaiseRequest, IssueCredits, type WalletOps } from "./CreditActions";

const rowTitle = "flex flex-wrap items-center justify-between gap-3";
const caption = "text-sm font-medium text-muted-foreground";
const badge = "inline-flex rounded-md bg-primary/10 px-2 py-1 text-xs font-semibold text-primary";

/** 返回个人三项或团队四项额度卡。values 依次传入授权指标键、格式化金额或日期及可选补充说明。
 * 首项突出显示；窄屏只将奇数末项铺满，避免团队末项换到第三行。仅渲染，不修改快照。 */
function CreditMetrics({ values }: { values: [string, string, string?][] }) {
  const { s } = useStudioText();

  return (
    <dl className={"grid grid-cols-2 gap-2 sm:gap-3 " + (values.length === 4 ? "@4xl:grid-cols-4" : "sm:grid-cols-3")}>
      {values.map(([key, value, note], i) => (
        <div
          key={key}
          className={
            "@container/metric min-w-0 rounded-xl px-3 py-3 sm:px-4 " +
            (values.length % 2 ? "last:col-span-2 sm:last:col-span-1 " : "") +
            (i === 0 ? "bg-primary/[.07]" : "bg-muted/40")
          }
        >
          <dt className={caption}>{s(`credits.${key}`)}</dt>
          <dd
            role="definition"
            aria-label={s(`credits.${key}`)}
            className={
              "mt-1 [overflow-wrap:anywhere] font-semibold tabular-nums " +
              (key === "until" || key === "expiresFirst" ? "text-base" : "text-[clamp(0.8rem,10cqi,1.25rem)]") +
              (i === 0 ? " text-primary" : "")
            }
          >
            {value}
          </dd>
          {note && (
            <dd className="mt-1 flex flex-wrap gap-x-1 text-xs tabular-nums text-muted-foreground">
              <span>{s("credits.onHold")}</span>
              <span>{note}</span>
            </dd>
          )}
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
          {r.plan_scoped && r.title && r.kind !== "plan" && (
            <span className="text-sm text-muted-foreground">{s("credits." + r.kind)}</span>
          )}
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

/** 展示授权的额度流水，传入全部可见记录和个人视角标识。按月份筛选后分页，个人每页三条，团队每页十条。 */
export function SourceList({ lines, personal }: { lines: CreditLine[]; personal?: boolean }) {
  const { s } = useStudioText(),
    [month, select] = useState("");
  const months = [...new Set(lines.map((r) => creditLineMonth(r.starts)).filter(Boolean))].sort().reverse();
  const current = months.includes(month) ? month : "";
  const rows = current ? lines.filter((r) => creditLineMonth(r.starts) === current) : lines;
  const { items, pager } = useMonthlyPage(rows, personal ? 3 : 10, current);
  return (
    <>
      {months.length > 1 && (
        <div className="flex justify-end">
          <MonthlySelect
            aria-label={s("credits.totalMonths")}
            value={current}
            onChange={(e) => {
              select(e.target.value);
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
          {items.map((r) => (
            <SourceLine key={r.id} line={r} personal={personal} />
          ))}
        </ul>
      )}
      {pager}
    </>
  );
}

/** 仅为没有关联额度方案的老用户保留独立通用入口。接收个人快照，固定空表单号，
 * 让预览与提交始终使用通用余额。组件随资格失效卸载并丢弃未提交的内容。 */
function GeneralRequest({ ops }: { ops: WalletOps }) {
  const { s } = useStudioText();
  const [show, set] = useState(false);
  return (
    <section className={box} aria-label={s("credits.common")}>
      <div className={rowTitle}>
        <h2 className="font-semibold">{s("credits.common")}</h2>
        <Button type="button" onClick={() => set(true)}>
          <Plus aria-hidden />
          {s("credits.requestMine")}
        </Button>
      </div>
      {show && <RaiseRequest ops={ops} initialForm="" close={() => set(false)} />}
    </section>
  );
}

/** 个人页传入本人表单和额度快照，汇总区只显示余额和明细。存在方案时由具体方案决定能否提额，
 * 同时检查流水，避免表单列表与到账快照刷新不同步时临时显示通用申请。 */
export function PersonalWallet(ops: WalletOps) {
  const { s, money, date } = useStudioText();
  const { wallet: w } = ops;
  const allowGeneral =
    !!ops.data.request_routes?.personal &&
    !!w.team &&
    w.requestable != null &&
    !ops.forms.some((form) => form.linked) &&
    !w.mine.some((line) => line.kind === "plan" && line.form);
  const current = w.mine.filter((line) => line.state === "applied" && line.personal > line.spent);
  const expires = current.reduce(
    (soonest, line) => (Date.parse(line.ends) < Date.parse(soonest) ? line.ends : soonest),
    current[0]?.ends ?? w.ends,
  );
  return (
    <>
      <section className={box} aria-label={s("credits.wallet")}>
        <div className={rowTitle}>
          <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold">
            <WalletCards className="size-5 text-primary" aria-hidden />
            {s("credits.wallet")}
          </h2>
          <Button variant="outline" type="button" onClick={ops.refresh}>
            <RefreshCw aria-hidden />
            {s("credits.refresh")}
          </Button>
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
      </section>
      {allowGeneral && <GeneralRequest ops={ops} />}
    </>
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
                      [s("credits.granted"), item.total],
                      [s("credits.spent"), item.spent],
                      [s("credits.balance"), Math.max(0, item.total - item.spent)],
                    ] as const
                  ).map(([label, n]) => (
                    <span key={label} className="min-w-0">
                      <span className={caption}>{label}</span>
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

/** 组织概览仅按组织授权展示当月新增金额。输入同一组织的工作区，无管理权或无统计时返回空，不提供写入操作。 */
export function OrganizationSummary({ wallet }: WalletOps) {
  const { s, money } = useStudioText();
  const totals = wallet.totals?.find((item) => item.month === wallet.month);
  if (!wallet.admin || !totals) return null;
  return (
    <dl className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t pt-3">
      <dt className={caption}>{s("credits.monthTotal")}</dt>
      <dd className="font-semibold tabular-nums">{money(totals.added)}</dd>
    </dl>
  );
}

/** 从团队列表或详情进入月度额度池。initialTeam 仅用作定位，权限由组织范围与后台快照共同决定。
 * 返回当前可读团队的有效额度及分项，不授予申请或分配权限。切换团队只改变筛选，额度由服务端快照刷新。 */
export function TeamWallet(ops: WalletOps & { initialTeam?: string }) {
  const { org, data, wallet: w } = ops,
    { s, money: format } = useStudioText();
  // 仅团队汇总使用美分精度。保留可申请上限、用量明细和实际校验的原始值。
  const money = (value: number) => format(value, 2);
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
  const requests = selected.filter(
    (t) => data.request_routes?.department?.includes(t.team) && covers(org, "pool.request", t.team),
  );
  const [target, setTarget] = useState<{ team: string; form: string } | null>(null);
  const allocate = w.admin ? org.teams.length > 0 : selected.some((t) => covers(org, "pool.allocate", t.team));
  const pools = data.pools.filter((p) => !chosen || chosen === p.team);
  const read = pools.length > 0 && pools.every((p) => covers(org, "pool.read", p.team));
  // “全部团队”只汇总有团队归属的记录，旧版无团队的组织入账留在原始账本中。
  const allowed = (w.records ?? []).filter((r) => r.team && (!chosen || chosen === r.team));
  const canSeeRecords = chosen ? covers(org, "cycle.read", chosen) : org.permissions.includes("cycle.read");
  const plans = pools.flatMap((p) =>
    covers(org, "pool.read", p.team) ? (p.plans ?? []).map((plan) => ({ ...plan, team: p.team, name: p.name })) : [],
  );
  // 月度账本按来源先减分配、再扣审批暂占。用团队总额与两项余额的差计算实际占用，
  // 这样既包含未单列的通用资金，也不会重复累计方案暂占或已分配中的消费。按界面金额精度消除浮点尾差。
  const held = read
    ? Number(pools.reduce((sum, p) => sum + Math.max(0, p.base - p.assigned - p.available), 0).toFixed(4))
    : 0;
  const close = () => {
    show("");
    setTarget(null);
  };
  return (
    <>
      <section className={box + " @container"} aria-label={s("credits.teamWallet")}>
        <div className={rowTitle}>
          <h2 className="flex flex-wrap items-center gap-2 text-lg font-semibold">
            {teams.length === 1 && current ? current.name : s("credits.monthRollup")}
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
              ["teamTotal", money(pools.reduce((n, p) => n + p.base, 0))],
              ["issued", money(pools.reduce((n, p) => n + p.assigned, 0))],
              ["available", money(pools.reduce((n, p) => n + p.available, 0)), held > 0 ? money(held) : undefined],
              ["spent", money(pools.reduce((n, p) => n + (p.used ?? 0), 0))],
            ]}
          />
        )}
        {plans.length > 0 && (
          <TeamPlanBalances
            key={chosen}
            plans={plans}
            now={data.observedAt}
            requests={requests.map((r) => r.team)}
            common={pools.reduce((sum, p) => sum + (covers(org, "pool.read", p.team) ? p.unscoped ?? 0 : 0), 0)}
            onRequest={(plan) => {
              setTarget(plan);
              show("request");
            }}
          />
        )}
        {!teams.length && <p className={hint}>{s("credits.noPool")}</p>}
        {(!chosen || !read) && pools.length > 0 && (
          <div className="divide-y">
            {pools.map((p) => (
              <button
                type="button"
                className="grid w-full grid-cols-2 items-center gap-2 rounded-md py-3 text-left hover:bg-muted/30 @2xl:grid-cols-5"
                key={p.team}
                onClick={() => pick(p.team)}
              >
                <strong className="col-span-2 break-words @2xl:col-span-1">{p.name}</strong>
                {/* 仅有发放权时接口只返回通用可分配余额，其他字段的零值不能展示为团队数字。 */}
                {(covers(org, "pool.read", p.team)
                  ? ([
                      ["teamTotal", p.base],
                      ["issued", p.assigned],
                      ["available", p.available],
                      ["spent", p.used ?? 0],
                    ] as const)
                  : ([["available", p.available]] as const)
                ).map(([key, n]) => (
                  <span key={key} className="min-w-0">
                    <span className={caption}>{s(`credits.${key}`)}</span>
                    <span
                      className={
                        "block [overflow-wrap:anywhere] tabular-nums " +
                        (key === "teamTotal" ? "font-semibold text-primary" : "font-medium")
                      }
                    >
                      {money(n)}
                    </span>
                  </span>
                ))}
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
            className="monthly-segment flex w-fit flex-wrap gap-1 rounded-xl border bg-muted/40 p-1"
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
        <RaiseRequest
          ops={ops}
          teams={target ? requests.filter((t) => t.team === target.team) : requests}
          initial={target?.team || chosen}
          initialForm={target?.form}
          close={close}
        />
      )}
    </>
  );
}
