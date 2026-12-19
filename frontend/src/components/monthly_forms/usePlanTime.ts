import { useEffect, useState } from "react";
import type { MonthlyEntry, MonthlyForm } from "./types";
import { monthlyFormState } from "./formState";

/** 从已发布的非作废方案中找最近的填报或额度变化时间。传入本人或管理列表及当前毫秒时间，忽略坏日期、已过边界和问卷的占位周期。
 * 没有未来变化返回正无穷，不触发计时器。只控制界面，发放和能否提交以服务端为准。 */
export function nextPlanBoundary(forms: MonthlyForm[], now: number) {
  let next = Infinity;
  for (const form of forms) {
    if (form.status !== "published" || form.voided) continue;
    const values = [form.opens_at, form.closes_at];
    if (form.linked) values.push(form.period_start, form.period_end);
    for (const value of values) {
      const boundary = Date.parse(value);
      if (boundary > now && boundary < next) next = boundary;
    }
  }
  return next;
}

/** 用最新列表响应时间校正界面时钟，在开窗、截止与额度边界切换状态，恢复前台时补齐浏览器暂停的计时。
 * 个人和管理页共用；只返回当前毫秒数。更新或离开时取消旧监听和定时器，不新增网络轮询。 */
export function usePlanTime(forms: MonthlyForm[], dataUpdatedAt: number) {
  const [clock, tick] = useState(() => Date.now());
  const now = Math.max(clock, dataUpdatedAt);
  const next = nextPlanBoundary(forms, now);
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    /** 定时到点或页面重新可见时读取实际毫秒数，避免按间隔递增导致后台页时间漂移。 */
    const refresh = () => tick(Date.now());
    const timer = setTimeout(refresh, Math.min(2147483647, Math.max(1, next - Date.now() + 1)));
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [next, now]);
  return now;
}

/** 仅对开放的个人任务显示答卷进度；未填采用默认项依旧待填。无个人记录或非开放状态保留表单状态。
 * 接收表单当前阶段、本人答卷来源，返回列表和卡片共用的翻译键，不据此推断发放状态。 */
export function submissionStatusKey(state: ReturnType<typeof monthlyFormState>, source?: MonthlyEntry["source"]) {
  if (state !== "open" || !source) return "monthlyForms.status." + state;
  const keys = { supplement: "supplemented", self: "mineDone", unfilled: "mineTodo" };
  return "monthlyForms.studio." + keys[source];
}

/** 读取方案的发放方式，供管理列表、详情和员工卡片说明规则。仅使用服务端发布标记，日期和已填状态都不能证明已发放。
 * 旧工作区方案未记录自动发布人时仍需人工确认。问卷、作废记录及更早的非工作区表单不新增发放承诺。 */
export function planDelivery(form: MonthlyForm) {
  if (!form.studio || !form.linked || form.voided) return undefined;
  if (form.automatic) return "autoMode";
  return form.status === "published" ? "manualMode" : undefined;
}
