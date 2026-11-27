# dsh-safe-restart

[English](./README.md)

**面向 DeepSeek Harness (`dsh web`) 的零断流金丝雀预检、等回合结束平滑切换与 `ds-harness-remote` 远端重连保底自动回滚 Skill。**

当你通过手机 5G（`DSH Go` / `ds-harness-remote`）或网页让 Agent 帮你装插件、改配置并重启 `dsh web` 时，如果让 Agent 临场手敲 `kill` 或临时拼凑重启脚本，极易踩中三类致命坑：
1. **半截自杀**：话还没发完就把宿主进程杀了，手机端直接断流卡死；
2. **盲切失联**：新插件或配置有错，一杀老进程就再也起不来，人在外面连远程修的机会都没有；
3. **鉴权误判**：漏处理 `dsh web` 的 `/?token=... -> 303 See Other -> Set-Cookie -> HTTP 200` 握手流程，把正常新实例误判为 `401` 反复错杀。

`dsh-safe-restart` 把所有危险操作收敛进一个**零外部依赖的 Node 标准库确定性脚本**（`scripts/safe-restart.mjs`），配合 `SKILL.md` 强制规范 Agent 按 4 步标准动作执行。

---

## 核心特性

1. **放入即热生效，平时零上下文开销**：放进 `$DSH_HOME/skills/dsh-safe-restart` 或 `~/.agents/skills/`，DSH 内置的 `chokidar` 文件监听秒级识别，连第一次重启都不用；平时不占任何 Tool Schema Token，仅在涉及插件更新/重启时按需加载。
2. **零打扰金丝雀预检 (`preflight`)**：绝不先杀在线服务！自动构造隔离的临时 `DSH_HOME`（软链复用 `node_modules`，但**刻意不拷贝 `ds-harness-remote` 配对凭证**，绝不顶掉你正在连着的 5G Remote 会话），在随机端口实测完整启动与 Cookie 鉴权握手。新包有问题当场拦截报错，线上连接纹丝不动。
3. **感知 `turn/end` 的后台守护切换 (`schedule-switch`)**：使用 Node 原生 `zlib.zstdDecompressSync` 盯住当前会话的 `.v4.jsonl.zstd` 事件流（最长宽限 5 分钟，空闲则立即切换），确认本轮回复彻底落盘并留足 `1.5s` 推送缓冲后，才在净化环境变量的独立守护会话中执行切换。
4. **本地 HTTP + Remote 在线双门禁与秒级回滚**：切换后同时强校验本地 `HTTP 200` 与 `ds-harness-remote` 信令重连（`server control connection online`）；任一指标失败或超时，自动杀掉坏实例、一键还原 `snapshot` 快照并拉起旧版，同时把报错现场写入 `last-switch.json` 供随时排查。

---

## 安装方式

### 方式一：Skill 目录直装 / `npx skills`（即放即生效，推荐）

```bash
# 通过 skills CLI 安装：
npx skills add weijiafu14/dsh-safe-restart

# 或直接复制到当前 DSH_HOME/skills：
mkdir -p "${DSH_HOME:-$HOME/.dsh}/skills"
cp -R ./dsh-safe-restart "${DSH_HOME:-$HOME/.dsh}/skills/dsh-safe-restart"
```

### 方式二：作为 DSH 插件包安装（双栖兼容）

```bash
dsh plugin --profile web add -w ./dsh-safe-restart
```

---

## 标准 4 步命令参考

```bash
# 1. 查看当前在线 PID、Remote 状态、最近快照与上次切换结果
node scripts/safe-restart.mjs status

# 2. 改动插件或配置前，先打好已知健康的回滚快照
node scripts/safe-restart.mjs snapshot --label "before-upgrade"

# 3. 隔离环境随机端口金丝雀预检（不碰在线服务与 Remote 连接）
node scripts/safe-restart.mjs preflight

# 4. 预检通过后，挂载等本轮 turn/end 落盘再切换 + 失败自动回滚守护进程
node scripts/safe-restart.mjs schedule-switch --snapshot-id <snapshotId>
```

## 开源许可证

[MIT](./LICENSE)
