# OpenSiC 飞书连接器手动安装包

这不是飞书开放平台的一键插件，也不是 Cursor 或 Grok 应用商店的安装清单。

查过的官方说明：

- 飞书企业自建应用要在开发者后台手工创建。事件订阅是在「开发配置 > 事件与回调」里把请求地址填成你的 Worker URL 再保存。每个应用只有一个请求地址。文档：[将事件发送至开发者服务器](https://open.feishu.cn/document/event-subscription-guide/event-subscriptions/event-subscription-configure-/choose-a-subscription-mode/send-notifications-to-developers-server?lang=zh-CN)。没有「上传这个 zip 就装好飞书应用」的接口。
- 既有 Grok Bot 要在它自己的例程里手工填写 MCP 地址 `https://<worker>/mcp` 和 Bearer。本包不调用 xAI 模型 API，也不能代替例程自己的记忆。Worker 只会把按 binding、会话、线程根消息和发送人分开的 `prior_turns` 放进 webhook。Grok 例程有没有按这个字段记住上下文，这次没有验证。
- Cloudflare 上传版本用 `POST /accounts/{account_id}/workers/scripts/{script_name}/versions?bindings_inherit=strict`。`observability` 和 `logpush` 是脚本设置，不在这个版本上传里发。不要用 `wrangler deploy`，它会再 PATCH script-settings。

## 从零配置

1. 在飞书开放平台创建企业自建应用，打开机器人。先只加接收权限 `im:message.p2p_msg:readonly` 和 `im:message.group_at_msg:readonly`。需要真正回信时再加 `im:message:send_as_bot`。不要加 `im:message.group_msg`。
2. 生成 Encrypt Key 和 Verification Token。把 App Secret、Encrypt Key、Verification Token、既有 Bot 的 webhook URL 和 webhook bearer 放进 Worker Secret。名字写在连接器文件的 `secret_env` 里，值不要写进文件。
3. 复制 `examples/two-bindings.connector.json`，改成你的 `cli_`、`ou_`、Bot id 和事件路径。同一个 Grok Bot id 可以出现在两条飞书入口上。两条的 `binding_id` 和 `feishu_app_id` 不能重复。文件里没有群 id 或线程 id，隔离发生在 Worker 运行时。
4. 在本目录执行：

```bash
node tools/run-offline.mjs
```

5. 新 Worker 用 `tools/deploy-worker.sh init`。已有试点用 `tools/deploy-worker.sh pilot-update`。试点更新会继承 GET settings 里已有的每一个绑定名，不会按一份写死的 18 项名单删掉别的名字。只有 `RELAY_LIVE_UNTIL_MS` 和 `RELAY_BINDINGS_JSON` 可以额外写成明文。Secret 值不要放进这两个变量，也不要写在命令参数里。
6. 没有 `CONFIRM_DEPLOY=yes` 时脚本只做计划，不上传。真正上传还要你自己的 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。本包不带这些值。
7. 把飞书请求地址设为 `https://<你的域名>/feishu/<binding_id>/events`。把既有 Bot 的 MCP 指到 `https://<你的域名>/mcp`。
8. 真实派发和飞书出站默认关闭。要开窗口，必须另设还没到期的 13 位毫秒 `RELAY_LIVE_UNTIL_MS`。缺这个值不会发请求。

真实账号配置、飞书界面收信和 Grok 例程自己的上下文，都不在这个离线包里。安装文件里的 `feishu_domain` 只能是 `https://open.feishu.cn` 或 `https://open.larksuite.com`。Worker 运行时另外接受带端口的 `http://127.0.0.1` 或 `localhost`，只给离线 mock 用。飞书后台要填的是你自己的公网 Worker 地址。
