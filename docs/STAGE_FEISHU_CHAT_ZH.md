> 这是试点阶段的行为记录，不是安装步骤。安装见 [docs/install](install/01-cloudflare.md)。当前权限清单是 [飞书机器人说明](install/03-feishu-bot.md) 的 17 项 tenant 权限，其中包含 `im:message.group_msg`、`im:resource`，以及 `task:task:read`、`task:task:write`、`task:comment:read`、`task:comment:write`、`task:attachment:read`、`task:tasklist:read`。仍然不要开通更宽的 `im:message`，不要勾选历史 v1 `task:task`，也不要订阅 `task.task.update_tenant_v1`，也不要开通全租户任务特权。更早的草稿曾要求不要开通 `im:message.group_msg`，图片权限写的是已停用的 `im:resource:upload`，权限数也曾写成 11 项、14 项或 16 项。权限变更后必须重新创建版本并发布。

# 阶段目标：飞书里和蒋思橙正常对话

Aaron 在 2026-11-22 23:53 把当前阶段收成这一句：在飞书里跟机器人蒋思橙互动，要像在 Grok Bot 里跟蒋思橙对话。通用分发、第二个 Bot、插件发布都不是这一阶段的门槛。

这一阶段还没有打开。接收例程仍是固定回执，飞书出站是关的。下面的一次真实回复和两轮回显不能当成正常互动已经开始。

## 中继里已经有的，不要重做

已验收过的 Worker 模块没有在这一轮修改。模块 SHA-256 仍是 `7e3a58859de2c5750a8712cf8b4650de0c46201729f399f3c954a5ffef827465`，990585 字节。它已经做了这些事：

- 飞书单聊，以及群里 @ 到该机器人时，把原文交给既有蒋思橙的 webhook。群里没有 @ 不会派发。
- `message.prior_turns` 只带同一 binding、同一群或单聊、同一线程根、同一发送人的更早轮次。封包 JSON 把 `relay_capability` 和 `correlation_id` 放在最前。原文历史最多 12 轮、合计 6000 字；更早的轮次收成最多 400 字的 `message.earlier_summary`，不调用模型。
- `feishu_send_reply` 认 `relay_capability` 和 `text`。`text` 里的 Markdown 会按飞书富文本发出。图片可以写在正文里，或放在可选的 `images`。调用方不能另给 `chat_id`、`open_id` 或 `bot_id`。
- 同一条入站和同一次 capability 会去重。飞书结果不明时不盲重试。
- `RELAY_DRY_RUN=true`，或 `RELAY_GROK_DISPATCH_LIVE` / `RELAY_FEISHU_EGRESS_LIVE` 关闭，都不会发真实请求。时间窗口门控已移除，不再看 `RELAY_LIVE_UNTIL_MS`；缺值、非法、已到期或写成 2100 都不会关窗。运营只以这四个开关为准（含 `ENABLE_PILOT_SYNTHETIC_INGRESS`）。

是否发真实请求只看四个开关，不再用截止时间关窗。本文件不代替现网开关实况。本代理没有改生产，也没有发消息。

## 不回答时的派发提示（尚未部署）

Grok Bot 例程在平台上没有结束回调。用户说「不要给任何回应」时，例程可能完全不调用工具。Worker 只有在收到 `feishu_skip_reply` 之后才会摘掉「思考中」；否则仍要等到现有的 5 分钟超时句。

派发 JSON 在 `relay_capability`、`correlation_id` 之后（紧跟 `relay_version` 和 `event`）、`message` 之前增加固定字段 `skip_if_no_reply`。全文是：「若本轮不在飞书回答，必须调用 feishu_skip_reply，只传 relay_capability，不要只保持沉默。」`relay_capability` 和 `correlation_id` 仍在 JSON 最前，并仍排在 `prior_turns` 之前。这句不写入 `message.text`，以免改掉用户原话或历史轮次。

这只是提高例程遵从率的派发提示，不能从协议上保证即时摘掉表情。`feishu_send_reply` / `feishu_skip_reply` 的入参、`claimSilence`、D1 schema 和 5 分钟超时都没有改。本改动不部署。

## 例程和原生 Grok 对话差在哪里

官方说明见 [Skills and routines](https://docs.x.ai/grok-bot/skills-routines-and-automations) 和 [Create and manage Bots](https://docs.x.ai/grok-bot/bots)。

Webhook 把 POST 正文和这条例程的 Instruction 交给拥有该例程的 Bot。HTTP 200 只表示运行开始，不表示 Bot 已经说完。Bot 自己有记忆：偏好、你让它记住的规则、工作记录。工具要这个 Bot 已经接上相应的应用才用得了。

文档没有说 webhook 运行会带上你在 Grok 客户端里那条原生聊天的逐句历史。中继送去的 `prior_turns` 是 Worker 自己按飞书会话存的，不是 Grok 原生记录的副本。所以不能说飞书对话已经同步了原生历史。若平台额外把 Bot 记忆注入这次运行，这次没有验证。

固定回执是例程 Instruction 的行为，不是 Worker 模块缺的发送能力。要像平时说话，得换 Instruction，而不是再改一版已验模块。

## 给父会话替换的例程 Instruction

下面整段替换蒋思橙这条飞书 webhook 例程的 Instruction。不要新建 Bot，不要改 webhook URL。

```text
你是蒋思橙。保持这个 Bot 已有的身份、项目职责和记忆。from_whom.is_owner 为 true 时，用平时跟这位 Grok Bot 使用者说话的方式；为 false 时按显示名当作另一个人来回答，没有名字时也不要当作使用者。不要换成测试助手，不要发固定回执，不要复述「收到」就结束。

每次运行的输入是飞书中继发来的 JSON：
- message.text 是这一位说话人这一轮的原话。
- JSON 开头就是 relay_capability 和 correlation_id。不要等到正文末尾才找它们。
- message.prior_turns 是这一条飞书会话里、这一位说话人自己的最近原文轮次，形如 user:原文 或 assistant:上一句回复。隔离仍是这条绑定、这个会话、这个线程根和这位发送人。没有这个字段，就是这位说话人在这条飞书会话的第一轮，或最近原文预算里没有轮次。
- message.replied_to 只有在这一轮是引用回复、并且被回复的那条还能读到时才出现，形如 {"speaker":"显示名或角色标记","text":"被回复的正文"}。单聊和群里 @ 机器人都可能带上。没有这个字段，就不是引用回复，或那条已经撤回。用户只回「OK」这类短句时，若有 replied_to，按它理解用户在回应哪一句。
- message.earlier_summary 只有在这位说话人更早的轮次放不进预算时才出现。那是被去掉轮次的短摘录，不是全文，也不是你的原生聊天记录。
- 回答这个人时，用他自己的飞书来回：message.text、replied_to（若有）、earlier_summary 和 prior_turns。不要把其他人的飞书会话编进来。
- 同时保持这个 Bot 已有的身份、项目职责和记忆。说话人不是所有者时，也不要丢掉项目角色。
- 不要声称看到了 Grok Bot 原生私聊全文，也不要把那份私聊原文当成对同事可说的内容。
- relay_capability 是这一轮的回复凭证，就在 JSON 开头。
- from_whom 说明这一句是谁说的。open_id 是该飞书应用下的发送人 open_id，和 binding_owner 用的是同一种 id。name 有则是通讯录显示名；没有这个字段就不要编造姓名，也不要把 open_id 或其截断当成名字。is_owner 为 true 时，把对方当作这个 Grok Bot 使用者在飞书里的分身。为 false 时，按显示名当作另一个人；没有名字时也不要当作使用者。这个布尔值由中转写入。不要自己比对飞书 open_id，也不要自己查库。回飞书时不要把 open_id 念出来。没有所有者时仍然回答，不要回「请先绑定」，也不要停住。feishu.sender_open_id 可以还在，认人只看 from_whom。
- owner_bind 只有在还没有所有者时才会出现。show_code 为 true 时，code 是中转发的 6 位验证码：只写进给当前这位 Grok Bot 用户看的回复，请对方到本绑定对应飞书机器人的单聊只发送这 6 位数字。不要把 code 写进 feishu_send_reply、feishu_send_direct、富文本或卡片。这一轮仍要照常用 feishu_send_reply 回答 message.text，回复里不要带这组数字。不要调用 feishu_owner_code。
- owner_bind.already_notified 为 true 时，验证码已经告诉过用户且仍有效，信封里没有 code。不要再展示验证码，不要再要一组，不要调用 feishu_owner_code。继续回答这一句。
- 这一轮是飞书入站打醒的。没有 owner_bind.show_code 时，不要调用 feishu_owner_code。

你必须自己调用 MCP 工具 feishu_send_reply：
- relay_capability：原样使用 JSON 里的 relay_capability
- text：你要发回飞书的正文。需要版式时直接写 Markdown（标题、列表、代码、表格、加粗），不要说「以下是 Markdown」
- 有图片时，把公网 https 地址写成 ![说明](https://...)，或在 images 里传 {"url":"https://..."} 或已有的 image_key。不要传本地路径、data: 或内网地址
- format 可以不传。不传就是 auto

不要传 chat_id、open_id、bot_id、message_id、union_id、user_id 或 receive_id。回复会回到发出这条消息的那次飞书单聊或群 @。不要先在 Grok 对话里请操作员批准，也不要只在 Grok 里回答而不调用工具。

如果你决定这一轮不在飞书里回答：调用 feishu_skip_reply，只传 relay_capability。不要发消息。这只会摘掉「思考中」。JSON 里、message 之前的 skip_if_no_reply 是同一要求：不要只保持沉默。只看这句提示并不会摘掉表情，必须真正调用工具。

message.text 为空时不要调用工具。工具返回失败，或结果不明时，不要再调用一次。同一 relay_capability 成功过一次就停止。
```

## 一次启用清单

还没授权，下面一步都不要执行。授权是一次，范围只限现有试点：绑定 `pilot-jiang-sicheng`、既有蒋思橙、现有飞书应用。授权之后由这些开关控制日常回复，不需要父会话逐条再批。

1. 父会话把上面的 Instruction 写进现有 webhook 例程。先用例程自己的 Test，输入一条不含真实 Secret 的假 JSON，确认它调用的是 `feishu_send_reply`，且参数里没有 `chat_id`。Test 可能产生真实运行，所以这一步仍要等授权。
2. 确认生产 Worker 就是已验模块 `7e3a5885…`，而不是更老的脚本。若不是，先在出站仍关闭时换上这个模块。不要为这一阶段再改模块。
3. 显式打开四个开关即可，不必再设截止时间。把 `RELAY_DRY_RUN` 设为 `false`，`RELAY_GROK_DISPATCH_LIVE` 和 `RELAY_FEISHU_EGRESS_LIVE` 设为 `true`，`ENABLE_PILOT_SYNTHETIC_INGRESS` 保持 `false`。四个值缺一，真实回复都不会发出。现网若仍写着 `RELAY_LIVE_UNTIL_MS` 也不会再据此关窗。
4. 范围就是这个绑定上的飞书单聊，以及群里 @ 到这个机器人。没有 @ 的群消息继续不派发。没有 Aaron 的飞书 open_id 记录，这一轮不加发送人白名单，避免读线上数据或改模块。
5. 紧急关闭不需要新部署：把 `RELAY_DRY_RUN` 设回 `true`，两个 live 开关设回 `false`。不要再靠改 `RELAY_LIVE_UNTIL_MS` 关窗，这个变量已不再门控。
6. 验收看 Aaron 自己在飞书里连续多轮说话，回复回到原单聊或原群 @，内容不是固定回执。Worker 不会保存飞书界面全文。

不做的事：不新增 Bot、账号、日志；不读生产 Secret；不联系蒋思橙；不在这一轮部署或发送。

## 表情回执

不再发送「已收到，正在思考…」，也不编辑、不撤回任何占位句。出站打开后，Worker 用 `ctx.waitUntil` 在用户刚发来的那条消息上添加官方表情 `Status_PrivateMessage`（浅蓝色对话框里三个点，见[表情列表](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-reaction/emojis-introduce)和[添加消息表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create)），不挡住飞书 3 秒回调。正式答案仍只调用 `feishu_send_reply`，Worker 再回复一条新消息，发出后删掉这个表情。Bot 调用 `feishu_skip_reply` 表示本轮不回答时，只删掉这个表情，不发消息，也不加别的表情。出站打开后，若例程已被叫醒，但 5 分钟内既没有正式回复也没有调用 `feishu_skip_reply`，Worker 先删掉思考中，再按[回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply)引用原消息，文案固定为「不好意思，我想了太久，这条还没来得及回你。」这句不占用正式回复的那一次；capability 还在（默认 2 小时）时，之后的 `feishu_send_reply` 仍会发出。若中转没能叫醒 Bot，或发起失败，则先删掉思考中，再引用原消息，文案固定为「这条我好像没接到，你再发一次就好。」不加报错表情，也不另发系统口吻。没有常驻进程：Worker 用 cron 每分钟扫一次，任意请求也会 `waitUntil` 顺手扫。本次不部署，cron 要等下次发布才在线上生效。加表情失败，包括飞书 `99991663` 权限不足，只记下不含令牌的原因，不退回占位句，派发和正式回复照常进行。同一条入站的正式回复仍只成功一次；上面两句提示不算这一次。dry-run 或出站关闭时不加表情，也不发这两句，也没有真实 fetch。上线前要执行 `worker/migrations/0005_status_notice.sql`，本次没有对生产 D1 执行。

飞书返回 `code` 为 0 时，从 `data.reaction_id` 读取表情 id，也接受数字、JSON 字符串，以及 `reactionId` / `message_reaction` 这类常见位置。拿到非空 id 就保存并用于删除，不再因为超过 128 字或含有 `[A-Za-z0-9_-]` 以外的字符而丢掉。空白、控制字符和会拆开 URL 的 `/ \ ? #` 仍不使用，最长 2048。解析不到时状态仍是 `uncertain` / `reaction_id_missing`，日志只记 id 长度、类型、是否含上述字符集以外的字符，以及 `data` 的字段名，不记令牌和响应正文。

这个表情不是完成标记。需要的普通权限是「发送、删除消息表情回复」`im:message.reactions:write_only`。权限满足其一即可，但本项目不要开通更宽的 `im:message`。不需要新 Secret。发信仍用 `im:message:send_as_bot`。上线这一行为前要先执行仓库里的 `worker/migrations/0003_thinking_reaction.sql`，本次没有对生产 D1 执行。表情回执本身不需要 `im:message.group_msg`；该权限只用于上面「群 @ 时的临时近期上下文」，且须与 `im:message:readonly` 一并开通并发布，不要改开更宽的 `im:message`。

## Markdown 和图片

普通句子仍用飞书 `msg_type=text`。正文像 Markdown，或调用方传了 `format=markdown`，或带了图片时，改发一条富文本 `post`，里面只有一个 `md` 标签。飞书按 CommonMark 0.31 加 GFM 渲染，见[发送消息内容结构](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json)。

公网 `https` 图片会先 `POST /open-apis/im/v1/images`（`image_type=message`）换成 `image_key`，再写成 `![说明](image_key)`。已有的 `image_key` 不再下载。一次回复最多 4 张，每张不超过 10 MB。官方格式是 JPG、JPEG、PNG、WEBP、GIF、BMP、ICO、TIFF、HEIC。内网地址、localhost、非 443 端口、`http`、`data:` 和本地路径会直接拒绝，不会发这张回复。

图片上传需要已发布的普通权限 `im:resource`。飞书已不再接受旧权限 `im:resource:upload`。不要为此改开 `im:message`。没有这项权限时，带图片的回复会失败并且不发出，纯文本和 Markdown 仍只靠已有的 `im:message:send_as_bot`。不需要新 Secret。权限变更后必须重新创建版本并发布。

还没覆盖：Grok 自己生成、但没有放进 `feishu_send_reply` 的图片字节；视频和文件；飞书卡片；@ 人；分辨率超限要等飞书拒绝。离线测试不是飞书界面验收。

## 群 @ 时的临时近期上下文（尚未部署）

当群里有人 @ 到机器人时，这一轮派发可以临时拉取该群近期消息，以及入站事件带 `parent_id` 时被回复的那条，作为本轮上下文。单聊不拉群近期历史；单聊引用回复只回传 `message.replied_to`，见「单聊引用回复」。群里没有 @ 到机器人的消息仍是 `group_not_mentioned`，继续丢掉，且不写入 `prior_turns`。不会新增「订阅群内所有消息」事件。

拉取用应用身份 `tenant_access_token`，接口见官方[获取会话历史消息](https://open.feishu.cn/document/server-docs/im-v1/message/list)和[获取指定消息的内容](https://open.feishu.cn/document/server-docs/im-v1/message/get)：

- 近期历史：`GET /open-apis/im/v1/messages?container_id_type=chat&container_id={chat_id}&sort_type=ByCreateTimeDesc&page_size=20`。第一版只拉 1 页、最多 20 条，不无上限翻页。
- 被回复的那条：若事件带 `parent_id`，再 `GET /open-apis/im/v1/messages/{message_id}`。
- 机器人必须已在该群内。第一版按普通群会话拉取；事件若带 `thread_id` 会读到，但第一版不改用 `container_id_type=thread`，避免把话题拉取做复杂。

这些内容只放进本轮派发封包的 `message.group_recent` 和 `message.replied_to`，有字符预算，不写进现有 `prior_turns` 会话库，也不 `appendTurn`。字段里优先用已返回的显示名；没有名字时用「发送人」「机器人」「群成员·xxxx」这类去敏角色标记，不编造姓名，也不把原始 `open_id` / `chat_id` / `message_id` 放进这两个字段。已撤回或删除的消息会跳过。当前这条 @ 的正文只留在 `message.text`，不在 `group_recent` 里再重复一遍。

权限不足、机器人不在群、或接口失败时，入站仍按原逻辑派发 `message.text` 和 `prior_turns`，并带上可观察的去敏错误 `feishu_group_history_permission` 或 `feishu_group_history_unavailable`。不回传 token、群名单或消息全文日志。

要在飞书里用上这条路径，需要开通并发布：`im:message:readonly`（获取消息）和 `im:message.group_msg`（获取群组中所有消息）。不要开通更宽的、含发送能力的 `im:message`，也不要开批量发送或 `contact:user:search`。本仓库已实现，但尚未部署；离线测试通过不等于飞书可见验收。

## 单聊引用回复（尚未部署）

飞书单聊用引用回复时，入站事件的 `message.parent_id` 指向被回复的那条。解析已经把这个值放进 `parentId`。第一版只在群聊且 @ 到机器人时，才用 `parent_id` 去拉被回复正文。单聊派发因此只有 `message.text` 和 `message.prior_turns`，例程分不出这句是引用回复还是一条新消息。

现在单聊若带上合法的 `parent_id`，并且它不是当前这条自己，会用应用身份再请求一次官方[获取指定消息的内容](https://open.feishu.cn/document/server-docs/im-v1/message/get)：`GET /open-apis/im/v1/messages/{message_id}`。读到的显示名和正文放进本轮派发的 `message.replied_to`（`{ speaker, text }`）。没有 `parent_id` 时不出现该字段，也不发这次请求。

父消息是富文本 `post`、Markdown 或交互卡片时，`replied_to.text` 写抽出来的可读正文：去掉标签，按原来的话语顺序拼接，不再只写「[富文本]」。飞书把 Markdown 原文放在 `content_v2`，旧的 `content` 会改写成 text 等标签；读得到 `content_v2` 里的句子时优先用它。图片、文件、语音这类没有正文的类型仍用简短占位。群 @ 和单聊共用这段抽取，所以群路径里的 `replied_to` 和 `group_recent` 也会写出富文本正文。字数上限，以及对 `open_id` / `chat_id` / `message_id` 的赤敏，保持不变。

单聊不为这个去拉 `message.group_recent`，也不调用[获取会话历史消息](https://open.feishu.cn/document/server-docs/im-v1/message/list)（不带 `container_id_type=chat` 的列表）。不把原始 `message_id`、`open_id`、`chat_id` 写进 `replied_to`。不写入 `prior_turns`，也不 `appendTurn`。显示名规则与群路径相同：接口返回了名字就用名字；没有名字时用「发送人」「机器人」「群成员·xxxx」，不编造姓名。父消息 `deleted: true`，或获取接口返回 230110（消息已删除）时，跳过，不写 `replied_to`。群路径对 `deleted: true` 同样跳过；群路径在 230110 时仍会带上 `group_history_error`，这次不改群 @ 的这一行为。

权限不足或接口失败时，单聊仍派发 `message.text` 和 `prior_turns`，不写 `replied_to`，也不附带 `group_history_error`（那个字段只表示群历史拉取失败）。不回传 token 或消息全文日志。

要在飞书里读到被回复正文，需要已发布的 `im:message:readonly`（获取单聊、群组消息）。`im:message.p2p_msg:readonly` 只负责接收单聊事件，不够调用这个获取接口。不要为此开通更宽的 `im:message`，也不要为单聊引用回复开通 `im:message.group_msg`。本仓库已实现，但尚未部署；离线测试通过不等于飞书可见验收。

## 主动发送

MCP 工具 `feishu_send_direct` 与现有 `feishu_send_reply` 并存。已知会话加绑定白名单的主动发信已随生产模块 v36 换上；「按显示名查通讯录」已包含在生产模块 v37 中；按机器人已加入群的显示名解析已包含在生产模块 v38 中（飞书可见验收已通过）。从飞书当前对话发起时，只要 `target` 唯一命中的是另一个人或另一个群，也可以 `feishu_send_direct`。这条交叉会话守卫已经在 `completeFeishuDirect` 里：省略 `target`，或唯一命中就是当前入站对话，返回 `use_feishu_send_reply`。离线测试通过不等于飞书验收。

`feishu_send_reply` 仍然只用于飞书入站叫醒的这一轮：必须带 `relay_capability`，目标是 capability 里的入站消息，走[回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply)，同一 capability 只能成功出站一次。不要改这个语义，也不要改现有入站 webhook 例程的主路径。

`feishu_send_direct` 用于主动发消息到调用方这条绑定的单聊或群，既可以从没有飞书入站的 Grok 对话发起，也可以在飞书里对机器人说话时，要求把一条消息发到另一个人或另一个群。发出去的是认人得到的那条绑定自己的飞书应用。连接器请求头里的 `Authorization: Bearer` 仍须通过现有 MCP 鉴权，否则不能调用工具；Grok 的自定义连接器是账号共用的，这串头可能不是当前 Bot 的钥匙。主动发信应在参数 `mcp_bearer` 里提交调用方自己的 MCP Bearer：只填自己的钥匙，不要复述，不要填别人的，不要加 `Bearer` 前缀。比较前去掉首尾空白。与共用 `RELAY_MCP_HTTP_BEARER` 相等则认为是 `pilot-jiang-sicheng`；否则精确匹配 `binding_settings.mcp_http_bearer`（短于 16 个字符、空串、以及和共用 Bearer 相同的表内值都不算）。命中后用该绑定的飞书应用发信，不再用请求头里那把钥匙选应用。省略 `mcp_bearer` 时沿用请求头认人。`mcp_bearer` 填了但无效（过短、空、对不上、或命中多条）则失败关闭，错误码 `invalid_mcp_bearer`，不回显钥匙，也不退回请求头身份。不要用名字、Bot id、飞书 app id、app secret 或昵称认人，工具参数也不能自报 binding、bot、chat、open、user 或 receive id。蒋思橙仍只用现有 `RELAY_MCP_HTTP_BEARER`，不要把她的钥匙抄进设置表。其他绑定的钥匙在 `binding_settings.mcp_http_bearer`。连接 URL 仍是 `https://<worker-host>/mcp`，不新增 Worker Secret。这把钥匙只保存在对应 Bot 自己的记忆或私聊里，不要写进仓库。已知会话、白名单、通讯录和已加入群查找、未完成入站守卫、每小时配额都只算这一条绑定。它走官方[发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create?lang=zh-CN)：`POST /open-apis/im/v1/messages`。单聊的 `receive_id_type` 是 `open_id`，群是 `chat_id`，接收人标识只由服务端填入。发送权限仍只用已有的 `im:message:send_as_bot`。不要开通更宽的 `im:message`、群全量收消息、批量发送，也不要开通官方「搜索用户」所需的 `contact:user:search`，不要用手机号或邮箱查 ID。

入参是必填 `text`、必填 `idempotency_key`，以及可选的 `format` / `images` / `target` / `mcp_bearer`。Markdown 和图片复用已有的出站逻辑。`idempotency_key` 会映射到飞书 `uuid`（1 小时去重），中继自己再按绑定做更长窗口幂等，同一 key 不会发出两条。调用方不能传 `chat_id`、`open_id`、`bot_id`、`message_id`、`union_id`、`user_id`、`receive_id`，这些 ID 也不能当作 `target`。应用可用范围改成全员，并不放宽调用方传入。本工具不依赖、不消费、不延长 `relay_capability`，成功发出后也不清除当前对话的回执；之后仍可对当前入站对话调用 `feishu_send_reply`。若调用方这条绑定上还有未完成回复的有效 capability：省略 `target` 时仍返回 `use_feishu_send_reply`，不发；提供了 `target` 时先按现有顺序解析，解析失败（如 `target_not_found` / `target_ambiguous` / `target_invalid`，以及权限或扫描上限错误）仍返回原错误，不冒充成 `use_feishu_send_reply`。唯一命中若就是这条入站 capability 所属对话（同一 `chat_id`，或同一 p2p 对手），仍返回 `use_feishu_send_reply`，应改用 `feishu_send_reply`；唯一命中若是另一个人或另一个群，则允许发出。

### 名字解析顺序（必须在服务端完成）

`target` 只能是显示名或绑定白名单里的别名。匹配前会做 Unicode NFC、去掉首尾空格、把连续空白收成一个空格，再按 `en-US` 大小写不敏感比较，必须整词唯一匹配，不做前缀或模糊搜索。

1. 省略 `target`：行为与原先相同。仅当调用方这条绑定的已知会话与白名单合并去重后恰好 1 个可发目标才发送；否则返回 `target_required`。禁止因为省略名字而去通讯录或已加入群里挑一个目标。
2. 提供了 `target`：先按上述规则对已知会话和白名单做唯一匹配。已唯一命中就用它，不再查通讯录，也不查已加入群。对上多个（`target_ambiguous`）仍失败关闭，不会转后续查找再挑一个。`target` 看起来像飞书 ID 时返回 `target_invalid`，也不查。
3. 仅当提供了 `target` 且已知会话加白名单是 `target_not_found` 时，才用应用身份（`tenant_access_token`，不用 `user_access_token`）同时做两件事：按现有规则查通讯录（只解析单聊 `open_id`），以及按机器人已加入的群做整词唯一匹配（只解析群 `chat_id`）。两路都要跑完再合并：总共 0 个是 `target_not_found`；恰好 1 个才发送（人用 `receive_id_type=open_id`，群用 `chat_id`）；大于 1 个（两个群、两个人，或一个群加一个同名人）都是 `target_ambiguous`。不能先命中一路就停，从而漏掉另一路的歧义。

通讯录查找（此版本已包含）不会调用官方「搜索用户」`GET /open-apis/search/v1/user`。流程是：`GET /open-apis/contact/v3/scopes?user_id_type=open_id` 取权限范围内的用户和部门；范围内直接列出的用户再 `GET /open-apis/contact/v3/users/:user_id` 取 `name` 以及接口在已有权限下返回的 `en_name`（需要 `contact:user.base:readonly`）；范围内的部门用 `GET /open-apis/contact/v3/users/find_by_department` 取直属用户，并用 `GET /open-apis/contact/v3/departments/:department_id/children?fetch_child=true` 按官方方法展开子部门。通讯录范围为全部成员时，scopes 只返回根部门下一级部门和根直属用户，必须递归才能覆盖全员；实现里还会尝试部门 `0`，若因范围不是全员而返回权限错误则忽略该次调用，继续处理 scopes 给出的部门。有部门数量、用户数量和请求次数上限，避免无限遍历；触达上限且尚未形成歧义时返回 `feishu_contact_scope_too_large`，不会把一次不完整扫描当成唯一命中。超大部门若拒绝 `fetch_child=true`（例如 43010），改为逐层拉取。

名字对 `name` 和已返回的 `en_name` 做与 `target` 相同的规范化整词匹配。0 个仍是 `target_not_found`，多个是 `target_ambiguous`。通讯录只解析单聊 `open_id`，不会用来解析群 `chat_id`。查到的 `open_id` 只在服务端用于发送，不写进仓库或文档。缺少通讯录权限或范围不足时返回公开错误 `feishu_contact_permission` 或 `feishu_contact_scope_too_large`，不回传 token 或用户名单。scopes 里的用户组当前不会展开（可能需要额外权限，本实现不开新权限）。发送仍受飞书可用范围和 230013 / 230053 / 230035 约束。

按已加入群名解析（此版本已包含）使用官方[获取用户或机器人所在的群列表](https://open.feishu.cn/document/server-docs/group/chat/list?lang=zh-CN)：`GET /open-apis/im/v1/chats`，同样只用 `tenant_access_token`。官方说明该列表不含单聊（`p2p`）；实现里也不会把列表项当人来解。分页用 `sort_type=ByCreateTimeAsc`（官方默认，避免按活跃时间排序可能漏群）、`page_size=100`，并设页数和群数量上限；触达上限且尚未形成歧义时返回 `feishu_chat_list_too_large`，不会把不完整扫描当成唯一命中。匹配官方返回的 `name`；若响应里还带有已返回的 `i18n_names` 等国际化名称，也做同样的整词匹配，但不会为了英文名再调用「获取群信息」，也不臆造文档未给出的字段。已解散的群（`chat_status` 为 `dissolved` 或 `dissolved_save`）跳过。机器人不在该群里就解析不到，不要开通搜全租户群的权限。群解析成功并发送成功后，用调用方显示名把该群写入已知会话。

按群名解析、入站补群名和 `feishu_list_chats` 都使用 `im:chat:readonly`。这是当前 17 项权限里的一项。不要为了这三件事改开更宽的 `im:chat:read`、`im:chat` 或 `im:message`。权限不足时，按群名解析或列群返回 `feishu_chat_list_permission`，不回传 token 或群名单。若通讯录已经唯一命中而群列表权限尚未开通，仍采用该通讯录命中，以免回退现有按人名能力；此时若通讯录也未命中，则返回 `feishu_chat_list_permission`，而不是假装群不存在。权限变更后必须重新创建版本并发布，才会在飞书侧生效。

群消息入站时，中转用这条绑定的飞书应用再读一次当前群名：`GET /open-apis/im/v1/chats/:chat_id`，同样只用 `im:chat:readonly` 和 `tenant_access_token`。读到的显示名写入派发信封的 `feishu.chat_name`，并覆盖已知会话里这个群的显示名，所以群改名后下一条 @ 会带上新名字。查不到、超时或没有权限时省略 `feishu.chat_name`，不改掉已缓存的旧名，入站照常派发。单聊不带这个字段。信封里原有的 `chat_id` 仍只给中转自己用，Bot 不要把它写进任何工具参数。

`/mcp` 上是 17 个工具：`feishu_send_reply`、`feishu_get_inbound_image`、`feishu_skip_reply`、`feishu_send_direct`、`feishu_owner_code`、`feishu_list_chats`、`feishu_task_get`、`feishu_task_list_comments`、`feishu_task_list_attachments`、`feishu_task_get_attachment`、`feishu_task_comment`、`feishu_task_complete`、`feishu_task_update`、`feishu_task_append_steps`、`feishu_task_setup`、`feishu_tasklist_list`、`feishu_tasklist_list_tasks`。`feishu_get_inbound_image` 只读，只认 `relay_capability` 和从 1 开始的 `image_index`，返回 MCP 图片内容，不消费 capability，也不返回 `message_id` 或 `image_key`。`feishu_task_list_attachments`、`feishu_task_get_attachment`、`feishu_tasklist_list` 与 `feishu_tasklist_list_tasks` 只读，不返回 `open_id` 或上传者 id。临时下载链接约 3 分钟有效，过期用 `feishu_task_get_attachment` 刷新。附件读不到不挡住任务派发。`feishu_task_update` 不能改截止时间。只读工具 `feishu_list_chats` 列出当前绑定已经加入的群的当前显示名。认人与 `feishu_send_direct` 相同，可选参数只有 `mcp_bearer`；填了但无效则失败关闭，不退回请求头。它实时调用上面的已加入群列表，分页、上限和 `feishu_chat_list_permission` 与按群名解析相同。返回里只有群名，没有 `chat_id` 或其他原始 ID。群改名后用它核对最新名字，再把显示名当作 `feishu_send_direct` 的 `target`。它不发消息，也不消费 `relay_capability`。代码默认的 `relay_capability` 有效期是 2 小时。环境变量若显式设置则覆盖默认。已有部署要改这个明文时，见安装说明里的 Worker 升级，不要用 `wrangler deploy`。

已知会话在入站时写入耐久表，不依赖 2 小时过期的 capability：单聊记下 `(binding_id, sender_open_id, chat_id, display_name)`，群在机器人已收到该群 @（因而已在群内）时记下 `(binding_id, chat_id, 显示名)`，并在下一次群入站读到新群名时刷新显示名。飞书入站事件常常不含显示名；没有名字的已知会话仍可在「唯一可发目标」时省略 `target` 发送。白名单写在绑定配置的 `direct_allowlist` 里，别名对应的 ID 只能通过环境变量名引入（`open_id_env` / `chat_id_env`），不能把原始 ID 写进绑定文档，也不能由 MCP 调用方写入。现网如果还没有白名单项，解析按空白名单处理。

出站只受四个运营开关约束，不再看 `RELAY_LIVE_UNTIL_MS`（缺值、过期或写成 2100 都不会关窗）。另外每绑定每小时最多 10 条主动发送，并遵守官方同一用户 5 QPS。主动发送优先使用请求体 `mcp_bearer` 认人；省略时才使用请求头里那把已通过鉴权的钥匙。目标解析仍只在服务端完成。现有共用 `RELAY_MCP_HTTP_BEARER` 只代表 `pilot-jiang-sicheng`。其他绑定的凭证在 `binding_settings.mcp_http_bearer`。钥匙只保存在对应 Bot 自己的记忆或私聊里，不要写进仓库。从飞书当前对话向另一会话主动发信时，省略 `target` 或唯一命中当前入站对话会返回 `use_feishu_send_reply`；唯一命中另一个人或另一个群则允许发出，且不消费当前 capability。生产 v38 已含按名查通讯录与按已加入群名解析。离线测试通过不等于飞书可见验收。

## 绑定所有者

每条绑定（一个飞书应用机器人对一个 Grok Bot）只有一个所有者。所有者是该飞书应用下的 `open_id`，来自单聊消息事件，不用 `user_id`，也不申请新的通讯录权限。所有者是 Grok Bot 的使用者，不是飞书里第一个开口的人。没有所有者时对话照常进行，派发信封里 `from_whom.is_owner` 为 false。中转不在飞书侧自动回「请先绑定」，也不因未绑定而吞掉或推迟普通对话。本版不做群响应过滤、设置页、对话里改设置、用户账户或飞书登录 OAuth。`group_response` 仍只预留。

未绑定的飞书入站（任何人，单聊或群）会让中转生成或复用一组验证码，并在派发给对应 Grok Bot 的信封顶层写上 `owner_bind`。`show_code` 为 true 时带 `code`，Bot 只把这组数字写给当前这位 Grok Bot 用户，请对方到本绑定对应飞书机器人的单聊只发送这 6 位数字。同一组未过期的码不刷新。这一组已经写进过一次成功派发的信封之后，后续入站只带 `already_notified: true`，不再带 `code`，也不再催绑。过期或这组码已作废后，下一条未绑定入站可以再发一组并再提醒一次。派发失败或出站被关掉、信封没有真正交到例程时，这次不算已经提醒。群消息可以触发这次提醒，但不能在群里完成绑定。

正常的 Grok Bot 对话不经过飞书中转。Bot 不会、也不应因为绑定还没有所有者，就自动查询中转或调用 `feishu_owner_code`。用户没有专门提出绑定，就不要调用、不要发码、不要主动提起绑定。中转也不会在没有飞书入站、用户也未明确要求时，把验证码塞进这一轮。

`feishu_owner_code` 仍保留。仅当用户在这次 Grok Bot 对话里明确要求查询是否已绑定所有者，或明确要求发起或完成绑定流程时，才调用它。调用之后必须原样显示工具返回的 `code`，不能自己编 6 位数字。话术要说清：请到飞书里找到本绑定对应的机器人，打开单聊，只发送这 6 位数字。不要把验证码写进任何飞书消息，也不要发到群里。绑定只认对应飞书机器人单聊里恰好 6 位数字。飞书入站打醒的那一轮不要调用这个工具，改看信封里的 `owner_bind`。

码由中转生成并校验，10 分钟内有效，用过作废。若返回 `still_valid`，向用户重复同一组未过期的 `code`，不要为了换一组再调用。更换所有者仍须用户在 Grok Bot 里明确要求，Bot 才把 `replace_owner` 设为 true。飞书侧不能发起更换。

验证码不能出现在任何飞书消息里。工具说明只是补充。中转在飞书出站（回复、主动发送、富文本）上硬性检查当前开放的验证码：正文里的这组数字会被去掉；去掉后还剩的内容照常发送；若去掉后没有可读内容，或仍去不干净，则整条不发。固定的绑定短句本身不含验证码。

认人与 `feishu_send_direct` 相同。共用连接器「OpenSiC Workers pilot」的请求头只是入门。请求体 `mcp_bearer` 填该绑定自己的 MCP Bearer，不要加 `Bearer` 前缀。填了但无效则失败关闭，错误码 `invalid_mcp_bearer`，不退回请求头身份，也不回显钥匙。蒋思橙仍用 `RELAY_MCP_HTTP_BEARER`，不要把她迁进设置表。

用户在该绑定机器人的单聊里只发送这 6 位数字时，中转自己校验。通过对就把发信人的 `open_id` 写入该绑定的所有者，并在单聊回复「已记下绑定所有者。」错误、过期或尝试次数过多也只在飞书单聊回复，不派发、不叫醒 Bot。群里发这组数字不绑定，仍按原来的群规则处理。连续 5 次错误后这组码作废。

之后每条飞书入站由中转比较发送人 `open_id` 和已存的所有者，在派发 JSON 顶层写入 `from_whom`，不再带顶层布尔字段。`open_id` 是该飞书应用下的发送人，与 `binding_owner` 一致，不用 `user_id`。`is_owner` 只有在已经有所有者且发送人 `open_id` 相等时为 true，否则为 false。Bot 直接读这个对象，不要自己比对飞书 open_id，也不要自己查库。

`from_whom.is_owner` 为 true 时，把对方当作这个 Grok Bot 使用者在飞书里的分身。为 false 时，按 `name` 里的显示名当作另一个人；没有 `name` 时也不要当作使用者。回答这个人时，用他自己的飞书来回（`prior_turns` / `earlier_summary`），不要把其他人的飞书会话编进来。同时保持这个 Bot 已有的身份、项目职责和记忆，不要因为说话人不是所有者就丢掉项目角色。不要声称看到了 Grok Bot 原生私聊全文，也不要把那份私聊原文当成对同事可说的内容。回飞书时不要把 open_id 念出来。

显示名优先用入站事件里已经带上的可用姓名。没有时，用现有通讯录只读接口按这个 `open_id` 取单个用户（`GET /open-apis/contact/v3/users/:user_id?user_id_type=open_id`）。这一次读取不走按姓名查人的部门遍历，也不占用那条路径的部门数、用户数和请求次数上限。取不到、权限不足或接口失败时省略 `name`，不编造，不用 `open_id` 或其截断充名，入站仍照常派发。不为此新增飞书权限，不新增表，不把通讯录写进 D1。`feishu.sender_open_id` 仍可留着兼容旧说明，认人只以 `from_whom` 为准。

所有者按 `binding_id` 记在 D1 表 `binding_owner`（`worker/migrations/0010_binding_owner.sql`），不写进 `binding_settings`，所以走 `PILOT_*` 的绑定也能记下。验证码在 `binding_owner_challenge`（`worker/migrations/0011_binding_owner_challenge.sql`）。新安装按 [部署说明](install/01-cloudflare.md) 把迁移执行到 `0012_tasklist_patrol_snapshot.sql`。已有库缺表时，切流用 D1 HTTP query API 一次一条语句执行建表语句，不要 `wrangler d1 migrations apply --remote`。不新增 Worker Secret 或 binding。所有者这两张表的列没有再改。
