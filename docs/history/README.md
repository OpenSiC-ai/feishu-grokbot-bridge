# 试点阶段的记录

这些文件保留当时的部署、验收和权限取舍，不是新用户的安装步骤。安装从 [README](../../README.md) 进 [docs/install/](../install/01-cloudflare.md)。已有部署的 Worker 切流、既有 Bot 例程和飞书权限补齐，也在那三份说明的升级节，不从本目录的早期权限写法开工。

更早的说明里写过不要开通 `im:message.group_msg`，图片权限写的是 `im:resource:upload`，权限数也曾写成 11 项、14 项或 16 项，工具数也曾写成 14 个。那是早期集合。现在的安装清单是 [飞书机器人说明](../install/03-feishu-bot.md) 里的 17 项 tenant 权限，含 `task:comment:read`、`task:attachment:read` 与 `task:tasklist:read`。MCP 工具是 16 个。仍然不要开通更宽的 `im:message`，不要勾选历史 v1 `task:task`，不要订阅 `task.task.update_tenant_v1`，也不要开通全租户任务特权。自定义分组和自定义字段的 v2 权限当前代码不调用。

| 文件 | 当时在记什么 |
| --- | --- |
| [WORKER_DEPLOYMENT_CONTRACT.md](../WORKER_DEPLOYMENT_CONTRACT.md) | 已有中转的部署合同。新安装不要按它去改那套现网 |
| [BINDING_SECRETS_ZH.md](../BINDING_SECRETS_ZH.md) | 绑定密钥改放 D1 明文列时的切流说明 |
| [PRE_APP_CHECKLIST_ZH.md](../PRE_APP_CHECKLIST_ZH.md) | 接入飞书应用前的清单，含早期权限写法 |
| [FEISHU_CONNECTOR_TEMPLATE_ZH.md](../FEISHU_CONNECTOR_TEMPLATE_ZH.md) | 试点配对备忘。不要把里面的 id 抄进新绑定 |
| [STAGE_FEISHU_CHAT_ZH.md](../STAGE_FEISHU_CHAT_ZH.md) | 聊天行为的阶段说明 |
| [INSTALL_ACCEPTANCE_ZH.md](../INSTALL_ACCEPTANCE_ZH.md) | 离线安装演练记录 |
| [PILOT_ACCEPTANCE_WORKER.md](../PILOT_ACCEPTANCE_WORKER.md) | Worker 试点验收 |
| [REAL_SEND_EVIDENCE_ZH.md](../REAL_SEND_EVIDENCE_ZH.md) | 一次真实出站的记录 |
| [FEISHU_INGRESS_TEST_REPORT_ZH.md](../FEISHU_INGRESS_TEST_REPORT_ZH.md) | 入站测试记录 |
| [FEISHU_EGRESS_TEST_REPORT_ZH.md](../FEISHU_EGRESS_TEST_REPORT_ZH.md) | 出站测试记录 |
| [FEISHU_URL_VERIFICATION_FIX_REPORT_ZH.md](../FEISHU_URL_VERIFICATION_FIX_REPORT_ZH.md) | 网址校验修正记录 |
| [FEISHU_REDACT_DEPLOY_FIX_REPORT_ZH.md](../FEISHU_REDACT_DEPLOY_FIX_REPORT_ZH.md) | 日志脱敏与部署修正记录 |

下面三件事没有做成产品，也不在安装步骤里：让机器人响应群里的全部消息、单独的外部设置界面、多用户设置界面。现有中转已经能做单聊，以及群里 @ 机器人。
