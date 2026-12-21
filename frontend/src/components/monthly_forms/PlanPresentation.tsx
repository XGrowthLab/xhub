"use client";

import { useT } from "@/i18n";
import { useStudioText } from "./studio";
import { monthlyFormState } from "./formState";
import type { MonthlyForm, MonthlyOption, MonthlyOrganization } from "./types";

/** 用同一个样式展示选项序号。options 按服务端快照排列，返回与该数组等长的显示项。
 * 优先使用原名自带的单字母或“字母 · 名称”。混排时预留原有字母，缺号按顺序补齐，
 * 超过 Z 接着使用 AA。不会把“AI 工具”等普通名称拆开，也不修改业务标识及答案。 */
export function displayChoices(options: Pick<MonthlyOption, "label">[]) {
  const labels = options.map(({ label }) => /^([A-Z])(?:\s*·\s*([\s\S]+))?$/u.exec(label));
  const taken = new Set(labels.map((m) => m?.[1]));
  let next = 0;
  return options.map(({ label }, index) => {
    const match = labels[index];
    if (match) return { code: match[1], text: match[2] ?? "" };
    let code = "";
    do {
      let n = ++next;
      code = "";
      while (n) {
        code = String.fromCharCode(65 + ((n - 1) % 26)) + code;
        n = Math.floor((n - 1) / 26);
      }
    } while (taken.has(code));
    return { code, text: label };
  });
}

/** 展示选项的编号与原名。choice 为 displayChoices 对应项；可嵌入单选标签、模板、详情与统计。
 * 长名称允许换行，纯字母选项只显示编号，表单提交及无障碍控件仍以原始选项为准。 */
export function ChoiceName({ choice }: { choice: ReturnType<typeof displayChoices>[number] }) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-start gap-2 align-middle text-sm font-medium text-foreground">
      <span className="inline-grid h-6 min-w-6 shrink-0 place-items-center rounded-md bg-sky-100/80 px-1.5 text-xs font-semibold text-sky-800 dark:bg-sky-400/15 dark:text-sky-200">
        {choice.code}
      </span>
      {choice.text && <span className="min-w-0 leading-6 [overflow-wrap:anywhere]">{choice.text}</span>}
    </span>
  );
}

type Audience = Pick<MonthlyForm, "team_ids" | "user_ids" | "audience_limited" | "participant_count" | "status">;

/** 将表单或复用模板的参与范围转换为可见团队与人数。org 只含调用方获准查看的目录。
 * 未授权的团队不回显编号和总人数。指定人员优先于团队范围，已发布的整组方案显示当前纳入人数。 */
export function planAudience(form: Audience, org: MonthlyOrganization) {
  const ids = form.team_ids ?? [];
  const directory = new Map(org.teams.map((team) => [team.id, team.name]));
  const teams = ids.flatMap((id) => directory.get(id) || []);
  const limited = !!form.audience_limited || teams.length !== ids.length;
  const selected = form.user_ids?.length;
  const count = limited ? undefined : selected || (form.status === "published" ? form.participant_count : undefined);
  let label = teams.length ? "dynamicTeams" : "everyTeam";
  if (limited) label = "visibleScope";
  else if (selected) label = "bundlePeople";
  else if (count != null) label = "activeScope";
  return { teams, label, count };
}

/** 列表、详情及模板共用的人员范围。form 提供快照，org 决定可显示名称，返回团队标签及独立的人数说明。
 * 指定名单未按团队限定时只写人数，不显示“全部团队”。不额外查询成员。 */
export function PlanAudience({ form, org }: { form: Audience; org: MonthlyOrganization }) {
  const { s } = useStudioText();
  const { teams, label, count } = planAudience(form, org);
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      {!!teams.length && (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-muted-foreground">{s("team")}</span>
          {teams.map((team, index) => (
            <span className="rounded-md bg-muted px-2 py-1 text-xs font-medium [overflow-wrap:anywhere]" key={index}>
              {team}
            </span>
          ))}
        </span>
      )}
      <span className="inline-flex flex-wrap items-center gap-x-2">
        <span className="text-muted-foreground">{s("participantScope")}</span>
        <span className="font-medium">{s(label, count == null ? undefined : { n: count })}</span>
      </span>
    </span>
  );
}

const statusColor = {
  open: "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
  draft: "bg-amber-500/10 text-amber-800 dark:text-amber-300",
  scheduled: "bg-sky-500/10 text-sky-800 dark:text-sky-300",
  closed: "bg-muted text-muted-foreground",
  voided: "bg-muted text-muted-foreground",
};

/** 依据 linked 展示用途，按可选 state 展示当前填报状态。两者独立于方案名称，员工端另用本人答卷状态。
 * 只有已知的额度关联才能显示发放类型，历史人工确认的具体条件在时间信息中另列。 */
export function PlanBadges({ linked, state }: { linked: boolean; state?: ReturnType<typeof monthlyFormState> }) {
  const t = useT();
  const { s } = useStudioText();
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-xs font-medium">
      <span
        className={`rounded-md px-2 py-1 ${linked ? "bg-sky-500/10 text-sky-800 dark:text-sky-300" : "bg-violet-500/10 text-violet-800 dark:text-violet-300"}`}
      >
        {s(linked ? "creditPlan" : "surveyOnly")}
      </span>
      {state && (
        <span className={"rounded-md px-2 py-1 " + statusColor[state]}>{t("monthlyForms.status." + state)}</span>
      )}
    </span>
  );
}

/** 给标题和任务切换器提取展示用名称。传入原题与当前界面的用途译文，仅折起末尾完全匹配的用途。
 * 不匹配、译文为空或截取后没有名称时返回原题；不改动筛选、无障碍标题和提交时使用的原始数据。 */
export function planTitleText(title: string, purpose: string) {
  const suffix = " · " + purpose;
  if (!purpose || !title.endsWith(suffix)) return title;
  const name = title.slice(0, -suffix.length);
  return name.trim() ? name : title;
}

/** 将员工与管理端的原题、用途和状态分区显示。title 为原题，linked 与 state 只决定标签，
 * 部分旧问卷把当前语言的用途写在末尾；仅在完全匹配时将该片段作为标签，保留可访问的完整原题。
 * 不修改原始值，筛选、编辑、切换语言和服务端提交均使用保存的标题。 */
export function PlanHeading({
  title,
  linked,
  state,
}: {
  title: string;
  linked: boolean;
  state?: ReturnType<typeof monthlyFormState>;
}) {
  const { s } = useStudioText();
  const name = planTitleText(title, s(linked ? "creditPlan" : "surveyOnly"));
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="font-semibold [overflow-wrap:anywhere]">{name}</span>
      <PlanBadges linked={linked} state={state} />
    </span>
  );
}
