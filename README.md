# feishu-grokbot-bridge

把飞书里的一个企业自建机器人，接到一个已经存在的 Grok Bot 上。飞书里有人发来消息，这个 Grok Bot 用它自己的身份和记忆来回答，再把回复送回原来的飞书会话。

中转跑在 Cloudflare 上。一个中转可以挂多条绑定。一条绑定是一个飞书应用机器人，对一个既有 Grok Bot。该把哪条飞书消息送给哪个 Bot、再把回复送回哪个飞书机器人，由中转决定。

## 三部分

1. **Cloudflare 上的中转**，代码在 `worker/`。Worker 加 D1。飞书把事件 POST 到 `/feishu/<binding_id>/events`。Grok Bot 通过 `/mcp` 调用中转，把回复送回去。
2. **Grok Bot 上的配置**。在那个已经存在的 Bot 上建一条 webhook 例程，用来接收中转派发的消息；再在 Connect apps 里加一条自定义 MCP 连接器（类型 Remote HTTPS，地址是中转的 `/mcp`）。`connector/` 是配对字段的模板和校验，文件里写明它不是 Grok 或飞书的平台插件。本仓库不提供单独的连接器插件。
3. **飞书开放平台上的机器人**。手工创建企业自建应用，打开机器人，开通权限，填写事件地址，发布版本。这是一组配置步骤，仓库里没有对应的一段安装程序。

## 一条消息怎么走

1. 有人在飞书单聊里发消息，或在群里 @ 这个机器人。
2. 飞书把事件 POST 到中转的 `/feishu/<binding_id>/events`。
3. 中转按这条绑定，POST 到对应 Grok Bot 的 webhook 例程。
4. 例程把入站当成这次要完成的任务，用 MCP 工具 `feishu_send_reply` 把回复交回中转的 `/mcp`。这一轮不回答时，调用 `feishu_skip_reply`，中转只摘掉思考中的表情，不发消息。
5. 中转把回复发回原来的飞书会话。

群里没有 @ 机器人的消息不会叫醒例程。单聊不需要 @。多轮上下文按绑定、会话、线程根消息和发送人分开保存：最近若干轮放进 `message.prior_turns`，更早的压成 `message.earlier_summary`。不同的人、不同的群不共用同一段飞书历史。群里 @ 到机器人时，中转用这条绑定的飞书应用读取当前群名，写入派发信封的 `feishu.chat_name`，并刷新已知会话里的群显示名。群改名后，下一条 @ 会带上新名字。查不到、超时或没有权限时省略这个字段，保留已缓存的旧名，入站照常派发。单聊不带这个字段。

飞书任务走同一条 `/feishu/<binding_id>/events`。事件是 `task.task.update_user_access_v2`。本应用在该任务的负责人或关注人里时，中转派发 `event: "feishu.task"`。例程可以读详情、改标题和描述、改智能体状态和进度、完成或重新打开、发评论和回复，并列出附件、读取约 3 分钟有效的临时下载链接。附件结果不返回 `open_id` 或上传者 id。截止时间会写进任务正文；当前工具不能改截止时间。本应用自己刚写的评论不会再叫醒一轮。没有附件权限或读取失败时仍派发，附件栏写暂时无法读取。`feishu_send_reply` 会把正文写成这条任务的评论。发布应用并打开出站之后，调用一次 `feishu_task_setup`，完成智能体注册和任务订阅。

项目任务清单不另建「清单 ↔ 机器人」映射。每个已启用绑定用自己的 `tenant_access_token` 发现可见清单。人在飞书客户端把项目任务清单共享给这个机器人所在的项目群，并设为可编辑协作成员之后，整点巡检就能看到人与人之间的任务。Cloudflare Cron `0 * * * *` 全天每小时整点在纯代码层和 D1 表 `tasklist_patrol_snapshot` 比对。没有变化不推送，例程不跑。有变化时，同一小时、同一个机器人合并成一条 `event: "feishu.tasklist_patrol"`。第一次见到某份清单只建基线。机器人自己改过的字段会写回快照，下一轮不再报成差异。机器人已经是负责人的任务留给实时事件，巡检不再重复推送。缺清单权限时记日志并跳过。快照表是 `worker/migrations/0012_tasklist_patrol_snapshot.sql`。入站图片引用列是 `worker/migrations/0013_inbound_images.sql`。新安装按顺序执行到 `0013`；已有库在切流时用 D1 HTTP query API 补上，不要 `wrangler d1 migrations apply --remote`。另一条 Cron `* * * * *` 只做超时未回复的扫尾。

飞书用户发来纯图片或图文混排时，派发正文仍把图片写成 `[图片]`，同时带上 `message.image_count` 和取图提示。Grok Bot 用只读工具 `feishu_get_inbound_image`，传入这次的 `relay_capability` 和从 1 开始的 `image_index`，就能看到原图。这个工具不消费 `relay_capability`。引用或回复一条图片消息时，被回复消息里的图片排在本条图片之后。不要把 `message_id` 或 `image_key` 交给模型。

`/mcp` 上固定是这 17 个工具：`feishu_send_reply`、`feishu_get_inbound_image`、`feishu_skip_reply`、`feishu_send_direct`、`feishu_owner_code`、`feishu_list_chats`，以及 `feishu_task_get`、`feishu_task_list_comments`、`feishu_task_list_attachments`、`feishu_task_get_attachment`、`feishu_task_comment`、`feishu_task_complete`、`feishu_task_update`、`feishu_task_append_steps`、`feishu_task_setup`、`feishu_tasklist_list`、`feishu_tasklist_list_tasks`。参数和脱敏见 [webhook 例程说明](docs/install/02-grok-webhook-routine.md) 的工具表。`feishu_get_inbound_image` 只读，只认 `relay_capability` 和 `image_index`，返回 MCP 图片内容，不消费 capability。`feishu_list_chats` 只读，用 `mcp_bearer` 认当前绑定，只返回已加入群的显示名，不返回 `chat_id`。任务工具同样用 `mcp_bearer`。`feishu_task_get_attachment` 只认 `attachment_guid`。`feishu_tasklist_list_tasks` 认 `tasklist_guid`。`feishu_task_setup` 和 `feishu_tasklist_list` 不认任务 id。其余任务工具认 `task_guid`。它们不接收也不返回 `open_id`。临时下载链接约 3 分钟有效。长程任务的 `relay_capability` 默认 2 小时（`RELAY_CAPABILITY_TTL_MS=7200000`）。飞书应用按 [飞书机器人说明](docs/install/03-feishu-bot.md) 开通 17 项 tenant 权限。不要开通更宽的 `im:message`，不要勾选历史 v1 `task:task`，不要订阅 `task.task.update_tenant_v1`，也不要开通全租户任务特权。`im:chat:readonly` 同时用于入站补群名、按群名主动发消息，以及 `feishu_list_chats`。`task:attachment:read` 用于读取附件。`task:tasklist:read` 用于发现清单。自定义分组和自定义字段的 v2 权限名在飞书说明里单独列出；当前代码不调用那两组接口。

## 开始之前准备三样

- 一个已经在用的 Grok Bot。不要新建一个 Bot 来代替它，也不要把 xAI 的模型 API 当成这个 Bot 的消息接口。
- 一个 Cloudflare 账号，并在这个 Grok Bot 里接好 Cloudflare 连接器。账号里要已经有一个飞书能访问的域名。飞书事件地址和中转的公网源站用这个自定义域名，不用 `workers.dev`。
- 飞书开放平台上创建企业自建应用、开通机器人并发布版本的权限。管理员还没通过时，发布这一步会停住。

## 按这三份说明做

| 顺序 | 说明 | 谁来执行 |
| --- | --- | --- |
| 1 | [部署 Cloudflare 中转](docs/install/01-cloudflare.md) | Grok Bot。人先接好 Cloudflare 连接器 |
| 2 | [配置 webhook 例程](docs/install/02-grok-webhook-routine.md) | 同一个 Grok Bot，给自己建例程并添加自定义连接器 |
| 3 | [配置飞书机器人](docs/install/03-feishu-bot.md) | Grok Bot 用浏览器，或人自己按步骤点 |

第 1 份先把脚本和数据库建起来，开关保持关闭。第 2 份交出例程地址和两把不同的钥匙。第 3 份交出飞书应用的身份。然后回到第 1 份，把这些值登记成一条绑定，再回到第 3 份保存飞书的事件地址。真实收发要等用户明确说可以，才按第 1 份最后一节打开。

`binding_id` 在写入 D1 之前就选定。第 3 份用它拼事件地址，但飞书后台要等第 1 份登记成功、健康检查里这条绑定已是 `configured_unverified` 之后才保存该地址。

## 已有部署与既有 Bot

已经在跑的中转和已经接好的 Bot，不要从头再建一套，也不要按全新安装去覆盖。

| 要升级的部分 | 说明 |
| --- | --- |
| 线上 Worker 换代码 | [已有线上 Worker 升级](docs/install/01-cloudflare.md#已有线上-worker-升级)。必须 `POST .../versions?bindings_inherit=strict` 继承既有绑定，不要用 `wrangler deploy`。若现网明文 `RELAY_CAPABILITY_TTL_MS` 仍是 `900000`，同一次上传改成 `7200000`。同一节补 D1 `0012_tasklist_patrol_snapshot.sql` 与 `0013_inbound_images.sql`，并确认两条 Cron：`* * * * *` 与 `0 * * * *` |
| 既有 Grok Bot 的例程和连接器 | [已有 Bot 升级](docs/install/02-grok-webhook-routine.md#已有-bot-升级)。补上 `feishu.task`、`feishu.tasklist_patrol` 和任务工具说明。补上入站看图说明。中转多了工具之后，每个 Bot 都要刷新或重连自己的自定义 MCP 连接器，直到能看到 17 个工具 |
| 已发布的飞书应用 | [配置飞书机器人](docs/install/03-feishu-bot.md)。对照 17 项补齐，含 `task:comment:read`、`task:attachment:read`、`task:tasklist:read`，加上 `task.task.update_user_access_v2`。不要勾选历史 v1 `task:task`。改完权限必须重新创建版本并发布，然后调用 `feishu_task_setup`。让机器人旁观项目任务时，把清单共享给它所在的项目群并设为可编辑。登录开放平台只在用户自己的电脑、自己的浏览器里进行 |

密钥只出现在说明里的名字和存放位置。不要把密钥写进仓库。验收对照 [安装验收](docs/INSTALL_ACCEPTANCE_ZH.md) 的「当前安装与升级验收」。

## 目录

| 路径 | 对应哪一部分 |
| --- | --- |
| `worker/` | 中转的 Worker、D1 迁移和测试 |
| `docs/install/` | 上面三份安装说明 |
| `connector/` | 配对模板和离线校验。不是平台插件，也不会替你创建例程 |
| `docs/` 里其余文件 | 试点阶段的记录，见 [docs/history/README.md](docs/history/README.md)。新安装不要从那些文件起步 |

## 本地测试

```bash
cd worker
npm ci
npm test
```

测试不连接线上 Cloudflare，也不使用真实密钥。

## 许可证

本仓库使用 [MIT 许可证](LICENSE)。
