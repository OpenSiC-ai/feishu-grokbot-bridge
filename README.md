# feishu-grokbot-bridge

OpenSiC 飞书与既有 Grok Bot 的桥。本分支落地的是 Cloudflare Workers 试点，不是 Node SDK 那一版。

试点 Worker 名称 `feishu-grokbot-relay-pilot`。一条飞书入口对应一个企业自建应用。同一个已经存在的 Grok Bot 可以挂多条飞书入口，Worker 按 binding、会话、线程根消息和发送人隔开。当前试点绑定是 `pilot-jiang-sicheng`，Bot 为蒋思橙 `3d97dad9-8a42-4cce-8c47-45d2bb72906d`。不要把 xAI 的模型 API 当成这条 Bot 的消息接口。连接器包是手动安装，不是飞书或 Grok 的一键插件。

## 本分支有什么

- `worker/`：Workers 运行时。在附件试点包（SHA-256 `187a388b…`，与线上仍在跑的 501 版本相符）之上，补了 WebCrypto 飞书事件入站。
- `POST /feishu/<binding>/events`：签名、解密、URL 校验、Verification Token、`app_id`、群 @、`message_id` 去重。
- 缺 Encrypt Key、Verification Token、真实 `cli_` App ID 或机器人 `ou_` open_id 时，该路由 **503 失败关闭**。健康检查用 `feishu_crypto_ingress.status` 说明这件事，`live_feishu_verified` 固定为 false。
- 默认仍然是：`RELAY_DRY_RUN=true`，`RELAY_FEISHU_EGRESS_LIVE=false`，`RELAY_GROK_DISPATCH_LIVE=false`，`ENABLE_PILOT_SYNTHETIC_INGRESS=false`。

真实派发和飞书出站还要有未过期的 `RELAY_LIVE_UNTIL_MS`。缺这个截止时间就不会发请求。多 Bot 的无 Secret 示例在 `connector/`，不代表第二套账号已经配上。

## 文档

- [docs/INSTALL_ACCEPTANCE_ZH.md](docs/INSTALL_ACCEPTANCE_ZH.md)：无 Secret 的连接器示例和离线安装演练。真实账号配置未验。
- [docs/REAL_SEND_EVIDENCE_ZH.md](docs/REAL_SEND_EVIDENCE_ZH.md)：2026-11-22 那一次真实出站，以及还不能声称的部分。

- [docs/PRE_APP_CHECKLIST_ZH.md](docs/PRE_APP_CHECKLIST_ZH.md)：已实现、未验证、部署前缺的 Secret、Aaron 建飞书应用的步骤。
- [docs/FEISHU_CONNECTOR_TEMPLATE_ZH.md](docs/FEISHU_CONNECTOR_TEMPLATE_ZH.md)：连接器占位。本轮不创建真实应用。
- [docs/WORKER_DEPLOYMENT_CONTRACT.md](docs/WORKER_DEPLOYMENT_CONTRACT.md)：部署合同。代理不执行 `wrangler deploy`。

## 测试

```bash
cd worker
npm ci
npm test
```

`npm test` 先跑 Node 上的 WebCrypto 单测，再跑 `wrangler unstable_dev`（workerd + 本地 D1）。测试夹具写在 `wrangler.vitest-feishu-ingress.toml`，不是线上 Secret。
