import { vi, it, expect, beforeEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider, LOCALE_COOKIE } from "@/i18n";
import { apiClient } from "@/components/networking";
import { DeploymentPricePolicy } from "./DeploymentPricePolicy";
import type { DeploymentPrice } from "./DeploymentPriceUpdates";
vi.mock("@/components/networking", () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));
const row: DeploymentPrice = {id:"one",name:"Test model",base_model:"base",manual:false,current:[],proposed:[],changed:false,reason:"",version:"version"};
/** 每例清除组件、语言偏好及模拟调用；所有请求为单元夹具，无服务器数据需要删除。 */
beforeEach(()=>{cleanup();vi.resetAllMocks();localStorage.removeItem(LOCALE_COOKIE);document.cookie=`${LOCALE_COOKIE}=; path=/; max-age=0`;});
/** 使用真实翻译及独立查询缓存渲染策略；参数是语言和预览，返回组件，无共享写入。 */
function setup(locale:"en"|"zh-CN", data:DeploymentPrice=row){
 return render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><I18nProvider initialLocale={locale}>
  <DeploymentPricePolicy row={data} accessToken="admin" renderComparison={(snapshot)=><p>{`Snapshot ${snapshot.current?.length} → ${snapshot.proposed?.length}`}</p>} />
 </I18nProvider></QueryClientProvider>);
}
/** 默认人工模式且英文说明不冒充官网核验；取消无写入，明确确认才提交版本和部署 ID。 */
it("requires explicit opt-in and preserves the current version",async()=>{
 setup("en"); expect(screen.getByText("Manual confirmation")).toBeVisible();
 expect(screen.getByText("Official pricing has not been independently verified.")).toBeVisible();
 await userEvent.click(screen.getByRole("button",{name:"Enable automatic pricing"}));
 expect(screen.getByRole("dialog")).toHaveTextContent("Other deployments keep their own policies");
 await userEvent.click(screen.getByRole("button",{name:"Cancel"}));expect(apiClient.post).not.toHaveBeenCalled();
 await userEvent.click(screen.getByRole("button",{name:"Enable automatic pricing"}));
 await userEvent.click(screen.getByRole("button",{name:"Confirm pricing policy"}));
 expect(apiClient.post).toHaveBeenCalledWith("/price/deployments/policy",{accessToken:"admin",body:{id:"one",version:"version",mode:"auto_modelink"}});
});
/** 中文旧版本失败必须保持窗口和错误状态；缺项价格不允许首次授权，正常策略仍可撤销。 */
it("localizes failures and blocks unsupported opt-in",async()=>{
 vi.mocked(apiClient.post).mockRejectedValue(new Error("stale"));
 setup("zh-CN",{...row,policy:{mode:"auto_modelink",state:"deployment_changed",reference_status:"conflict"}});
 expect(screen.getByText("部署已变化，请核对后重新启用策略")).toBeVisible();
 await userEvent.click(screen.getByRole("button",{name:"改为人工确认"}));await userEvent.click(screen.getByRole("button",{name:"确认计价策略"}));
 expect(await screen.findByRole("alert")).toHaveTextContent("计价策略未保存");
 expect(apiClient.post).toHaveBeenCalledWith("/price/deployments/policy",{accessToken:"admin",body:{id:"one",version:"version",mode:"manual"}});
 cleanup();setup("zh-CN",{...row,reason:"incomplete_pricing"});expect(screen.getByRole("button",{name:"启用自动跟价"})).toBeDisabled();
});
/** 完整前后快照传递到复用展示组件；空历史及读取失败均有中文可见反馈，不误报没有审计。 */
it("shows full pricing evidence and history failures",async()=>{
 vi.mocked(apiClient.get).mockResolvedValue({items:[{id:"event",action:"price_auto_applied",at:"2026-12-01T00:00:00Z",detail:{before:{rates:[{}]},after:{rates:[{},{}]}}}]});
 setup("zh-CN");await userEvent.click(screen.getByRole("button",{name:"调价记录"}));
 expect(await within(screen.getByRole("dialog")).findByText("Snapshot 1 → 2")).toBeVisible();
 cleanup();vi.mocked(apiClient.get).mockRejectedValue(new Error("offline"));setup("zh-CN");
 await userEvent.click(screen.getByRole("button",{name:"调价记录"}));expect(await screen.findByRole("alert")).toHaveTextContent("无法加载调价记录");
 cleanup();vi.mocked(apiClient.get).mockResolvedValue({items:[]});setup("zh-CN");
 await userEvent.click(screen.getByRole("button",{name:"调价记录"}));expect(await screen.findByText("暂无调价记录。")).toBeVisible();
});

/** 后台已知缺价原因使用双语字典，未来状态降级为可见未知提示；不写后台，每例自动清理。 */
it.each([["delisted", "Delisted or private at source; current prices retained"], ["future-state", "Update status unavailable"]])("renders safe state %s", (state, expected) => {
 setup("en", {...row, policy:{mode:"auto_modelink",state,reference_status:"unverified"}});
 expect(screen.getByText(expected)).toBeVisible();
});
