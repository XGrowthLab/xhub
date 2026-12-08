import { useState } from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import MonthlyFormsPage from "./page";
const route = vi.hoisted(() => ({ search: "", token: "session-a", sequence: 0 }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(route.search) }));
vi.mock("@/app/(dashboard)/hooks/useAuthorized", () => ({
  default: () => ({ accessToken: route.token, userId: "user" }),
}));
vi.mock("@/components/monthly_forms/MonthlyFormsPanel", () => ({
  /** 模拟面板初始化编号以验证路由真实key变化；不模拟权限，完整权限流由真实浏览器验收。 */
  default: function MockMonthlyFormsPanel({ initialSearch }: { initialSearch: string }) {
    const [instance] = useState(() => ++route.sequence);
    return (
      <div aria-label="mounted-panel">
        {instance}: {initialSearch}
      </div>
    );
  },
}));
beforeEach(() => {
  route.search = "";
  route.token = "session-a";
  route.sequence = 0;
});
/** Next客户端同页query变更应重新挂载面板，而不是保留旧“我的填报”状态；没有网络与数据库写入。 */
it("remounts the panel when a notification changes the query", () => {
  const view = render(<MonthlyFormsPage />);
  expect(screen.getByLabelText("mounted-panel")).toHaveTextContent("1:");
  route.search = "view=approvals&organization_id=org&request_id=req";
  view.rerender(<MonthlyFormsPage />);
  expect(screen.getByLabelText("mounted-panel")).toHaveTextContent(
    "2: view=approvals&organization_id=org&request_id=req",
  );
  view.rerender(<MonthlyFormsPage />);
  expect(screen.getByLabelText("mounted-panel")).toHaveTextContent("2:");
});
/** 同一URL切换会话必须清空旧面板草稿与缓存视图，不复用前一用户的深链局部状态；DOM自动清理。 */
it("remounts when the authenticated session changes", () => {
  const view = render(<MonthlyFormsPage />);
  route.token = "session-b";
  view.rerender(<MonthlyFormsPage />);
  expect(screen.getByLabelText("mounted-panel")).toHaveTextContent("2:");
});
