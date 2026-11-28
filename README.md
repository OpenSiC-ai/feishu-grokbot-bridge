# feishu-grokbot-bridge

OpenSiC 飞书与既有 Grok Bot 的桥。本分支落地的是 Cloudflare Workers 试点，不是 Node SDK 那一版。

试点 Worker 名称 `feishu-grokbot-relay-pilot`。一条飞书入口对应一个企业自建应用。同一个已经存在的 Grok Bot 可以挂多条飞书入口，Worker 按 binding、会话、线程根消息和发送人隔开。已有试点仍是蒋思橙那一条，身份只留在试点文档和运行配置里。发给新用户的配对模板 `connector/example.connector.json` 是未替换占位，校验器会拒绝这份模板，也会拒绝把试点 binding 或试点 Bot id 抄进去。不要把 xAI 的模型 API 当成既有 Bot 的消息接口。

这还不是一键插件，原目标没有完成。飞书事件地址仍要在开发者后台手工保存。Grok 官方的自定义连接器是在 Connect apps 里选 Remote HTTPS，填写中继的 `/mcp` URL 和 Bearer，见 [Use the computer and apps](https://docs.x.ai/grok-bot/computer-and-apps)。自定义连接器没有可分享的安装链接，见 [Deep links](https://docs.x.ai/grok-bot/deep-links)。本仓库没有可提交到 Grok 或飞书市场的安装清单。

一个服务提供方维护一个中继（一个 Worker 和它的 D1）。终端用户只交飞书应用和既有 Bot 的配对，不各自再建 Worker 或 D1。配对文件不包含账号、数据库或 Secret 值。

## 本分支有什么

- `worker/`：Workers 运行时。在附件试点包（SHA-256 `187a388b…`，与线上仍在跑的 501 版本相符）之上，补了 WebCrypto 飞书事件入站。
- `POST /feishu/<binding>/events`：签名、解密、URL 校验、Verification Token、`app_id`、群 @、`message_id` 去重。
- 缺 Encrypt Key、Verification Token、真实 `cli_` App ID 或机器人 `ou_` open_id 时，该路由 **503 失败关闭**。健康检查用 `feishu_crypto_ingress.status` 说明这件事，`live_feishu_verified` 固定为 false。`feishu_bindings` 按已加载绑定各报一份，不回传密钥、token 或 open_id 全文。
- 默认仍然是：`RELAY_DRY_RUN=true`，`RELAY_FEISHU_EGRESS_LIVE=false`，`RELAY_GROK_DISPATCH_LIVE=false`，`ENABLE_PILOT_SYNTHETIC_INGRESS=false`。

按绑定的设置在 D1 表 `binding_settings`。连接密钥明文写在该表的列里（迁移 `worker/migrations/0008_binding_plain_secrets.sql`），不再为每个 bot 挂 Worker Secret，也不再使用主密钥或密文表。0007 的 `binding_secret_ciphertext` 已在生产且为空，运行时不读。表里没有该绑定的明文密钥，或表为空、不可读时，蒋思橙那条继续用现有 `PILOT_*` 环境 Secret。从设置表加载的绑定只用自己的明文列；缺必要密钥时该路由 503，不借用 `PILOT_FEISHU_ENCRYPT_KEY`、`PILOT_FEISHU_VERIFICATION_TOKEN`、`PILOT_FEISHU_BOT_OPEN_ID`。加载顺序不变：有效的 `RELAY_BINDINGS_JSON` 仍整体替换单条 `PILOT_*`；无效 JSON 仍不读设置表；新行只追加，不覆盖已有的 binding id 或飞书 app id。`group_response` 仍只预留。迁移 `0009_binding_mcp_bearer.sql` 给设置表增加可空列 `mcp_http_bearer`。现有 `RELAY_MCP_HTTP_BEARER` 仍只代表蒋思橙，URL 仍是 `/mcp`。其他绑定的 MCP 凭证写在这一列，不新增 Worker Secret。主动发信 `feishu_send_direct` 在请求体参数 `mcp_bearer` 里带调用方自己的 MCP Bearer。连接器 Authorization 是账号共用的，不能单独决定飞书应用。这把钥匙只放在对应 Bot 自己的记忆或私聊，不要写进仓库。这次没有把 0008 或 0009 应用到生产，也没有部署。写法见 [docs/BINDING_SECRETS_ZH.md](docs/BINDING_SECRETS_ZH.md)。

真实派发和飞书出站只看四个开关：`RELAY_DRY_RUN`、`RELAY_GROK_DISPATCH_LIVE`、`RELAY_FEISHU_EGRESS_LIVE`、`ENABLE_PILOT_SYNTHETIC_INGRESS`。时间窗口门控已移除；现网若仍写着 `RELAY_LIVE_UNTIL_MS`（包括 2100 截止）也不会再据此关窗。出站打开时，Worker 不再发送「已收到，正在思考…」。它在用户刚发来的那条消息上加官方表情 `Status_PrivateMessage`（浅蓝色对话框里三个点），正式答案仍另发一条新消息，发出后再删掉这个表情。Bot 调用 `feishu_skip_reply` 时只摘掉这个表情，不发消息。叫醒后 5 分钟仍未回复也未跳过时，先摘掉表情，再引用原消息说「不好意思，我想了太久，这条还没来得及回你。」这句不占正式回复名额。没叫醒或发起失败时，引用原消息说「这条我好像没接到，你再发一次就好。」不加报错表情。加表情失败（包括权限不足）不改回占位句，正式回复照常发送。派发给例程的 JSON 把 `relay_capability` 和 `correlation_id` 放在最前，紧接着 `relay_version` / `event` 之后、`message` 之前有固定字段 `skip_if_no_reply`（「若本轮不在飞书回答，必须调用 feishu_skip_reply，只传 relay_capability，不要只保持沉默。」）。这只是提高遵从率的派发提示，不能从协议上保证即时摘掉思考中表情，也不写入 `message.text`。`message.prior_turns` 只保留最近 12 轮、合计不超过 6000 字的原文；更早的轮次压成最多 400 字的 `message.earlier_summary`。表情回执需要普通权限 `im:message.reactions:write_only`，不需要新 Secret，也不要开通更宽的 `im:message`。发信仍用 `im:message:send_as_bot`。Markdown 会按富文本 `post` 的 `md` 标签发出。公网 https 图片先上传再显示，需要另发布 `im:resource:upload`，不要为此开通 `im:message`。当前阶段材料在 [docs/STAGE_FEISHU_CHAT_ZH.md](docs/STAGE_FEISHU_CHAT_ZH.md)。多 Bot 的无 Secret 示例在 `connector/`，不代表第二套账号已经配上。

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
