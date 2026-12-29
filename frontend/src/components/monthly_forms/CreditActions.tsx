"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlyErrorNotice, MonthlySelect } from "./MonthlyControls";
import { column, covers, useStudioText, type Operations, type RouteInfo } from "./studio";
import { followingMonth, type Wallet } from "./credit";
import { personalSources, departmentSources, type RaiseSource } from "./planScope";
import { CreditMonth } from "./CreditMonth";

export type WalletOps = Operations & { wallet: Wallet };
type Target = { team: string; name: string };
type ActionProps = { ops: WalletOps; close: () => void };

/** 只展示服务器按申请人与团队核验过的路径。输入为只读预演结果，未授权的姓名不在客户端推断，自审仍需逐节点操作。 */
export function ReviewPath({ route }: { route: RouteInfo }) {
  const { s } = useStudioText();
  return (
    <div className="rounded-xl bg-muted/40 p-3 text-sm">
      <div className="mb-2 font-medium">{route.flow_name || s("flowPreview")}</div>
      <ol className="space-y-2">
        {route.path.map((node, i) => (
          <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex size-6 items-center justify-center rounded-full bg-primary/10 font-semibold text-primary">
              {i + 1}
            </span>
            <b>{node.name}</b>
            <span className="rounded-md bg-background px-2 py-1 text-xs font-medium">{s(node.mode)}</span>
            {node.approver_names?.length === node.reviewers ? (
              node.approver_names.map((name, j) => (
                <span className="font-medium" key={j}>
                  {name}
                </span>
              ))
            ) : (
              <span>{s("reviewerCount", { n: node.reviewers })}</span>
            )}
            {node.self && (
              <span className="rounded-md bg-emerald-500/10 px-2 py-1 text-xs font-medium text-emerald-800 dark:text-emerald-300">
                {s("credits.self")}
              </span>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** 管理员和员工用相同的弹窗骨架。参数包含原生提交事件、校验结果、工作区错误与关闭回调，写入中阻止二次操作。 */
export function ActionDialog({
  ops,
  close,
  title,
  confirm,
  destructive = false,
  valid,
  submit,
  children,
}: Omit<ActionProps, "ops"> & {
  ops: Operations;
  title: string;
  confirm: string;
  destructive?: boolean;
  valid: boolean;
  submit: () => Promise<boolean>;
  children: React.ReactNode;
}) {
  const { s } = useStudioText();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !ops.busy) close();
      }}
    >
      <DialogContent aria-describedby={undefined} className="monthly-surface max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form
          className="grid min-w-0 gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!ops.busy && valid && (await submit())) close();
          }}
        >
          <fieldset disabled={ops.busy} className="grid min-w-0 gap-4">
            {children}
          </fieldset>
          <MonthlyErrorNotice error={ops.error} />
          <DialogFooter>
            <Button type="button" disabled={ops.busy} variant="outline" onClick={close}>
              {s("credits.cancel")}
            </Button>
            <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={!valid || ops.busy}>
              {confirm}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** 方案、个人额度卡和团队额度池共用的申请表。传入工作区与关闭回调，团队入口传入已授权团队，行内入口可锁定来源。
 * 多个来源时要求主动选择。余额、到期时间、预览和实际写入共用同一来源。失效后不切到另一份余额。
 * 仅个人申请受对应团队余额限制，服务器复查权限与流程后才会生成待办。 */
export function RaiseRequest({
  ops,
  close,
  teams,
  initial,
  initialForm,
}: { teams?: Target[]; initial?: string; initialForm?: string } & ActionProps) {
  const { s, money, date } = useStudioText(),
    { wallet, org } = ops;
  const [selected, select] = useState(initial || teams?.[0]?.team || wallet.team || "");
  const [raw, amount] = useState(""),
    [reason, describe] = useState("");
  const team = teams ? teams.find((t) => t.team === selected)?.team : wallet.team;
  const kind = teams ? "department" : "increase";
  const sources = teams
    ? departmentSources(ops.data.pools.find((p) => p.team === team)?.plans, wallet.ends)
    : personalSources(wallet);
  const [form, choose] = useState<string | undefined>(
    initialForm ?? (sources.length === 1 ? sources[0].form : undefined),
  );
  const source = sources.find((p) => p.form === form);
  const bound = form ? { form } : {};
  const value = Number(raw),
    limit = source?.available;
  const pending =
    source &&
    ops.data.tickets.some(
      (t) =>
        t.team === team &&
        t.kind === kind &&
        (t.form ?? "") === form &&
        (teams || t.mine) &&
        ["pending", "failed"].includes(t.state),
    );
  /** 按本次发布的标题与北京时间区分同名方案，通用额度不关联表单，空标题用类型名替代。 */
  const sourceLabel = (p: RaiseSource) =>
    p.form
      ? s("credits.timedPlan", { name: p.title || s("credits.plan"), start: date(p.start), end: date(p.end) })
      : s("credits.common");
  const exceeds = limit != null && value > limit + 1e-9;
  const ready = Boolean(
    team && source && !pending && value >= 0.0001 && value <= 1e12 && !exceeds && (teams || limit != null),
  );
  const path = useQuery({
    queryKey: ["studio-route", ops.accessToken, org.id, kind, team, form, value, ops.data.observedAt],
    retry: false,
    enabled: ready,
    queryFn: () =>
      monthlyAPI.preview(ops.accessToken, {
        organization_id: org.id,
        action: "preview",
        receipt: crypto.randomUUID(),
        kind,
        team,
        ...bound,
        amount: value,
      }),
  });
  const showPicker = initialForm === undefined && sources.length > 1;
  /** 团队提额弹窗切换至指定团队编号时清除旧来源和金额。只有通用来源时直接选择，无返回值，不修改其他团队。 */
  function changeTeam(next: string) {
    select(next);
    const plans = ops.data.pools.find((p) => p.team === next)?.plans;
    choose(plans?.length ? undefined : "");
    amount("");
  }
  const title = s(teams ? "credits.requestTeam" : "credits.requestMine");
  return (
    <ActionDialog
      {...{ ops, close, title }}
      confirm={s("credits.submit")}
      valid={!!(ready && reason.trim() && path.isSuccess && path.data.id && !path.isFetching)}
      submit={() =>
        ops.send({
          action: "submit",
          kind,
          team,
          ...bound,
          amount: value,
          reason: reason.trim(),
          template: path.data?.id,
        })
      }
    >
      {teams && teams.length > 1 ? (
        <label className={column}>
          {s("credits.teamPicker")}
          <MonthlySelect value={selected} onChange={(e) => changeTeam(e.target.value)}>
            {teams.map((t) => (
              <option key={t.team} value={t.team}>
                {t.name}
              </option>
            ))}
          </MonthlySelect>
        </label>
      ) : (
        <strong>{teams?.[0]?.name ?? wallet.team_name}</strong>
      )}
      {showPicker && (
        <label className={column}>
          {s("credits.planPicker")}
          <MonthlySelect
            aria-label={s("credits.planPicker")}
            value={form === undefined ? "" : form || "common"}
            onChange={(e) => {
              choose(e.target.value === "common" ? "" : e.target.value || undefined);
              amount("");
            }}
          >
            <option value="" disabled>
              {s("choose")}
            </option>
            {sources.map((p) => (
              <option key={p.form} value={p.form || "common"}>
                {sourceLabel(p)}
              </option>
            ))}
          </MonthlySelect>
        </label>
      )}
      {!showPicker && source?.form && <p className="font-semibold break-words">{source.title}</p>}
      {form !== undefined && !source && (
        <p role="alert" className="text-sm text-destructive">
          {s("credits.staleSource")}
        </p>
      )}
      {pending && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-300">
          {s("hasPending")}
        </p>
      )}
      {source && (
        <dl className="flex flex-wrap items-end justify-between gap-x-5 gap-y-3 rounded-xl bg-primary/5 px-4 py-3 text-sm">
          {limit != null && (
            <div className="min-w-0 space-y-1">
              <dt className="text-muted-foreground">{s("credits.requestable")}</dt>
              <dd className="text-lg font-semibold leading-6 tabular-nums text-primary [overflow-wrap:anywhere]">
                {money(limit)}
              </dd>
            </div>
          )}
          <div className="min-w-0 space-y-1">
            <dt className="text-muted-foreground">{s("credits.reviewAt")}</dt>
            <dd className="font-semibold leading-6 tabular-nums">{date(source.end)}</dd>
          </div>
        </dl>
      )}
      <label className={column}>
        {s("credits.amount")}
        <Input
          autoFocus={!!source}
          disabled={!source || !!pending}
          type="number"
          required
          min={0.0001}
          step="any"
          max={limit}
          value={raw}
          aria-invalid={exceeds}
          onChange={(e) => amount(e.target.value)}
        />
      </label>
      {limit === 0 ? (
        <p role="alert" className="text-sm text-amber-700 dark:text-amber-300">
          {s("credits.noAvailable")}
        </p>
      ) : (
        exceeds && (
          <p className="text-sm text-destructive" role="alert">
            {s("credits.maxRequest", { amount: money(value - limit!) })}
          </p>
        )
      )}
      <label className={column}>
        {s("credits.purpose")}
        <Textarea value={reason} maxLength={1000} rows={2} required onChange={(e) => describe(e.target.value)} />
      </label>
      {ready && path.isFetching && (
        <p role="status" className="text-sm">
          {s("credits.pendingCheck")}
        </p>
      )}
      {ready && path.isSuccess && <ReviewPath route={path.data} />}
      {ready && path.error && <MonthlyErrorNotice error={path.error} />}
    </ActionDialog>
  );
}

/** 旧组织切换前仅平台管理员可打开确认。展示当前组织和影响，成功后由父工作区重读模式，失败不绕开在途校验。 */
export function ActivateWallet({ ops }: { ops: Operations }) {
  const [open, set] = useState(false),
    { s } = useStudioText();
  return (
    <div className="flex justify-end">
      <Button type="button" onClick={() => set(true)}>
        {s("credits.activate")}
      </Button>
      {open && (
        <ActionDialog
          ops={ops}
          close={() => set(false)}
          title={s("credits.activateAsk")}
          confirm={s("credits.activate")}
          valid
          submit={() => ops.send({ action: "enable_monthly" })}
        >
          <strong>{ops.org.name}</strong>
          <p className="text-sm leading-6">{s("credits.activateInfo")}</p>
        </ActionDialog>
      )}
    </div>
  );
}

/** 在团队额度池根据 ops 的授权和 initial 预选团队，返回向团队或成员发放的弹窗，关闭时调用 close。
 * 直发始终有明确的归属团队；从团队余额分配仅限本月成员，不能给团队自身入账。切换对象时清除已失效的选择。 */
export function IssueCredits({ ops, initial, close }: ActionProps & { initial?: string }) {
  const { s, money } = useStudioText(),
    { org, wallet, data } = ops;
  const teams = org.teams.filter((t) => wallet.admin || covers(org, "pool.allocate", t.id));
  const [scope, change] = useState(wallet.admin ? "team" : "person");
  const [team, pick] = useState(teams.find((t) => t.id === initial)?.id ?? teams[0]?.id ?? "");
  const [member, select] = useState(""),
    [raw, input] = useState(""),
    [reason, describe] = useState("");
  const [selected, source] = useState(wallet.admin ? "new" : "team"),
    [month, choose] = useState(wallet.month);
  const options = wallet.recipients?.filter((r) => r.team_id === team) ?? [];
  const toMember = scope === "person";
  const canAllocate = toMember && covers(org, "pool.allocate", team);
  // 权限刷新时不能把原先选定的团队分配悄悄改成新增发放，提交条件会按当前权限再次核验。
  const from = toMember ? selected : "new";
  // 独立发放只使用未限定名单的通用余额，专项资金必须通过成员本人申请。
  const sourcePool = data.pools.find((p) => p.team === team);
  const available = from === "team" ? sourcePool?.unscoped ?? sourcePool?.available : undefined;
  /** 发放弹窗切换目标时清除上一个对象和扣款来源。target 来自当前权限下可见入口，保留金额与用途，不提交。 */
  function selectTarget(target: string) {
    if (target === scope) return;
    change(target);
    source("new");
    select("");
  }
  const value = Number(raw),
    effective = from === "new" ? month : wallet.month;
  const exceeds = from !== "new" && value > (available ?? 0) + 1e-9;
  const scheduled = effective > wallet.month;
  const valid = !!(
    reason.trim() &&
    value >= 0.0001 &&
    value <= 1e12 &&
    !exceeds &&
    followingMonth(effective) &&
    effective >= wallet.month &&
    teams.some((t) => t.id === team) &&
    (from === "team" ? canAllocate : wallet.admin) &&
    (!toMember || options.some((m) => m.id === member))
  );
  return (
    <ActionDialog
      ops={ops}
      close={close}
      title={s("credits.direct")}
      confirm={s(scheduled ? "credits.queue" : "credits.issueNow")}
      valid={valid}
      submit={() =>
        ops.send({
          action: "grant",
          team,
          member: toMember ? member : "",
          amount: value,
          month: effective,
          reason: reason.trim(),
          funding: from,
        })
      }
    >
      {wallet.admin && (
        <div className="flex gap-1 rounded-xl bg-muted/50 p-1" role="group" aria-label={s("credits.newTarget")}>
          {["team", "person"].map((k) => (
            <Button
              type="button"
              variant="ghost"
              key={k}
              aria-pressed={scope === k}
              className="min-w-0 flex-1 aria-pressed:bg-background aria-pressed:text-primary aria-pressed:shadow-sm"
              onClick={() => selectTarget(k)}
            >
              {s("credits." + k)}
            </Button>
          ))}
        </div>
      )}
      <div className={"grid gap-3 " + (toMember ? "sm:grid-cols-2" : "")}>
        <label className={column}>
          {s("credits.team")}
          <MonthlySelect
            required
            value={team}
            onChange={(e) => {
              pick(e.target.value);
              select("");
            }}
          >
            {!teams.length && <option value="">{s("credits.noPool")}</option>}
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </MonthlySelect>
        </label>
        {toMember && (
          <label className={column}>
            {s("credits.member")}
            <MonthlySelect required value={member} onChange={(e) => select(e.target.value)}>
              <option value="">{s("credits.selectPerson")}</option>
              {options.map((m) => (
                <option value={m.id} key={m.id}>
                  {m.name}
                </option>
              ))}
            </MonthlySelect>
          </label>
        )}
      </div>
      {wallet.admin && canAllocate && (
        <label className={column}>
          {s("credits.funding")}
          <MonthlySelect value={from} onChange={(e) => source(e.target.value)}>
            <option value="new">{s("credits.creditNew")}</option>
            <option value="team">{s("credits.creditTeam")}</option>
          </MonthlySelect>
        </label>
      )}
      {from === "new" ? (
        <CreditMonth current={wallet.month} value={month} change={choose} />
      ) : (
        <div className="flex flex-wrap justify-between gap-2 rounded-lg bg-primary/5 p-3 text-sm">
          <span>{s(sourcePool?.plans?.length ? "credits.commonFunds" : "credits.teamAvailable")}</span>
          <strong className="tabular-nums">{money(available ?? 0)}</strong>
        </div>
      )}
      <label className={column}>
        {s("credits.grantAmount")}
        <Input
          type="number"
          min={0.0001}
          step="any"
          max={available}
          required
          aria-invalid={exceeds}
          value={raw}
          onChange={(e) => input(e.target.value)}
        />
      </label>
      {exceeds && (
        <p role="alert" className="text-sm text-destructive">
          {s("credits.tooMuch", { amount: money(available ?? 0) })}
        </p>
      )}
      <label className={column}>
        {s("credits.grantReason")}
        <Textarea rows={2} value={reason} required maxLength={1000} onChange={(e) => describe(e.target.value)} />
      </label>
    </ActionDialog>
  );
}
