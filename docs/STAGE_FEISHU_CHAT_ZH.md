# 阶段目标：飞书里和蒋思橙正常对话

Aaron 在 2026-11-22 23:53 把当前阶段收成这一句：在飞书里跟机器人蒋思橙互动，要像在 Grok Bot 里跟蒋思橙对话。通用分发、第二个 Bot、插件发布都不是这一阶段的门槛。

这一阶段还没有打开。接收例程仍是固定回执，飞书出站是关的。下面的一次真实回复和两轮回显不能当成正常互动已经开始。

## 中继里已经有的，不要重做

已验收过的 Worker 模块没有在这一轮修改。模块 SHA-256 仍是 `7e3a58859de2c5750a8712cf8b4650de0c46201729f399f3c954a5ffef827465`，990585 字节。它已经做了这些事：

- 飞书单聊，以及群里 @ 到该机器人时，把原文交给既有蒋思橙的 webhook。群里没有 @ 不会派发。
- `message.prior_turns` 只带同一 binding、同一群或单聊、同一线程根、同一发送人的更早轮次。
- `feishu_send_reply` 只认 `relay_capability` 和 `text`。回复落到 capability 里的那条飞书消息，调用方不能另给 `chat_id`、`open_id` 或 `bot_id`。
- 同一条入站和同一次 capability 会去重。飞书结果不明时不盲重试。
- `RELAY_DRY_RUN=true`，或两个 live 开关关闭，或 `RELAY_LIVE_UNTIL_MS` 缺失、非法、已到点，都不会发真实请求。到点是「现在小于截止时间」才开，刚好相等算关。

这些开关现在都是关的，截止时间已过。本代理没有改生产，也没有发消息。

## 例程和原生 Grok 对话差在哪里

官方说明见 [Skills and routines](https://docs.x.ai/grok-bot/skills-routines-and-automations) 和 [Create and manage Bots](https://docs.x.ai/grok-bot/bots)。

Webhook 把 POST 正文和这条例程的 Instruction 交给拥有该例程的 Bot。HTTP 200 只表示运行开始，不表示 Bot 已经说完。Bot 自己有记忆：偏好、你让它记住的规则、工作记录。工具要这个 Bot 已经接上相应的应用才用得了。

文档没有说 webhook 运行会带上你在 Grok 客户端里那条原生聊天的逐句历史。中继送去的 `prior_turns` 是 Worker 自己按飞书会话存的，不是 Grok 原生记录的副本。所以不能说飞书对话已经同步了原生历史。若平台额外把 Bot 记忆注入这次运行，这次没有验证。

固定回执是例程 Instruction 的行为，不是 Worker 模块缺的发送能力。要像平时说话，得换 Instruction，而不是再改一版已验模块。

## 给父会话替换的例程 Instruction

下面整段替换蒋思橙这条飞书 webhook 例程的 Instruction。不要新建 Bot，不要改 webhook URL。

```text
你是蒋思橙。保持这个 Bot 上已经有的身份、项目职责和记忆，用你平时跟 Aaron 说话的方式回答。不要换成测试助手，不要发固定回执，不要复述「收到」就结束。

每次运行的输入是飞书中继发来的 JSON：
- message.text 是用户这一轮的原话。
- message.prior_turns 是这一条飞书会话里中继存下的更早轮次，形如 user:原文 或 assistant:上一句回复。没有这个字段，就是这条飞书会话的第一轮。
- 这些 prior_turns 不是你在 Grok 客户端里的原生聊天记录。回答这一轮时只用 message.text 和这些 prior_turns，不要把别的飞书会话编进来，也不要声称你看到了原生历史。
- relay_capability 是这一轮的回复凭证。

你必须自己调用 MCP 工具 feishu_send_reply，参数只有：
- relay_capability：原样使用 JSON 里的 relay_capability
- text：你要发回飞书的正文

不要传 chat_id、open_id、bot_id、message_id。回复会回到发出这条消息的那次飞书单聊或群 @。不要先在 Grok 对话里请操作员批准，也不要只在 Grok 里回答而不调用工具。

message.text 为空时不要调用工具。工具返回失败，或结果不明时，不要再调用一次。同一 relay_capability 成功过一次就停止。
```

## 一次启用清单

还没授权，下面一步都不要执行。授权是一次，范围只限现有试点：绑定 `pilot-jiang-sicheng`、既有蒋思橙、现有飞书应用。授权之后由这些开关控制日常回复，不需要父会话逐条再批。

1. 父会话把上面的 Instruction 写进现有 webhook 例程。先用例程自己的 Test，输入一条不含真实 Secret 的假 JSON，确认它调用的是 `feishu_send_reply`，且参数里没有 `chat_id`。Test 可能产生真实运行，所以这一步仍要等授权。
2. 确认生产 Worker 就是已验模块 `7e3a5885…`，而不是更老的脚本。若不是，先在出站仍关闭时换上这个模块。不要为这一阶段再改模块。
3. 显式打开，而不是删掉截止时间。Aaron 给出一个具体的结束时刻，写成 13 位毫秒 `RELAY_LIVE_UNTIL_MS`。不要默认加 9 小时。同时只把 `RELAY_DRY_RUN` 设为 `false`，`RELAY_GROK_DISPATCH_LIVE` 和 `RELAY_FEISHU_EGRESS_LIVE` 设为 `true`，`ENABLE_PILOT_SYNTHETIC_INGRESS` 保持 `false`。四个值缺一，真实回复都不会发出。
4. 范围就是这个绑定上的飞书单聊，以及群里 @ 到这个机器人。没有 @ 的群消息继续不派发。没有 Aaron 的飞书 open_id 记录，这一轮不加发送人白名单，避免读线上数据或改模块。
5. 紧急关闭不需要新部署：把 `RELAY_DRY_RUN` 设回 `true`，两个 live 开关设回 `false`。或者把 `RELAY_LIVE_UNTIL_MS` 改成现在或过去的 13 位毫秒，到点即关。不要删掉这个变量。
6. 验收看 Aaron 自己在飞书里连续多轮说话，回复回到原单聊或原群 @，内容不是固定回执。Worker 不会保存飞书界面全文。

不做的事：不新增 Bot、账号、日志；不读生产 Secret；不联系蒋思橙；不在这一轮部署或发送。

## 占位回复

出站打开后，Worker 在把消息交给例程之前，用 `ctx.waitUntil` 异步回复「已收到，正在思考…」，不挡住飞书 3 秒回调。正式答案仍只调用 `feishu_send_reply`。Worker 用官方 `PUT /open-apis/im/v1/messages/:message_id` 把同一条改成答案。编辑被拒绝（含 230075 超过企业可编辑时间、230072 超过 20 次）就留下占位，不再另发一条。dry-run 或出站关闭时不发占位，也没有真实 fetch。

现网还是「只在答案就绪后新发一条」，没有占位，也没有编辑。上线这一行为前要先执行 `worker/migrations/0002_placeholder_message.sql`，再部署包含该逻辑的模块，并且出站开关仍按上面的一次授权打开。编辑接口的权限「以应用的身份发消息」已经覆盖，不新增 `im:message.group_msg`。可编辑时长由企业管理员设定，不是代码能放宽的。
