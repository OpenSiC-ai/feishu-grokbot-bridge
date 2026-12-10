> 试点阶段的记录，不是安装步骤。安装见 [docs/install](install/01-cloudflare.md)。

# 真实单次出站证据与仍缺的部分

时间均为 2026-11-22，北京时间。

## 已发生的一次真实发送

这不是本仓库测试跑出来的，是当时线上窗口里的一次操作。Worker 没有读消息正文，也没有把飞书返回的 message_id 存下来。不能据此说已经独立看到飞书界面上的那条回复，也不能复述全文。

| 时间 | 记录 |
| --- | --- |
| 14:52:01 | 非 synthetic 的单聊 capability，Grok dispatch accepted，HTTP 200 |
| 14:52:47 | 唯一一次 outbound `sent`，`reply_completed=true` |
| 05:47–14:53 | 整个窗口里只有这 1 次 sent |
| 14:53:05 | 已恢复 `RELAY_DRY_RUN=true`，`RELAY_GROK_DISPATCH_LIVE=false`，`RELAY_FEISHU_EGRESS_LIVE=false`，`ENABLE_PILOT_SYNTHETIC_INGRESS=false` |

蒋思橙侧称这次是严格一次固定回执，`ok=true`、`dryRun=false`。该说法来自该侧，不是 Worker 保存的正文。Aaron 后来亲自确认他在飞书界面看到了这一次回复。这仍是一次固定回执，不是连续自然对话，出站随后已关闭。

窗口从约 05:47 开到 14:53，大约 9 小时，是等人把开关关回去。当时的代码要求 `RELAY_LIVE_UNTIL_MS`：没有合法的未过期截止时间，真实派发和飞书出站不会发出。那一版不能代替有人在到期前把开关关掉，也不允许「开关开着、没有截止时间」一直放行。时间窗口门控现已移除；是否发请求只看四个开关，现网若仍写着 `RELAY_LIVE_UNTIL_MS` 也不会再据此关窗。

## 三种证据不要混

| 种类 | 是什么 | 不是什么 |
| --- | --- | --- |
| 代码测试 | `cd worker && npm test`，本地 mock | 不是飞书，也不是生产 |
| 安装演练 | `node connector/drill-install.mjs` | 没有真实账号，没有第二套已存在的 Bot |
| 上面这一次 sent | 线上窗口里的一次 p2p 固定回执；Aaron 确认界面看到了 | 不是连续自然对话，没有 Worker 侧全文，没有第二次发送 |

仍未验证：那一次回复的全文、飞书 message_id、连续自然对话、群 @ 的真实往返、第二个 Bot 的真实配对。把 `RELAY_LIVE_UNTIL_MS` 配到生产后的到期行为已不再适用，因为该门控已移除。界面是否出现过这一次，Aaron 已亲自确认。
