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
import { warningFor, followingMonth, type Wallet } from "./credit";
import { CreditMonth, CreditWarning } from "./CreditMonth";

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
function ActionDialog({
  ops,
  close,
  title,
  confirm,
  valid,
  submit,
  children,
}: Omit<ActionProps, "ops"> & {
  ops: Operations;
  title: string;
  confirm: string;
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
            <Button type="submit" disabled={!valid || ops.busy}>
              {confirm}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** 提额仅需金额和用途。teams 缺省时从本人成员归属申请，不能选择其他团队。
 * 合法金额触发只读审批预览，提交时带回流程标识以验证规则未变。授权或余额变化在同一表单提示，保留原因。 */
export function RaiseRequest({ ops, close, teams, initial }: { teams?: Target[]; initial?: string } & ActionProps) {
  const { s, money, date } = useStudioText(),
    { wallet, org } = ops;
  const [selected, select] = useState(initial || teams?.[0]?.team || wallet.team || "");
  const [raw, amount] = useState(""),
    [reason, describe] = useState("");
  const team = teams ? teams.find((t) => t.team === selected)?.team : wallet.team;
  const kind = teams ? "department" : "increase";
  const value = Number(raw),
    limit = teams ? undefined : wallet.requestable;
  const exceeds = limit != null && value > limit + 1e-9;
  const ready = Boolean(team && value >= 0.0001 && value <= 1e12 && !exceeds && (teams || limit != null));
  const path = useQuery({
    queryKey: ["studio-route", ops.accessToken, org.id, kind, team, value, ops.data.observedAt],
    retry: false,
    enabled: ready,
    queryFn: () =>
      monthlyAPI.preview(ops.accessToken, {
        organization_id: org.id,
        action: "preview",
        receipt: crypto.randomUUID(),
        kind,
        team,
        amount: value,
      }),
  });
  const title = s(teams ? "credits.requestTeam" : "credits.requestMine");
  return (
    <ActionDialog
      {...{ ops, close, title }}
      confirm={s("credits.submit")}
      valid={!!(ready && reason.trim() && path.isSuccess && path.data.id && !path.isFetching)}
      submit={() =>
        ops.send({ action: "submit", kind, team, amount: value, reason: reason.trim(), template: path.data?.id })
      }
    >
      {teams && teams.length > 1 ? (
        <label className={column}>
          {s("credits.teamPicker")}
          <MonthlySelect value={selected} onChange={(e) => select(e.target.value)}>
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
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-primary/5 px-4 py-3 text-sm">
        {limit != null && (
          <span>
            {s("credits.requestable")}{" "}
            <strong className="ml-2 text-lg tabular-nums text-primary">{money(limit)}</strong>
          </span>
        )}
        <span>
          {s("credits.reviewAt")} <b className="ml-1">{date(wallet.ends)}</b>
        </span>
      </div>
      <label className={column}>
        {s("credits.amount")}
        <Input
          autoFocus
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
        <p className="text-sm text-muted-foreground">{s("credits.noAvailable")}</p>
      ) : (
        exceeds && (
          <p className="text-sm text-destructive" role="alert">
            {s("credits.maxRequest", { amount: money(limit!) })}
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

/** 组织预警可单独开启、修改或关闭。只发送阈值，不增减余额。输入无效或后台拒绝时保留表单。 */
export function WarningSettings({ ops, close }: ActionProps) {
  const { s } = useStudioText();
  const [active, enable] = useState(!!ops.wallet.warning),
    [raw, set] = useState(ops.wallet.warning ? String(ops.wallet.warning) : "");
  return (
    <ActionDialog
      ops={ops}
      close={close}
      title={s("credits.monthlyWarning")}
      confirm={s("credits.save")}
      valid={!active || (Number(raw) >= 0.0001 && Number(raw) <= 1e12)}
      submit={() => ops.send({ action: "set_warning", amount: active ? Number(raw) : 0 })}
    >
      <label className="flex items-center gap-2 text-sm font-semibold">
        <input type="checkbox" className="accent-primary" checked={active} onChange={(e) => enable(e.target.checked)} />
        {s("credits.enableWarning")}
      </label>
      {active && (
        <label className={column}>
          {s("credits.thresholdUsd")}
          <Input required min={0.0001} step="any" type="number" value={raw} onChange={(e) => set(e.target.value)} />
        </label>
      )}
      <p className="text-sm text-muted-foreground">{s("credits.warningHelp")}</p>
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

/** 统一组织新增与已有余额分配。团队授权只开放本团队本月成员，组织入账只向系统管理员开放。
 * 切换目的地、团队或来源时重置不再有效的选择，用户确认后才向后台提交一次真实流水。 */
export function IssueCredits({ ops, initial, close }: ActionProps & { initial?: string }) {
  const { s, money } = useStudioText(),
    { org, wallet, data } = ops;
  const teams = org.teams.filter((t) => wallet.admin || covers(org, "pool.allocate", t.id));
  const defaultTarget = wallet.system && !teams.length ? "org" : "team";
  const [scope, change] = useState(wallet.admin ? defaultTarget : "person");
  const [team, pick] = useState(teams.find((t) => t.id === initial)?.id ?? teams[0]?.id ?? "");
  const [member, select] = useState(""),
    [raw, input] = useState(""),
    [reason, describe] = useState("");
  const [selected, source] = useState(wallet.admin ? "new" : "team"),
    [month, choose] = useState(wallet.month);
  const options = wallet.recipients?.filter((r) => r.team_id === team) ?? [];
  const toOrg = scope === "org",
    toMember = scope === "person";
  const from = toOrg ? "new" : selected;
  const bucket = wallet.totals?.find((t) => t.month === wallet.month);
  const orgBalance = from === "organization" ? bucket?.unassigned : undefined;
  const available = from === "team" ? data.pools.find((p) => p.team === team)?.available : orgBalance;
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
    (toOrg ? wallet.system : teams.some((t) => t.id === team)) &&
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
          team: toOrg ? "" : team,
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
          {(wallet.system ? ["org", "team", "person"] : ["team", "person"]).map((k) => (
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
      {toOrg ? (
        <strong>{org.name}</strong>
      ) : (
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
      )}
      {wallet.admin && !toOrg && (
        <label className={column}>
          {s("credits.funding")}
          <MonthlySelect value={from} onChange={(e) => source(e.target.value)}>
            <option value="new">{s("credits.creditNew")}</option>
            {!!bucket?.unassigned && <option value="organization">{s("credits.creditOrganization")}</option>}
            {toMember && covers(org, "pool.allocate", team) && <option value="team">{s("credits.creditTeam")}</option>}
          </MonthlySelect>
        </label>
      )}
      {from === "new" ? (
        <CreditMonth current={wallet.month} value={month} change={choose} />
      ) : (
        <div className="flex flex-wrap justify-between gap-2 rounded-lg bg-primary/5 p-3 text-sm">
          <span>{s(from === "team" ? "credits.teamAvailable" : "credits.unassigned")}</span>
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
      {from === "new" && <CreditWarning scheduled={scheduled} notice={warningFor(wallet, effective, value)} />}
    </ActionDialog>
  );
}
