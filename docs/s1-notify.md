# S1 / Linux：DSH 任务结束自动回执

本分支将 S1 已上线的 Hub 通知队列、MCP 派发与 Linux 接收器放在同一个 DSH Adapter 插件包内。任务成功、取消或失败（含超时）后，接收器通过正在运行的 Codex App Server 向原聊天投递回执。接收器先验证回读证据，再以有效租约 ACK；提交结果不明确时保留待核，不盲目重发。

Hub 同时保留了已验收的共享 FIFO、attached-session 续跑、注册路由和预设失败回执修复；它们是 S1 使用现有 DSH 宿主所需的兼容功能。

这是 Linux/S1 部署路径，不包含 Windows Desktop Queue 的原生来源授权、单聊天白名单或其生产计划任务。安装插件不会自动注册接收器或开启通知，不自动改动现有策略。S1 线上配置为 `quiet`；新环境按第 2 节设置相同策略，源码缺省仍为 `auto_finish`。

## 1. 构建同一个可部署插件包

需要 Node.js 24、Git 和 pnpm 11.21.0。以普通用户执行：

```bash
git clone --branch feat/s1-task-end-notify https://github.com/zjj84806519/dsh-codex-adapter.git
cd dsh-codex-adapter
corepack pnpm install --frozen-lockfile --ignore-scripts
corepack pnpm test
corepack pnpm run build
corepack pnpm run smoke:pack
npm pack
```

输出 `zoraxylia-dsh-codex-adapter-0.1.46.tgz`。该分支仍沿用基线插件版本，部署时应同时记录 Git commit 和文件 SHA-256，不要仅凭 `0.1.46` 判断是否包含通知功能。此分支未发布到 npm，直接安装 npm 同名版本不会获得这里的新功能。

将这份 tgz 同时用于 **DSH 宿主的插件安装** 和 **S1 的接收器/MCP 安装**，避免只更新 Hub 或只替换 MCP。在 DSH 宿主执行 `dsh plugin --profile desktop add /absolute/path/zoraxylia-dsh-codex-adapter-0.1.46.tgz`（将 profile 和路径换成实际值），或按现有 profile 的本地包安装流程导入 tgz，在维护窗口备份旧插件并排空任务后重载。宿主依赖继续由 DSH 提供；不要把 S1 的 `lib/server.mjs` 覆盖到 Hub 的 `src/hub/index.mjs`。

`lib/client.js`、`lib/server.mjs`、`lib/mapped-server.mjs` 随源码一起提供；构建和 `npm pack` 会重新生成，安装后不需要在生产机编译。包内 `src/hub/index.mjs` 是 Hub 插件入口，`lib/server.mjs` 是 Codex MCP，`src/notify/receiver.mjs` 是 Linux 常驻接收器。

## 2. 先打通 Hub 与 S1

Hub 必须通过认证，`GET /_dsh/dsh-adapter/ping` 返回 `shared_queue: true` 和 `notify_queue: true`。沿用现有受信任的 Hub token 和仅回环监听的 SSH 隧道；远端 Hub 的 token 安全同步到 S1 当前用户的 `~/.config/dsh-adapter/hub-token`，目录权限 700，文件 600。不要在聊天或命令参数中输出 token。

以下用 `http://127.0.0.1:17446` 表示 **S1 上的隧道端点**；应替换成自己的配置，而非硬编码 DSH 宿主实际监听端口。隧道必须稳定，不能向公网暴露 Hub。先在 Hub 的 DSH Adapter 设置中将 Codex wake strategy 设为 `quiet`（或保留已有的 quiet 配置），再确认旧 `quiet` 派发可用。代码层面保留已验收版的 `auto_finish` 缺省，不因安装接收器自动改策略。

在 S1 将包解到有版本的持久目录，勿用 `/tmp`：

```bash
RELEASE="$HOME/.local/share/dsh-codex-adapter/releases/s1-notify-COMMIT"
mkdir -p "$RELEASE"
tar -xzf /path/to/zoraxylia-dsh-codex-adapter-0.1.46.tgz -C "$RELEASE" --strip-components=1
cd "$RELEASE"
node scripts/configure-s1-mcp.mjs --hub http://127.0.0.1:17446 --dry-run
```

直接使用 Hub 本地工作区时，执行去掉 `--dry-run` 的命令。Remote SSH 项目则使用下一节的 `--mapped`。

配置脚本更新当前用户 `~/.codex/config.toml` 的 `mcp_servers.dsh-adapter` 及其 env，其他 MCP 表（包括运行时管道配置）保留，并生成权限 600 的原配置备份。旧 adapter 表内自定义 env 会被替换，请先检查和备份。它固定当前 Node 的绝对路径，因此换 Node 安装目录后要重新配置。自定义 `CODEX_HOME` 的环境需手工将相同配置写入实际使用的配置目录；不要误写默认目录。

### Remote SSH 工作区映射（S1 项目 / 远程 DSH 宿主）

在 `~/.config/dsh-adapter/workspace-map.json` 保存 Linux 项目根目录到 **已经在 DSH 注册的** Windows 工作区目录的 JSON 映射，例如：

```json
{
  "/home/alice/projects/demo": "D:\\workspaces\\demo"
}
```

然后执行：

```bash
node scripts/configure-s1-mcp.mjs --hub http://127.0.0.1:17446 --mapped --dry-run
node scripts/configure-s1-mcp.mjs --hub http://127.0.0.1:17446 --mapped
```

`lib/mapped-server.mjs` 只在 Hub 模式工作，按最长匹配的真实 Linux 根目录选择已注册工作区，并向 worker 提供 Remote SSH 操作说明；不会把 Linux 路径当成本机 Windows 路径执行。DSH 的 Remote SSH 工具和对应主机/项目需要事先可用。MCP 的请求元数据保持原样转发。

## 3. 注册接收器并安装用户服务

在运行 Codex 的**同一个 Linux 用户**下执行。先确认此版本 Codex 支持 `codex app-server proxy`，并能访问当前 Codex App Server 的控制 socket。单独从磁盘读取聊天的第二 App Server 不能替代这个条件。Codex CLI 和 App Server 应使用相同账户及兼容版本、相同 Codex home；自定义环境需将对应 `CODEX_HOME` 等变量显式配置到用户服务，安装器不自动继承交互 shell 的所有环境。

```bash
node scripts/install-s1-notify.mjs --register \
  --hub http://127.0.0.1:17446 \
  --receiver s1-myhost-myuser \
  --codex /absolute/path/to/codex --install
systemctl --user status dsh-notify-receiver.service
node scripts/install-s1-notify.mjs --status
```

每个独立 Codex 用户环境使用不同 `receiver_id`。注册得到的 token 仅保存在 `~/.config/dsh-adapter/notify.json`（600），不要复制到公开仓库。**重复 `--register` 会轮换 token**；升级或重启不能用反复注册代替。服务引用当前 release 的接收器和当前 Node 的绝对路径，`PATH` 包含 Codex shim 所需的 Node，`PrivateTmp=false` 保证能访问宿主 `/tmp` 下的控制 socket。

注册不等于聊天绑定。S1 的绑定是“当前用户环境 → receiver”；每次 notify 派发另外保存“dispatch → receiver + 原聊天 UUID”路由。新聊天只要加载同一 MCP、宿主能提供聊天来源，就能显式 notify，无需修改 Windows 单白名单。缺少来源或 binding 时会拒绝 notify。它依赖受信任的本机 MCP 客户端，并非 Windows 原生管道身份认证边界；不要向不可信独立客户端开放此 MCP，也不要用工具参数手填别人的聊天 UUID。

## 4. 开启、关闭与日常使用

在加载新 MCP 的 S1 聊天中要求：“请用 DSH 后台执行这个任务，`wake_strategy=notify`，完成后回执到当前聊天。” 对应工具调用：

```json
{
  "task": "执行一个只读检查并报告结果",
  "cwd": "/home/alice/projects/demo",
  "tier": "flash",
  "wake_strategy": "notify"
}
```

工具是 `dsh_spawn_worker`，不要传 `codex_thread_id`，由宿主来源确定原聊天。`notify` 是显式按任务开启；普通任务省略该参数沿用 Hub 的现有设置；按第 2 节设为 `quiet` 后即为静默。关闭当前任务的自动回执用 `wake_strategy=quiet`；`auto_finish` 保留旧行为。不要为试用功能修改全局默认策略。已经派发的 notify 不会因后续任务改用 quiet 而被撤销。

临时暂停投递：`systemctl --user stop dsh-notify-receiver.service`。恢复：`systemctl --user start dsh-notify-receiver.service`。停止并取消自启：`systemctl --user disable --now dsh-notify-receiver.service`。这些操作保留 Hub pending、绑定与去重状态；不是清空通知。若要完全不再接收，先停止新增 notify，再等待或处置已有待核记录。

## 5. 验收、故障与升级回滚

先在独立新聊天验证来源、旧 quiet、成功 hostname、running 后取消、Hub 超时三种终态。每条核对 job ID、dispatch ID、原聊天精确回读条目、Hub ACK；旁路聊天应为零。暂停接收器时任务应在 Hub pending，恢复后补投一次。接收器重启后应只补 ACK，不能再次创建同一回执。CLI 接受或进程退出码不等于已送达。

日志位于 `~/.config/dsh-adapter/notify-receiver.log`；也可用 `journalctl --user -u dsh-notify-receiver.service`。检查 binding、`notify-routes/`、接收器状态/待核文件及 Hub 队列，但不要删除它们来“重试”。控制 socket 不可访问、租约/owner 不匹配、精确回读不足时应保留待核并定位，不自动重发。

升级前备份插件、MCP 配置、服务 unit、binding、route 和接收器状态（含权限），记录当前 release 和 Hub 加载路径。停止新 notify，排空运行任务及 pending；暂时停止用户服务后切换新 release 的 MCP 和 unit，保留旧 binding/token 与状态，`systemctl --user daemon-reload` 后启动，重载 Codex MCP 并复验 quiet 与 notify。**升级不必重新注册 receiver**：从新 release 执行 `node scripts/install-s1-notify.mjs --install --codex /absolute/path/to/codex` 即可用现有 binding 重建服务，不发注册请求、不轮换 token。该命令会启用并启动服务，务必先备份 unit 并在维护窗口执行。

回滚先关新增 notify、停接收器，再恢复旧插件/MCP/unit（同时恢复权限），保留现有待核状态与 Hub 路由，重载服务并复测 quiet。生产维护应由本机拥有者操作，不要让依赖同一 Hub 的 worker 停掉自己。

开发验证使用 `pnpm test` 和 `pnpm run test:s1`：预加载器在模块导入前隔离 home/storage；`test:raw` 不做该隔离，不应在生产用户环境运行。`pnpm run smoke:pack` 实际安装 tarball，并验证 Hub/接收器文件、安装入口以及 source/bundled/mapped 三个 MCP 的协议握手。
