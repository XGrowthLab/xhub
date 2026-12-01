/** 验证平台对账页面及真实读接口；隔离管理员和 schema 由浏览器运行器创建并清理。 */
import { discoverPages } from "../../routes";
import { registerPageScenario } from "../../page-scenario";
registerPageScenario(discoverPages().find((page) => page.route === "/reconciliation")!, "/reconciliation");
