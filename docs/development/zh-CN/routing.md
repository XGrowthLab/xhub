# 路由模板设计

保存完整模板，再绑定密钥、团队或组织。执行按 key → team → organization 选择第一份完整模板，不逐字段合并。没有绑定时使用平台执行参数和模型管理默认权重、回退。

模板决定本次请求的策略、分配、重试、冷却、路由组和三类回退；[模型与端点](model-endpoints.md)提供部署及执行能力，[会话粘性](session-affinity-design.md)在当前合法候选中优先复用目标。自动故障切换由这套执行规则完成。

## 模板字段

~~~json
{
  "model_routes": [{
    "model": "chat-main", "strategy": "traffic-split",
    "allocations": [
      {"deployment_id": "deployment-a", "weight": 3},
      {"deployment_id": "deployment-b", "weight": 7}
    ]
  }],
  "retry_policy": {
    "max_attempts": 2, "timeout_seconds": 60,
    "failure_threshold": 3, "cooldown_seconds": 60
  },
  "routing_groups": [{
    "group_name": "chat-pool", "models": ["chat-main", "chat-fast"],
    "routing_strategy": "cost-based-routing"
  }],
  "fallbacks": [{"chat-pool": ["chat-backup"]}],
  "context_window_fallbacks": [{"chat-main": ["chat-long"]}],
  "content_policy_fallbacks": []
}
~~~

| 字段 | 规则 |
| --- | --- |
| 模型规则省略 allocations | traffic-split 下继承模型默认权重 |
| 模型规则 allocations: [] | 当前合法部署等权，权重均为 1 |
| allocations 未列出的部署 | 权重为 1；分配列表不是候选白名单 |
| weight: 0 | traffic-split 下排除该部署，包括已有粘性目标 |
| max_attempts | 每部署总次数，包含首次 |
| timeout_seconds | 单次尝试超时 |
| failure_threshold: 0 | 禁用被动冷却 |
| cooldown_seconds: 0 | 关闭被动冷却 |

`model_routes` 必填；省略 `retry_policy` 则继承系统运行设置，显式覆盖时四字段必须完整。`allocations` 仅适用于 traffic-split，非空分配至少包含一个正权重。保存和执行均校验字段、部署引用、重复项、权重与跨类别回退环。

同一模板中，精确模型规则优先于所在组策略；成员请求继承组策略时仍只选择自身部署。显式模型分配使用模型规则的 `allocations`，组分配使用 `routing_strategy_args.allocations`。普通模型无显式分配时继承模型默认权重；组分配缺省等权，不叠加成员默认权重。

模板顶层不接受 `routing_strategy`；策略只属于精确模型规则或路由组。路由组只随当前完整模板保存和生效，不读取独立全局组；省略 `routing_groups` 或使用 `[]` 均表示该模板没有路由组。

三类回退按源模型/组和错误类别覆盖模型默认，其他源和类别继续继承。省略回退表或使用空表 `[]` 均表示继承；`[{"chat-main": []}]` 禁用该源、该类别的回退。`routing_groups: []` 则表示本模板不使用路由组。完整规则见[路由组与回退](routing-groups.md)。

## 选择与故障切换

动态会话偏好优先，目的是保持同一供应商及上游部署，提高 prompt 缓存命中机会。合法偏好优先于权重、价格、负载与延迟。新会话、偏好过期或失效时，按“模型默认配置 → 当前模板的模型规则与路由组”得到本轮路由；精确模型规则优先于组策略。

每次请求取得当前配置快照：选模板 → 展开模型/组 → 过滤端点能力、启用状态、权重与冷却 → 验证粘性目标 → 按策略尝试。发送前检查实际目标的权限、预算和凭据。配置变化在后续请求重新生效，粘性不固定旧模板。

可重放的通用失败先在同一部署按 `retry_policy.max_attempts` 完成重试，再尝试池内其他部署，池耗尽后进入 `fallbacks`；已识别的上下文超限或上游内容策略错误可以直接进入对应专用回退。回退目标按自身当前策略和权重调度。`max_attempts: 3` 表示同一部署首次调用加两次重试；没有回退链或禁用跨模型回退也不取消安全的同部署重试。当前请求的重试预算不因自身失败触发冷却而被截断，后续请求跳过冷却部署。

请求 `disable_fallbacks: true` 禁止跨模型回退及复用跨模型粘性目标，不统一关闭池内尝试。是否重试仍取决于入口及重放安全约束：流已输出、父响应固定归属、结果不明确的异步创建均不能跨目标重放。本地鉴权、预算和护栏拒绝不触发回退。

## 与模型、端点和会话的关系

会话缓存保存稳定 `deployment_id`、实际模型池和回退路径；每轮验证目标及路径仍合法。成功后比较更新偏好，失败不提交成功目标。通过 prompt 识别的是会话，供应商选择仍由当前路由和部署目录决定。

traffic-split 的权重作用于没有合法偏好的请求，并用于其余候选排序，不保证粘性会话每轮请求或 token 精确按比例分布。正权重变化不打散已有会话，权重归零、停用、冷却或端点不匹配会使偏好失效。其他策略不使用 allocations，停用部署应修改部署启用状态。

回退成功后可以在原请求模型/组及端点范围优先复用实际目标；撤销路径或设置 `disable_fallbacks: true` 后该跨模型偏好失效。日志继续使用原请求模型/组及会话 ID，实际执行目标单独记录。

## 核对密钥当前路由

在路由模板库打开模板的操作菜单，选择“应用模板”，选中一把密钥后展开“核对密钥当前路由”。此处预览当前生效规则。要查看尚未应用的修改，请用编辑器中的草稿预览。

1. 选择公开模型或生效模板里的路由组以及请求入口。Chat、Messages 和 Responses 可选流式或函数调用样例，Responses 还可选联网搜索。样例只在网关内解析，不发给供应商，不占用额度或限流窗口。
2. 核对候选、排除原因、分配比例和回退顺序。实际调用还会检查预算、限流和当时的健康状态。
3. 用同一把密钥发起真实请求后，将响应头 `x-litellm-call-id` 的值粘贴到“核对真实请求”，点击“查看日志”。日志页按当前会话重新验权。请勿粘贴密钥。

调用 `POST /route_template/preview` 时，以用户会话提交 `key_id`、`model_name`、`endpoint_id` 和可选的 `request`。调用者须有该密钥的查看和路由选择权限，密钥本身必须有效并可访问所选模型。禁止同时传入 `body`、`template_id`、`organization_id` 或 `team_id` 覆盖绑定。

## 策略与源码

策略：simple-shuffle/random 均匀随机；traffic-split 相对权重；least-busy 并发；latency-based-routing 延迟；cost-based-routing 输入单价；usage-based-routing token 用量。

[源码 settings.go](../../../internal/router/settings.go) · [路由组与回退](routing-groups.md)

~~~bash
go test ./internal/router -count=1
~~~

## 系统运行默认值与模板例外

平台管理员在 **管理员设置 → 运行设置** 中调整默认单次上游超时、每部署尝试次数、失败阈值、冷却时间及计费日志容量。设置保存到共享配置库，新请求读取；已开始的尝试保留执行策略。未设置或恢复默认时使用 1 次尝试、600 秒超时、失败阈值 3、关闭被动冷却。

模板省略 `retry_policy` 时动态继承系统默认。编辑器默认勾选“继承系统执行默认值”；特殊业务取消勾选，再填写完整的四项策略。已有显式模板保持原值。密钥 → 团队 → 组织仍只选择一份完整模板，不混合各层字段；路由预览与真实执行使用同一套系统默认。

计费日志容量按实例计，与模板无关。未覆盖时使用实例的 `XHUB_USAGE_SPOOL_MAX_BYTES` 或内置 4 GiB。默认每次请求预留 16 MiB，4 GiB 在**空队列**下最多容纳 256 个并发预留。待结算记录和条数上限都会减少可用名额。此预算仅控制磁盘准入，实际吞吐量和内存占用取决于负载与可用资源。调大不会增加实际磁盘空间。调小只限制新准入，已有预留和账单都会保留。为保护旧账单，进程内的写盘保护上限保留曾生效的高水位。

账单持久化须先通过部署配置启用；目录、单条预留大小、条数上限仍为启动参数。磁盘故障或容量不足时仍拒绝无法保障账单的请求。这里的超时不能延长客户端、反向代理或供应商的超时，重试也可能增加费用。配置库读取失败会明确报错，不会静默恢复默认。

管理员专用 `GET`、`PUT /admin/runtime-settings` 返回已保存覆盖及当前实例生效值。PUT 完整替换文档，两字段分别填 `null` 恢复各自默认。未知字段、不完整策略、越界值全部拒绝，不产生部分更新。系统设置允许尝试 1–10 次、超时 0.05–86400 秒、失败阈值 0–10000、冷却 0–86400 秒、容量 16 MiB–1 TiB（且不少于一次本机预留）。

~~~json
{
  "usage_spool_max_bytes": 2147483648,
  "retry_policy": {
    "max_attempts": 1,
    "timeout_seconds": 600,
    "failure_threshold": 3,
    "cooldown_seconds": 0
  }
}
~~~

无需新增数据库表，本功能本身不修改生产配置。启用继承模板前应先升级所有实例，旧版本不读取运行设置，且可能拒绝省略 `retry_policy` 的模板。回退旧版本前，将继承模板补为显式策略，并将启动容量调整为预期值；保留所有待结算账单文件。
