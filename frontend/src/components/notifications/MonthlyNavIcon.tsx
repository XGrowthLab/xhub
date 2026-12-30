"use client";

import { useEffect, useRef, type ReactNode } from "react";

/** 为个人填报或审批入口包装原图标，参数指定入口及图标。只响应消息中心新收到的同类事件，
 * 不改变导航、焦点或未读数。减少动态效果时保持静止，卸载时取消监听和动画。 */
export function MonthlyNavIcon({ section, children }: { section: "mine" | "approvals"; children: ReactNode }) {
  const icon = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let pulse: Animation | undefined;
    const notify = (event: Event) => {
      if (
        !(event instanceof CustomEvent) ||
        event.detail !== section ||
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
      )
        return;
      pulse?.cancel();
      pulse = icon.current?.animate?.(
        [
          { boxShadow: "0 0 0 0 transparent" },
          { boxShadow: "0 0 0 6px var(--primary)", color: "var(--primary)" },
          { boxShadow: "0 0 0 10px transparent" },
        ],
        { duration: 850, easing: "ease-out" },
      );
    };
    window.addEventListener("xhub-monthly-arrived", notify);
    return () => {
      window.removeEventListener("xhub-monthly-arrived", notify);
      pulse?.cancel();
    };
  }, [section]);
  return (
    <span ref={icon} className="inline-flex shrink-0 rounded-full">
      {children}
    </span>
  );
}
