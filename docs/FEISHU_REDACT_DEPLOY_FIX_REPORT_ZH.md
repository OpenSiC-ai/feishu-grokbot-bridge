> 试点阶段的记录，不是安装步骤。安装见 [docs/install](install/01-cloudflare.md)。

# 日志脱敏与部署日志配置修正

没有部署，没有读生产 Secret，没有向飞书发请求，没有改 DNS、邮箱、权限或线上开关。

## 脱敏

`safeJsonForLog` 原先只整键匹配 `token`、`secret` 等，`app_secret` 和 `tenant_access_token` 对不上，短值会原样留下。这是日志辅助函数的缺口，不是已经证实的线上泄露。

现在按键名遮盖，不看字符串长短。覆盖大小写、`appSecret` / `tenantAccessToken` 这类驼峰，以及嵌套对象和数组里的同名键。`relay_capability` 仍是 `[redacted]`，没有改成 `[redacted_capability]`。

`worker/test/redact.test.ts`：`supersecret` 与 `short-dummy` 不出现在输出里。该文件 2 项通过。

## 日志配置

`wrangler.pilot-deploy.toml` 已去掉 `[observability] enabled = true`。不能据此说 `wrangler deploy` 会保持现网 `observability=null`。Wrangler 4.166 在 versions 部署里总会 PATCH `/accounts/{account}/workers/scripts/{name}/script-settings`，observability 使用 `config.observability ?? {enabled:false}`。省略配置仍会写成 `{enabled:false}`。`--keep-vars` 只保留 plain_text/json 绑定，不管 observability 和 logpush。

下面这一段是当时的脚本行为，已经替换。当前脚本是 `connector/deploy-worker.sh`。`pilot-update` 继承 GET settings 里的每一个名字，不再要求正好 18 个，也不再因为名单之外的名字而退出。可选明文只有 `RELAY_LIVE_UNTIL_MS` 和 `RELAY_BINDINGS_JSON`。它仍然不打印绑定值，不 PATCH script-settings，也不调用 `wrangler deploy`。本代理没有执行上传。

当时的路径是 `worker/scripts/deploy-inherit-no-log-change.sh`。它只做三件事：GET `/settings`，用返回的绑定名字生成 `{"type":"inherit","name":...}`（当时期望正好是下面 18 个，否则退出，且不打印绑定值），POST `/versions?bindings_inherit=strict`，再 POST `/deployments` 把该版本设为 100%。metadata 里没有 observability，也没有 logpush，并且不调用 script-settings。

期望继承的 18 个名字：`RELAY_DB`、`RELAY_MCP_HTTP_BEARER`、`RELAY_DRY_RUN`、`RELAY_GROK_DISPATCH_LIVE`、`RELAY_FEISHU_EGRESS_LIVE`、`ENABLE_PILOT_SYNTHETIC_INGRESS`、`RELAY_CAPABILITY_TTL_MS`、`RELAY_DEDUP_TTL_MS`、`PILOT_BINDING_ID`、`PILOT_GROK_BOT_ID`、`PILOT_FEISHU_APP_ID`、`PILOT_FEISHU_DOMAIN`、`PILOT_GROK_WEBHOOK_URL`、`PILOT_GROK_WEBHOOK_BEARER`、`PILOT_FEISHU_APP_SECRET`、`PILOT_FEISHU_ENCRYPT_KEY`、`PILOT_FEISHU_VERIFICATION_TOKEN`、`PILOT_FEISHU_BOT_OPEN_ID`。

操作者在自己的机器上、确认要部署时：

```bash
CONFIRM_DEPLOY=yes \
CLOUDFLARE_ACCOUNT_ID='<account id>' \
CLOUDFLARE_API_TOKEN='<api token>' \
./worker/scripts/deploy-inherit-no-log-change.sh /path/to/index.js
```

不要部署 `wrangler.toml`。不要用 `wrangler deploy` 代替上面的脚本。

## Token

`fetchTenantToken` 每次 live 回复都重新请求，没有缓存。仓库里没有已实现的 token 缓存可删；这次只在代码注释里写明无缓存，没有为了少打一次 token 加状态。

## 测试

`cd worker && npm test`，退出码 0。Node v22.23.4，Wrangler 4.166.0。本地 mock，不是飞书。

| 套件 | 文件 | 测试 | 耗时 |
| --- | ---: | ---: | --- |
| `vitest.config.ts` | 6 | 31 | 套件 485 ms，用例 98 ms |
| `vitest.worker-runtime.config.ts` | 4 | 22 | 套件 13.25 s，用例 4.68 s |
| 合计 | 10 | **53** | **53 通过，0 失败** |

仍包括 dry-run/egress 关闭时 fetch 为 0、只回复 capability 里的 `message_id`、过期 capability、跨 binding、unknown 之后不再发送、网址校验和业务验签。

## 产物（未上传）

`npx wrangler deploy --dry-run --keep-vars --config wrangler.pilot-deploy.toml` 退出码 0，只打印 D1。这只是本地打包，不是上传，也不会改线上日志。体积 960.52 KiB / gzip 192.90 KiB。

`index.js` SHA-256：`53de4223dc9e3f5de91e255428f093948466f7959ebcc4af92ccea54d578c87f`

副本：`/opt/cursor/artifacts/feishu-pilot-redact/` 与 `/cursor/stores/self/feishu-pilot-redact/`。要部署的是这次提交打出来的模块，用上面的脚本，不用 Wrangler deploy。
