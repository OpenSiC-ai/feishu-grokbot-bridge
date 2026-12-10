> 这是试点阶段的离线验收记录，不是新用户的安装步骤。安装见 [docs/install](install/01-cloudflare.md)。

# 连接器安装验收（离线）

这不是飞书应用商店插件，也没有用真实账号配过第二套 Bot。普通用户可以按下面的文件自己检查配对格式。Secret 的值不进文件。

## 一对现有 Grok Bot

一个 `binding_id` 对一个已经存在的 Grok Bot 例程，再对一个飞书应用。Worker 把飞书消息 POST 到该例程的 webhook，MCP 工具 `feishu_send_reply` 收 `relay_capability` 和 `text`，也可以带 Markdown 和 `images`。不能改传 `chat_id`、`open_id` 或 `bot_id`。派发 JSON 顶层有 `from_whom`：`open_id` 是该飞书应用下的发送人，`name` 有则是显示名，`is_owner` 由中转比对 `binding_owner` 后写入。Bot 不要自己比对飞书 open_id。`is_owner` 为 true 时，把对方当作这个 Grok Bot 使用者在飞书里的分身；为 false 时按显示名当作另一个人，没有名字时也不要当作使用者。没有所有者时 `is_owner` 为 false，对话不因此被拦住。回答只用这个人自己的 `prior_turns` / `earlier_summary`。保持 Bot 已有的身份、项目职责和记忆。不要声称看到了 Grok Bot 原生私聊全文，也不要把那份私聊原文当成对同事可说的内容。回飞书时不要把 open_id 念出来。另外有 `feishu_send_direct`（主动发送，只认显示名或别名，不消费 capability；此版本已含按显示名查通讯录与按已加入群名解析。从飞书当前对话向另一会话主动发信时，省略 target 或命中当前对话会返回 `use_feishu_send_reply`，命中另一个人或群则允许发出；主动发信优先用请求体 `mcp_bearer` 里调用方自己的 MCP Bearer 认人，省略时才用请求头，见 `docs/STAGE_FEISHU_CHAT_ZH.md`）。绑定所有者：未绑定的飞书入站（单聊或群）会在派发信封的 `owner_bind` 里向 Grok Bot 使用者发一次验证码；同一组未过期的码不刷新，之后用 `already_notified` 且不再附带数字。对话不因此被拦住，`from_whom.is_owner` 仍为 false。Grok Bot 原生对话不自动调用 `feishu_owner_code`。仅当用户在这次对话里明确要求查询是否已绑定所有者，或明确要求发起或完成绑定流程时才调用。若返回 `still_valid`，重复同一组未过期的码。更换所有者仍须用户明确要求，才传 `replace_owner=true`。用户到该机器人的飞书单聊发送这 6 位数字后，中转把事件里的 `open_id` 写入 `binding_owner`。群里发数字不绑定。出站正文若含当前验证码，中转会去掉后再发，或在去不干净时不发。走 `PILOT_*` 的绑定也能记下，不迁进设置表，也不新增表。群里 @ 到机器人时，仓库里另有尚未部署的本轮临时群上下文（`message.group_recent` / `message.replied_to`），不写入长期 `prior_turns`，也不订阅群全量消息。单聊引用回复（入站事件带 `parent_id`）会在同一封包里带上 `message.replied_to`（被回复消息的显示名和正文）；没有 `parent_id` 则没有这个字段。单聊不为此拉取 `group_recent` 或群历史，也不写入 `prior_turns`。这一段也还没部署，见 `docs/STAGE_FEISHU_CHAT_ZH.md`。这里不调用 xAI 模型 API。上下文是 Worker 按 binding、会话、线程根消息和发送人分开保存的历史，随 webhook 交给既有例程。

## 文件

- `connector/opensic-feishu-connector.plugin.json`：清单。标明真实账号配置未验。
- `connector/example.connector.json`：两条绑定的无 Secret 示例。第二条 Bot id 是占位，不是已有例程。
- `connector/validate-connector.mjs`：只检查文件。
- `connector/drill-install.mjs`：干净环境演练，不联网。

```bash
node connector/validate-connector.mjs connector/example.connector.json
node connector/drill-install.mjs
```

两条都应成功。演练会拒绝把 `app_secret` 直接写进文件。`secret_env` 里只能是环境变量名。

当前试点 Worker 仍是原来那组绑定，不因为示例里的第二条就自动多出 Secret。`RELAY_BINDINGS_JSON` 未设置，并且 D1 表 `binding_settings` 不存在或没有行时，线上行为还是原来的单条 `PILOT_*` 绑定。运维在切流时才应用 `worker/migrations/0008_binding_plain_secrets.sql`，把连接密钥以明文列写入 `binding_settings`。不为每个 bot 新增 Worker Secret，也不配置主密钥。0007 密文表已在生产且为空，运行时不读。没有明文列时，原来的 `PILOT_*` 绑定仍用环境 Secret。新行不能替换已有 binding id 或飞书 app id。`group_response` 只是预留，本版不按它过滤。这次没有对生产执行 0008，也没有执行绑定所有者的 `0010_binding_owner.sql` 和 `0011_binding_owner_challenge.sql`。生产若要建这两张表，用 D1 HTTP query API 一次一条语句，不要 `wrangler d1 migrations apply --remote`。写法见 `docs/STAGE_FEISHU_CHAT_ZH.md` 和 `docs/WORKER_DEPLOYMENT_CONTRACT.md`。连接密钥写法见 `docs/BINDING_SECRETS_ZH.md`。`connector/deploy-worker.sh pilot-update` 会继承 GET settings 返回的每一个名字，不再按写死的 18 项名单删除多出来的绑定。只有 `RELAY_LIVE_UNTIL_MS` 和 `RELAY_BINDINGS_JSON` 可以额外写成明文。`RELAY_LIVE_UNTIL_MS` 只是遗留明文，Worker 不再用它门控。`init` 是另一条命令，给新 Worker 写安全默认值，不复制试点名单，也不写入 Secret 值。那一步没有在生产做过。

真实派发和飞书出站只看四个开关：`RELAY_DRY_RUN`、`RELAY_GROK_DISPATCH_LIVE`、`RELAY_FEISHU_EGRESS_LIVE`、`ENABLE_PILOT_SYNTHETIC_INGRESS`。时间窗口门控已移除；`RELAY_LIVE_UNTIL_MS` 即使仍在 settings 里（缺值、写错、已到期或写成 2100）也不再关窗。默认 `RELAY_DRY_RUN=true` 时本来就不发。

## 本次离线结果

`cd worker && npm test` 退出码 0。单元 21 个文件 178 项。workerd `unstable_dev` 7 个文件 25 项。合计 203 项通过，0 失败。其中 `feishu-multibinding.unstable-dev.test.ts` 和 `owner-binding.unstable-dev.test.ts` 打的是 Worker 的 HTTP 入口。`offline-isolate.test.ts` 用 `D1RelayStore` 和 `worker/migrations/0001_relay_schema.sql` 在本机 sqlite 上检查 webhook `prior_turns`。Grok 例程自己有没有按 `prior_turns` 记上下文，没有验证。这 203 项不是独立验收从 bundle 抽函数的那一套，也不是真实飞书往返。绑定所有者覆盖了：未绑定飞书入站发码并写入信封、仍派发普通对话、群入站可触发但不绑定、同一组未过期的码不刷新且不重复交给模型、出站含当前验证码被去掉或拦下、已绑定后不再发码、用户明确要求时才调用的 `feishu_owner_code`、单聊校验成功且不派发、错误与过期、更换须显式发起、PILOT 绑定可存所有者、入站 `from_whom.is_owner` 真与假、有显示名、无显示名、取名失败仍派发、无效 `mcp_bearer` 失败关闭。

`node connector/drill-install.mjs` 退出码 0：`example_errors` 为空，`bad_secret_rejected=true`，`real_account_config_verified=false`。

`npx wrangler deploy --dry-run --keep-vars --config wrangler.pilot-deploy.toml` 退出码 0，只打印 D1，没有上传。模块 SHA-256 `7e3a58859de2c5750a8712cf8b4650de0c46201729f399f3c954a5ffef827465`。体积 990585 字节 / gzip 194.10 KiB。要部署用 `connector/deploy-worker.sh`，不要用 `wrangler deploy`。`worker/scripts/deploy-inherit-no-log-change.sh` 现在只是转去这个脚本。可复现的手动安装包是 `opensic-feishu-connector-0.5.3.tar.gz`。它不是飞书或 Grok 的一键插件，原目标还没完成。配对模板不再包含试点 Bot。未替换占位和照抄试点身份都会被校验器拒绝。一个中继服务多个配对；终端用户不各自建 Worker 或 D1。Grok 侧仍是手工添加 Remote HTTPS 连接器。脚本不存在时先用 PUT 做首次创建。这次没有调用创建 API。
