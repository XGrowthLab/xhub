import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Page from "./page";
const identity = vi.hoisted(() => ({ admin: true, readonly: false, loading: false }));
vi.mock("@/app/(dashboard)/hooks/useAuthorized", () => ({
  default: () => ({ accessToken: "session", isViewOnly: identity.readonly }),
}));
vi.mock("@/app/(dashboard)/hooks/sessionIdentity/useSessionIdentity", () => ({
  CAPABILITIES: { platformAdmin: "platform.admin" },
  useSessionIdentity: () => ({
    isLoading: identity.loading,
    data: { capabilities: identity.admin ? ["platform.admin"] : [] },
  }),
}));
vi.mock("@/components/reconciliation/ReconciliationPanel", () => ({ default: () => <div data-testid="panel" /> }));

describe("平台管理对账权限", () => {
  afterEach(cleanup);
  /** 验证平台管理员可见且成员、只读会话不可见；无后台写入，测试后清理DOM。 */
  it.each([
    [true, false, true],
    [false, false, false],
    [true, true, false],
  ])("admin=%s readonly=%s", (admin, readonly, visible) => {
    identity.admin = admin;
    identity.readonly = readonly;
    identity.loading = false;
    render(<Page />);
    expect(Boolean(screen.queryByTestId("panel"))).toBe(visible);
  });
  /** 身份尚未返回时不可渲染管理接口；只验证等待边界，无网络或持久化。 */
  it("waits for capabilities", () => {
    identity.loading = true;
    render(<Page />);
    expect(screen.queryByTestId("panel")).not.toBeInTheDocument();
  });
});
