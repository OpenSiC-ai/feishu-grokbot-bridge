> 试点阶段的测试记录，不是安装步骤。安装见 [docs/install](install/01-cloudflare.md)。

# 飞书入站测试报告

日期：2026-11-21 15:52（北京时间）。执行环境：本代理，Node `v22.23.4`，Wrangler `4.166.0`。  
**未部署**到 Cloudflare，**未**用真实飞书应用或真实 Encrypt Key 打请求。线上 `https://feishu-grokbot-relay-pilot.gentleselene.workers.dev` 当天更早的公网核查仍是旧行为：`GET /healthz` 200 且 `feishu_live_ingress.status=not_in_pilot`，`POST /feishu/pilot-jiang-sicheng/events` **501**。本报告的通过数只来自本地命令，不代表线上已更新。

飞书出站在生产 `wrangler.toml` 里仍是 `RELAY_FEISHU_EGRESS_LIVE=false`，且 `RELAY_DRY_RUN=true`。测试夹具写在 `worker/wrangler.vitest-feishu-ingress.toml`，不是线上 Secret。本报告不抄写夹具的值。

## 安装

`npm ci`（不带 legacy peer）失败，`ERESOLVE`：`agents@0.34.0` 的可选 peer 要 `@modelcontextprotocol/server@2.4.0`，仓库锁的是 `2.3.1`。  
随后 `npm ci --legacy-peer-deps` 成功：added 290 packages。已在 `worker/.npmrc` 写入 `legacy-peer-deps=true`。补上这个文件之后再跑一次 `npm ci`，退出码 0，同样是 added 290 packages。

## `npm test`（通过数）

工作目录 `worker/`。脚本是 `vitest run --config vitest.config.ts && vitest run --config vitest.worker-runtime.config.ts`。退出码 **0**。

| 配置 | 文件 | 测试 | 结果 |
| --- | --- | --- | --- |
| `vitest.config.ts`（Node，含 WebCrypto 入站单测） | 4 | 17 | 全部通过 |
| `vitest.worker-runtime.config.ts`（`wrangler unstable_dev`，workerd + 本地 D1） | 3 | 15 | 全部通过 |
| 合计 | 7 | **32** | **32 通过，0 失败** |

其中入站相关：

- `test/feishu-ingress.test.ts`：**12** 通过（含在上面的 17 里）。
- `test/feishu-ingress.unstable-dev.test.ts`：**8** 通过（含在上面的 15 里）。
- `test/worker-runtime.unstable-dev.test.ts` 里原来期望 501 的用例已改为：没有入站 Secret 时 `POST /feishu/pilot-jiang-sicheng/events` 为 **503**，`error=feishu_ingress_fail_closed`。该文件 3 个用例通过。

## 要求覆盖到的行为（workerd 日志）

夹具配置下 `RELAY_DRY_RUN=true`，`RELAY_FEISHU_EGRESS_LIVE=false`，`RELAY_GROK_DISPATCH_LIVE=false`，`ENABLE_PILOT_SYNTHETIC_INGRESS=false`。

| 用例 | workerd 结果 |
| --- | --- |
| 健康检查 | `GET /healthz` 200，`feishu_crypto_ingress.status=configured_unverified`，`live_feishu_verified=false`，四个安全开关仍是关闭态 |
| 验签失败 | `POST` 401，`signature_invalid` |
| 错误 Verification Token | `POST` 401，`verification_token_mismatch` |
| 错误 `app_id` | `POST` 401，`app_id_mismatch` |
| 异常密文（签名按这份 body 计算，密文本身非法） | `POST` 400，`decrypt_failed` |
| 群消息未 @ 配置的机器人 | `POST` 200，`action=skipped`，`detail=group_not_mentioned` |
| 同一 `message_id` 两次（两次密文不同） | 第一次 200 `action=dispatched`，`detail=grok_dispatch_suppressed`；第二次 200 `action=duplicate`。响应里没有 `rcap_` |
| URL 校验 | `POST` 200，响应体只有 `{ "challenge": "challenge_workerd_1" }` |

Node 单测另外确认：飞书文档样例密文 `P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=`、Encrypt Key `test key`（文档公开样例，不是本应用的密钥）解密为 `hello world`；过期时间戳验签失败；用另一把密钥加密的密文解密失败；缺 Secret 时 503，响应不包含夹具密钥，`blockers` 为 `PILOT_FEISHU_ENCRYPT_KEY`、`PILOT_FEISHU_VERIFICATION_TOKEN`、`PILOT_FEISHU_APP_ID`、`PILOT_FEISHU_BOT_OPEN_ID`。

缺 Secret 的 workerd 用例（默认 vitest 配置，App ID 仍是占位符）同样是健康检查 `fail_closed`，事件路由 503。

## 本地打包（不是部署）

```bash
npx wrangler deploy --dry-run --outdir=/tmp/feishu-worker-dry-run
```

退出码 0。Wrangler 打印 `--dry-run: exiting now.` 总大小 953.42 KiB / gzip 191.33 KiB。绑定里是生产默认：`RELAY_DRY_RUN=true`，Grok 与飞书 live 为 false，合成入站 false，App ID 仍是 `pilot-feishu-app-placeholder`。输出里没有 Encrypt Key 或 Verification Token。没有执行不带 `--dry-run` 的 deploy。

## 未计入通过数

`npx vitest run --config vitest.worker.config.ts`（`@cloudflare/vitest-pool-workers`）退出码 **1**。运行时起不来：`TypeError: vm._setUnsafeEval is not a function`。Vitest 汇总是 **Tests: no tests**，1 个 unhandled error。这 0 个用例不算通过，也不在 `npm test` 里。验收门用的是上面的 `unstable_dev`。

## 这份报告不能说明的事

- 真实飞书后台保存请求地址能否在 1 秒内收到 challenge。
- 真实群 @、真实 `message_id` 重试。
- 飞书发消息。出站代码在 live 标志打开时仍返回 `feishu_live_egress_not_supported_on_workers_pilot`；默认标志是关的。
- 2026-11-21 15:37 的合成入站成功（`correlation_id=a9d87493-c0cc-45a0-b75d-b851457ebd0b`）与这次入站代码无关，当时线上路由还是 501。
