# Tree反代（@local/dsh-trae）

把 **TRAE CN / SOLO CN** 账号的模型额度接入 DSH 模型菜单（provider: `trae-cn`，显示名 **Tree反代**）。

这是一个独立的 DeepSeek Harness 插件：不依赖任何其它插件，账号与凭据只保存在自己的状态文件里。

## 两个关键设计

| 问题 | 做法 |
| --- | --- |
| 多账号互相顶掉 | 账号与凭据存在本插件自己的 `$DSH_HOME/dsh-trae/state.json`（0600），每个账号独立凭据、独立刷新，账号数无上限，不与其他插件共享任何文件 |
| 反代报 `4011` 非官方客户端 | 走 `POST /api/agent/v5/generate`（明文 JSON + SSE）；`X-Device-Id` 派生为 15 位纯数字、`X-Machine-Id` 派生为 64 位 hex（`cnChatDevice`），请求头对齐 `Trae/3.4.38` |

## 功能

- **模型菜单**：注册 provider `trae-cn`，`listModels` 从 `POST /api/ide/v1/get_detail_param` 拉目录（过滤配置占位/辅助模型），带上下文长度、多模态标记与**积分倍率**（`display_contact_config` 为 JSON 字符串，解析 `consumption_rate.data.rate` / 活动优惠价 / 原价，模型描述显示 `积分 x0.11(原价 x0.22)`）。
- **流式对话**：v5 SSE → DSH `StreamChunk`（text / reasoning / tool-call / usage / finish），`usage` 在 `finish` 之前，`inputTokens` 扣减缓存。
- **异常收尾**：上游未发 `request_completion` 就断开时发 `finish{reason:{kind:'error'}}`（而不是伪装成 `stop`），避免任务半途被误判为完成。
- **工具调用**：DSH 工具 schema → `run_context.capabilities`（`mcp_codex_` 前缀 + 清洗工具名），流内还原原始工具名与 JSON 参数。
- **多轮 / 工具结果**：同一 DSH 会话内按 `sessionId + 模型` 缓存 v5 原生上下文（`context_id` + `history_id_list`），下一步的 tool 结果走 `input.tool_results` 续轮、新用户消息走 `input.user_message` 续轮（不带 `run_context`，实测带上会 400 4001），上下文失效（4001 等）时自动回退为完整 transcript 重开；首次/回退时历史转写为 `## Conversation Transcript`（上限 120000 字符，**保留首部任务目标 + 尾部最新工具结果与最新用户消息**）；system/developer 进 `run_context.base_render_context.raw_rules`。
- **退化回复兜底**：上游正常 `stop` 但只有 reasoning、既无文本也无工具调用时，自动在同一上下文续写（最多 2 次）；仍为空则报 `EMPTY_RESPONSE` 错误，绝不把它当成任务完成。
- **账号轮换**：默认**每次对话轮询轮换**池内账号（`rotateEveryTurn`，游标持久化）；401/403 → 鉴权冷却 1h；429 / 4011（非 U002）→ 限流冷却 30min；失败自动换下一个账号（默认最多 3 个，可配）。
- **参数自愈**：HTTP 400 先去掉 `mode_type` 重试，再 `solo_agent_lite` → `solo_agent_remote`；HTTP 500 也翻 remote。记住成功过的 agent 类型。
- **token 自动刷新**：过期或临期 1h 自动 `ExchangeToken`，只更新该账号。
- **登录**：网页 OAuth（`https://www.trae.cn/authorization?...`，本地回调 `127.0.0.1:18080/authorize`，端口占用时自动换随机端口）。
- **账号备份与恢复**：一键导出含全部凭据的备份到 `~/.dsh/dsh-trae/backups/`（0600），在设置面板列出并一键恢复（默认按 uid 合并去重，不覆盖已有账号）。
- **设置面板**：DSH 设置页新增「Tree反代」分区，支持登录、启用/停用、删除、单刷/全刷、刷新模型目录、粘贴 JSON 导入凭据、改默认 agent 类型 / Max 模式 / 每次对话轮换 / 最多尝试账号数、备份与恢复。

## 安装

用 DSH 的 plugin_manager 安装本目录（不要手写 profile 的 package.json / cordis.patch.yml）：

```
plugin_manager install_bundle  <绝对路径>/dsh-connect-trae
```

安装后设置页会出现「Tree反代」分区；模型菜单里选择 provider `trae-cn` 下的模型即可。

## 使用

1. 打开 DSH 设置 → Tree反代 → 点「登录 TRAE」，在浏览器里完成登录（回调地址 `http://127.0.0.1:18080/authorize`）。
2. 登录成功后账号出现在列表里，凭据自动保存并开始可调度。
3. 也可以直接粘贴单账号凭据 JSON 导入（每个账号独立保存，不覆盖其它账号）。

## 状态文件

`$DSH_HOME/dsh-trae/state.json`（默认 `~/.dsh/dsh-trae/state.json`），含 `settings`、`accounts`（每个账号带独立 credential）、`models`、`catalogUpdatedAt`。权限 0600，目录 0700。**该文件含 token，请勿提交或分享。**

## 本地 Web API（同源，仅回环）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/dsh-trae/status` | 账号列表（脱敏）、设置、模型数、进行中的登录、`version`、`lastReload` |
| POST | `/api/dsh-trae/reload` | 热重载插件：用磁盘上的新代码替换运行中的实例（202 后台执行，失败回滚旧代码） |
| POST | `/api/dsh-trae/login/start` | 开始登录，返回 `{ loginUrl }` |
| POST | `/api/dsh-trae/login/cancel` | 取消登录 |
| POST | `/api/dsh-trae/account/remove` | `{ id }` |
| POST | `/api/dsh-trae/account/toggle` | `{ id, enabled }` |
| POST | `/api/dsh-trae/account/refresh` | `{ id }` 单刷，或 `{}` 全刷 |
| POST | `/api/dsh-trae/catalog/refresh` | 刷新模型目录 |
| POST | `/api/dsh-trae/account/import` | `{ credential }` 导入凭据 |
| POST | `/api/dsh-trae/settings` | 改设置（含 `rotateEveryTurn`） |
| GET | `/api/dsh-trae/backup` | 导出当前完整账号/设置/目录 JSON |
| GET | `/api/dsh-trae/backup/list` | 列出本机已保存的备份文件 |
| POST | `/api/dsh-trae/backup/export-file` | 写入一份备份到 `backups/`（0600） |
| POST | `/api/dsh-trae/backup/import-file` | `{ path, mode }` 从 `backups/` 恢复 |
| POST | `/api/dsh-trae/backup/restore` | `{ data, mode }` 直接恢复备份内容 |

## 测试

```bash
node tests/unit.test.mjs            # 纯逻辑单测，不联网
node tests/fake-adapter.test.mjs    # 适配器集成测试（假 fetch 模拟 v5 SSE，覆盖续轮/退化 stop/上下文回退）
node tests/smoke.mjs                # 实测 v5/generate：读 $TRAE_SMOKE_CREDENTIAL 指定的凭据 JSON 文件，状态写临时目录
```

## 备注

- `4011` 的两种来源：`access_rejected [U002]` 是旧 v3 路由级封禁（本插件不走 v3）；真限流 4011 不带 U002，按账号冷却换号处理。
- `X-Harness: true` 与官方 UA/版本号是 v5 链路要求的客户端标识，缺一或设备号格式不对都会触发 4011。

## 许可

MIT
