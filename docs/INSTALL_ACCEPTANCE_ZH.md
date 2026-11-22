# 连接器安装验收（离线）

这不是飞书应用商店插件，也没有用真实账号配过第二套 Bot。普通用户可以按下面的文件自己检查配对格式。Secret 的值不进文件。

## 一对现有 Grok Bot

一个 `binding_id` 对一个已经存在的 Grok Bot 例程，再对一个飞书应用。Worker 把飞书消息 POST 到该例程的 webhook，MCP 工具 `feishu_send_reply` 只收 `relay_capability` 和 `text`。不能改传 `chat_id`、`open_id` 或 `bot_id`。这里不调用 xAI 模型 API。上下文是 Worker 按 binding、会话、线程根消息和发送人分开保存的历史，随 webhook 交给既有例程。

## 文件

- `connector/opensic-feishu-connector.plugin.json`：清单。标明真实账号配置未验。
- `connector/example.connector.json`：两条绑定的无 Secret 示例。第二条 Bot id 是占位，不是已有例程。
- `connector/validate-connector.mjs`：只检查文件。
- `connector/drill-install.mjs`：干净环境演练，不联网。

```bash
node connector/validate-connector.mjs connector/example.connector.json
node connector/drill-install.mjs
```

两条都应成功。演练会拒绝把 `app_secret` 直接写进文件。`secret_env` 里只能是环境变量名。

当前试点 Worker 仍是原来那组绑定，不因为示例里的第二条就自动多出 Secret。`RELAY_BINDINGS_JSON` 未设置时，线上行为还是原来的单条 `PILOT_*` 绑定。`connector/deploy-worker.sh pilot-update` 会继承 GET settings 返回的每一个名字，不再按写死的 18 项名单删除多出来的绑定。只有 `RELAY_LIVE_UNTIL_MS` 和 `RELAY_BINDINGS_JSON` 可以额外写成明文。`init` 是另一条命令，给新 Worker 写安全默认值，不复制试点名单，也不写入 Secret 值。那一步没有在生产做过。

真实派发和飞书出站还要有将来的 13 位毫秒截止时间 `RELAY_LIVE_UNTIL_MS`。缺这个值、写错或已到期，即使 live 开关为 true 也不会发请求。默认 `RELAY_DRY_RUN=true` 时本来就不发。

## 本次离线结果

`cd worker && npm test` 退出码 0。Node 11 个文件 46 项。workerd `unstable_dev` 5 个文件 23 项。合计 69 项通过，0 失败。其中 `feishu-multibinding.unstable-dev.test.ts` 打的是 Worker 的 HTTP 入口。`offline-isolate.test.ts` 用 `D1RelayStore` 和 `worker/migrations/0001_relay_schema.sql` 在本机 sqlite 上检查 webhook `prior_turns`。Grok 例程自己有没有按 `prior_turns` 记上下文，没有验证。这 69 项不是独立验收从 bundle 抽函数的那一套，也不是真实飞书往返。

`node connector/drill-install.mjs` 退出码 0：`example_errors` 为空，`bad_secret_rejected=true`，`real_account_config_verified=false`。

`npx wrangler deploy --dry-run --keep-vars --config wrangler.pilot-deploy.toml` 退出码 0，只打印 D1，没有上传。模块 SHA-256 `7e3a58859de2c5750a8712cf8b4650de0c46201729f399f3c954a5ffef827465`。体积 990585 字节 / gzip 194.10 KiB。要部署用 `connector/deploy-worker.sh`，不要用 `wrangler deploy`。`worker/scripts/deploy-inherit-no-log-change.sh` 现在只是转去这个脚本。可复现的手动安装包是 `opensic-feishu-connector-0.5.1.tar.gz`。它不是飞书或 Grok 的一键插件。`init` 不创建 D1、不绑定 `RELAY_DB`、不写入 Secret。schema 在包内 `schema/0001_relay_schema.sql`。`RELAY_MCP_HTTP_BEARER` 必须和 Grok MCP 连接的 Bearer 是同一串。webhook Bearer 是另一串，按 binding 的 `secret_env` 名字用 `wrangler secret put` 录入。
