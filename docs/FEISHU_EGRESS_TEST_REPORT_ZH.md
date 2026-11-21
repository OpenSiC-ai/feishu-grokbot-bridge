# 飞书出站离线验收

2026-11-22。没有部署，没有打开 `RELAY_FEISHU_EGRESS_LIVE`，没有读生产 Secret，没有调用飞书开放平台。

改之前，`worker/src/feishu/reply.ts` 在 egress 打开时固定返回 `feishu_live_egress_not_supported_on_workers_pilot`，不会取 token，也不会发消息。03:57 那条真实单聊的 `outbound_status=dry_run` 与这个实现一致。真实回信仍未验收。

## 实现

`feishu_send_reply` 的入参仍只有 `relay_capability` 和 `text`。目标是 capability 里存的入站 `message_id`，调用飞书 [回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply)：

`POST /open-apis/im/v1/messages/:message_id/reply`

请求体只有 `msg_type=text`、`content` 和不超过 50 字符的稳定 `uuid`（同一 capability 始终相同，飞书 1 小时内至多成功一条）。不接受调用方传入的 `chat_id` 或 `open_id`。

`RELAY_DRY_RUN=true` 或 `RELAY_FEISHU_EGRESS_LIVE=false` 时直接 `feishu_egress_disabled`，`fetch` 调用次数为 0，包括 tenant token。App ID 不是 `cli_`、没有 App Secret、域名不是 `https://open.feishu.cn` / `https://open.larksuite.com`（本地模拟另允许 `http://127.0.0.1:端口`）时，返回 `feishu_egress_not_configured`，同样不发网络请求。`message_id` 不是 `om_` 开头时返回 `feishu_reply_target_invalid`，合成入站 id 不会打到飞书。

飞书返回 429 记为 `feishu_rate_limited`，同一次调用不重试。超时、5xx 或无法解析的响应记为 `unknown`，之后同一 capability 不再发送。明确的 API 错误记为 `feishu_api_error`，响应里不带飞书 `msg`、token 或正文。日志不写这些内容。

## 权限

官方回复接口写明，下面三项开一项即可：`im:message`、`im:message:send_as_bot`、历史的 `im:message:send`。已有的 `im:message.p2p_msg:readonly` 和 `im:message.group_at_msg:readonly` 只够收消息，不够回复。最小新增是 **`im:message:send_as_bot`**。不要改开更宽的 `im:message`。本代理不代申请。

Aaron 在真正回信验收前要做的只有这一件：在飞书后台开通 `im:message:send_as_bot` 并发布版本。不要为此打开 `RELAY_FEISHU_EGRESS_LIVE`，也不要把 App Secret 贴出来。若 Worker 里还没有 `PILOT_FEISHU_APP_SECRET`，打开 egress 时会 fail-closed；那是原有 Secret 名，本次没有读取或重写。

## 测试

`cd worker && npm test`，退出码 0。Node v22.23.4，Wrangler 4.166.0。本地 mock，不是飞书。

| 套件 | 文件 | 测试 | 耗时 |
| --- | ---: | ---: | --- |
| `vitest.config.ts` | 5 | 29 | 套件 448 ms，用例 88 ms |
| `vitest.worker-runtime.config.ts` | 4 | 22 | 套件 13.84 s，用例 4.84 s |
| 合计 | 9 | **51** | **51 通过，0 失败** |

其中 `test/feishu-reply.test.ts` 7 项、34 ms：dry-run 零请求、配置不完整零请求、只回复存储的 `message_id`、错误响应不含 secret/正文、429 只打一次、回复超时为 unknown。编排器另覆盖过期 capability、跨 binding、unknown 之后不再打飞书。

workerd：`feishu-egress.unstable-dev.test.ts` 2 项，1046 ms。dry-run 对指向 `127.0.0.1` 的模拟飞书请求数为 0。另一项走真实入站解密后，由模拟 Grok 拿到 capability，再 `feishu_send_reply`：token 1 次、reply 1 次，路径含该 `om_` id，第二次 duplicate 且不再 reply。整段计时 392.592 ms。网址校验和无签名业务验签的旧用例仍在同一 `npm test` 里通过。

## 部署产物（未上传）

```bash
npx wrangler deploy --dry-run --keep-vars --config wrangler.pilot-deploy.toml
```

退出码 0，`--dry-run: exiting now.` 体积 959.63 KiB / gzip 192.65 KiB。打印的绑定只有 D1 `RELAY_DB`。

要部署时仍用：

```bash
cd worker
npx wrangler deploy --config wrangler.pilot-deploy.toml --keep-vars
```

必须 `--keep-vars`。不要部署 `wrangler.toml`，不要重写 Secret，不要改域名、邮箱或 DNS。D1 id 仍是 `e8c7cc95-6fa1-4f23-be29-41769e80d23c`。

核对用模块 `index.js` SHA-256：`9458a575c441be32ff9980e5028f5efcdddd6493986e54c6ad01ba2bcf5b106c`。

副本：`/opt/cursor/artifacts/feishu-pilot-egress/` 与 `/cursor/stores/self/feishu-pilot-egress/`。说明文件是 `DEPLOY_THIS.md`。优先从本次提交用上面的 Wrangler 命令构建，不要把预打包文件当成已经上线的版本。
