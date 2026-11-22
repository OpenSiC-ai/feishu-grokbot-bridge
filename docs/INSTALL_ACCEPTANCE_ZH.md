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

当前试点 Worker 仍是这一组 18 个绑定，不因为示例里的第二条就自动多出 Secret。`RELAY_BINDINGS_JSON` 未设置时，线上行为还是原来的单条 `PILOT_*` 绑定。要配第二套，得另给 Secret 名，并让部署脚本认识这些名字。那一步没有在生产做过。

真实派发和飞书出站还要有将来的 13 位毫秒截止时间 `RELAY_LIVE_UNTIL_MS`。缺这个值、写错或已到期，即使 live 开关为 true 也不会发请求。默认 `RELAY_DRY_RUN=true` 时本来就不发。

## 本次离线结果

`cd worker && npm test` 退出码 0。Node 9 个文件 41 项，套件 641 ms。workerd 4 个文件 22 项，套件 14.35 s。合计 63 项通过，0 失败。

`node connector/drill-install.mjs` 退出码 0：`example_errors` 为空，`bad_secret_rejected=true`，`real_account_config_verified=false`。

`npx wrangler deploy --dry-run --keep-vars --config wrangler.pilot-deploy.toml` 退出码 0，只打印 D1，没有上传。模块 SHA-256 `9354108d879f6b3eca7edd6f87ded18edce202659674e261a85a7e5dd8e2946a`。体积 966.98 KiB / gzip 194.06 KiB。要部署仍用 `worker/scripts/deploy-inherit-no-log-change.sh`，不要用 `wrangler deploy`。
