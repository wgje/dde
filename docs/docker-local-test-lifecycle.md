# 本地 Docker / Supabase 测试栈运维

适用于本地测试环境的创建、启动、停用、恢复，以及 Docker Engine/WSL 资源故障。常驻规则以根目录 `AGENTS.md` 为准；本文提供操作步骤。所有清单和测量均须按当前现场刷新。

## 启动前：确认归属与容量

1. 用 `docker ps -a` 核对现有容器。给本次任务使用独立 project ID，记录任务/工作目录、容器 ID、用途、启动时间、卷挂载和预期结束时间；能设置 label 时同时标明任务归属。容器名称或旧日期只能作为线索，不能证明已闲置。
2. 记录系统可用内存、WSL 实际 `.wslconfig`、当前容器统计及重启循环。默认同一时间只运行一套临时 Supabase 栈；增加一套前，先确认已有服务的归属和资源余量，启动后立即复测。数据库、Realtime、Analytics、Studio 等组件会叠加开销。
3. 只启动场景所需组件；按本机已安装 CLI 的帮助核实排除组件的能力。不要为通过测试移除场景依赖。需要常驻的开发环境应独立标记，不与一次性迁移/失败注入/E2E 栈混用。
4. CLI 可能为自动生成的容器配置 `unless-stopped`。临时栈创建后按精确 ID 检查并设置 `restart=no`；CLI 重建容器后重新核对。持久开发栈需要重启策略时单独记录。
5. 创建资源前落实 `try/finally` 或等效退出处理；正常、失败、中断都应停用本任务栈。异常退出后应报告未完成的清理，并在后续恢复时按清单处理。

只读命令示例（Docker CLI 可用时）：

```powershell
docker version
docker ps -a --format '{{.ID}} {{.Names}} {{.State}} {{.Status}}'
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}'
# 精确 ID 替换占位符；只导出必要字段，避免完整 inspect 泄露 Env 内凭证。
docker inspect --format '{{json .HostConfig.RestartPolicy}}' <container-id>
docker inspect --format '{{json .Mounts}}' <container-id>
```

完成条件：任务归属清单可读、临时容器重启策略已核对、所需组件健康、没有新增重启循环或内存压力。

## 结束或精简：停止运行，保留恢复能力

1. 刷新容器 ID、任务归属和使用状态。只处理本任务创建的对象，或用户已授权且确认不被其他任务使用的对象；保留未知对象，不用全局匹配直接批量停止所有 Supabase 容器。
2. 写操作前保存精确 ID、名称、原运行状态、原重启策略（含失败重试次数）、挂载关系及归属。记录只保留必要字段；不要把容器环境变量、访问令牌或数据库内容写入聊天/仓库。挂载清单不是数据库备份。
3. 对目标精确 ID 先关闭自动重启，再依次正常停止应用和数据库。给数据库合理的退出时间并记录异常退出；不要把停止命令退出码作为数据完整性的证明。已有重要数据需要删除或变更存储时先安排有效备份和验证。
4. 逐个读回状态、重启策略、容器身份与挂载关系，确认目标已停止且不再重启；复测保留服务、Engine 请求和内存。停用时保留容器、镜像、数据库卷。资源优化不使用 `system prune`、`volume prune`、`down -v`、`wsl --unregister` 或 factory reset。
5. 保存按组恢复说明。恢复前再次比较现有身份与保存清单，有漂移先重新评估；每次只恢复一组及其必要依赖，检查健康和资源后再处理下一组。

精确操作示例（已完成前置核对与清单保存后）：

```powershell
docker update --restart=no <exact-container-id>
docker stop --time 60 <exact-application-container-id>
docker stop --time 60 <exact-database-container-id>
# 按保存值逐个恢复策略，再启动该组之前处于运行状态的容器。
docker update --restart=<saved-policy> <exact-container-id>
docker start <exact-container-id>
```

完成条件：本任务临时栈已停止、无重启循环、原身份/挂载保留、恢复信息可用。无法清理的对象必须列为未完成项，不能用静默遗留常驻栈结束测试。

## Engine 500 / WSL 超时 / 内存耗尽

1. 分别检查 Desktop 状态、限时 `docker version`/容器列表和 WSL 命令。诊断进程设置外部超时（例如 10–30 秒），超时后只结束该诊断客户端，不重复堆叠启动/关闭命令。Desktop 的 `running` 不等于 Engine API 可用。
2. 查看主机可用内存、进程工作集、实际 `.wslconfig` 及 Docker/WSL 内核日志。寻找 `global_oom`、`Out of memory`、`Killed process` 等时间相关记录；区分 Windows 进程占用、WSL 上限、容器负载和 Linux 缓存。`docker stats` 与 `vmmemWSL` 的统计口径不同，不能相互代替。
3. CLI 的 “check if the server supports the requested API version” 是报错提示，不是版本不兼容的证据。先记录客户端/服务端版本和 Engine 健康检查，结合容器恢复、存储及 OOM 日志判断；不要反复修改 API 版本掩盖资源故障。
4. 能管理容器时，先按归属清单减少不需要的历史测试栈，再检查 Engine 响应。需要重启 WSL/服务时确认影响范围：全局 WSL 关闭或 WslService 重启会中断 Ubuntu 等其他发行版；先确认工作已保存或取得针对该中断的授权。容器重建/重启后刷新 PID 与身份，不复用旧 PID。
5. 内存上限调整仅作为有备份的临时恢复措施，须有主机余量；不能替代减少并行负载。记录原值、临时值和生效条件，恢复后回退或明确新的约定。`.wslconfig` 的更改通常需 WSL 重新启动才生效，不为立即降上限再次中断保留服务。
6. 以 Windows Docker CLI 的 Engine 查询、容器列表、目标重启策略、保留服务健康和资源读回验证恢复；分别报告配置修改与实际运行结果。Engine 恢复不代表 MCP Gateway/容器写工具已接通，MCP 需要另做工具发现与实际调用验证。

## 本机 Docker MCP 参数与就绪检查

本机 `local_docker_host` 当前实现为 1.3.0（2026-11-28 修复）；验收必须在报错的同一聊天直接调用 `host_status`，确认 `version=1.3.0`、`runtime.implementation.version=1.3.0` 且 `runtime.launcher.requiresReconnect=false`。固定启动层仍可报告 1.2.0，须与实现版本分别判断。磁盘文件和新建测试连接成功，不能证明当前聊天已加载修复。

- 初次从 1.0.0/1.1.0 升级仍需应用重新建立 MCP 连接。1.2.0 使用固定 stdio 启动层，后续调用前核对实现文件指纹；有变更时等待已有调用完成、验证新实现，再更新工具列表。加载失败会拒绝新调用，不退回旧实现执行写操作。
- `host_status.runtime` 返回启动层 PID/已加载与磁盘指纹、实现 PID/版本/指纹与刷新次数，供区分磁盘安装和实际加载状态。仅实现代码改变可自动刷新；启动层自身变化会标记 `requiresReconnect=true`。不要批量杀死其他聊天的 MCP 进程代替应用重连。
- `docker_cli.maxOutputBytes` 与 `host_powershell.maxOutputBytes` 支持 `0..1048576` 整数，默认 `65536`；`0` 只保留命令状态，较小预算会截断输出，不再因为小于 `1024` 而报输入校验错误。
- 本地测试需要 Engine 时，调用 `docker_ensure_ready`（默认最多等待 `120000ms`），或直接调用 `docker_cli` 的 Engine 命令。默认只对已识别的本机 Docker Desktop 命名管道执行按需启动，等待 Engine 查询成功才运行原命令。原命令只执行一次，启动时间计入调用的 `timeoutMs`；超时后不得把未执行测试报告为已通过。
- `host_status`、`docker desktop status/stop`、Context 和 Toolkit 配置命令仍保留各自的读取/控制语义，不把一次状态查询变成启动请求；需要启动并等待时使用 `docker_ensure_ready`。`autoStart=false` 可禁止本次调用自动启动。
- 显式 `--context` / `--host` 和环境里的 Docker 目标保持原样；远程 Engine 不触发本机 Desktop 启动，也不切换默认 context。Desktop 正在停止、权限不足、WSL/Engine 无响应时返回真实错误，不自动重启 WSL、重试写操作或重置数据。
- 多个并发请求共享同一次本机就绪检查。完全关闭的 Desktop 可能连 `desktop status` 都无响应，MCP 会结合 Engine 管道错误与后端进程检查定位；只有确认后端未运行才跳过该状态命令并尝试正常启动。

本机实现、回归测试与冷启动验收记录位于 `C:\Users\MI\.codex\tools\docker-host-mcp\`。验收应通过配置里的启动入口新建 MCP 连接，分别验证小输出预算、关闭状态启动、运行状态不重复启动、远程目标隔离及超时不执行原命令；新连接成功不等于其他聊天中缓存的旧进程已更新。
## PostgreSQL / Supabase SQL 沙箱

Engine API 可用、PostgreSQL 接受连接、Supabase 平台结构就绪是三项独立条件。原始 `initdb` 只得到 PostgreSQL；即使镜像名称包含 Supabase，绕过初始化入口仍不会自动获得 Auth、Storage 或 Vault。不要把缺少 `auth.uid()` 的 SQL 错误归因于 VPN、PAT 或 MCP 传输。

本机 MCP 1.3.0 增加 `postgres_sandbox`，用于合成数据的本地 SQL 验证。优先使用该工具准备环境，避免重复手写建库、复制基线和重置命令：

| 操作 | 必要输入 | 行为 |
|---|---|---|
| `create` | `purpose`；`profile` 默认 `supabase` | 创建独立 UUID 沙箱，保存精确容器身份与恢复清单；核对 Auth / Storage / Vault / 三个 API 角色 |
| `status` | 返回的 `sandboxId` | 查看运行状态与能力；已停止时仍可读取，且不会自动启动 |
| `run_sql` | `sandboxId`；`sql` 或绝对 `sqlFile` 二选一 | 先检查平台依赖，再复制文件，用 `psql -X -v ON_ERROR_STOP=1 -f` 执行，保留原始退出码、SQL 文件与 SHA-256 |
| `reset` | `sandboxId` | 先检查基线数据库，再分别运行 `dropdb` 和 `createdb --template=postgres`；仅替换该工具自己的 `sandbox` 数据库 |
| `stop` | `sandboxId` | 停止精确受管容器，保留容器和数据；必须放入任务的 `finally` 流程 |

初始化示例（逐次调用，将返回的 UUID 填入后续参数）：

```json
{"action":"create","purpose":"NanoFlow fresh-init SQL regression","profile":"supabase"}
{"action":"run_sql","sandboxId":"<returned UUID>","sqlFile":"D:/Code/dde/scripts/init-supabase.sql","transactional":true}
{"action":"reset","sandboxId":"<returned UUID>"}
{"action":"stop","sandboxId":"<returned UUID>"}
```

- 沙箱固定使用本机 `desktop-linux`、无网络、无发布端口、无宿主机 bind、512 MiB、1 CPU、`restart=no`。受管沙箱一次只运行一个；遇到忙锁或活动沙箱时，先核对当前任务，不强制接管或批量停用。其他测试栈遵循本文启动前容量检查。
- 工具只接受它自己保存的 UUID 与精确容器/镜像/标签，拒绝已有应用容器、任意数据库名或身份漂移。重置不会触及其他任务的数据库。恢复前仍需核对清单与当前身份；锁在进程异常退出后遗留时，先确认拥有者已结束，再人工处理精确锁路径。
- Supabase 基线使用镜像 `public.ecr.aws/supabase/postgres:17.6.1.063` 自带初始化/Auth SQL、官方 Storage 固定提交 `abd21c24f5a62416ed8cd2cb4c6eee160a2c4f94` 的结构文件，以及镜像自带的实际 `supabase_vault` 扩展。记录不可变镜像 ID 与 fixture 哈希。它是 SQL 测试子集，不代表完整 Auth/Storage 服务、当前生产 schema、API 验收或部署证据。
- `scripts/init-supabase-checked.sql` 先执行独立 `init-supabase-preflight.sql`，再加载冻结的 `init-supabase.sql`；前置检查覆盖 `auth.uid()`、`auth.users`、Storage 表/辅助函数、`vault.decrypted_secrets` 和 API 角色。依赖缺失时明确拒绝，不在应用脚本里伪造平台对象。`pg_cron` 是可选依赖；缺少 `cron.job` 时保留清理函数并跳过调度，输出 NOTICE。
- 管理命令必须独立执行：不要把 `DROP DATABASE; CREATE DATABASE;` 放在同一个 `psql -c`、`BEGIN` 或 `--single-transaction` 中。`run_sql.transactional=true` 适用于可事务执行的应用脚本；数据库重置始终使用专用 `reset` 操作。
- 扩展实现每次调用核对源文件指纹，新建沙箱时校验固定 Storage fixture。fixture 漂移不会阻断已有沙箱的 `status` / `stop`；可选沙箱模块不可用时，基础 Docker 工具仍可用于诊断，不退回旧模块执行写操作。
- 只放合成测试数据，不把真实用户数据或凭证放入 SQL。清单与 SQL 重放文件仅保存在本机 `C:\Users\MI\.codex\tools\docker-host-mcp\postgres-sandboxes\`。停止保留并不等于外部备份；任何后续删除须另行确认具体对象。

回归入口位于本机 MCP 目录：`npm test`、`npm run test:postgres`、`npm run test:full`。SQL 回归先注入截图中的两类错误，要求错误文本匹配；这些是预期负例。随后经真实 MCP 连接验证前置检查、独立重置、整份初始化、读回及停用。验收记录必须同时保存测试源码哈希、成功范围与停止状态；不得把故障注入输出当成新的未修复故障，也不得把任意 SQL 的失败隐藏为成功。

## 2026-11-25 故障记录（历史证据）

该次现场核实有 149 个容器：124 个运行、7 个反复重启，134 个设为 `unless-stopped`。多组历史 Supabase 测试栈随 Engine 恢复，WSL 8 GB 上限下发生全局 OOM。临时扩大容量并恢复管理服务后，按清单停用 14 组历史测试环境、关闭 135 个容器的自动重启；保留 6 个服务，容器统计内存从约 9,154 MiB 降到约 105 MiB，Windows Docker CLI 恢复响应。全部 149 个容器及其挂载定义保留；该核对不构成数据库备份或生产验收。

当次恢复清单与结果保存在本机 `C:\Users\MI\.codex\tools\docker-recovery-20261125\`，原 WSL 配置备份在 `C:\Users\MI\.codex\backups\docker-recovery-20261125\`。这些是历史现场产物，不是通用维护入口；再次执行前必须刷新目标与归属，不直接复用日期、ID 或脚本中的选择范围。

## 本次审查边界（2026-12-05）

Engine 复核先返回 ENGINE_READY_TIMEOUT，后返回 ENGINE_START_FAILED（Docker Desktop is unable to start）。本次未创建 SQL 沙箱、未执行 SQL、未停止未知容器；源码合同验证不能代替平台 SQL 回放。psql 的受检入口为 scripts/init-supabase-checked.sql；非 psql 文件执行器应先单独执行 init-supabase-preflight.sql，再执行原初始化文件。历史初始化字节保持不变。
