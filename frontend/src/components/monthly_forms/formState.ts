import { wallInput, wallISO } from "./zone";
import type { MonthlyForm, MonthlyOption, MonthlyOrganization } from "./types";

export interface FormDraft {
  studio?: boolean;
  linked?: boolean;
  id?: string;
  title: string;
  description: string;
  month: string;
  timezone: string;
  opens_at: string;
  closes_at: string;
  period_start: string;
  period_end: string;
  options: MonthlyOption[];
  default_option_id: string;
  team_ids: string[];
  user_ids?: string[];
  revision: number;
}

/** 获取表单编辑动作自己的团队范围；参数为服务端上下文，返回能选团队和是否全组织。
 * 草稿编辑器调用，不能把导出/查看动作的范围借给编辑动作；缺少范围信息时不推断全组织授权。 */
export function formWriteScope(organization: MonthlyOrganization) {
  const grants = organization.grants?.filter((grant) => grant.action === "form.write") ?? [];
  const all = grants.some((grant) => grant.team_ids.length === 0);
  const ids = new Set(grants.flatMap((grant) => grant.team_ids));
  return { all, teams: organization.teams.filter((team) => all || ids.has(team.id)) };
}

/** 将合法 RFC3339 转为显式 UTC 的时间输入值；参数为接口时间，返回秒精度文本，非法时间返回空。
 * 编辑器初始化调用，不通过浏览器本地时区重新解释时间，无副作用。 */
export function utcInput(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 19) : "";
}

/** 将显式 UTC 输入转成 RFC3339；非法日期、缺少日期或时分返回 null，拒绝 Date 自动滚到下个月。
 * 保存前验证使用；不读取系统时区也不修改用户输入。 */
export function utcISO(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return null;
  const date = new Date(`${value}Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, value.length) !== value) return null;
  return date.toISOString();
}

/** 创建下一自然月的表单草稿或复制既有草稿；传入当前时间及已翻译默认文案，返回独立可编辑数据。
 * 编辑器首次挂载调用；默认提前五天开窗、周期开始时截止，只产生草稿，不自动发布或发放额度。 */
export function makeFormDraft(
  now: Date,
  defaults: { title: string; company: string; reimbursement: string },
  form?: MonthlyForm,
): FormDraft {
  if (form)
    return {
      ...form,
      options: form.options.map((option) => ({ ...option })),
      team_ids: [...form.team_ids],
      user_ids: [...(form.user_ids ?? [])],
      opens_at: wallInput(form.opens_at, form.timezone),
      closes_at: wallInput(form.closes_at, form.timezone),
      period_start: wallInput(form.period_start, form.timezone),
      period_end: wallInput(form.period_end, form.timezone),
    };
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1));
  return {
    title: defaults.title,
    description: "",
    month: start.toISOString().slice(0, 7),
    timezone: "UTC",
    opens_at: utcInput(new Date(start.getTime() - 5 * 86400000).toISOString()),
    closes_at: utcInput(start.toISOString()),
    period_start: utcInput(start.toISOString()),
    period_end: utcInput(end.toISOString()),
    options: [
      { id: "company", label: defaults.company, amount_usd: 1000 },
      { id: "reimbursement", label: defaults.reimbursement, amount_usd: 0 },
    ],
    default_option_id: "company",
    team_ids: [],
    revision: 0,
  };
}

/** 新收集表只输入开放与截止，返回截止日所在的收集月份和归档窗口。历史表单沿用原周期，关联时由后台替换为真实额度周期。 */
export function collectionWindow(form: FormDraft): FormDraft {
  if (!form.studio) return form;
  const closed = wallISO(form.closes_at, "Asia/Shanghai");
  if (!closed) return form;
  const end = new Date(closed);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return {
    ...form,
    month: form.closes_at.slice(0, 7),
    period_start: form.closes_at,
    period_end: wallInput(end.toISOString(), "Asia/Shanghai"),
  };
}

/** 检查草稿的可见输入；参数为当前表单，返回翻译键或空串。前端提前反馈，后台仍是权限与期限的最终判定方。 */
export function validateFormDraft(draft: FormDraft): string {
  if (!draft.title.trim() || !/^\d{4}-(0[1-9]|1[0-2])$/.test(draft.month)) return "required";
  try {
    new Intl.DateTimeFormat("en", { timeZone: draft.timezone });
  } catch {
    return "timezone";
  }
  const [open, close, start, end] = [draft.opens_at, draft.closes_at, draft.period_start, draft.period_end].map(
    (value) => wallISO(value, draft.timezone),
  );
  if (!open || !close || !start || !end || open >= close || close > start || start >= end) return "dates";
  if (
    draft.options.length < 1 ||
    draft.options.length > 20 ||
    draft.options.some(
      (option) =>
        !option.label.trim() ||
        (draft.linked && option.amount_usd === null) ||
        (option.reimbursement_usd != null &&
          (!Number.isFinite(option.reimbursement_usd) || option.reimbursement_usd < 0)) ||
        (option.amount_usd !== null && (!Number.isFinite(option.amount_usd) || option.amount_usd < 0)),
    )
  )
    return "options";
  if (
    new Set(draft.options.map((option) => option.id)).size !== draft.options.length ||
    !draft.default_option_id ||
    !draft.options.some((option) => option.id === draft.default_option_id)
  )
    return "default";
  return "";
}

/** 计算下一个未被占用的选项 ID；参数为现有选项，返回稳定非空编号，删除选项后不会与保留项冲突。 */
export function nextOptionID(options: MonthlyOption[]): string {
  let index = 1;
  while (options.some((option) => option.id === `option-${index}`)) index++;
  return `option-${index}`;
}

/** 按当前绝对时刻推导表单窗口；参数为表单和毫秒时间，返回可翻译状态。
 * 页面定时刷新与测试共用；截止时刻归入关闭区间，草稿永远不可提交，后台仍独立核验。 */
export function monthlyFormState(form: MonthlyForm, now: number): "draft" | "scheduled" | "open" | "closed" | "voided" {
  if (form.voided) return "voided";
  if (form.status === "draft") return "draft";
  if (now < Date.parse(form.opens_at)) return "scheduled";
  return now < Date.parse(form.closes_at) ? "open" : "closed";
}

/** 格式化接口时间用于展示；参数为时间、语言、表单时区和是否显示秒数，返回带时区日期文本，缺失返回破折号。
 * 所有周期卡片共用，错误时区回退 UTC，用户自定义标题不经翻译。 */
export function formatMonthlyDate(value: string | null, locale: string, timezone: string, seconds = false): string {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const timeStyle = seconds ? "medium" : "short";
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle, timeZone: timezone }).format(date);
  } catch {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle, timeZone: "UTC" }).format(date);
  }
}

/** 仅在新建表单时初始化可编辑的收集窗口。传入草稿和当前时刻，按北京时间写入本月截止建议值并清除默认额度。
 * 返回值为空，调用方稍后可套用已保存的方案。绝不对已有表单或已选额度周期调用。 */
export function initializeCollection(initial: FormDraft, now: Date) {
  initial.studio = true;
  initial.options = initial.options.map((o) => ({ ...o, amount_usd: null }));
  // 新问卷可在编辑时更换默认项，不能在无有效选项时伪造一个。已有方案按保存的快照读取。
  initial.default_option_id = initial.options[0]?.id ?? "";
  initial.timezone = "Asia/Shanghai";
  initial.opens_at = wallInput(now.toISOString(), initial.timezone);
  const next = new Date(initial.opens_at.slice(0, 10) + "T00:00:00Z");
  next.setUTCMonth(next.getUTCMonth() + 1, 0);
  initial.closes_at = next.toISOString().slice(0, 10) + "T23:59";
}
