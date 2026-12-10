> 试点阶段的记录，不是安装步骤。安装见 [docs/install](install/01-cloudflare.md)。

# 网址校验修正报告

时间：2026-11-22 03:04（北京时间），命令开始于 UTC 19:04:52。  
这是本地 WebCrypto / workerd 测试，**不是**飞书服务器往返，也**没有**向 `feishu-pilot.opensic.ai` 或开放平台再发请求，**没有**读取线上 Secret，**没有**部署。

## 协议依据

对照飞书文档原文，不沿用「所有请求先验签」的实现。

- [将事件发送至开发者服务器](https://open.feishu.cn/document/event-subscription-guide/event-subscriptions/event-subscription-configure-/choose-a-subscription-mode/send-notifications-to-developers-server?lang=zh-CN)：保存请求地址后，飞书 POST 一个 `application/json`。配了 Encrypt Key 时，外层只有 `encrypt`。解密后是 `challenge`、`token`、`type=url_verification`，示例没有 `app_id`。必须在 **1 秒内**只把 `challenge` 原样返回。这段没有要求 `X-Lark-Signature`。
- [接收事件](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case?lang=zh-CN)：安全校验的原句是「当你本地服务器接收到开放平台推送的事件时（**不包括请求网址校验**）」。签名是 `SHA-256(timestamp + nonce + encrypt_key + 原始 body)`，用于业务事件。

2026-11-22 北京时间 02:53–02:55，线上 `bb60bb7` 对自定义域 8 个 POST 全是 401，和「解密前统一强验签」一致：无签名的官方网址校验会得到 `signature_invalid`；补上合法签名头才会 200。本修正按官方把两条路径分开。

## 行为

- 网址校验：可以没有签名头。必须能解密，且明文**恰好**三个字段 `challenge`、`token`、`type=url_verification`，token 一致，然后只返回 `{ "challenge" }`。不调用转发。
- 请求上只要出现任一签名头，签名必须有效。错误签名不能改走无签名通道。
- 业务事件：没有签名头，或签名不对，401。之后仍核对 token、`app_id`、群 @、`message_id` 去重。
- 明文里 `type=url_verification` 但又带 `schema` / `event` 等额外字段：无签名时 401；有合法签名时 400 `url_verification_rejected`，不返回 challenge，不转发。随后用同一 `message_id` 发正规签名消息，workerd 里结果是 `dispatched` 而不是 `duplicate`，说明伪装请求没有占上去重。
- `fail_closed`、四项安全默认开关、飞书出站范围都没有改。`wrangler.toml` 的占位 App ID 和四个开关仍在。

## 命令和计数

```bash
cd worker && npm test
```

退出码 **0**。Node `v22.23.4`，Wrangler `4.166.0`。

| 套件 | 文件 | 测试 | 耗时 | 结果 |
| --- | --- | --- | --- | --- |
| `vitest.config.ts`（Node 里的 WebCrypto） | 4 | **22** | 套件 478 ms，用例本身 74 ms | 全部通过 |
| `vitest.worker-runtime.config.ts`（`unstable_dev` / workerd + 本地 D1） | 3 | **20** | 套件 13.25 s，用例本身 3.83 s | 全部通过 |
| 合计 | 7 | **42** |  | **42 通过，0 失败** |

`test/feishu-ingress.test.ts` 17 项（这次新增 5 项）。`test/feishu-ingress.unstable-dev.test.ts` 13 项（这次新增 5 项，文件耗时 894 ms，其中健康检查那条 492 ms 主要是 workerd 启动）。

新增用例在两套环境里都跑了真实 AES 加解密（测试进程加密，Worker/处理函数用 WebCrypto 解密），不是把 JSON 明文直接塞进处理器：

| 用例 | Node | workerd |
| --- | --- | --- |
| 无签名官方 `url_verification` | 200，只返回 `challenge=ajls384kdjxxxx`，未调用转发。处理 **1.845 ms** | 200，同样只返回 challenge。测试计时 **6.484 ms**；wrangler 日志写该 POST **3 ms** |
| 无签名、token 错误 | 401 `verification_token_mismatch`，响应没有 `challenge` | 401，同上 |
| 无签名、损坏密文 | 400 `decrypt_failed` | 400，同上 |
| 无签名业务事件 | 401 `signature_invalid`，转发调用 0 次 | 401 |
| 伪装（`type=url_verification` 再夹带业务事件） | 无签名 401；带合法签名 400 `url_verification_rejected`，转发 0 次 | 无签名 401；随后同一 `message_id` 的正规签名消息为 `dispatched`（20 ms 那次 POST），没有被记成 duplicate |

1.845 ms 和 6.484 ms 都远小于飞书要求的 1 秒。这只说明本地处理够快，不能当成飞书后台已经保存成功。

原先已有的验签失败、错 `app_id`、群未 @、`message_id` 去重、缺配置 503，这次仍然通过。

## 部署产物（未上传）

`npx wrangler deploy --dry-run --keep-vars --config wrangler.pilot-deploy.toml --outdir /tmp/feishu-pilot-url-verify` 退出码 0，打印 `--dry-run: exiting now.`  
上传体积 954.29 KiB / gzip 191.52 KiB。绑定列表里只有 D1 `RELAY_DB`，没有明文变量，也没有 Secret 的值。脚本里出现的只是环境变量**名字**。

要部署的模块：

- 文件：`index.js`
- SHA-256：`144542cca4dd9752611f100c712f708cd79915fd3be965bb5c433ded6e7d95a2`

副本和说明放在：

- `/opt/cursor/artifacts/feishu-pilot-url-verify/`
- `/cursor/stores/self/feishu-pilot-url-verify/`

正式部署不要用这份预打包文件去改线上配置，也不要 `wrangler deploy` 仓库里的 `wrangler.toml`（那份 D1 仍是占位符，`[vars]` 会覆盖线上的 App ID 和安全开关）。用本次提交里的 `worker/wrangler.pilot-deploy.toml`，并且必须带 `--keep-vars`。见产物目录里的 `DEPLOY_THIS.md`。
