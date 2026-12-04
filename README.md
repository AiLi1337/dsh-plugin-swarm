# dsh-plugin-swarm

将 Antigravity 的 `/swarm` 多智能体协作机制适配到 **DeepSeek Harness (`dsh`)** 的零依赖 Cordis 插件。

## 安装方式

### 方式一：在 DSH 桌面端 / Web 端一键安装（推荐）

1. 打开 DeepSeek Harness → 左侧栏 **插件** → 点击右上角 **+ 添加插件**。
2. 直接粘贴本仓库地址并点击 **安装**：
   ```text
   https://github.com/AiLi1337/dsh-plugin-swarm
   ```
   （或 `github:AiLi1337/dsh-plugin-swarm`）
3. 安装完成后重启 DeepSeek Harness 即可生效。

> 本插件零构建脚本（无 `prepare` 钩子）、零外部 npm 运行时依赖，可直接从 GitHub 安装而不会触发 pnpm `allowBuilds` 拦截。

### 方式二：通过 CLI 安装

```bash
# Desktop profile
dsh plugin --profile desktop add github:AiLi1337/dsh-plugin-swarm

# 或 Web profile
dsh plugin --profile web add github:AiLi1337/dsh-plugin-swarm
```

---

## 核心能力

- **`/swarm` 斜杠命令**：在当前会话启动 Coordinator 模式、查看状态、浏览消息板、手动发帖、停止或清理工作区。
- **共享消息板 + `@mention` 零消耗休眠唤醒**（`swarm_board` 工具）：
  - 所有成员通过公共消息板协作；空闲 worker 处于 `waiting` 状态不消耗 token，只有被 `@name` 或 `@all` 提及才会被事件唤醒。
  - 若 worker 在某个回合忘记调用 `swarm_board` 而直接输出文本，插件会自动将其最终回复中继到消息板并 `@` 其创建者，避免 Coordinator 空等。
  - 重启 `dsh` 后历史消息板与成员列表完整保留；处于 `stopped` 状态的 worker 被 `@mention` 时自动冷恢复（`ctx.agents.resume`）。
- **完整 Worker 生命周期管理**（`swarm` 工具）：
  - `add`：支持单 worker、同构多副本（`n`）和分片任务组（`tasks`），支持从 `coordinator` 或其他 worker `fork` 对话上下文。
  - **工作区隔离**：`inherit`（共享目录，适合阅读/验收）、`share`（`git worktree` 共享对象库，零重复占用，适合并发改代码）、`branch`（独立本地 `git clone`）。所有隔离工作区统一托管在 `~/.dsh/swarm-workspaces/`，不污染原仓库 `git status`。
  - `models` / `model`：列举当前 `ctx.llm` 所有可用渠道模型，支持为每个 worker 单独绑定模型，以及中途动态切换模型并保留完整对话历史。
  - `kill`：永久终止 worker 并清理其 `share`/`branch` 工作区（权限隔离：Coordinator 可终止任意 worker，worker 仅可终止自己拉起的 helper）。
  - **防停滞自动巡检（Monitor）**：全员卡死超过 90 秒自动在消息板提醒 `@coordinator`（可通过 `/swarm monitor off` 关闭）。
- **右侧栏实时 Swarm 看板**（`dsh web` / `dsh desktop`）：
  - 在右侧栏 Guide → **Swarm 多智能体看板** 打开，SSE 实时推送成员状态、模型、分支与消息板流，并支持人类直接在面板点击 `@` 成员发帖、一键启动或终止 worker。

---

## 常用指令

```text
/swarm <任务目标>          启动 Swarm，当前会话作为 Coordinator 拆解并派工
/swarm status              查看成员状态、绑定模型与工作区
/swarm board [N]           查看最近 N 条消息板记录
/swarm post @worker <消息> 以人类身份在消息板发帖并唤醒指定成员
/swarm title <标题>        设置 Swarm 标题
/swarm monitor on|off      开启/关闭防卡死巡检
/swarm stop                停止活跃 worker（保留历史与工作区）
/swarm clear               终止所有 worker 并清理全部隔离 worktree/clone
```

## License

MIT
