import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import { describe, expect, it, vi, type Mock } from "vitest";

// 表单校验文案来自当前语言环境；固定英文以匹配本文件其余可访问名称断言。
vi.mock("@/i18n", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/i18n")>();
  return { ...original, t: (key: string, vars?: Record<string, unknown>) => original.translate("en", key, vars) };
});

vi.mock("@/components/ModelSelect/ModelSelect", () => ({
  ModelSelect: ({ onChange }: { onChange: (values: string[]) => void }) => (
    <button type="button" onClick={() => onChange(["gpt-5.2"])}>
      set-models
    </button>
  ),
}));
vi.mock("@/components/vector_store_management/VectorStoreSelector", () => ({
  __esModule: true,
  default: ({ onChange }: { onChange: (values: string[]) => void }) => (
    <button type="button" onClick={() => onChange(["vs-1"])}>
      set-vector-stores
    </button>
  ),
}));
vi.mock("@/components/mcp_server_management/MCPServerSelector", () => ({
  __esModule: true,
  default: ({
    onChange,
  }: {
    onChange: (values: { servers: string[]; accessGroups: string[]; toolsets: string[] }) => void;
  }) => (
    <button type="button" onClick={() => onChange({ servers: ["srv-1"], accessGroups: [], toolsets: ["ts-1"] })}>
      set-mcp
    </button>
  ),
}));

import { OrgCreateDialog } from "./OrgCreateDialog";

const Harness = ({ createOrganization }: { createOrganization: (body: unknown) => Promise<unknown> }) => {
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        reopen
      </button>
      <OrgCreateDialog open={open} onOpenChange={setOpen} accessToken="token" createOrganization={createOrganization} />
    </>
  );
};

/** 用可选创建接口挂载弹窗，返回接口桩和本例独立的缓存。模拟已有登录会话，测试结束由测试框架卸载。 */
const renderDialog = (overrides?: { createOrganization?: Mock }) => {
  const createOrganization = overrides?.createOrganization ?? vi.fn().mockResolvedValue({});
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const key of ["quota-navigation", "monthly-context"]) {
    queryClient.setQueryData([key, "token"], { organizations: [] });
    queryClient.setQueryData([key, "other"], { organizations: [] });
  }
  render(
    <QueryClientProvider client={queryClient}>
      <Harness createOrganization={createOrganization} />
    </QueryClientProvider>,
  );
  return { createOrganization, queryClient };
};

describe("OrgCreateDialog", () => {
  it("blocks submit and shows an error when the name is missing", async () => {
    const user = userEvent.setup();
    const { createOrganization } = renderDialog();

    await user.click(screen.getByRole("button", { name: "Create Organization" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Please input an organization name");
    expect(createOrganization).not.toHaveBeenCalled();
  });

  /** 用最少字段创建组织，验证提交内容、关闭行为和当前会话的两个授权缓存。其他会话不受影响，缓存随用例释放。 */
  it("creates with minimal fields and refreshes only the active session's organization access", async () => {
    const user = userEvent.setup();
    const { createOrganization, queryClient } = renderDialog();

    await user.type(screen.getByLabelText("Organization Name"), "new-org");
    await user.click(screen.getByRole("button", { name: "Create Organization" }));

    await waitFor(() => expect(createOrganization).toHaveBeenCalledTimes(1));
    expect(createOrganization.mock.calls[0][0]).toStrictEqual({ organization_alias: "new-org", models: [] });
    await waitFor(() => expect(screen.queryByLabelText("Organization Name")).not.toBeInTheDocument());
    for (const key of ["quota-navigation", "monthly-context"]) {
      expect(queryClient.getQueryState([key, "token"])?.isInvalidated, key).toBe(true);
      expect(queryClient.getQueryState([key, "other"])?.isInvalidated, key).toBe(false);
    }
  });

  it("creates with a sub-cent max budget the browser would veto under a 0.01 step", async () => {
    const user = userEvent.setup();
    const { createOrganization } = renderDialog();

    await user.type(screen.getByLabelText("Organization Name"), "new-org");
    const budget: HTMLInputElement = screen.getByLabelText("Max Budget (USD)");
    await user.type(budget, "0.001");

    // jsdom never blocks the submit itself, so assert the constraint the real browser
    // enforces before handleSubmit ever runs
    expect(budget.checkValidity()).toBe(true);

    await user.click(screen.getByRole("button", { name: "Create Organization" }));

    await waitFor(() => expect(createOrganization).toHaveBeenCalledTimes(1));
    expect(createOrganization.mock.calls[0][0]).toStrictEqual({
      organization_alias: "new-org",
      models: [],
      max_budget: 0.001,
    });
  });

  it("maps selectors and limits into the create body", async () => {
    const user = userEvent.setup();
    const { createOrganization } = renderDialog();

    await user.type(screen.getByLabelText("Organization Name"), "new-org");
    await user.click(screen.getByRole("button", { name: "set-models" }));
    await user.type(screen.getByLabelText("Tokens per minute Limit (TPM)"), "1000");
    expect(screen.queryByRole("button", { name: "set-vector-stores" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "set-mcp" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create Organization" }));

    await waitFor(() => expect(createOrganization).toHaveBeenCalledTimes(1));
    const expectedBody = {
      organization_alias: "new-org",
      models: ["gpt-5.2"],
      tpm_limit: 1000,
    };
    expect(createOrganization.mock.calls[0][0]).toStrictEqual(expectedBody);
  });

  it("blocks submit and shows an error for invalid metadata JSON", async () => {
    const user = userEvent.setup();
    const { createOrganization } = renderDialog();

    await user.type(screen.getByLabelText("Organization Name"), "new-org");
    await user.type(screen.getByLabelText("Metadata"), "not json");
    await user.click(screen.getByRole("button", { name: "Create Organization" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Metadata must be a valid JSON object");
    expect(createOrganization).not.toHaveBeenCalled();
  });

  /** 模拟创建失败，确认输入和当前组织授权均未改变。测试只使用独立内存缓存，结束后自动卸载。 */
  it("keeps the form and cached organization access when creation fails", async () => {
    const user = userEvent.setup();
    const { createOrganization, queryClient } = renderDialog({
      createOrganization: vi.fn().mockRejectedValue(new Error("boom")),
    });

    await user.type(screen.getByLabelText("Organization Name"), "new-org");
    await user.click(screen.getByRole("button", { name: "Create Organization" }));

    await waitFor(() => expect(createOrganization).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("Organization Name")).toHaveValue("new-org");
    for (const key of ["quota-navigation", "monthly-context"]) {
      expect(queryClient.getQueryState([key, "token"])?.isInvalidated, key).toBe(false);
    }
  });

  it("resets the form when the dialog is cancelled and reopened", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.type(screen.getByLabelText("Organization Name"), "abandoned");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByLabelText("Organization Name")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "reopen" }));
    expect(screen.getByLabelText("Organization Name")).toHaveValue("");
  });

  it("resets the form when the dialog is dismissed with Escape and reopened", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.type(screen.getByLabelText("Organization Name"), "abandoned");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByLabelText("Organization Name")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "reopen" }));
    expect(screen.getByLabelText("Organization Name")).toHaveValue("");
  });

  it("cannot be dismissed while a create is pending, then closes once on success", async () => {
    const user = userEvent.setup();
    let resolveCreate: (value: unknown) => void = () => {};
    const createOrganization = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    renderDialog({ createOrganization });

    await user.type(screen.getByLabelText("Organization Name"), "new-org");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(createOrganization).toHaveBeenCalledTimes(1));

    await user.keyboard("{Escape}");
    expect(screen.getByLabelText("Organization Name")).toHaveValue("new-org");

    resolveCreate({});
    await waitFor(() => expect(screen.queryByLabelText("Organization Name")).not.toBeInTheDocument());
  });

  it("does not fire a second create while one is pending", async () => {
    const user = userEvent.setup();
    let resolveCreate: (value: unknown) => void = () => {};
    const createOrganization = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    renderDialog({ createOrganization });

    await user.type(screen.getByLabelText("Organization Name"), "new-org");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(createOrganization).toHaveBeenCalledTimes(1));
    await user.keyboard("{Enter}");

    expect(createOrganization).toHaveBeenCalledTimes(1);
    resolveCreate({});
    await waitFor(() => expect(screen.queryByLabelText("Organization Name")).not.toBeInTheDocument());
  });
});
