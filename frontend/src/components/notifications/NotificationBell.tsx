"use client";

import { useEffect, useState } from "react";
import { Bell } from "lucide-react";
import Link from "next/link";
import { useT } from "@/i18n";
import { uiHref } from "@/utils/uiHref";
import { monthlyNotice } from "./monthlyNotice";
import { listNotifications, unreadNotifications } from "./api";
import { useNotificationSession } from "./session";

/** 顶栏显示当前用户未读数并提供消息入口；仅活动页每分钟刷新，换账号立即隐藏旧数值。
 * 不推断管理员权限；接口失败明确标注，组件卸载时中止请求并清理定时器。 */
export function NotificationBell() {
  const t = useT();
  const session = useNotificationSession();
  const [state, setState] = useState<{ scope: symbol; count: number | null; failed: boolean; pulse?: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (!session) return;
    let active = true;
    let previous: number | undefined;
    let pending: AbortController | undefined;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      pending?.abort();
      const request = new AbortController();
      pending = request;
      void unreadNotifications(session.accessToken, request.signal)
        .then((count) => {
          if (!active || request.signal.aborted) return;
          const increase = previous === undefined ? 0 : count - previous;
          previous = count;
          // 只有净增未读时才取新消息，按入口合并。消息列表故障不应覆盖已经核实的未读数。
          if (increase > 0) {
            void listNotifications(session.accessToken, 0, Math.min(increase, 100), { signal: request.signal })
              .then(({ items }) => {
                if (!active || request.signal.aborted) return;
                const sections = new Set(
                  items.filter((item) => !item.read).map((item) => monthlyNotice(item)?.section),
                );
                for (const detail of sections) {
                  if (detail) window.dispatchEvent(new CustomEvent("xhub-monthly-arrived", { detail }));
                }
              })
              .catch(() => undefined);
          }
          setState((prev) => ({
            scope: session.scope,
            count,
            failed: false,
            // 首次读取、切号和网络恢复只同步数字，同一会话未读增加时轻提示一次。
            pulse: prev?.scope === session.scope && prev.count !== null && count > prev.count,
          }));
        })
        .catch(() => {
          if (active && !request.signal.aborted) setState({ scope: session.scope, count: null, failed: true });
        });
    };
    refresh();
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener("xhub-notifications-changed", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      pending?.abort();
      window.clearInterval(timer);
      window.removeEventListener("xhub-notifications-changed", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [session]);
  if (!session) return null;
  const current = state?.scope === session.scope ? state : null;
  let label = t("notifications.open");
  if (current?.failed) label = t("notifications.unreadUnavailable");
  else if (current?.count) label = t("notifications.unreadCount", { count: current.count });
  return (
    <Link
      href={uiHref("message-center")}
      aria-label={label}
      title={label}
      className="relative flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {current?.pulse && (
        <span
          key={current.count}
          aria-hidden
          className="absolute inset-1 rounded-full bg-primary/20 motion-safe:animate-ping motion-safe:[animation-iteration-count:1] motion-safe:[animation-fill-mode:forwards] motion-reduce:hidden"
        />
      )}
      <Bell className="size-5" aria-hidden />
      {current?.failed && (
        <span className="absolute right-0 top-0 text-xs text-destructive" aria-hidden>
          !
        </span>
      )}
      {!!current?.count && (
        <span
          className="absolute right-0 top-0 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] text-primary-foreground"
          aria-hidden
        >
          {current.count > 99 ? "99+" : current.count}
        </span>
      )}
    </Link>
  );
}
