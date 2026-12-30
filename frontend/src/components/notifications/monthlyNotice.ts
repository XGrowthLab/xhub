import { quotaHref } from "@/components/monthly_forms/quotaAccess";
import type { NotificationEntry } from "./api";

const events = {
  published: "notifications.monthlyPublished",
  issued: "notifications.monthlyIssued",
  direct: "notifications.monthlyDirect",
  review: "notifications.monthlyReview",
  applied: "notifications.monthlyApplied",
  approved: "notifications.monthlyApproved",
  rejected: "notifications.monthlyRejected",
  failed: "notifications.monthlyFailed",
};

/** 从本人月度消息生成本地导航和翻译键，列表与详情共用。入参只提供事件、组织与业务编号。
 * 非法消息返回空，不信任消息体内的链接；操作资格在目标页重新读取。个人直发不绑定表单。 */
export function monthlyNotice(item: NotificationEntry) {
  const { event, organization_id: org, target } = item.data;
  if (
    item.type !== "monthly" ||
    typeof event !== "string" ||
    !Object.hasOwn(events, event) ||
    typeof org !== "string" ||
    !org.trim() ||
    typeof target !== "string" ||
    (event === "direct" ? !!target : !target.trim())
  )
    return null;
  const form = event === "published" || event === "issued" || event === "direct";
  return {
    section: form ? "mine" : "approvals",
    title: events[event as keyof typeof events],
    action: form ? "notifications.goToForm" : "notifications.goToRequest",
    href: quotaHref(form ? "mine" : "approvals", org, target),
  };
}
