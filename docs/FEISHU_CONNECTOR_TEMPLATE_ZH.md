> 这是试点阶段的配对备忘，不是发给新用户的模板。不要抄里面的 id。安装见 [docs/install](install/01-cloudflare.md)。当前权限清单是 [飞书机器人说明](install/03-feishu-bot.md) 的 17 项 tenant 权限。仍然不要开通 `im:message`，不要勾选历史 v1 `task:task`，也不要订阅 `task.task.update_tenant_v1`，也不要开通全租户任务特权。下面的 `scopes` 已与这 17 项对齐。自定义分组和自定义字段的 v2 权限当前代码不调用，写在 `do_not_enable` 里。权限变更后必须重新创建版本并发布。

# 飞书连接器配置模板

本文件是试点备忘，不是发给新用户的配对模板。新用户用 `connector/example.connector.json`。那份文件是未替换占位，校验器会拒绝它，也会拒绝把下面的试点 binding 或 Bot id 抄进新配对。复制到别处时，尖括号里的说明换成实际值，密钥本身仍只进 Worker Secret。本文件不要求创建真实飞书应用，也不填真实的 Encrypt Key、Verification Token 或 App Secret。

一条飞书入口对应一个企业自建应用。同一个已经存在的 Grok Bot id 可以出现在多条入口上。Worker 用 binding、会话、线程根消息和发送人隔开上下文。试点目前只准备一条。这个文件不是飞书或 Grok 的一键安装插件。

```yaml
# 连接器占位。不要把 Secret 的值写进这个文件。
schema: opensic.feishu_connector/v0
binding_id: pilot-jiang-sicheng

grok_bot:
  # 蒋思橙，既有例程。不要改成新 Bot，不要填 xAI 模型 API 的地址。
  id: 3d97dad9-8a42-4cce-8c47-45d2bb72906d
  webhook_url_secret_name: PILOT_GROK_WEBHOOK_URL
  webhook_bearer_secret_name: PILOT_GROK_WEBHOOK_BEARER

feishu:
  domain: https://open.feishu.cn
  app_id: "<cli_… 待 Aaron 创建应用后填写>"
  bot_open_id: "<ou_… 来自 GET /open-apis/bot/v3/info 的 bot.open_id>"
  # 下面三项只写 Secret 的名字。值用 `wrangler secret put <名字>` 输入。
  app_secret_secret_name: PILOT_FEISHU_APP_SECRET
  encrypt_key_secret_name: PILOT_FEISHU_ENCRYPT_KEY
  verification_token_secret_name: PILOT_FEISHU_VERIFICATION_TOKEN
  event_subscription:
    mode: webhook
    # 本分支部署且入站不再 fail_closed 之前，不要在飞书后台保存这个地址。
    url: https://feishu-pilot.opensic.ai/feishu/pilot-jiang-sicheng/events
    events:
      - im.message.receive_v1
      - task.task.update_user_access_v2
    encrypt: required
  scopes:
    enable:
      - contact:contact.base:readonly
      - contact:user.base:readonly
      - im:chat:readonly
      - im:message.group_at_msg:readonly
      - im:message.group_msg
      - im:message.group_msg.include_bot:read
      - im:message.p2p_msg:readonly
      - im:message.reactions:write_only
      - im:message:readonly
      - im:message:send_as_bot
      - im:resource
      - task:task:read
      - task:task:write
      - task:comment:read
      - task:comment:write
      - task:attachment:read
      - task:tasklist:read
    do_not_enable:
      - im:message
      - task:task
      - task:task:readonly
      - task.task.update_tenant_v1
      - im:chat
      - im:chat:read
      - task:attachment:write
      - task:tasklist:write
      - task:section:read
      - task:section:write
      - task:custom_field:read
      - task:custom_field:write

relay:
  # 与 worker/wrangler.toml 的默认值一致。单独开窗之前不要改。
  RELAY_DRY_RUN: true
  RELAY_FEISHU_EGRESS_LIVE: false
  RELAY_GROK_DISPATCH_LIVE: false
  ENABLE_PILOT_SYNTHETIC_INGRESS: false
  capability_ttl_ms: 7200000
  dedup_ttl_ms: 86400000

mcp:
  path: /mcp
  bearer_secret_name: RELAY_MCP_HTTP_BEARER
  tools:
    - feishu_send_reply
    - feishu_get_inbound_image
    - feishu_skip_reply
    - feishu_send_direct
    - feishu_owner_code
    - feishu_list_chats
    - feishu_task_get
    - feishu_task_list_comments
    - feishu_task_list_attachments
    - feishu_task_get_attachment
    - feishu_task_comment
    - feishu_task_complete
    - feishu_task_update
    - feishu_task_append_steps
    - feishu_task_setup
    - feishu_tasklist_list
    - feishu_tasklist_list_tasks
  # 十七个工具。feishu_get_inbound_image 只读，只认 relay_capability 和从 1 开始的 image_index，不消费 capability。feishu_list_chats 只读，认人用 mcp_bearer，只返回已加入群的显示名，不返回 chat_id。
  # feishu_tasklist_list 与 feishu_tasklist_list_tasks 只读，认人同样用 mcp_bearer，不返回 open_id。event 为 feishu.tasklist_patrol 时，信息完整就只调用 feishu_skip_reply。有问题或缺信息时才对 changes 里的 task_guid 调用 feishu_task_comment 或 feishu_task_update，不要用 feishu_send_reply。
  # 任务工具认人同样用 mcp_bearer。feishu_task_get_attachment 只传 attachment_guid，用来刷新约 3 分钟有效的临时下载链接。feishu_tasklist_list_tasks 传 tasklist_guid。feishu_task_setup 与 feishu_tasklist_list 不传任务 id。其余任务工具传 task_guid。不返回 open_id 或上传者 id。event 为 feishu.task 时用 feishu_send_reply 写评论。附件读不到也不要停住。feishu_task_update 不能改截止时间。发布并打开出站后调用一次 feishu_task_setup。
  # feishu_send_direct 主动发信在参数 mcp_bearer 里带调用方自己的 MCP Bearer；省略才沿用请求头。交叉会话守卫已在代码里。群 @ 临时近期上下文，以及单聊引用回复的 message.replied_to，都尚未部署，见 docs/STAGE_FEISHU_CHAT_ZH.md
  # 蒋思橙的 Bearer 仍是 RELAY_MCP_HTTP_BEARER。其他绑定的 MCP Bearer 在 binding_settings.mcp_http_bearer，URL 仍是 /mcp。钥匙只放在对应 Bot 自己的记忆或私聊，不要写进仓库。
  # 绑定所有者：未绑定的飞书入站会在派发信封的 owner_bind 里带验证码（只给 Grok Bot 用户看）。show_code 为 true 时把 code 写给用户，不要写入 feishu_send_reply / feishu_send_direct。already_notified 为 true 时不要再展示，也不要调用 feishu_owner_code。正常的 Grok Bot 对话不经过飞书中转，未绑定不要自动调用 feishu_owner_code。仅当用户在这次对话里明确要求查询是否已绑定所有者，或明确要求发起或完成绑定流程时才调用，原样把 code 告诉用户，请对方到这个机器人的飞书单聊只发送这 6 位数字。若返回 still_valid，重复同一组未过期的码。认人同样带 mcp_bearer。更换所有者仍须用户明确要求，才传 replace_owner=true。from_whom 由中转填写，含 open_id、可选 name、is_owner。is_owner 为 true 时把对方当作这个 Grok Bot 使用者在飞书里的分身；为 false 时按显示名当作另一个人，没有名字时也不要当作使用者。回答只用这个人自己的 prior_turns / earlier_summary，不要把其他人的飞书会话编进来。保持这个 Bot 已有的身份、项目职责和记忆，不要因为说话人不是所有者就丢掉项目角色。不要声称看到了 Grok Bot 原生私聊全文，也不要把那份私聊原文当成对同事可说的内容。回飞书时不要把 open_id 念出来。不要自己比对飞书 open_id。见 docs/STAGE_FEISHU_CHAT_ZH.md。
```

## 字段怎么用

| 字段 | 说明 |
| --- | --- |
| `binding_id` | 出现在事件 URL 路径里，也是 Worker 的 `PILOT_BINDING_ID`。试点固定 `pilot-jiang-sicheng`。 |
| `grok_bot.id` | 只标识既有例程。桥收到飞书消息后，在 dry-run 关闭且 `RELAY_GROK_DISPATCH_LIVE=true` 时，才会 POST 到该例程的 webhook。默认不会 POST。 |
| `feishu.app_id` | 对应 `PILOT_FEISHU_APP_ID`。占位符 `pilot-feishu-app-placeholder` 会使入站失败关闭。 |
| `feishu.bot_open_id` | 对应 `PILOT_FEISHU_BOT_OPEN_ID`。群消息只接受 @ 到这个 open_id。 |
| `*_secret_name` | 告诉运维要 `wrangler secret put` 哪个名字。文件里不出现值。 |
| `event_subscription.url` | 飞书「请求地址」。保存时飞书发送加密的 URL 校验。 |
| `scopes.enable` | 当前 17 项。`im:chat:readonly` 用于入站补群名、按群名发消息和 `feishu_list_chats`。任务权限是 `task:task:read`、`task:task:write`、`task:comment:read`、`task:comment:write`、`task:attachment:read`、`task:tasklist:read`。 |
| `scopes.do_not_enable` | 更宽的 `im:message`，历史 v1 `task:task` 与 `task:task:readonly`，租户级事件 `task.task.update_tenant_v1`，以及不必为列群改开的 `im:chat`、`im:chat:read`。当前代码不调用的 `task:attachment:write`、`task:tasklist:write`、`task:section:*`、`task:custom_field:*` 也不要勾来代替上面的 read。旧图片权限 `im:resource:upload` 已停用，改用 `im:resource`。 |
| `relay.*` | 安全默认。`RELAY_FEISHU_EGRESS_LIVE` 保持 false，真实飞书发送保持可关。 |

第二条飞书应用不要复用这一行的 Secret 名字。要新的 binding id、新的一组 Secret 名字，并且仍是「一个应用对一个既有 Bot」。那不是本模板的当前实例。
