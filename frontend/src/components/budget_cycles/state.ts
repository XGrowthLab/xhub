import { wallInput } from "@/components/monthly_forms/zone";
import { formatMonthlyDate, utcISO, type FormDraft } from "@/components/monthly_forms/formState";
import type { BudgetCycleInput, BudgetCyclePolicy, BudgetCyclePreview } from "./types";

/** 周期设置的本地编辑态；金额保留文本，避免空输入被隐式当成零额度。 */
export interface BudgetCycleDraft {
  day: number;
  time: string;
  timezone: string;
  defaultBudget: string;
  userIDs: string[];
  overrides: Record<string, string>;
  enabled: boolean;
  revision: number;
}

/** 从已保存策略生成独立编辑态；空策略默认每月一日北京零时，但不自动选择员工。
 * 设置页初始化调用，返回深复制列表，保存前仍必须显式预览，无预算写入。 */
export function makeBudgetCycleDraft(policy: BudgetCyclePolicy | null): BudgetCycleDraft {
  if (!policy)
    return {
      day: 1,
      time: "00:00",
      timezone: "Asia/Shanghai",
      defaultBudget: "1000",
      userIDs: [],
      overrides: {},
      enabled: true,
      revision: 0,
    };
  return {
    day: policy.schedule.day,
    time: `${String(policy.schedule.hour).padStart(2, "0")}:${String(policy.schedule.minute).padStart(2, "0")}`,
    timezone: policy.schedule.timezone,
    defaultBudget: String(policy.default_budget),
    userIDs: [...policy.user_ids],
    overrides: Object.fromEntries(policy.overrides.map((item) => [item.user_id, String(item.budget)])),
    enabled: policy.enabled,
    revision: policy.revision,
  };
}

/** 解析非负有限 USD 金额；空串、负数与超限返回 null，调用方可区分未填写和明确的零。
 * 草稿及调整输入使用，不舍入用户输入，不计算或写入账单。 */
export function parseBudgetAmount(value: string): number | null {
  if (!value.trim()) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 && amount <= 1e12 ? amount : null;
}

/** 检查本地配置的可见输入；返回翻译后缀或空串，后台仍是日历、成员及预算规则的最终裁决方。
 * 预览前执行；时区只校验格式支持，不在浏览器推算 DST 或未来生效边界。 */
export function validateBudgetCycleDraft(draft: BudgetCycleDraft, fromForms = false): string {
  const invalidDay = !Number.isInteger(draft.day) || draft.day < 0 || draft.day > 31;
  if (invalidDay || !/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) return "schedule";
  if (!draft.timezone || draft.timezone === "Local") return "timezone";
  try {
    new Intl.DateTimeFormat("en", { timeZone: draft.timezone });
  } catch {
    return "timezone";
  }
  if (parseBudgetAmount(draft.defaultBudget) === null) return "amount";
  if (
    (!fromForms && !draft.userIDs.length) ||
    draft.userIDs.length > 1000 ||
    new Set(draft.userIDs).size !== draft.userIDs.length
  )
    return "members";
  for (const userID of draft.userIDs) {
    if (!userID.trim()) return "members";
    const amount = draft.overrides[userID];
    if (amount?.trim() && parseBudgetAmount(amount) === null) return "overrides";
  }
  return "";
}

/** 把已校验草稿转成严格 API 输入；返回数值金额与显式名单，不包含未选中成员的旧覆盖值。
 * 预览、保存共用，调用前必须通过 validateBudgetCycleDraft，不修改原草稿。 */
export function budgetCycleInput(draft: BudgetCycleDraft): BudgetCycleInput {
  const [hour, minute] = draft.time.split(":").map(Number);
  return {
    schedule: { day: draft.day, hour, minute, timezone: draft.timezone },
    default_budget: Number(draft.defaultBudget),
    user_ids: [...draft.userIDs],
    overrides: draft.userIDs
      .filter((id) => draft.overrides[id]?.trim())
      .map((user_id) => ({ user_id, budget: Number(draft.overrides[user_id]) })),
    enabled: draft.enabled,
    revision: draft.revision,
  };
}

/** 格式化周期服务器时间；参数为绝对时刻、语言及时区，返回展示文本，未设置时间显示破折号。
 * 使用后台确定的边界，避免把 Go 零时间展示成公元一年，也不由浏览器计算下次刷新。 */
export function formatBudgetCycleDate(value: string | undefined, locale: string, timezone = "UTC"): string {
  if (!value || value.startsWith("0001-")) return "—";
  return formatMonthlyDate(value, locale, timezone);
}

/** 生成自然月 UTC 报表默认日期；输入显式当前时间，返回包含开始/排除结束，跨年由 UTC 日历处理。
 * 只用于统计区间默认值，不计算或影响预算刷新日历。 */
export function defaultBudgetReportDates(now: Date): { start: string; end: string } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10),
  };
}

/** 校验报表 UTC 日期并转成绝对起止；非法或倒序返回 null，不接受浏览器自动归一化的不存在日期。 */
export function budgetCycleReportRange(dates: { start: string; end: string }): { start: string; end: string } | null {
  if (![dates.start, dates.end].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))) return null;
  const start = new Date(`${dates.start}T00:00:00Z`),
    end = new Date(`${dates.end}T00:00:00Z`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return null;
  const normalized = start.toISOString().slice(0, 10) === dates.start && end.toISOString().slice(0, 10) === dates.end;
  if (!normalized || start >= end) return null;
  return { start: start.toISOString(), end: end.toISOString() };
}

/** 将服务器下一周期填入表单草稿；输入为原草稿、纯预览和策略时区，返回新草稿，不触发任何写入。
 * 只填周期、归属月份、时区并收紧过晚/非法截止；开窗、选项、范围、用户文案保持原样，供显式复用按钮调用。 */
export function applyBudgetCycleToForm(
  draft: FormDraft,
  preview: Pick<BudgetCyclePreview, "effective_at" | "next_end">,
  timezone: string,
): FormDraft {
  const period_start = wallInput(preview.effective_at, timezone),
    period_end = wallInput(preview.next_end, timezone);
  const parts = new Intl.DateTimeFormat("en", { timeZone: timezone, year: "numeric", month: "2-digit" }).formatToParts(
    new Date(preview.effective_at),
  );
  const month = `${parts.find((part) => part.type === "year")!.value}-${parts.find((part) => part.type === "month")!.value}`;
  return {
    ...draft,
    period_start,
    period_end,
    timezone,
    month,
    closes_at: !utcISO(draft.closes_at) || draft.closes_at > period_start ? period_start : draft.closes_at,
  };
}
