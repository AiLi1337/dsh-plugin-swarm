# dsh-plugin-swarm

将 Antigravity 的 `/swarm` 多智能体协作体验完整适配到 **DeepSeek Harness (`dsh`)** 的零依赖 Cordis 插件。

## 安装与更新

### 方式一：在 DSH 桌面端 / Web 端一键安装（推荐）

1. 打开 DeepSeek Harness → 左侧栏 **插件** → 点击右上角 **+ 添加插件**（如已安装旧版，请先卸载旧版再安装新版）。
2. 粘贴本仓库地址并点击 **安装**：
   ```text
   https://github.com/AiLi1337/dsh-plugin-swarm
   ```
   （或 `github:AiLi1337/dsh-plugin-swarm`）
3. 安装完成后重启 DeepSeek Harness 即可生效。

> 本插件零构建脚本（无 `prepare` 钩子）、零外部 npm 运行时依赖，可直接从 GitHub 安装而不会触发 pnpm `allowBuilds` 拦截。

### 方式二：通过 CLI 安装

```bash
dsh plugin --profile desktop add github:AiLi1337/dsh-plugin-swarm
# 或
dsh plugin --profile web add github:AiLi1337/dsh-plugin-swarm
```

---

## 核心能力（v0.2.0 — 完整对标 Antigravity `/swarm`）

- **实时运行状态 + 流式思考过程 + 工具调用追踪（实时追踪 Inspector）**：
  - 实时挂钩 DSH `agent/assistant-stream` 与 `session/event`，每个成员卡片即时显示精准阶段：**深度思考中** / **调用工具 (`bash`/`read_file`/…)** / **生成回复中** / **已完成 (`[done]`)** / **休眠待命 (0 tok)** / **出错**，并附带实时计时器、步数、Token 统计以及 **2 行实时思考/命令预览**。
  - 点击任意成员卡片进入 **思考追踪** 视图：实时流式观看成员的完整 **思考内容（Thinking）**、**工具调用参数与输出**、**助手回复**，并支持直接在面板中 **切换模型**、**中断当前回合**、**定向发消息唤醒**、**终止 worker**，或一键点击 **原生窗口** 在 DSH 内置侧栏打开该 worker 的完整原生聊天视图！
- **顶部状态岛联动（Session Island）**：
  - 即使右侧栏收起，DSH 顶部会话状态岛也会实时显示正在运行的 Swarm 成员与当前动作；点击即可自动展开右侧 Swarm 看板并跳至该成员的思考追踪页。
- **Swarm 概览视图（对标 `swarm_pane`）**：
  - 支持 Coordinator 通过 `swarm({ action: "plan", ... })` 发布目标摘要、成员简短任务与结果导向工作分组（Threads）。
  - 自动识别消息板中的 `Screenshot: <绝对路径> | <说明>` 并在概览页渲染视觉进度时间线（点击可放大预览）。
- **共享消息板、频道与 `@mention` 零消耗休眠唤醒**（`swarm_board`）：
  - 支持 `#main` 及自定义区域频道（`swarm({ action: "channel", op: "create" | "list" | "subscribe" | "unsubscribe" | "archive" })`）与 `@#channel` 频道广播。
  - 支持编号组 `@coder` 批量唤醒/终止 `coder-1..k`，支持 `[done]` 完成标记与自动中继防漏发。
- **完整 Worker 生命周期与安全模型继承**（`swarm`）：
  - 默认严格继承主会话（Coordinator）当前生效模型，采用 DSH 0.2.2+ 官方 `agent.model.select()` 进行动态切模型与余额/限流自动回退，保留完整上下文。
  - 工作区隔离：`inherit`（共享目录）、`share`（`git worktree`）、`branch`（独立本地 `git clone`），统一托管于 `~/.dsh/swarm-workspaces/`。
  - 智能防卡死巡检（对标 `swarm_monitor`）：检测未响应的 `@mention` 先重 ping 一次，再升级提醒 `@coordinator [stall]`，Coordinator 发布 `[done]` 后自动休眠。

---

## 常用指令

```text
/swarm <任务目标>          启动 Swarm，当前会话作为 Coordinator 拆解并派工
/swarm status              查看成员实时阶段、工具、Token、模型与工作区
/swarm board [N]           查看最近 N 条消息板记录
/swarm post @worker <消息> 以人类身份在消息板发帖并唤醒指定成员
/swarm title <标题>        设置 Swarm 标题
/swarm monitor on|off      开启/关闭防卡死巡检
/swarm stop                停止活跃 worker（保留历史与工作区）
/swarm clear               终止所有 worker 并清理全部隔离 worktree/clone
```

## License

MIT
