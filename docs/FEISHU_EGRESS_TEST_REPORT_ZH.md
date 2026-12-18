> 试点阶段的测试记录，不是安装步骤。安装见 [docs/install](install/01-cloudflare.md)。文中的早期权限取舍是当时的较小集合。当前清单以 [飞书机器人说明](install/03-feishu-bot.md) 的 17 项为准，仍然不要开通 `im:message`，不要勾选历史 v1 `task:task`。

# 飞书出站离线验收

2026-11-22。没有部署，没有打开 `RELAY_FEISHU_EGRESS_LIVE`，没有读生产 Secret，没有调用飞书开放平台。

改之前，`worker/src/feishu/reply.ts` 在 egress 打开时固定返回 `feishu_live_egress_not_supported_on_workers_pilot`，不会取 token，也不会发消息。03:57 那条真实单聊的 `outbound_status=dry_run` 与这个实现一致。真实回信仍未验收。

## 实现

`feishu_send_reply` 的入参仍只有 `relay_capability` 和 `text`。目标是 capability 里存的入站 `message_id`，调用飞书 [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply)：

`POST /open-apis/im/v1/messages/:message_id/reply`

请求体只有 `msg_type=text`、`content` 和不超过 50 字符的稳定 `uuid`（同一 capability 始终相同，飞书 1 小时内至多成功一条）。不接受调用方传入的 `chat_id` 或 `open_id`。每次 live 回复都重新请求 `tenant_access_token`，没有 token 缓存。

`RELAY_DRY_RUN=true` 或 `RELAY_FEISHU_EGRESS_LIVE=false` 时直接 `feishu_egress_disabled`，`fetch` 调用次数为 0，包括 tenant token。App ID 不是 `cli_`、没有 App Secret、域名不是 `https://open.feishu.cn` / `https://open.larksuite.com`（本地模拟另允许 `http://127.0.0.1:端口`）时，返回 `feishu_egress_not_configured`，同样不发网络请求。`message_id` 不是 `om_` 开头时返回 `feishu_reply_target_invalid`，合成入站 id 不会打到飞书。

飞书返回 429 记为 `feishu_rate_limited`，同一次调用不重试。超时、5xx 或无法解析的响应记为 `unknown`，之后同一 capability 不再发送。明确的 API 错误记为 `feishu_api_error`，响应里不带飞书 `msg`、token 或正文。日志不写这些内容。

## 权限

官方回复接口写明，下面三项开一项即可：`im:message`、`im:message:send_as_bot`、历史的 `im:message:send`。已有的 `im:message.p2p_msg:readonly` 和 `im:message.group_at_msg:readonly` 只够收消息，不够回复。最小新增是 **`im:message:send_as_bot`**。不要改开更宽的 `im:message`。本代理不代申请。

回执表情 `Status_PrivateMessage` 另要普通权限 **`im:message.reactions:write_only`**（发送、删除消息表情回复）。不要为此改开 `im:message`。没有这项权限时，加表情失败，正式回复仍发送。不需要新 Secret。

Aaron 在真正回信前要开通 `im:message:send_as_bot` 和 `im:message.reactions:write_only` 并发布版本。当时正文把完整清单写成 11 项；现在以飞书机器人说明里的 17 项为准。图片权限是 `im:resource`，不再使用已停用的 `im:resource:upload`。权限变更后必须重新创建版本并发布。不要开通 `im:message`。不要为此打开 `RELAY_FEISHU_EGRESS_LIVE`，也不要把 App Secret 贴出来。若 Worker 里还没有 `PILOT_FEISHU_APP_SECRET`，打开 egress 时会 fail-closed；那是原有 Secret 名，本次没有读取或重写。

## 测试

`cd worker && npm test`，退出码 0。Node v22.23.4，Wrangler 4.166.0。本地 mock，不是飞书。

| 套件 | 文件 | 测试 | 耗时 |
| --- | ---: | ---: | --- |
| `vitest.config.ts` | 5 | 29 | 套件 448 ms，用例 88 ms |
| `vitest.worker-runtime.config.ts` | 4 | 22 | 套件 13.84 s，用例 4.84 s |
| 合计 | 9 | **51** | **51 通过，0 失败** |

其中 `test/feishu-reply.test.ts` 7 项、34 ms：dry-run 零请求、配置不完整零请求、只回复存储的 `message_id`、错误响应不含 secret/正文、429 只打一次、回复超时为 unknown。编排器另覆盖过期 capability、跨 binding、unknown 之后不再打飞书。

workerd：`feishu-egress.unstable-dev.test.ts` 2 项，1046 ms。dry-run 对指向 `127.0.0.1` 的模拟飞书请求数为 0。另一项走真实入站解密后，由模拟 Grok 拿到 capability，再 `feishu_send_reply`：token 1 次、reply 1 次，路径含该 `om_` id，第二次 duplicate 且不再 reply。整段计时 392.592 ms。网址校验和无签名业务验签的旧用例仍在同一 `npm test` 里通过。

## 部署

不要用 `wrangler deploy` 更新这个试点。Wrangler 4.166 在 versions 路径上总会 PATCH `/script-settings`，把 observability 写成配置值，没写时则写成 `{enabled:false}`。`--keep-vars` 不管日志。现网是 `observability=null`、`logpush=false`。删掉 toml 里的 `[observability]` 并不能让 Wrangler 保持 null。

保持日志不变的路径是 `worker/scripts/deploy-inherit-no-log-change.sh`：读取线上 settings，按名字 inherit 全部绑定（期望 18 个，不带值），上传模块，再创建 100% deployment，不 PATCH script-settings。本仓库没有执行该脚本。模块哈希见后续修正报告。
