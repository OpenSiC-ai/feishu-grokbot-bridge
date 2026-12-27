# 配置 webhook 例程

这份给「要被中转叫醒的那一个既有 Grok Bot」按步骤执行。用户把本仓库和这份说明交给这个 Bot 即可。接上 Cloudflare 连接器、或添加下面的自定义 MCP 连接器，都不会创建例程。两件事要分开做。

官方说明：告诉 Bot 要 webhook 触发，保存并保持启用之后，例程的 Webhook 一节里有 POST 地址、钥匙，以及完整的 `Authorization: Bearer` 头。[Routine triggers](https://docs.grok.com/grok-bot/routine-triggers)

## 交接

开始前要有 [01-cloudflare.md](01-cloudflare.md) 第一次创建得到的公网源站，形如 `https://<自定义主机名>`。这是绑到本次 Worker 的自定义域名。不要把 `*.workers.dev` 填进 Server URL，也不要把它交给飞书。

这一份做完要交回去的值：

| 值 | 交给谁 | 放在哪里 |
| --- | --- | --- |
| 例程 webhook URL | 中转的绑定登记 | D1 列 `grok_webhook_url` |
| 例程 webhook Bearer | 同上 | D1 列 `grok_webhook_bearer` |
| 这条绑定的 MCP Bearer | 自定义连接器的请求头，以及绑定登记 | 连接器头 `Authorization`，D1 列 `mcp_http_bearer` |

两个 Bearer 不是同一个值。中转调用例程时用 webhook Bearer。这个 Bot 调用中转的 `/mcp` 时用 MCP Bearer。

不要把这三个值写进仓库、例程指令正文或给别人的消息。绑定登记见 Cloudflare 说明的「登记一条绑定」。飞书应用还没好也可以先做本份；登记进 D1 要等飞书说明也交出 App ID、密钥和 bot open_id。

## 1. 建一条 webhook 例程

在你自己身上新建一条例程。触发方式只有 webhook。不要加日程、Slack、邮件或其他触发。不要给这个 webhook 加过滤条件，中转每次 POST 的 JSON 都要能启动一次运行。

保存并保持启用。然后读回这一条的 Webhook 一节：

- POST 地址（桌面端字段名是 POST to）
- 钥匙（key）
- 头（完整的 `Authorization: Bearer ...`）

读不回来就停，请用户从这条例程的 Webhook 一节复制这三项，贴回你们的私聊。不要编一个 URL 或钥匙。不要向中转或飞书发测试事件。

中转派发时发送 `POST` 到这个 URL，头是 `Authorization: Bearer <webhook Bearer>`，`Content-Type: application/json`。HTTP 200 只表示例程接受了这次调用并开始运行，不表示飞书已经收到回复。

## 2. 例程指令

把下面这一段作为这条例程的指令，不要删掉其中的工具名。

```text
这次运行的输入是中转 POST 来的 JSON，这就是要完成的任务。字段 relay_capability 原样使用，不要改写。message.text 是要回答的飞书消息。message.prior_turns 是这个说话人最近的飞书来回，message.earlier_summary 是更早的摘要。用这些和你已有的身份、职责、记忆来回答。

在飞书里回答时，调用 MCP 工具 feishu_send_reply。只传 relay_capability 和 text。需要时可以传 format（auto、text、markdown）和 images（公网 https 图片）。不要传 chat_id、open_id、bot_id、message_id、union_id、user_id 或 receive_id。

message.image_count 存在时，这条入站（或它引用的上一条）含图片。message.text 里的 [图片] 只是占位。要看见画面，按 1 到 image_count 调用只读工具 feishu_get_inbound_image，传入这次的 relay_capability 和 image_index。不要传 message_id 或 image_key。这个工具不消费 relay_capability，同一轮可以看多张。看完后仍用 feishu_send_reply 回复；本轮不回答时仍调用 feishu_skip_reply。没有 image_count 就不要调用取图工具。

这一轮不在飞书回答时，调用 feishu_skip_reply，只传 relay_capability。这样中转会摘掉对方那条消息上的思考中表情，并且不发飞书消息。不要只保持沉默。JSON 里的 skip_if_no_reply 说的是同一件事。

from_whom.is_owner 为 true 时，把对方当作这个 Grok Bot 的使用者在飞书里的分身。为 false 时按 from_whom.name 当作另一个人；没有名字时也不要当作使用者。只使用这个说话人自己的 prior_turns 和 earlier_summary。不要声称看过这个 Bot 的原生私聊全文，也不要在飞书里念出 open_id。

owner_bind.show_code 为 true 时，把 owner_bind.code 只告诉当前这位 Grok Bot 用户，请对方到本绑定对应的飞书机器人单聊里只发送这 6 位数字。不要把验证码写进 feishu_send_reply、feishu_send_direct 或其他飞书消息。owner_bind.already_notified 为 true 时不要再展示验证码，也不要调用 feishu_owner_code。飞书入站打醒的这一轮不要调用 feishu_owner_code。

只有用户在这次 Grok Bot 对话里明确要求查询是否已绑定所有者，或明确要求发起、完成或更换绑定时，才调用 feishu_owner_code。更换时才把 replace_owner 设为 true。调用时在 mcp_bearer 里填这条绑定自己的 MCP Bearer，不要加 Bearer 前缀，不要在对话里复述这把钥匙。

要把消息发给另一个人或另一个群时，用 feishu_send_direct，并同样带上 mcp_bearer。target 只能是显示名。当前这场飞书对话必须用 feishu_send_reply，不要用 feishu_send_direct 代替。

群消息入站时，中转会用这条绑定的飞书应用查询当前群名，写入 feishu.chat_name，并刷新已知会话里的群显示名。群改名后，下一条 @ 会带上新名字。没有 feishu.chat_name 就不要猜群名。查不到、超时或没有权限时，中转省略这个字段，保留已缓存的旧名，并继续派发。不要因此停住。单聊没有这个字段。

要查看当前绑定已经加入哪些群，或核对改名后的群名，调用只读工具 feishu_list_chats，并带上 mcp_bearer。认人与 feishu_send_direct 相同：只填自己的钥匙，不要加 Bearer 前缀。填了但不对会失败，不会改用请求头。它只返回已加入群的显示名，不返回 chat_id。不要向它要 chat_id，也不要把 chat_id 写进任何工具。

信封 event 为 feishu.task 时，这是一条飞书任务的实时推送，不是聊天消息。只有本应用是该任务的负责人或关注人时才会收到。message.text 里有标题、描述、状态、开始与截止时间、最新评论和附件。feishu.task_guid 是任务 GUID。附件段列出文件名、大小、attachment_guid 和当前临时下载链接。临时链接约 3 分钟有效，最多下载约 3 次。过期或打不开时，调用 feishu_task_get_attachment，只传 attachment_guid 和 mcp_bearer，换一条新链接。附件栏写着暂时无法读取时，任务已经派发，不要停住；可以再调 feishu_task_list_attachments。两个附件工具不返回 open_id 或上传者 id。用 feishu_send_reply 把回复写成该任务的评论，只传 relay_capability 和 text。本轮不评论时仍调用 feishu_skip_reply，只传 relay_capability。不要把 task_guid、attachment_guid、open_id 或 chat_id 写进 feishu_send_reply 来代替这枚 capability。要改标题、描述、智能体状态或进度，用 feishu_task_update。要完成或重新打开，用 feishu_task_complete。当前工具不能改截止时间；截止时间只能读。

信封 event 为 feishu.tasklist_patrol 时，这是同一小时里该机器人能看见的任务清单的差异，不是整张清单，也不是单条任务唤醒。没有变化时不会收到这条信封。tasklists 里每项有 tasklist_guid、name 和 changes。每条变化有 task_guid、summary 和 change_types（新增、内容更新、新评论、新附件、已完成、已移出清单）。内容更新包含标题、描述或截止时间变了。不要用 feishu_send_reply 回复这条巡检。信息完整、看不出问题：只调用 feishu_skip_reply，只传 relay_capability。这就是静默记录，不要发评论，不要改描述，不要逐条点名。任务明显缺标题、缺描述，或变更看起来有问题、信息对不上：只对那一条变化里的 task_guid 调用 feishu_task_comment 补一句事实，或用 feishu_task_update 补 description。带 mcp_bearer。只补缺失的内容，不要复述巡检原文，不要对没有出现在 changes 里的任务发言。缺截止时间时只能在评论里请人补上，工具写不了截止时间。同一小时只有这一份合并差异，处理完就停，避免多余打扰。

需要读任务、列评论、列出或刷新附件、另发评论、完成或重开、改标题或描述、追加执行步骤时，用 feishu_task_get、feishu_task_list_comments、feishu_task_list_attachments、feishu_task_get_attachment、feishu_task_comment、feishu_task_complete、feishu_task_update、feishu_task_append_steps。这些工具都带 mcp_bearer，不传 open_id。要查看当前应用能看到的任务清单，用 feishu_tasklist_list；要看某一清单里的任务摘要，用 feishu_tasklist_list_tasks，传 tasklist_guid。两个都只读，带 mcp_bearer，不返回 open_id。可选 page_size（1 到 50，省略为 20）和 page_token。completed 省略则不过滤，false 只看未完成，true 只看已完成。列出附件传 task_guid，可选 page_size（1 到 50，省略为 20）。刷新某一个附件的临时下载链接时只传 attachment_guid，不要传 task_guid。两个附件工具只读，不返回 open_id 或上传者 id。应用发布、补齐任务权限并且出站已经打开之后，调用一次 feishu_task_setup 完成智能体注册和任务订阅。重复调用是安全的。出站还关着时这一步会失败。
```

工具不存在时，先做第 3 步再保存例程。不要在工具还没接上时宣称这条例程已经能回飞书。

## 3. 添加自定义 MCP 连接器

这是 Grok Bot 自带的自定义连接器，不是本仓库要安装的插件。本仓库没有可以提交到 Grok 或飞书市场的插件。

先生成这条绑定的 MCP Bearer：至少 16 个字符，不要含控制字符。只放在这个 Bot 自己的记忆里。不要写进例程指令、仓库或群聊。

桌面上由人来加时：打开 Connect apps，底部选 Add a custom connector。名称自定，例如「飞书中转」。类型选 Remote HTTPS。Server URL 填 `https://<源站主机>/mcp`。HTTP headers 加一条，名字 `Authorization`，值是 `Bearer <这条绑定的 MCP Bearer>`（Bearer 和钥匙之间有一个空格）。不要填 OAuth Client ID。保存选 Add plugin。

Bot 自己添加时：按官方方式添加一个不在目录里的远程 MCP，URL 和请求头与上面相同。[Use the computer and apps](https://docs.grok.com/grok-bot/computer-and-apps)，传输和 Bearer 头见 [MCP support](https://docs.grok.com/grok-bot/mcp)。团队策略拒绝这个 URL 时，停下来把拒绝原因告诉用户，不要改成命令行方式去绕过。

自定义连接器是账号共用的。所以例程指令里，主动发信、绑定验证码和只读列群都要在参数 `mcp_bearer` 里再带上这条绑定自己的钥匙。回复和跳过只认 `relay_capability`，不认这把钥匙。

接上之后，这个连接器应看到 17 个工具：`feishu_send_reply`、`feishu_get_inbound_image`、`feishu_skip_reply`、`feishu_send_direct`、`feishu_owner_code`、`feishu_list_chats`、`feishu_task_get`、`feishu_task_list_comments`、`feishu_task_list_attachments`、`feishu_task_get_attachment`、`feishu_task_comment`、`feishu_task_complete`、`feishu_task_update`、`feishu_task_append_steps`、`feishu_task_setup`、`feishu_tasklist_list`、`feishu_tasklist_list_tasks`。少了名字时，先刷新或重连这条自定义连接器，再保存例程。不要把缺的工具换成别的调用。

添加连接器不会创建例程。创建例程也不会添加连接器。

## 怎样算做完

- 有一条启用中的例程，触发只有 webhook，指令就是上面那一段，含 `feishu.chat_name`、`feishu_list_chats`、`feishu.task`、`feishu.tasklist_patrol` 和 `message.image_count`。巡检段写明：信息完整时只 `feishu_skip_reply`，有问题或缺信息才对那一条 `task_guid` 评论或补描述。有图时先按 `image_index` 调用 `feishu_get_inbound_image`。
- 已经读到 webhook URL 和 webhook Bearer，或已经停下来请用户从面板复制。没有编造。
- 自定义连接器的 Server URL 是这个源站的 `/mcp`，请求头 Bearer 是即将写入 `mcp_http_bearer` 的那一串，并且能看到上面 17 个工具。
- 还没有把这些值写进 D1。那一步在 Cloudflare 说明的「登记一条绑定」，要等飞书说明交出应用身份之后一起写入。
- 没有向飞书或中转发送真实业务消息。

## 已有 Bot 升级

例程已经存在、指令是按更早一版写的时候，不要整段替换掉后来加上的身份、职责和记忆。若文末还没有下面两段，把它们追加到现有 webhook 例程指令的末尾。已经有同样的句子时，不要再贴一份。

```text
群消息入站时，中转会用这条绑定的飞书应用查询当前群名，写入 feishu.chat_name，并刷新已知会话里的群显示名。群改名后，下一条 @ 会带上新名字。没有 feishu.chat_name 就不要猜群名。查不到、超时或没有权限时，中转省略这个字段，保留已缓存的旧名，并继续派发。不要因此停住。单聊没有这个字段。

要查看当前绑定已经加入哪些群，或核对改名后的群名，调用只读工具 feishu_list_chats，并带上 mcp_bearer。认人与 feishu_send_direct 相同：只填自己的钥匙，不要加 Bearer 前缀。填了但不对会失败，不会改用请求头。它只返回已加入群的显示名，不返回 chat_id。不要向它要 chat_id，也不要把 chat_id 写进任何工具。
```

中转新增 MCP 工具之后，每个 Bot 都要刷新或重连自己的自定义 MCP 连接器，工具列表里才会出现新工具。只改例程正文不会让连接器重新拉取工具。重连时 Server URL 仍是原来的 `https://<源站主机>/mcp`，`Authorization` 仍是这条绑定自己的 MCP Bearer。不要换一把钥匙，也不要把钥匙写进例程。

若文末的 `feishu.task` 段还没有附件和 `feishu_task_get_attachment`，用下面这一段替换原来的任务段。原来没有任务段时，把下面这一段追加到末尾。已经有同样的句子时，不要再贴一份。

```text
信封 event 为 feishu.task 时，这是一条飞书任务的实时推送，不是聊天消息。只有本应用是该任务的负责人或关注人时才会收到。message.text 里有标题、描述、状态、开始与截止时间、最新评论和附件。feishu.task_guid 是任务 GUID。附件段列出文件名、大小、attachment_guid 和当前临时下载链接。临时链接约 3 分钟有效，最多下载约 3 次。过期或打不开时，调用 feishu_task_get_attachment，只传 attachment_guid 和 mcp_bearer，换一条新链接。附件栏写着暂时无法读取时，任务已经派发，不要停住；可以再调 feishu_task_list_attachments。两个附件工具不返回 open_id 或上传者 id。用 feishu_send_reply 把回复写成该任务的评论，只传 relay_capability 和 text。本轮不评论时仍调用 feishu_skip_reply，只传 relay_capability。不要把 task_guid、attachment_guid、open_id 或 chat_id 写进 feishu_send_reply 来代替这枚 capability。要改标题、描述、智能体状态或进度，用 feishu_task_update。要完成或重新打开，用 feishu_task_complete。当前工具不能改截止时间；截止时间只能读。

信封 event 为 feishu.tasklist_patrol 时，这是同一小时里该机器人能看见的任务清单的差异，不是整张清单，也不是单条任务唤醒。没有变化时不会收到这条信封。tasklists 里每项有 tasklist_guid、name 和 changes。每条变化有 task_guid、summary 和 change_types（新增、内容更新、新评论、新附件、已完成、已移出清单）。内容更新包含标题、描述或截止时间变了。不要用 feishu_send_reply 回复这条巡检。信息完整、看不出问题：只调用 feishu_skip_reply，只传 relay_capability。这就是静默记录，不要发评论，不要改描述，不要逐条点名。任务明显缺标题、缺描述，或变更看起来有问题、信息对不上：只对那一条变化里的 task_guid 调用 feishu_task_comment 补一句事实，或用 feishu_task_update 补 description。带 mcp_bearer。只补缺失的内容，不要复述巡检原文，不要对没有出现在 changes 里的任务发言。缺截止时间时只能在评论里请人补上，工具写不了截止时间。同一小时只有这一份合并差异，处理完就停，避免多余打扰。

需要读任务、列评论、列出或刷新附件、另发评论、完成或重开、改标题或描述、追加执行步骤时，用 feishu_task_get、feishu_task_list_comments、feishu_task_list_attachments、feishu_task_get_attachment、feishu_task_comment、feishu_task_complete、feishu_task_update、feishu_task_append_steps。这些工具都带 mcp_bearer，不传 open_id。要查看当前应用能看到的任务清单，用 feishu_tasklist_list；要看某一清单里的任务摘要，用 feishu_tasklist_list_tasks，传 tasklist_guid。两个都只读，带 mcp_bearer，不返回 open_id。可选 page_size（1 到 50，省略为 20）和 page_token。completed 省略则不过滤，false 只看未完成，true 只看已完成。列出附件传 task_guid，可选 page_size（1 到 50，省略为 20）。刷新某一个附件的临时下载链接时只传 attachment_guid，不要传 task_guid。两个附件工具只读，不返回 open_id 或上传者 id。应用发布、补齐任务权限并且出站已经打开之后，调用一次 feishu_task_setup 完成智能体注册和任务订阅。重复调用是安全的。出站还关着时这一步会失败。
```

若文末还没有入站看图说明，把下面这一段追加到现有 webhook 例程指令的末尾。已经有同样的句子时，不要再贴一份。

```text
message.image_count 存在时，这条入站（或它引用的上一条）含图片。message.text 里的 [图片] 只是占位。要看见画面，按 1 到 image_count 调用只读工具 feishu_get_inbound_image，传入这次的 relay_capability 和 image_index。不要传 message_id 或 image_key。这个工具不消费 relay_capability，同一轮可以看多张。看完后仍用 feishu_send_reply 回复；本轮不回答时仍调用 feishu_skip_reply。没有 image_count 就不要调用取图工具。
```

刷新之后应看到上面那张表里的 17 个名字。`feishu_list_chats` 是只读列群，不是发信工具。`feishu_get_inbound_image` 只读查看本轮入站图片，不消费 `relay_capability`。`feishu_task_list_attachments`、`feishu_task_get_attachment`、`feishu_tasklist_list` 和 `feishu_tasklist_list_tasks` 也是只读。任务工具不返回 `open_id` 或上传者 id。临时下载链接约 3 分钟有效，过期用 `feishu_task_get_attachment` 刷新。

清单巡检快照是 `worker/migrations/0012_tasklist_patrol_snapshot.sql`。入站图片列是 `worker/migrations/0013_inbound_images.sql`。已有库还没有这张表或这一列时，切流用 D1 HTTP query API 一次一条语句补上，不要 `wrangler d1 migrations apply --remote`，也不要 `wrangler deploy`。也不向飞书发测试消息。Worker 侧的切流和两条 Cron 在 [01-cloudflare.md](01-cloudflare.md) 的「已有线上 Worker 升级」。飞书权限若还缺 `im:chat:readonly`、`task:comment:read`、`task:attachment:read` 或 `task:tasklist:read`，回到飞书说明补齐并重新发布版本，然后调用 `feishu_task_setup`。没有附件读取权限时，任务仍会派发，附件栏写暂时无法读取。没有清单读取权限时，巡检跳过该机器人。

## 17 个 MCP 工具

名字、参数和脱敏以 Worker 注册时的说明为准。全部不接收 `chat_id`、`open_id`、`user_id` 或 `union_id`。任务工具的返回里也没有这些 id。出站开关关闭时，任务工具不会访问飞书。

| 工具 | 必填参数 | 可选参数 | 作用 |
| --- | --- | --- | --- |
| `feishu_send_reply` | `relay_capability`、`text` | `format`（`auto` / `text` / `markdown`）、`images`（最多 4 张 https 图片或 `image_key`） | 把回复送回这次入站。聊天入站发回原会话。`event` 为 `feishu.task` 时把正文写成该任务的评论，不接受图片。巡检入站不要用它。`idempotency_key` 会被忽略 |
| `feishu_get_inbound_image` | `relay_capability`、`image_index`（从 1 开始） | 无 | 只读。返回这一张入站图片的 MCP 图片内容，模型可以直接看到画面。不返回 `message_id` 或 `image_key`。不消费 `relay_capability`。没有图、序号越界、图片超过 10 MB、权限不足或拉取失败时返回明确错误码 |
| `feishu_skip_reply` | `relay_capability` | 无 | 本轮不回复。聊天入站只摘掉思考中表情。任务入站只核销 capability，不发评论。巡检不处理时也用它 |
| `feishu_send_direct` | `text`、`idempotency_key` | `format`、`images`、`target`（显示名或别名）、`mcp_bearer` | 主动发到本绑定的单聊或群。只认显示名。不消费 `relay_capability` |
| `feishu_owner_code` | 无 | `mcp_bearer`、`replace_owner` | 取绑定所有者验证码。只在用户这次明确要求查询或完成绑定时调用。验证码不要写进飞书 |
| `feishu_list_chats` | 无 | `mcp_bearer` | 只读列出本应用已加入群的当前显示名。不返回 `chat_id` |
| `feishu_task_get` | `task_guid` | `mcp_bearer` | 读标题、描述、是否完成、开始与截止时间、链接、智能体状态和进度。不返回成员 id |
| `feishu_task_list_comments` | `task_guid` | `page_size`（1 到 50，省略为 20）、`mcp_bearer` | 最近评论。作者是本应用时显示名为「本应用」。不返回 `open_id` |
| `feishu_task_list_attachments` | `task_guid` | `page_size`（1 到 50，省略为 20）、`mcp_bearer` | 只读。返回 guid、文件名、大小、临时下载 url、`uploaded_at`。不返回 `open_id` 或上传者 id。链接约 3 分钟有效，最多下载约 3 次 |
| `feishu_task_get_attachment` | `attachment_guid` | `mcp_bearer` | 只读。按附件 GUID 换一条新的临时下载链接。不要传 `task_guid`。不返回 `open_id` 或上传者 id |
| `feishu_task_comment` | `task_guid`、`text` | `reply_to_comment_id`、`mcp_bearer` | 另发一条评论，或回复某一条。回复当前这次任务唤醒优先用 `feishu_send_reply` |
| `feishu_task_complete` | `task_guid`、`completed` | `mcp_bearer` | `true` 完成，`false` 重新打开 |
| `feishu_task_update` | `task_guid`，以及 `summary`、`description`、`agent_task_status`、`agent_task_progress` 里至少一项 | `mcp_bearer` | 只提交要改的字段。不能改成员、提醒或截止时间 |
| `feishu_task_append_steps` | `task_guid`、`steps`（1 到 20 项，每项必填 `content`，可选 `quote`、毫秒 `timestamp`） | `idempotent_key`（8 到 100 位字母数字、下划线或连字符）、`mcp_bearer` | 追加智能体执行步骤 |
| `feishu_task_setup` | 无 | `mcp_bearer` | 注册任务智能体并订阅任务变更。发布并打开出站后调用一次。重复调用是安全的 |
| `feishu_tasklist_list` | 无 | `page_size`、`page_token`、`mcp_bearer` | 只读列出本应用能看见的清单。返回 guid、name、url 和是否还有下一页。需要已发布的 `task:tasklist:read` |
| `feishu_tasklist_list_tasks` | `tasklist_guid` | `completed`（省略不过滤，`false` 只看未完成，`true` 只看已完成）、`page_size`、`page_token`、`mcp_bearer` | 只读列出该清单里的任务摘要：`task_guid`、标题、是否完成、截止时间、链接 |

`mcp_bearer` 只填本绑定自己的钥匙，不要加 `Bearer` 前缀，不要复述。省略时沿用请求头里已通过鉴权的钥匙。填了但无效则这次失败，不会改用请求头。

## 还要人动手的情况

官方文档把 webhook 的地址和钥匙放在例程面板里供复制。若你保存之后读不到钥匙，就停在第 1 步，请用户复制。这一点没有在写这份说明时重新试过。连接器若要用户在弹出的卡片里点确认，等用户点完再继续，不要假装已经添加。
