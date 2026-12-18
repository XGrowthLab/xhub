"use client";
import { useState } from "react";
import { ArrowRight, Download, RefreshCw, Search } from "lucide-react";
import { useI18n } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { Status } from "./DispatchBoard";
import { useStudioText, box, hint, rowOperation, type Dispatch, type Operations } from "./studio";
import type { MonthlyForm, MonthlyEntry, MonthlyAction } from "./types";

type Person = {
  id: string;
  name: string;
  team: string;
  teamName: string;
  entry?: MonthlyEntry;
  dispatch?: Dispatch;
  source: string;
  choice?: string;
  actual?: string;
};
type Props = {
  ops: Operations;
  form: MonthlyForm;
  entries: MonthlyEntry[];
  permissions: MonthlyAction[];
  closed: boolean;
  edit: (entry: MonthlyEntry) => void;
  download: (kind: "choices" | "usage", ids?: string[]) => void;
  reload: () => void;
  go?: (team: string) => void;
};

/** 根据本人答卷或核对权限返回该人的处理状态。优先显示服务端发放结果，已核对的待确认成员不能显示为已发。 */
export function collectionState(p: Person) {
  const state = p.dispatch?.state;
  if (state === "warning" && !p.choice && !p.dispatch?.linked) return "noResponse";
  if (
    state &&
    ["warning", "waiting", "applied", "expired", "blocked", "scheduled", "archived", "failed"].includes(state)
  )
    return state;
  if (p.entry?.verified || state === "ready") return "checked";
  return p.choice ? "warning" : "noResponse";
}

/** 选择来源与当前显示的选项保持一致。开放中的默认值不是本人的提交，审批改选也不应标成原填。 */
export function answerSource(p: Person, closed: boolean) {
  if (p.actual && p.actual !== p.choice) return "changeSource";
  if (p.source !== "unfilled") return p.source;
  return closed && p.choice ? "atClose" : "unanswered";
}

/** 对同一张表的已授权答卷和核对摘要按成员合并。只核对的角色拿不到答卷邮箱或补录资格。
 * 输入已由服务端裁剪；仅使用本表且有核对权的快照，不把本人兜底行或其他表的发放行拼进来。 */
export function rosterFor(form: MonthlyForm, entries: MonthlyEntry[], rows: Dispatch[]): Person[] {
  const people = new Map<string, Person>();
  for (const e of entries)
    if (e.form_id === form.id)
      people.set(e.user_id, {
        id: e.user_id,
        name: e.name || e.email,
        team: e.team_id,
        teamName: e.team_name,
        entry: e,
        source: e.source,
        choice: e.effective_option_id,
        actual: e.applied_option_id,
      });
  for (const r of rows) {
    if (r.form !== form.id || !r.verify) continue;
    const prev = people.get(r.user);
    people.set(r.user, {
      id: r.user,
      name: r.name || prev?.name || r.user,
      team: r.team,
      teamName: r.team_name,
      entry: prev?.entry,
      dispatch: r,
      source: r.source,
      choice: prev?.choice ?? r.answered ?? r.option,
      actual: r.granted || r.state === "applied" ? r.option : prev?.actual,
    });
  }
  return Array.from(people.values());
}

/** 按本团队整组送审，展示筛选外人数和未填写人数。各团队独立输入并二次确认，失败保留原因。 */
function ArchiveGroup({
  ops,
  form,
  group,
  visible,
}: {
  ops: Operations;
  form: MonthlyForm;
  group: Person[];
  visible: Person[];
}) {
  const { s: translate } = useStudioText(),
    [reason, write] = useState(""),
    [review, show] = useState(false);
  const team = group[0].team;
  const missing = group.filter((p) => p.source === "unfilled").length;
  const waiting = ops.data.tickets.some(
    (t) => t.kind === "archive" && t.form === form.id && t.team === team && t.state === "pending",
  );
  const keepBlank = missing > 0 && !form.default_option_id;
  return (
    <div className="space-y-2 rounded-xl border bg-muted/25 p-3">
      <strong>{translate("archiveGroup", { team: group[0].teamName, n: group.length })}</strong>
      <p className={hint}>
        {translate("archiveScope", { n: group.length, missing, hidden: group.length - visible.length })}
      </p>
      {waiting && <Status state="pending" />}
      {!waiting && keepBlank && <p className={hint}>{translate("archiveBlank")}</p>}
      {!waiting && (
        <div className="flex flex-wrap gap-2">
          <Input
            className="min-w-36 flex-1"
            aria-label={translate("reason")}
            placeholder={translate("reason")}
            maxLength={1000}
            value={reason}
            onChange={(e) => {
              write(e.target.value);
              show(false);
            }}
          />
          <Button
            disabled={!reason.trim()}
            onClick={async () => {
              if (!review) {
                show(true);
                return;
              }
              if (await ops.send({ action: "submit", kind: "archive", form: form.id, team, reason })) {
                write("");
                show(false);
              }
            }}
          >
            {translate(review ? "archiveConfirm" : "archive")}
          </Button>
        </div>
      )}
    </div>
  );
}

/** 用答卷来源筛选当前授权名单，不改写答卷。传入查询后的人员与选中的来源，返回可展示与导出的子集。
 * 默认方案与改选结果不改变原始提交来源。未知筛选项返回空集，避免导出范围意外扩大。 */
export function responsesBySource(people: Person[], filter: string) {
  if (filter === "allEntries") return people;
  if (filter === "unanswered") return people.filter((p) => p.source === "unfilled");
  if (filter === "self" || filter === "supplement") return people.filter((p) => p.source === filter);
  return [];
}

/** 以当前表单为唯一上下文，开放期查看进度，截止后才开放批量核对及按人更正。
 * 导出按独立权限执行，筛选、分页和操作共用同一名单；跳转时只传当前团队，不跨页保存任何预检令牌。 */
export default function CollectionRoster({
  ops,
  form,
  entries,
  permissions,
  closed,
  edit,
  download,
  reload,
  go,
}: Props) {
  const { s: translate, money, date } = useStudioText(),
    { t } = useI18n();
  const [query, search] = useState(""),
    [team, filterTeam] = useState(""),
    [filter, pick] = useState("allEntries"),
    [page, move] = useState(0);
  const [picked, select] = useState<string[]>([]),
    [reason, write] = useState(""),
    [full, setFull] = useState(false);
  const people = rosterFor(form, entries, ops.data.rows);
  const teams = new Map(people.map((p) => [p.team, p.teamName]));
  const queryText = query.trim().toLowerCase();
  const inScope = people.filter(
    (p) =>
      (!team || p.team === team) &&
      [p.name, p.teamName, p.entry?.email].some((v) => v?.toLowerCase().includes(queryText)),
  );
  const pending = responsesBySource(inScope, "unanswered").length;
  // 以答卷来源区分员工填写、授权补录与未填。默认项不会改变填写状态，额度改选另在行内展示。
  const filters = [
    ["allEntries", inScope.length],
    ["self", responsesBySource(inScope, "self").length],
    ["supplement", responsesBySource(inScope, "supplement").length],
    ["unanswered", pending],
  ] as const;
  const visible = responsesBySource(inScope, filter);
  const pages = Math.max(1, Math.ceil(visible.length / 25)),
    current = Math.min(page, pages - 1);
  const filtered = !!team || !!queryText || filter !== "allEntries";
  const verify = closed
    ? visible.flatMap((p) => (p.dispatch && rowOperation(p.dispatch) === "verify" ? [p.dispatch.token] : []))
    : [];
  const chosen = new Set(picked),
    tokens = verify.filter((k) => chosen.has(k));
  const available = new Set(verify);
  const readable = permissions.includes("entry.read") || people.length > 0;
  const exports = (["choices", "usage"] as const).filter((k) =>
    k === "choices" ? permissions.includes("entry.export") : form.linked && permissions.includes("usage.export"),
  );
  const subset = filtered && !full;
  const limit = subset && (!visible.length || visible.length > 1000);
  const mayEdit = closed && permissions.includes("entry.supplement") && people.some((p) => p.entry?.can_supplement);
  const columns = [
    "person",
    closed && form.linked ? "resolvedPlan" : "answers",
    "source",
    ...(closed ? ["state"] : []),
    ...(mayEdit ? ["entryActions"] : []),
  ];
  const plans = new Map(form.options.map((o) => [o.id, o]));
  const progress = inScope.length ? Math.round(100 * (1 - pending / inScope.length)) : 0;
  /** 名单范围改变即丢弃跨范围选择、说明和全量导出开关。 */
  function clear() {
    move(0);
    select([]);
    write("");
    setFull(false);
  }
  /** 空结果页恢复完整授权名单，同时丢弃全量导出选择与已有核对说明。 */
  function resetFilters() {
    filterTeam("");
    search("");
    pick("allEntries");
    clear();
  }
  if (!readable && !exports.length && !go) return null;
  return (
    <section aria-label={t("monthlyForms.entries")} className={box + " @container/roster"}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-base font-semibold">{readable ? t("monthlyForms.entries") : translate("exportFull")}</h3>
        <div className="flex flex-wrap items-center gap-2 @max-md/roster:w-full @max-md/roster:[&>button]:flex-1">
          {readable && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                clear();
                reload();
              }}
            >
              <RefreshCw size={15} />
              {translate("refreshRoster")}
            </Button>
          )}
          {filtered && visible.length > 0 && !!exports.length && (
            <MonthlySelect
              aria-label={translate("exportSubset", { n: visible.length })}
              value={full ? "all" : "scope"}
              onChange={(e) => setFull(e.target.value === "all")}
            >
              <option value="scope">{translate("exportSubset", { n: visible.length })}</option>
              <option value="all">{translate("exportFull")}</option>
            </MonthlySelect>
          )}
          {(!filtered || visible.length > 0) &&
            exports.map((kind) => (
              <Button
                key={kind}
                variant="outline"
                size="sm"
                disabled={limit}
                onClick={() => download(kind, subset ? visible.map((p) => p.id) : undefined)}
              >
                <Download size={15} />
                {t(kind === "choices" ? "monthlyForms.exportChoices" : "monthlyForms.exportUsage")}
              </Button>
            ))}
          {closed && go && (
            <Button size="sm" onClick={() => go(team)}>
              {translate(
                people.some((p) => p.dispatch && !["applied", "expired"].includes(p.dispatch.state)) || !people.length
                  ? "continueGrant"
                  : "viewGrant",
              )}
              <ArrowRight size={15} />
            </Button>
          )}
        </div>
      </div>
      {limit && visible.length > 1000 && !!exports.length && (
        <p role="alert" className={hint}>
          {translate("subsetLimit")}
        </p>
      )}
      {!readable ? (
        <p className={hint}>{exports.length ? t("monthlyForms.exportOnly") : translate("grantScope")}</p>
      ) : (
        <>
          <div className="grid gap-x-8 gap-y-3 rounded-xl bg-muted/40 px-4 py-3 @lg/roster:grid-cols-[minmax(14rem,1.15fr)_1fr]">
            <div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium">{translate("fillProgress")}</span>
                <span className="font-semibold tabular-nums">
                  {inScope.length - pending} / {inScope.length}
                </span>
              </div>
              <div className="my-2 h-1.5 overflow-hidden rounded-full bg-border">
                <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: progress + "%" }} />
              </div>
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{translate("audience", { n: inScope.length })}</span>
                <span>{progress}%</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-around gap-x-6 gap-y-3">
              {form.options.map((o) => (
                <div key={o.id} className="flex min-w-0 items-baseline gap-2">
                  <span className="break-words text-muted-foreground">{o.label}</span>
                  <strong className="tabular-nums">
                    {
                      inScope.filter((p) => (p.actual || p.source !== "unfilled") && (p.actual || p.choice) === o.id)
                        .length
                    }
                  </strong>
                </div>
              ))}
            </div>
          </div>
          {pending > 0 && (
            <p className="text-xs text-muted-foreground">
              {form.default_option_id
                ? translate(closed ? "defaultAfter" : "defaultBefore", {
                    plan: plans.get(form.default_option_id)?.label ?? "—",
                  })
                : translate("noDefaultYet")}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex flex-wrap gap-0.5 rounded-lg bg-muted/60 p-1">
              {filters
                .filter(([key]) => key !== "supplement" || closed)
                .map(([key, n]) => (
                  <button
                    key={key}
                    aria-pressed={filter === key}
                    className="monthly-filter rounded-md px-2.5 py-1.5 font-medium text-sm text-muted-foreground hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-sm"
                    onClick={() => {
                      pick(key);
                      clear();
                    }}
                  >
                    {translate(key === "supplement" ? "supplemented" : key)}{" "}
                    <span
                      className={
                        filter === key
                          ? "ml-1 rounded-full bg-primary/10 px-1.5 text-xs tabular-nums text-primary"
                          : "ml-1 rounded-full px-1.5 text-xs tabular-nums"
                      }
                    >
                      {n}
                    </span>
                  </button>
                ))}
            </div>
            {teams.size > 1 && (
              <MonthlySelect
                value={team}
                aria-label={translate("team")}
                onChange={(e) => {
                  filterTeam(e.target.value);
                  clear();
                }}
              >
                <option value="">{translate("allTeams")}</option>
                {[...teams].map(([k, name]) => (
                  <option key={k} value={k}>
                    {name}
                  </option>
                ))}
              </MonthlySelect>
            )}
            <div className="relative min-w-44 flex-1">
              <Search className="absolute left-3 top-3 size-4 text-muted-foreground" />
              <Input
                type="search"
                className="h-10 pl-9"
                value={query}
                aria-label={translate("entrySearch")}
                placeholder={translate("entrySearch")}
                onChange={(e) => {
                  search(e.target.value);
                  clear();
                }}
              />
            </div>
          </div>
          {visible.length === 0 ? (
            <div className="rounded-xl border border-dashed py-6 text-center text-muted-foreground">
              <p>{translate(filtered ? "emptySearch" : "emptyRoster")}</p>
              {filtered && (
                <Button className="mt-2" size="sm" variant="outline" onClick={resetFilters}>
                  {translate("clearRoster")}
                </Button>
              )}
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border">
              <table className="w-full text-left text-sm @max-lg/roster:block">
                <thead className="bg-muted/45 text-xs text-muted-foreground @max-lg/roster:sr-only">
                  <tr>
                    {verify.length > 0 && (
                      <th className="w-9 pl-3">
                        <input
                          type="checkbox"
                          aria-label={translate("pickAll")}
                          checked={tokens.length === Math.min(1000, verify.length)}
                          onChange={(e) => select(e.target.checked ? verify.slice(0, 1000) : [])}
                        />
                      </th>
                    )}
                    {columns.map((k) => (
                      <th key={k} className="px-3 py-3 font-medium">
                        {translate(k)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y @max-lg/roster:block">
                  {visible.slice(current * 25, current * 25 + 25).map((p) => {
                    const d = p.dispatch,
                      e = p.entry;
                    const blank = p.source === "unfilled",
                      fallback = blank && !closed;
                    const choice = plans.get(p.actual || p.choice || "");
                    const changed = p.actual && p.actual !== p.choice;
                    const answeredTone =
                      p.source === "supplement"
                        ? "bg-primary/10 text-primary"
                        : "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300";
                    const state = collectionState(p);
                    return (
                      <tr
                        key={p.id}
                        className="hover:bg-muted/20 @max-lg/roster:grid @max-lg/roster:grid-cols-2 @max-lg/roster:items-center @max-lg/roster:gap-2 @max-lg/roster:p-3 @max-lg/roster:[&>td]:p-0"
                      >
                        {verify.length > 0 && (
                          <td className="pl-3">
                            {d && available.has(d.token) && (
                              <input
                                type="checkbox"
                                aria-label={translate("pick", { person: p.name })}
                                checked={chosen.has(d.token)}
                                disabled={!chosen.has(d.token) && tokens.length >= 1000}
                                onChange={(ev) =>
                                  select(ev.target.checked ? [...tokens, d.token] : tokens.filter((k) => k !== d.token))
                                }
                              />
                            )}
                          </td>
                        )}
                        <td className="max-w-44 p-3 [overflow-wrap:anywhere] @max-lg/roster:col-span-2">
                          <div className="font-medium">{p.name}</div>
                          <div className="text-xs leading-5 text-muted-foreground">
                            <span className="text-foreground/80">{p.teamName}</span>
                            {e?.email && <span className="block truncate">{e.email}</span>}
                          </div>
                        </td>
                        <td className="p-3 [overflow-wrap:anywhere] @max-sm/roster:col-span-2">
                          {fallback ? (
                            <span className="text-muted-foreground">{translate("noReply")}</span>
                          ) : (
                            <>
                              <span className="font-medium">{choice?.label || "—"}</span>
                              {form.linked && choice?.amount_usd != null && (
                                <div className="text-xs tabular-nums text-muted-foreground">
                                  {money(choice.amount_usd)}
                                </div>
                              )}
                            </>
                          )}
                          {fallback && choice && (
                            <div className="text-xs text-muted-foreground">
                              {translate("awaitingDefault", { plan: choice.label })}
                            </div>
                          )}
                          {d?.limit != null && d.limit !== d.amount && (
                            <div className="text-xs font-medium leading-5 text-primary">
                              {translate("inclAdjustments", { n: money(d.limit) })}
                            </div>
                          )}
                          {changed && (
                            <details className="mt-1 text-xs leading-5 text-muted-foreground">
                              <summary className="cursor-pointer">{translate("viewOriginal")}</summary>
                              <p>
                                {plans.get(p.choice || "")?.label || "—"} · {translate(blank ? "atClose" : p.source)}
                              </p>
                              {e?.updated_at && <p>{date(e.updated_at)}</p>}
                            </details>
                          )}
                          {e?.original_option && e.original_option !== e.option_id && (
                            <p className="text-xs text-muted-foreground">
                              {translate("firstChoice")} · {plans.get(e.original_option)?.label}
                            </p>
                          )}
                        </td>
                        <td className="p-3">
                          <span
                            className={`inline-block rounded-md px-2 py-1 text-xs font-medium ${blank ? "bg-amber-500/10 text-amber-800 dark:text-amber-300" : answeredTone}`}
                          >
                            {translate(answerSource(p, closed))}
                          </span>
                          {!changed && e?.updated_at && (
                            <div className="text-xs text-muted-foreground">{date(e.updated_at)}</div>
                          )}
                        </td>
                        {closed && (
                          <td className="p-3">
                            <Status state={state} />
                            {go && d?.confirm && ["waiting", "ready", "failed"].includes(d.state) && (
                              <button
                                type="button"
                                className="mt-1 block text-xs font-medium text-primary hover:underline"
                                onClick={() => go(p.team)}
                              >
                                {translate(d.state === "failed" ? "openRetry" : "openCheck")} →
                              </button>
                            )}
                          </td>
                        )}
                        {mayEdit && (
                          <td className="p-3">
                            {e?.can_supplement && !p.actual && (
                              <Button size="sm" variant="outline" onClick={() => edit(e)}>
                                {blank ? t("monthlyForms.supplement") : translate("editEntry")}
                              </Button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {pages > 1 && (
            <div className="flex items-center justify-end gap-3">
              <Button size="sm" variant="outline" disabled={!current} onClick={() => move(current - 1)}>
                {translate("back")}
              </Button>
              {current + 1} / {pages}
              <Button size="sm" variant="outline" disabled={current + 1 >= pages} onClick={() => move(current + 1)}>
                {translate("next")}
              </Button>
            </div>
          )}
          {verify.length > 0 && (
            <div className="flex flex-wrap items-center gap-3 rounded-xl bg-muted/35 p-3">
              <span className={hint}>{translate("reviewSelection", { n: tokens.length })}</span>
              <Input
                className="min-w-48 flex-1"
                maxLength={1000}
                aria-label={translate("reason")}
                placeholder={translate("reason")}
                value={reason}
                onChange={(e) => write(e.target.value)}
              />
              <Button
                disabled={!tokens.length || !reason.trim()}
                onClick={async () => {
                  if (await ops.send({ action: "verify", tokens, reason })) clear();
                }}
              >
                {translate("verify")}
              </Button>
            </div>
          )}
          {closed &&
            !form.linked &&
            [
              ...new Set(
                visible
                  .filter((p) => p.dispatch?.approval && ["warning", "blocked"].includes(p.dispatch.state))
                  .map((p) => p.team),
              ),
            ].map((id) => (
              <ArchiveGroup
                key={id + ":" + filter + ":" + query}
                ops={ops}
                form={form}
                group={people.filter((p) => p.team === id)}
                visible={visible.filter((p) => p.team === id)}
              />
            ))}
        </>
      )}
    </section>
  );
}
