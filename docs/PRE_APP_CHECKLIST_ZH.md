> 这是试点阶段的记录，不是新用户的安装步骤。安装见 [docs/install](install/01-cloudflare.md)。当前权限清单是 [飞书机器人说明](install/03-feishu-bot.md) 里的 17 项 tenant 权限，仍然不要开通 `im:message`，不要勾选历史 v1 `task:task`，也不要订阅 `task.task.update_tenant_v1`，也不要开通全租户任务特权。更早的草稿只收单聊和群 @，图片权限写的是已停用的 `im:resource:upload`，权限数也曾写成 11 项、14 项或 16 项。下面的开通步骤已改成这 17 项。权限变更后必须重新创建版本并发布。

# 飞书应用接入前清单

读者：Aaron（建应用）、有 Cloudflare 权限的运维（写 Secret、部署）。产品说明给杨思澈。

本轮**不创建真实飞书应用，不部署 Worker，不打开飞书发送**。下面把「代码里已经有的」「还没验证的」和「上线前必须补的名字」分开写。

试点约定：一个飞书应用对应一个已经存在的 Grok Bot。绑定 id 是 `pilot-jiang-sicheng`，Bot 是蒋思橙 `3d97dad9-8a42-4cce-8c47-45d2bb72906d`。不要新建另一个 Grok Bot，也不要把 xAI 模型 API 当作这条 Bot 的消息接口。

## 已实现（只在本分支，未上线）

Workers 上的 `POST /feishu/<binding>/events` 用 WebCrypto 处理飞书事件订阅，不依赖 `@larksuiteoapi/node-sdk`。

1. **URL 校验**：官方「不包括请求网址校验」。加密信封解密后必须恰好是 `challenge`、`token`、`type=url_verification` 三个字段。不带签名头也可以通过，但仍要 Verification Token 一致，并且只返回 `{ "challenge": "<原值>" }`。多出来的字段（例如再塞一份业务事件）不算网址校验，不能借 `type` 跳过验签，也不会转发。
2. **加密**：AES-256-CBC。密钥是 Encrypt Key 的 SHA-256，密文 base64 解码后前 16 字节是 IV。对照过飞书文档样例：`P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=` + Encrypt Key `test key` = `hello world`。
3. **业务事件签名**：`SHA-256(X-Lark-Request-Timestamp + X-Lark-Request-Nonce + Encrypt Key + 原始 body)` 的小写 hex，与 `X-Lark-Signature` 比较。用的是原始 body，不是重新 `JSON.stringify`。没有这三个头，业务事件直接 401。时间戳超出 7 小时（覆盖飞书 15 秒 / 5 分 / 1 小时 / 6 小时重试，再留 1 小时时钟差）视为验签失败。请求只要带了签名头，网址校验也要先通过这套验签，错误签名不能改走无签名通道。
4. **身份**：解密后的 `header.token` 必须等于 Verification Token，`header.app_id` 必须等于该绑定的 `PILOT_FEISHU_APP_ID`。明文、不带 `encrypt` 字段的请求直接拒绝。
5. **群 @**：`chat_type` 不是 `p2p` 时，只有 `mentions[].id.open_id` 等于 `PILOT_FEISHU_BOT_OPEN_ID` 才转发。没 @ 返回 HTTP 200，`detail=group_not_mentioned`，避免飞书把「故意丢掉」当成失败去重试。单聊不要求 @。
6. **去重**：同一个飞书 app id + `message_id` 只转发一次。第二次返回 `action=duplicate`。响应里**不**带 `relay_capability`。
7. **失败关闭**：缺下面任一入站条件时，事件路由返回 503 `feishu_ingress_fail_closed`，健康检查 `feishu_crypto_ingress.status=fail_closed`，并列出缺的**名字**。不会假装已经连上飞书。配齐之后状态是 `configured_unverified`，`live_feishu_verified` 仍是 false。本进程不会因为配了 Secret 就把这个字段改成 true。
8. **默认安全**：`wrangler.toml` 里 `RELAY_DRY_RUN=true`，`RELAY_FEISHU_EGRESS_LIVE=false`，`RELAY_GROK_DISPATCH_LIVE=false`，`ENABLE_PILOT_SYNTHETIC_INGRESS=false`。入站在 dry-run 下可以收下消息，但 Grok 外呼被抑制（`grok_dispatch_suppressed`），飞书发送不会发生。

飞书**出站**仍然没接上 `im.message.create`。即使有人把 `RELAY_FEISHU_EGRESS_LIVE` 打开，当前代码也只返回 `feishu_live_egress_not_supported_on_workers_pilot`，不会向飞书发消息。默认该开关是 false，走 dry-run。

## 未验证

- 2026-11-22 吴思春已把 commit `bb60bb7` 部署到 `feishu-grokbot-relay-pilot`（配置更新 `64ed5970`）。保存 `https://feishu-pilot.opensic.ai/feishu/pilot-jiang-sicheng/events` 时，边缘上 8 个 POST 全是 401：当时网址校验也走了业务验签。本文件描述的无签名网址校验修正**还没有部署**。本代理不部署、不读 Secret、不向飞书再发请求。
- 2026-11-21 更早的公网核查（部署 `bb60bb7` 之前）是 `feishu_live_ingress.status=not_in_pilot`，事件路由 501。
- **未用真实飞书应用**做过 URL 校验，也没有群消息或单聊消息打到这套解密代码上。
- **未验证飞书侧能看见回复**。2026-11-21 15:37 北京时间那次合成入站（`correlation_id=a9d87493-c0cc-45a0-b75d-b851457ebd0b`，`reply_completed=true`，`outbound_status=dry_run`）只证明「合成入站 → 蒋思橙例程 → MCP `feishu_send_reply`」在飞书发送关闭时走通。不能当成飞书入站或飞书出站已通。
- 附件 tar 的 SHA-256 是 `187a388ba34877b3e11a89564be4ce5485a53b5ce5a8117af0522b79fb5407e5`，与「旧包、不含已合入的 WebCrypto 入站」一致。本分支的入站是在这份源码上新写的，不是从离线增量包拷来的。
- `@cloudflare/vitest-pool-workers` 在这台 Node 22 上是否还能跑，没有当作验收门。验收跑的是 `wrangler unstable_dev`（workerd）。数字以 `docs/FEISHU_INGRESS_TEST_REPORT_ZH.md` 里当次命令输出为准。

## 部署前仍缺的名字

入站要离开失败关闭，下面四项必须同时成立。前两项只能进 Worker Secret。

| 名字 | 放哪 | 作用 | 没有时 |
| --- | --- | --- | --- |
| `PILOT_FEISHU_ENCRYPT_KEY` | **Worker Secret** | 解密，并参与签名 | `fail_closed` |
| `PILOT_FEISHU_VERIFICATION_TOKEN` | **Worker Secret** | 与解密后的 token 比对 | `fail_closed` |
| `PILOT_FEISHU_APP_ID` | `[vars]` 明文（不是密钥，但是 `cli_` 标识） | 必须匹配事件里的 `app_id`。形式是 `cli_` 加 4 到 64 位字母或数字。现在 toml 里是 `pilot-feishu-app-placeholder`，占位符不算就绪 | `fail_closed` |
| `PILOT_FEISHU_BOT_OPEN_ID` | `[vars]` 或 Secret | 群 @ 是否打中这个机器人。形式是 `ou_` 加 4 到 64 位字母或数字 | `fail_closed` |

出站以后才会用到、**本轮入站不依赖**、但真实发送前必须单独存在的 Secret：

| 名字 | 放哪 | 作用 |
| --- | --- | --- |
| `PILOT_FEISHU_APP_SECRET` | **Worker Secret** | 以后换 `tenant_access_token`。现在不要为了入站去打开发送 |

试点里 Grok / MCP 还依赖这些已有名字（2026-11-21 的合成测试报告只说「三项 Secret 名称存在、内容未读」，没有点名是哪三项，这里不猜测值）：

| 名字 | 放哪 |
| --- | --- |
| `RELAY_MCP_HTTP_BEARER` | Worker Secret |
| `PILOT_GROK_WEBHOOK_URL` | Worker Secret（既有例程的 webhook，不是用户临时填的 URL） |
| `PILOT_GROK_WEBHOOK_BEARER` | Worker Secret |

`worker/wrangler.toml` 的 D1 `database_id` 仍是 `REPLACE_WITH_D1_UUID`。线上试点已经有 D1（合成测试报告里的 id 是 `e8c7cc95-6fa1-4f23-be29-41769e80d23c`）。部署本分支前由运维核对绑定，不要用占位 id 覆盖线上库。本轮不改线上绑定。

Secret 至少 8 个字符。加载时会去掉首尾空白，中间的空格保留。不要把 Encrypt Key、Verification Token、App Secret 写进 `wrangler.toml` 的 `[vars]`、git、飞书聊天、Cursor 对话或邮件正文。

## Aaron：创建飞书应用（逐步）

做完之前**不要**在飞书后台保存请求地址。网址校验和一条真实单聊入站已经在试点上走过；飞书出站默认仍然关闭，真实回信还没验收。登录开放平台只在用户自己的电脑、自己的浏览器里进行，不要在远程或共用的 Bot 电脑上登录飞书账号。

1. 打开 [飞书开放平台](https://open.feishu.cn/app)，创建**企业自建应用**。一个应用只服务蒋思橙这一个 Bot，不要复用别的应用的 Encrypt Key。
2. 在「凭证与基础信息」看到 **App ID**（`cli_` 开头）。App Secret 只留在开放平台页面上，按下一节进入 Worker Secret。不要截图发到聊天。
3. 打开应用能力里的**机器人**。
4. 权限管理开通 [飞书机器人说明](install/03-feishu-bot.md) 里的 17 项：`contact:contact.base:readonly`、`contact:user.base:readonly`、`im:chat:readonly`、`im:message.group_at_msg:readonly`、`im:message.group_msg`、`im:message.group_msg.include_bot:read`、`im:message.p2p_msg:readonly`、`im:message.reactions:write_only`、`im:message:readonly`、`im:message:send_as_bot`、`im:resource`、`task:task:read`、`task:task:write`、`task:comment:read`、`task:comment:write`、`task:attachment:read`、`task:tasklist:read`。`im:chat:readonly` 同时用于入站补群名、按群名主动发消息和 `feishu_list_chats`。`task:task:read` 不能用 `task:task:write` 代替。`task:comment:read` 不能用 `task:comment:write` 代替。`task:attachment:read` 不能用 `task:attachment:write` 代替，而且当前代码不上传附件。没有附件读取权限时任务仍会派发，附件栏写暂时无法读取。没有 `task:tasklist:read` 时巡检跳过该机器人。不要勾选历史 v1 `task:task`。不要为了旁观去开 `task:section:write` 或 `task:custom_field:write`。
5. 不要开通更宽的 `im:message`。飞书已不再接受旧权限 `im:resource:upload`，图片用 `im:resource`。没有表情权限时，表情会失败，正式回复仍会发送。没有上传权限时，带图片的那一次回复不会发出。不要在聊天里贴 App Secret。
6. 可用范围**先只选本人**。不要在这一步保存事件请求地址。
7. 「事件与回调」选择**将事件发送至开发者服务器**（不要选长连接；这套 Worker 没有飞书 SDK 长连接）。
8. 在加密策略里生成 **Encrypt Key** 和 **Verification Token**。先不要填请求地址，先不要点保存 URL。
9. 按下一节把 Encrypt Key、Verification Token、App Secret 放进 Worker Secret。把 App ID 准备好，写入 `PILOT_FEISHU_APP_ID`（替换占位符）。
10. **先做仅本人可用的首次发布**（创建版本并发布）。企业自建一般要管理员通过。这一步是为了让机器人身份存在。发布前仍然不要保存事件请求地址。
11. 首次发布成功后，再取机器人 open_id：用 App Secret 换 `tenant_access_token`，请求 `GET https://open.feishu.cn/open-apis/bot/v3/info`，读取 `bot.open_id`（`ou_` 开头）。App Secret 和 access token 不要进日志、不要进聊天。把 open_id 交给运维写入 `PILOT_FEISHU_BOT_OPEN_ID`。没有这次发布，就还没有可查询的机器人 open_id。
12. **等健康检查里入站四项不再出现在 `blockers` 里**，再保存请求地址（见下面的 URL）。保存时飞书发送的是加密 `url_verification`，官方不带业务签名头。Worker 应在 1 秒内只返回 `{ "challenge": "<原值>" }`。后台显示成功，才算 URL 校验通过。`live_feishu_verified` 不会因此变成 true。
13. 订阅事件 **`im.message.receive_v1`** 和 **`task.task.update_user_access_v2`**。两个事件用同一个请求地址。不要改成长连接，不要订阅 `task.task.update_tenant_v1`。不要为了「群里所有消息」再订一套别的事件。若权限或可用范围相对首次发布有变化（例如补上 `im:chat:readonly`、补上 `task:comment:read`、`task:attachment:read` 与 `task:tasklist:read`、把测试群加进可用范围、把机器人拉进该群），必须再创建一次版本并发布。不发布，新权限不会生效。发布并且出站打开后调用 `feishu_task_setup`。要旁观项目任务时，把清单共享给机器人所在的项目群并设为可编辑。客户端「添加关注人」不能选择机器人。
14. 再用测试账号在群里 @ 机器人、以及单聊发文本，不在本轮范围内。飞书侧看不到机器人回复（出站仍关）。

### 事件订阅 URL 模板

```text
https://feishu-pilot.opensic.ai/feishu/pilot-jiang-sicheng/events
```

路径里的 `pilot-jiang-sicheng` 必须和 `PILOT_BINDING_ID` 一致。自定义域已经绑好，本轮不改 DNS、不改邮箱。

飞书保存这个地址时，配置了 Encrypt Key 的请求体只有 `{"encrypt":"..."}`。解密后应是 `challenge`、`token`、`type=url_verification` 这三个字段，示例里没有 `app_id`，也没有 `X-Lark-Signature`。官方「接收事件」里的签名校验写明**不包括请求网址校验**。网址校验要核对解密和 Verification Token，并在 1 秒内只返回 `{ "challenge": "<原值>" }`。

业务事件（例如 `im.message.receive_v1`）仍然必须带 `X-Lark-Request-Timestamp`、`X-Lark-Request-Nonce`、`X-Lark-Signature`。没有这三个头，或签名不对，返回 401，不会转发。不要用文档 FAQ 里那条不加密的明文 curl 来当业务事件验收；明文没有 `encrypt` 字段，会被 `encrypt_field_required` 拒绝。

## Secret 只进 Worker Secrets

在 `worker/` 目录、已经登录对应 Cloudflare 账号的机器上执行。每条命令会在终端里提示输入，输入时不会回显到命令行参数。

```bash
cd worker
npx wrangler secret put PILOT_FEISHU_ENCRYPT_KEY
npx wrangler secret put PILOT_FEISHU_VERIFICATION_TOKEN
npx wrangler secret put PILOT_FEISHU_APP_SECRET
```

不要这样传值：

- `echo '密钥' | wrangler secret put ...`（会进 shell 历史）
- 写进 `wrangler.toml`、`.dev.vars` 再提交（`.dev.vars` 已被 gitignore，仅限本人本机）
- 贴到飞书消息、邮件、PR、issue、聊天

App ID 和 bot open_id 不是 Encrypt Key，可以放在 `[vars]`，但也不要贴到聊天里转发。改 `[vars]` 要重新部署才生效。本代理不会部署。

本地 `wrangler dev` 若要自测，把同样的**名字**写进 gitignore 的 `.dev.vars`，测完删除。仓库里的 `wrangler.vitest-feishu-ingress.toml` 只有测试夹具（`vitest-encrypt-key` 这一类），不能拿去当线上密钥。

## 部署之后怎样才算「配置在、但还没声称连上飞书」

`GET /healthz` 在四项入站条件齐了之后应类似：

- `feishu_crypto_ingress.status` = `configured_unverified`
- `feishu_crypto_ingress.live_feishu_verified` = false
- `feishu_crypto_ingress.blockers` = `[]`
- `feishu_bindings` 按已加载绑定各报一份入站就绪和 `feishu_app_secret_present`。顶层 `feishu_crypto_ingress` 仍是第一份（现网加载顺序下是蒋思橙），不能用它判断其他绑定。响应里没有密钥、token 或 open_id 全文。
- `masterDryRun` = true
- `feishu_egress_live` = false
- `grok_dispatch_live` = false
- `pilot_synthetic_ingress_enabled` = false

`configured_unverified` 的意思是：进程看见了配置项。它**不是**「飞书已经连上」，也不是「群消息已经通」。URL 是否通过，以飞书后台保存请求地址的结果为准。
