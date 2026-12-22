/** 版本检查、升级风险提示、一次确认与回退。动态参数由版本页面提供。 */
export const versionUpdatesZhCN = {
  versionUpdates: {
    "title": "版本更新",
    "description": "管理网关与控制台的发布版本。",
    "loading": "正在读取当前版本…",
    "disabled": "此实例尚未启用主机更新执行器。",
    "current": "当前版本",
    "channel": "更新渠道",
    "beta": "测试版渠道",
    "stable": "正式版渠道",
    "switchToBeta": "切换到测试版渠道",
    "switchToStable": "切换到正式版渠道",
    "channelLocked": "此实例的更新渠道由主机配置控制。",
    "previous": "上一个版本",
    "unknown": "未识别",
    "mainBuild": "main · {revision}",
    "commitBuild": "构建 {revision}",
    "none": "无",
    "bootstrap": "当前部署缺少可回退的发布版本。请先在主机上部署同一个 Release 的网关与控制台镜像，再从这里升级。",
    "currentRelease": "当前渠道没有更新版本。",
    "target": "目标版本",
    "newRelease": "发现新版本 {version}",
    "available": "可更新到 {version}",
    "latestRelease": "渠道最新发布 {version}",
    "prerelease": "测试版",
    "blockedTitle": "暂不支持一键更新",
    "nextStep": "请先备份数据库，待主机更新器支持这条迁移路径后再检查更新。",
    "changes": "本次更新",
    "changelog": "查看完整变更",
    "pr": "查看合并请求 #{number}",
    "notes": "查看发布说明",
    "expandTitle": "本次更新会自动补齐数据库结构",
    "expandDetails": "启动时补齐月度填报、额度周期和审批所需的表与字段。保留现有用量和账单。",
    "expandLimit": "健康检查失败会尝试恢复原镜像。成功后无法在此回退到旧版预算规则。",
    "confirmExpand": "请先确认有可恢复的数据库备份。更新会补齐表和字段并重启服务，期间可能短暂中断。更新成功后不支持一键回退。",
    "incompatible": "主机更新器尚未验证从 {current} 到 {target} 的数据库迁移。",
    "check": "检查更新",
    "apply": "立即更新",
    "rollback": "回退版本",
    "confirmApply": "更新到 {version}",
    "confirmRollback": "回退到 {version}",
    "confirmDescription": "网关与控制台将重新启动。单网关实例可能短暂中断，进度可在此页面重新打开后查看。",
    "confirm": "确认执行",
    "cancel": "取消",
    "success": "操作完成，当前版本 {version}",
    "unavailable": "暂时无法连接更新执行器，正在重新读取状态。",
    "conflict": "正在执行其他操作，或目标版本已变化。请检查当前状态。",
    "stage": {
      "checking": "正在检查发布版本…",
      "pulling": "正在准备并校验镜像…",
      "switching": "正在切换服务并检查健康…",
      "recovering": "正在恢复原版本…"
    },
    "preparation": {
      "gateway": "网关",
      "console": "控制台",
      "running": "仍在运行 {version}",
      "unchanged": "尚未切换版本",
      "inspect": "请查看主机上的 xhub-updater 日志，确认失败步骤后再重试。",
      "registry_auth": {
        "title": "镜像仓库拒绝拉取{service}镜像",
        "action": "请检查主机更新器使用的 Docker 登录凭据，确认该账号有权读取这个镜像。"
      },
      "registry_missing": {
        "title": "仓库中找不到指定的{service}镜像",
        "action": "请核对发布清单中的镜像摘要，确认对应版本已推送到仓库。"
      },
      "registry_network": {
        "title": "拉取{service}镜像时无法连接仓库",
        "action": "请检查主机的网络、域名解析、代理和证书配置，恢复连接后再重试。"
      },
      "pull_timeout": {
        "title": "拉取{service}镜像超时",
        "action": "请检查主机到镜像仓库的连接和下载速度，稍后重试。"
      },
      "disk_full": {
        "title": "准备{service}镜像时存储空间不足",
        "action": "请检查主机 Docker 数据目录所在磁盘的可用空间和配额。清理时保留当前版本和回退镜像。"
      },
      "docker_unavailable": {
        "title": "无法通过 Docker 准备{service}镜像",
        "action": "请确认主机的 Docker 服务正在运行，且更新器有权访问它。"
      },
      "image_mismatch": {
        "title": "{service}镜像与发布清单不一致",
        "action": "请核对镜像摘要、版本、提交和数据库兼容标识，确认一致后再重试。"
      },
      "local_missing": {
        "title": "本机缺少所需的{service}镜像",
        "action": "请按发布清单恢复缺失的本地镜像，确认可以回退后再重试。"
      }
    },
    "errors": {
      "interrupted": "上次操作中断，原版本已保留或恢复。",
      "rolled_back": "新版本未通过健康检查，已恢复原版本。",
      "recovery_required": "原版本恢复失败，请到主机查看部署状态。",
      "check_failed": "检查更新失败，请检查发布源和运行中的镜像。",
      "prepare_failed": "未能备齐并校验所需镜像",
      "invalid_target": "版本或当前部署已改变，请重新检查更新。"
    }
  },
} as const;
