# 配置飞书机器人

这份同时给人读，也给 Grok Bot 读。Bot 可以用浏览器按下面的步骤点。人也可以自己点。没有单独的安装代码。

官方事件方式是把请求地址填到开发者后台，每个应用只有一个请求地址：[将事件发送至开发者服务器](https://open.feishu.cn/document/event-subscription-guide/event-subscriptions/event-subscription-configure-/choose-a-subscription-mode/send-notifications-to-developers-server)。

## 交接

开始前要有中转的公网源站，以及一个已经选定、尚未要求写入 D1 的 `binding_id`（规则见 [01-cloudflare.md](01-cloudflare.md) 的「登记一条绑定」）。源站主机是 Cloudflare 说明里绑上的自定义域名，飞书服务器要访问得到。不要使用 `*.workers.dev`；飞书打到 `workers.dev` 会超时，网址校验不会通过。事件地址是：

```text
https://<自定义主机名>/feishu/<binding_id>/events
```

这一份要交出去的值：

| 值 | 哪里看到 | 交给 |
| --- | --- | --- |
| App ID，`cli_` 开头 | 凭证与基础信息 | D1 列 `feishu_app_id` |
| App Secret | 同上，只在页面上查看 | D1 列 `app_secret` |
| Encrypt Key | 事件与回调的加密策略 | D1 列 `encrypt_key` |
| Verification Token | 同上 | D1 列 `verification_token` |
| 机器人 open_id，`ou_` 开头 | 首次发布之后调用下面的接口 | D1 列 `bot_open_id` |

域名用 `https://open.feishu.cn`。国际版 Lark 用 `https://open.larksuite.com`，下面的开放平台主机一起换成 `open.larksuite.com`。不要用别的域名。

密钥不要写进仓库、截图或群聊。Bot 回复用户时只说这些值已经准备好、将写入哪一列，不要重复值本身。

保存请求地址之前，必须先做完 Cloudflare 说明里的「登记一条绑定」，并且 `GET /healthz` 里这条 `binding_id` 已经是 `configured_unverified`、`blockers` 为空。在那之前，加密策略可以先生成，请求地址留空。

## 权限

在权限管理里开通下面 16 项，然后随版本发布。不要再开通更宽的 `im:message`。不要订阅租户级任务事件 `task.task.update_tenant_v1`。不要开通租户级权限、受限权限或旧版任务权限。

| 权限 | 用途 |
| --- | --- |
| `contact:contact.base:readonly` | 按姓名找人时读取通讯录范围 |
| `contact:user.base:readonly` | 读取用户姓名 |
| `im:chat:readonly` | 同时支撑三件事：入站时用应用身份读取当前群名并写入 `feishu.chat_name`、按群名主动发消息、`feishu_list_chats` 只列出已加入群的显示名。不要为了这三件事改开更宽的 `im:chat` 或 `im:chat:read` |
| `im:message.group_at_msg:readonly` | 接收群里 @ 机器人的消息 |
| `im:message.group_msg` | 读取群里的用户消息，供 @ 本机器人之后带上近期上下文。飞书也会因此推送群消息事件；没有 @ 到本机器人的事件，中转应答后丢弃，不叫醒例程 |
| `im:message.group_msg.include_bot:read` | 接收群里用户和其他机器人的消息，不含这个机器人自己发出的。同样不会让中转去回答没有 @ 到它的消息 |
| `im:message.p2p_msg:readonly` | 接收发给机器人的单聊 |
| `im:message.reactions:write_only` | 在用户那条消息上添加和去掉思考中表情 |
| `im:message:readonly` | 读取被回复的那条消息 |
| `im:message:send_as_bot` | 以机器人身份发消息 |
| `im:resource` | 上传图片或文件并在回复里显示。飞书已不再接受旧权限 `im:resource:upload`，不要改开 `im:message` |
| `task:task:write` | 注册任务智能体，读写、更新、完成任务，并写执行步骤。`write` 不能代替下面的 `read` |
| `task:task:read` | 订阅 `task.task.update_user_access_v2`，以及调用任务订阅接口。必须单独开通 |
| `task:comment:write` | 发任务评论，并列出评论 |
| `task:attachment:read` | 列出任务附件并读取单个附件，取得约 3 分钟有效的临时下载链接。没有这项时，任务仍会派发，附件栏写暂时无法读取。`write` 不能代替这项 |
| `task:attachment:write` | 上传或修改任务附件。本中转当前只读附件，不调用写入接口。仍随版本开通，供应用侧保留写入能力 |

仓库里更早的安装说明写过「不要加 `im:message.group_msg`」，图片权限写的是 `im:resource:upload`，权限数也曾写成 11 项或 14 项。那是更早的集合。这次按上面 16 项开通。仍然不要开通 `im:message`，不要订 `task.task.update_tenant_v1`，也不要开通租户级权限、受限权限或旧版任务权限。页面上若只有更宽的 `im:message` 而找不到表里的某一项，停下来告诉用户缺的是哪一项，不要用 `im:message` 代替。

开通或改动这 16 项之后，必须重新创建版本并发布。不发布，新权限不会在飞书侧生效。只在权限管理里勾选，不算完成。

群里没有 @ 这个机器人的消息，中转会应答飞书但不会叫醒例程。这份说明不包含「响应群里全部消息」的设置。

## 步骤

登录飞书开放平台只在用户自己的电脑、自己的浏览器里进行。不要在远程电脑或大家共用的 Bot 电脑上登录飞书账号。Bot 可以按本文说明要点哪里；需要登录时，把页面留给用户在本机打开。不要让 Bot 代收账号、密码或验证码。

1. 打开 [飞书开放平台](https://open.feishu.cn/app)，创建企业自建应用。一个飞书应用只配一条绑定、一个既有 Grok Bot。
2. 在「凭证与基础信息」记下 App ID。App Secret 只留在页面上，供稍后写入 D1 的 `app_secret`。不要截图。
3. 在应用能力里打开机器人。
4. 按上一节开通那 16 项权限。不要开通 `im:message`。不要开通 `task.task.update_tenant_v1`。不要开通租户级、受限或旧版任务权限。
5. 打开「事件与回调」，订阅方式选「将事件发送至开发者服务器」。不要选长连接，这份中转没有飞书长连接。
6. 在加密策略里生成 Encrypt Key 和 Verification Token。先不要填请求地址，先不要保存 URL。
7. 设置可用范围：选上需要和这个机器人说话的人。范围是空的，就没有人能把消息发给它。这是飞书应用自己的可用范围，不是另外做一个多用户设置界面。
8. 创建版本并发布。企业自建应用通常要管理员通过。页面停在等待管理员时，停下来告诉用户，不要假装已经发布。
9. 发布成功之后取机器人 open_id。用 App ID 和 App Secret 向 `POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal` 换 `tenant_access_token`，再 `GET https://open.feishu.cn/open-apis/bot/v3/info`，头是 `Authorization: Bearer <tenant_access_token>`。读取 `bot.open_id`。token 和 App Secret 不要写进日志。没有这次发布，就还没有可查询的机器人 open_id。接口失败就停，不要编一个 `ou_`。
10. 把 App ID、App Secret、Encrypt Key、Verification Token、bot open_id 交给 Cloudflare 说明的「登记一条绑定」。例程的 webhook URL 和两个 Bearer 也要已经齐。登记完成，并且 `/healthz` 里这条绑定是 `configured_unverified`、`blockers` 为空之后，再继续。
11. 把请求地址保存为 `https://<自定义主机名>/feishu/<binding_id>/events`。主机名必须是第 1 份说明绑上的自定义域名，不要填 `workers.dev`。飞书会发送加密的网址校验。中转应在短时间内只返回 `{ "challenge": "<原值>" }`。后台显示保存成功，这一步才算通过。`live_feishu_verified` 不会因此变成 true。保存失败就停，不要打开真实收发。把健康检查里这条绑定的 `blockers` 告诉用户（那里只有缺哪一类配置的名字，没有密钥）。
12. 订阅事件 `im.message.receive_v1` 和 `task.task.update_user_access_v2`。两个事件使用上面同一个请求地址。不要改成长连接。不要为了「群里所有消息」再订一套别的事件。不要订阅 `task.task.update_tenant_v1`。
13. 权限或可用范围若在首次发布之后又改过，必须再创建一次版本并发布。不发布，新权限不会在飞书侧生效。
14. 版本已经发布、真实收发开关按 Cloudflare 说明打开之后，让对应的 Grok Bot 调用一次 `feishu_task_setup`。它会注册任务智能体并订阅任务变更。重复调用是安全的。出站还关着时这一步会失败，不要把它当成权限没配好。

## 已有飞书应用

应用已经发布、但权限还是更早的较小集合时，对照上面 16 项补齐。入站补群名、按群名发消息和 `feishu_list_chats` 都要已发布的 `im:chat:readonly`。缺了它，列群和按群名发送会因权限失败，入站仍会派发，只是信封里没有 `feishu.chat_name`。飞书任务还要已发布的 `task:task:write`、`task:task:read`、`task:comment:write`、`task:attachment:read`、`task:attachment:write`。`task:task:write` 不能代替 `task:task:read`。`task:attachment:write` 不能代替 `task:attachment:read`。没有附件读取权限时，任务入站仍会派发，附件栏写暂时无法读取。

事件订阅补上 `task.task.update_user_access_v2`，请求地址仍是原来的 `/feishu/<binding_id>/events`。不要改成长连接，不要订阅 `task.task.update_tenant_v1`。不要为了附件改开租户级、受限或旧版任务权限。

补齐后重新创建版本并发布。只保存权限管理页面不够。不要为了补群名、任务或附件开通 `im:message`。发布停在等待管理员时，停下来告诉用户。发布完成并且出站已经打开后，让这个应用对应的 Bot 调用一次 `feishu_task_setup`。这次升级不改 D1，也不需要迁移。

这一步同样只在用户自己的浏览器里登录开放平台。不要在 Bot 所用的远程或共用电脑上登录飞书账号。

## 人怎样确认能用

单聊：用可用范围内的账号给这个机器人发一条文本。群聊：把机器人拉进群，在群里 @ 它。中转的真实收发开关还关着时，飞书侧不会出现回复；那是预期，打开开关的步骤在 Cloudflare 说明的最后一节，要等用户明确说可以。

## 页面和文档不一致时

飞书后台的菜单名称会变。找不到「将事件发送至开发者服务器」、机器人能力或上面某项权限时，停在这一步，说明你看到的页面标题，不要点一个更宽的权限凑过去。写这份说明时没有在真实飞书租户里重新点完这些步骤。
