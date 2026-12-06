-- ============================================================
-- NanoFlow Supabase 完整初始化脚本（统一导入）
-- ============================================================
-- 版本: 7.56.0
-- 最后验证: 2026-07-26（同步 RPC 稳定重放摘要收敛）
--
-- 更新日志：
--   7.56.0 (2026-07-26): 同步 RPC 稳定重放摘要收敛：
--                        - 业务 payload 摘要排除易变客户端与部署 envelope
--                        - 新 operation 严格拒绝业务 payload 漂移
--                        - legacy operation 保持可重放并支持安全惰性升级
--   7.55.0 (2026-07-18): 任务 created_at keyset 约束收敛：
--                        - 两条项目任务全量读取统一使用 created_at + id 稳定游标
--                        - 有界回填 legacy NULL 后设置 created_at NOT NULL
--                        - 复用 project_id + created_at + id 索引且不新增写放大
--   7.54.0 (2026-07-18): 任务墓碑 keyset 分页收敛：
--                        - 两条全量读取统一使用 deleted_at + task_id 稳定游标
--                        - 一个三列索引覆盖分页、项目过滤与水位查询
--                        - 原子校验后删除 project-only 与旧时间索引
--   7.53.0 (2026-07-18): 项目元数据 keyset 索引收敛：
--                        - 对齐 owner_id + updated_at + id 稳定游标分页
--                        - 保留软删除行水位覆盖与 active owner/id partial 索引
--                        - 原子校验三列 B-tree 后删除旧两列索引
--   7.52.0 (2026-07-16): 日常任务 keyset 索引收敛：
--                        - 对齐 user_id + updated_at + id 稳定游标分页
--                        - 原子校验三列 B-tree 后删除旧两列索引
--                        - 2 秒锁等待与 30 秒执行上限保证失败可重试
--   7.51.0 (2026-07-16): Widget 运行态保留收敛：
--                        - 通知幂等事件与陈旧限流桶统一保留 30 天
--                        - 每张表每次最多删除 5000 行并使用 SKIP LOCKED
--                        - owner-only pg_cron 每日执行且未安装扩展时安全跳过
--   7.50.0 (2026-07-16): Focus Session Required-Insert 收敛：
--                        - 删除 session_state 的 legacy 空对象默认值
--                        - 调用方遗漏完整快照时由数据库直接拒绝写入
--                        - 前向迁移使用 2 秒锁等待上限且不改写现有数据
--   7.49.0 (2026-07-16): 黑匣子状态列 NOT NULL 收敛：
--                        - 回填四个带默认值的 legacy NULL 状态字段
--                        - 超过 10000 行时中止并要求审阅式分批修复
--                        - 使用 NOT VALID/VALIDATE 降低最终 SET NOT NULL 扫描风险
--   7.48.0 (2026-07-16): 诊断视图权限降级收敛：
--                        - 清除 CREATE OR REPLACE VIEW 保留的历史 ACL
--                        - PUBLIC/anon/authenticated 全量撤权后仅恢复 authenticated SELECT
--                        - 前向迁移使用 2 秒锁等待上限，避免权限收敛长期阻塞
--   7.47.0 (2026-07-16): 安全诊断视图收敛：
--                        - fresh-init 补齐 project_structure_audit 与 stage_null_recovery_diagnostics
--                        - 两个只读视图统一使用 security_invoker 并服从底层 RLS
--                        - PUBLIC/anon 无权访问，authenticated 仅保留 SELECT
--   7.46.0 (2026-07-16): 重复索引最终收敛：
--                        - 迁移回放与 fresh-init 删除四条有等价替代的旧索引
--                        - 删除前验证 B-tree、键列、partial 谓词与 tombstone 主键
--                        - schema coverage 持续阻止完全相同的活动索引定义
--   7.45.0 (2026-07-16): scheduled maintenance owner-only 收敛：
--                        - 七个 pg_cron-only 函数撤销 service_role 直执行权
--                        - 所有命名任务继续以迁移角色 postgres 执行
--                        - 私有部署文档同步正式任务名与 UTC 时间表
--   7.44.0 (2026-07-16): 核心 retention pg_cron 升级收敛：
--                        - 活动迁移补齐任务、连接和日志三条清理任务
--                        - 升级库与 fresh-init 使用相同 UTC 时间表
--                        - 未安装 pg_cron 或目标函数缺失时安全跳过
--   7.43.0 (2026-07-16): DR maintenance pg_cron 收敛：
--                        - fresh-init 补齐 quarantine GC 与 task-change audit archive 任务
--                        - 命名任务先清理旧定义再以当前迁移角色重建
--                        - 未安装 pg_cron 或目标函数缺失时安全跳过
--   7.42.0 (2026-07-16): 内部 sync/trigger helper owner-only 收敛：
--                        - 旧项目删除、quarantine 与两个 trigger helper 撤销 service_role 直执行权
--                        - authenticated 继续通过 sync RPC，触发器绑定保持不变
--                        - 灾备 set_data_safety_flag 控制面与 cron 权限保持不变
--   7.41.0 (2026-07-16): 旧管理与 tombstone RPC owner-only 收敛：
--                        - 六个无运行时调用方的旧 RPC 撤销全部 Data API 角色执行权
--                        - 附件清理、任务删除与 tombstone 查询保留 durable 有界替代路径
--                        - 删除全部直接客户端 Supabase 类型入口
--   7.40.0 (2026-07-16): 旧 mutation helper owner-only 收敛：
--                        - 七个 legacy helper 撤销 service_role 直接执行权
--                        - 仅由 SECURITY DEFINER 同步/清理函数内部调用
--                        - 删除全部直接客户端 Supabase 类型入口
--   7.39.0 (2026-07-16): 退役 Dashboard 统计 RPC：
--                        - get_dashboard_stats 撤销全部 API 角色执行权
--                        - 本地项目状态继续提供 Dashboard 统计
--                        - 删除本地手写 Supabase 类型入口
--   7.38.0 (2026-07-16): 退役用户项目元数据聚合 RPC：
--                        - get_user_projects_meta 撤销全部 API 角色执行权
--                        - 删除本地手写 Supabase 类型入口
--                        - 全量与增量项目读取统一使用 keyset 路径
--   7.37.0 (2026-07-16): 项目头 keyset 有界分页：
--                        - 单页最多返回 100 个项目头
--                        - 使用固定上界与 (updated_at, project_id) 游标
--                        - 退役旧 list_project_heads_since 无界 API 权限
--   7.36.0 (2026-07-16): 退役 offset 项目列表 RPC：
--                        - get_projects_list 撤销全部 API 角色执行权
--                        - 项目全集与增量拉取均使用确定性 keyset 分页
--                        - 保留 owner-only 定义用于可逆诊断
--   7.35.0 (2026-07-16): 退役完整项目 JSON 聚合 RPC：
--                        - get_full_project_data 撤销全部 API 角色执行权
--                        - 客户端删除批量 RPC feature flag 与 504 熔断死路径
--                        - 完整项目统一使用任务分页、连接 keyset 与 tombstone 分页
--   7.34.0 (2026-07-16): 退役无界项目全集 RPC：
--                        - get_all_projects_data 撤销全部 API 角色执行权
--                        - 项目列表继续使用 keyset 分页表查询
--                        - 增量项目探针继续使用 list_project_heads_since
--   7.33.0 (2026-07-16): authenticated RPC 输入边界：
--                        - tombstone 项目与任务删除每次最多接收 100 个 ID
--                        - 超限或非法 JSON 数组以 SQLSTATE 22023 明确拒绝
--                        - 客户端按确定性 operation-id 分块，保留重试与 CAS 语义
--   7.32.0 (2026-07-16): 软删除实体 tombstone-first 有界清理：
--                        - 任务与连接每次最多物理清理 5000 行
--                        - 先刷新 task/connection tombstone，再执行物理删除
--                        - 使用稳定 deleted_at/id 顺序与 SKIP LOCKED
--   7.31.0 (2026-07-16): 日志与扫描记录有界清理：
--                        - cleanup_logs 每次最多删除 5000 条旧日志
--                        - 扫描、威胁和隔离记录各自最多处理 5000 行
--                        - 所有阶段使用稳定顺序与 FOR UPDATE SKIP LOCKED
--   7.30.0 (2026-07-16): 灾备维护任务有界批处理：
--                        - 隔离队列清理与任务审计归档每次最多处理 5000 行
--                        - 使用稳定游标索引与 FOR UPDATE SKIP LOCKED
--                        - 归档保留周期拒绝 NULL、零值和负值
--   7.29.0 (2026-07-16): pg_cron 日志有界清理：
--                        - 每次最多删除 5000 条过期 job_run_details
--                        - 使用 FOR UPDATE SKIP LOCKED 缩小并发锁范围
--                        - fresh-init 不再无条件清空全部 cron 执行历史
--   7.28.0 (2026-07-16): 同步支撑表 FORCE RLS：
--                        - sync_operation_log 保持 owner-scoped 审计读取策略
--                        - sync_protocol_state 保持 authenticated 探针读取策略
--                        - 表拥有者不再因缺少 FORCE RLS 绕过既有策略
--   7.27.0 (2026-07-16): Sequence 权限默认拒绝：
--                        - 未来 public sequence 不再自动授权 API 角色
--                        - 现有 identity sequence 撤销 anon/authenticated
--                        - 内部表所需访问仅恢复给 service_role
--   7.26.0 (2026-07-16): 外键索引覆盖收敛：
--                        - routine 完成表按 routine_id 覆盖级联删除
--                        - tombstone deleted_by 使用非空部分索引
--                        - schema coverage 持久检查所有外键索引前缀
--   7.25.0 (2026-07-16): Widget 通知有界扇出：
--                        - 数据库 RPC 联结筛选有效设备与当前实例绑定
--                        - 最近活跃设备最多返回 100 台
--                        - Edge Function 以 8 个 worker 限制 FCM 并发
--   7.24.0 (2026-07-16): 函数执行权限最终收敛：
--                        - 历史 helper 与 trigger 函数先撤销所有 API 角色执行权
--                        - 客户端 helper 仅恢复 authenticated / service_role
--                        - 内部 trigger/helper 仅恢复 service_role
--   7.23.0 (2026-07-16): 个人灾备一致性快照：
--                        - 五张用户表通过单次 SECURITY INVOKER RPC 同快照读取
--                        - 显式 auth.uid() 过滤、空 search_path 与 authenticated 最小授权
--                        - 旧远端由客户端回退到 immutable id keyset 分页
--   7.22.0 (2026-07-16): 项目列表 keyset 与活跃索引：
--                        - 全量项目列表按 immutable id keyset 拉取，消除 offset 页边界漂移
--                        - 增量项目列表改用 (updated_at, id) keyset
--                        - 使用 (owner_id, id) 部分索引覆盖活跃项目扫描
--   7.21.0 (2026-07-16): Legacy connection tombstone 查询收敛：
--                        - endpointless fallback 仅查询 deleted_at
--                        - 使用双 NULL 谓词部分索引隔离极少量 legacy 行
--                        - 避免连接推送预检扫描项目内全部现代 tombstone
--   7.20.0 (2026-07-16): 项目任务默认加载索引收敛：
--                        - 使用 (project_id, created_at, id) 匹配稳定加载顺序
--                        - 删除不匹配当前读取路径的宽覆盖部分索引
--                        - 远端先并发建索引，再验证结构并短锁删除旧索引
--   7.19.0 (2026-07-16): 个人数据保留清理收敛：
--                        - 三个缺失的全局时间索引覆盖过期行定位
--                        - 每张表最多删除 10000 行，避免单次 cron 无界事务
--                        - 使用 FOR UPDATE SKIP LOCKED + ctid Tid Scan 缩小并发锁范围
--   7.18.0 (2026-07-16): 附件重扫队列 claim 收敛：
--                        - 等价改写 status/stale 谓词，避免重复 BitmapOr 扫描
--                        - 使用 (next_rescan_at, id) 部分索引覆盖稳定 claim 顺序
--                        - 保留 FOR UPDATE SKIP LOCKED 并发领取语义
--   7.17.0 (2026-07-16): 附件重扫反查索引：
--                        - virus-scan 使用 attachments @> scanMetadata.fileId 定位 Storage 对象
--                        - jsonb_path_ops GIN 精确覆盖嵌套 JSONB containment 查询
--                        - 远端迁移并发建索引，避免阻塞 tasks 常规读写
--   7.16.0 (2026-07-15): 附件任务扫描收敛：
--                        - Edge Function 在分页前排除 SQL NULL 与空 JSON 数组
--                        - 使用非空附件任务 (id) 部分索引覆盖稳定 keyset
--                        - 不在 keyset B-tree 中 INCLUDE attachments JSONB，控制索引体积和写放大
--   7.15.0 (2026-07-15): cleanup_logs 查询与权限收敛：
--                        - 附件清理游标使用 created_at DESC 部分索引
--                        - 删除覆盖所有日志类型的旧 type 单列索引
--                        - service_role 仅保留 SELECT / INSERT / DELETE
--   7.14.0 (2026-07-15): 附件内部表最小权限收敛：
--                        - attachment_scans / quarantined_files / cleanup jobs 撤销历史 ALL
--                        - service_role 仅保留 SELECT / INSERT / UPDATE / DELETE
--                        - fresh-init 末尾重申 RLS 与最小权限最终态
--   7.13.0 (2026-07-15): External Source Links 完整收敛：
--                        - fresh-init 补齐表、约束、RLS、权限和 stale-write 触发器
--                        - 远端全量拉取改用不可变 id keyset，消除 offset 并发漏行
--                        - 使用 (user_id, id) 替代 mutable updated_at 排序索引
--   7.12.0 (2026-07-15): Black Box 增量同步索引收敛：
--                        - 使用 (user_id, updated_at, id) 覆盖稳定 keyset 顺序
--                        - 同时支持用户级 MAX(updated_at) watermark 查询
--                        - 删除全局 updated_at 与旧两列复合索引
--   7.11.0 (2026-07-15): Widget 活跃查找索引收敛：
--                        - 设备与实例查询只索引未撤销/未卸载行
--                        - 移除频繁更新的 updated_at 索引键，降低心跳写放大
--                        - 实例通知查询由 INCLUDE(device_id, binding_generation) 覆盖
--   7.10.0 (2026-07-15): 项目增量 keyset 覆盖索引：
--                        - tasks / connections 使用 (project_id, updated_at, id)
--                        - 精确覆盖增量查询的 equality + stable cursor 排序
--                        - 远端通过并发建索引和验证后并发删除旧两列索引
--   7.9.0 (2026-07-15): 新函数默认拒绝执行：
--                       - public schema 后续函数不再自动暴露给 Supabase API 角色
--                       - 每个新 RPC 必须显式 GRANT EXECUTE 给预期角色
--   7.8.0 (2026-07-15): 核心同步表最小权限收敛：
--                       - tasks / connections 从 ALL 收敛为 authenticated CRUD
--                       - tombstones 仅允许 authenticated SELECT / INSERT
--                       - active_tasks / active_connections 只保留 authenticated SELECT
--   7.7.0 (2026-07-15): owner-scoped RLS 最终态收敛：
--                       - 最终策略统一限定 authenticated，并显式校验 UPDATE 新行
--                       - 用户表权限从 ALL 收敛为普通 CRUD
--                       - purge_rate_limits 仅保留 service_role 直接访问
--                       - 在脚本末尾重申最终态，避免历史片段覆盖前向修复
--   7.6.0 (2026-07-15): 项目图 RLS 性能收敛：
--                       - tasks / connections / tombstones 统一使用 active project 集合
--                       - 仅 auth.uid() 使用 initPlan，避免逐行调用 project helper
--   7.5.0 (2026-07-15): project_members 兼容表收敛：
--                       - 按行关联 project_id，仅缓存不随行变化的 auth.uid()
--                       - 策略限定 authenticated，UPDATE 显式校验新行
--                       - 删除被唯一/复合索引覆盖的 project_id、user_id 单列索引
--   7.4.0 (2026-07-15): user_preferences 索引去重：
--                       - 保留 UNIQUE(user_id) 自动创建的唯一 B-tree 索引
--                       - 删除重复的 idx_user_preferences_user_id，减少写入放大
--   7.3.0 (2026-07-15): 用户偏好与附件 RLS 性能/权限收敛：
--                       - user_preferences 与 storage.objects 使用 auth.uid() initPlan
--                       - user_preferences 从宽泛默认权限收敛为 authenticated CRUD
--                       - 删除重复的 Project members can view attachments permissive policy
--   7.2.0 (2026-07-15): Black Box 数据库边界加固：
--                       - RLS 中的 current_user_id() 使用 SELECT initPlan，避免逐行重复计算
--                       - 恢复 black_box_entries.project_id 外键索引，约束物理删除/恢复时的级联扫描与锁范围
--   7.1.0 (2026-03-23): 免费层深度优化：
--                       - 删除 10 个确认未使用/冗余索引（节省 ~208 KB + 写入放大）
--                       - 删除索引清单：idx_task_tombstones_deleted_by, idx_connection_tombstones_deleted_by,
--                         idx_black_box_entries_project_id, idx_routine_completions_routine_id,
--                         idx_tasks_project_load, idx_connections_deleted_at, idx_projects_owner_id,
--                         idx_tasks_project_id, idx_tasks_project_active, idx_connections_project_active
--                       - 应用层配合优化：轮询间隔 5min→10min, 活跃轮询 60s→120s,
--                         Tombstone TTL 5min→30min, focus_sessions 脏检查
--   7.0.0 (2026-03-22): 移除云端备份基础设施：
--                       - 删除 backup_metadata / backup_restore_history / backup_encryption_keys 表
--                       - 删除备份相关 RLS 策略、索引、GRANT
--                       - 删除备份辅助函数（get_latest_completed_backup / mark_expired_backups / cleanup_expired_backups）
--                       - 删除 invoke_internal_edge_function / apply_backup_schedules / update_backup_schedule
--                       - 删除 backup.* app_config 配置项
--                       - 删除备份相关 cron 任务
--                       - 保留本地备份相关字段（local_backup_enabled / local_backup_interval_ms）
--   6.3.0 (2026-03-20): 个人版后端收口：
--                       - project_members / attachment_scans / quarantined_files 最终移除
--                       - user_preferences.dock_snapshot 最终移除
--                       - owner-only project access 函数与 projects 策略重写
--                       - cron 日志清理、个人数据保留清理
--   6.2.0 (2026-03-18): MCP Supabase Advisor 最终优化 + 架构修正：
--                       【根本发现】应用 100% 使用软删除（UPDATE deleted_at），而不是物理 DELETE
--                              → FK 索引对应的级联删除约束检查永未执行
--                              → 所有"FK enforcement"索引实际使用次数为 0
--                       - 【删除】不必要的 FK 索引（0 查询验证）：
--                         * idx_project_members_invited_by
--                         * idx_task_tombstones_deleted_by
--                         * idx_connection_tombstones_deleted_by
--                         * idx_quarantined_files_quarantined_by
--                         * idx_black_box_entries_project_id
--                         * idx_routine_completions_routine_id
--                         + 其他未使用索引
--                       - 【文档】添加架构说明：软删除策略与 FK 索引必要性关系
--                       - 预期性能提升：写入 +2-8%（减少 FK 检查开销）
--   6.0.0 (2026-03-15): 全量数据库优化：
--                       - 清理 13 个确认冗余的未使用索引
--                       - connections UNIQUE 约束改为部分唯一索引（仅活跃行）
--                       - 5 核心表 autovacuum 阈值调优
--                       - cleanup 函数部分索引补充（deleted_at）
--                       - authenticated 角色 statement_timeout = 30s
--                       - transcription_usage SELECT 策略统一命名
--   5.0.0 (2026-03-15): 全量安全加固 + Focus Console 汇总：
--                       - FORCE RLS 覆盖全部用户表
--                       - anon 角色零写入（仅 app_config SELECT）
--                       - 管理/维护 RPC 函数仅限 service_role
--                       - batch_upsert_tasks 升级支持 parking_meta/expected_minutes/cognitive_load/wait_minutes
--                       - 数据安全约束：TEXT 长度、数值范围、JSONB 大小限制
--                       - RLS 策略拆分为独立 CRUD（routine_tasks/routine_completions）
--                       - 补充缺失策略（transcription_usage INSERT/UPDATE/DELETE, circuit_breaker_logs INSERT）
--   4.0.0 (2026-03-15): 全量对齐迁移：
--                       - tasks 表新增 parking_meta, expected_minutes, cognitive_load, wait_minutes 列及约束
--                       - user_preferences 表新增 dock_snapshot 列
--                       - black_box_entries 表新增 focus_meta 列、来源约束、共享仓索引、FORCE RLS
--                       - 新增 focus_sessions / routine_tasks / routine_completions 表（UUID PK）
--                       - 所有新表配置 RLS（(SELECT auth.uid()) 缓存优化）、FORCE RLS、触发器、索引、GRANT
--   3.9.0 (2026-02-15): 集成 Resume 水位 RPC（get_project_sync_watermark / get_user_projects_watermark /
--                       list_project_heads_since / get_accessible_project_probe / get_black_box_sync_watermark /
--                       get_resume_recovery_probe）及配套索引
--   3.8.0 (2026-02-10): pg_cron 段与 cleanup-cron-setup.sql 对齐（函数存在性校验 + namespace 校验）
--   3.7.0 (2026-02-09): 一次性初始化增强：自动尝试配置 pg_cron 清理任务（幂等 + 容错）
--                       同步清理脚本说明，避免“已自动配置/仍提示手动配置”冲突
--   3.6.0 (2026-02-02): 性能优化：添加 get_all_projects_data 和 get_projects_list RPC 函数
--                       支持增量同步和分页查询，减少 N+1 查询问题
--   3.5.0 (2026-01-27): 性能优化：添加 get_full_project_data 和 get_user_projects_meta
--                       批量加载 RPC 函数，合并 4+ 请求为 1 个，首屏加载提升 70%
--   3.4.0 (2026-01-26): 深度数据库优化：删除未使用索引、添加 RLS 辅助函数、
--                       优化 RLS 策略使用 STABLE 函数缓存、添加部分复合索引
--   3.3.0 (2026-01-25): 添加专注模式支持：black_box_entries 表和 transcription_usage 表
--   3.2.0 (2026-01-09): 修复 batch_upsert_tasks 函数：移除不存在的 owner_id 列引用，
--                       使用 project.owner_id + project_members 进行权限校验；
--                       添加 SET search_path；修复 rank/x/y 类型为 numeric
--   3.1.0 (2026-01-07): 修复 get_dashboard_stats 使用 JOIN 查询；添加 active_connections 视图；
--                       添加 connections/user_preferences updated_at 索引；添加 Storage UPDATE 策略
--   3.0.0 (2026-01-04): 初始整合版本
--
-- 目标：新项目可在 Supabase SQL Editor 一次性执行本脚本完成全部数据库对象创建。
-- 说明：此文件由以下来源整合生成：
--   - scripts/init-database.sql（基础表 / RLS / Storage / Realtime）
--   - supabase/migrations/archive/*.sql（历史增量加固、tombstone、purge、病毒扫描、仪表盘 RPC 等）
--
-- 推荐用法：
--   1) 在 Storage 创建 attachments 私有桶
--   2) 在 SQL Editor 执行本脚本（脚本会自动尝试配置 pg_cron 清理任务）
--   3) 若实例暂不支持 pg_cron，可后续执行 scripts/cleanup-cron-setup.sql 重试
-- ============================================================

-- ============================================================
-- [BASE] scripts/init-database.sql
-- ============================================================
-- ============================================================
-- NanoFlow 数据库初始化脚本 (一次性导入)
-- ============================================================
--
-- 用法：在 Supabase SQL Editor 中执行此脚本完成所有数据库配置
--
-- 包含：
--   1. 核心表结构 (projects, tasks, connections, user_preferences)
--   2. RLS 安全策略
--   3. 自动更新时间戳触发器
--   4. 附件 RPC 函数
--   5. 定时清理函数
--   6. 实时订阅配置
--   7. Storage 策略
--
-- 版本: 2.1.0
-- 最后更新: 2025-01-01
-- ============================================================

-- ============================================
-- 13.1 软删除清理定时任务（pg_cron，可选）
-- ============================================
-- 自动更新 updated_at 时间戳
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION public.update_updated_at_column()
  SET search_path = pg_catalog, public;

-- ============================================
-- 0.1 RLS 优化辅助函数
-- 使用 STABLE 标记启用 PostgreSQL 函数缓存
-- ============================================

-- 获取当前用户 ID（带缓存优化）
CREATE OR REPLACE FUNCTION public.current_user_id()
RETURNS UUID
LANGUAGE SQL
STABLE
PARALLEL SAFE
SET search_path TO 'pg_catalog', 'public'
AS $$
  SELECT auth.uid()
$$;

-- ============================================
-- 1. 项目表 (projects)
-- ============================================

CREATE TABLE IF NOT EXISTS public.projects (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT,
  description TEXT,
  created_date TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  deleted_at TIMESTAMP WITH TIME ZONE,
  version INTEGER DEFAULT 1,
  data JSONB DEFAULT '{}'::jsonb,
  migrated_to_v2 BOOLEAN DEFAULT FALSE
);

-- 添加新列（兼容已有表）
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'version') THEN
    ALTER TABLE public.projects ADD COLUMN version INTEGER DEFAULT 1;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'migrated_to_v2') THEN
    ALTER TABLE public.projects ADD COLUMN migrated_to_v2 BOOLEAN DEFAULT FALSE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'data') THEN
    ALTER TABLE public.projects ADD COLUMN data JSONB DEFAULT '{}'::jsonb;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'projects' AND column_name = 'deleted_at') THEN
    ALTER TABLE public.projects ADD COLUMN deleted_at TIMESTAMP WITH TIME ZONE;
  END IF;
END $$;

DROP TRIGGER IF EXISTS update_projects_updated_at ON public.projects;
CREATE TRIGGER update_projects_updated_at
  BEFORE UPDATE ON public.projects
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
-- 完整复合索引用于 owner 范围、软删除水位与 updated_at/id 增量同步。
CREATE INDEX IF NOT EXISTS idx_projects_owner_updated_id
  ON public.projects (owner_id, updated_at, id);
CREATE INDEX IF NOT EXISTS idx_projects_owner_id_active
  ON public.projects (owner_id, id)
  WHERE deleted_at IS NULL;
-- 注：以下索引已删除（未使用或被复合索引替代）：
-- - idx_projects_owner_id: 被 idx_projects_owner_updated_id 完全覆盖
-- - idx_projects_updated_at: 被复合索引替代

-- 检查用户是否为项目所有者
CREATE OR REPLACE FUNCTION public.user_is_project_owner(p_project_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
PARALLEL SAFE
SET search_path TO 'pg_catalog', 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.id = p_project_id
    AND p.owner_id = public.current_user_id()
  )
$$;

-- 检查用户是否为项目所有者（个人版 owner-only）
CREATE OR REPLACE FUNCTION public.user_has_project_access(p_project_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
PARALLEL SAFE
SET search_path TO 'pg_catalog', 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.projects p
    WHERE p.id = p_project_id
    AND p.owner_id = public.current_user_id()
  )
$$;

-- 获取用户可访问的所有项目 ID（个人版 owner-only）
CREATE OR REPLACE FUNCTION public.user_accessible_project_ids()
RETURNS SETOF UUID
LANGUAGE SQL
STABLE
PARALLEL SAFE
SET search_path TO 'pg_catalog', 'public'
AS $$
  SELECT id FROM public.projects WHERE owner_id = public.current_user_id()
$$;

-- ============================================
-- 2. 项目成员表 (project_members)
-- ============================================

CREATE TABLE IF NOT EXISTS public.project_members (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role VARCHAR(20) DEFAULT 'viewer' CHECK (role IN ('viewer', 'editor', 'admin')),
  invited_by UUID REFERENCES auth.users(id),
  invited_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  accepted_at TIMESTAMP WITH TIME ZONE,
  UNIQUE(project_id, user_id)
);

ALTER TABLE public.project_members ENABLE ROW LEVEL SECURITY;
-- UNIQUE(project_id, user_id) 覆盖 project_id；后续 user-first 复合索引覆盖 user_id。
-- 【添加】invited_by FK 约束索引（2026-03-18 v6.3.0: Advisor 全量解决）
CREATE INDEX IF NOT EXISTS idx_project_members_invited_by ON public.project_members(invited_by);
COMMENT ON INDEX idx_project_members_invited_by IS
  'FK enforcement: invited_by references auth.users(id). ON DELETE SET NULL.';


-- ============================================
-- 3. 任务表 (tasks)
-- ============================================

CREATE TABLE IF NOT EXISTS public.tasks (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  parent_id UUID REFERENCES public.tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  content TEXT DEFAULT '',
  stage INTEGER,
  "order" INTEGER DEFAULT 0,
  rank NUMERIC DEFAULT 10000,
  status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'completed', 'archived')),
  x NUMERIC DEFAULT 0,
  y NUMERIC DEFAULT 0,
  short_id VARCHAR(20),
  priority VARCHAR(20) CHECK (priority IS NULL OR priority IN ('low', 'medium', 'high', 'urgent')),
  due_date TIMESTAMP WITH TIME ZONE,
  tags JSONB DEFAULT '[]'::jsonb,
  attachments JSONB DEFAULT '[]'::jsonb,
  -- 【2026-02-22 新增】State Overlap 停泊元数据
  parking_meta JSONB DEFAULT NULL,
  -- 【2026-02-26 新增】Dock/Focus 规划属性
  expected_minutes INTEGER DEFAULT NULL,
  cognitive_load TEXT DEFAULT NULL,
  wait_minutes INTEGER DEFAULT NULL,
  deleted_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  -- 约束
  CONSTRAINT tasks_cognitive_load_check CHECK (cognitive_load IS NULL OR cognitive_load IN ('high', 'low')),
  CONSTRAINT tasks_expected_minutes_check CHECK (expected_minutes IS NULL OR expected_minutes > 0),
  CONSTRAINT tasks_wait_minutes_check CHECK (wait_minutes IS NULL OR wait_minutes > 0),
  CONSTRAINT tasks_wait_within_expected_check CHECK (expected_minutes IS NULL OR wait_minutes IS NULL OR wait_minutes <= expected_minutes)
);

DROP TRIGGER IF EXISTS update_tasks_updated_at ON public.tasks;
CREATE TRIGGER update_tasks_updated_at
  BEFORE UPDATE ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_tasks_parent_id ON public.tasks(parent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_nonempty_attachments_id
  ON public.tasks (id)
  WHERE attachments IS NOT NULL
    AND attachments <> '[]'::jsonb;
CREATE INDEX IF NOT EXISTS idx_tasks_attachments_containment_gin
  ON public.tasks USING GIN (attachments jsonb_path_ops);
-- 停泊任务跨项目查询索引
CREATE INDEX IF NOT EXISTS idx_tasks_parking_meta
  ON public.tasks ((parking_meta IS NOT NULL))
  WHERE parking_meta IS NOT NULL;
COMMENT ON COLUMN public.tasks.parking_meta IS
  'State Overlap 停泊元数据（JSONB）。结构：{ state, parkedAt, lastVisitedAt, contextSnapshot, reminder, pinned }。NULL 表示非停泊任务。';
-- 注：以下索引已删除（未使用或被复合索引替代）：
-- - idx_tasks_project_id: 被 idx_tasks_project_updated + project_order 替代
-- - idx_tasks_project_active: 被 idx_tasks_project_updated 替代（仅 3 次使用）
-- - idx_tasks_project_load: 80KB 覆盖索引，仅 1 次使用
-- - idx_tasks_stage: 早期删除
-- - idx_tasks_deleted_at: 软删除查询较少
-- - idx_tasks_updated_at: 被复合索引替代
-- - idx_tasks_short_id: 几乎无使用

-- ============================================
-- 4. 连接表 (connections)
-- ============================================

CREATE TABLE IF NOT EXISTS public.connections (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  source_id UUID NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  target_id UUID NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  title TEXT,
  description TEXT,
  deleted_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- 部分唯一索引：仅活跃连接约束（减少维护成本）
CREATE UNIQUE INDEX IF NOT EXISTS uq_connections_project_source_target_active
  ON public.connections (project_id, source_id, target_id)
  WHERE deleted_at IS NULL;

-- 兼容旧表
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'connections' AND column_name = 'title') THEN
    ALTER TABLE public.connections ADD COLUMN title TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'connections' AND column_name = 'deleted_at') THEN
    ALTER TABLE public.connections ADD COLUMN deleted_at TIMESTAMP WITH TIME ZONE;
  END IF;
END $$;

DROP TRIGGER IF EXISTS update_connections_updated_at ON public.connections;
CREATE TRIGGER update_connections_updated_at
  BEFORE UPDATE ON public.connections
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.connections ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_connections_target_id ON public.connections(target_id);
-- 增量同步索引
CREATE INDEX IF NOT EXISTS idx_connections_project_updated_id
  ON public.connections(project_id, updated_at, id);
-- 注：以下索引已删除（未使用或被复合索引替代）：
-- - idx_connections_project_active: 被 idx_connections_project_updated 替代（仅 4 次使用）
-- - idx_connections_deleted_at: 被 idx_connections_project_updated 替代
-- - idx_connections_source_id: source_id 查询走 project_id 复合索引
-- - idx_connections_deleted_at_cleanup: 清理操作较少
-- - idx_connections_updated_at: 被 idx_connections_project_updated 替代

-- cleanup 函数所需的任务部分索引（连接替代索引在历史兼容段定义）
CREATE INDEX IF NOT EXISTS idx_tasks_deleted_cleanup
  ON public.tasks (deleted_at)
  WHERE deleted_at IS NOT NULL;

-- ============================================
-- 5. 用户偏好设置表 (user_preferences)
-- ============================================

CREATE TABLE IF NOT EXISTS public.user_preferences (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  theme VARCHAR(20) DEFAULT 'default',
  layout_direction VARCHAR(10) DEFAULT 'ltr',
  floating_window_pref VARCHAR(20) DEFAULT 'auto',
  -- 【2026-02-17 新增】跨设备同步字段
  color_mode VARCHAR(10) DEFAULT 'system' CHECK (color_mode IS NULL OR color_mode IN ('light', 'dark', 'system')),
  auto_resolve_conflicts BOOLEAN DEFAULT true,
  local_backup_enabled BOOLEAN DEFAULT false,
  local_backup_interval_ms INTEGER DEFAULT 3600000,
  last_backup_proof_at TIMESTAMP WITH TIME ZONE DEFAULT NULL,
  focus_preferences JSONB DEFAULT '{"gateEnabled":true,"strataEnabled":true,"blackBoxEnabled":true,"maxSnoozePerDay":3}'::jsonb,
  -- 【2026-02-25 新增】停泊坞快照（跨设备同步）
  dock_snapshot JSONB DEFAULT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(user_id)
);

CREATE OR REPLACE FUNCTION public.user_preferences_keep_latest_backup_proof()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.last_backup_proof_at IS NOT NULL
     AND (
       NEW.last_backup_proof_at IS NULL
       OR NEW.last_backup_proof_at < OLD.last_backup_proof_at
     ) THEN
    NEW.last_backup_proof_at := OLD.last_backup_proof_at;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS update_user_preferences_updated_at ON public.user_preferences;
CREATE TRIGGER update_user_preferences_updated_at
  BEFORE UPDATE ON public.user_preferences
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS keep_latest_backup_proof_on_user_preferences ON public.user_preferences;
CREATE TRIGGER keep_latest_backup_proof_on_user_preferences
  BEFORE UPDATE ON public.user_preferences
  FOR EACH ROW EXECUTE FUNCTION public.user_preferences_keep_latest_backup_proof();

ALTER TABLE public.user_preferences ENABLE ROW LEVEL SECURITY;
-- 注：idx_user_preferences_user_id 已删除（user_id 已有 UNIQUE 约束）
-- 注：idx_user_preferences_updated_at 已删除（未使用）

-- ============================================
-- 5.1 黑匣子条目表 (black_box_entries) - 专注模式
-- ============================================

CREATE TABLE IF NOT EXISTS public.black_box_entries (
  -- 主键：由客户端 crypto.randomUUID() 生成
  id UUID PRIMARY KEY,

  -- 外键关联
  project_id UUID REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

  -- 内容
  content TEXT NOT NULL,

  -- 【2026-03-04 新增】专注控制台就地创建元数据
  focus_meta JSONB DEFAULT NULL,

  -- 时间字段
  date DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ DEFAULT NULL,

  -- 状态字段
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  is_completed BOOLEAN NOT NULL DEFAULT FALSE,
  is_archived BOOLEAN NOT NULL DEFAULT FALSE,

  -- 跳过/稍后提醒
  snooze_until DATE DEFAULT NULL,
  snooze_count INTEGER NOT NULL DEFAULT 0,

  -- 软删除
  deleted_at TIMESTAMPTZ DEFAULT NULL
);

-- 旧 schema 幂等升级：仅从项目所有者确定性回填，不为共享条目臆造 user_id。
UPDATE public.black_box_entries entries
SET user_id = projects.owner_id
FROM public.projects projects
WHERE entries.project_id = projects.id
  AND entries.user_id IS NULL;

DO $black_box_owner$
DECLARE
  unresolved_count BIGINT;
BEGIN
  SELECT count(*)
  INTO unresolved_count
  FROM public.black_box_entries
  WHERE user_id IS NULL;

  IF unresolved_count > 0 THEN
    RAISE EXCEPTION
      'black_box_entries contains unresolved NULL user_id rows: %',
      unresolved_count;
  END IF;
END
$black_box_owner$;

DO $black_box_project_owner$
DECLARE
  mismatch_count BIGINT;
BEGIN
  SELECT count(*)
  INTO mismatch_count
  FROM public.black_box_entries entries
  JOIN public.projects projects ON projects.id = entries.project_id
  WHERE entries.project_id IS NOT NULL
    AND entries.user_id IS DISTINCT FROM projects.owner_id;

  IF mismatch_count > 0 THEN
    RAISE EXCEPTION
      'black_box_entries contains project/user owner mismatches: %',
      mismatch_count;
  END IF;
END
$black_box_project_owner$;

ALTER TABLE public.black_box_entries
  ALTER COLUMN user_id SET NOT NULL;

-- 添加表注释
COMMENT ON TABLE public.black_box_entries IS '黑匣子条目表 - 语音转写记录，用于紧急捕捉想法';
COMMENT ON COLUMN public.black_box_entries.id IS '由客户端 crypto.randomUUID() 生成';
COMMENT ON COLUMN public.black_box_entries.content IS '语音转写后的文本内容';
COMMENT ON COLUMN public.black_box_entries.date IS 'YYYY-MM-DD 格式，用于按日分组';
COMMENT ON COLUMN public.black_box_entries.completed_at IS '完成状态首次落地时间，用于地质层按完成日稳定分组';
COMMENT ON COLUMN public.black_box_entries.is_read IS '是否已读；已读但未完成条目仍会在大门中出现';
COMMENT ON COLUMN public.black_box_entries.is_completed IS '是否已完成，计入地质层';
COMMENT ON COLUMN public.black_box_entries.is_archived IS '是否已归档，不显示在主列表';
COMMENT ON COLUMN public.black_box_entries.snooze_until IS '跳过至该日期，在此之前不会在大门中出现';
COMMENT ON COLUMN public.black_box_entries.snooze_count IS '已跳过次数';
COMMENT ON COLUMN public.black_box_entries.project_id IS
  '所属项目 ID；NULL 表示共享黑匣子仓（跨项目可见）';

-- focus_meta 来源约束
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'black_box_entries_focus_meta_source_check'
      AND conrelid = 'public.black_box_entries'::regclass
  ) THEN
    ALTER TABLE public.black_box_entries
      ADD CONSTRAINT black_box_entries_focus_meta_source_check
      CHECK (
        focus_meta IS NULL
        OR NOT (focus_meta ? 'source')
        OR focus_meta->>'source' = 'focus-console-inline'
      );
  END IF;
END $$;

-- 索引（外键级联保护；增量同步索引在后续收敛区统一定义）
-- 注意：idx_black_box_user_date, idx_black_box_project, idx_black_box_pending 经验证未使用，已移除
CREATE INDEX IF NOT EXISTS idx_black_box_entries_project_id
  ON public.black_box_entries(project_id);

-- updated_at 自动更新触发器
DROP TRIGGER IF EXISTS update_black_box_entries_updated_at ON public.black_box_entries;
CREATE TRIGGER update_black_box_entries_updated_at
  BEFORE UPDATE ON public.black_box_entries
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE FUNCTION public.set_black_box_completed_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF COALESCE(NEW.is_completed, FALSE) = FALSE THEN
    NEW.completed_at := NULL;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND COALESCE(OLD.is_completed, FALSE) = TRUE THEN
    NEW.completed_at := COALESCE(OLD.completed_at, NEW.completed_at);
    RETURN NEW;
  END IF;

  NEW.completed_at := COALESCE(NEW.completed_at, NOW());
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS set_black_box_completed_at ON public.black_box_entries;
CREATE TRIGGER set_black_box_completed_at
  BEFORE INSERT OR UPDATE OF is_completed, completed_at ON public.black_box_entries
  FOR EACH ROW EXECUTE FUNCTION public.set_black_box_completed_at();

REVOKE ALL ON FUNCTION public.set_black_box_completed_at() FROM PUBLIC, anon, authenticated;

-- RLS 策略（使用优化的 helper 函数）
ALTER TABLE public.black_box_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.black_box_entries FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "black_box_select_optimized" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_select_policy" ON public.black_box_entries;
CREATE POLICY "black_box_select_policy" ON public.black_box_entries
  FOR SELECT TO authenticated
  USING (
    (SELECT public.current_user_id()) = user_id
    AND (
      project_id IS NULL
      OR project_id IN (SELECT public.user_accessible_project_ids())
    )
  );

DROP POLICY IF EXISTS "black_box_insert_policy" ON public.black_box_entries;
CREATE POLICY "black_box_insert_policy" ON public.black_box_entries
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.current_user_id()) = user_id
    AND (
      project_id IS NULL
      OR project_id IN (SELECT public.user_accessible_project_ids())
    )
  );

DROP POLICY IF EXISTS "black_box_update_policy" ON public.black_box_entries;
CREATE POLICY "black_box_update_policy" ON public.black_box_entries
  FOR UPDATE TO authenticated
  USING (
    (SELECT public.current_user_id()) = user_id
    AND (
      project_id IS NULL
      OR project_id IN (SELECT public.user_accessible_project_ids())
    )
  )
  WITH CHECK (
    (SELECT public.current_user_id()) = user_id
    AND (
      project_id IS NULL
      OR project_id IN (SELECT public.user_accessible_project_ids())
    )
  );

DROP POLICY IF EXISTS "black_box_delete_policy" ON public.black_box_entries;
CREATE POLICY "black_box_delete_policy" ON public.black_box_entries
  FOR DELETE TO authenticated
  USING (
    (SELECT public.current_user_id()) = user_id
    AND (
      project_id IS NULL
      OR project_id IN (SELECT public.user_accessible_project_ids())
    )
  );

REVOKE ALL ON TABLE public.black_box_entries FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.black_box_entries TO authenticated;
GRANT ALL ON TABLE public.black_box_entries TO service_role;

-- ============================================
-- 5.2 转写使用量表 (transcription_usage) - 专注模式
-- ============================================

CREATE TABLE IF NOT EXISTS public.transcription_usage (
  -- 主键：由 Edge Function 使用 crypto.randomUUID() 生成
  id UUID PRIMARY KEY,

  -- 外键关联
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

  -- 使用量数据
  date DATE NOT NULL DEFAULT CURRENT_DATE,
  audio_seconds INTEGER DEFAULT 0,

  -- 时间戳
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- transcription_usage 没有可验证的所有者来源；发现旧 NULL 行时中止，交由运维显式修复。
DO $transcription_owner$
DECLARE
  unresolved_count BIGINT;
BEGIN
  SELECT count(*)
  INTO unresolved_count
  FROM public.transcription_usage
  WHERE user_id IS NULL;

  IF unresolved_count > 0 THEN
    RAISE EXCEPTION
      'transcription_usage contains unresolved NULL user_id rows: %',
      unresolved_count;
  END IF;
END
$transcription_owner$;

ALTER TABLE public.transcription_usage
  ALTER COLUMN user_id SET NOT NULL;

-- 添加表注释
COMMENT ON TABLE public.transcription_usage IS '转写 API 使用量追踪表 - 用于配额控制';
COMMENT ON COLUMN public.transcription_usage.audio_seconds IS '估算的音频秒数';

-- 索引
CREATE INDEX IF NOT EXISTS idx_transcription_usage_user_date ON public.transcription_usage(user_id, date);
CREATE INDEX IF NOT EXISTS idx_transcription_usage_created_at
  ON public.transcription_usage (created_at);

-- RLS 策略
ALTER TABLE public.transcription_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "transcription_usage_select_policy" ON public.transcription_usage;
DROP POLICY IF EXISTS "transcription_usage_select" ON public.transcription_usage;
CREATE POLICY "transcription_usage_select" ON public.transcription_usage
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

-- INSERT/UPDATE/DELETE 由 Edge Function 使用 service_role 执行，无需用户策略

CREATE OR REPLACE FUNCTION public.consume_transcription_quota(
  p_user_id UUID,
  p_usage_date DATE,
  p_daily_limit INTEGER,
  p_audio_seconds INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_usage_count INTEGER;
  v_usage_id UUID;
BEGIN
  IF p_user_id IS NULL OR p_usage_date IS NULL OR p_daily_limit IS NULL OR p_daily_limit <= 0 THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'invalid_quota_request', 'usage_count', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('transcription_usage'), hashtext(p_user_id::TEXT || ':' || p_usage_date::TEXT));

  SELECT count(*) INTO v_usage_count
  FROM public.transcription_usage
  WHERE user_id = p_user_id
    AND date = p_usage_date;

  IF v_usage_count >= p_daily_limit THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'quota_exceeded', 'usage_count', v_usage_count);
  END IF;

  v_usage_id := extensions.gen_random_uuid();
  INSERT INTO public.transcription_usage (id, user_id, date, audio_seconds)
  VALUES (v_usage_id, p_user_id, p_usage_date, GREATEST(COALESCE(p_audio_seconds, 0), 0));

  RETURN jsonb_build_object('allowed', true, 'usage_count', v_usage_count + 1, 'usage_id', v_usage_id);
END;
$$;

REVOKE ALL ON FUNCTION public.consume_transcription_quota(UUID, DATE, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_transcription_quota(UUID, DATE, INTEGER, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.release_transcription_quota(
  p_usage_id UUID,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deleted_count INTEGER := 0;
BEGIN
  IF p_usage_id IS NULL OR p_user_id IS NULL THEN
    RETURN jsonb_build_object('released', false, 'reason', 'invalid_release_request', 'deleted_count', 0);
  END IF;

  DELETE FROM public.transcription_usage
  WHERE id = p_usage_id AND user_id = p_user_id;
  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

  RETURN jsonb_build_object('released', v_deleted_count > 0, 'deleted_count', v_deleted_count);
END;
$$;

REVOKE ALL ON FUNCTION public.release_transcription_quota(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_transcription_quota(UUID, UUID) TO service_role;

-- ============================================
-- 5.3 专注会话快照表 (focus_sessions) - Focus Console v3
-- ============================================

CREATE TABLE IF NOT EXISTS public.focus_sessions (
  id              UUID PRIMARY KEY,                -- 客户端 crypto.randomUUID()
  user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  started_at      TIMESTAMPTZ NOT NULL,
  ended_at        TIMESTAMPTZ,
  session_state   JSONB NOT NULL,                  -- FocusSessionState 序列化
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 注：idx_focus_sessions_user_id 已移除（被 idx_focus_sessions_user_updated_at 复合索引替代）
CREATE INDEX IF NOT EXISTS idx_focus_sessions_user_updated_at
  ON public.focus_sessions (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_focus_sessions_ended_retention
  ON public.focus_sessions (updated_at)
  WHERE ended_at IS NOT NULL;

DROP TRIGGER IF EXISTS trg_focus_sessions_updated_at ON public.focus_sessions;
CREATE TRIGGER trg_focus_sessions_updated_at
  BEFORE UPDATE ON public.focus_sessions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.focus_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.focus_sessions FORCE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "focus_sessions_select"
    ON focus_sessions FOR SELECT
    USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "focus_sessions_insert"
    ON focus_sessions FOR INSERT
    WITH CHECK ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "focus_sessions_update"
    ON focus_sessions FOR UPDATE
    USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "focus_sessions_delete"
    ON focus_sessions FOR DELETE
    USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- anon 不允许访问用户数据表
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.focus_sessions TO authenticated;
GRANT ALL ON TABLE public.focus_sessions TO service_role;

-- ============================================
-- 5.4 日常任务表 (routine_tasks) - Focus Console v3
-- ============================================

CREATE TABLE IF NOT EXISTS public.routine_tasks (
  id                UUID PRIMARY KEY,              -- 客户端 crypto.randomUUID()
  user_id           UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title             TEXT NOT NULL,
  max_times_per_day INT NOT NULL DEFAULT 1,
  is_enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 注：单列与旧两列索引均由完整 keyset 索引替代。
CREATE INDEX IF NOT EXISTS idx_routine_tasks_user_updated_id
  ON public.routine_tasks (user_id, updated_at, id);

DROP TRIGGER IF EXISTS trg_routine_tasks_updated_at ON public.routine_tasks;
CREATE TRIGGER trg_routine_tasks_updated_at
  BEFORE UPDATE ON public.routine_tasks
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.routine_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.routine_tasks FORCE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "routine_tasks_select"
    ON routine_tasks FOR SELECT
    TO authenticated USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "routine_tasks_insert"
    ON routine_tasks FOR INSERT
    TO authenticated WITH CHECK ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "routine_tasks_update"
    ON routine_tasks FOR UPDATE
    TO authenticated USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "routine_tasks_delete"
    ON routine_tasks FOR DELETE
    TO authenticated USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- anon 不允许访问用户数据表
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.routine_tasks TO authenticated;
GRANT ALL ON TABLE public.routine_tasks TO service_role;

-- ============================================
-- 5.5 日常任务完成记录表 (routine_completions) - Focus Console v3
-- ============================================

CREATE TABLE IF NOT EXISTS public.routine_completions (
  id              UUID PRIMARY KEY,                -- 客户端 crypto.randomUUID()
  routine_id      UUID NOT NULL REFERENCES public.routine_tasks(id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  date_key        DATE NOT NULL,                   -- 完成日期
  count           INT NOT NULL DEFAULT 1,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.routine_completion_events (
  id              UUID PRIMARY KEY,
  routine_id      UUID NOT NULL REFERENCES public.routine_tasks(id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  date_key        DATE NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_routine_completions_user_routine_date_key
  ON public.routine_completions (user_id, routine_id, date_key);
CREATE INDEX IF NOT EXISTS idx_routine_completion_events_user_routine_date
  ON public.routine_completion_events (user_id, routine_id, date_key);

-- 注：routine_id 外键索引由末尾 20260716001100 最终收敛块统一保证。

DROP TRIGGER IF EXISTS trg_routine_completions_updated_at ON public.routine_completions;
CREATE TRIGGER trg_routine_completions_updated_at
  BEFORE UPDATE ON public.routine_completions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.routine_completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.routine_completions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.routine_completion_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.routine_completion_events FORCE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "routine_completions_select"
    ON routine_completions FOR SELECT
    TO authenticated USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DROP POLICY IF EXISTS "routine_completions_insert" ON public.routine_completions;
DROP POLICY IF EXISTS "routine_completions_update" ON public.routine_completions;
DROP POLICY IF EXISTS "routine_completions_delete" ON public.routine_completions;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.routine_completions FROM authenticated;
GRANT SELECT ON TABLE public.routine_completions TO authenticated;
GRANT ALL ON TABLE public.routine_completions TO service_role;
REVOKE ALL ON TABLE public.routine_completion_events FROM authenticated;
REVOKE ALL ON TABLE public.routine_completion_events FROM anon;
GRANT ALL ON TABLE public.routine_completion_events TO service_role;

-- ============================================
-- 6. 清理日志表 (cleanup_logs)
-- ============================================

CREATE TABLE IF NOT EXISTS public.cleanup_logs (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  type VARCHAR(50) NOT NULL,
  details JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

ALTER TABLE public.cleanup_logs ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_cleanup_logs_created_at ON public.cleanup_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_cleanup_logs_attachment_cursor
  ON public.cleanup_logs (created_at DESC)
  WHERE type = 'attachment_cleanup';

-- ============================================
-- 6.1 任务 Tombstone 表 (task_tombstones)
-- 用于永久删除任务后防止复活
-- ============================================

CREATE TABLE IF NOT EXISTS public.task_tombstones (
  task_id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  deleted_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  deleted_by UUID REFERENCES auth.users(id)
);

ALTER TABLE public.task_tombstones ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_task_tombstones_project_deleted_task
  ON public.task_tombstones (project_id, deleted_at, task_id);
CREATE INDEX IF NOT EXISTS idx_task_tombstones_deleted_at
  ON public.task_tombstones (deleted_at);
-- 注：deleted_by 外键部分索引由末尾 20260716001100 最终收敛块统一保证。

-- RLS 策略（使用优化的 helper 函数）
DROP POLICY IF EXISTS "task_tombstones_select_owner" ON public.task_tombstones;
DROP POLICY IF EXISTS "task_tombstones_insert_owner" ON public.task_tombstones;

CREATE POLICY "task_tombstones_select_owner" ON public.task_tombstones FOR SELECT USING (
  project_id IN (SELECT public.user_accessible_project_ids())
);
CREATE POLICY "task_tombstones_insert_owner" ON public.task_tombstones FOR INSERT WITH CHECK (
  public.user_is_project_owner(project_id)
);

-- ============================================
-- 6.2 连接 Tombstone 表 (connection_tombstones)
-- 用于永久删除连接后防止复活
-- ============================================

CREATE TABLE IF NOT EXISTS public.connection_tombstones (
  connection_id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  deleted_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  deleted_by UUID REFERENCES auth.users(id) ON DELETE SET NULL
);

ALTER TABLE public.connection_tombstones ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_connection_tombstones_project_deleted_connection
  ON public.connection_tombstones(project_id, deleted_at, connection_id);
CREATE INDEX IF NOT EXISTS idx_connection_tombstones_deleted_at ON public.connection_tombstones(deleted_at);
-- 注：deleted_by 外键部分索引由末尾 20260716001100 最终收敛块统一保证。

-- RLS 策略（使用优化的 helper 函数）
DROP POLICY IF EXISTS "connection_tombstones_select" ON public.connection_tombstones;
DROP POLICY IF EXISTS "connection_tombstones_insert" ON public.connection_tombstones;

CREATE POLICY "connection_tombstones_select" ON public.connection_tombstones FOR SELECT USING (
  project_id IN (SELECT public.user_accessible_project_ids())
);

CREATE POLICY "connection_tombstones_insert" ON public.connection_tombstones FOR INSERT WITH CHECK (
  public.user_is_project_owner(project_id)
);

-- 11. purge_rate_limits 表（速率限制）
-- ============================================

CREATE TABLE IF NOT EXISTS public.purge_rate_limits (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  call_count INTEGER DEFAULT 0,
  window_start TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

ALTER TABLE public.purge_rate_limits ENABLE ROW LEVEL SECURITY;

-- RLS 策略
DROP POLICY IF EXISTS "purge_rate_limits_own" ON public.purge_rate_limits;

CREATE POLICY "purge_rate_limits_own" ON public.purge_rate_limits
  FOR ALL
  USING (user_id = (select auth.uid()))
  WITH CHECK (user_id = (select auth.uid()));

-- ============================================
-- 自定义类型
-- ============================================

-- purge_result 复合类型
DROP TYPE IF EXISTS purge_result CASCADE;
CREATE TYPE purge_result AS (
  purged_count INTEGER,
  attachment_paths TEXT[]
);

-- ============================================
-- 触发器和函数
-- ============================================

-- 防止 tombstone 连接复活的触发器
CREATE OR REPLACE FUNCTION prevent_tombstoned_connection_writes()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.connection_tombstones WHERE connection_id = NEW.id) THEN
    -- 静默忽略，防止旧客户端数据复活
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION public.prevent_tombstoned_connection_writes()
  SET search_path TO 'pg_catalog', 'public';

DROP TRIGGER IF EXISTS trg_prevent_connection_resurrection ON public.connections;
CREATE TRIGGER trg_prevent_connection_resurrection
  BEFORE INSERT OR UPDATE ON public.connections
  FOR EACH ROW
  EXECUTE FUNCTION prevent_tombstoned_connection_writes();

-- 自动记录 Connection Tombstone 的触发器
CREATE OR REPLACE FUNCTION record_connection_tombstone()
RETURNS TRIGGER AS $$
BEGIN
  -- 中文注释：任何物理删除都要落 tombstone，覆盖任务 purge 的级联删除路径。
  INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
  VALUES (OLD.id, OLD.project_id, NOW(), auth.uid())
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_record_connection_tombstone ON public.connections;
CREATE TRIGGER trg_record_connection_tombstone
  BEFORE DELETE ON public.connections
  FOR EACH ROW
  EXECUTE FUNCTION record_connection_tombstone();

-- 检查连接是否已被 tombstone
CREATE OR REPLACE FUNCTION public.is_connection_tombstoned(p_connection_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.connection_tombstones AS tombstone
    JOIN public.projects AS project ON project.id = tombstone.project_id
    WHERE tombstone.connection_id = p_connection_id
      AND (
        project.owner_id = (SELECT auth.uid())
        OR current_user = 'service_role'
      )
  );
$$;

REVOKE ALL ON FUNCTION public.is_connection_tombstoned(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_connection_tombstoned(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_connection_tombstoned(UUID) TO service_role;
GRANT SELECT, INSERT ON public.connection_tombstones TO service_role;
GRANT SELECT, INSERT ON public.connection_tombstones TO authenticated;

-- 防止 tombstone 任务复活的触发器
-- prevent_tombstoned_task_writes 函数已在后面的 MIGRATION 20251212_prevent_task_resurrection.sql 中定义（第 1379 行）

-- ============================================
-- 7. RLS 策略 - Projects
-- ============================================

DROP POLICY IF EXISTS "owner select" ON public.projects;
DROP POLICY IF EXISTS "owner insert" ON public.projects;
DROP POLICY IF EXISTS "owner update" ON public.projects;
DROP POLICY IF EXISTS "owner delete" ON public.projects;

CREATE POLICY "owner select" ON public.projects FOR SELECT USING (
  (select auth.uid()) = owner_id
);
CREATE POLICY "owner insert" ON public.projects FOR INSERT WITH CHECK ((select auth.uid()) = owner_id);
CREATE POLICY "owner update" ON public.projects FOR UPDATE USING (
  (select auth.uid()) = owner_id
) WITH CHECK ((select auth.uid()) = owner_id);
CREATE POLICY "owner delete" ON public.projects FOR DELETE USING (
  (select auth.uid()) = owner_id
  AND deleted_at IS NULL
);

-- ============================================
-- 8. RLS 策略 - Project Members
-- ============================================

DROP POLICY IF EXISTS "project_members select" ON public.project_members;
DROP POLICY IF EXISTS "project_members insert" ON public.project_members;
DROP POLICY IF EXISTS "project_members update" ON public.project_members;
DROP POLICY IF EXISTS "project_members delete" ON public.project_members;

CREATE POLICY "project_members select" ON public.project_members FOR SELECT USING (
  EXISTS (SELECT 1 FROM public.projects p WHERE p.id = project_members.project_id AND p.owner_id = auth.uid() AND p.deleted_at IS NULL)
);
CREATE POLICY "project_members insert" ON public.project_members FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM public.projects p WHERE p.id = project_members.project_id AND p.owner_id = auth.uid() AND p.deleted_at IS NULL)
);
CREATE POLICY "project_members update" ON public.project_members FOR UPDATE USING (
  EXISTS (SELECT 1 FROM public.projects p WHERE p.id = project_members.project_id AND p.owner_id = auth.uid() AND p.deleted_at IS NULL)
);
CREATE POLICY "project_members delete" ON public.project_members FOR DELETE USING (
  EXISTS (SELECT 1 FROM public.projects p WHERE p.id = project_members.project_id AND p.owner_id = auth.uid() AND p.deleted_at IS NULL)
);

-- ============================================
-- 9. RLS 策略 - Tasks
-- ============================================

DROP POLICY IF EXISTS "tasks owner select" ON public.tasks;
DROP POLICY IF EXISTS "tasks owner insert" ON public.tasks;
DROP POLICY IF EXISTS "tasks owner update" ON public.tasks;
DROP POLICY IF EXISTS "tasks owner delete" ON public.tasks;

-- 使用缓存的 helper 函数优化性能
CREATE POLICY "tasks owner select" ON public.tasks FOR SELECT USING (
  project_id IN (SELECT public.user_accessible_project_ids())
);
CREATE POLICY "tasks owner insert" ON public.tasks FOR INSERT WITH CHECK (
  public.user_has_project_access(project_id)
);
CREATE POLICY "tasks owner update" ON public.tasks FOR UPDATE USING (
  public.user_has_project_access(project_id)
);
CREATE POLICY "tasks owner delete" ON public.tasks FOR DELETE USING (
  public.user_is_project_owner(project_id)
);

-- ============================================
-- 10. RLS 策略 - Connections
-- ============================================

DROP POLICY IF EXISTS "connections owner select" ON public.connections;
DROP POLICY IF EXISTS "connections owner insert" ON public.connections;
DROP POLICY IF EXISTS "connections owner update" ON public.connections;
DROP POLICY IF EXISTS "connections owner delete" ON public.connections;

-- 使用缓存的 helper 函数优化性能
CREATE POLICY "connections owner select" ON public.connections FOR SELECT USING (
  project_id IN (SELECT public.user_accessible_project_ids())
);
CREATE POLICY "connections owner insert" ON public.connections FOR INSERT WITH CHECK (
  public.user_has_project_access(project_id)
);
CREATE POLICY "connections owner update" ON public.connections FOR UPDATE USING (
  public.user_has_project_access(project_id)
);
CREATE POLICY "connections owner delete" ON public.connections FOR DELETE USING (
  public.user_is_project_owner(project_id)
);

-- ============================================
-- 11. RLS 策略 - User Preferences
-- ============================================

DROP POLICY IF EXISTS "Users can view own preferences" ON public.user_preferences;
DROP POLICY IF EXISTS "Users can insert own preferences" ON public.user_preferences;
DROP POLICY IF EXISTS "Users can update own preferences" ON public.user_preferences;
DROP POLICY IF EXISTS "Users can delete own preferences" ON public.user_preferences;

CREATE POLICY "Users can view own preferences" ON public.user_preferences
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);
CREATE POLICY "Users can insert own preferences" ON public.user_preferences
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);
CREATE POLICY "Users can update own preferences" ON public.user_preferences
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);
CREATE POLICY "Users can delete own preferences" ON public.user_preferences
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

REVOKE ALL ON TABLE public.user_preferences FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_preferences TO authenticated;
GRANT ALL ON TABLE public.user_preferences TO service_role;

-- ============================================
-- 12. 附件 RPC 函数
-- ============================================

-- 添加附件（原子操作）
CREATE OR REPLACE FUNCTION append_task_attachment(p_task_id UUID, p_attachment JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public' AS $$
DECLARE
  v_current_attachments JSONB;
  v_attachment_id TEXT;
  v_project_id UUID;
BEGIN
  v_attachment_id := p_attachment->>'id';
  IF v_attachment_id IS NULL THEN RAISE EXCEPTION 'Attachment must have an id'; END IF;

  SELECT project_id, attachments INTO v_project_id, v_current_attachments
  FROM public.tasks
  WHERE id = p_task_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Task not found: %', p_task_id; END IF;
  IF NOT public.user_is_project_owner(v_project_id) THEN RAISE EXCEPTION 'not authorized'; END IF;
  IF v_current_attachments IS NULL THEN v_current_attachments := '[]'::JSONB; END IF;

  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_current_attachments) AS elem WHERE elem->>'id' = v_attachment_id) THEN
    RETURN TRUE;
  END IF;

  UPDATE public.tasks
  SET attachments = v_current_attachments || p_attachment, updated_at = NOW()
  WHERE id = p_task_id;
  RETURN TRUE;
END; $$;

-- 移除附件（原子操作）
CREATE OR REPLACE FUNCTION remove_task_attachment(p_task_id UUID, p_attachment_id TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public' AS $$
DECLARE
  v_current_attachments JSONB;
  v_new_attachments JSONB;
  v_project_id UUID;
BEGIN
  SELECT project_id, attachments INTO v_project_id, v_current_attachments
  FROM public.tasks
  WHERE id = p_task_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Task not found: %', p_task_id; END IF;
  IF NOT public.user_is_project_owner(v_project_id) THEN RAISE EXCEPTION 'not authorized'; END IF;
  IF v_current_attachments IS NULL OR jsonb_array_length(v_current_attachments) = 0 THEN RETURN TRUE; END IF;

  SELECT COALESCE(jsonb_agg(elem), '[]'::JSONB) INTO v_new_attachments
  FROM jsonb_array_elements(v_current_attachments) AS elem WHERE elem->>'id' != p_attachment_id;

  UPDATE public.tasks
  SET attachments = v_new_attachments, updated_at = NOW()
  WHERE id = p_task_id;
  RETURN TRUE;
END; $$;

-- 授予 authenticated 用户执行权限
GRANT EXECUTE ON FUNCTION append_task_attachment(UUID, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION remove_task_attachment(UUID, TEXT) TO authenticated;

-- ============================================
-- 13. 清理函数
-- ============================================

-- 清理软删除任务（30天后）
CREATE OR REPLACE FUNCTION public.cleanup_old_deleted_tasks()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
BEGIN
  WITH expired_tasks AS MATERIALIZED (
    SELECT tasks.id AS task_id, tasks.project_id
    FROM public.tasks AS tasks
    WHERE tasks.deleted_at IS NOT NULL
      AND tasks.deleted_at < NOW() - INTERVAL '30 days'
    ORDER BY tasks.deleted_at ASC, tasks.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF tasks SKIP LOCKED
  ),
  task_tombstone_rows AS (
    INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
    SELECT candidates.task_id, candidates.project_id, NOW(), NULL
    FROM expired_tasks AS candidates
    ON CONFLICT (task_id)
    DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by
    RETURNING task_id, project_id
  ),
  expired_connections AS MATERIALIZED (
    SELECT DISTINCT connections.id AS connection_id, connections.project_id
    FROM public.connections AS connections
    JOIN task_tombstone_rows AS tombstones
      ON tombstones.project_id = connections.project_id
    WHERE connections.source_id = tombstones.task_id
       OR connections.target_id = tombstones.task_id
  ),
  connection_tombstone_rows AS (
    INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
    SELECT connections.connection_id, connections.project_id, NOW(), NULL
    FROM expired_connections AS connections
    ON CONFLICT (connection_id)
    DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by
    RETURNING connection_id
  ),
  deleted_connections AS (
    DELETE FROM public.connections AS connections
    USING connection_tombstone_rows AS tombstones
    WHERE connections.id = tombstones.connection_id
    RETURNING connections.id
  ),
  deleted_tasks AS (
    DELETE FROM public.tasks AS tasks
    USING task_tombstone_rows AS tombstones
    WHERE tasks.id = tombstones.task_id
    RETURNING tasks.id
  )
  SELECT COUNT(*)::INTEGER INTO v_deleted_count FROM deleted_tasks;

  IF v_deleted_count > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES ('deleted_tasks_cleanup', jsonb_build_object(
      'deleted_count', v_deleted_count,
      'cleanup_time', NOW(),
      'mode', 'bounded_tombstone_then_delete'
    ));
  END IF;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_deleted_tasks()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_deleted_tasks()
  TO service_role;

-- 清理旧日志（30天后）
CREATE OR REPLACE FUNCTION public.cleanup_old_logs()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
BEGIN
  WITH candidates AS MATERIALIZED (
    SELECT logs.id
    FROM public.cleanup_logs AS logs
    WHERE logs.created_at < NOW() - INTERVAL '30 days'
    ORDER BY logs.created_at ASC, logs.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF logs SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.cleanup_logs AS logs
    USING candidates
    WHERE logs.id = candidates.id
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_deleted_count FROM deleted;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_logs()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_logs()
  TO service_role;

-- 清理软删除连接（30天后）
CREATE OR REPLACE FUNCTION public.cleanup_old_deleted_connections()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
BEGIN
  WITH expired_connections AS MATERIALIZED (
    SELECT connections.id AS connection_id, connections.project_id
    FROM public.connections AS connections
    WHERE connections.deleted_at IS NOT NULL
      AND connections.deleted_at < NOW() - INTERVAL '30 days'
    ORDER BY connections.deleted_at ASC, connections.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF connections SKIP LOCKED
  ),
  connection_tombstone_rows AS (
    INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
    SELECT connections.connection_id, connections.project_id, NOW(), NULL
    FROM expired_connections AS connections
    ON CONFLICT (connection_id)
    DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by
    RETURNING connection_id
  ),
  deleted_connections AS (
    DELETE FROM public.connections AS connections
    USING connection_tombstone_rows AS tombstones
    WHERE connections.id = tombstones.connection_id
    RETURNING connections.id
  )
  SELECT COUNT(*)::INTEGER INTO v_deleted_count FROM deleted_connections;

  IF v_deleted_count > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES ('deleted_connections_cleanup', jsonb_build_object(
      'deleted_count', v_deleted_count,
      'cleanup_time', NOW(),
      'mode', 'bounded_tombstone_then_delete'
    ));
  END IF;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_deleted_connections()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_deleted_connections()
  TO service_role;

-- ============================================
-- 13.1 软删除清理定时任务（pg_cron，可选）
-- ============================================
-- 目标：在支持 pg_cron 的环境中，自动调度软删除清理任务
-- 说明：
-- - 幂等：重复执行会先移除旧任务再重建
-- - 容错：如果当前实例不支持 pg_cron，仅输出 NOTICE，不中断初始化
-- - 函数校验：调度前确认清理函数存在，避免静默失败
-- - 与 scripts/cleanup-cron-setup.sql 保持同步（后者为独立可执行版本，使用 EXCEPTION 而非 NOTICE）
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_cron;
  EXCEPTION
    WHEN OTHERS THEN
      RAISE NOTICE 'pg_cron 不可用，跳过清理定时任务配置: %', SQLERRM;
      RAISE NOTICE '可后续执行 scripts/cleanup-cron-setup.sql 重试';
      RETURN;
  END;

  -- 验证 cron schema 生效
  IF to_regnamespace('cron') IS NULL THEN
    RAISE NOTICE 'pg_cron 扩展未生效（cron schema 不存在），跳过配置';
    RETURN;
  END IF;

  -- 校验清理函数存在性（避免静默注册无效任务）
  IF to_regprocedure('public.cleanup_old_deleted_tasks()') IS NULL THEN
    RAISE NOTICE '缺少函数 cleanup_old_deleted_tasks()，跳过 cron 配置';
    RETURN;
  END IF;
  IF to_regprocedure('public.cleanup_old_deleted_connections()') IS NULL THEN
    RAISE NOTICE '缺少函数 cleanup_old_deleted_connections()，跳过 cron 配置';
    RETURN;
  END IF;
  IF to_regprocedure('public.cleanup_old_logs()') IS NULL THEN
    RAISE NOTICE '缺少函数 cleanup_old_logs()，跳过 cron 配置';
    RETURN;
  END IF;

  -- 清理旧任务（如果存在），幂等处理
  PERFORM cron.unschedule(jobid)
  FROM cron.job
  WHERE jobname IN (
    'nanoflow-cleanup-deleted-tasks',
    'nanoflow-cleanup-deleted-connections',
    'nanoflow-cleanup-logs'
  );

  -- 每天 03:10 UTC 清理软删除任务
  PERFORM cron.schedule(
    'nanoflow-cleanup-deleted-tasks',
    '10 3 * * *',
    $job$SELECT public.cleanup_old_deleted_tasks();$job$
  );

  -- 每天 03:20 UTC 清理软删除连接
  PERFORM cron.schedule(
    'nanoflow-cleanup-deleted-connections',
    '20 3 * * *',
    $job$SELECT public.cleanup_old_deleted_connections();$job$
  );

  -- 每天 03:30 UTC 清理旧日志
  PERFORM cron.schedule(
    'nanoflow-cleanup-logs',
    '30 3 * * *',
    $job$SELECT public.cleanup_old_logs();$job$
  );

  RAISE NOTICE 'pg_cron 清理任务已配置: nanoflow-cleanup-deleted-tasks, nanoflow-cleanup-deleted-connections, nanoflow-cleanup-logs';
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE '配置 pg_cron 清理任务失败（已忽略，不影响初始化）: %', SQLERRM;
    RAISE NOTICE '可后续执行 scripts/cleanup-cron-setup.sql 单独配置';
END $$;

-- 迁移函数：从 JSONB 到独立表
CREATE OR REPLACE FUNCTION migrate_project_data_to_v2(p_project_id UUID)
RETURNS TABLE (
  tasks_migrated INTEGER,
  connections_migrated INTEGER,
  errors TEXT[]
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public' AS $$
DECLARE
  project_record RECORD;
  task_data JSONB;
  conn_data JSONB;
  task_record JSONB;
  conn_record JSONB;
  task_id UUID;
  task_count INTEGER := 0;
  conn_count INTEGER := 0;
  error_list TEXT[] := ARRAY[]::TEXT[];
  old_id_to_new_id JSONB := '{}'::jsonb;
BEGIN
  -- 获取项目数据
  SELECT * INTO project_record
  FROM public.projects
  WHERE id = p_project_id;

  IF NOT FOUND THEN
    error_list := array_append(error_list, 'Project not found: ' || p_project_id::text);
    RETURN QUERY SELECT 0, 0, error_list;
    RETURN;
  END IF;

  -- 检查是否已迁移
  IF project_record.migrated_to_v2 = TRUE THEN
    error_list := array_append(error_list, 'Project already migrated');
    RETURN QUERY SELECT 0, 0, error_list;
    RETURN;
  END IF;

  -- 获取 tasks 数组
  task_data := COALESCE(project_record.data->'tasks', '[]'::jsonb);

  -- 迁移每个任务
  FOR task_record IN SELECT * FROM jsonb_array_elements(task_data)
  LOOP
    BEGIN
      -- 生成新的 UUID（保留原 ID 作为映射）
      task_id := COALESCE(
        (task_record->>'id')::uuid,
        gen_random_uuid()
      );

      -- 存储 ID 映射
      old_id_to_new_id := old_id_to_new_id || jsonb_build_object(
        task_record->>'id',
        task_id::text
      );

      -- 插入任务（如果不存在）
      INSERT INTO public.tasks (
        id,
        project_id,
        parent_id,
        title,
        content,
        stage,
        "order",
        rank,
        status,
        x,
        y,
        short_id,
        priority,
        due_date,
        tags,
        attachments,
        deleted_at,
        created_at
      ) VALUES (
        task_id,
        p_project_id,
        NULL, -- parent_id 稍后更新
        COALESCE(task_record->>'title', ''),
        COALESCE(task_record->>'content', ''),
        (task_record->>'stage')::INTEGER,
        COALESCE((task_record->>'order')::INTEGER, 0),
        COALESCE((task_record->>'rank')::NUMERIC, 10000),
        COALESCE(task_record->>'status', 'active'),
        COALESCE((task_record->>'x')::NUMERIC, 0),
        COALESCE((task_record->>'y')::NUMERIC, 0),
        task_record->>'shortId',
        task_record->>'priority',
        CASE WHEN task_record->>'dueDate' IS NOT NULL
             THEN (task_record->>'dueDate')::TIMESTAMP WITH TIME ZONE
             ELSE NULL END,
        COALESCE(task_record->'tags', '[]'::jsonb),
        COALESCE(task_record->'attachments', '[]'::jsonb),
        CASE WHEN task_record->>'deletedAt' IS NOT NULL
             THEN (task_record->>'deletedAt')::TIMESTAMP WITH TIME ZONE
             ELSE NULL END,
        COALESCE(
          (task_record->>'createdDate')::TIMESTAMP WITH TIME ZONE,
          NOW()
        )
      )
      ON CONFLICT (id) DO NOTHING;

      task_count := task_count + 1;

    EXCEPTION WHEN OTHERS THEN
      error_list := array_append(error_list,
        'Error migrating task: ' || SQLERRM || ' - ' || task_record::text
      );
    END;
  END LOOP;

  -- 更新 parent_id 关系
  FOR task_record IN SELECT * FROM jsonb_array_elements(task_data)
  LOOP
    IF task_record->>'parentId' IS NOT NULL THEN
      BEGIN
        UPDATE public.tasks
        SET parent_id = (old_id_to_new_id->>(task_record->>'parentId'))::UUID
        WHERE id = (old_id_to_new_id->>(task_record->>'id'))::UUID
        AND project_id = p_project_id;
      EXCEPTION WHEN OTHERS THEN
        error_list := array_append(error_list,
          'Error updating parent_id: ' || SQLERRM
        );
      END;
    END IF;
  END LOOP;

  -- 获取 connections 数组
  conn_data := COALESCE(project_record.data->'connections', '[]'::jsonb);

  -- 迁移每个连接
  FOR conn_record IN SELECT * FROM jsonb_array_elements(conn_data)
  LOOP
    BEGIN
      -- 插入连接
      INSERT INTO public.connections (
        project_id,
        source_id,
        target_id,
        description
      ) VALUES (
        p_project_id,
        (old_id_to_new_id->>(conn_record->>'source'))::UUID,
        (old_id_to_new_id->>(conn_record->>'target'))::UUID,
        conn_record->>'description'
      )
      ON CONFLICT (project_id, source_id, target_id) DO NOTHING;

      conn_count := conn_count + 1;

    EXCEPTION WHEN OTHERS THEN
      error_list := array_append(error_list,
        'Error migrating connection: ' || SQLERRM || ' - ' || conn_record::text
      );
    END;
  END LOOP;

  -- 标记项目已迁移
  UPDATE public.projects
  SET migrated_to_v2 = TRUE
  WHERE id = p_project_id;

  RETURN QUERY SELECT task_count, conn_count, error_list;
END; $$;

GRANT EXECUTE ON FUNCTION migrate_project_data_to_v2(UUID) TO authenticated;

-- 批量迁移所有项目
CREATE OR REPLACE FUNCTION migrate_all_projects_to_v2()
RETURNS TABLE (
  project_id UUID,
  project_title TEXT,
  tasks_migrated INTEGER,
  connections_migrated INTEGER,
  errors TEXT[]
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public' AS $$
DECLARE
  project_record RECORD;
  migration_result RECORD;
BEGIN
  FOR project_record IN
    SELECT id, title
    FROM public.projects
    WHERE migrated_to_v2 = FALSE OR migrated_to_v2 IS NULL
  LOOP
    SELECT * INTO migration_result
    FROM migrate_project_data_to_v2(project_record.id);

    RETURN QUERY SELECT
      project_record.id,
      project_record.title,
      migration_result.tasks_migrated,
      migration_result.connections_migrated,
      migration_result.errors;
  END LOOP;
END; $$;

GRANT EXECUTE ON FUNCTION migrate_all_projects_to_v2() TO authenticated;

-- 永久删除任务（写入 tombstone + 物理删除）
-- 核心 RPC：防止已删除任务复活
CREATE OR REPLACE FUNCTION purge_tasks_v2(p_project_id UUID, p_task_ids UUID[])
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public' AS $$
DECLARE
  purged_count INTEGER;
BEGIN
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'p_project_id is required';
  END IF;

  IF p_task_ids IS NULL OR array_length(p_task_ids, 1) IS NULL THEN
    RETURN 0;
  END IF;

  IF NOT public.user_has_project_access(p_project_id) THEN
    RAISE EXCEPTION 'not authorized';
  END IF;

  -- 仅为当前 project 中真实存在的任务落 tombstone，禁止跨项目污染
  WITH to_purge AS (
    SELECT candidate.task_id
    FROM (
      SELECT t.id AS task_id
      FROM public.tasks t
      WHERE t.project_id = p_project_id
        AND t.id = ANY(p_task_ids)

      UNION

      SELECT tt.task_id
      FROM public.task_tombstones tt
      WHERE tt.project_id = p_project_id
        AND tt.task_id = ANY(p_task_ids)
    ) AS candidate
  )
  INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
  SELECT task_id, p_project_id, now(), auth.uid()
  FROM to_purge
  ON CONFLICT (task_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  -- 中文注释：任务 purge 会直接带走关联连接，必须先显式落 connection tombstone，避免另一端长期残留旧连接。
  INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
  SELECT c.id, c.project_id, now(), auth.uid()
  FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids))
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  -- 删除相关连接
  DELETE FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids));

  -- 删除 tasks 行（如果存在）
  WITH del AS (
    DELETE FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
    RETURNING t.id
  )
  SELECT count(*) INTO purged_count FROM del;

  RETURN COALESCE(purged_count, 0);
END; $$;

GRANT EXECUTE ON FUNCTION purge_tasks_v2(UUID, UUID[]) TO authenticated;

-- 清理过期软删除附件
CREATE OR REPLACE FUNCTION cleanup_deleted_attachments(retention_days INTEGER DEFAULT 30)
RETURNS TABLE(deleted_count INTEGER, storage_paths TEXT[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public' AS $$
DECLARE
  cutoff_date TIMESTAMPTZ;
  paths_to_delete TEXT[] := ARRAY[]::TEXT[];
  task_record RECORD;
  attachment JSONB;
  total_deleted INTEGER := 0;
BEGIN
  cutoff_date := NOW() - (retention_days || ' days')::INTERVAL;

  FOR task_record IN
    SELECT t.id AS task_id, t.project_id, t.attachments, p.owner_id
    FROM tasks t JOIN projects p ON t.project_id = p.id
    WHERE t.attachments IS NOT NULL AND jsonb_array_length(t.attachments) > 0
  LOOP
    FOR attachment IN SELECT * FROM jsonb_array_elements(task_record.attachments) LOOP
      IF attachment->>'deletedAt' IS NOT NULL AND (attachment->>'deletedAt')::TIMESTAMPTZ < cutoff_date THEN
        paths_to_delete := array_append(paths_to_delete,
          task_record.owner_id || '/' || task_record.project_id || '/' || task_record.task_id || '/' || (attachment->>'id')
        );
        total_deleted := total_deleted + 1;
      END IF;
    END LOOP;

    UPDATE tasks SET attachments = (
      SELECT jsonb_agg(att) FROM jsonb_array_elements(task_record.attachments) AS att
      WHERE att->>'deletedAt' IS NULL OR (att->>'deletedAt')::TIMESTAMPTZ >= cutoff_date
    ) WHERE id = task_record.task_id AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(task_record.attachments) AS att
      WHERE att->>'deletedAt' IS NOT NULL AND (att->>'deletedAt')::TIMESTAMPTZ < cutoff_date
    );
  END LOOP;

  RETURN QUERY SELECT total_deleted, paths_to_delete;
END; $$;

GRANT EXECUTE ON FUNCTION cleanup_deleted_attachments TO service_role;

-- ============================================
-- 14. 配置 REPLICA IDENTITY（Realtime DELETE 事件所需）
-- ============================================

ALTER TABLE public.projects REPLICA IDENTITY FULL;
ALTER TABLE public.tasks REPLICA IDENTITY FULL;
ALTER TABLE public.connections REPLICA IDENTITY FULL;

-- ============================================
-- 15. 启用实时订阅
-- ============================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'projects') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.projects;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'tasks') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.tasks;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'connections') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.connections;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'user_preferences') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.user_preferences;
  END IF;
END $$;

-- ============================================
-- 16. Storage 策略（attachments 桶）
-- ============================================

-- 用户可以上传自己的附件 (路径格式: {user_id}/{project_id}/{task_id}/{filename})
DROP POLICY IF EXISTS "Users can upload own attachments" ON storage.objects;
CREATE POLICY "Users can upload own attachments" ON storage.objects FOR INSERT TO authenticated
WITH CHECK (bucket_id = 'attachments' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text);

-- 用户可以查看自己的附件
DROP POLICY IF EXISTS "Users can view own attachments" ON storage.objects;
CREATE POLICY "Users can view own attachments" ON storage.objects FOR SELECT TO authenticated
USING (bucket_id = 'attachments' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text);

-- 用户可以删除自己的附件
DROP POLICY IF EXISTS "Users can delete own attachments" ON storage.objects;
CREATE POLICY "Users can delete own attachments" ON storage.objects FOR DELETE TO authenticated
USING (bucket_id = 'attachments' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text);

-- 用户可以更新自己的附件元数据（2026-01-07 补齐）
DROP POLICY IF EXISTS "Users can update own attachments" ON storage.objects;
CREATE POLICY "Users can update own attachments" ON storage.objects FOR UPDATE TO authenticated
USING (bucket_id = 'attachments' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text)
WITH CHECK (bucket_id = 'attachments' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text);

-- 旧策略与 owner-only SELECT 完全重复，保留会让每次读取执行两套 permissive policy。
DROP POLICY IF EXISTS "Project members can view attachments" ON storage.objects;

-- ============================================
-- 完成！
-- ============================================
--
-- 数据库表：
--   ✓ projects          - 项目
--   ✓ project_members   - 项目成员（协作预留）
--   ✓ tasks             - 任务（含 deleted_at 软删除）
--   ✓ connections       - 任务连接（含 title, deleted_at）
--   ✓ user_preferences  - 用户偏好
--   ✓ cleanup_logs      - 清理日志
--   ✓ task_tombstones   - 任务永久删除记录（防止复活）
--
-- RPC 函数：
--   ✓ append_task_attachment(task_id, attachment)
--   ✓ remove_task_attachment(task_id, attachment_id)
--   ✓ cleanup_old_deleted_tasks()
--   ✓ cleanup_old_deleted_connections()
--   ✓ cleanup_old_logs()
--   ✓ cleanup_deleted_attachments(retention_days)
--   ✓ purge_tasks_v2(project_id, task_ids)  - 永久删除任务（写入 tombstone）
--
-- 定时任务：
--   - 本脚本第 13.1 节会自动尝试配置：
--       nanoflow-cleanup-deleted-tasks
--       nanoflow-cleanup-deleted-connections
--       nanoflow-cleanup-logs
--   - 若实例不支持 pg_cron，可后续执行 scripts/cleanup-cron-setup.sql 重试
--
-- Storage 桶配置（需要在 Dashboard 中创建）：
--   Name: attachments
--   Public: false
--   File size limit: 10MB
-- ============================================================
-- [MIGRATION] 20251203_sync_schema_with_code.sql
-- ============================================================
-- ============================================
-- 同步数据库 Schema 与项目代码
-- 日期: 2025-12-03
-- ============================================

-- 1. 为 user_preferences 表添加缺失的列
ALTER TABLE user_preferences
  ADD COLUMN IF NOT EXISTS layout_direction varchar(10) DEFAULT 'ltr',
  ADD COLUMN IF NOT EXISTS floating_window_pref varchar(10) DEFAULT 'auto',
  ADD COLUMN IF NOT EXISTS last_backup_proof_at timestamptz DEFAULT NULL;

-- 添加约束检查
DO $$
BEGIN
  -- 删除旧约束（如果存在）然后添加新约束
  ALTER TABLE user_preferences DROP CONSTRAINT IF EXISTS user_preferences_layout_direction_check;
  ALTER TABLE user_preferences ADD CONSTRAINT user_preferences_layout_direction_check
    CHECK (layout_direction IS NULL OR layout_direction IN ('ltr', 'rtl'));

  ALTER TABLE user_preferences DROP CONSTRAINT IF EXISTS user_preferences_floating_window_pref_check;
  ALTER TABLE user_preferences ADD CONSTRAINT user_preferences_floating_window_pref_check
    CHECK (floating_window_pref IS NULL OR floating_window_pref IN ('auto', 'fixed'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 2. 清理日志表与清理函数已在文件早期定义（保持幂等重跑）

-- 6. 为 cleanup_logs 表添加索引
CREATE INDEX IF NOT EXISTS idx_cleanup_logs_created_at ON public.cleanup_logs (created_at);

-- 7. 授予必要的权限
REVOKE ALL ON TABLE public.cleanup_logs FROM authenticated;
REVOKE ALL ON TABLE public.cleanup_logs FROM anon;
GRANT ALL ON TABLE public.cleanup_logs TO service_role;
GRANT EXECUTE ON FUNCTION cleanup_old_deleted_tasks() TO service_role;
GRANT EXECUTE ON FUNCTION cleanup_old_logs() TO service_role;
-- ============================================================
-- [MIGRATION] 20251208_fix_realtime_delete_events.sql
-- ============================================================
-- ============================================
-- 修复 Realtime DELETE 事件问题
-- 日期: 2025-12-08
-- ============================================
--
-- 问题描述:
-- 当在一个设备上删除任务时，其他设备无法接收到删除事件
-- 这是因为表缺少 REPLICA IDENTITY FULL 配置
--
-- 解决方案:
-- 设置 REPLICA IDENTITY FULL 确保 DELETE 事件包含完整的旧行数据
-- 这样客户端可以正确识别被删除的记录

-- 设置 REPLICA IDENTITY FULL
-- 注意：这会增加一些存储开销，但对于确保跨设备同步的正确性是必需的
ALTER TABLE public.projects REPLICA IDENTITY FULL;
ALTER TABLE public.tasks REPLICA IDENTITY FULL;
ALTER TABLE public.connections REPLICA IDENTITY FULL;

-- 验证配置（可选，用于调试）
-- SELECT
--   n.nspname as schemaname,
--   c.relname as tablename,
--   CASE c.relreplident
--     WHEN 'd' THEN 'DEFAULT (primary key)'
--     WHEN 'n' THEN 'NOTHING'
--     WHEN 'f' THEN 'FULL'
--     WHEN 'i' THEN 'INDEX'
--   END as replica_identity
-- FROM pg_class c
-- JOIN pg_namespace n ON n.oid = c.relnamespace
-- WHERE n.nspname = 'public'
-- AND c.relname IN ('projects', 'tasks', 'connections');
-- ============================================================
-- [MIGRATION] 20251212_hardening_and_indexes.sql
-- ============================================================
-- ============================================
-- 安全加固 + 性能小优化（search_path + 外键索引 + RLS initplan）
-- 日期: 2025-12-12
-- ============================================

-- 1) 性能：为未覆盖的外键列补齐索引
-- 注：idx_project_members_invited_by 已移除（invited_by 极少作为查询条件）

CREATE INDEX IF NOT EXISTS idx_task_tombstones_project_deleted_task
  ON public.task_tombstones (project_id, deleted_at, task_id);

-- 2) 安全：为函数显式设置 search_path（避免 search_path 可变引发的劫持风险）
-- 说明：优先 pg_catalog，确保内建函数解析更安全。

DROP POLICY IF EXISTS "owner delete" ON public.projects;
CREATE POLICY "owner delete" ON public.projects
  FOR DELETE
  TO public
  USING ((select auth.uid()) = owner_id);

-- project_members
DROP POLICY IF EXISTS "project_members select" ON public.project_members;
CREATE POLICY "project_members select" ON public.project_members
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = project_members.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "project_members insert" ON public.project_members;
CREATE POLICY "project_members insert" ON public.project_members
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = project_members.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "project_members update" ON public.project_members;
CREATE POLICY "project_members update" ON public.project_members
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = project_members.project_id
        AND p.owner_id = (select auth.uid())
      AND p.deleted_at IS NULL
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = project_members.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "project_members delete" ON public.project_members;
CREATE POLICY "project_members delete" ON public.project_members
  FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = project_members.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

REVOKE ALL ON TABLE public.project_members FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.project_members TO authenticated;
GRANT ALL ON TABLE public.project_members TO service_role;

-- tasks
DROP POLICY IF EXISTS "tasks owner select" ON public.tasks;
CREATE POLICY "tasks owner select" ON public.tasks
  FOR SELECT
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = tasks.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "tasks owner insert" ON public.tasks;
CREATE POLICY "tasks owner insert" ON public.tasks
  FOR INSERT
  TO public
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = tasks.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "tasks owner update" ON public.tasks;
CREATE POLICY "tasks owner update" ON public.tasks
  FOR UPDATE
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = tasks.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "tasks owner delete" ON public.tasks;
CREATE POLICY "tasks owner delete" ON public.tasks
  FOR DELETE
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = tasks.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

-- connections
DROP POLICY IF EXISTS "connections owner select" ON public.connections;
CREATE POLICY "connections owner select" ON public.connections
  FOR SELECT
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = connections.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "connections owner insert" ON public.connections;
CREATE POLICY "connections owner insert" ON public.connections
  FOR INSERT
  TO public
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = connections.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "connections owner update" ON public.connections;
CREATE POLICY "connections owner update" ON public.connections
  FOR UPDATE
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = connections.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "connections owner delete" ON public.connections;
CREATE POLICY "connections owner delete" ON public.connections
  FOR DELETE
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = connections.project_id
        AND p.owner_id = (select auth.uid())
        AND p.deleted_at IS NULL
    )
  );

-- user_preferences
DROP POLICY IF EXISTS "Users can view own preferences" ON public.user_preferences;
CREATE POLICY "Users can view own preferences" ON public.user_preferences
  FOR SELECT
  TO public
  USING ((select auth.uid()) = user_id);

DROP POLICY IF EXISTS "Users can insert own preferences" ON public.user_preferences;
CREATE POLICY "Users can insert own preferences" ON public.user_preferences
  FOR INSERT
  TO public
  WITH CHECK ((select auth.uid()) = user_id);

DROP POLICY IF EXISTS "Users can update own preferences" ON public.user_preferences;
CREATE POLICY "Users can update own preferences" ON public.user_preferences
  FOR UPDATE
  TO public
  USING ((select auth.uid()) = user_id);

DROP POLICY IF EXISTS "Users can delete own preferences" ON public.user_preferences;
CREATE POLICY "Users can delete own preferences" ON public.user_preferences
  FOR DELETE
  TO public
  USING ((select auth.uid()) = user_id);

-- task_tombstones
DROP POLICY IF EXISTS "task_tombstones_select_owner" ON public.task_tombstones;
CREATE POLICY "task_tombstones_select_owner" ON public.task_tombstones
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = task_tombstones.project_id
        AND p.owner_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "task_tombstones_insert_owner" ON public.task_tombstones;
CREATE POLICY "task_tombstones_insert_owner" ON public.task_tombstones
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = task_tombstones.project_id
        AND p.owner_id = (select auth.uid())
    )
  );
-- ============================================================
-- [MIGRATION] 20251212_prevent_task_resurrection.sql
-- ============================================================
-- ============================================
-- 阻止“永久删除任务”被旧端 upsert 复活
-- 日期: 2025-12-12
-- ============================================
--
-- 背景：
-- 1) 物理 DELETE 后，如果某个离线/旧版本客户端仍持有该 task 并执行 upsert，
--    Postgres 会将其当作 INSERT，从而把任务“插回”云端（复活）。
-- 2) 解决思路：为“永久删除”建立不可逆 tombstone。
--    - purge RPC：写入 tombstone + 删除 tasks 行（以及相关 connections）。
--    - trigger：拦截对 tombstoned task_id 的 INSERT/UPDATE，直接丢弃写入，避免复活。

-- 注意：task_tombstones 表及相关 RLS 策略已在文件早期（第 248 行附近）创建

-- 2) purge RPC：批量永久删除任务（写 tombstone + 删除 tasks + 删除相关 connections）
CREATE OR REPLACE FUNCTION public.purge_tasks(p_task_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  purged_count integer;
BEGIN
  IF p_task_ids IS NULL OR array_length(p_task_ids, 1) IS NULL THEN
    RETURN 0;
  END IF;

  WITH to_purge AS (
    SELECT t.id AS task_id, t.project_id
    FROM public.tasks t
    JOIN public.projects p ON p.id = t.project_id
    WHERE t.id = ANY(p_task_ids)
      AND p.owner_id = auth.uid()
  ),
  ins AS (
    INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
    SELECT task_id, project_id, now(), auth.uid()
    FROM to_purge
    ON CONFLICT (task_id)
    DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by
    RETURNING task_id
  ),
  del_connections AS (
    DELETE FROM public.connections c
    USING to_purge tp
    WHERE c.project_id = tp.project_id
      AND (c.source_id = tp.task_id OR c.target_id = tp.task_id)
  ),
  del_tasks AS (
    DELETE FROM public.tasks t
    USING to_purge tp
    WHERE t.id = tp.task_id
    RETURNING t.id
  )
  SELECT count(*) INTO purged_count FROM del_tasks;

  RETURN COALESCE(purged_count, 0);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.purge_tasks(uuid[]) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.purge_tasks(uuid[]) TO service_role;

-- safe_delete_tasks: 安全删除任务（软删除+限制）
CREATE OR REPLACE FUNCTION public.safe_delete_tasks(p_task_ids uuid[], p_project_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  deleted_count integer;
  total_tasks integer;
BEGIN
  -- 参数校验
  IF p_task_ids IS NULL OR array_length(p_task_ids, 1) IS NULL THEN
    RETURN 0;
  END IF;

  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'p_project_id is required';
  END IF;

  IF NOT public.user_has_project_access(p_project_id) THEN
    RAISE EXCEPTION 'not authorized';
  END IF;

  -- 获取项目总任务数
  SELECT count(*) INTO total_tasks
  FROM public.tasks
  WHERE project_id = p_project_id AND deleted_at IS NULL;

  -- 限制：单次最多删除 50 条或 50% 的任务
  IF array_length(p_task_ids, 1) > 50 THEN
    RAISE EXCEPTION 'Cannot delete more than 50 tasks at once';
  END IF;

  IF array_length(p_task_ids, 1) > (total_tasks * 0.5) THEN
    RAISE EXCEPTION 'Cannot delete more than 50%% of tasks at once';
  END IF;

  -- 软删除任务
  WITH del AS (
    UPDATE public.tasks
    SET deleted_at = now()
    WHERE id = ANY(p_task_ids)
      AND project_id = p_project_id
      AND deleted_at IS NULL
    RETURNING id
  )
  SELECT count(*) INTO deleted_count FROM del;

  RETURN COALESCE(deleted_count, 0);
END;
$$;

GRANT EXECUTE ON FUNCTION public.safe_delete_tasks(uuid[], uuid) TO authenticated;

-- purge_tasks_v3: 永久删除任务并返回附件路径（带速率限制）
CREATE OR REPLACE FUNCTION public.purge_tasks_v3(p_project_id uuid, p_task_ids uuid[])
RETURNS purge_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  result purge_result;
  v_owner_id uuid;
  task_record RECORD;
  attachment jsonb;
  attachment_paths text[] := ARRAY[]::text[];
  file_ext text;
  current_user_id uuid;
  rate_limit_record RECORD;
  max_calls_per_minute CONSTANT integer := 10;
  max_tasks_per_call CONSTANT integer := 100;
BEGIN
  result.purged_count := 0;
  result.attachment_paths := ARRAY[]::text[];
  current_user_id := auth.uid();

  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'p_project_id is required';
  END IF;

  IF p_task_ids IS NULL OR array_length(p_task_ids, 1) IS NULL THEN
    RETURN result;
  END IF;

  -- 速率限制检查
  IF array_length(p_task_ids, 1) > max_tasks_per_call THEN
    RAISE EXCEPTION 'Too many tasks in single request. Maximum: %', max_tasks_per_call;
  END IF;

  -- 检查并更新调用次数
  INSERT INTO public.purge_rate_limits (user_id, call_count, window_start)
  VALUES (current_user_id, 1, now())
  ON CONFLICT (user_id) DO UPDATE SET
    call_count = CASE
      WHEN purge_rate_limits.window_start < now() - interval '1 minute'
      THEN 1
      ELSE purge_rate_limits.call_count + 1
    END,
    window_start = CASE
      WHEN purge_rate_limits.window_start < now() - interval '1 minute'
      THEN now()
      ELSE purge_rate_limits.window_start
    END
  RETURNING call_count INTO rate_limit_record;

  IF rate_limit_record.call_count > max_calls_per_minute THEN
    RAISE EXCEPTION 'Rate limit exceeded. Maximum % calls per minute', max_calls_per_minute;
  END IF;

  IF NOT public.user_has_project_access(p_project_id) THEN
    RAISE EXCEPTION 'not authorized';
  END IF;

  SELECT p.owner_id INTO v_owner_id
  FROM public.projects p
  WHERE p.id = p_project_id;

  -- 收集附件路径
  FOR task_record IN
    SELECT t.id AS task_id, t.attachments
    FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
      AND t.attachments IS NOT NULL
      AND jsonb_array_length(t.attachments) > 0
  LOOP
    FOR attachment IN SELECT * FROM jsonb_array_elements(task_record.attachments)
    LOOP
      file_ext := COALESCE(
        NULLIF(SUBSTRING((attachment->>'name') FROM '\.([^.]+)$'), ''),
        'bin'
      );

      attachment_paths := array_append(
        attachment_paths,
        v_owner_id::text || '/' ||
        p_project_id::text || '/' ||
        task_record.task_id::text || '/' ||
        (attachment->>'id') || '.' || file_ext
      );

      IF attachment->>'thumbnailUrl' IS NOT NULL THEN
        attachment_paths := array_append(
          attachment_paths,
          v_owner_id::text || '/' ||
          p_project_id::text || '/' ||
          task_record.task_id::text || '/' ||
          (attachment->>'id') || '_thumb.webp'
        );
      END IF;
    END LOOP;
  END LOOP;

  -- 仅为当前 project 中真实存在的任务落 tombstone，禁止跨项目污染
  INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
  SELECT purge_scope.task_id, p_project_id, now(), auth.uid()
  FROM (
    SELECT candidate.task_id
    FROM (
      SELECT t.id AS task_id
      FROM public.tasks t
      WHERE t.project_id = p_project_id
        AND t.id = ANY(p_task_ids)

      UNION

      SELECT tt.task_id
      FROM public.task_tombstones tt
      WHERE tt.project_id = p_project_id
        AND tt.task_id = ANY(p_task_ids)
    ) AS candidate
  ) AS purge_scope
  ON CONFLICT (task_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  -- 中文注释：任务 purge 会直接带走关联连接，必须先显式落 connection tombstone，避免另一端长期残留旧连接。
  INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
  SELECT c.id, c.project_id, now(), auth.uid()
  FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids))
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  -- 删除相关连接
  DELETE FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids));

  -- 删除 tasks 行
  WITH del AS (
    DELETE FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
    RETURNING t.id
  )
  SELECT count(*) INTO result.purged_count FROM del;

  result.attachment_paths := attachment_paths;
  RETURN result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) TO authenticated;

-- 3) 防复活触发器：拦截对已 tombstone task_id 的 INSERT/UPDATE
CREATE OR REPLACE FUNCTION public.prevent_tombstoned_task_writes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.task_tombstones tt
    WHERE tt.task_id = NEW.id
  ) THEN
    -- 静默丢弃写入，避免旧端 upsert 复活
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.prevent_tombstoned_task_writes()
  SET search_path TO 'pg_catalog', 'public';

DROP TRIGGER IF EXISTS trg_prevent_tombstoned_task_writes ON public.tasks;
CREATE TRIGGER trg_prevent_tombstoned_task_writes
BEFORE INSERT OR UPDATE ON public.tasks
FOR EACH ROW
EXECUTE FUNCTION public.prevent_tombstoned_task_writes();
-- ============================================================
-- [MIGRATION] 20251212_purge_tasks_v2.sql
-- ============================================================
-- ============================================
-- purge_tasks_v2: 支持在 tasks 行不存在时也能落 tombstone
-- 日期: 2025-12-12
-- ============================================
-- 目的：
-- - 客户端“永久删除”时，优先写入不可逆 tombstone，阻断旧端/离线端 upsert 复活。
-- - 即使 tasks 行已不存在（例如历史物理删除），也能通过 project_id 强制落 tombstone。

-- 注意：purge_tasks_v2 函数已在前面定义（第 708 行）

-- 授予额外的权限
GRANT EXECUTE ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) TO service_role;
-- ============================================================
-- [MIGRATION] 20251213_tombstone_aware_task_loading.sql
-- ============================================================
-- ============================================
-- Tombstone-aware task loading optimization
-- 日期: 2025-12-13
-- ============================================
--
-- 背景：
-- - 修复了"电脑端删除的任务在手机端登录后恢复"的问题
-- - 原因：loadTasks 函数没有检查 task_tombstones 表，也没有过滤软删除的任务
-- - 解决方案：
--   1. 在 loadTasks 中同时检查 tombstone 和 deleted_at
--   2. 创建辅助视图和函数简化客户端查询
--   3. 添加性能索引
--
-- 优化：
-- - 创建视图简化客户端查询
-- - 添加性能索引
-- - 确保 RLS 策略正确应用
--
-- 修复的具体问题：
-- 1. 永久删除的任务（有 tombstone）在其他设备上复活
-- 2. 软删除的任务（deleted_at 不为 null）在其他设备上复活
-- 3. 待分配任务（stage = null）的删除也会在其他设备上恢复

-- 1) 创建视图：自动过滤已 tombstone 和软删除的任务
CREATE OR REPLACE VIEW public.active_tasks AS
-- Keep this prefix aligned with the final view below; later fields append safely.
SELECT t.id, t.project_id, t.parent_id, t.title, t.content, t.stage, t."order",
       t.rank, t.status, t.x, t.y, t.short_id, t.priority, t.due_date, t.tags,
       t.attachments, t.deleted_at, t.created_at, t.updated_at
FROM public.tasks t
WHERE NOT EXISTS (
  SELECT 1
  FROM public.task_tombstones tt
  WHERE tt.task_id = t.id
)
AND t.deleted_at IS NULL;

-- 为视图设置 RLS（继承基表的 RLS）
ALTER VIEW public.active_tasks SET (security_invoker = true);

COMMENT ON VIEW public.active_tasks IS '
自动过滤已被永久删除（tombstone）和软删除（deleted_at 不为 null）的任务的视图。
客户端应优先使用此视图而非直接查询 tasks 表，以避免已删除任务复活。
此视图解决了以下问题：
1. 永久删除的任务在其他设备上复活
2. 软删除的任务在其他设备上复活
3. 待分配任务（stage = null）的删除也会在其他设备上恢复
';

-- 1.1) 创建 active_connections 视图：对应 active_tasks（2026-01-07 补齐）
CREATE OR REPLACE VIEW public.active_connections AS
SELECT
    c.id,
    c.project_id,
    c.source_id,
    c.target_id,
    c.title,
    c.description,
    c.created_at,
    c.updated_at,
    c.deleted_at
FROM public.connections c
WHERE NOT EXISTS (
    SELECT 1
    FROM public.connection_tombstones ct
    WHERE ct.connection_id = c.id
)
AND c.deleted_at IS NULL;

ALTER VIEW public.active_connections SET (security_invoker = true);

COMMENT ON VIEW public.active_connections IS '
Tombstone-aware 连接加载视图 - 过滤掉已永久删除的连接和软删除的连接。
与 active_tasks 视图逻辑一致，客户端应优先使用此视图而非直接查询 connections 表。
创建于 2026-01-07。
';

REVOKE ALL ON TABLE public.active_connections FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.active_connections FROM authenticated;
GRANT SELECT ON TABLE public.active_connections TO authenticated;
GRANT ALL ON TABLE public.active_connections TO service_role;

-- 2) 创建辅助函数：批量检查任务是否在 tombstone 中
CREATE OR REPLACE FUNCTION public.is_task_tombstoned(p_task_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.task_tombstones AS tombstone
    JOIN public.projects AS project ON project.id = tombstone.project_id
    WHERE tombstone.task_id = p_task_id
      AND (
        project.owner_id = (SELECT auth.uid())
        OR current_user = 'service_role'
      )
  );
$$;

REVOKE ALL ON FUNCTION public.is_task_tombstoned(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_task_tombstoned(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_task_tombstoned(uuid) TO service_role;

COMMENT ON FUNCTION public.is_task_tombstoned IS '
检查指定任务是否已被永久删除（在 tombstone 表中）。
返回 true 表示该任务已被永久删除，不应被恢复或显示。
';

-- 4) 数据一致性检查：查找存在 tombstone 但仍有 tasks 行的数据
-- （这些数据理论上不应存在，因为 purge RPC 会同时删除）
DO $$
DECLARE
  inconsistent_count integer;
BEGIN
  SELECT COUNT(*) INTO inconsistent_count
  FROM public.task_tombstones tt
  INNER JOIN public.tasks t ON t.id = tt.task_id;

  IF inconsistent_count > 0 THEN
    RAISE WARNING 'Found % tasks that exist in both tasks and task_tombstones tables. Consider running cleanup.', inconsistent_count;
  END IF;
END $$;
-- ============================================================
-- [MIGRATION] 20251215_sync_mechanism_hardening.sql
-- ============================================================
-- ============================================================================
-- 同步机制强化迁移脚本
-- 创建日期: 2025-12-15
-- 目的:
--   1. 为 user_preferences 表启用 REPLICA IDENTITY FULL
--   2. 添加缺失的索引以优化实时同步性能
--   3. 强化数据完整性约束
-- ============================================================================

-- ============================================================================
-- 1. 为 user_preferences 启用 REPLICA IDENTITY FULL
-- 这确保 Supabase Realtime 的 DELETE 事件能够返回完整的行数据
-- 没有这个设置，DELETE 事件只会返回主键，导致前端无法正确处理删除
-- ============================================================================
ALTER TABLE public.user_preferences REPLICA IDENTITY FULL;

-- 验证设置（通过注释记录，实际验证需要在 psql 中执行）
-- SELECT relreplident FROM pg_class WHERE relname = 'user_preferences';
-- 期望返回 'f' (full)

-- ============================================================================
-- 2. 为实时同步添加优化索引
-- 这些索引优化 Realtime 订阅的过滤查询
-- ============================================================================

-- 优化 projects 表的 owner_id + updated_at/id 查询（如果不存在）
CREATE INDEX IF NOT EXISTS idx_projects_owner_updated_id
ON public.projects(owner_id, updated_at, id);

-- 优化 tasks 表的 project_id + updated_at 查询
CREATE INDEX IF NOT EXISTS idx_tasks_project_updated_id
ON public.tasks(project_id, updated_at, id);

-- user_preferences.user_id 已由 UNIQUE(user_id) 的唯一 B-tree 索引覆盖。

-- ============================================================================
-- 3. 添加用于冲突检测的 updated_at 触发器（如果不存在）
-- 确保每次更新都会自动更新 updated_at 字段
-- ============================================================================

-- 创建通用的 updated_at 触发器函数
CREATE OR REPLACE FUNCTION public.trigger_set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION public.trigger_set_updated_at()
  SET search_path TO 'pg_catalog', 'public';

-- Canonical per-table update_updated_at_column triggers were created with each table.
-- Keep the legacy trigger function above for rollback of older hosted schemas, but do not
-- bind a second BEFORE UPDATE trigger to the same updated_at column in fresh databases.

-- ============================================================================
-- 4. 添加版本号自动递增约束
-- 防止版本号回退，用于乐观锁冲突检测
-- ============================================================================

-- 创建版本号验证函数
CREATE OR REPLACE FUNCTION public.check_version_increment()
RETURNS TRIGGER AS $$
BEGIN
  -- 只在版本号存在且被修改时检查
  IF OLD.version IS NOT NULL AND NEW.version IS NOT NULL THEN
    -- 允许版本号增加或保持不变（用于冲突解决后的强制覆盖）
    -- 但不允许回退
    IF NEW.version < OLD.version THEN
      RAISE WARNING 'Version regression detected: % -> %, allowing update but logging', OLD.version, NEW.version;
      -- 注意：这里只是警告，不阻止更新，因为冲突解决可能需要这样做
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION public.check_version_increment()
  SET search_path TO 'pg_catalog', 'public';

-- 为 projects 表添加版本检查触发器
DROP TRIGGER IF EXISTS check_version_increment ON public.projects;
CREATE TRIGGER check_version_increment
  BEFORE UPDATE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION public.check_version_increment();

-- ============================================================================
-- 5. 添加死锁预防索引
-- 确保并发更新时有一致的锁定顺序
-- ============================================================================

-- 添加 tasks 表的 id 索引用于批量更新
CREATE INDEX IF NOT EXISTS idx_tasks_id_project_id
ON public.tasks(id, project_id);

-- 添加 connections 表的复合索引用于批量删除
CREATE INDEX IF NOT EXISTS idx_connections_source_target
ON public.connections(source_id, target_id);

-- ============================================================================
-- 6. RPC 批量加载优化索引（2026-01-27）
-- 覆盖 get_full_project_data RPC 的查询模式
-- ============================================================================

-- 任务表：默认项目加载使用不可变 created_at + id 稳定顺序
CREATE INDEX IF NOT EXISTS idx_tasks_project_created_id
ON public.tasks (project_id, created_at, id);

-- ============================================================================
-- 完成
-- ============================================================================
COMMENT ON TABLE public.projects IS '项目表 - REPLICA IDENTITY FULL for Realtime';
COMMENT ON TABLE public.tasks IS '任务表 - REPLICA IDENTITY FULL for Realtime';
COMMENT ON TABLE public.connections IS '连接表 - REPLICA IDENTITY FULL for Realtime';
COMMENT ON TABLE public.user_preferences IS '用户偏好表 - REPLICA IDENTITY FULL for Realtime';
-- ============================================================
-- [MIGRATION] 20251220_add_connection_soft_delete.sql
-- ============================================================
-- ============================================
-- 为 connections 表添加软删除支持
-- 日期: 2025-12-20
--
-- 目的：支持跨树连接的软删除同步
-- 解决问题：在一个设备上删除的连接，在其他设备上会因为同步逻辑问题而"复活"
--
-- 解决方案：使用 deleted_at 字段标记软删除状态，而不是物理删除
-- 这样删除操作可以正确同步到所有设备
-- ============================================

-- 1. 为 connections 表添加 deleted_at 列
ALTER TABLE public.connections
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE DEFAULT NULL;

-- 2. 创建索引以加速查询未删除的连接
CREATE INDEX IF NOT EXISTS idx_connections_deleted_at
  ON public.connections (deleted_at)
  WHERE deleted_at IS NULL;

-- 3. 创建索引以加速查询需要清理的已删除连接
CREATE INDEX IF NOT EXISTS idx_connections_deleted_at_cleanup
  ON public.connections (deleted_at)
  WHERE deleted_at IS NOT NULL;

-- 4. 创建清理过期软删除连接的函数
CREATE OR REPLACE FUNCTION public.validate_task_data()
RETURNS TRIGGER AS $$
BEGIN
  -- 规则 1: 拒绝将 title 和 content 同时置空
  IF (NEW.title IS NULL OR NEW.title = '') AND (NEW.content IS NULL OR NEW.content = '') THEN
    -- 例外：软删除的任务允许
    IF NEW.deleted_at IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Task must have either title or content (task_id: %)', NEW.id;
  END IF;

  -- 规则 2: stage 必须非负（如果有值）
  IF NEW.stage IS NOT NULL AND NEW.stage < 0 THEN
    RAISE EXCEPTION 'Invalid stage value: % (must be >= 0)', NEW.stage;
  END IF;

  -- 规则 3: rank 必须是正数（如果有值）
  IF NEW.rank IS NOT NULL AND NEW.rank < 0 THEN
    RAISE EXCEPTION 'Invalid rank value: % (must be >= 0)', NEW.rank;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION public.validate_task_data()
  SET search_path TO 'pg_catalog', 'public';

-- 删除旧触发器（如果存在）
DROP TRIGGER IF EXISTS trg_validate_task_data ON public.tasks;

-- 创建新触发器
CREATE TRIGGER trg_validate_task_data
BEFORE INSERT OR UPDATE ON public.tasks
FOR EACH ROW
EXECUTE FUNCTION public.validate_task_data();

-- ============================================
-- 审计日志表
-- 记录所有熔断操作（阻止和通过的）
-- ============================================
CREATE TABLE IF NOT EXISTS public.circuit_breaker_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  operation text NOT NULL,
  blocked boolean NOT NULL DEFAULT false,
  reason text,
  details jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 创建索引加速查询
CREATE INDEX IF NOT EXISTS idx_circuit_breaker_logs_user_id ON public.circuit_breaker_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_circuit_breaker_logs_created_at ON public.circuit_breaker_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_circuit_breaker_logs_blocked ON public.circuit_breaker_logs(blocked) WHERE blocked = true;

-- RLS 策略：只能查看自己的日志
ALTER TABLE public.circuit_breaker_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS circuit_breaker_logs_select_own ON public.circuit_breaker_logs;
CREATE POLICY circuit_breaker_logs_select_own ON public.circuit_breaker_logs
  FOR SELECT TO authenticated
  USING (user_id = (select auth.uid()));

-- 不允许用户直接删除日志（审计日志需保留）
-- INSERT 由 RPC 函数内部执行（SECURITY DEFINER 绕过 RLS）

-- ============================================
-- 授权
-- ============================================
GRANT EXECUTE ON FUNCTION public.safe_delete_tasks(uuid[], uuid) TO authenticated;

-- ============================================
-- 注释
-- ============================================
COMMENT ON FUNCTION public.safe_delete_tasks(uuid[], uuid) IS
  '安全的批量删除任务 RPC。限制：单次最多删除 50 条或 50% 的任务。';
COMMENT ON FUNCTION public.validate_task_data() IS
  '任务数据校验触发器。确保 title/content 不同时为空，stage/rank 为有效值。';
COMMENT ON TABLE public.circuit_breaker_logs IS
  '熔断操作审计日志。记录所有批量删除操作（包括被阻止和成功的）。';
-- ============================================================
-- [MIGRATION] 20260101000001_connection_tombstones.sql (已移至早期位置)
-- ============================================================
-- 注意：connection_tombstones 表及相关函数已在文件早期（第 271 行附近）创建
-- 此处保留迁移标记以维护版本历史完整性
-- ============================================================
-- [MIGRATION] 20260101000002_batch_upsert_tasks_attachments.sql
-- ============================================================
-- batch_upsert_tasks 函数：批量 upsert 任务主字段，附件变更仅允许走专用 RPC
-- 用于批量操作的事务保护（≥20 个任务）
--
-- v6.0.0 修正：新增 parking_meta, expected_minutes, cognitive_load, wait_minutes 支持
--              新增安全校验：TEXT 长度限制、数值范围约束
-- v5.2.3 修正：移除不存在的 owner_id 列引用，通过 project.owner_id 进行权限校验
-- 安全特性：
-- 1. SECURITY DEFINER + auth.uid() 权限校验
-- 2. 只能操作自己的项目和任务（通过 projects.owner_id 校验）
-- 3. 事务保证原子性
-- 4. TEXT 长度限制防 DoS / 数据溢出
-- 5. 数值范围约束防溢出

CREATE OR REPLACE FUNCTION public.batch_upsert_tasks(
  p_tasks jsonb[],
  p_project_id uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_count integer := 0;
  v_task jsonb;
  v_user_id uuid;
  v_title text;
  v_content text;
  v_has_attachments boolean;
  v_has_tags boolean;
  v_priority text;
  v_due_date timestamptz;
  v_completed_at timestamptz;
  v_cognitive text;
  v_expected int;
  v_wait int;
BEGIN
  -- 权限校验
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: not authenticated';
  END IF;

  -- 附件只能通过专用 RPC 变更，批量 upsert 仅允许 owner 写任务主字段
  IF NOT public.user_is_project_owner(p_project_id) THEN
    RAISE EXCEPTION 'Unauthorized: not project owner';
  END IF;

  FOREACH v_task IN ARRAY p_tasks
  LOOP
    -- 安全校验：TEXT 长度限制（防 DoS / 数据溢出）
    v_title := v_task->>'title';
    v_content := v_task->>'content';
    v_has_attachments := v_task ? 'attachments';
    v_has_tags := v_task ? 'tags';
    IF v_title IS NOT NULL AND length(v_title) > 10000 THEN
      RAISE EXCEPTION 'Title too long (max 10000 chars) for task %', v_task->>'id';
    END IF;
    IF v_content IS NOT NULL AND length(v_content) > 1000000 THEN
      RAISE EXCEPTION 'Content too long (max 1000000 chars) for task %', v_task->>'id';
    END IF;

    -- 安全校验：数值范围
    v_expected := (v_task->>'expectedMinutes')::integer;
    v_wait := (v_task->>'waitMinutes')::integer;
    v_cognitive := v_task->>'cognitiveLoad';
    v_priority := NULLIF(v_task->>'priority', '');
    v_due_date := NULLIF(COALESCE(v_task->>'dueDate', v_task->>'due_date'), '')::timestamptz;
    v_completed_at := NULLIF(COALESCE(v_task->>'completedAt', v_task->>'completed_at'), '')::timestamptz;

    IF v_expected IS NOT NULL AND (v_expected <= 0 OR v_expected > 14400) THEN
      RAISE EXCEPTION 'expected_minutes out of range (1-14400) for task %', v_task->>'id';
    END IF;
    IF v_wait IS NOT NULL AND (v_wait <= 0 OR v_wait > 14400) THEN
      RAISE EXCEPTION 'wait_minutes out of range (1-14400) for task %', v_task->>'id';
    END IF;
    IF v_cognitive IS NOT NULL AND v_cognitive NOT IN ('low', 'high') THEN
      RAISE EXCEPTION 'cognitive_load must be low or high for task %', v_task->>'id';
    END IF;

    INSERT INTO public.tasks AS existing (
      id, project_id, title, content, stage, parent_id,
      "order", rank, status, x, y, short_id, deleted_at,
      attachments, tags, priority, due_date, completed_at,
      expected_minutes, cognitive_load, wait_minutes, parking_meta
    )
    VALUES (
      (v_task->>'id')::uuid,
      p_project_id,
      v_title,
      v_content,
      (v_task->>'stage')::integer,
      (v_task->>'parentId')::uuid,
      COALESCE((v_task->>'order')::integer, 0),
      COALESCE((v_task->>'rank')::numeric, 10000),
      COALESCE(v_task->>'status', 'active'),
      COALESCE((v_task->>'x')::numeric, 0),
      COALESCE((v_task->>'y')::numeric, 0),
      v_task->>'shortId',
      (v_task->>'deletedAt')::timestamptz,
      CASE WHEN v_has_attachments THEN COALESCE(v_task->'attachments', '[]'::jsonb) ELSE '[]'::jsonb END,
      CASE WHEN v_has_tags THEN COALESCE(v_task->'tags', '[]'::jsonb) ELSE '[]'::jsonb END,
      v_priority,
      v_due_date,
      v_completed_at,
      v_expected,
      v_cognitive,
      v_wait,
      v_task->'parkingMeta'
    )
    ON CONFLICT (id) DO UPDATE SET
      title = EXCLUDED.title,
      content = EXCLUDED.content,
      stage = EXCLUDED.stage,
      parent_id = EXCLUDED.parent_id,
      "order" = EXCLUDED."order",
      rank = EXCLUDED.rank,
      status = EXCLUDED.status,
      x = EXCLUDED.x,
      y = EXCLUDED.y,
      short_id = EXCLUDED.short_id,
      deleted_at = EXCLUDED.deleted_at,
      attachments = CASE
        WHEN NOT v_has_attachments THEN existing.attachments
        ELSE EXCLUDED.attachments
      END,
      tags = CASE
        WHEN NOT v_has_tags THEN existing.tags
        ELSE EXCLUDED.tags
      END,
      priority = EXCLUDED.priority,
      due_date = EXCLUDED.due_date,
      completed_at = EXCLUDED.completed_at,
      expected_minutes = EXCLUDED.expected_minutes,
      cognitive_load = EXCLUDED.cognitive_load,
      wait_minutes = EXCLUDED.wait_minutes,
      parking_meta = EXCLUDED.parking_meta,
      updated_at = NOW()
    WHERE existing.project_id = p_project_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Task project mismatch';
    END IF;

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
EXCEPTION WHEN OTHERS THEN
  RAISE;
END;
$$;

-- 授权
GRANT EXECUTE ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) TO authenticated;

COMMENT ON FUNCTION public.batch_upsert_tasks IS 'Owner-only batch upsert for task core fields. Attachments stay on dedicated append/remove RPCs (v6.0.1).';
-- ============================================================
-- [MIGRATION] 20260101000003_optimistic_lock_strict_mode.sql
-- ============================================================
-- 乐观锁强化：版本冲突从警告改为拒绝
--
-- 变更说明：
-- 1. 修改 check_version_increment() 函数，启用严格模式
-- 2. 版本回退时直接抛出异常，拒绝更新
-- 3. 记录到 circuit_breaker_logs 以便调试

COMMENT ON FUNCTION public.check_version_increment IS 'Strict optimistic lock: rejects version regression instead of just warning. Logs to circuit_breaker_logs.';
-- ============================================================
-- [MIGRATION] 20260101000004_attachment_count_limit.sql
-- ============================================================
-- ============================================
-- 附件数量服务端限制
-- 日期：2026-01-01
--
-- 问题背景：
-- - 客户端限制可被绕过（通过直接 API 调用）
-- - 需要在服务端强制执行附件数量限制
-- ============================================

-- 定义最大附件数量常量
-- 与客户端 ATTACHMENT_CONFIG.MAX_ATTACHMENTS_PER_TASK 保持一致
DO $$
BEGIN
  -- 创建配置表（如果不存在）
  CREATE TABLE IF NOT EXISTS public.app_config (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  );

  -- 插入附件数量限制配置
  INSERT INTO public.app_config (key, value, description)
  VALUES ('max_attachments_per_task', '20', '每个任务最大附件数量')
  ON CONFLICT (key) DO NOTHING;
END $$;

-- 为配置表启用 RLS 并设置只读策略（认证用户可读）
ALTER TABLE public.app_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "app_config_select" ON public.app_config;
CREATE POLICY "app_config_select" ON public.app_config
  FOR SELECT TO authenticated
  USING (true);

-- 更新 append_task_attachment 函数，添加数量限制检查
COMMENT ON FUNCTION public.purge_tasks_v3 IS
'永久删除任务并返回附件存储路径。客户端需要调用 Storage API 删除返回的路径。';
-- ============================================================
-- [MIGRATION] 20260102000001_virus_scan_and_rls_fix.sql
-- ============================================================
-- ============================================
-- 病毒扫描表 + cleanup_logs RLS 修复
-- 版本: v5.12
-- ============================================

-- ============================================
-- 1. 创建病毒扫描记录表
-- ============================================

-- 存储文件扫描结果
CREATE TABLE IF NOT EXISTS public.attachment_scans (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  file_id UUID NOT NULL,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  file_hash VARCHAR(64), -- SHA-256 哈希
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  threat_name VARCHAR(255),
  threat_description TEXT,
  scanner VARCHAR(50) NOT NULL DEFAULT 'clamav',
  engine_version VARCHAR(50),
  signature_version VARCHAR(50),
  scanned_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  rescan_token UUID,
  rescan_started_at TIMESTAMP WITH TIME ZONE,
  next_rescan_at TIMESTAMP WITH TIME ZONE,
  error_message TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

  -- 约束
  CONSTRAINT valid_status CHECK (status IN ('pending', 'scanning', 'clean', 'threat_detected', 'failed', 'quarantined', 'skipped')),
  CONSTRAINT attachment_scans_user_file_key UNIQUE (user_id, file_id)
);

-- 旧 schema 幂等升级：CREATE TABLE IF NOT EXISTS 不会为已有表补列。
ALTER TABLE public.attachment_scans
  ADD COLUMN IF NOT EXISTS rescan_token UUID,
  ADD COLUMN IF NOT EXISTS rescan_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_rescan_at TIMESTAMPTZ;

WITH ownership_matches AS (
  SELECT DISTINCT
    s.id AS scan_id,
    p.owner_id AS user_id
  FROM public.attachment_scans s
  JOIN public.tasks t ON true
  JOIN public.projects p ON p.id = t.project_id
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(t.attachments, '[]'::jsonb)) AS attachment
  WHERE s.user_id IS NULL
    AND attachment->'scanMetadata'->>'fileId' = s.file_id::text
), ownership_candidates AS (
  SELECT
    scan_id,
    user_id,
    count(*) OVER (PARTITION BY scan_id) AS owner_count
  FROM ownership_matches
), unique_ownership AS (
  SELECT scan_id, user_id
  FROM ownership_candidates
  WHERE owner_count = 1
)
UPDATE public.attachment_scans s
SET user_id = ownership.user_id
FROM unique_ownership ownership
WHERE s.id = ownership.scan_id
  AND s.user_id IS NULL;

DELETE FROM public.attachment_scans
WHERE user_id IS NULL;

WITH ranked_scans AS (
  SELECT
    id,
    row_number() OVER (
      PARTITION BY user_id, file_id
      ORDER BY updated_at DESC NULLS LAST, scanned_at DESC NULLS LAST, id DESC
    ) AS duplicate_rank
  FROM public.attachment_scans
)
DELETE FROM public.attachment_scans scans
USING ranked_scans ranked
WHERE scans.id = ranked.id
  AND ranked.duplicate_rank > 1;

ALTER TABLE public.attachment_scans
  ALTER COLUMN user_id SET NOT NULL;

DROP INDEX IF EXISTS public.idx_attachment_scans_user_file;

DO $attachment_scan_owner$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.attachment_scans'::regclass
      AND conname = 'attachment_scans_user_file_key'
  ) THEN
    ALTER TABLE public.attachment_scans
      ADD CONSTRAINT attachment_scans_user_file_key UNIQUE (user_id, file_id);
  END IF;
END
$attachment_scan_owner$;

UPDATE public.attachment_scans
SET next_rescan_at = COALESCE(scanned_at, updated_at, created_at, now()) + interval '7 days'
WHERE next_rescan_at IS NULL;

-- 创建索引
CREATE INDEX IF NOT EXISTS idx_attachment_scans_file_id ON public.attachment_scans(file_id);
CREATE INDEX IF NOT EXISTS idx_attachment_scans_due_claim
  ON public.attachment_scans (next_rescan_at, id)
  WHERE status IN ('clean', 'failed', 'scanning');
CREATE INDEX IF NOT EXISTS idx_attachment_scans_status ON public.attachment_scans(status);
CREATE INDEX IF NOT EXISTS idx_attachment_scans_scanned_at ON public.attachment_scans(scanned_at);
CREATE INDEX IF NOT EXISTS idx_attachment_scans_file_hash ON public.attachment_scans(file_hash);

-- 启用 RLS
ALTER TABLE public.attachment_scans ENABLE ROW LEVEL SECURITY;

-- RLS 策略：仅 service_role 可访问扫描记录
-- 前端通过 Edge Function 间接访问
DROP POLICY IF EXISTS "attachment_scans_service_only" ON public.attachment_scans;
CREATE POLICY "attachment_scans_service_only" ON public.attachment_scans
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.claim_attachment_scan_rescan(
  p_file_id UUID,
  p_user_id UUID,
  p_min_interval_seconds INTEGER DEFAULT 60,
  p_stale_after_seconds INTEGER DEFAULT 900
)
RETURNS TABLE (
  claimed BOOLEAN,
  token UUID,
  reason TEXT,
  current_status TEXT,
  retry_after_seconds INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_scan public.attachment_scans%ROWTYPE;
  v_token UUID := gen_random_uuid();
  v_retry_after INTEGER := 0;
BEGIN
  SELECT *
  INTO v_scan
  FROM public.attachment_scans scans
  WHERE scans.file_id = p_file_id
    AND scans.user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, 'not_found'::TEXT, NULL::TEXT, 0;
    RETURN;
  END IF;

  IF v_scan.status = 'scanning'
    AND v_scan.rescan_started_at IS NOT NULL
    AND v_scan.rescan_started_at > now() - make_interval(secs => GREATEST(p_stale_after_seconds, 1)) THEN
    v_retry_after := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM (
        v_scan.rescan_started_at
        + make_interval(secs => GREATEST(p_stale_after_seconds, 1))
        - now()
      )))::INTEGER
    );
    RETURN QUERY SELECT false, NULL::UUID, 'in_progress'::TEXT, v_scan.status, v_retry_after;
    RETURN;
  END IF;

  IF v_scan.rescan_started_at IS NOT NULL
    AND v_scan.rescan_started_at > now() - make_interval(secs => GREATEST(p_min_interval_seconds, 0)) THEN
    v_retry_after := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM (
        v_scan.rescan_started_at
        + make_interval(secs => GREATEST(p_min_interval_seconds, 0))
        - now()
      )))::INTEGER
    );
    RETURN QUERY SELECT false, NULL::UUID, 'rate_limited'::TEXT, v_scan.status, v_retry_after;
    RETURN;
  END IF;

  UPDATE public.attachment_scans scans
  SET
    status = 'scanning',
    rescan_token = v_token,
    rescan_started_at = now(),
    error_message = NULL,
    updated_at = now()
  WHERE scans.id = v_scan.id
    AND scans.rescan_token IS NOT DISTINCT FROM v_scan.rescan_token
    AND scans.updated_at IS NOT DISTINCT FROM v_scan.updated_at;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::UUID, 'claim_lost'::TEXT, v_scan.status, 1;
    RETURN;
  END IF;

  RETURN QUERY SELECT true, v_token, 'claimed'::TEXT, 'scanning'::TEXT, 0;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_attachment_scan_rescan(UUID, UUID, INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_attachment_scan_rescan(UUID, UUID, INTEGER, INTEGER)
  TO service_role;

CREATE OR REPLACE FUNCTION public.claim_due_attachment_scan_rescans(
  p_limit INTEGER DEFAULT 6,
  p_stale_after_seconds INTEGER DEFAULT 900
)
RETURNS TABLE (
  file_id UUID,
  user_id UUID,
  token UUID
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = 'pg_catalog', 'public'
AS $$
  WITH candidates AS MATERIALIZED (
    SELECT scans.id
    FROM public.attachment_scans scans
    WHERE scans.next_rescan_at <= now()
      AND scans.status IN ('clean', 'failed', 'scanning')
      AND (
        scans.status <> 'scanning'
        OR scans.rescan_started_at IS NULL
        OR scans.rescan_started_at <= now() - make_interval(secs => GREATEST(p_stale_after_seconds, 1))
      )
    ORDER BY scans.next_rescan_at ASC, scans.id ASC
    FOR UPDATE OF scans SKIP LOCKED
    LIMIT LEAST(GREATEST(p_limit, 1), 20)
  ), claimed AS (
    UPDATE public.attachment_scans scans
    SET
      status = 'scanning',
      rescan_token = gen_random_uuid(),
      rescan_started_at = now(),
      error_message = NULL,
      updated_at = now()
    FROM candidates
    WHERE scans.id = candidates.id
    RETURNING scans.file_id, scans.user_id, scans.rescan_token
  )
  SELECT claimed.file_id, claimed.user_id, claimed.rescan_token
  FROM claimed;
$$;

REVOKE ALL ON FUNCTION public.claim_due_attachment_scan_rescans(INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_attachment_scan_rescans(INTEGER, INTEGER)
  TO service_role;

-- 隔离区表（可选，用于存储被隔离的恶意文件信息）
CREATE TABLE IF NOT EXISTS public.quarantined_files (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  original_file_id UUID NOT NULL,
  storage_path TEXT NOT NULL,
  threat_name VARCHAR(255) NOT NULL,
  threat_description TEXT,
  quarantined_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  quarantined_by UUID REFERENCES auth.users(id),
  expires_at TIMESTAMP WITH TIME ZONE,
  restored BOOLEAN DEFAULT FALSE,
  restored_at TIMESTAMP WITH TIME ZONE,
  notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_quarantined_files_expires_at ON public.quarantined_files(expires_at);
-- 【添加】quarantined_by FK 约束索引（2026-03-18 v6.3.0: Advisor 全量解决）
CREATE INDEX IF NOT EXISTS idx_quarantined_files_quarantined_by ON public.quarantined_files(quarantined_by);
COMMENT ON INDEX idx_quarantined_files_quarantined_by IS
  'FK enforcement: quarantined_by references auth.users(id). ON DELETE SET NULL.';
ALTER TABLE public.quarantined_files ENABLE ROW LEVEL SECURITY;

-- RLS 策略：仅 service_role 可访问隔离区
DROP POLICY IF EXISTS "quarantined_files_service_only" ON public.quarantined_files;
CREATE POLICY "quarantined_files_service_only" ON public.quarantined_files
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- ============================================
-- 2. 修复 cleanup_logs RLS（仅 service_role 可访问）
-- 问题：当前策略 USING(true) 允许任意认证用户读写日志
-- ============================================

-- 删除旧的宽松策略
DROP POLICY IF EXISTS "cleanup_logs select" ON public.cleanup_logs;
DROP POLICY IF EXISTS "cleanup_logs insert" ON public.cleanup_logs;
DROP POLICY IF EXISTS "cleanup_logs_select_policy" ON public.cleanup_logs;

-- 创建新的限制性策略：仅 service_role 可访问
-- 这意味着普通用户无法直接访问日志，只能通过 Edge Function
CREATE POLICY "cleanup_logs_service_role_select" ON public.cleanup_logs
  FOR SELECT TO service_role
  USING (true);

CREATE POLICY "cleanup_logs_service_role_insert" ON public.cleanup_logs
  FOR INSERT TO service_role
  WITH CHECK (true);

CREATE POLICY "cleanup_logs_service_role_delete" ON public.cleanup_logs
  FOR DELETE TO service_role
  USING (true);

-- ============================================
-- 3. 定期清理过期扫描记录的函数
-- ============================================

CREATE OR REPLACE FUNCTION public.cleanup_expired_scan_records()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
  v_tmp_count INTEGER := 0;
BEGIN
  WITH routine_candidates AS MATERIALIZED (
    SELECT scans.id
    FROM public.attachment_scans AS scans
    WHERE scans.scanned_at < NOW() - INTERVAL '30 days'
      AND scans.status NOT IN ('threat_detected', 'quarantined')
    ORDER BY scans.scanned_at ASC, scans.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF scans SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.attachment_scans AS scans
    USING routine_candidates
    WHERE scans.id = routine_candidates.id
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_deleted_count FROM deleted;

  WITH threat_candidates AS MATERIALIZED (
    SELECT scans.id
    FROM public.attachment_scans AS scans
    WHERE scans.scanned_at < NOW() - INTERVAL '90 days'
    ORDER BY scans.scanned_at ASC, scans.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF scans SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.attachment_scans AS scans
    USING threat_candidates
    WHERE scans.id = threat_candidates.id
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_tmp_count FROM deleted;
  v_deleted_count := v_deleted_count + v_tmp_count;

  WITH quarantine_candidates AS MATERIALIZED (
    SELECT files.id
    FROM public.quarantined_files AS files
    WHERE files.expires_at < NOW()
      AND files.restored = FALSE
    ORDER BY files.expires_at ASC, files.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF files SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.quarantined_files AS files
    USING quarantine_candidates
    WHERE files.id = quarantine_candidates.id
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_tmp_count FROM deleted;
  v_deleted_count := v_deleted_count + v_tmp_count;

  INSERT INTO public.cleanup_logs (type, details)
  VALUES ('scan_records', jsonb_build_object(
    'deleted_count', v_deleted_count,
    'cleaned_at', NOW()
  ));

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_scan_records()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_scan_records()
  TO service_role;

-- ============================================
-- 4. 更新触发器
-- ============================================

-- 自动更新 updated_at 时间戳
CREATE OR REPLACE FUNCTION public.update_attachment_scans_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION public.update_attachment_scans_timestamp()
  SET search_path TO 'pg_catalog', 'public';

DROP TRIGGER IF EXISTS trg_update_attachment_scans_timestamp ON public.attachment_scans;
CREATE TRIGGER trg_update_attachment_scans_timestamp
  BEFORE UPDATE ON public.attachment_scans
  FOR EACH ROW
  EXECUTE FUNCTION public.update_attachment_scans_timestamp();

-- ============================================
-- 5. 授予权限
-- ============================================

-- service_role 完全访问
GRANT ALL ON public.attachment_scans TO service_role;
GRANT ALL ON public.quarantined_files TO service_role;

-- 普通用户无直接访问权限（通过 Edge Function）
REVOKE ALL ON public.attachment_scans FROM authenticated;
REVOKE ALL ON public.quarantined_files FROM authenticated;

-- 函数执行权限
GRANT EXECUTE ON FUNCTION public.cleanup_expired_scan_records() TO service_role;
-- ============================================================
-- [MIGRATION] 20260102000010_batch_upsert_search_path_fix.sql
-- ============================================================
-- ============================================
-- 安全加固：为 batch_upsert_tasks 添加 search_path
-- 日期: 2026-01-02
-- 问题: batch_upsert_tasks 函数缺少 SET search_path，存在 search_path 注入风险
-- 解决: 添加 SET search_path TO 'pg_catalog', 'public' 与项目标准一致
-- ============================================

-- 为 batch_upsert_tasks 设置安全的 search_path
ALTER FUNCTION public.batch_upsert_tasks(jsonb[], uuid)
  SET search_path TO 'pg_catalog', 'public';

-- 验证说明（在 psql 中执行）:
-- SELECT proconfig FROM pg_proc WHERE proname = 'batch_upsert_tasks';
-- 期望返回包含 search_path=pg_catalog, public
-- ============================================================
-- [MIGRATION] 20260103000001_add_dashboard_rpc.sql
-- ============================================================
-- ============================================
-- Dashboard RPC 聚合函数
-- 减少流量：从 MB 级原始数据降至 ~200 Bytes JSON
-- ============================================
-- @see docs/plan_save.md Phase 1.3

-- 创建 Dashboard 统计聚合函数
-- 注意：tasks 表没有 user_id 列，必须通过 project.owner_id 关联查询
CREATE OR REPLACE FUNCTION public.get_dashboard_stats()
RETURNS JSON
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public'  -- 🔒 防止 search_path 注入攻击
AS $$
DECLARE
  current_user_id uuid := (SELECT auth.uid());
BEGIN
  -- 使用 initplan 缓存 user_id，避免每行重复计算
  -- 通过 project.owner_id 关联查询（tasks 表没有 user_id 列）
  RETURN json_build_object(
    'pending', (
      SELECT COUNT(*)
      FROM public.tasks t
      JOIN public.projects p ON t.project_id = p.id
      WHERE p.owner_id = current_user_id
        AND p.deleted_at IS NULL
        AND t.status = 'active'
        AND t.deleted_at IS NULL
    ),
    'completed', (
      SELECT COUNT(*)
      FROM public.tasks t
      JOIN public.projects p ON t.project_id = p.id
      WHERE p.owner_id = current_user_id
        AND p.deleted_at IS NULL
        AND t.status = 'completed'
        AND t.deleted_at IS NULL
    ),
    'projects', (SELECT COUNT(*) FROM public.projects WHERE owner_id = current_user_id AND deleted_at IS NULL)
  );
END;
$$;

-- 添加函数注释
COMMENT ON FUNCTION public.get_dashboard_stats() IS
  'Dashboard 统计聚合函数 - 返回用户的待处理任务数、已完成任务数和项目数。
   通过 project.owner_id 关联查询（tasks 表没有 user_id 列）。
   使用 SECURITY INVOKER 保持 projects/tasks RLS 生效。';

-- 授权：仅认证用户可调用
GRANT EXECUTE ON FUNCTION public.get_dashboard_stats() TO authenticated;
REVOKE EXECUTE ON FUNCTION public.get_dashboard_stats() FROM anon, public;
-- ============================================================
-- [MIGRATION] 20260103000002_rls_initplan_audit_fix.sql
-- ============================================================
-- ============================================
-- RLS 策略 initplan 优化审计修复
-- 日期: 2026-01-03
--
-- 问题: connection_tombstones 表的 RLS 策略未使用 (select auth.uid())
-- 影响: 每行都会重复计算 auth.uid()，影响性能
-- 解决: 使用 initplan 缓存 auth.uid() 值
--
-- @see docs/plan_save.md Phase 1.4
-- ============================================

-- 修复 connection_tombstones 表 RLS 策略
-- 使用 (select auth.uid()) 替代 auth.uid() 实现 initplan 优化

DROP POLICY IF EXISTS "connection_tombstones_select" ON public.connection_tombstones;
CREATE POLICY "connection_tombstones_select" ON public.connection_tombstones
  FOR SELECT TO authenticated
  USING (public.user_is_project_owner(project_id));

DROP POLICY IF EXISTS "connection_tombstones_insert" ON public.connection_tombstones;
CREATE POLICY "connection_tombstones_insert" ON public.connection_tombstones
  FOR INSERT TO authenticated
  WITH CHECK (public.user_is_project_owner(project_id));

-- 更新相关函数的 auth.uid() 调用也使用 initplan
-- 注意：在函数中设置 search_path 以防止注入攻击

ALTER FUNCTION public.record_connection_tombstone()
  SET search_path = pg_catalog, public;

-- 添加 RLS 策略审计注释
COMMENT ON POLICY "connection_tombstones_select" ON public.connection_tombstones IS
  'SELECT 策略 - 使用 initplan 优化的 (select auth.uid())';

COMMENT ON POLICY "connection_tombstones_insert" ON public.connection_tombstones IS
  'INSERT 策略 - 使用 initplan 优化的 (select auth.uid())';
-- ============================================================
-- [MIGRATION] 20260103000003_add_get_server_time_rpc.sql
-- ============================================================
-- ============================================================
-- 添加 get_server_time RPC 函数
-- ============================================================
--
-- 用途：为客户端提供服务端时间，用于时钟偏移检测
-- 被调用：clock-sync.service.ts
--
-- 版本: 1.0.0
-- 日期: 2026-01-03
-- ============================================================

-- 创建获取服务端时间的 RPC 函数
-- 返回当前服务端 UTC 时间戳（ISO 8601 格式）
CREATE OR REPLACE FUNCTION public.get_server_time()
RETURNS TIMESTAMPTZ
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT NOW();
$$;

-- 仅允许明确角色执行（避免 PUBLIC 默认权限漂移）
REVOKE EXECUTE ON FUNCTION public.get_server_time() FROM PUBLIC;

-- 授予所有认证用户执行权限
GRANT EXECUTE ON FUNCTION public.get_server_time() TO authenticated;

-- 允许匿名用户执行（用于未登录时的时钟检测）
GRANT EXECUTE ON FUNCTION public.get_server_time() TO anon;

-- ============================================================
-- [MIGRATION] 20260126100000_batch_load_optimization.sql
-- ============================================================
-- ============================================================
-- 性能优化：批量加载 RPC 函数
-- ============================================================
--
-- 优化目标：
--   - 将 4+ 个 API 请求合并为 1 个 RPC 调用
--   - 减少 70% 的网络往返时间
--   - 首屏加载时间提升 3-4 秒
--
-- 版本: 1.0.0
-- 日期: 2026-01-26
-- ============================================================

-- 批量加载项目完整数据 RPC
-- 合并 projects + tasks + connections + tombstones 为单次请求
CREATE OR REPLACE FUNCTION public.get_full_project_data(p_project_id UUID)
RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_result JSON;
  v_user_id UUID;
BEGIN
  -- 获取当前用户 ID
  v_user_id := auth.uid();

  -- 权限检查：个人版仅允许 owner 访问
  IF NOT public.user_has_project_access(p_project_id) THEN
    RAISE EXCEPTION 'Access denied to project %', p_project_id;
  END IF;

  -- 构建完整项目数据（单次查询）
  SELECT json_build_object(
    'project', (
      SELECT row_to_json(p.*)
      FROM (
        SELECT id, owner_id, title, description, created_date, updated_at, deleted_at, version
        FROM public.projects WHERE id = p_project_id
      ) p
    ),
    'tasks', COALESCE((
      SELECT json_agg(row_to_json(t.*))
      FROM (
        SELECT id, title, content, stage, parent_id, "order", rank, status, x, y,
               updated_at, deleted_at, short_id
        FROM public.tasks
        WHERE project_id = p_project_id
        ORDER BY stage NULLS LAST, "order"
      ) t
    ), '[]'::json),
    'connections', COALESCE((
      SELECT json_agg(row_to_json(c.*))
      FROM (
        SELECT id, source_id, target_id, title, description, deleted_at, updated_at
        FROM public.connections
        WHERE project_id = p_project_id
      ) c
    ), '[]'::json),
    'task_tombstones', COALESCE((
      SELECT json_agg(task_id)
      FROM public.task_tombstones
      WHERE project_id = p_project_id
    ), '[]'::json),
    'connection_tombstones', COALESCE((
      SELECT json_agg(connection_id)
      FROM public.connection_tombstones
      WHERE project_id = p_project_id
    ), '[]'::json)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.get_full_project_data(UUID) IS
  '批量加载项目完整数据，合并 4+ 请求为 1 个，性能提升 70%';

-- 权限设置
REVOKE EXECUTE ON FUNCTION public.get_full_project_data(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_full_project_data(UUID) TO authenticated;

-- 增量加载用户项目列表 RPC
-- 支持 updated_at 增量同步
CREATE OR REPLACE FUNCTION public.get_user_projects_meta(p_since_timestamp TIMESTAMPTZ DEFAULT '1970-01-01'::timestamptz)
RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_result JSON;
  v_user_id UUID;
BEGIN
  v_user_id := auth.uid();

  SELECT json_build_object(
    'projects', COALESCE((
      SELECT json_agg(row_to_json(p.*))
      FROM (
        SELECT id, owner_id, title, description, created_date, updated_at, deleted_at, version
        FROM public.projects
        WHERE owner_id = v_user_id AND deleted_at IS NULL AND updated_at > p_since_timestamp
        ORDER BY updated_at DESC
      ) p
    ), '[]'::json),
    'server_time', now()
  ) INTO v_result;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.get_user_projects_meta(TIMESTAMPTZ) IS
  '增量加载用户项目列表，支持增量同步';

-- 权限设置
REVOKE EXECUTE ON FUNCTION public.get_user_projects_meta(TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_user_projects_meta(TIMESTAMPTZ) TO authenticated;

-- ============================================
-- 性能优化：批量加载 RPC 函数 (2026-02-02)
-- 将 N+1 查询合并为单次 RPC 调用
-- 预期收益：API 请求从 12+ 降至 1-2 个
-- ============================================

-- SECURITY INVOKER 读取链路所需的最小底表权限；RLS/FORCE RLS 继续限制行范围。
GRANT SELECT ON TABLE
  public.projects,
  public.tasks,
  public.connections,
  public.task_tombstones,
  public.connection_tombstones,
  public.black_box_entries
TO authenticated;

-- 批量加载所有项目（用于后台同步）
CREATE OR REPLACE FUNCTION public.get_all_projects_data(
  p_since_timestamp TIMESTAMPTZ DEFAULT '1970-01-01'::TIMESTAMPTZ
)
RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_result JSON;
  v_user_id UUID;
BEGIN
  v_user_id := auth.uid();

  SELECT json_build_object(
    'projects', COALESCE((
      SELECT json_agg(row_to_json(p.*) ORDER BY p.updated_at DESC)
      FROM (
        SELECT id, owner_id, title, description, created_date, updated_at, deleted_at, version
        FROM public.projects
        WHERE owner_id = v_user_id AND deleted_at IS NULL AND updated_at > p_since_timestamp
      ) p
    ), '[]'::json),
    'server_time', now()
  ) INTO v_result;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.get_all_projects_data(TIMESTAMPTZ) IS
  '已退役的 owner-only 项目 JSON 聚合；客户端改用 keyset 项目查询与 list_project_heads_since';

REVOKE ALL ON FUNCTION public.get_all_projects_data(TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;

-- 分页获取项目列表（含摘要信息）
CREATE OR REPLACE FUNCTION public.get_projects_list(
  p_limit INT DEFAULT 50,
  p_offset INT DEFAULT 0
)
RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_result JSON;
  v_user_id UUID;
BEGIN
  v_user_id := auth.uid();

  SELECT json_build_object(
    'projects', COALESCE((
      SELECT json_agg(json_build_object(
        'id', p.id,
        'owner_id', p.owner_id,
        'title', p.title,
        'description', p.description,
        'created_date', p.created_date,
        'updated_at', p.updated_at,
        'version', p.version,
        'task_count', (SELECT COUNT(*) FROM public.tasks WHERE project_id = p.id AND deleted_at IS NULL),
        'last_modified', (SELECT MAX(updated_at) FROM (
          SELECT updated_at FROM public.tasks WHERE project_id = p.id
          UNION ALL
          SELECT updated_at FROM public.connections WHERE project_id = p.id
        ) AS updates)
      ) ORDER BY p.updated_at DESC)
      FROM (
        SELECT *
        FROM public.projects
        WHERE owner_id = v_user_id
          AND deleted_at IS NULL
        ORDER BY updated_at DESC
        LIMIT p_limit OFFSET p_offset
      ) p
    ), '[]'::json),
    'total', (SELECT COUNT(*) FROM public.projects WHERE owner_id = v_user_id AND deleted_at IS NULL),
    'server_time', now()
  ) INTO v_result;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.get_projects_list(INT, INT) IS
  '已退役的 owner-only offset 项目列表聚合；客户端使用确定性 keyset 项目查询';

-- Legacy offset project-list RPC retired after keyset pagination convergence.
REVOKE ALL ON FUNCTION public.get_projects_list(INT, INT)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX IF NOT EXISTS idx_tasks_project_order
  ON public.tasks(project_id, stage, "order");

CREATE INDEX IF NOT EXISTS idx_connections_project
  ON public.connections(project_id);

-- ============================================================
-- [RESUME] Resume 水位 RPC 函数 + 配套索引
-- 来源：supabase/migrations/20260214~20260218 合并
-- ============================================================

-- ============================================
-- Resume 索引补强（幂等）
-- ============================================

CREATE INDEX IF NOT EXISTS idx_projects_id_owner_updated_desc
  ON public.projects (id, owner_id, updated_at DESC);

-- tasks / connections / tombstone 增量同步索引（保留单一定义）
CREATE INDEX IF NOT EXISTS idx_tasks_project_updated_id
  ON public.tasks (project_id, updated_at, id);

CREATE INDEX IF NOT EXISTS idx_connections_project_updated_id
  ON public.connections (project_id, updated_at, id);

CREATE INDEX IF NOT EXISTS idx_task_tombstones_project_deleted_task
  ON public.task_tombstones (project_id, deleted_at, task_id);

-- 注：idx_connection_tombstones_project_deleted_desc 已由
-- idx_connection_tombstones_project_deleted_connection 覆盖。

CREATE INDEX IF NOT EXISTS idx_black_box_entries_user_updated_id
  ON public.black_box_entries (user_id, updated_at, id);

CREATE INDEX IF NOT EXISTS idx_project_members_user_project
  ON public.project_members (user_id, project_id);
-- 注：以下冗余索引已移除（极少作为查询条件或被复合索引替代）：
-- - idx_connection_tombstones_deleted_by
-- - idx_project_members_invited_by
-- - idx_quarantined_files_quarantined_by
-- - idx_task_tombstones_deleted_by

-- ============================================
-- get_project_sync_watermark：单项目聚合同步水位
-- ============================================

CREATE OR REPLACE FUNCTION public.get_project_sync_watermark(
  p_project_id UUID
)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
  v_watermark TIMESTAMPTZ;
BEGIN
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  -- 单用户 owner-only 模型（project_members 已移除）
  IF NOT EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND p.owner_id = v_user_id
      AND p.deleted_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;

  SELECT GREATEST(
    COALESCE((SELECT p.updated_at FROM public.projects p WHERE p.id = p_project_id), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(t.updated_at) FROM public.tasks t WHERE t.project_id = p_project_id), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(c.updated_at) FROM public.connections c WHERE c.project_id = p_project_id), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(tt.deleted_at) FROM public.task_tombstones tt WHERE tt.project_id = p_project_id), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(ct.deleted_at) FROM public.connection_tombstones ct WHERE ct.project_id = p_project_id), '-infinity'::timestamptz)
  )
  INTO v_watermark;

  IF v_watermark = '-infinity'::timestamptz THEN
    RETURN NULL;
  END IF;

  RETURN v_watermark;
END;
$$;

REVOKE ALL ON FUNCTION public.get_project_sync_watermark(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_project_sync_watermark(UUID) TO authenticated;

COMMENT ON FUNCTION public.get_project_sync_watermark IS
  '返回单项目聚合同步水位（owner-only，SECURITY INVOKER 保持底层 RLS）';

-- ============================================
-- get_user_projects_watermark：用户项目域全局水位（性能优化版）
-- ============================================

CREATE OR REPLACE FUNCTION public.get_user_projects_watermark()
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
  v_watermark TIMESTAMPTZ;
BEGIN
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  -- 单用户 owner-only 模型（project_members 已移除）
  SELECT GREATEST(
    COALESCE((
      SELECT MAX(GREATEST(
        COALESCE(p.updated_at, '-infinity'::timestamptz),
        COALESCE(p.deleted_at, '-infinity'::timestamptz)
      ))
      FROM public.projects p
      WHERE p.owner_id = v_user_id
    ), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(t.updated_at) FROM public.tasks t JOIN public.projects p ON p.id = t.project_id WHERE p.owner_id = v_user_id AND p.deleted_at IS NULL), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(c.updated_at) FROM public.connections c JOIN public.projects p ON p.id = c.project_id WHERE p.owner_id = v_user_id AND p.deleted_at IS NULL), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(tt.deleted_at) FROM public.task_tombstones tt JOIN public.projects p ON p.id = tt.project_id WHERE p.owner_id = v_user_id AND p.deleted_at IS NULL), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(ct.deleted_at) FROM public.connection_tombstones ct JOIN public.projects p ON p.id = ct.project_id WHERE p.owner_id = v_user_id AND p.deleted_at IS NULL), '-infinity'::timestamptz)
  )
  INTO v_watermark;

  IF v_watermark = '-infinity'::timestamptz THEN
    RETURN NULL;
  END IF;

  RETURN v_watermark;
END;
$$;

REVOKE ALL ON FUNCTION public.get_user_projects_watermark() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_user_projects_watermark() TO authenticated;

COMMENT ON FUNCTION public.get_user_projects_watermark IS
  '返回当前用户项目域聚合最大时间戳（owner-only，SECURITY INVOKER 保持底层 RLS）';

-- ============================================
-- list_project_heads_since：变更项目头信息（性能优化版）
-- ============================================

CREATE OR REPLACE FUNCTION public.list_project_heads_since(
  p_since TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (
  project_id UUID,
  updated_at TIMESTAMPTZ,
  version INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
BEGIN
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  -- 单用户 owner-only 模型（project_members 已移除）
  RETURN QUERY
  WITH project_changes AS (
    SELECT
      p.id AS project_id,
      GREATEST(
        COALESCE(p.updated_at, '-infinity'::timestamptz),
        COALESCE((SELECT MAX(t.updated_at) FROM public.tasks t WHERE t.project_id = p.id), '-infinity'::timestamptz),
        COALESCE((SELECT MAX(c.updated_at) FROM public.connections c WHERE c.project_id = p.id), '-infinity'::timestamptz),
        COALESCE((SELECT MAX(tt.deleted_at) FROM public.task_tombstones tt WHERE tt.project_id = p.id), '-infinity'::timestamptz),
        COALESCE((SELECT MAX(ct.deleted_at) FROM public.connection_tombstones ct WHERE ct.project_id = p.id), '-infinity'::timestamptz)
      ) AS updated_at,
      COALESCE(p.version, 1)::INTEGER AS version
    FROM public.projects p
    WHERE p.owner_id = v_user_id
      AND p.deleted_at IS NULL
  )
  SELECT
    pc.project_id,
    pc.updated_at,
    pc.version
  FROM project_changes pc
  WHERE pc.updated_at > COALESCE(p_since, '-infinity'::timestamptz)
  ORDER BY pc.updated_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.list_project_heads_since(TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_project_heads_since(TIMESTAMPTZ) TO authenticated;

COMMENT ON FUNCTION public.list_project_heads_since(TIMESTAMPTZ) IS
  '返回当前用户在给定水位后变更的项目头信息（稳定快照，SECURITY INVOKER 保持底层 RLS）';

-- ============================================
-- get_accessible_project_probe：项目可访问探测 + 水位
-- ============================================

CREATE OR REPLACE FUNCTION public.get_accessible_project_probe(
  p_project_id UUID
)
RETURNS TABLE (
  project_id UUID,
  accessible BOOLEAN,
  watermark TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
  v_accessible BOOLEAN := FALSE;
  v_watermark TIMESTAMPTZ;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  -- 单用户 owner-only 模型（project_members 已移除）
  SELECT EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND p.owner_id = v_user_id
      AND p.deleted_at IS NULL
  )
  INTO v_accessible;

  IF NOT v_accessible THEN
    RETURN QUERY
    SELECT p_project_id, FALSE, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  SELECT GREATEST(
    COALESCE((SELECT p.updated_at FROM public.projects p WHERE p.id = p_project_id), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(t.updated_at) FROM public.tasks t WHERE t.project_id = p_project_id), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(c.updated_at) FROM public.connections c WHERE c.project_id = p_project_id), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(tt.deleted_at) FROM public.task_tombstones tt WHERE tt.project_id = p_project_id), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(ct.deleted_at) FROM public.connection_tombstones ct WHERE ct.project_id = p_project_id), '-infinity'::timestamptz)
  )
  INTO v_watermark;

  IF v_watermark = '-infinity'::timestamptz THEN
    v_watermark := NULL;
  END IF;

  RETURN QUERY
  SELECT p_project_id, TRUE, v_watermark;
END;
$$;

REVOKE ALL ON FUNCTION public.get_accessible_project_probe(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_accessible_project_probe(UUID) TO authenticated;

COMMENT ON FUNCTION public.get_accessible_project_probe IS
  '返回当前项目可访问性与项目域聚合水位（稳定快照，SECURITY INVOKER 保持底层 RLS）';

-- ============================================
-- get_black_box_sync_watermark：黑匣子域同步水位
-- ============================================

CREATE OR REPLACE FUNCTION public.get_black_box_sync_watermark()
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
  v_watermark TIMESTAMPTZ;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT MAX(updated_at)
  INTO v_watermark
  FROM public.black_box_entries
  WHERE user_id = v_user_id;

  RETURN v_watermark;
END;
$$;

REVOKE ALL ON FUNCTION public.get_black_box_sync_watermark() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_black_box_sync_watermark() TO authenticated;

COMMENT ON FUNCTION public.get_black_box_sync_watermark IS
  '返回当前用户黑匣子域聚合同步水位（SECURITY INVOKER 保持底层 RLS）';

-- ============================================
-- get_resume_recovery_probe：恢复链路聚合探测
-- ============================================

CREATE OR REPLACE FUNCTION public.get_resume_recovery_probe(
  p_project_id UUID DEFAULT NULL
)
RETURNS TABLE (
  active_project_id UUID,
  active_accessible BOOLEAN,
  active_watermark TIMESTAMPTZ,
  projects_watermark TIMESTAMPTZ,
  blackbox_watermark TIMESTAMPTZ,
  server_now TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
  v_active_accessible BOOLEAN := FALSE;
  v_active_watermark TIMESTAMPTZ := NULL;
  v_projects_watermark TIMESTAMPTZ := NULL;
  v_blackbox_watermark TIMESTAMPTZ := NULL;
BEGIN
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  -- 单用户 owner-only 模型（project_members 已移除）
  IF p_project_id IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.projects p
      WHERE p.id = p_project_id
        AND p.owner_id = v_user_id
        AND p.deleted_at IS NULL
    )
    INTO v_active_accessible;

    IF v_active_accessible THEN
      SELECT GREATEST(
        COALESCE((SELECT p.updated_at FROM public.projects p WHERE p.id = p_project_id), '-infinity'::timestamptz),
        COALESCE((SELECT MAX(t.updated_at) FROM public.tasks t WHERE t.project_id = p_project_id), '-infinity'::timestamptz),
        COALESCE((SELECT MAX(c.updated_at) FROM public.connections c WHERE c.project_id = p_project_id), '-infinity'::timestamptz),
        COALESCE((SELECT MAX(tt.deleted_at) FROM public.task_tombstones tt WHERE tt.project_id = p_project_id), '-infinity'::timestamptz),
        COALESCE((SELECT MAX(ct.deleted_at) FROM public.connection_tombstones ct WHERE ct.project_id = p_project_id), '-infinity'::timestamptz)
      )
      INTO v_active_watermark;

      IF v_active_watermark = '-infinity'::timestamptz THEN
        v_active_watermark := NULL;
      END IF;
    END IF;
  END IF;

  SELECT GREATEST(
    COALESCE((
      SELECT MAX(GREATEST(
        COALESCE(p.updated_at, '-infinity'::timestamptz),
        COALESCE(p.deleted_at, '-infinity'::timestamptz)
      ))
      FROM public.projects p
      WHERE p.owner_id = v_user_id
    ), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(t.updated_at) FROM public.tasks t JOIN public.projects p ON p.id = t.project_id WHERE p.owner_id = v_user_id AND p.deleted_at IS NULL), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(c.updated_at) FROM public.connections c JOIN public.projects p ON p.id = c.project_id WHERE p.owner_id = v_user_id AND p.deleted_at IS NULL), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(tt.deleted_at) FROM public.task_tombstones tt JOIN public.projects p ON p.id = tt.project_id WHERE p.owner_id = v_user_id AND p.deleted_at IS NULL), '-infinity'::timestamptz),
    COALESCE((SELECT MAX(ct.deleted_at) FROM public.connection_tombstones ct JOIN public.projects p ON p.id = ct.project_id WHERE p.owner_id = v_user_id AND p.deleted_at IS NULL), '-infinity'::timestamptz)
  )
  INTO v_projects_watermark;

  IF v_projects_watermark = '-infinity'::timestamptz THEN
    v_projects_watermark := NULL;
  END IF;

  SELECT MAX(updated_at)
  INTO v_blackbox_watermark
  FROM public.black_box_entries
  WHERE user_id = v_user_id;

  RETURN QUERY
  SELECT
    p_project_id,
    v_active_accessible,
    v_active_watermark,
    v_projects_watermark,
    v_blackbox_watermark,
    NOW();
END;
$$;

REVOKE ALL ON FUNCTION public.get_resume_recovery_probe(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_resume_recovery_probe(UUID) TO authenticated;

COMMENT ON FUNCTION public.get_resume_recovery_probe IS
  '恢复链路聚合探测（稳定快照，SECURITY INVOKER 保持底层 RLS）';

-- ============================================================
-- 权限收口：SECURITY DEFINER RPC 禁止 PUBLIC / anon
-- 说明：NanoFlow 强依赖登录态；匿名角色不应具备写入/批量操作能力。
-- ============================================================

-- 附件 RPC
REVOKE EXECUTE ON FUNCTION public.append_task_attachment(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.append_task_attachment(uuid, jsonb) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.remove_task_attachment(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_task_attachment(uuid, text) TO authenticated;

-- 批量任务
REVOKE EXECUTE ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) TO authenticated;

-- Purge / 删除
REVOKE EXECUTE ON FUNCTION public.purge_tasks(uuid[]) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.purge_tasks(uuid[]) FROM authenticated;

REVOKE EXECUTE ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.safe_delete_tasks(uuid[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.safe_delete_tasks(uuid[], uuid) TO authenticated;

-- 辅助查询
REVOKE EXECUTE ON FUNCTION public.is_task_tombstoned(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_task_tombstoned(uuid) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.is_connection_tombstoned(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_connection_tombstoned(uuid) TO authenticated;

-- 迁移工具（仅限 service_role，不应暴露给普通用户）
REVOKE EXECUTE ON FUNCTION public.migrate_project_data_to_v2(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.migrate_project_data_to_v2(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.migrate_project_data_to_v2(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.migrate_all_projects_to_v2() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.migrate_all_projects_to_v2() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.migrate_all_projects_to_v2() TO service_role;

-- 触发器辅助函数（不应作为 RPC 暴露）
REVOKE EXECUTE ON FUNCTION public.trigger_set_updated_at() FROM PUBLIC, anon;

-- 维护/清理函数（不应默认对外暴露）
REVOKE EXECUTE ON FUNCTION public.cleanup_old_deleted_tasks() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.cleanup_old_deleted_connections() FROM PUBLIC, anon;

REVOKE EXECUTE ON FUNCTION public.cleanup_old_logs() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.cleanup_deleted_attachments(integer) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.cleanup_expired_scan_records() FROM PUBLIC, anon;

-- 维护函数仅 service_role 可调用
GRANT EXECUTE ON FUNCTION public.cleanup_old_logs() TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_deleted_attachments(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_scan_records() TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_deleted_tasks() TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_deleted_connections() TO service_role;

COMMENT ON FUNCTION public.get_server_time() IS '获取服务端当前时间，用于客户端时钟偏移检测';

-- ============================================================
-- 全量安全加固 (v6.0.0)
-- ============================================================

-- FORCE RLS 全量覆盖（确保 service_role 也受策略约束）
ALTER TABLE public.tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.projects FORCE ROW LEVEL SECURITY;
ALTER TABLE public.connections FORCE ROW LEVEL SECURITY;
ALTER TABLE public.user_preferences FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_tombstones FORCE ROW LEVEL SECURITY;
ALTER TABLE public.connection_tombstones FORCE ROW LEVEL SECURITY;
ALTER TABLE public.project_members FORCE ROW LEVEL SECURITY;
ALTER TABLE public.app_config FORCE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_scans FORCE ROW LEVEL SECURITY;
ALTER TABLE public.circuit_breaker_logs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.cleanup_logs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.purge_rate_limits FORCE ROW LEVEL SECURITY;
ALTER TABLE public.quarantined_files FORCE ROW LEVEL SECURITY;
ALTER TABLE public.transcription_usage FORCE ROW LEVEL SECURITY;

-- anon 角色全量收紧（用户数据零访问）
REVOKE ALL ON TABLE public.tasks FROM anon;
REVOKE ALL ON TABLE public.projects FROM anon;
REVOKE ALL ON TABLE public.connections FROM anon;
REVOKE ALL ON TABLE public.user_preferences FROM anon;
REVOKE ALL ON TABLE public.black_box_entries FROM anon;
REVOKE ALL ON TABLE public.focus_sessions FROM anon;
REVOKE ALL ON TABLE public.routine_tasks FROM anon;
REVOKE ALL ON TABLE public.routine_completions FROM anon;
REVOKE ALL ON TABLE public.transcription_usage FROM anon;
REVOKE ALL ON TABLE public.task_tombstones FROM anon;
REVOKE ALL ON TABLE public.connection_tombstones FROM anon;
REVOKE ALL ON TABLE public.project_members FROM anon;
REVOKE ALL ON TABLE public.circuit_breaker_logs FROM anon;
REVOKE ALL ON TABLE public.cleanup_logs FROM anon;
REVOKE ALL ON TABLE public.purge_rate_limits FROM anon;
REVOKE ALL ON TABLE public.quarantined_files FROM anon;
REVOKE ALL ON TABLE public.attachment_scans FROM anon;
-- app_config：仅保留 anon 只读
REVOKE ALL ON TABLE public.app_config FROM anon;
GRANT SELECT ON TABLE public.app_config TO anon;
-- 新表不自动授权 anon
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon;

-- 数据安全约束（防 DoS / 溢出 / 注入）
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='tasks_title_length_check' AND conrelid='public.tasks'::regclass)
  THEN ALTER TABLE public.tasks ADD CONSTRAINT tasks_title_length_check CHECK (title IS NULL OR length(title) <= 10000);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='tasks_content_length_check' AND conrelid='public.tasks'::regclass)
  THEN ALTER TABLE public.tasks ADD CONSTRAINT tasks_content_length_check CHECK (content IS NULL OR length(content) <= 1000000);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='tasks_parking_meta_size_check' AND conrelid='public.tasks'::regclass)
  THEN ALTER TABLE public.tasks ADD CONSTRAINT tasks_parking_meta_size_check CHECK (parking_meta IS NULL OR pg_column_size(parking_meta) <= 524288);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='routine_tasks_title_length_check' AND conrelid='public.routine_tasks'::regclass)
  THEN ALTER TABLE public.routine_tasks ADD CONSTRAINT routine_tasks_title_length_check CHECK (length(title) <= 1000);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='routine_tasks_max_times_check' AND conrelid='public.routine_tasks'::regclass)
  THEN ALTER TABLE public.routine_tasks ADD CONSTRAINT routine_tasks_max_times_check CHECK (max_times_per_day > 0 AND max_times_per_day <= 100);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='routine_completions_count_check' AND conrelid='public.routine_completions'::regclass)
  THEN ALTER TABLE public.routine_completions ADD CONSTRAINT routine_completions_count_check CHECK (count > 0 AND count <= 1000);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='focus_sessions_state_size_check' AND conrelid='public.focus_sessions'::regclass)
  THEN ALTER TABLE public.focus_sessions ADD CONSTRAINT focus_sessions_state_size_check CHECK (pg_column_size(session_state) <= 1048576);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='user_preferences_dock_snapshot_size_check' AND conrelid='public.user_preferences'::regclass)
  THEN ALTER TABLE public.user_preferences ADD CONSTRAINT user_preferences_dock_snapshot_size_check CHECK (dock_snapshot IS NULL OR pg_column_size(dock_snapshot) <= 1048576);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='user_preferences_focus_pref_size_check' AND conrelid='public.user_preferences'::regclass)
  THEN ALTER TABLE public.user_preferences ADD CONSTRAINT user_preferences_focus_pref_size_check CHECK (focus_preferences IS NULL OR pg_column_size(focus_preferences) <= 65536);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='user_preferences_color_mode_check' AND conrelid='public.user_preferences'::regclass)
  THEN ALTER TABLE public.user_preferences ADD CONSTRAINT user_preferences_color_mode_check CHECK (color_mode IS NULL OR color_mode IN ('light', 'dark', 'system'));
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='user_preferences_backup_interval_check' AND conrelid='public.user_preferences'::regclass)
  THEN ALTER TABLE public.user_preferences ADD CONSTRAINT user_preferences_backup_interval_check CHECK (local_backup_interval_ms IS NULL OR (local_backup_interval_ms >= 300000 AND local_backup_interval_ms <= 604800000));
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='black_box_entries_focus_meta_size_check' AND conrelid='public.black_box_entries'::regclass)
  THEN ALTER TABLE public.black_box_entries ADD CONSTRAINT black_box_entries_focus_meta_size_check CHECK (focus_meta IS NULL OR pg_column_size(focus_meta) <= 262144);
  END IF;
END $$;

-- 补充缺失的 RLS 策略
DO $$ BEGIN
  CREATE POLICY "transcription_usage_insert_policy" ON public.transcription_usage FOR INSERT TO authenticated WITH CHECK ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY "transcription_usage_update_policy" ON public.transcription_usage FOR UPDATE TO authenticated USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY "transcription_usage_delete_policy" ON public.transcription_usage FOR DELETE TO authenticated USING ((SELECT auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY "circuit_breaker_logs_insert_own" ON public.circuit_breaker_logs FOR INSERT TO authenticated WITH CHECK (user_id = (SELECT auth.uid()));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  DROP POLICY IF EXISTS "cleanup_logs_authenticated_select" ON public.cleanup_logs;
EXCEPTION WHEN undefined_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION public.increment_routine_completion(
  p_completion_id uuid,
  p_routine_id uuid,
  p_date_key date
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'pg_catalog', 'public'
AS $$
DECLARE
  v_user_id uuid;
  v_next_count integer;
BEGIN
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
  FROM public.routine_tasks
  WHERE id = p_routine_id
    AND user_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Routine not found'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.routine_completion_events (id, routine_id, user_id, date_key)
  VALUES (p_completion_id, p_routine_id, v_user_id, p_date_key)
  ON CONFLICT (id) DO NOTHING;

  IF NOT FOUND THEN
    SELECT count
    INTO v_next_count
    FROM public.routine_completions
    WHERE user_id = v_user_id
      AND routine_id = p_routine_id
      AND date_key = p_date_key;

    RETURN COALESCE(v_next_count, 0);
  END IF;

  INSERT INTO public.routine_completions (id, routine_id, user_id, date_key, count)
  VALUES (p_completion_id, p_routine_id, v_user_id, p_date_key, 1)
  ON CONFLICT (user_id, routine_id, date_key) DO UPDATE
  SET count = public.routine_completions.count + 1
  RETURNING count INTO v_next_count;

  RETURN v_next_count;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_routine_completion(uuid, uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.increment_routine_completion(uuid, uuid, date) TO authenticated;

-- 自动 VACUUM 阈值调优（小表默认 50 太高）
ALTER TABLE public.tasks SET (autovacuum_vacuum_threshold = 10, autovacuum_analyze_threshold = 10);
ALTER TABLE public.connections SET (autovacuum_vacuum_threshold = 10, autovacuum_analyze_threshold = 10);
ALTER TABLE public.projects SET (autovacuum_vacuum_threshold = 10, autovacuum_analyze_threshold = 10);
ALTER TABLE public.black_box_entries SET (autovacuum_vacuum_threshold = 10, autovacuum_analyze_threshold = 10);
ALTER TABLE public.user_preferences SET (autovacuum_vacuum_threshold = 5, autovacuum_analyze_threshold = 5);

-- 连接保护：防止长查询占用连接池
ALTER ROLE authenticated SET statement_timeout = '30s';

COMMENT ON SCHEMA public IS
  '全量优化 v6.0.0: FORCE RLS 全覆盖, 冗余索引清理, 备份索引整合, autovacuum 调优, statement_timeout 30s';

-- ============================================================
-- Personal Backend Slim-Down Overlay (v6.3.0)
-- 使一次性初始化后的最终状态与 2026-03-19 主库迁移保持一致。
-- ============================================================


CREATE OR REPLACE FUNCTION public.user_accessible_project_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = 'pg_catalog', 'public'
AS $$
  SELECT id
  FROM public.projects
  WHERE owner_id = public.current_user_id()
    AND deleted_at IS NULL
$$;

CREATE OR REPLACE FUNCTION public.user_has_project_access(p_project_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = 'pg_catalog', 'public'
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND p.owner_id = public.current_user_id()
  )
$$;

CREATE OR REPLACE FUNCTION public.soft_delete_project(p_project_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'pg_catalog', 'public'
AS $$
DECLARE
  v_user_id uuid;
  v_owner_id uuid;
  v_deleted_at timestamptz;
  v_operation_ts timestamptz;
BEGIN
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required'
      USING ERRCODE = '42501';
  END IF;

  SELECT owner_id, deleted_at
  INTO v_owner_id, v_deleted_at
  FROM public.projects
  WHERE id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN true;
  END IF;

  IF v_owner_id IS DISTINCT FROM v_user_id THEN
    RETURN true;
  END IF;

  IF v_deleted_at IS NOT NULL THEN
    RETURN true;
  END IF;

  v_operation_ts := now();

  UPDATE public.tasks
  SET deleted_at = v_operation_ts,
      updated_at = CASE
        WHEN updated_at IS NULL OR updated_at < v_operation_ts THEN v_operation_ts
        ELSE updated_at
      END
  WHERE project_id = p_project_id
    AND deleted_at IS NULL;

  UPDATE public.connections
  SET deleted_at = v_operation_ts,
      updated_at = CASE
        WHEN updated_at IS NULL OR updated_at < v_operation_ts THEN v_operation_ts
        ELSE updated_at
      END
  WHERE project_id = p_project_id
    AND deleted_at IS NULL;

  INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
  SELECT
    t.id,
    t.project_id,
    COALESCE(t.deleted_at, v_operation_ts),
    v_user_id
  FROM public.tasks t
  WHERE t.project_id = p_project_id
  ON CONFLICT (task_id) DO UPDATE
  SET project_id = EXCLUDED.project_id,
      deleted_at = GREATEST(public.task_tombstones.deleted_at, EXCLUDED.deleted_at),
      deleted_by = COALESCE(public.task_tombstones.deleted_by, EXCLUDED.deleted_by);

  INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
  SELECT
    c.id,
    c.project_id,
    COALESCE(c.deleted_at, v_operation_ts),
    v_user_id
  FROM public.connections c
  WHERE c.project_id = p_project_id
  ON CONFLICT (connection_id) DO UPDATE
  SET project_id = EXCLUDED.project_id,
      deleted_at = GREATEST(public.connection_tombstones.deleted_at, EXCLUDED.deleted_at),
      deleted_by = COALESCE(public.connection_tombstones.deleted_by, EXCLUDED.deleted_by);

  UPDATE public.projects
  SET deleted_at = v_operation_ts,
      updated_at = v_operation_ts
  WHERE id = p_project_id;

  RETURN true;
END;
$$;

-- Legacy project deletion is internal-only; authenticated clients must use
-- sync_delete_project so operation-id and base_updated_at guards always run.
REVOKE ALL ON FUNCTION public.soft_delete_project(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.soft_delete_project(uuid) TO service_role;

DROP POLICY IF EXISTS "owner select" ON public.projects;
CREATE POLICY "owner select" ON public.projects
FOR SELECT
USING (((SELECT auth.uid() AS uid) = owner_id));

DROP POLICY IF EXISTS "owner update" ON public.projects;
CREATE POLICY "owner update" ON public.projects
FOR UPDATE
USING (((SELECT auth.uid() AS uid) = owner_id))
WITH CHECK ((SELECT auth.uid() AS uid) = owner_id);

DROP POLICY IF EXISTS "owner delete" ON public.projects;
CREATE POLICY "owner delete" ON public.projects
FOR DELETE
USING (((SELECT auth.uid() AS uid) = owner_id) AND (deleted_at IS NULL));


CREATE OR REPLACE FUNCTION public.cleanup_cron_job_run_details(
  p_max_age interval DEFAULT interval '7 days'
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT integer := 5000;
  v_deleted_count integer := 0;
BEGIN
  IF p_max_age IS NULL OR p_max_age <= interval '0' THEN
    RAISE EXCEPTION 'p_max_age must be a positive interval'
      USING ERRCODE = '22023';
  END IF;

  IF to_regclass('cron.job_run_details') IS NULL THEN
    RAISE NOTICE 'Skipping cron job_run_details cleanup; pg_cron job_run_details table is absent.';
    RETURN 0;
  END IF;

  EXECUTE $sql$
    WITH candidates AS (
      SELECT ctid
      FROM cron.job_run_details
      WHERE end_time < now() - $1
      ORDER BY end_time ASC, ctid
      LIMIT $2
      FOR UPDATE SKIP LOCKED
    ),
    deleted AS (
      DELETE FROM cron.job_run_details AS details
      USING candidates
      WHERE details.ctid = candidates.ctid
      RETURNING 1
    )
    SELECT count(*)::integer FROM deleted
  $sql$
  INTO v_deleted_count
  USING p_max_age, v_batch_size;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_cron_job_run_details(interval)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_cron_job_run_details(interval)
  TO service_role;

CREATE OR REPLACE FUNCTION public.cleanup_personal_retention_artifacts()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'pg_catalog', 'public'
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 10000;
  v_focus_sessions_deleted INTEGER := 0;
  v_transcription_usage_deleted INTEGER := 0;
  v_task_tombstones_deleted INTEGER := 0;
  v_connection_tombstones_deleted INTEGER := 0;
BEGIN
  WITH expired_focus_sessions AS MATERIALIZED (
    SELECT sessions.ctid
    FROM public.focus_sessions AS sessions
    WHERE sessions.ended_at IS NOT NULL
      AND sessions.updated_at < now() - interval '30 days'
    ORDER BY sessions.updated_at
    FOR UPDATE OF sessions SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.focus_sessions AS sessions
    WHERE sessions.ctid IN (SELECT ctid FROM expired_focus_sessions)
    RETURNING 1
  )
  SELECT count(*) INTO v_focus_sessions_deleted FROM deleted;

  WITH expired_transcription_usage AS MATERIALIZED (
    SELECT usage.ctid
    FROM public.transcription_usage AS usage
    WHERE usage.created_at < now() - interval '90 days'
    ORDER BY usage.created_at
    FOR UPDATE OF usage SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.transcription_usage AS usage
    WHERE usage.ctid IN (SELECT ctid FROM expired_transcription_usage)
    RETURNING 1
  )
  SELECT count(*) INTO v_transcription_usage_deleted FROM deleted;

  WITH expired_task_tombstones AS MATERIALIZED (
    SELECT tombstones.ctid
    FROM public.task_tombstones AS tombstones
    WHERE tombstones.deleted_at < now() - interval '30 days'
    ORDER BY tombstones.deleted_at
    FOR UPDATE OF tombstones SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.task_tombstones AS tombstones
    WHERE tombstones.ctid IN (SELECT ctid FROM expired_task_tombstones)
    RETURNING 1
  )
  SELECT count(*) INTO v_task_tombstones_deleted FROM deleted;

  WITH expired_connection_tombstones AS MATERIALIZED (
    SELECT tombstones.ctid
    FROM public.connection_tombstones AS tombstones
    WHERE tombstones.deleted_at < now() - interval '30 days'
    ORDER BY tombstones.deleted_at
    FOR UPDATE OF tombstones SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.connection_tombstones AS tombstones
    WHERE tombstones.ctid IN (SELECT ctid FROM expired_connection_tombstones)
    RETURNING 1
  )
  SELECT count(*) INTO v_connection_tombstones_deleted FROM deleted;

  IF (
    v_focus_sessions_deleted
    + v_transcription_usage_deleted
    + v_task_tombstones_deleted
    + v_connection_tombstones_deleted
  ) > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES (
      'personal_retention_cleanup',
      jsonb_build_object(
        'focus_sessions_deleted', v_focus_sessions_deleted,
        'transcription_usage_deleted', v_transcription_usage_deleted,
        'task_tombstones_deleted', v_task_tombstones_deleted,
        'connection_tombstones_deleted', v_connection_tombstones_deleted,
        'batch_limit', v_batch_size,
        'cleanup_time', now()
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'focus_sessions_deleted', v_focus_sessions_deleted,
    'transcription_usage_deleted', v_transcription_usage_deleted,
    'task_tombstones_deleted', v_task_tombstones_deleted,
    'connection_tombstones_deleted', v_connection_tombstones_deleted,
    'batch_limit', v_batch_size
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts() FROM anon;
REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_personal_retention_artifacts() TO service_role;

DO $$
DECLARE
  v_job record;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'Skipping personal retention cron convergence; pg_cron job table is absent.';
  ELSE
    FOR v_job IN
      SELECT jobid
      FROM cron.job
      WHERE jobname IN ('nanoflow-personal-retention', 'nanoflow-cron-log-retention')
    LOOP
      PERFORM cron.unschedule(v_job.jobid);
    END LOOP;

    PERFORM cron.schedule(
      'nanoflow-personal-retention',
      '40 20 * * *',
      $cmd$SELECT public.cleanup_personal_retention_artifacts();$cmd$
    );

    PERFORM cron.schedule(
      'nanoflow-cron-log-retention',
      '55 20 * * *',
      $cmd$SELECT public.cleanup_cron_job_run_details(interval '7 days');$cmd$
    );
  END IF;
END $$;

ALTER TABLE public.user_preferences
DROP CONSTRAINT IF EXISTS user_preferences_dock_snapshot_size_check;

-- 运行时代码与安全策略仍依赖这些表；保留 schema，避免 fresh bootstrap 后失配。

ALTER TABLE public.user_preferences
DROP COLUMN IF EXISTS dock_snapshot;

-- ============================================================
-- batch_get_tombstones：批量 tombstone 查询（免费 tier 优化）
-- ============================================================

CREATE OR REPLACE FUNCTION public.batch_get_tombstones(
  p_project_ids UUID[]
)
RETURNS JSON
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
  v_result JSON;
  v_max_project_ids CONSTANT INTEGER := 100;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'P0001';
  END IF;

  IF cardinality(COALESCE(p_project_ids, ARRAY[]::UUID[])) > v_max_project_ids THEN
    RAISE EXCEPTION 'batch_get_tombstones accepts at most % project ids', v_max_project_ids
      USING ERRCODE = '22023';
  END IF;

  SELECT json_build_object(
    'task_tombstones',
    COALESCE(
      (SELECT json_agg(json_build_object(
        'project_id', tt.project_id,
        'task_id', tt.task_id,
        'deleted_at', tt.deleted_at
      ))
       FROM public.task_tombstones tt
       INNER JOIN public.projects p ON p.id = tt.project_id
       WHERE tt.project_id = ANY(p_project_ids)
         AND p.owner_id = v_user_id),
      '[]'::json
    ),
    'connection_tombstones',
    COALESCE(
      (SELECT json_agg(json_build_object('project_id', ct.project_id, 'connection_id', ct.connection_id))
       FROM public.connection_tombstones ct
       INNER JOIN public.projects p ON p.id = ct.project_id
       WHERE ct.project_id = ANY(p_project_ids)
         AND p.owner_id = v_user_id),
      '[]'::json
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.batch_get_tombstones(UUID[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.batch_get_tombstones(UUID[]) TO authenticated;

COMMENT ON FUNCTION public.batch_get_tombstones IS
  '批量获取多项目 tombstone（稳定快照，SECURITY INVOKER 保持底层 RLS，每次最多 100 个项目）';

CREATE OR REPLACE FUNCTION public.widget_summary_wave1(
  p_user_id UUID,
  p_today DATE,
  p_preview_limit INT DEFAULT 6
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_session_json JSONB := NULL;
  v_accessible_project_ids UUID[] := ARRAY[]::UUID[];
  v_pending_count INT := 0;
  v_unread_count INT := 0;
  v_preview JSONB := '[]'::JSONB;
  v_black_box_watermark TIMESTAMPTZ;
  v_gate_read_cooldown_cutoff TIMESTAMPTZ := now() - interval '30 minutes';
  v_next_gate_review_at TIMESTAMPTZ;
  v_dock_count INT := 0;
  v_dock_watermark TIMESTAMPTZ;
BEGIN
  SELECT jsonb_build_object(
    'id', id,
    'updated_at', updated_at,
    'session_state', session_state
  )
    INTO v_session_json
    FROM public.focus_sessions
    WHERE user_id = p_user_id
    ORDER BY updated_at DESC
    LIMIT 1;

  SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
    INTO v_accessible_project_ids
    FROM public.projects
    WHERE owner_id = p_user_id
      AND deleted_at IS NULL;

  SELECT count(*)::INT
    INTO v_pending_count
    FROM public.black_box_entries
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
      AND is_completed = FALSE
      AND is_archived = FALSE
      AND date < p_today
      AND (snooze_until IS NULL OR snooze_until <= p_today)
      AND (is_read = FALSE OR updated_at <= v_gate_read_cooldown_cutoff);

  SELECT count(*)::INT
    INTO v_unread_count
    FROM public.black_box_entries
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
      AND is_read = FALSE
      AND is_completed = FALSE
      AND is_archived = FALSE
      AND date < p_today
      AND (snooze_until IS NULL OR snooze_until <= p_today);

  SELECT max(updated_at)
    INTO v_black_box_watermark
    FROM public.black_box_entries
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
      AND is_archived = FALSE
      AND date < p_today;

  SELECT min(updated_at + interval '30 minutes')
    INTO v_next_gate_review_at
    FROM public.black_box_entries
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
      AND is_read = TRUE
      AND is_completed = FALSE
      AND is_archived = FALSE
      AND date < p_today
      AND (snooze_until IS NULL OR snooze_until <= p_today)
      AND updated_at > v_gate_read_cooldown_cutoff;

  SELECT COALESCE(jsonb_agg(
      jsonb_build_object(
        'id', bb.id,
        'date', bb.date,
        'project_id', bb.project_id,
        'content', bb.content,
        'is_read', bb.is_read,
        'created_at', bb.created_at,
        'snooze_until', bb.snooze_until,
        'updated_at', bb.updated_at
      ) ORDER BY bb.created_at ASC
    ), '[]'::JSONB)
    INTO v_preview
    FROM (
      SELECT id, date, project_id, content, is_read, created_at, snooze_until, updated_at
        FROM public.black_box_entries
        WHERE user_id = p_user_id
          AND deleted_at IS NULL
          AND is_completed = FALSE
          AND is_archived = FALSE
          AND date < p_today
          AND (snooze_until IS NULL OR snooze_until <= p_today)
          AND (is_read = FALSE OR updated_at <= v_gate_read_cooldown_cutoff)
        ORDER BY created_at ASC
        LIMIT greatest(p_preview_limit, 0)
    ) bb;

  IF array_length(v_accessible_project_ids, 1) IS NOT NULL THEN
    SELECT count(*)::INT, max(updated_at)
      INTO v_dock_count, v_dock_watermark
      FROM public.tasks
      WHERE project_id = ANY(v_accessible_project_ids)
        AND deleted_at IS NULL
        AND parking_meta @> '{"state":"parked"}'::jsonb;
  END IF;

  RETURN jsonb_build_object(
    'focusSession', v_session_json,
    'accessibleProjectIds', to_jsonb(v_accessible_project_ids),
    'pendingBlackBoxCount', v_pending_count,
    'unreadBlackBoxCount', v_unread_count,
    'nextGateReviewAt', v_next_gate_review_at,
    'blackBoxPreview', v_preview,
    'blackBoxWatermark', v_black_box_watermark,
    'dockCount', v_dock_count,
    'dockWatermark', v_dock_watermark
  );
END;
$$;

REVOKE ALL ON FUNCTION public.widget_summary_wave1(UUID, DATE, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.widget_summary_wave1(UUID, DATE, INT) TO service_role;

COMMENT ON FUNCTION public.widget_summary_wave1(UUID, DATE, INT) IS
  'Widget summary 第一波聚合：focus_sessions + projects + black_box read cooldown pending/unread count/preview/watermark + dock count/watermark 合并到单次 RPC，把 4-5 个 PostgREST roundtrip 压缩到 1 个。';

-- ============================================================
-- [MIGRATION] 20260412143000_widget_backend_foundation.sql
-- Widget backend foundation: device auth, instance boundaries,
-- rate limiting, notify dedupe, and kill switch defaults.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.widget_devices (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('android-widget')),
  installation_id TEXT NOT NULL,
  push_token TEXT NULL,
  push_token_updated_at TIMESTAMPTZ NULL,
  secret_hash TEXT NOT NULL,
  token_hash TEXT NULL,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  binding_generation INTEGER NOT NULL DEFAULT 1 CHECK (binding_generation >= 1),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_bound_user_hash TEXT NOT NULL,
  revoked_at TIMESTAMPTZ NULL,
  revoke_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (platform, installation_id)
);

ALTER TABLE public.widget_devices
  ADD COLUMN IF NOT EXISTS token_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_widget_devices_active_owner_platform
  ON public.widget_devices (user_id, platform)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_widget_devices_user_id
  ON public.widget_devices USING btree (user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_widget_devices_token_hash
  ON public.widget_devices (token_hash)
  WHERE token_hash IS NOT NULL;

DROP TRIGGER IF EXISTS trg_widget_devices_updated_at ON public.widget_devices;
CREATE TRIGGER trg_widget_devices_updated_at
  BEFORE UPDATE ON public.widget_devices
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.widget_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_devices FORCE ROW LEVEL SECURITY;

-- Durable Widget Focus receipts preserve service-role idempotent replay in fresh-init.
CREATE TABLE IF NOT EXISTS public.widget_focus_action_receipts (
  device_id UUID NOT NULL REFERENCES public.widget_devices(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  user_id UUID NOT NULL,
  binding_generation INTEGER NOT NULL CHECK (binding_generation >= 1),
  action TEXT NOT NULL CHECK (action IN ('promote-secondary', 'complete-front', 'wait-front')),
  task_id UUID,
  wait_minutes INTEGER,
  payload_digest TEXT NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  focus_session_id UUID NOT NULL,
  task_patch_id UUID,
  task_patch_kind TEXT CHECK (task_patch_kind IS NULL OR task_patch_kind IN ('complete', 'wait')),
  task_patch_wait_minutes INTEGER,
  task_patch_base_updated_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'unknown')),
  canonical_response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
  PRIMARY KEY (device_id, operation_id),
  UNIQUE (operation_id),
  CHECK (expires_at > created_at),
  CHECK ((task_patch_kind IS NULL) = (task_patch_id IS NULL)),
  CHECK (task_patch_kind <> 'wait' OR task_patch_wait_minutes > 0)
);

CREATE INDEX IF NOT EXISTS idx_widget_focus_action_receipts_retention
  ON public.widget_focus_action_receipts (expires_at, device_id, operation_id);

ALTER TABLE public.widget_focus_action_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_focus_action_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.widget_focus_action_receipts
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.apply_widget_focus_action(
  p_user_id UUID,
  p_device_id UUID,
  p_binding_generation INTEGER,
  p_operation_id UUID,
  p_action TEXT,
  p_task_id UUID,
  p_wait_minutes INTEGER,
  p_apply BOOLEAN,
  p_focus_session_id UUID,
  p_expected_updated_at TIMESTAMPTZ,
  p_next_session_state JSONB,
  p_action_result JSONB,
  p_action_now TIMESTAMPTZ,
  p_task_patch_id UUID,
  p_task_patch_kind TEXT,
  p_task_patch_wait_minutes INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $widget_focus_action$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_device public.widget_devices%ROWTYPE;
  v_receipt public.widget_focus_action_receipts%ROWTYPE;
  v_payload_digest TEXT;
  v_updated_at TIMESTAMPTZ;
  v_task_base_updated_at TIMESTAMPTZ;
  v_task_project_id UUID;
  v_response JSONB;
BEGIN
  IF p_user_id IS NULL OR p_device_id IS NULL OR p_operation_id IS NULL
    OR p_binding_generation IS NULL OR p_binding_generation < 1
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_OPERATION_IDENTITY',
      'error', 'userId, deviceId, operationId, and binding generation are required'
    );
  END IF;

  IF p_action NOT IN ('promote-secondary', 'complete-front', 'wait-front') THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_ACTION',
      'error', 'action is not supported'
    );
  END IF;
  IF p_action = 'promote-secondary' AND p_task_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_ID', 'error', 'taskId is required'
    );
  END IF;
  IF p_action = 'wait-front' AND (p_wait_minutes IS NULL OR p_wait_minutes <= 0) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_WAIT_MINUTES',
      'error', 'waitMinutes must be a positive number'
    );
  END IF;
  IF p_action <> 'wait-front' AND p_wait_minutes IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_ACTION_PAYLOAD',
      'error', 'waitMinutes is only valid for wait-front'
    );
  END IF;

  v_payload_digest := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(
        pg_catalog.jsonb_build_object(
          'action', p_action,
          'taskId', p_task_id,
          'waitMinutes', p_wait_minutes
        )::TEXT,
        'UTF8'
      ),
      'sha256'
    ),
    'hex'
  );

  SELECT devices.*
  INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = p_device_id
  FOR UPDATE OF devices;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 401, 'code', 'TOKEN_INVALID',
      'error', 'Widget device does not exist'
    );
  END IF;
  IF v_device.user_id IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 401, 'code', 'BINDING_MISMATCH',
      'error', 'Widget device belongs to another user'
    );
  END IF;
  IF v_device.revoked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 401, 'code', 'DEVICE_REVOKED',
      'error', 'Widget binding has been revoked'
    );
  END IF;
  IF v_device.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 401, 'code', 'TOKEN_EXPIRED',
      'error', 'Widget token has expired'
    );
  END IF;
  IF v_device.binding_generation IS DISTINCT FROM p_binding_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'BINDING_GENERATION_MISMATCH',
      'error', 'Widget action originated from a stale binding generation'
    );
  END IF;

  -- Serialize reuse of an operation ID, including the rare cross-device collision.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_operation_id::TEXT, 0)
  );
  DELETE FROM public.widget_focus_action_receipts AS receipts
  WHERE receipts.operation_id = p_operation_id
    AND receipts.expires_at <= v_now;

  SELECT receipts.*
  INTO v_receipt
  FROM public.widget_focus_action_receipts AS receipts
  WHERE receipts.operation_id = p_operation_id
  FOR UPDATE OF receipts;

  IF FOUND THEN
    IF v_receipt.device_id IS DISTINCT FROM p_device_id
      OR v_receipt.user_id IS DISTINCT FROM p_user_id
      OR v_receipt.binding_generation IS DISTINCT FROM p_binding_generation
      OR v_receipt.action IS DISTINCT FROM p_action
      OR v_receipt.task_id IS DISTINCT FROM p_task_id
      OR v_receipt.wait_minutes IS DISTINCT FROM p_wait_minutes
      OR v_receipt.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 409, 'code', 'OPERATION_ID_CONFLICT',
        'error', 'operationId is already bound to a different Widget focus action'
      );
    END IF;

    RETURN v_receipt.canonical_response;
  END IF;

  IF NOT p_apply THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 425, 'code', 'RECEIPT_NOT_FOUND',
      'error', 'No durable result exists; load current focus state and submit the mutation'
    );
  END IF;
  IF p_focus_session_id IS NULL OR p_expected_updated_at IS NULL
    OR p_action_now IS NULL OR p_action_result IS NULL
    OR pg_catalog.jsonb_typeof(p_action_result) IS DISTINCT FROM 'object'
    OR pg_catalog.jsonb_typeof(p_action_result->'comboSelectIds') IS DISTINCT FROM 'array'
    OR pg_catalog.jsonb_typeof(p_action_result->'backupIds') IS DISTINCT FROM 'array'
    OR p_action_result->>'action' IS DISTINCT FROM p_action
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_ACTION_RESULT',
      'error', 'Focus action result is incomplete'
    );
  END IF;
  IF p_task_patch_kind IS NOT NULL
    AND (p_task_patch_kind NOT IN ('complete', 'wait') OR p_task_patch_id IS NULL)
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_PATCH',
      'error', 'Task patch identity is invalid'
    );
  END IF;
  IF p_task_patch_kind = 'wait'
    AND (p_task_patch_wait_minutes IS NULL OR p_task_patch_wait_minutes <= 0)
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 400, 'code', 'INVALID_TASK_PATCH',
      'error', 'Wait task patch is invalid'
    );
  END IF;

  UPDATE public.focus_sessions AS focus
  SET session_state = p_next_session_state,
      updated_at = p_action_now
  WHERE focus.id = p_focus_session_id
    AND focus.user_id = p_user_id
    AND focus.updated_at = p_expected_updated_at
    AND focus.ended_at IS NULL
  RETURNING focus.updated_at INTO v_updated_at;

  IF NOT FOUND THEN
    v_response := pg_catalog.jsonb_build_object(
      'ok', FALSE, 'status', 409, 'code', 'FOCUS_SESSION_CHANGED',
      'operationId', p_operation_id,
      'error', 'Focus session changed before update'
    );
    INSERT INTO public.widget_focus_action_receipts (
      device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
      payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
      task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
      created_at, expires_at
    ) VALUES (
      p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
      v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind, 'unknown',
      p_task_patch_wait_minutes, NULL, v_response, p_action_now, p_action_now + INTERVAL '30 days'
    );
    RETURN v_response;
  END IF;

  IF p_task_patch_id IS NOT NULL AND p_task_patch_kind IS NOT NULL THEN
    BEGIN
      SELECT task.project_id, task.updated_at
      INTO v_task_project_id, v_task_base_updated_at
      FROM public.tasks AS task
      JOIN public.projects AS project ON project.id = task.project_id
      WHERE task.id = p_task_patch_id
        AND project.owner_id = p_user_id
        AND task.deleted_at IS NULL
        AND task.updated_at IS NOT NULL;

      IF NOT FOUND THEN
        v_response := pg_catalog.jsonb_build_object(
          'ok', FALSE, 'status', 503, 'code', 'TASK_PATCH_OUTCOME_UNKNOWN',
          'operationId', p_operation_id,
          'error', 'Focus action committed but task owner/base lookup was not confirmed'
        );
        INSERT INTO public.widget_focus_action_receipts (
          device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
          payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
          task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
          created_at, expires_at
        ) VALUES (
          p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
          v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind, 'unknown',
          p_task_patch_wait_minutes, NULL, v_response, p_action_now, p_action_now + INTERVAL '30 days'
        );
        RETURN v_response;
      END IF;

      IF p_task_patch_kind = 'complete' THEN
        UPDATE public.tasks AS task
        SET status = 'completed', wait_minutes = NULL, updated_at = p_action_now
        WHERE task.id = p_task_patch_id
          AND task.project_id = v_task_project_id
          AND task.updated_at = v_task_base_updated_at
          AND task.deleted_at IS NULL;
      ELSE
        UPDATE public.tasks AS task
        SET wait_minutes = p_task_patch_wait_minutes, updated_at = p_action_now
        WHERE task.id = p_task_patch_id
          AND task.project_id = v_task_project_id
          AND task.updated_at = v_task_base_updated_at
          AND task.deleted_at IS NULL;
      END IF;

      IF NOT FOUND THEN
        v_response := pg_catalog.jsonb_build_object(
          'ok', FALSE, 'status', 503, 'code', 'TASK_PATCH_OUTCOME_UNKNOWN',
          'operationId', p_operation_id,
          'error', 'Focus action committed but task CAS update was not confirmed'
        );
        INSERT INTO public.widget_focus_action_receipts (
          device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
          payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
          task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
          created_at, expires_at
        ) VALUES (
          p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
          v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind, 'unknown',
          p_task_patch_wait_minutes, v_task_base_updated_at, v_response,
          p_action_now, p_action_now + INTERVAL '30 days'
        );
        RETURN v_response;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_response := pg_catalog.jsonb_build_object(
        'ok', FALSE, 'status', 503, 'code', 'TASK_PATCH_OUTCOME_UNKNOWN',
        'operationId', p_operation_id,
        'error', 'Focus action committed but task patch outcome is unknown'
      );
      INSERT INTO public.widget_focus_action_receipts (
        device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
        payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
        task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
        created_at, expires_at
      ) VALUES (
        p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
        v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind, 'unknown',
        p_task_patch_wait_minutes, v_task_base_updated_at, v_response,
        p_action_now, p_action_now + INTERVAL '30 days'
      );
      RETURN v_response;
    END;
  END IF;

  v_response := pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'action', p_action,
    'taskId', p_action_result->'taskId',
    'mainTaskId', p_action_result->'mainTaskId',
    'comboSelectIds', p_action_result->'comboSelectIds',
    'backupIds', p_action_result->'backupIds',
    'updatedAt', v_updated_at
  );
  IF pg_catalog.jsonb_typeof(p_action_result->'waitEndAt') = 'string' THEN
    v_response := v_response || pg_catalog.jsonb_build_object('waitEndAt', p_action_result->'waitEndAt');
  END IF;

  INSERT INTO public.widget_focus_action_receipts (
    device_id, operation_id, user_id, binding_generation, action, task_id, wait_minutes,
    payload_digest, focus_session_id, task_patch_id, task_patch_kind, status,
    task_patch_wait_minutes, task_patch_base_updated_at, canonical_response,
    created_at, expires_at
  ) VALUES (
    p_device_id, p_operation_id, p_user_id, p_binding_generation, p_action, p_task_id, p_wait_minutes,
    v_payload_digest, p_focus_session_id, p_task_patch_id, p_task_patch_kind,
    'completed', p_task_patch_wait_minutes, v_task_base_updated_at, v_response,
    p_action_now, p_action_now + INTERVAL '30 days'
  );

  RETURN v_response;
END;
$widget_focus_action$;

COMMENT ON FUNCTION public.apply_widget_focus_action(UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER) IS
  'Atomically commits or replays one owner/device/binding-bound Widget Focus action.';

REVOKE ALL ON FUNCTION public.apply_widget_focus_action(UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_widget_focus_action(UUID, UUID, INTEGER, UUID, TEXT, UUID, INTEGER, BOOLEAN, UUID, TIMESTAMPTZ, JSONB, JSONB, TIMESTAMPTZ, UUID, TEXT, INTEGER)
  TO service_role;


CREATE OR REPLACE FUNCTION public.cleanup_widget_focus_action_receipts(
  p_retention INTERVAL DEFAULT INTERVAL '30 days',
  p_batch_size INTEGER DEFAULT 5000
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $cleanup_widget_focus_action_receipts$
DECLARE
  v_deleted INTEGER := 0;
BEGIN
  IF p_retention IS NULL OR p_retention < INTERVAL '1 day' OR p_retention > INTERVAL '365 days' THEN
    RAISE EXCEPTION 'focus receipt retention must be between 1 and 365 days' USING ERRCODE = '22023';
  END IF;
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'focus receipt batch size must be between 1 and 10000' USING ERRCODE = '22023';
  END IF;
  WITH expired AS MATERIALIZED (
    SELECT ctid
    FROM public.widget_focus_action_receipts
    WHERE expires_at <= pg_catalog.clock_timestamp()
    ORDER BY expires_at, operation_id
    FOR UPDATE SKIP LOCKED
    LIMIT p_batch_size
  ), deleted AS (
    DELETE FROM public.widget_focus_action_receipts AS receipts
    WHERE receipts.ctid IN (SELECT ctid FROM expired)
    RETURNING 1
  ) SELECT count(*)::INTEGER INTO v_deleted FROM deleted;
  RETURN v_deleted;
END;
$cleanup_widget_focus_action_receipts$;

REVOKE ALL ON FUNCTION public.cleanup_widget_focus_action_receipts(INTERVAL, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;

DO $widget_focus_action_receipt_cron$
DECLARE
  v_job RECORD;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    FOR v_job IN SELECT jobid FROM cron.job WHERE jobname = 'nanoflow-widget-focus-action-receipt-retention' LOOP
      PERFORM cron.unschedule(v_job.jobid);
    END LOOP;
    PERFORM cron.schedule(
      'nanoflow-widget-focus-action-receipt-retention',
      '45 3 * * *',
      $job$SELECT public.cleanup_widget_focus_action_receipts();$job$
    );
  END IF;
END
$widget_focus_action_receipt_cron$;

CREATE TABLE IF NOT EXISTS public.widget_instances (
  id UUID PRIMARY KEY,
  device_id UUID NOT NULL REFERENCES public.widget_devices(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('android-widget')),
  host_instance_id TEXT NOT NULL,
  size_bucket TEXT NOT NULL,
  config_scope TEXT NOT NULL DEFAULT 'global-summary' CHECK (config_scope IN ('global-summary')),
  privacy_mode TEXT NOT NULL DEFAULT 'minimal' CHECK (privacy_mode IN ('minimal')),
  binding_generation INTEGER NOT NULL DEFAULT 1 CHECK (binding_generation >= 1),
  installed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  uninstalled_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (device_id, host_instance_id)
);

CREATE INDEX IF NOT EXISTS idx_widget_instances_active_owner_platform
  ON public.widget_instances (user_id, platform)
  INCLUDE (device_id, binding_generation)
  WHERE uninstalled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_widget_instances_user_id
  ON public.widget_instances USING btree (user_id);

DROP TRIGGER IF EXISTS trg_widget_instances_updated_at ON public.widget_instances;
CREATE TRIGGER trg_widget_instances_updated_at
  BEFORE UPDATE ON public.widget_instances
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.widget_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_instances FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.widget_request_rate_limits (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('device', 'user', 'ip')),
  scope_key TEXT NOT NULL,
  call_count INTEGER NOT NULL DEFAULT 0 CHECK (call_count >= 0),
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  blocked_until TIMESTAMPTZ NULL,
  last_decision TEXT NOT NULL DEFAULT 'allow' CHECK (last_decision IN ('allow', 'deny')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope_type, scope_key)
);

DROP TRIGGER IF EXISTS trg_widget_request_rate_limits_updated_at ON public.widget_request_rate_limits;
CREATE TRIGGER trg_widget_request_rate_limits_updated_at
  BEFORE UPDATE ON public.widget_request_rate_limits
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.widget_request_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_request_rate_limits FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.widget_notify_events (
  webhook_id TEXT PRIMARY KEY,
  user_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  source_table TEXT NOT NULL CHECK (source_table IN ('focus_sessions', 'black_box_entries', 'tasks', 'projects')),
  event_type TEXT NOT NULL CHECK (event_type IN ('INSERT', 'UPDATE', 'DELETE')),
  summary_cursor TEXT NULL,
  last_status TEXT NOT NULL DEFAULT 'processing',
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_widget_notify_events_user_processed
  ON public.widget_notify_events (user_id, processed_at DESC);

DROP TRIGGER IF EXISTS trg_widget_notify_events_updated_at ON public.widget_notify_events;
CREATE TRIGGER trg_widget_notify_events_updated_at
  BEFORE UPDATE ON public.widget_notify_events
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.widget_notify_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_notify_events FORCE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.widget_notify_throttle (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  last_notified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_summary_version TEXT NULL,
  last_event_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_widget_notify_throttle_updated_at ON public.widget_notify_throttle;
CREATE TRIGGER trg_widget_notify_throttle_updated_at
  BEFORE UPDATE ON public.widget_notify_throttle
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.widget_notify_throttle ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_notify_throttle FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.consume_widget_rate_limit(
  p_scope_type TEXT,
  p_scope_key TEXT,
  p_max_calls INTEGER,
  p_window_seconds INTEGER DEFAULT 60,
  p_block_seconds INTEGER DEFAULT 300
)
RETURNS TABLE (
  allowed BOOLEAN,
  retry_after_seconds INTEGER,
  remaining_calls INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_record public.widget_request_rate_limits%ROWTYPE;
  v_now TIMESTAMPTZ := NOW();
  v_next_count INTEGER;
  v_retry_after INTEGER := 0;
BEGIN
  IF p_scope_type NOT IN ('device', 'user', 'ip') THEN
    RAISE EXCEPTION 'Invalid widget rate limit scope';
  END IF;
  IF COALESCE(length(trim(p_scope_key)), 0) = 0 THEN
    RAISE EXCEPTION 'Invalid widget rate limit scope key';
  END IF;
  IF p_max_calls < 1 THEN
    RAISE EXCEPTION 'Invalid widget rate limit max calls';
  END IF;

  INSERT INTO public.widget_request_rate_limits (
    scope_type,
    scope_key,
    call_count,
    window_start,
    blocked_until,
    last_decision,
    created_at,
    updated_at
  )
  VALUES (
    p_scope_type,
    p_scope_key,
    0,
    v_now,
    NULL,
    'allow',
    v_now,
    v_now
  )
  ON CONFLICT (scope_type, scope_key) DO NOTHING;

  SELECT *
  INTO v_record
  FROM public.widget_request_rate_limits
  WHERE scope_type = p_scope_type
    AND scope_key = p_scope_key
  FOR UPDATE;

  IF v_record.blocked_until IS NOT NULL AND v_record.blocked_until > v_now THEN
    v_retry_after := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_record.blocked_until - v_now)))::INTEGER);
    UPDATE public.widget_request_rate_limits
    SET last_decision = 'deny', updated_at = v_now
    WHERE scope_type = p_scope_type AND scope_key = p_scope_key;
    RETURN QUERY SELECT FALSE, v_retry_after, 0;
    RETURN;
  END IF;

  IF v_record.window_start <= v_now - make_interval(secs => GREATEST(p_window_seconds, 1)) THEN
    v_next_count := 1;
    UPDATE public.widget_request_rate_limits
    SET call_count = v_next_count,
        window_start = v_now,
        blocked_until = NULL,
        last_decision = 'allow',
        updated_at = v_now
    WHERE scope_type = p_scope_type AND scope_key = p_scope_key;
    RETURN QUERY SELECT TRUE, 0, GREATEST(p_max_calls - v_next_count, 0);
    RETURN;
  END IF;

  v_next_count := v_record.call_count + 1;
  IF v_next_count > p_max_calls THEN
    UPDATE public.widget_request_rate_limits
    SET call_count = v_next_count,
        blocked_until = v_now + make_interval(secs => GREATEST(p_block_seconds, 1)),
        last_decision = 'deny',
        updated_at = v_now
    WHERE scope_type = p_scope_type AND scope_key = p_scope_key;
    RETURN QUERY SELECT FALSE, GREATEST(p_block_seconds, 1), 0;
    RETURN;
  END IF;

  UPDATE public.widget_request_rate_limits
  SET call_count = v_next_count,
      last_decision = 'allow',
      updated_at = v_now
  WHERE scope_type = p_scope_type AND scope_key = p_scope_key;

  RETURN QUERY SELECT TRUE, 0, GREATEST(p_max_calls - v_next_count, 0);
END;
$$;

REVOKE ALL ON TABLE public.widget_devices FROM anon, authenticated;
REVOKE ALL ON TABLE public.widget_instances FROM anon, authenticated;
REVOKE ALL ON TABLE public.widget_request_rate_limits FROM anon, authenticated;
REVOKE ALL ON TABLE public.widget_notify_events FROM anon, authenticated;
REVOKE ALL ON TABLE public.widget_notify_throttle FROM anon, authenticated;
GRANT ALL ON TABLE public.widget_devices TO service_role;
GRANT ALL ON TABLE public.widget_instances TO service_role;
GRANT ALL ON TABLE public.widget_request_rate_limits TO service_role;
GRANT ALL ON TABLE public.widget_notify_events TO service_role;
GRANT ALL ON TABLE public.widget_notify_throttle TO service_role;

REVOKE ALL ON FUNCTION public.consume_widget_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_widget_rate_limit(TEXT, TEXT, INTEGER, INTEGER, INTEGER)
  TO service_role;

INSERT INTO public.app_config (key, value, description)
VALUES (
  'widget_capabilities',
  jsonb_build_object(
    'widgetEnabled', true,
    'installAllowed', true,
    'refreshAllowed', true,
    'pushAllowed', false,
    'reason', NULL,
    'rules', jsonb_build_array()
  ),
  'Widget backend capability gates and kill switch defaults'
)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.app_config (key, value, description)
VALUES (
  'widget_limits',
  jsonb_build_object(
    'registerUserPerMinute', 10,
    'registerIpPerMinute', 20,
    'summaryDevicePerMinute', 30,
    'summaryUserPerMinute', 60,
    'summaryIpPerMinute', 120,
    'notifyUserPerMinute', 120,
    'notifyIpPerMinute', 600,
    'blockSeconds', 300,
    'tokenTtlDays', 30,
    'freshThresholdMinutes', 5,
    'agingThresholdMinutes', 60
  ),
  'Widget backend rate limits and freshness thresholds'
)
ON CONFLICT (key) DO NOTHING;

-- ============================================================
-- [MIGRATION] 20260413102000_widget_notify_webhook_hmac.sql
-- Widget notify direct webhook wiring via pg_net + Vault-backed HMAC headers.
-- ============================================================

CREATE OR REPLACE FUNCTION public.invoke_widget_notify_webhook()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, vault, extensions
AS $$
DECLARE
  v_base_url TEXT;
  v_secret TEXT;
  v_timestamp TEXT;
  v_event_id TEXT;
  v_payload JSONB;
  v_signature TEXT;
BEGIN
  v_base_url := public.get_vault_secret('widget_notify_base_url');
  v_secret := public.get_vault_secret('widget_notify_webhook_secret');

  IF COALESCE(trim(v_base_url), '') = '' OR COALESCE(trim(v_secret), '') = '' THEN
    RAISE LOG 'widget-notify webhook secrets are missing; skip enqueue';
    RETURN NULL;
  END IF;

  v_timestamp := floor(extract(epoch FROM clock_timestamp()))::bigint::text;
  v_event_id := gen_random_uuid()::text;
  v_payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
    'old_record', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END
  );

  v_signature := encode(
    hmac(
      convert_to(v_timestamp || '.' || v_payload::text, 'utf8'),
      convert_to(v_secret, 'utf8'),
      'sha256'
    ),
    'hex'
  );

  PERFORM net.http_post(
    url := rtrim(v_base_url, '/') || '/functions/v1/widget-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-widget-webhook-event-id', v_event_id,
      'x-widget-webhook-timestamp', v_timestamp,
      'x-widget-webhook-signature', v_signature
    ),
    body := v_payload
  );

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'widget-notify webhook enqueue failed: %', SQLERRM;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_widget_notify_webhook() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS widget_notify_focus_session_change ON public.focus_sessions;
CREATE TRIGGER widget_notify_focus_session_change
  AFTER INSERT OR UPDATE OR DELETE ON public.focus_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.invoke_widget_notify_webhook();

DROP TRIGGER IF EXISTS widget_notify_black_box_change ON public.black_box_entries;
CREATE TRIGGER widget_notify_black_box_change
  AFTER INSERT OR UPDATE OR DELETE ON public.black_box_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.invoke_widget_notify_webhook();

DROP TRIGGER IF EXISTS widget_notify_task_change ON public.tasks;
CREATE TRIGGER widget_notify_task_change
  AFTER INSERT OR UPDATE OR DELETE ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.invoke_widget_notify_webhook();

DROP TRIGGER IF EXISTS widget_notify_project_change ON public.projects;
CREATE TRIGGER widget_notify_project_change
  AFTER INSERT OR UPDATE OR DELETE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION public.invoke_widget_notify_webhook();

-- ============================================================
-- [MIGRATION] 20260413113000_widget_notify_hmac_replay_fix.sql
-- Bind event_id into HMAC and tighten SECURITY DEFINER search_path.
-- ============================================================

CREATE OR REPLACE FUNCTION public.invoke_widget_notify_webhook()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, vault, extensions
AS $$
DECLARE
  v_base_url TEXT;
  v_secret TEXT;
  v_timestamp TEXT;
  v_event_id TEXT;
  v_payload JSONB;
  v_signature TEXT;
BEGIN
  v_base_url := public.get_vault_secret('widget_notify_base_url');
  v_secret := public.get_vault_secret('widget_notify_webhook_secret');

  IF COALESCE(trim(v_base_url), '') = '' OR COALESCE(trim(v_secret), '') = '' THEN
    RAISE LOG 'widget-notify webhook secrets are missing; skip enqueue';
    RETURN NULL;
  END IF;

  v_timestamp := floor(extract(epoch FROM clock_timestamp()))::bigint::text;
  v_event_id := extensions.gen_random_uuid()::text;
  v_payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
    'old_record', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END
  );

  v_signature := encode(
    extensions.hmac(
      convert_to(v_event_id || '.' || v_timestamp || '.' || v_payload::text, 'utf8'),
      convert_to(v_secret, 'utf8'),
      'sha256'
    ),
    'hex'
  );

  PERFORM net.http_post(
    url := rtrim(v_base_url, '/') || '/functions/v1/widget-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-widget-webhook-event-id', v_event_id,
      'x-widget-webhook-timestamp', v_timestamp,
      'x-widget-webhook-signature', v_signature
    ),
    body := v_payload
  );

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'widget-notify webhook enqueue failed: %', SQLERRM;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_widget_notify_webhook() FROM PUBLIC, anon, authenticated;

-- ============================================================
-- [MIGRATION] 20260413120000_widget_notify_secret_normalization.sql
-- Normalize webhook secret before signing to match Edge verification semantics.
-- ============================================================

CREATE OR REPLACE FUNCTION public.invoke_widget_notify_webhook()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, vault, extensions
AS $$
DECLARE
  v_base_url TEXT;
  v_secret TEXT;
  v_timestamp TEXT;
  v_event_id TEXT;
  v_payload JSONB;
  v_signature TEXT;
BEGIN
  v_base_url := public.get_vault_secret('widget_notify_base_url');
  v_secret := regexp_replace(trim(public.get_vault_secret('widget_notify_webhook_secret')), '^v1,whsec_', '');

  IF COALESCE(trim(v_base_url), '') = '' OR COALESCE(v_secret, '') = '' THEN
    RAISE LOG 'widget-notify webhook secrets are missing; skip enqueue';
    RETURN NULL;
  END IF;

  v_timestamp := floor(extract(epoch FROM clock_timestamp()))::bigint::text;
  v_event_id := extensions.gen_random_uuid()::text;
  v_payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
    'old_record', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END
  );

  v_signature := encode(
    extensions.hmac(
      convert_to(v_event_id || '.' || v_timestamp || '.' || v_payload::text, 'utf8'),
      convert_to(v_secret, 'utf8'),
      'sha256'
    ),
    'hex'
  );

  PERFORM net.http_post(
    url := rtrim(v_base_url, '/') || '/functions/v1/widget-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-widget-webhook-event-id', v_event_id,
      'x-widget-webhook-timestamp', v_timestamp,
      'x-widget-webhook-signature', v_signature
    ),
    body := v_payload
  );

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'widget-notify webhook enqueue failed: %', SQLERRM;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_widget_notify_webhook() FROM PUBLIC, anon, authenticated;

-- ============================================================
-- [MIGRATION] 20260413121000_widget_notify_limits_backfill.sql
-- Backfill notify-specific rate limits into app_config for existing projects.
-- ============================================================

INSERT INTO public.app_config (key, value, description)
VALUES (
  'widget_limits',
  jsonb_build_object(
    'registerUserPerMinute', 10,
    'registerIpPerMinute', 20,
    'summaryDevicePerMinute', 30,
    'summaryUserPerMinute', 60,
    'summaryIpPerMinute', 120,
    'notifyUserPerMinute', 120,
    'notifyIpPerMinute', 600,
    'blockSeconds', 300,
    'tokenTtlDays', 30,
    'freshThresholdMinutes', 5,
    'agingThresholdMinutes', 60
  ),
  'Widget backend rate limits and freshness thresholds'
)
ON CONFLICT (key) DO UPDATE
SET value = COALESCE(public.app_config.value, '{}'::jsonb) || jsonb_build_object(
      'notifyUserPerMinute', COALESCE((public.app_config.value ->> 'notifyUserPerMinute')::INTEGER, 120),
      'notifyIpPerMinute', COALESCE((public.app_config.value ->> 'notifyIpPerMinute')::INTEGER, 600)
    ),
    description = EXCLUDED.description,
    updated_at = NOW();

-- ============================================================
-- FINAL CONVERGENCE: 20260421054415 widget notify webhook timeout and payload parity
-- ============================================================

-- PL/pgSQL 在 CASE 表达式里对 NEW 的所有分支都做字段绑定，即使分支不匹配也会因
-- "record NEW has no field user_id" 而失败（tasks 表的 NEW 没有 user_id）。
-- 改为 IF/ELSIF 按表分发，只有命中分支才绑定字段，避免跨表字段引用失败。
CREATE OR REPLACE FUNCTION public.invoke_widget_notify_webhook()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'vault', 'extensions'
AS $function$
DECLARE
  v_base_url TEXT;
  v_secret TEXT;
  v_timestamp TEXT;
  v_event_id TEXT;
  v_payload JSONB;
  v_signature TEXT;
  v_new_record JSONB := NULL;
  v_old_record JSONB := NULL;
BEGIN
  v_base_url := public.get_vault_secret('widget_notify_base_url');
  v_secret := regexp_replace(trim(public.get_vault_secret('widget_notify_webhook_secret')), '^v1,whsec_', '');

  IF COALESCE(trim(v_base_url), '') = '' OR COALESCE(v_secret, '') = '' THEN
    RAISE LOG 'widget-notify webhook secrets are missing; skip enqueue';
    RETURN NULL;
  END IF;

  v_timestamp := floor(extract(epoch FROM clock_timestamp()))::bigint::text;
  v_event_id := extensions.gen_random_uuid()::text;

  -- 按表分发构造最小化 record / old_record，避免 to_jsonb(NEW) 把 session_state 等
  -- 大字段夹带进去（曾导致 pg_net 5s 超时丢事件）。
  IF TG_TABLE_NAME = 'focus_sessions' THEN
    IF TG_OP <> 'DELETE' THEN
      v_new_record := jsonb_build_object(
        'id', NEW.id,
        'user_id', NEW.user_id,
        'started_at', NEW.started_at,
        'ended_at', NEW.ended_at,
        'updated_at', NEW.updated_at
      );
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_old_record := jsonb_build_object(
        'id', OLD.id,
        'user_id', OLD.user_id,
        'started_at', OLD.started_at,
        'ended_at', OLD.ended_at,
        'updated_at', OLD.updated_at
      );
    END IF;
  ELSIF TG_TABLE_NAME = 'black_box_entries' THEN
    IF TG_OP <> 'DELETE' THEN
      v_new_record := jsonb_build_object(
        'id', NEW.id,
        'user_id', NEW.user_id,
        'updated_at', NEW.updated_at,
        'created_at', NEW.created_at
      );
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_old_record := jsonb_build_object(
        'id', OLD.id,
        'user_id', OLD.user_id,
        'updated_at', OLD.updated_at,
        'created_at', OLD.created_at
      );
    END IF;
  ELSIF TG_TABLE_NAME = 'tasks' THEN
    IF TG_OP <> 'DELETE' THEN
      v_new_record := jsonb_build_object(
        'id', NEW.id,
        'project_id', NEW.project_id,
        'updated_at', NEW.updated_at,
        'deleted_at', NEW.deleted_at,
        'created_at', NEW.created_at
      );
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_old_record := jsonb_build_object(
        'id', OLD.id,
        'project_id', OLD.project_id,
        'updated_at', OLD.updated_at,
        'deleted_at', OLD.deleted_at,
        'created_at', OLD.created_at
      );
    END IF;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    IF TG_OP <> 'DELETE' THEN
      v_new_record := jsonb_build_object(
        'id', NEW.id,
        'owner_id', NEW.owner_id,
        'updated_at', NEW.updated_at,
        'deleted_at', NEW.deleted_at
      );
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_old_record := jsonb_build_object(
        'id', OLD.id,
        'owner_id', OLD.owner_id,
        'updated_at', OLD.updated_at,
        'deleted_at', OLD.deleted_at
      );
    END IF;
  ELSE
    -- 兜底：未识别的表使用全量 to_jsonb（不会走到这里，因为触发器只绑定上述四张表）。
    IF TG_OP <> 'DELETE' THEN v_new_record := to_jsonb(NEW); END IF;
    IF TG_OP <> 'INSERT' THEN v_old_record := to_jsonb(OLD); END IF;
  END IF;

  v_payload := jsonb_build_object(
    'type', TG_OP,
    'table', TG_TABLE_NAME,
    'schema', TG_TABLE_SCHEMA,
    'record', v_new_record,
    'old_record', v_old_record
  );

  v_signature := encode(
    extensions.hmac(
      convert_to(v_event_id || '.' || v_timestamp || '.' || v_payload::text, 'utf8'),
      convert_to(v_secret, 'utf8'),
      'sha256'
    ),
    'hex'
  );

  PERFORM net.http_post(
    url := rtrim(v_base_url, '/') || '/functions/v1/widget-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-widget-webhook-event-id', v_event_id,
      'x-widget-webhook-timestamp', v_timestamp,
      'x-widget-webhook-signature', v_signature
    ),
    body := v_payload,
    timeout_milliseconds := 30000
  );

  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'widget-notify webhook enqueue failed: %', SQLERRM;
  RETURN NULL;
END;
$function$;;

-- ============================================================
-- Sync protocol / disaster-recovery final-state overlay (2026-06-06)
-- 使一次性初始化脚本包含迁移链最终同步 RPC 支撑对象。
-- ============================================================

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE TABLE IF NOT EXISTS public.sync_operation_log (
  operation_id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  status TEXT NOT NULL,
  reject_reason TEXT,
  protocol_version INTEGER,
  deployment_epoch BIGINT,
  deployment_target TEXT,
  client_git_sha TEXT,
  client_origin TEXT,
  result_payload JSONB,
  payload_digest TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT sync_operation_log_status_check
    CHECK (status IN (
      'applied',
      'idempotent-replay',
      'remote-newer',
      'deleted-remote-newer',
      'client-version-rejected',
      'tombstoned',
      'unauthorized',
      'quarantined'
    ))
);

ALTER TABLE public.sync_operation_log
  ADD COLUMN IF NOT EXISTS deployment_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS deployment_target TEXT,
  ADD COLUMN IF NOT EXISTS payload_digest TEXT,
  ADD COLUMN IF NOT EXISTS result_payload JSONB;

ALTER TABLE public.sync_operation_log
  DROP CONSTRAINT IF EXISTS sync_operation_log_status_check;

ALTER TABLE public.sync_operation_log
  ADD CONSTRAINT sync_operation_log_status_check
    CHECK (status IN (
      'applied',
      'idempotent-replay',
      'remote-newer',
      'deleted-remote-newer',
      'client-version-rejected',
      'tombstoned',
      'unauthorized',
      'quarantined'
    ));

CREATE INDEX IF NOT EXISTS idx_sync_operation_log_user_created
  ON public.sync_operation_log (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sync_operation_log_entity
  ON public.sync_operation_log (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_sync_operation_log_status_created
  ON public.sync_operation_log (entity_type, status, created_at DESC);

CREATE OR REPLACE FUNCTION public.sync_operation_log_fill_payload_digest()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_payload_digest TEXT;
BEGIN
  v_payload_digest := NULLIF(current_setting('app.payload_digest', true), '');

  IF NEW.payload_digest IS NULL AND v_payload_digest IS NOT NULL THEN
    NEW.payload_digest := v_payload_digest;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS sync_operation_log_fill_payload_digest ON public.sync_operation_log;
CREATE TRIGGER sync_operation_log_fill_payload_digest
  BEFORE INSERT ON public.sync_operation_log
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_operation_log_fill_payload_digest();

REVOKE ALL ON FUNCTION public.sync_operation_log_fill_payload_digest() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_operation_log_fill_payload_digest() TO service_role;

ALTER TABLE public.sync_operation_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sync_operation_log_owner_select ON public.sync_operation_log;
CREATE POLICY sync_operation_log_owner_select
  ON public.sync_operation_log
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

REVOKE ALL ON public.sync_operation_log FROM PUBLIC, anon;
GRANT SELECT ON public.sync_operation_log TO authenticated;
GRANT ALL ON public.sync_operation_log TO service_role;

CREATE TABLE IF NOT EXISTS public.sync_protocol_state (
  scope TEXT PRIMARY KEY,
  min_protocol_version INTEGER NOT NULL DEFAULT 1,
  deployment_epoch BIGINT NOT NULL DEFAULT 0,
  reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.sync_protocol_state (scope, min_protocol_version, deployment_epoch, reason)
VALUES ('global', 1, 0, 'initial')
ON CONFLICT (scope) DO NOTHING;

ALTER TABLE public.sync_protocol_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sync_protocol_state_authenticated_read ON public.sync_protocol_state;
CREATE POLICY sync_protocol_state_authenticated_read
  ON public.sync_protocol_state
  FOR SELECT
  TO authenticated
  USING (true);

REVOKE ALL ON public.sync_protocol_state FROM PUBLIC, anon;
GRANT SELECT ON public.sync_protocol_state TO authenticated;
GRANT ALL ON public.sync_protocol_state TO service_role;

CREATE TABLE IF NOT EXISTS public.data_safety_flags (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT data_safety_flags_sync_mode_chk CHECK (
    key <> 'sync_mode'
    OR value IN ('normal', 'audit_only', 'read_only', 'quarantine')
  )
);

CREATE TABLE IF NOT EXISTS public.data_safety_flag_audit (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  flag_key   TEXT NOT NULL,
  old_value  TEXT,
  new_value  TEXT NOT NULL,
  changed_by UUID,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.data_safety_flags(key, value)
VALUES ('sync_mode', 'normal')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE public.data_safety_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_safety_flags FORCE ROW LEVEL SECURITY;
ALTER TABLE public.data_safety_flag_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_safety_flag_audit FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.data_safety_flags FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.data_safety_flag_audit FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.data_safety_flags TO service_role;
GRANT ALL ON public.data_safety_flag_audit TO service_role;

DROP POLICY IF EXISTS data_safety_flags_service_all ON public.data_safety_flags;
CREATE POLICY data_safety_flags_service_all
  ON public.data_safety_flags
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS data_safety_flag_audit_service_all ON public.data_safety_flag_audit;
CREATE POLICY data_safety_flag_audit_service_all
  ON public.data_safety_flag_audit
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.set_data_safety_flag(p_key TEXT, p_value TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old_value TEXT;
BEGIN
  IF p_key <> 'sync_mode' THEN
    RAISE EXCEPTION 'unsupported data safety flag: %', p_key;
  END IF;

  IF p_value NOT IN ('normal', 'audit_only', 'read_only', 'quarantine') THEN
    RAISE EXCEPTION 'invalid sync_mode value: %', p_value;
  END IF;

  SELECT value INTO v_old_value
  FROM public.data_safety_flags
  WHERE key = p_key
  FOR UPDATE;

  INSERT INTO public.data_safety_flags(key, value, updated_by, updated_at)
  VALUES (p_key, p_value, auth.uid(), now())
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        updated_by = EXCLUDED.updated_by,
        updated_at = now();

  INSERT INTO public.data_safety_flag_audit(flag_key, old_value, new_value, changed_by, changed_at)
  VALUES (p_key, v_old_value, p_value, auth.uid(), now());
END;
$$;

REVOKE ALL ON FUNCTION public.set_data_safety_flag(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_data_safety_flag(TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.enforce_data_safety_freeze()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sync_mode TEXT;
  v_bypass BOOLEAN := COALESCE(NULLIF(current_setting('app.data_safety_bypass', true), '')::BOOLEAN, false);
BEGIN
  SELECT value INTO v_sync_mode
  FROM public.data_safety_flags
  WHERE key = 'sync_mode';

  IF COALESCE(v_sync_mode, 'normal') IN ('read_only', 'quarantine') AND NOT v_bypass THEN
    RAISE EXCEPTION 'data_safety_write_blocked: %', v_sync_mode;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_data_safety_freeze() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_data_safety_freeze_tasks ON public.tasks;
CREATE TRIGGER trg_data_safety_freeze_tasks
  BEFORE INSERT OR UPDATE OR DELETE ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_data_safety_freeze();

DROP TRIGGER IF EXISTS trg_data_safety_freeze_connections ON public.connections;
CREATE TRIGGER trg_data_safety_freeze_connections
  BEFORE INSERT OR UPDATE OR DELETE ON public.connections
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_data_safety_freeze();

DROP TRIGGER IF EXISTS trg_data_safety_freeze_projects ON public.projects;
CREATE TRIGGER trg_data_safety_freeze_projects
  BEFORE INSERT OR UPDATE OR DELETE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_data_safety_freeze();

DROP TRIGGER IF EXISTS trg_data_safety_freeze_black_box_entries ON public.black_box_entries;
CREATE TRIGGER trg_data_safety_freeze_black_box_entries
  BEFORE INSERT OR UPDATE OR DELETE ON public.black_box_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_data_safety_freeze();

CREATE TABLE IF NOT EXISTS public.sync_trusted_client_deployments (
  client_git_sha   TEXT PRIMARY KEY,
  deployment_epoch BIGINT NOT NULL,
  deployment_target TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at       TIMESTAMPTZ
);

ALTER TABLE public.sync_trusted_client_deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_trusted_client_deployments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.sync_trusted_client_deployments FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sync_trusted_client_deployments TO service_role;

DROP POLICY IF EXISTS sync_trusted_client_deployments_service_all ON public.sync_trusted_client_deployments;
CREATE POLICY sync_trusted_client_deployments_service_all
  ON public.sync_trusted_client_deployments
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE TABLE IF NOT EXISTS public.sync_write_quarantine (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation_id    UUID NOT NULL,
  user_id         UUID,
  entity_type     TEXT NOT NULL,
  entity_id       UUID,
  client_git_sha  TEXT,
  client_origin   TEXT,
  reason          TEXT NOT NULL,
  payload         JSONB NOT NULL,
  payload_digest  TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '30 days'),
  reviewed_at     TIMESTAMPTZ,
  reviewed_by     UUID,
  review_decision TEXT CHECK (review_decision IS NULL OR review_decision IN ('replay', 'discard', 'escalate')),
  CONSTRAINT sync_write_quarantine_operation_uniq UNIQUE (operation_id),
  CONSTRAINT sync_write_quarantine_digest_uniq UNIQUE (payload_digest)
);

CREATE INDEX IF NOT EXISTS idx_sync_write_quarantine_expired_cursor
  ON public.sync_write_quarantine (expires_at, id)
  WHERE reviewed_at IS NULL;

ALTER TABLE public.sync_write_quarantine ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_write_quarantine FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.sync_write_quarantine FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.sync_write_quarantine TO service_role;

DROP POLICY IF EXISTS sync_write_quarantine_service_all ON public.sync_write_quarantine;
CREATE POLICY sync_write_quarantine_service_all
  ON public.sync_write_quarantine
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.sync_canonical_payload_digest(p_payload JSONB)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT encode(
    extensions.digest(
      (COALESCE(p_payload, '{}'::JSONB) - 'operation_id' - 'operationId')::TEXT,
      'sha256'
    ),
    'hex'
  );
$$;

REVOKE ALL ON FUNCTION public.sync_canonical_payload_digest(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_canonical_payload_digest(JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.record_sync_write_quarantine(
  p_operation_id UUID,
  p_user_id UUID,
  p_entity_type TEXT,
  p_entity_id UUID,
  p_client_git_sha TEXT,
  p_client_origin TEXT,
  p_reason TEXT,
  p_payload JSONB
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_digest TEXT := public.sync_canonical_payload_digest(p_payload);
  v_id BIGINT;
BEGIN
  INSERT INTO public.sync_write_quarantine(
    operation_id, user_id, entity_type, entity_id,
    client_git_sha, client_origin, reason, payload, payload_digest
  )
  VALUES (
    p_operation_id, p_user_id, p_entity_type, p_entity_id,
    p_client_git_sha, p_client_origin, p_reason, p_payload, v_digest
  )
  ON CONFLICT (operation_id) DO UPDATE
    SET operation_id = EXCLUDED.operation_id
  RETURNING id INTO v_id;

  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  SELECT id INTO v_id
  FROM public.sync_write_quarantine
  WHERE operation_id = p_operation_id OR payload_digest = v_digest
  ORDER BY id ASC
  LIMIT 1;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_sync_write_quarantine(UUID, UUID, TEXT, UUID, TEXT, TEXT, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_sync_write_quarantine(UUID, UUID, TEXT, UUID, TEXT, TEXT, TEXT, JSONB)
  TO service_role;

CREATE OR REPLACE FUNCTION public.purge_expired_sync_write_quarantine()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted INTEGER := 0;
BEGIN
  WITH candidates AS MATERIALIZED (
    SELECT quarantine.id
    FROM public.sync_write_quarantine AS quarantine
    WHERE quarantine.expires_at < now()
      AND quarantine.reviewed_at IS NULL
    ORDER BY quarantine.expires_at ASC, quarantine.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF quarantine SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.sync_write_quarantine AS quarantine
    USING candidates
    WHERE quarantine.id = candidates.id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.purge_expired_sync_write_quarantine()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.purge_expired_sync_write_quarantine() TO service_role;

CREATE TABLE IF NOT EXISTS public.task_change_audit (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id         UUID NOT NULL,
  project_id      UUID,
  owner_id        UUID,
  op              TEXT NOT NULL,
  changed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  old_stage       INTEGER,
  old_parent_id   UUID,
  old_content     TEXT,
  old_title       TEXT,
  old_updated_at  TIMESTAMPTZ,
  old_deleted_at  TIMESTAMPTZ,
  old_record      JSONB NOT NULL
);

ALTER TABLE public.task_change_audit
  ADD COLUMN IF NOT EXISTS new_stage INTEGER,
  ADD COLUMN IF NOT EXISTS new_parent_id UUID,
  ADD COLUMN IF NOT EXISTS new_content TEXT,
  ADD COLUMN IF NOT EXISTS new_title TEXT,
  ADD COLUMN IF NOT EXISTS new_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS new_deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS operation_id UUID,
  ADD COLUMN IF NOT EXISTS client_git_sha TEXT,
  ADD COLUMN IF NOT EXISTS client_origin TEXT,
  ADD COLUMN IF NOT EXISTS deployment_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS payload_digest TEXT,
  ADD COLUMN IF NOT EXISTS origin_unverified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS suspicious BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS suspicious_reason TEXT;

CREATE INDEX IF NOT EXISTS task_change_audit_task_idx
  ON public.task_change_audit (task_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS task_change_audit_project_idx
  ON public.task_change_audit (project_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS task_change_audit_owner_idx
  ON public.task_change_audit (owner_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS task_change_audit_operation_idx
  ON public.task_change_audit (operation_id)
  WHERE operation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_change_audit_suspicious_idx
  ON public.task_change_audit (owner_id, changed_at DESC)
  WHERE suspicious;
CREATE INDEX IF NOT EXISTS idx_task_change_audit_archive_cursor
  ON public.task_change_audit (changed_at, id);

ALTER TABLE public.task_change_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_change_audit FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS task_change_audit_owner_select ON public.task_change_audit;
CREATE POLICY task_change_audit_owner_select
  ON public.task_change_audit
  FOR SELECT
  TO authenticated
  USING (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS task_change_audit_service_all ON public.task_change_audit;
CREATE POLICY task_change_audit_service_all
  ON public.task_change_audit
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON public.task_change_audit FROM PUBLIC, anon;
GRANT SELECT ON public.task_change_audit TO authenticated;
GRANT ALL ON public.task_change_audit TO service_role;

CREATE OR REPLACE FUNCTION public.capture_task_change_audit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner UUID;
  v_operation_id UUID;
  v_client_git_sha TEXT;
  v_client_origin TEXT;
  v_deployment_epoch BIGINT;
  v_payload_digest TEXT;
  v_origin_unverified BOOLEAN := true;
  v_suspicious BOOLEAN := false;
  v_suspicious_reason TEXT;
  v_epoch_text TEXT;
BEGIN
  SELECT p.owner_id INTO v_owner FROM public.projects p WHERE p.id = OLD.project_id;

  v_operation_id := NULLIF(current_setting('app.operation_id', true), '')::UUID;
  v_client_git_sha := NULLIF(current_setting('app.client_git_sha', true), '');
  v_client_origin := NULLIF(current_setting('app.client_origin', true), '');
  v_payload_digest := NULLIF(current_setting('app.payload_digest', true), '');
  v_origin_unverified := COALESCE(NULLIF(current_setting('app.origin_unverified', true), '')::BOOLEAN, true);
  v_epoch_text := NULLIF(current_setting('app.deployment_epoch', true), '');
  IF v_epoch_text ~ '^[0-9]+$' THEN
    v_deployment_epoch := v_epoch_text::BIGINT;
  END IF;

  IF v_operation_id IS NULL
    OR v_client_git_sha IS NULL
    OR v_client_origin IS NULL
    OR v_payload_digest IS NULL
  THEN
    v_origin_unverified := true;
  END IF;

  IF TG_OP = 'DELETE' THEN
    INSERT INTO public.task_change_audit (
      task_id, project_id, owner_id, op, old_stage, old_parent_id,
      old_content, old_title, old_updated_at, old_deleted_at, old_record,
      operation_id, client_git_sha, client_origin, deployment_epoch,
      payload_digest, origin_unverified, suspicious, suspicious_reason
    )
    VALUES (
      OLD.id, OLD.project_id, v_owner, TG_OP, OLD.stage, OLD.parent_id,
      OLD.content, OLD.title, OLD.updated_at, OLD.deleted_at, to_jsonb(OLD),
      v_operation_id, v_client_git_sha, v_client_origin, v_deployment_epoch,
      v_payload_digest, v_origin_unverified, false, NULL
    );
    RETURN OLD;
  END IF;

  IF OLD.stage IS NOT NULL
    AND NEW.stage IS NULL
    AND COALESCE(NEW.content, '') = COALESCE(NEW.title, '')
  THEN
    v_suspicious := true;
    v_suspicious_reason := 'structure_degrade_content_equals_title';
  END IF;

  INSERT INTO public.task_change_audit (
    task_id, project_id, owner_id, op, old_stage, old_parent_id,
    old_content, old_title, old_updated_at, old_deleted_at, old_record,
    new_stage, new_parent_id, new_content, new_title, new_updated_at, new_deleted_at,
    operation_id, client_git_sha, client_origin, deployment_epoch,
    payload_digest, origin_unverified, suspicious, suspicious_reason
  )
  VALUES (
    OLD.id, OLD.project_id, v_owner, TG_OP, OLD.stage, OLD.parent_id,
    OLD.content, OLD.title, OLD.updated_at, OLD.deleted_at, to_jsonb(OLD),
    NEW.stage, NEW.parent_id, NEW.content, NEW.title, NEW.updated_at, NEW.deleted_at,
    v_operation_id, v_client_git_sha, v_client_origin, v_deployment_epoch,
    v_payload_digest, v_origin_unverified, v_suspicious, v_suspicious_reason
  );

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.capture_task_change_audit() OWNER TO postgres;

DO $audit_owner_check$
DECLARE
  v_owner_bypasses_rls BOOLEAN;
BEGIN
  SELECT r.rolbypassrls INTO v_owner_bypasses_rls
  FROM pg_proc p
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE p.oid = 'public.capture_task_change_audit()'::regprocedure;

  IF NOT COALESCE(v_owner_bypasses_rls, false) THEN
    RAISE EXCEPTION 'capture_task_change_audit owner must BYPASSRLS before task_change_audit FORCE RLS';
  END IF;
END
$audit_owner_check$;

REVOKE ALL ON FUNCTION public.capture_task_change_audit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_task_change_audit_update ON public.tasks;
CREATE TRIGGER trg_task_change_audit_update
  AFTER UPDATE ON public.tasks
  FOR EACH ROW
  WHEN (
    OLD.stage IS DISTINCT FROM NEW.stage
    OR OLD.parent_id IS DISTINCT FROM NEW.parent_id
    OR OLD.content IS DISTINCT FROM NEW.content
    OR OLD.title IS DISTINCT FROM NEW.title
    OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
  )
  EXECUTE FUNCTION public.capture_task_change_audit();

DROP TRIGGER IF EXISTS trg_task_change_audit_delete ON public.tasks;
CREATE TRIGGER trg_task_change_audit_delete
  AFTER DELETE ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.capture_task_change_audit();

CREATE TABLE IF NOT EXISTS public.task_change_audit_archive
  (LIKE public.task_change_audit INCLUDING ALL);

-- Final convergence: 20260728000900 task_change_audit_archive project unused index retirement
DO $task_change_audit_archive_project_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.task_change_audit_archive_project_id_changed_at_idx');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.task_change_audit_archive'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 2
      AND index_row.indnatts = 2
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index task_change_audit_archive_project_id_changed_at_idx on public.task_change_audit_archive using btree (project_id, changed_at desc)'
      OR normalized_predicate IS NOT NULL
    THEN
      RAISE EXCEPTION 'task_change_audit_archive project legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.task_change_audit_archive_project_id_changed_at_idx on public.task_change_audit_archive(project_id, changed_at DESC) without predicate, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$task_change_audit_archive_project_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.task_change_audit_archive_project_id_changed_at_idx;
SET LOCAL lock_timeout = DEFAULT;

-- Final convergence: 20260728001000 task_change_audit_archive task unused index retirement
DO $task_change_audit_archive_task_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.task_change_audit_archive_task_id_changed_at_idx');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.task_change_audit_archive'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 2
      AND index_row.indnatts = 2
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index task_change_audit_archive_task_id_changed_at_idx on public.task_change_audit_archive using btree (task_id, changed_at desc)'
      OR normalized_predicate IS NOT NULL
    THEN
      RAISE EXCEPTION 'task_change_audit_archive task legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.task_change_audit_archive_task_id_changed_at_idx on public.task_change_audit_archive(task_id, changed_at DESC) without predicate, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$task_change_audit_archive_task_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.task_change_audit_archive_task_id_changed_at_idx;
SET LOCAL lock_timeout = DEFAULT;

-- Final convergence: 20260728001100 task_change_audit_archive owner unused index retirement
DO $task_change_audit_archive_owner_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.task_change_audit_archive_owner_id_changed_at_idx');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.task_change_audit_archive'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 2
      AND index_row.indnatts = 2
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index task_change_audit_archive_owner_id_changed_at_idx on public.task_change_audit_archive using btree (owner_id, changed_at desc)'
      OR normalized_predicate IS NOT NULL
    THEN
      RAISE EXCEPTION 'task_change_audit_archive owner legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.task_change_audit_archive_owner_id_changed_at_idx on public.task_change_audit_archive(owner_id, changed_at DESC) without predicate, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$task_change_audit_archive_owner_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.task_change_audit_archive_owner_id_changed_at_idx;
SET LOCAL lock_timeout = DEFAULT;

ALTER TABLE public.task_change_audit_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_change_audit_archive FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.task_change_audit_archive FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.task_change_audit_archive TO service_role;

DROP POLICY IF EXISTS task_change_audit_archive_service_all ON public.task_change_audit_archive;
CREATE POLICY task_change_audit_archive_service_all
  ON public.task_change_audit_archive
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Final convergence: 20260531124000 task_change_audit_archive suspicious partial index cleanup
DO $task_change_audit_archive_suspicious_index_cleanup$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.task_change_audit_archive_owner_id_changed_at_idx1');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.task_change_audit_archive'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 2
      AND index_row.indnatts = 2
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NOT NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index task_change_audit_archive_owner_id_changed_at_idx1 on public.task_change_audit_archive using btree (owner_id, changed_at desc) where suspicious'
      OR normalized_predicate IS DISTINCT FROM 'suspicious'
    THEN
      RAISE EXCEPTION 'task_change_audit_archive suspicious legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.task_change_audit_archive_owner_id_changed_at_idx1 on public.task_change_audit_archive(owner_id, changed_at DESC) WHERE suspicious, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$task_change_audit_archive_suspicious_index_cleanup$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.task_change_audit_archive_owner_id_changed_at_idx1;
SET LOCAL lock_timeout = DEFAULT;

CREATE OR REPLACE FUNCTION public.archive_old_task_change_audit(
  p_retention INTERVAL DEFAULT INTERVAL '180 days'
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_moved INTEGER := 0;
BEGIN
  IF p_retention IS NULL OR p_retention <= interval '0' THEN
    RAISE EXCEPTION 'p_retention must be a positive interval'
      USING ERRCODE = '22023';
  END IF;

  WITH candidates AS MATERIALIZED (
    SELECT audit.id
    FROM public.task_change_audit AS audit
    WHERE audit.changed_at < now() - p_retention
    ORDER BY audit.changed_at ASC, audit.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF audit SKIP LOCKED
  ),
  moved AS (
    DELETE FROM public.task_change_audit AS audit
    USING candidates
    WHERE audit.id = candidates.id
    RETURNING audit.*
  )
  INSERT INTO public.task_change_audit_archive OVERRIDING SYSTEM VALUE
  SELECT * FROM moved
  ON CONFLICT (id) DO NOTHING;

  GET DIAGNOSTICS v_moved = ROW_COUNT;
  RETURN v_moved;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_old_task_change_audit(INTERVAL)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.archive_old_task_change_audit(INTERVAL) TO service_role;

ALTER TABLE public.connection_tombstones ADD COLUMN IF NOT EXISTS source_id uuid, ADD COLUMN IF NOT EXISTS target_id uuid;

UPDATE public.connection_tombstones ct
SET
  source_id = c.source_id,
  target_id = c.target_id
FROM public.connections c
WHERE ct.connection_id = c.id
  AND (ct.source_id IS NULL OR ct.target_id IS NULL);

CREATE INDEX IF NOT EXISTS idx_connection_tombstones_project_source_target_deleted
  ON public.connection_tombstones (project_id, source_id, target_id, deleted_at DESC)
  WHERE source_id IS NOT NULL AND target_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_connection_tombstones_legacy_project_deleted
  ON public.connection_tombstones (project_id, deleted_at DESC)
  WHERE source_id IS NULL AND target_id IS NULL;

CREATE OR REPLACE FUNCTION public.record_connection_tombstone()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  INSERT INTO public.connection_tombstones (
    connection_id,
    project_id,
    source_id,
    target_id,
    deleted_at,
    deleted_by
  )
  VALUES (
    OLD.id,
    OLD.project_id,
    OLD.source_id,
    OLD.target_id,
    now(),
    auth.uid()
  )
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    source_id = COALESCE(EXCLUDED.source_id, public.connection_tombstones.source_id),
    target_id = COALESCE(EXCLUDED.target_id, public.connection_tombstones.target_id),
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_record_connection_tombstone ON public.connections;
CREATE TRIGGER trg_record_connection_tombstone
  BEFORE DELETE ON public.connections
  FOR EACH ROW
  EXECUTE FUNCTION public.record_connection_tombstone();

CREATE OR REPLACE FUNCTION public.prevent_soft_deleted_row_resurrection()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    RAISE EXCEPTION 'soft-deleted % row cannot be resurrected via sync write', TG_TABLE_NAME
      USING ERRCODE = 'P0001',
            DETAIL = format('id=%s old_deleted_at=%s', COALESCE(NEW.id::text, '<unknown>'), OLD.deleted_at::text),
            HINT = 'Pull latest remote state instead of clearing deleted_at.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_project_resurrection ON public.projects;
CREATE TRIGGER trg_prevent_project_resurrection
  BEFORE UPDATE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_soft_deleted_row_resurrection();

DROP TRIGGER IF EXISTS trg_prevent_black_box_resurrection ON public.black_box_entries;
CREATE TRIGGER trg_prevent_black_box_resurrection
  BEFORE UPDATE ON public.black_box_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_soft_deleted_row_resurrection();

DROP TRIGGER IF EXISTS trg_prevent_connection_resurrection ON public.connections;
CREATE TRIGGER trg_prevent_connection_resurrection
  BEFORE UPDATE ON public.connections
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_soft_deleted_row_resurrection();

CREATE OR REPLACE FUNCTION public.prevent_black_box_content_loss()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.content IS NULL OR btrim(NEW.content) = '' THEN
    IF TG_OP = 'UPDATE'
      AND OLD.content IS NOT NULL
      AND btrim(OLD.content) <> ''
    THEN
      NEW.content := OLD.content;
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'black_box_content_required',
      DETAIL = 'black_box_entries.content cannot be empty for new entries.',
      HINT = 'Hydrate the outgoing BlackBox payload from IndexedDB or pull the current server row before retrying.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_black_box_content_loss ON public.black_box_entries;
CREATE TRIGGER protect_black_box_content_loss
  BEFORE INSERT OR UPDATE ON public.black_box_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_black_box_content_loss();

REVOKE ALL ON FUNCTION public.prevent_black_box_content_loss() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prevent_black_box_content_loss() TO service_role;

-- ============================================================
-- Task attention sidecar overlay (2026-06-05)
-- 使一次性初始化后的最终状态包含任务僚机字段、读取 RPC 与批量写入保护。
-- ============================================================

ALTER TABLE public.tasks
  ADD COLUMN IF NOT EXISTS attention_meta jsonb;

ALTER TABLE public.tasks
  ADD COLUMN IF NOT EXISTS completed_at timestamptz;

ALTER TABLE public.tasks
  ALTER COLUMN cognitive_load DROP DEFAULT;

COMMENT ON COLUMN public.tasks.attention_meta IS
  '任务僚机注意事项元数据（JSONB）。仅解释任务自身，不参与流程图拓扑。';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tasks_attention_meta_size_check' AND conrelid = 'public.tasks'::regclass)
  THEN ALTER TABLE public.tasks ADD CONSTRAINT tasks_attention_meta_size_check CHECK (attention_meta IS NULL OR pg_column_size(attention_meta) <= 262144);
  END IF;
END $$;

CREATE OR REPLACE VIEW public.active_tasks WITH (security_invoker = true) AS
SELECT
  t.id,
  t.project_id,
  t.parent_id,
  t.title,
  t.content,
  t.stage,
  t."order",
  t.rank,
  t.status,
  t.x,
  t.y,
  t.short_id,
  t.priority,
  t.due_date,
  t.tags,
  t.attachments,
  t.deleted_at,
  t.created_at,
  t.updated_at,
  t.completed_at,
  t.expected_minutes,
  t.cognitive_load,
  t.wait_minutes,
  t.parking_meta,
  t.attention_meta
FROM public.tasks t
WHERE NOT EXISTS (
    SELECT 1
    FROM public.task_tombstones tt
    WHERE tt.task_id = t.id
  )
  AND t.deleted_at IS NULL;

COMMENT ON VIEW public.active_tasks IS
  'Tombstone-aware 任务加载视图，包含任务僚机 attention_meta 与规划字段。';

REVOKE ALL ON TABLE public.active_tasks FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.active_tasks FROM authenticated;
GRANT SELECT ON TABLE public.active_tasks TO authenticated;
GRANT ALL ON TABLE public.active_tasks TO service_role;

ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connections FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_tombstones FORCE ROW LEVEL SECURITY;
ALTER TABLE public.connection_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_tombstones FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tasks FROM anon;
REVOKE ALL ON TABLE public.connections FROM anon;
REVOKE ALL ON TABLE public.task_tombstones FROM anon;
REVOKE ALL ON TABLE public.connection_tombstones FROM anon;

GRANT SELECT ON TABLE
  public.projects,
  public.tasks,
  public.connections,
  public.task_tombstones,
  public.connection_tombstones
TO authenticated;

-- Canonical owner-only project graph policies for SECURITY INVOKER reads.
-- Cache the current user's active project set once per statement.
DROP POLICY IF EXISTS "tasks owner select" ON public.tasks;
DROP POLICY IF EXISTS "tasks owner insert" ON public.tasks;
DROP POLICY IF EXISTS "tasks owner update" ON public.tasks;
DROP POLICY IF EXISTS "tasks owner delete" ON public.tasks;
DROP POLICY IF EXISTS tasks_select_optimized ON public.tasks;
DROP POLICY IF EXISTS tasks_insert_optimized ON public.tasks;
DROP POLICY IF EXISTS tasks_update_optimized ON public.tasks;
DROP POLICY IF EXISTS tasks_delete_optimized ON public.tasks;
DROP POLICY IF EXISTS tasks_owner_select ON public.tasks;
DROP POLICY IF EXISTS tasks_owner_insert ON public.tasks;
DROP POLICY IF EXISTS tasks_owner_update ON public.tasks;
DROP POLICY IF EXISTS tasks_owner_delete ON public.tasks;

CREATE POLICY tasks_owner_select ON public.tasks
  FOR SELECT
  TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );
CREATE POLICY tasks_owner_insert ON public.tasks
  FOR INSERT
  TO authenticated
  WITH CHECK (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );
CREATE POLICY tasks_owner_update ON public.tasks
  FOR UPDATE
  TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  )
  WITH CHECK (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );
CREATE POLICY tasks_owner_delete ON public.tasks
  FOR DELETE
  TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "connections owner select" ON public.connections;
DROP POLICY IF EXISTS "connections owner insert" ON public.connections;
DROP POLICY IF EXISTS "connections owner update" ON public.connections;
DROP POLICY IF EXISTS "connections owner delete" ON public.connections;
DROP POLICY IF EXISTS connections_select_optimized ON public.connections;
DROP POLICY IF EXISTS connections_insert_optimized ON public.connections;
DROP POLICY IF EXISTS connections_update_optimized ON public.connections;
DROP POLICY IF EXISTS connections_delete_optimized ON public.connections;
DROP POLICY IF EXISTS connections_owner_select ON public.connections;
DROP POLICY IF EXISTS connections_owner_insert ON public.connections;
DROP POLICY IF EXISTS connections_owner_update ON public.connections;
DROP POLICY IF EXISTS connections_owner_delete ON public.connections;

CREATE POLICY connections_owner_select ON public.connections
  FOR SELECT
  TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );
CREATE POLICY connections_owner_insert ON public.connections
  FOR INSERT
  TO authenticated
  WITH CHECK (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );
CREATE POLICY connections_owner_update ON public.connections
  FOR UPDATE
  TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  )
  WITH CHECK (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );
CREATE POLICY connections_owner_delete ON public.connections
  FOR DELETE
  TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "task_tombstones_select_owner" ON public.task_tombstones;
DROP POLICY IF EXISTS "task_tombstones_insert_owner" ON public.task_tombstones;
DROP POLICY IF EXISTS "tombstones owner select" ON public.task_tombstones;
DROP POLICY IF EXISTS "tombstones owner insert" ON public.task_tombstones;
DROP POLICY IF EXISTS "tombstones owner delete" ON public.task_tombstones;
DROP POLICY IF EXISTS task_tombstones_select_optimized ON public.task_tombstones;
DROP POLICY IF EXISTS task_tombstones_insert_optimized ON public.task_tombstones;
DROP POLICY IF EXISTS task_tombstones_owner_select ON public.task_tombstones;
DROP POLICY IF EXISTS task_tombstones_owner_insert ON public.task_tombstones;

CREATE POLICY task_tombstones_owner_select ON public.task_tombstones
  FOR SELECT
  TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );
CREATE POLICY task_tombstones_owner_insert ON public.task_tombstones
  FOR INSERT
  TO authenticated
  WITH CHECK (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );

DROP POLICY IF EXISTS "connection_tombstones_select" ON public.connection_tombstones;
DROP POLICY IF EXISTS "connection_tombstones_insert" ON public.connection_tombstones;
DROP POLICY IF EXISTS connection_tombstones_select_optimized ON public.connection_tombstones;
DROP POLICY IF EXISTS connection_tombstones_insert_optimized ON public.connection_tombstones;
DROP POLICY IF EXISTS connection_tombstones_owner_select ON public.connection_tombstones;
DROP POLICY IF EXISTS connection_tombstones_owner_insert ON public.connection_tombstones;

CREATE POLICY connection_tombstones_owner_select ON public.connection_tombstones
  FOR SELECT
  TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );
CREATE POLICY connection_tombstones_owner_insert ON public.connection_tombstones
  FOR INSERT
  TO authenticated
  WITH CHECK (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
        AND project_row.deleted_at IS NULL
    )
  );

CREATE OR REPLACE FUNCTION public.get_full_project_data(p_project_id uuid)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_result json;
BEGIN
  IF NOT public.user_has_project_access(p_project_id) THEN
    RAISE EXCEPTION 'Access denied to project %', p_project_id;
  END IF;

  SELECT json_build_object(
    'project', (
      SELECT row_to_json(p.*)
      FROM (
        SELECT id, owner_id, title, description, created_date, updated_at, deleted_at, version
        FROM public.projects
        WHERE id = p_project_id
      ) p
    ),
    'tasks', COALESCE((
      SELECT json_agg(row_to_json(t.*) ORDER BY t."order")
      FROM (
        SELECT
          id,
          project_id,
          title,
          content,
          stage,
          parent_id,
          "order",
          rank,
          status,
          x,
          y,
          updated_at,
          deleted_at,
          short_id,
          attachments,
          tags,
          priority,
          due_date,
          expected_minutes,
          cognitive_load,
          wait_minutes,
          created_at,
          completed_at,
          parking_meta,
          attention_meta
        FROM public.tasks
        WHERE project_id = p_project_id
      ) t
    ), '[]'::json),
    'connections', COALESCE((
      SELECT json_agg(row_to_json(c.*))
      FROM (
        SELECT id, source_id, target_id, title, description, deleted_at, updated_at
        FROM public.connections
        WHERE project_id = p_project_id
      ) c
    ), '[]'::json),
    'task_tombstones', COALESCE((
      SELECT json_agg(task_id)
      FROM public.task_tombstones
      WHERE project_id = p_project_id
    ), '[]'::json),
    'connection_tombstones', COALESCE((
      SELECT json_agg(connection_id)
      FROM public.connection_tombstones
      WHERE project_id = p_project_id
    ), '[]'::json)
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

COMMENT ON FUNCTION public.get_full_project_data(uuid) IS
  'Retired owner-only full-project JSON aggregate; clients use paginated project graph reads.';

-- Legacy full-project aggregate RPC retired after paginated loader convergence.
REVOKE ALL ON FUNCTION public.get_full_project_data(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.batch_upsert_tasks(
  p_tasks jsonb[],
  p_project_id uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_count integer := 0;
  v_task jsonb;
  v_task_id uuid;
  v_user_id uuid;
  v_title text;
  v_content text;
  v_has_content boolean;
  v_has_attachments boolean;
  v_has_tags boolean;
  v_has_attention_meta boolean;
  v_priority text;
  v_due_date timestamptz;
  v_completed_at timestamptz;
  v_cognitive text;
  v_expected int;
  v_wait int;
  v_payload_updated timestamptz;
  v_existing_updated timestamptz;
  v_existing_stage int;
  v_existing_parent uuid;
  v_existing_deleted timestamptz;
  v_existing_exists boolean;
  v_is_stale boolean;
  v_skew_grace constant interval := interval '1 second';
  v_sync_mode text;
  v_write_intent text;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: not authenticated';
  END IF;

  SELECT value INTO v_sync_mode
  FROM public.data_safety_flags
  WHERE key = 'sync_mode';
  v_sync_mode := COALESCE(v_sync_mode, 'normal');

  IF v_sync_mode IN ('read_only', 'quarantine') THEN
    RAISE EXCEPTION 'sync_write_blocked: %', v_sync_mode;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND p.owner_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'Unauthorized: not project owner';
  END IF;

  IF COALESCE(array_length(p_tasks, 1), 0) > 100 THEN
    RAISE EXCEPTION 'task batch too large (max 100)';
  END IF;

  FOREACH v_task IN ARRAY p_tasks
  LOOP
    v_title := v_task->>'title';
    v_content := v_task->>'content';
    v_has_content := v_task ? 'content';
    v_has_attachments := v_task ? 'attachments';
    v_has_tags := v_task ? 'tags';
    v_has_attention_meta := (v_task ? 'attentionMeta') OR (v_task ? 'attention_meta');
    v_task_id := (v_task->>'id')::uuid;
    v_write_intent := COALESCE(NULLIF(v_task->>'write_intent', ''), NULLIF(v_task->>'writeIntent', ''), 'task_full_upsert');

    IF v_write_intent NOT IN ('task_full_upsert', 'task_text_update', 'task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN
      RAISE EXCEPTION 'Unsupported task write intent % for task %', v_write_intent, v_task->>'id';
    END IF;

    IF v_title IS NOT NULL AND length(v_title) > 10000 THEN
      RAISE EXCEPTION 'Title too long (max 10000 chars) for task %', v_task->>'id';
    END IF;
    IF v_content IS NOT NULL AND length(v_content) > 1000000 THEN
      RAISE EXCEPTION 'Content too long (max 1000000 chars) for task %', v_task->>'id';
    END IF;

    v_expected := NULLIF(COALESCE(v_task->>'expectedMinutes', v_task->>'expected_minutes'), '')::integer;
    v_wait := NULLIF(COALESCE(v_task->>'waitMinutes', v_task->>'wait_minutes'), '')::integer;
    v_cognitive := NULLIF(COALESCE(v_task->>'cognitiveLoad', v_task->>'cognitive_load'), '');
    v_priority := NULLIF(v_task->>'priority', '');
    v_due_date := NULLIF(COALESCE(v_task->>'dueDate', v_task->>'due_date'), '')::timestamptz;
    v_completed_at := NULLIF(COALESCE(v_task->>'completedAt', v_task->>'completed_at'), '')::timestamptz;

    IF v_expected IS NOT NULL AND (v_expected <= 0 OR v_expected > 14400) THEN
      RAISE EXCEPTION 'expected_minutes out of range (1-14400) for task %', v_task->>'id';
    END IF;
    IF v_wait IS NOT NULL AND (v_wait <= 0 OR v_wait > 14400) THEN
      RAISE EXCEPTION 'wait_minutes out of range (1-14400) for task %', v_task->>'id';
    END IF;
    IF v_cognitive IS NOT NULL AND v_cognitive NOT IN ('low', 'high') THEN
      RAISE EXCEPTION 'cognitive_load must be low or high for task %', v_task->>'id';
    END IF;

    v_payload_updated := NULLIF(v_task->>'updated_at', '')::timestamptz;
    IF v_payload_updated IS NULL THEN
      v_payload_updated := NULLIF(v_task->>'updatedAt', '')::timestamptz;
    END IF;

    v_existing_exists := FALSE;
    SELECT TRUE, t.updated_at, t.stage, t.parent_id, t.deleted_at
      INTO v_existing_exists, v_existing_updated, v_existing_stage, v_existing_parent, v_existing_deleted
      FROM public.tasks t
      WHERE t.id = v_task_id
        AND t.project_id = p_project_id
      FOR UPDATE;

    v_is_stale := COALESCE(
      v_existing_exists
        AND v_payload_updated IS NOT NULL
        AND v_existing_updated IS NOT NULL
        AND v_existing_updated > v_payload_updated + v_skew_grace,
      FALSE
    );

    IF v_existing_exists AND v_payload_updated IS NULL THEN
      CONTINUE;
    END IF;

    IF v_is_stale THEN
      CONTINUE;
    END IF;

    INSERT INTO public.tasks AS existing (
      id, project_id, title, content, stage, parent_id,
      "order", rank, status, x, y, short_id, deleted_at,
      attachments, tags, priority, due_date, completed_at,
      expected_minutes, cognitive_load, wait_minutes, parking_meta, attention_meta
    )
    VALUES (
      v_task_id,
      p_project_id,
      v_title,
      CASE WHEN v_has_content THEN v_content ELSE '' END,
      NULLIF(v_task->>'stage', '')::integer,
      NULLIF(COALESCE(v_task->>'parentId', v_task->>'parent_id'), '')::uuid,
      COALESCE((v_task->>'order')::integer, 0),
      COALESCE((v_task->>'rank')::numeric, 10000),
      COALESCE(v_task->>'status', 'active'),
      COALESCE((v_task->>'x')::numeric, 0),
      COALESCE((v_task->>'y')::numeric, 0),
      COALESCE(v_task->>'shortId', v_task->>'short_id'),
      NULLIF(COALESCE(v_task->>'deletedAt', v_task->>'deleted_at'), '')::timestamptz,
      CASE WHEN v_has_attachments THEN COALESCE(v_task->'attachments', '[]'::jsonb) ELSE '[]'::jsonb END,
      CASE WHEN v_has_tags THEN COALESCE(v_task->'tags', '[]'::jsonb) ELSE '[]'::jsonb END,
      v_priority,
      v_due_date,
      v_completed_at,
      v_expected,
      v_cognitive,
      v_wait,
      COALESCE(v_task->'parkingMeta', v_task->'parking_meta'),
      COALESCE(v_task->'attentionMeta', v_task->'attention_meta')
    )
    ON CONFLICT (id) DO UPDATE SET
      title = CASE WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.title ELSE EXCLUDED.title END,
      content = CASE
        WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.content
        WHEN v_has_content THEN EXCLUDED.content
        ELSE existing.content
      END,
      stage = CASE WHEN v_write_intent IN ('task_text_update', 'task_soft_delete', 'task_attachment_update') THEN existing.stage ELSE EXCLUDED.stage END,
      parent_id = CASE WHEN v_write_intent IN ('task_text_update', 'task_soft_delete', 'task_attachment_update') THEN existing.parent_id ELSE EXCLUDED.parent_id END,
      deleted_at = CASE
        WHEN v_write_intent = 'task_soft_delete' THEN EXCLUDED.deleted_at
        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.deleted_at
        ELSE EXCLUDED.deleted_at
      END,
      "order" = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing."order" ELSE EXCLUDED."order" END,
      rank = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.rank ELSE EXCLUDED.rank END,
      status = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.status ELSE EXCLUDED.status END,
      x = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.x ELSE EXCLUDED.x END,
      y = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.y ELSE EXCLUDED.y END,
      short_id = CASE WHEN v_write_intent = 'task_attachment_update' THEN existing.short_id ELSE EXCLUDED.short_id END,
      attachments = CASE
        WHEN NOT v_has_attachments THEN existing.attachments
        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_soft_delete') THEN existing.attachments
        ELSE EXCLUDED.attachments
      END,
      tags = CASE
        WHEN NOT v_has_tags THEN existing.tags
        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.tags
        ELSE EXCLUDED.tags
      END,
      priority = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.priority ELSE EXCLUDED.priority END,
      due_date = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.due_date ELSE EXCLUDED.due_date END,
      completed_at = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.completed_at ELSE EXCLUDED.completed_at END,
      expected_minutes = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.expected_minutes ELSE EXCLUDED.expected_minutes END,
      cognitive_load = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.cognitive_load ELSE EXCLUDED.cognitive_load END,
      wait_minutes = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.wait_minutes ELSE EXCLUDED.wait_minutes END,
      parking_meta = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.parking_meta ELSE EXCLUDED.parking_meta END,
      attention_meta = CASE
        WHEN NOT v_has_attention_meta THEN existing.attention_meta
        WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.attention_meta
        ELSE EXCLUDED.attention_meta
      END,
      updated_at = now()
    WHERE existing.project_id = p_project_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Task project mismatch';
    END IF;

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) IS
  'Owner-only batch upsert with stale-payload skip, sync freeze checks, missing-content guard, attachment payload sync, transitional write intents, and task attention_meta support. Returns rows actually applied.';

REVOKE ALL ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.sync_check_protocol()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_min INTEGER;
  v_epoch BIGINT;
BEGIN
  SELECT min_protocol_version, deployment_epoch
    INTO v_min, v_epoch
    FROM public.sync_protocol_state
    WHERE scope = 'global';
  RETURN jsonb_build_object(
    'minProtocolVersion', COALESCE(v_min, 1),
    'deploymentEpoch', COALESCE(v_epoch, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_check_protocol() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_check_protocol() TO authenticated;

CREATE OR REPLACE FUNCTION public.sync_extract_local_updated(payload JSONB, entity_key TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT NULLIF(
    COALESCE(
      payload->entity_key->>'updated_at',
      payload->entity_key->>'updatedAt',
      payload->>'base_updated_at'
    ),
    ''
  )::TIMESTAMPTZ;
$$;

REVOKE ALL ON FUNCTION public.sync_extract_local_updated(JSONB, TEXT) FROM PUBLIC, anon;

CREATE OR REPLACE FUNCTION public.sync_task_changed_fields(
  p_task_id UUID,
  p_task JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_remote public.tasks%ROWTYPE;
  v_changed_fields JSONB := '[]'::jsonb;
BEGIN
  SELECT task.*
    INTO v_remote
    FROM public.tasks AS task
    JOIN public.projects AS project ON project.id = task.project_id
   WHERE task.id = p_task_id
     AND project.owner_id = auth.uid();

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF (p_task ? 'project_id')
    AND v_remote.project_id IS DISTINCT FROM NULLIF(p_task->>'project_id', '')::UUID
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('project_id');
  END IF;
  IF ((p_task ? 'parent_id') OR (p_task ? 'parentId'))
    AND v_remote.parent_id IS DISTINCT FROM NULLIF(COALESCE(p_task->>'parent_id', p_task->>'parentId'), '')::UUID
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('parent_id');
  END IF;
  IF (p_task ? 'title') AND v_remote.title IS DISTINCT FROM p_task->>'title' THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('title');
  END IF;
  IF (p_task ? 'content') AND v_remote.content IS DISTINCT FROM p_task->>'content' THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('content');
  END IF;
  IF (p_task ? 'stage') AND v_remote.stage IS DISTINCT FROM NULLIF(p_task->>'stage', '')::INTEGER THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('stage');
  END IF;
  IF (p_task ? 'order') AND v_remote."order" IS DISTINCT FROM NULLIF(p_task->>'order', '')::INTEGER THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('order');
  END IF;
  IF (p_task ? 'rank') AND v_remote.rank IS DISTINCT FROM NULLIF(p_task->>'rank', '')::NUMERIC THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('rank');
  END IF;
  IF (p_task ? 'status') AND v_remote.status IS DISTINCT FROM p_task->>'status' THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('status');
  END IF;
  IF (p_task ? 'x') AND v_remote.x IS DISTINCT FROM NULLIF(p_task->>'x', '')::NUMERIC THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('x');
  END IF;
  IF (p_task ? 'y') AND v_remote.y IS DISTINCT FROM NULLIF(p_task->>'y', '')::NUMERIC THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('y');
  END IF;
  IF ((p_task ? 'short_id') OR (p_task ? 'shortId'))
    AND v_remote.short_id IS DISTINCT FROM COALESCE(p_task->>'short_id', p_task->>'shortId')
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('short_id');
  END IF;
  IF (p_task ? 'priority') AND v_remote.priority IS DISTINCT FROM p_task->>'priority' THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('priority');
  END IF;
  IF ((p_task ? 'due_date') OR (p_task ? 'dueDate'))
    AND v_remote.due_date IS DISTINCT FROM NULLIF(COALESCE(p_task->>'due_date', p_task->>'dueDate'), '')::TIMESTAMPTZ
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('due_date');
  END IF;
  IF ((p_task ? 'expected_minutes') OR (p_task ? 'expectedMinutes'))
    AND v_remote.expected_minutes IS DISTINCT FROM NULLIF(COALESCE(p_task->>'expected_minutes', p_task->>'expectedMinutes'), '')::INTEGER
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('expected_minutes');
  END IF;
  IF ((p_task ? 'cognitive_load') OR (p_task ? 'cognitiveLoad'))
    AND v_remote.cognitive_load IS DISTINCT FROM COALESCE(p_task->>'cognitive_load', p_task->>'cognitiveLoad')
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('cognitive_load');
  END IF;
  IF ((p_task ? 'wait_minutes') OR (p_task ? 'waitMinutes'))
    AND v_remote.wait_minutes IS DISTINCT FROM NULLIF(COALESCE(p_task->>'wait_minutes', p_task->>'waitMinutes'), '')::INTEGER
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('wait_minutes');
  END IF;
  IF (p_task ? 'tags')
    AND v_remote.tags IS DISTINCT FROM NULLIF(p_task->'tags', 'null'::jsonb)
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('tags');
  END IF;
  IF (p_task ? 'attachments')
    AND v_remote.attachments IS DISTINCT FROM NULLIF(p_task->'attachments', 'null'::jsonb)
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('attachments');
  END IF;
  IF ((p_task ? 'deleted_at') OR (p_task ? 'deletedAt'))
    AND v_remote.deleted_at IS DISTINCT FROM NULLIF(COALESCE(p_task->>'deleted_at', p_task->>'deletedAt'), '')::TIMESTAMPTZ
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('deleted_at');
  END IF;
  IF ((p_task ? 'completed_at') OR (p_task ? 'completedAt'))
    AND v_remote.completed_at IS DISTINCT FROM NULLIF(COALESCE(p_task->>'completed_at', p_task->>'completedAt'), '')::TIMESTAMPTZ
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('completed_at');
  END IF;
  IF ((p_task ? 'parking_meta') OR (p_task ? 'parkingMeta'))
    AND v_remote.parking_meta IS DISTINCT FROM NULLIF(COALESCE(p_task->'parking_meta', p_task->'parkingMeta'), 'null'::jsonb)
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('parking_meta');
  END IF;
  IF ((p_task ? 'attention_meta') OR (p_task ? 'attentionMeta'))
    AND v_remote.attention_meta IS DISTINCT FROM NULLIF(COALESCE(p_task->'attention_meta', p_task->'attentionMeta'), 'null'::jsonb)
  THEN
    v_changed_fields := v_changed_fields || jsonb_build_array('attention_meta');
  END IF;

  RETURN v_changed_fields;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_task_changed_fields(UUID, JSONB) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.sync_upsert_task(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_local_updated TIMESTAMPTZ := public.sync_extract_local_updated(payload, 'task');
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_task JSONB := payload->'task';
  v_task_id UUID := (v_task->>'id')::UUID;
  v_project_id UUID := (v_task->>'project_id')::UUID;
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_project_id UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_stage INTEGER;
  v_existing_parent UUID;
  v_existing_content TEXT;
  v_existing_title TEXT;
  v_existing_deleted TIMESTAMPTZ;
  v_existing_attention_meta JSONB;
  v_payload_stage INTEGER;
  v_payload_parent UUID;
  v_payload_deleted TIMESTAMPTZ;
  v_task_for_write JSONB;
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
  v_sync_mode TEXT;
  v_quarantine_id BIGINT;
  v_origin_unverified BOOLEAN := true;
  v_changed_fields JSONB := '[]'::jsonb;
  v_audit_id BIGINT;
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL OR v_task_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_task'), hashtext(v_task_id::TEXT));

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'decision', 'rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT COALESCE(value, 'normal') INTO v_sync_mode
    FROM public.data_safety_flags
    WHERE key = 'sync_mode';
  v_sync_mode := COALESCE(v_sync_mode, 'normal');

  SELECT NOT EXISTS (
    SELECT 1
    FROM public.sync_trusted_client_deployments d
    WHERE d.client_git_sha = v_client_git
      AND d.deployment_epoch = v_client_epoch
      AND (d.deployment_target IS NULL OR d.deployment_target = v_deployment_target)
      AND d.retired_at IS NULL
  ) INTO v_origin_unverified;

  v_origin_unverified := v_origin_unverified
    OR v_client_git IS NULL OR btrim(v_client_git) = ''
    OR v_client_origin IS NULL OR btrim(v_client_origin) = '';

  SELECT p.owner_id INTO v_existing_owner FROM public.projects p WHERE p.id = v_project_id;
  IF v_existing_owner IS DISTINCT FROM v_user THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'decision', 'rejected', 'reason', 'project_not_owned');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'unauthorized',
      'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT t.project_id, p.owner_id, t.updated_at, t.stage, t.parent_id, t.content, t.title, t.deleted_at, t.attention_meta
    INTO v_existing_project_id, v_existing_owner, v_existing_updated, v_existing_stage,
      v_existing_parent, v_existing_content, v_existing_title, v_existing_deleted, v_existing_attention_meta
    FROM public.tasks t
    JOIN public.projects p ON p.id = t.project_id
    WHERE t.id = v_task_id
    FOR UPDATE;

  IF v_existing_project_id IS NOT NULL
    AND (v_existing_project_id <> v_project_id OR v_existing_owner IS DISTINCT FROM v_user)
  THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'decision', 'rejected', 'reason', 'task_owned_by_other_project');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'unauthorized',
      'task_owned_by_other_project', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  v_payload_stage := NULLIF(v_task->>'stage', '')::INTEGER;
  v_payload_parent := NULLIF(COALESCE(v_task->>'parentId', v_task->>'parent_id'), '')::UUID;
  v_payload_deleted := NULLIF(COALESCE(v_task->>'deletedAt', v_task->>'deleted_at'), '')::TIMESTAMPTZ;
  v_task_for_write := v_task;
  IF v_local_updated IS NOT NULL
    AND NOT (v_task_for_write ? 'updated_at')
    AND NOT (v_task_for_write ? 'updatedAt')
  THEN
    v_task_for_write := jsonb_set(v_task_for_write, '{updated_at}', to_jsonb(v_local_updated::TEXT), true);
  END IF;

  v_changed_fields := public.sync_task_changed_fields(v_task_id, v_task);
  IF v_changed_fields IS NULL THEN
    v_changed_fields := jsonb_build_array('insert');
  END IF;

  IF v_existing_project_id IS NOT NULL AND v_local_updated IS NULL THEN
    IF v_sync_mode = 'quarantine' THEN
      v_quarantine_id := public.record_sync_write_quarantine(
        v_op_id, v_user, 'task', v_task_id, v_client_git, v_client_origin, 'missing_task_timestamp', payload
      );
    END IF;

    v_result := jsonb_build_object(
      'status', CASE WHEN v_quarantine_id IS NULL THEN 'remote-newer' ELSE 'quarantined' END,
      'decision', CASE WHEN v_quarantine_id IS NULL THEN 'rejected' ELSE 'quarantined' END,
      'reason', 'missing_task_timestamp',
      'quarantine_id', v_quarantine_id,
      'remote_updated_at', v_existing_updated,
      'changed_fields', v_changed_fields
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, CASE WHEN v_quarantine_id IS NULL THEN 'remote-newer' ELSE 'quarantined' END,
      'missing_task_timestamp', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);

    RETURN v_result;
  END IF;

  IF v_sync_mode = 'read_only' THEN
    v_result := jsonb_build_object(
      'status', 'remote-newer',
      'decision', 'rejected',
      'reason', 'sync_read_only',
      'remote_updated_at', v_existing_updated,
      'changed_fields', v_changed_fields
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'remote-newer',
      'sync_read_only', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);

    RETURN v_result;
  END IF;

  IF v_sync_mode = 'quarantine' THEN
    v_quarantine_id := public.record_sync_write_quarantine(
      v_op_id, v_user, 'task', v_task_id, v_client_git, v_client_origin, 'sync_quarantine', payload
    );
    v_result := jsonb_build_object(
      'status', 'quarantined',
      'decision', 'quarantined',
      'reason', 'sync_quarantine',
      'quarantine_id', v_quarantine_id,
      'changed_fields', v_changed_fields
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'quarantined',
      'sync_quarantine', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);

    RETURN v_result;
  END IF;

  IF v_existing_project_id IS NOT NULL
    AND v_local_updated IS NOT NULL
    AND v_existing_updated IS NOT NULL
    AND v_existing_updated > v_local_updated + v_skew_grace
  THEN
    v_result := jsonb_build_object(
      'status', 'remote-newer',
      'decision', 'rejected',
      'reason', 'stale_task_payload',
      'remote_updated_at', v_existing_updated,
      'changed_fields', v_changed_fields
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'remote-newer',
      'stale_task_payload', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);

    RETURN v_result;
  END IF;

  PERFORM set_config('app.operation_id', v_op_id::TEXT, true);
  PERFORM set_config('app.client_git_sha', COALESCE(v_client_git, ''), true);
  PERFORM set_config('app.client_origin', COALESCE(v_client_origin, ''), true);
  PERFORM set_config('app.deployment_epoch', v_client_epoch::TEXT, true);
  PERFORM set_config('app.payload_digest', v_payload_digest, true);
  PERFORM set_config('app.origin_unverified', v_origin_unverified::TEXT, true);

  PERFORM public.batch_upsert_tasks(ARRAY[v_task_for_write], v_project_id);
  SELECT t.updated_at INTO v_written_updated FROM public.tasks t WHERE t.id = v_task_id;
  SELECT a.id INTO v_audit_id
  FROM public.task_change_audit a
  WHERE a.operation_id = v_op_id
    AND a.task_id = v_task_id
  ORDER BY a.id DESC
  LIMIT 1;

  v_result := jsonb_build_object(
    'status', 'applied',
    'decision', 'applied',
    'reason', CASE
      WHEN v_sync_mode = 'audit_only' THEN 'audit_only'
      WHEN v_existing_project_id IS NULL THEN 'insert'
      ELSE 'fresh-local-update'
    END,
    'operation_id', v_op_id,
    'task_id', v_task_id,
    'updated_at', v_written_updated,
    'changed_fields', v_changed_fields,
    'audit_id', v_audit_id,
    'origin_unverified', v_origin_unverified
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'task', v_task_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_connection(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_local_updated TIMESTAMPTZ := public.sync_extract_local_updated(payload, 'connection');
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_conn JSONB := payload->'connection';
  v_local_deleted TIMESTAMPTZ := NULLIF(payload->'connection'->>'deleted_at', '')::TIMESTAMPTZ;
  v_conn_id UUID := (v_conn->>'id')::UUID;
  v_project_id UUID := (v_conn->>'project_id')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_local_freshness TIMESTAMPTZ;
  v_same_id_tombstone_deleted TIMESTAMPTZ;
  v_endpoint_tombstone_deleted TIMESTAMPTZ;
  v_existing_owner UUID;
  v_existing_project_id UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_source UUID;
  v_existing_target UUID;
  v_existing_deleted TIMESTAMPTZ;
  v_is_stale BOOLEAN;
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_conn_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_connection'), hashtext(v_conn_id::TEXT));
  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'client-version-rejected',
      CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'client-version-rejected',
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
  END IF;

  SELECT p.owner_id INTO v_existing_owner FROM public.projects p WHERE p.id = v_project_id;
  IF v_existing_owner IS DISTINCT FROM v_user THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'unauthorized',
      'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.tasks source_task
    JOIN public.tasks target_task ON target_task.id = (v_conn->>'target_id')::UUID
    WHERE source_task.id = (v_conn->>'source_id')::UUID
      AND source_task.project_id = v_project_id
      AND target_task.project_id = v_project_id
      AND source_task.deleted_at IS NULL
      AND target_task.deleted_at IS NULL
  ) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'unauthorized',
      'connection_endpoint_not_in_project', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'connection_endpoint_not_in_project');
  END IF;

  v_local_freshness := GREATEST(
    COALESCE(v_local_updated, '-infinity'::TIMESTAMPTZ),
    COALESCE(v_local_deleted, '-infinity'::TIMESTAMPTZ)
  );

  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted
    FROM public.connection_tombstones ct
    WHERE ct.connection_id = v_conn_id
    LIMIT 1;

  IF v_same_id_tombstone_deleted IS NOT NULL THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'remote-newer',
      'connection_tombstone', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'remote-newer',
      'remote_updated_at', v_same_id_tombstone_deleted,
      'reason', 'connection_tombstone'
    );
  END IF;

  SELECT ct.deleted_at INTO v_endpoint_tombstone_deleted
    FROM public.connection_tombstones ct
    WHERE ct.project_id = v_project_id
      AND ct.source_id = (v_conn->>'source_id')::UUID
      AND ct.target_id = (v_conn->>'target_id')::UUID
    ORDER BY ct.deleted_at DESC
    LIMIT 1;

  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'remote-newer',
      'endpoint_tombstone', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'remote-newer',
      'remote_updated_at', v_endpoint_tombstone_deleted,
      'reason', 'endpoint_tombstone'
    );
  END IF;

  SELECT ct.deleted_at INTO v_endpoint_tombstone_deleted
    FROM public.connection_tombstones ct
    WHERE ct.project_id = v_project_id
      AND ct.source_id IS NULL
      AND ct.target_id IS NULL
    ORDER BY ct.deleted_at DESC
    LIMIT 1;

  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'remote-newer',
      'legacy_endpointless_tombstone', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'remote-newer',
      'remote_updated_at', v_endpoint_tombstone_deleted,
      'reason', 'legacy_endpointless_tombstone'
    );
  END IF;

  SELECT c.project_id, p.owner_id, c.updated_at, c.source_id, c.target_id, c.deleted_at
    INTO v_existing_project_id, v_existing_owner, v_existing_updated, v_existing_source, v_existing_target, v_existing_deleted
    FROM public.connections c
    JOIN public.projects p ON p.id = c.project_id
    WHERE c.id = v_conn_id
    FOR UPDATE;

  IF v_existing_project_id IS NOT NULL
    AND (v_existing_project_id <> v_project_id OR v_existing_owner IS DISTINCT FROM v_user)
  THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'unauthorized',
      'connection_owned_by_other_project', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'connection_owned_by_other_project');
  END IF;

  v_is_stale := COALESCE(
    v_existing_updated IS NOT NULL
      AND v_local_updated IS NOT NULL
      AND v_existing_updated > v_local_updated + v_skew_grace,
    FALSE
  );

  IF v_is_stale THEN
    v_result := jsonb_build_object(
      'status', 'remote-newer',
      'operation_id', v_op_id,
      'connection_id', v_conn_id,
      'remote_updated_at', v_existing_updated,
      'reason', 'stale_connection_payload',
      'stale_payload', true
    );
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, reject_reason,
      protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'connection', v_conn_id, 'remote-newer', 'stale_connection_payload',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result
    );
    RETURN v_result;
  END IF;
  INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at)
  VALUES (
    v_conn_id,
    v_project_id,
    (v_conn->>'source_id')::UUID,
    (v_conn->>'target_id')::UUID,
    NULLIF(v_conn->>'title', ''),
    NULLIF(v_conn->>'description', ''),
    NULLIF(v_conn->>'deleted_at', '')::TIMESTAMPTZ,
    NOW()
  )
  ON CONFLICT (id) DO UPDATE
    SET source_id = CASE WHEN v_is_stale THEN v_existing_source ELSE EXCLUDED.source_id END,
        target_id = CASE WHEN v_is_stale THEN v_existing_target ELSE EXCLUDED.target_id END,
        deleted_at = CASE WHEN v_is_stale THEN v_existing_deleted ELSE EXCLUDED.deleted_at END,
        title = EXCLUDED.title,
        description = EXCLUDED.description,
        updated_at = NOW()
  RETURNING c.updated_at INTO v_written_updated;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'connection_id', v_conn_id,
    'updated_at', v_written_updated,
    'stale_payload', v_is_stale
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
  VALUES (v_op_id, v_user, 'connection', v_conn_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_blackbox_entry(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_local_updated TIMESTAMPTZ := public.sync_extract_local_updated(payload, 'entry');
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_entry JSONB := payload->'entry';
  v_entry_id UUID := (v_entry->>'id')::UUID;
  v_project_id UUID := NULLIF(v_entry->>'project_id', '')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_exists BOOLEAN := FALSE;
  v_existing_updated TIMESTAMPTZ;
  v_existing_project UUID;
  v_existing_is_read BOOLEAN;
  v_existing_is_completed BOOLEAN;
  v_existing_completed_at TIMESTAMPTZ;
  v_existing_is_archived BOOLEAN;
  v_existing_snooze_until TIMESTAMPTZ;
  v_existing_snooze_count INTEGER;
  v_existing_deleted TIMESTAMPTZ;
  v_existing_focus_meta JSONB;
  v_is_stale BOOLEAN;
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_entry_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_blackbox_entry'), hashtext(v_entry_id::TEXT));
  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'client-version-rejected',
      CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'client-version-rejected',
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
  END IF;

  SELECT TRUE, b.user_id, b.updated_at, b.project_id, b.is_read, b.is_completed,
      b.completed_at, b.is_archived, b.snooze_until, b.snooze_count, b.deleted_at, b.focus_meta
    INTO v_existing_exists, v_existing_owner, v_existing_updated, v_existing_project,
      v_existing_is_read, v_existing_is_completed, v_existing_completed_at, v_existing_is_archived,
      v_existing_snooze_until, v_existing_snooze_count, v_existing_deleted, v_existing_focus_meta
    FROM public.black_box_entries b
    WHERE b.id = v_entry_id
    FOR UPDATE;

  IF v_existing_exists AND v_existing_owner IS NOT NULL AND v_existing_owner <> v_user THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'unauthorized',
      'entry_owned_by_other', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'entry_owned_by_other');
  END IF;

  IF v_project_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.projects p WHERE p.id = v_project_id AND p.owner_id = v_user
  ) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'unauthorized',
      'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
  END IF;

  IF length(COALESCE(v_entry->>'content', '')) > 1000000 THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'content_too_large');
  END IF;

  IF v_entry ? 'focus_meta' AND pg_column_size(v_entry->'focus_meta') > 262144 THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'focus_meta_too_large');
  END IF;

  v_is_stale := COALESCE(
    v_existing_exists
      AND v_local_updated IS NOT NULL
      AND v_existing_updated IS NOT NULL
      AND v_existing_updated > v_local_updated + v_skew_grace,
    FALSE
  );

  INSERT INTO public.black_box_entries AS b (
    id, user_id, project_id, content, date, created_at, updated_at,
    is_read, is_completed, completed_at, is_archived, snooze_until,
    snooze_count, deleted_at, focus_meta
  )
  VALUES (
    v_entry_id,
    v_user,
    v_project_id,
    v_entry->>'content',
    COALESCE(NULLIF(v_entry->>'date','')::DATE, CURRENT_DATE),
    COALESCE(NULLIF(v_entry->>'created_at','')::TIMESTAMPTZ, NOW()),
    NOW(),
    COALESCE((v_entry->>'is_read')::BOOLEAN, FALSE),
    COALESCE((v_entry->>'is_completed')::BOOLEAN, FALSE),
    CASE
      WHEN COALESCE((v_entry->>'is_completed')::BOOLEAN, FALSE) THEN
        COALESCE(NULLIF(v_entry->>'completed_at','')::TIMESTAMPTZ, NULLIF(v_entry->>'completedAt','')::TIMESTAMPTZ, NOW())
      ELSE NULL
    END,
    COALESCE((v_entry->>'is_archived')::BOOLEAN, FALSE),
    NULLIF(v_entry->>'snooze_until','')::TIMESTAMPTZ,
    COALESCE((v_entry->>'snooze_count')::INTEGER, 0),
    NULLIF(v_entry->>'deleted_at','')::TIMESTAMPTZ,
    v_entry->'focus_meta'
  )
  ON CONFLICT (id) DO UPDATE
    SET content = CASE WHEN v_is_stale THEN b.content ELSE EXCLUDED.content END,
        date = CASE WHEN v_is_stale THEN b.date ELSE EXCLUDED.date END,
        project_id = CASE WHEN v_is_stale THEN v_existing_project ELSE EXCLUDED.project_id END,
        is_read = CASE WHEN v_is_stale THEN v_existing_is_read ELSE EXCLUDED.is_read END,
        is_completed = CASE WHEN v_is_stale THEN v_existing_is_completed ELSE EXCLUDED.is_completed END,
        completed_at = CASE WHEN v_is_stale THEN v_existing_completed_at ELSE EXCLUDED.completed_at END,
        is_archived = CASE WHEN v_is_stale THEN v_existing_is_archived ELSE EXCLUDED.is_archived END,
        snooze_until = CASE WHEN v_is_stale THEN v_existing_snooze_until ELSE EXCLUDED.snooze_until END,
        snooze_count = CASE WHEN v_is_stale THEN v_existing_snooze_count ELSE EXCLUDED.snooze_count END,
        deleted_at = CASE WHEN v_is_stale THEN v_existing_deleted ELSE EXCLUDED.deleted_at END,
        focus_meta = CASE WHEN v_is_stale THEN v_existing_focus_meta ELSE EXCLUDED.focus_meta END,
        updated_at = CASE WHEN v_is_stale THEN b.updated_at ELSE NOW() END
  RETURNING b.updated_at INTO v_written_updated;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'entry_id', v_entry_id,
    'updated_at', v_written_updated,
    'stale_payload', v_is_stale
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
  VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_project(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_local_updated TIMESTAMPTZ := public.sync_extract_local_updated(payload, 'project');
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_project JSONB := payload->'project';
  v_project_id UUID := (v_project->>'id')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_deleted TIMESTAMPTZ;
  v_existing_title TEXT;
  v_existing_description TEXT;
  v_existing_version INTEGER;
  v_existing_migrated BOOLEAN;
  v_is_stale BOOLEAN;
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_project'), hashtext(v_project_id::TEXT));
  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'project', v_project_id, 'client-version-rejected',
      CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'client-version-rejected',
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
  END IF;

  SELECT owner_id, updated_at, deleted_at, title, description, version, migrated_to_v2
    INTO v_existing_owner, v_existing_updated, v_existing_deleted,
         v_existing_title, v_existing_description, v_existing_version, v_existing_migrated
    FROM public.projects
    WHERE id = v_project_id
    FOR UPDATE;

  IF v_existing_owner IS NOT NULL AND v_existing_owner <> v_user THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'project', v_project_id, 'unauthorized',
      'project_owned_by_other', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_owned_by_other');
  END IF;

  IF v_existing_deleted IS NOT NULL THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'project', v_project_id, 'deleted-remote-newer',
      'remote_project_tombstone', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'deleted-remote-newer',
      'remote_updated_at', COALESCE(v_existing_updated, v_existing_deleted),
      'reason', 'remote_project_tombstone'
    );
  END IF;

  v_is_stale := COALESCE(
    v_existing_updated IS NOT NULL
      AND v_local_updated IS NOT NULL
      AND v_existing_updated > v_local_updated + v_skew_grace,
    FALSE
  );

  IF v_existing_updated IS NULL THEN
    INSERT INTO public.projects AS p (id, owner_id, title, description, version, migrated_to_v2, deleted_at, updated_at)
    VALUES (
      v_project_id,
      v_user,
      v_project->>'title',
      NULLIF(v_project->>'description', ''),
      COALESCE((v_project->>'version')::INTEGER, 1),
      COALESCE((v_project->>'migrated_to_v2')::BOOLEAN, TRUE),
      NULLIF(v_project->>'deleted_at', '')::TIMESTAMPTZ,
      NOW()
    )
    RETURNING p.updated_at INTO v_written_updated;
  ELSE
    UPDATE public.projects AS p
    SET title = CASE WHEN v_is_stale THEN v_existing_title ELSE v_project->>'title' END,
        description = CASE
          WHEN v_is_stale THEN v_existing_description
          ELSE NULLIF(v_project->>'description', '')
        END,
        version = CASE
          WHEN v_is_stale THEN COALESCE(v_existing_version, p.version, 1)
          ELSE COALESCE((v_project->>'version')::INTEGER, p.version, 1)
        END,
        migrated_to_v2 = CASE
          WHEN v_is_stale THEN COALESCE(v_existing_migrated, TRUE)
          ELSE COALESCE((v_project->>'migrated_to_v2')::BOOLEAN, TRUE)
        END,
        deleted_at = CASE
          WHEN v_is_stale THEN v_existing_deleted
          ELSE NULLIF(v_project->>'deleted_at', '')::TIMESTAMPTZ
        END,
        updated_at = NOW()
    WHERE p.id = v_project_id
    RETURNING p.updated_at INTO v_written_updated;
  END IF;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'project_id', v_project_id,
    'updated_at', v_written_updated,
    'stale_payload', v_is_stale
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
  VALUES (v_op_id, v_user, 'project', v_project_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_user_preferences(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_target_user UUID := (payload->>'user_id')::UUID;
  v_base_updated_at TIMESTAMPTZ := NULLIF(payload->>'base_updated_at', '')::TIMESTAMPTZ;
  v_preferences JSONB := COALESCE(payload->'preferences', '{}'::JSONB);
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_log_existing RECORD;
  v_existing_preferences RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL OR v_target_user IS NULL OR v_target_user IS DISTINCT FROM v_user THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing_or_mismatched_user');
  END IF;
  IF jsonb_typeof(v_preferences) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'invalid_preferences');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_user_preferences'), hashtext(v_target_user::TEXT));
  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'user-preferences', v_target_user, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT updated_at
    INTO v_existing_preferences
    FROM public.user_preferences WHERE user_id = v_target_user FOR UPDATE;
  IF FOUND AND (
    v_base_updated_at IS NULL
    OR v_existing_preferences.updated_at > v_base_updated_at + INTERVAL '1 second'
  ) THEN
    v_result := jsonb_build_object( 'status', 'remote-newer',
      'remote_updated_at', v_existing_preferences.updated_at,
      'reason', CASE
        WHEN v_base_updated_at IS NULL THEN 'missing_base_updated_at'
        ELSE 'remote_updated_at_after_base'
      END
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'user-preferences', v_target_user, 'remote-newer',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  INSERT INTO public.user_preferences AS prefs (
    id,
    user_id,
    theme,
    layout_direction,
    floating_window_pref,
    color_mode,
    auto_resolve_conflicts,
    local_backup_enabled,
    local_backup_interval_ms,
    last_backup_proof_at,
    focus_preferences,
    updated_at
  )
  VALUES (
    v_target_user,
    v_target_user,
    COALESCE(NULLIF(v_preferences->>'theme', ''), 'default'),
    COALESCE(NULLIF(v_preferences->>'layout_direction', ''), 'ltr'),
    COALESCE(NULLIF(v_preferences->>'floating_window_pref', ''), 'auto'),
    COALESCE(NULLIF(v_preferences->>'color_mode', ''), 'system'),
    COALESCE((v_preferences->>'auto_resolve_conflicts')::BOOLEAN, TRUE),
    COALESCE((v_preferences->>'local_backup_enabled')::BOOLEAN, FALSE),
    COALESCE((v_preferences->>'local_backup_interval_ms')::INTEGER, 3600000),
    NULLIF(v_preferences->>'last_backup_proof_at', '')::TIMESTAMPTZ,
    CASE
      WHEN v_preferences ? 'focus_preferences' THEN v_preferences->'focus_preferences'
      ELSE '{"gateEnabled":true,"strataEnabled":true,"blackBoxEnabled":true,"maxSnoozePerDay":3}'::JSONB
    END,
    NOW()
  )
  ON CONFLICT (user_id) DO UPDATE
  SET theme = CASE WHEN v_preferences ? 'theme' THEN EXCLUDED.theme ELSE prefs.theme END,
      layout_direction = CASE
        WHEN v_preferences ? 'layout_direction' THEN EXCLUDED.layout_direction
        ELSE prefs.layout_direction
      END,
      floating_window_pref = CASE
        WHEN v_preferences ? 'floating_window_pref' THEN EXCLUDED.floating_window_pref
        ELSE prefs.floating_window_pref
      END,
      color_mode = CASE WHEN v_preferences ? 'color_mode' THEN EXCLUDED.color_mode ELSE prefs.color_mode END,
      auto_resolve_conflicts = CASE
        WHEN v_preferences ? 'auto_resolve_conflicts' THEN EXCLUDED.auto_resolve_conflicts
        ELSE prefs.auto_resolve_conflicts
      END,
      local_backup_enabled = CASE
        WHEN v_preferences ? 'local_backup_enabled' THEN EXCLUDED.local_backup_enabled
        ELSE prefs.local_backup_enabled
      END,
      local_backup_interval_ms = CASE
        WHEN v_preferences ? 'local_backup_interval_ms' THEN EXCLUDED.local_backup_interval_ms
        ELSE prefs.local_backup_interval_ms
      END,
      last_backup_proof_at = CASE
        WHEN v_preferences ? 'last_backup_proof_at' THEN EXCLUDED.last_backup_proof_at
        ELSE prefs.last_backup_proof_at
      END,
      focus_preferences = CASE
        WHEN v_preferences ? 'focus_preferences' THEN EXCLUDED.focus_preferences
        ELSE prefs.focus_preferences
      END,
      updated_at = NOW()
  RETURNING prefs.updated_at INTO v_written_updated;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'user_id', v_target_user,
    'updated_at', v_written_updated
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'user-preferences', v_target_user, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_focus_session(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_record JSONB := COALESCE(payload->'focus_session', '{}'::JSONB);
  v_session_id UUID := (v_record->>'id')::UUID;
  v_target_user UUID := (v_record->>'user_id')::UUID;
  v_session_state JSONB := COALESCE(v_record->'session_state', '{}'::JSONB);
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_log_existing RECORD;
  v_result JSONB;
  v_started_at TIMESTAMPTZ;
  v_ended_at TIMESTAMPTZ;
  v_local_updated TIMESTAMPTZ;
  v_local_saved_at TIMESTAMPTZ;
  v_existing_owner UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_saved_at TIMESTAMPTZ;
  v_written_updated TIMESTAMPTZ;
  v_is_stale BOOLEAN := FALSE;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL OR v_session_id IS NULL OR v_target_user IS NULL OR v_target_user IS DISTINCT FROM v_user THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing_or_mismatched_user');
  END IF;
  IF jsonb_typeof(v_session_state) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'invalid_focus_session');
  END IF;

  v_started_at := COALESCE(NULLIF(v_record->>'started_at', '')::TIMESTAMPTZ, NOW());
  v_ended_at := NULLIF(v_record->>'ended_at', '')::TIMESTAMPTZ;
  v_local_updated := COALESCE(NULLIF(v_record->>'updated_at', '')::TIMESTAMPTZ, NOW());
  v_local_saved_at := NULLIF(v_record #>> '{session_state,savedAt}', '')::TIMESTAMPTZ;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_focus_session'), hashtext(v_session_id::TEXT));
  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'focus-session', v_session_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT user_id, updated_at, NULLIF(session_state->>'savedAt', '')::TIMESTAMPTZ
    INTO v_existing_owner, v_existing_updated, v_existing_saved_at
    FROM public.focus_sessions
    WHERE id = v_session_id
    FOR UPDATE;

  IF v_existing_owner IS NOT NULL AND v_existing_owner IS DISTINCT FROM v_user THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'focus_session_owned_by_other_user');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'focus-session', v_session_id, 'unauthorized',
      'focus_session_owned_by_other_user', v_protocol, v_client_epoch, v_deployment_target, v_client_git,
      v_client_origin, v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  IF v_existing_owner = v_user
    AND GREATEST(v_existing_updated, COALESCE(v_existing_saved_at, v_existing_updated))
      > GREATEST(v_local_updated, COALESCE(v_local_saved_at, v_local_updated))
  THEN
    v_is_stale := TRUE;
    v_written_updated := v_existing_updated;
  ELSE
    INSERT INTO public.focus_sessions AS sessions (
      id,
      user_id,
      started_at,
      ended_at,
      session_state,
      updated_at
    )
    VALUES (
      v_session_id,
      v_target_user,
      v_started_at,
      v_ended_at,
      v_session_state,
      v_local_updated
    )
    ON CONFLICT (id) DO UPDATE
    SET started_at = EXCLUDED.started_at,
        ended_at = EXCLUDED.ended_at,
        session_state = EXCLUDED.session_state,
        updated_at = EXCLUDED.updated_at
    WHERE sessions.user_id = v_user
    RETURNING sessions.updated_at INTO v_written_updated;
    IF NOT FOUND THEN
      v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'focus_session_owned_by_other_user');
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'focus-session', v_session_id, 'unauthorized',
        'focus_session_owned_by_other_user', v_protocol, v_client_epoch, v_deployment_target, v_client_git,
        v_client_origin, v_payload_digest, v_result);
      RETURN v_result;
    END IF;
  END IF;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'focus_session_id', v_session_id,
    'updated_at', v_written_updated,
    'stale_payload', v_is_stale
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'focus-session', v_session_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_routine_task(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_target_user UUID := (payload->>'user_id')::UUID;
  v_task JSONB := COALESCE(payload->'routine_task', '{}'::JSONB);
  v_task_id UUID := (v_task->>'id')::UUID;
  v_title TEXT := NULLIF(v_task->>'title', '');
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_log_existing RECORD;
  v_result JSONB;
  v_max_times_per_day INTEGER;
  v_is_enabled BOOLEAN;
  v_local_updated_text TEXT;
  v_local_updated TIMESTAMPTZ;
  v_existing_owner UUID;
  v_existing_updated TIMESTAMPTZ;
  v_written_updated TIMESTAMPTZ;
  v_is_stale BOOLEAN := FALSE;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL OR v_task_id IS NULL OR v_target_user IS NULL OR v_target_user IS DISTINCT FROM v_user THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing_or_mismatched_user');
  END IF;
  IF v_title IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'invalid_routine_task');
  END IF;

  v_max_times_per_day := COALESCE((v_task->>'max_times_per_day')::INTEGER, 1);
  v_is_enabled := COALESCE((v_task->>'is_enabled')::BOOLEAN, TRUE);
  v_local_updated_text := NULLIF(v_task->>'updated_at', '');
  v_local_updated := COALESCE(v_local_updated_text::TIMESTAMPTZ, NOW());

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_routine_task'), hashtext(v_task_id::TEXT));
  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'routine-task', v_task_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT user_id, updated_at
    INTO v_existing_owner, v_existing_updated
    FROM public.routine_tasks
    WHERE id = v_task_id
    FOR UPDATE;

  IF v_existing_owner IS NOT NULL AND v_existing_owner IS DISTINCT FROM v_user THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'routine_task_owned_by_other_user');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'routine-task', v_task_id, 'unauthorized',
      'routine_task_owned_by_other_user', v_protocol, v_client_epoch, v_deployment_target, v_client_git,
      v_client_origin, v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  IF v_existing_owner = v_user
    AND (v_local_updated_text IS NULL OR v_existing_updated > v_local_updated)
  THEN
    v_is_stale := TRUE;
    v_written_updated := v_existing_updated;
  ELSE
    INSERT INTO public.routine_tasks AS tasks (
      id,
      user_id,
      title,
      max_times_per_day,
      is_enabled,
      updated_at
    )
    VALUES (
      v_task_id,
      v_target_user,
      v_title,
      v_max_times_per_day,
      v_is_enabled,
      v_local_updated
    )
    ON CONFLICT (id) DO UPDATE
    SET title = EXCLUDED.title,
        max_times_per_day = EXCLUDED.max_times_per_day,
        is_enabled = EXCLUDED.is_enabled,
        updated_at = EXCLUDED.updated_at
    WHERE tasks.user_id = v_user
    RETURNING tasks.updated_at INTO v_written_updated;
    IF NOT FOUND THEN
      v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'routine_task_owned_by_other_user');
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'routine-task', v_task_id, 'unauthorized',
        'routine_task_owned_by_other_user', v_protocol, v_client_epoch, v_deployment_target, v_client_git,
        v_client_origin, v_payload_digest, v_result);
      RETURN v_result;
    END IF;
  END IF;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'routine_task_id', v_task_id,
    'updated_at', v_written_updated,
    'stale_payload', v_is_stale
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'routine-task', v_task_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_increment_routine_completion(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_target_user UUID := (payload->>'user_id')::UUID;
  v_completion JSONB := COALESCE(payload->'routine_completion', '{}'::JSONB);
  v_completion_id UUID := (v_completion->>'id')::UUID;
  v_routine_id UUID := (v_completion->>'routine_id')::UUID;
  v_date_key DATE := NULLIF(v_completion->>'date_key', '')::DATE;
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_log_existing RECORD;
  v_result JSONB;
  v_next_count INTEGER;
  v_updated_at TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL
    OR v_completion_id IS NULL
    OR v_routine_id IS NULL
    OR v_date_key IS NULL
    OR v_target_user IS NULL
    OR v_target_user IS DISTINCT FROM v_user
  THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing_or_mismatched_user');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_increment_routine_completion'), hashtext(v_completion_id::TEXT));
  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'routine-completion', v_completion_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  PERFORM 1
    FROM public.routine_tasks
    WHERE id = v_routine_id
      AND user_id = v_user
    FOR UPDATE;
  IF NOT FOUND THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'routine_not_owned');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'routine-completion', v_completion_id, 'unauthorized',
      'routine_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git,
      v_client_origin, v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  INSERT INTO public.routine_completion_events (id, routine_id, user_id, date_key)
  VALUES (v_completion_id, v_routine_id, v_user, v_date_key)
  ON CONFLICT (id) DO NOTHING;

  IF NOT FOUND THEN
    SELECT count, updated_at
      INTO v_next_count, v_updated_at
      FROM public.routine_completions
      WHERE user_id = v_user
        AND routine_id = v_routine_id
        AND date_key = v_date_key;

    v_result := jsonb_build_object(
      'status', 'idempotent-replay',
      'operation_id', v_op_id,
      'routine_completion_id', v_completion_id,
      'routine_id', v_routine_id,
      'date_key', v_date_key,
      'count', COALESCE(v_next_count, 0),
      'updated_at', COALESCE(v_updated_at, NOW())
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'routine-completion', v_completion_id, 'idempotent-replay',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  INSERT INTO public.routine_completions (id, routine_id, user_id, date_key, count)
  VALUES (v_completion_id, v_routine_id, v_user, v_date_key, 1)
  ON CONFLICT (user_id, routine_id, date_key) DO UPDATE
  SET count = public.routine_completions.count + 1
  RETURNING count, updated_at INTO v_next_count, v_updated_at;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'routine_completion_id', v_completion_id,
    'routine_id', v_routine_id,
    'date_key', v_date_key,
    'count', v_next_count,
    'updated_at', v_updated_at
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'routine-completion', v_completion_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_delete_project(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_base_updated TIMESTAMPTZ := NULLIF(payload->>'base_updated_at', '')::TIMESTAMPTZ;
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_project_id UUID := (payload->>'project_id')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_deleted TIMESTAMPTZ;
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT owner_id, updated_at, deleted_at
    INTO v_existing_owner, v_existing_updated, v_existing_deleted
    FROM public.projects
    WHERE id = v_project_id
    FOR UPDATE;

  IF NOT FOUND THEN
    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'deleted_count', 0
    );
  ELSE
    IF v_existing_owner IS DISTINCT FROM v_user THEN
      v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'unauthorized',
        'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL
      AND v_base_updated IS NULL
    THEN
      v_result := jsonb_build_object(
        'status', 'remote-newer',
        'operation_id', v_op_id,
        'project_id', v_project_id,
        'remote_updated_at', v_existing_updated,
        'reason', 'missing_base_updated_at'
      );
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'remote-newer',
        'missing_base_updated_at', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL
      AND v_base_updated IS DISTINCT FROM v_existing_updated
    THEN
      v_result := jsonb_build_object(
        'status', 'remote-newer',
        'operation_id', v_op_id,
        'project_id', v_project_id,
        'remote_updated_at', v_existing_updated,
        'reason', 'cas_mismatch'
      );
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'remote-newer',
        'cas_mismatch', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL THEN
      PERFORM public.soft_delete_project(v_project_id);
      SELECT updated_at INTO v_written_updated FROM public.projects WHERE id = v_project_id;
    ELSE
      v_written_updated := v_existing_updated;
    END IF;

    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'updated_at', v_written_updated
    );
  END IF;

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_project_id UUID := (payload->>'project_id')::UUID;
  v_delete_mode TEXT := COALESCE(NULLIF(payload->>'delete_mode', ''), 'purge');
  v_task_ids UUID[];
  v_base_map JSONB := payload->'base_updated_at_map';
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_owner_id UUID;
  v_log_existing RECORD;
  v_result JSONB;
  v_deleted_count INTEGER;
  v_attachment_paths TEXT[];
  v_task_id UUID;
  v_existing_updated TIMESTAMPTZ;
  v_base_str TEXT;
  v_base_ts TIMESTAMPTZ;
  v_kept UUID[] := ARRAY[]::UUID[];
  v_skipped UUID[] := ARRAY[]::UUID[];
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
  v_missing_base_map BOOLEAN := v_base_map IS NULL OR jsonb_typeof(v_base_map) <> 'object';
  v_max_task_ids CONSTANT INTEGER := 100;
BEGIN
  IF payload ? 'task_ids' AND jsonb_typeof(payload->'task_ids') <> 'array' THEN
    RAISE EXCEPTION 'sync_delete_tasks task_ids must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(COALESCE(payload->'task_ids', '[]'::JSONB)) > v_max_task_ids THEN
    RAISE EXCEPTION 'sync_delete_tasks accepts at most % task ids', v_max_task_ids
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(task_id::UUID), ARRAY[]::UUID[])
    INTO v_task_ids
    FROM jsonb_array_elements_text(COALESCE(payload->'task_ids', '[]'::JSONB)) AS t(task_id);

  IF v_user IS NULL OR v_op_id IS NULL OR v_project_id IS NULL OR array_length(v_task_ids, 1) IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  IF v_delete_mode NOT IN ('soft', 'purge') THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'invalid delete_mode');
  END IF;

  PERFORM set_config('app.payload_digest', v_payload_digest, true);

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'task-delete', v_project_id, 'client-version-rejected',
      CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'client-version-rejected',
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
  END IF;

  SELECT owner_id INTO v_owner_id
    FROM public.projects
    WHERE id = v_project_id
      AND owner_id = v_user;

  IF v_owner_id IS NULL THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'task-delete', v_project_id, 'unauthorized',
      'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
  END IF;

  FOREACH v_task_id IN ARRAY v_task_ids
  LOOP
    SELECT t.updated_at
      INTO v_existing_updated
      FROM public.tasks t
      WHERE t.id = v_task_id
        AND t.project_id = v_project_id
      FOR UPDATE;

    IF v_missing_base_map THEN
      v_skipped := array_append(v_skipped, v_task_id);
      CONTINUE;
    END IF;

    v_base_str := v_base_map->>(v_task_id::TEXT);
    v_base_ts := NULLIF(v_base_str, '')::TIMESTAMPTZ;

    IF v_base_ts IS NULL
      OR (
        v_existing_updated IS NOT NULL
        AND v_existing_updated > v_base_ts + v_skew_grace
      )
    THEN
      v_skipped := array_append(v_skipped, v_task_id);
    ELSE
      v_kept := array_append(v_kept, v_task_id);
    END IF;
  END LOOP;
  v_task_ids := v_kept;

  IF array_length(v_task_ids, 1) IS NULL THEN
    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'delete_mode', v_delete_mode,
      'deleted_count', 0,
      'attachment_paths', '[]'::JSONB,
      'skipped_ids', COALESCE(to_jsonb(v_skipped), '[]'::JSONB)
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
    VALUES (v_op_id, v_user, 'task-delete', v_project_id, 'applied',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

    RETURN v_result;
  END IF;

  IF v_delete_mode = 'soft' THEN
    v_deleted_count := public.safe_delete_tasks(v_task_ids, v_project_id);
    v_attachment_paths := ARRAY[]::TEXT[];
  ELSE
    SELECT purged_count, attachment_paths
      INTO v_deleted_count, v_attachment_paths
      FROM public.purge_tasks_v3(v_project_id, v_task_ids);
  END IF;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'project_id', v_project_id,
    'delete_mode', v_delete_mode,
    'deleted_count', COALESCE(v_deleted_count, 0),
    'attachment_paths', COALESCE(to_jsonb(v_attachment_paths), '[]'::JSONB),
    'skipped_ids', COALESCE(to_jsonb(v_skipped), '[]'::JSONB)
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
  VALUES (v_op_id, v_user, 'task-delete', v_project_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_upsert_task(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_connection(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_project(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_user_preferences(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_focus_session(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_routine_task(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_delete_project(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_delete_tasks(JSONB) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.sync_upsert_task(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_connection(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_blackbox_entry(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_project(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_user_preferences(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_focus_session(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_routine_task(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_increment_routine_completion(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_delete_project(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(JSONB) TO authenticated;

COMMENT ON FUNCTION public.sync_upsert_task(JSONB) IS
  'Sync-protected task upsert with idempotency, protocol fence, data-safety mode, quarantine, audit attribution, stale payload rejection, and task attention_meta diagnostics.';
COMMENT ON FUNCTION public.sync_upsert_connection(JSONB) IS
  'Sync-protected connection upsert with idempotency, protocol fence, tombstone guards, ownership checks, server-arrival LWW, and stale-write protection on source_id/target_id/deleted_at.';
COMMENT ON FUNCTION public.sync_upsert_blackbox_entry(JSONB) IS
  'Sync-protected blackbox upsert with idempotency, protocol fence, ownership checks, size guards, completed_at support, and stale-write protection.';
COMMENT ON FUNCTION public.sync_upsert_project(JSONB) IS
  'Sync-protected project upsert with idempotency, tombstone barrier, protocol fence, ownership checks, server-arrival LWW, and stale-write protection.';
COMMENT ON FUNCTION public.sync_upsert_user_preferences(JSONB) IS
  'Sync-protected user_preferences field patch with idempotency, protocol fence, auth.uid ownership, and operation log replay.';
COMMENT ON FUNCTION public.sync_upsert_focus_session(JSONB) IS
  'Sync-protected focus session upsert with idempotency, protocol fence, auth.uid ownership, operation log replay, and stale payload no-op protection.';
COMMENT ON FUNCTION public.sync_upsert_routine_task(JSONB) IS
  'Sync-protected routine task upsert with idempotency, protocol fence, auth.uid ownership, operation log replay, and stale payload no-op protection.';
COMMENT ON FUNCTION public.sync_increment_routine_completion(JSONB) IS
  'Sync-protected routine completion increment with idempotency, protocol fence, auth.uid ownership, event dedupe, operation log replay, and atomic counter updates.';
COMMENT ON FUNCTION public.sync_delete_project(JSONB) IS
  'Sync-protected project delete using soft_delete_project after idempotency, optional CAS, and protocol/deployment epoch fence.';
COMMENT ON FUNCTION public.sync_delete_tasks(JSONB) IS
  'Sync-protected task batch delete/purge capped at 100 task IDs with idempotency, protocol fence, and optional base_updated_at_map stale-write filtering.';

-- ============================================================
-- Durable attachment cleanup cloud outbox
-- ============================================================

-- Durable cloud outbox for attachment Storage deletion.
-- Task metadata removal and outbox insertion happen in one PostgreSQL transaction.

CREATE TABLE IF NOT EXISTS public.attachment_cleanup_jobs (
  bucket TEXT NOT NULL DEFAULT 'attachments',
  object_path TEXT NOT NULL,
  owner_id UUID NOT NULL,
  project_id UUID NOT NULL,
  task_id UUID NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ,
  claim_token UUID,
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, object_path),
  CONSTRAINT attachment_cleanup_jobs_bucket_check
    CHECK (bucket = 'attachments'),
  CONSTRAINT attachment_cleanup_jobs_path_check
    CHECK (
      length(object_path) BETWEEN 1 AND 1024
      AND object_path NOT LIKE '/%'
      AND object_path NOT LIKE '../%'
      AND object_path NOT LIKE '%/../%'
      AND object_path NOT LIKE '%/..'
      AND object_path LIKE (
        owner_id::TEXT || '/' || project_id::TEXT || '/' || task_id::TEXT || '/%'
      )
    ),
  CONSTRAINT attachment_cleanup_jobs_claim_check
    CHECK ((claim_token IS NULL) = (locked_until IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_attachment_cleanup_jobs_due
  ON public.attachment_cleanup_jobs (
    next_attempt_at,
    created_at,
    object_path
  );

ALTER TABLE public.attachment_cleanup_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_cleanup_jobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "attachment_cleanup_jobs_service_role_all"
  ON public.attachment_cleanup_jobs;
CREATE POLICY "attachment_cleanup_jobs_service_role_all"
  ON public.attachment_cleanup_jobs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.attachment_cleanup_jobs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.attachment_cleanup_jobs
  TO service_role;

CREATE OR REPLACE FUNCTION public.claim_task_attachment_cleanup(
  p_task_id UUID,
  p_project_id UUID,
  p_expected_updated_at TIMESTAMPTZ,
  p_remaining_attachments JSONB,
  p_jobs JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_updated BOOLEAN := false;
BEGIN
  IF p_expected_updated_at IS NULL THEN
    RETURN false;
  END IF;

  IF p_remaining_attachments IS NOT NULL
    AND jsonb_typeof(p_remaining_attachments) <> 'array'
  THEN
    RAISE EXCEPTION 'remaining attachments must be a JSON array or null';
  END IF;

  IF p_jobs IS NULL OR jsonb_typeof(p_jobs) <> 'array' THEN
    RAISE EXCEPTION 'attachment cleanup jobs must be a JSON array';
  END IF;

  IF jsonb_array_length(p_jobs) = 0 THEN
    RAISE EXCEPTION 'attachment cleanup jobs must not be empty';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_jobs) AS job(
      bucket TEXT,
      object_path TEXT,
      owner_id UUID,
      project_id UUID,
      task_id UUID
    )
    WHERE job.bucket IS DISTINCT FROM 'attachments'
      OR job.object_path IS NULL
      OR job.owner_id IS NULL
      OR job.project_id IS DISTINCT FROM p_project_id
      OR job.task_id IS DISTINCT FROM p_task_id
  ) THEN
    RAISE EXCEPTION 'attachment cleanup job ownership does not match the task claim';
  END IF;

  UPDATE public.tasks AS task
  SET attachments = CASE
    WHEN p_remaining_attachments IS NULL
      OR jsonb_array_length(p_remaining_attachments) = 0
      THEN NULL
    ELSE p_remaining_attachments
  END
  WHERE task.id = p_task_id
    AND task.project_id = p_project_id
    AND task.updated_at = p_expected_updated_at
  RETURNING true INTO v_updated;

  IF NOT COALESCE(v_updated, false) THEN
    RETURN false;
  END IF;

  INSERT INTO public.attachment_cleanup_jobs (
    bucket,
    object_path,
    owner_id,
    project_id,
    task_id
  )
  SELECT
    job.bucket,
    job.object_path,
    job.owner_id,
    job.project_id,
    job.task_id
  FROM jsonb_to_recordset(p_jobs) AS job(
    bucket TEXT,
    object_path TEXT,
    owner_id UUID,
    project_id UUID,
    task_id UUID
  )
  ON CONFLICT (bucket, object_path) DO NOTHING;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_attachment_cleanup_jobs(
  p_limit INTEGER DEFAULT 100,
  p_lease_seconds INTEGER DEFAULT 300
)
RETURNS TABLE (
  bucket TEXT,
  object_path TEXT,
  claim_token UUID,
  attempt_count INTEGER
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH lease AS MATERIALIZED (
    SELECT now() + make_interval(
      secs => LEAST(GREATEST(p_lease_seconds, 30), 1800)
    ) AS expires_at
  ),
  candidates AS MATERIALIZED (
    SELECT
      jobs.bucket AS candidate_bucket,
      jobs.object_path AS candidate_path
    FROM public.attachment_cleanup_jobs AS jobs
    WHERE jobs.next_attempt_at <= now()
      AND (jobs.locked_until IS NULL OR jobs.locked_until <= now())
    ORDER BY jobs.next_attempt_at ASC, jobs.created_at ASC, jobs.object_path ASC
    FOR UPDATE OF jobs SKIP LOCKED
    LIMIT LEAST(GREATEST(p_limit, 1), 500)
  ),
  claimed AS (
    UPDATE public.attachment_cleanup_jobs AS jobs
    SET
      claim_token = extensions.gen_random_uuid(),
      next_attempt_at = lease.expires_at,
      locked_until = lease.expires_at,
      updated_at = now()
    FROM candidates, lease
    WHERE jobs.bucket = candidates.candidate_bucket
      AND jobs.object_path = candidates.candidate_path
    RETURNING
      jobs.bucket AS claimed_bucket,
      jobs.object_path AS claimed_path,
      jobs.claim_token AS claimed_token,
      jobs.attempt_count AS claimed_attempt_count
  )
  SELECT
    claimed.claimed_bucket,
    claimed.claimed_path,
    claimed.claimed_token,
    claimed.claimed_attempt_count
  FROM claimed;
$$;

CREATE OR REPLACE FUNCTION public.complete_attachment_cleanup_job(
  p_bucket TEXT,
  p_object_path TEXT,
  p_claim_token UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deleted BOOLEAN := false;
BEGIN
  DELETE FROM public.attachment_cleanup_jobs AS jobs
  WHERE jobs.bucket = p_bucket
    AND jobs.object_path = p_object_path
    AND jobs.claim_token = p_claim_token
  RETURNING true INTO v_deleted;

  RETURN COALESCE(v_deleted, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_attachment_cleanup_job(
  p_bucket TEXT,
  p_object_path TEXT,
  p_claim_token UUID,
  p_error TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_updated BOOLEAN := false;
BEGIN
  UPDATE public.attachment_cleanup_jobs AS jobs
  SET
    attempt_count = jobs.attempt_count + 1,
    next_attempt_at = now() + make_interval(
      secs => LEAST(
        3600,
        (30 * power(2, LEAST(jobs.attempt_count, 7)))::INTEGER
      )
    ),
    locked_until = NULL,
    claim_token = NULL,
    last_error = left(
      COALESCE(NULLIF(btrim(p_error), ''), 'storage delete failed'),
      1000
    ),
    updated_at = now()
  WHERE jobs.bucket = p_bucket
    AND jobs.object_path = p_object_path
    AND jobs.claim_token = p_claim_token
  RETURNING true INTO v_updated;

  RETURN COALESCE(v_updated, false);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_task_attachment_cleanup(
  UUID, UUID, TIMESTAMPTZ, JSONB, JSONB
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_attachment_cleanup_jobs(
  INTEGER, INTEGER
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_attachment_cleanup_job(
  TEXT, TEXT, UUID
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_attachment_cleanup_job(
  TEXT, TEXT, UUID, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.claim_task_attachment_cleanup(
  UUID, UUID, TIMESTAMPTZ, JSONB, JSONB
) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_attachment_cleanup_jobs(
  INTEGER, INTEGER
) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_attachment_cleanup_job(
  TEXT, TEXT, UUID
) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_attachment_cleanup_job(
  TEXT, TEXT, UUID, TEXT
) TO service_role;

COMMENT ON TABLE public.attachment_cleanup_jobs IS
  'Service-role-only durable outbox for retrying attachment Storage deletions.';
COMMENT ON FUNCTION public.claim_task_attachment_cleanup(
  UUID, UUID, TIMESTAMPTZ, JSONB, JSONB
) IS
  'Atomically CAS-updates task attachment metadata and enqueues Storage deletion jobs.';
COMMENT ON FUNCTION public.claim_attachment_cleanup_jobs(
  INTEGER, INTEGER
) IS
  'Claims due attachment cleanup jobs with a bounded lease using SKIP LOCKED.';

-- Legacy mutation RPCs retired after sync CAS coverage.
REVOKE ALL ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.increment_routine_completion(uuid, uuid, date) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_routine_completion(uuid, uuid, date) TO service_role;

COMMENT ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) IS
  'Internal task mutation helper; authenticated clients must use sync_upsert_task(JSONB).';
COMMENT ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) IS
  'Internal task purge helper; authenticated clients must use sync_delete_tasks(JSONB).';
COMMENT ON FUNCTION public.increment_routine_completion(uuid, uuid, date) IS
  'Service-only legacy helper; authenticated clients must use sync_increment_routine_completion(JSONB).';

-- Legacy safe_delete_tasks RPC retired after guarded sync delete coverage.
REVOKE ALL ON FUNCTION public.safe_delete_tasks(uuid[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.safe_delete_tasks(uuid[], uuid) TO service_role;

COMMENT ON FUNCTION public.safe_delete_tasks(uuid[], uuid) IS
  'Internal soft-delete circuit-breaker helper; authenticated clients must use sync_delete_tasks(JSONB).';

-- Legacy purge_tasks_v2 RPC retired after guarded sync purge coverage.
REVOKE ALL ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) TO service_role;

COMMENT ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) IS
  'Service-only legacy purge helper; authenticated clients must use sync_delete_tasks(JSONB).';

-- Legacy attachment mutation RPCs retired after durable attachment sync coverage.
REVOKE ALL ON FUNCTION public.append_task_attachment(uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.remove_task_attachment(uuid, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.append_task_attachment(uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.remove_task_attachment(uuid, text) TO service_role;

COMMENT ON FUNCTION public.append_task_attachment(uuid, jsonb) IS
  'Service-only legacy attachment helper; authenticated clients must persist metadata through sync_upsert_task(JSONB).';
COMMENT ON FUNCTION public.remove_task_attachment(uuid, text) IS
  'Service-only legacy attachment helper; authenticated clients must use sync_upsert_task(JSONB) and the attachment cleanup outbox.';

-- ============================================================
-- FINAL CONVERGENCE: external_source_links current schema
-- ============================================================

CREATE TABLE IF NOT EXISTS public.external_source_links (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL DEFAULT 'siyuan-block',
  target_id TEXT NOT NULL,
  uri TEXT NOT NULL,
  label TEXT,
  hpath TEXT,
  role TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  operation_id UUID,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT external_source_links_source_type_check
    CHECK (source_type = 'siyuan-block'),
  CONSTRAINT external_source_links_target_id_check
    CHECK (target_id ~ '^\d{14}-[a-z0-9]{7}$'),
  CONSTRAINT external_source_links_role_check
    CHECK (role IS NULL OR role IN ('context', 'spec', 'reference', 'evidence', 'next-action')),
  CONSTRAINT external_source_links_uri_check
    CHECK (uri ~ '^siyuan://blocks/\d{14}-[a-z0-9]{7}\?focus=1$'),
  CONSTRAINT external_source_links_id_length_check
    CHECK (char_length(id) <= 64),
  CONSTRAINT external_source_links_uri_length_check
    CHECK (char_length(uri) <= 128),
  CONSTRAINT external_source_links_label_length_check
    CHECK (label IS NULL OR char_length(label) <= 256),
  CONSTRAINT external_source_links_hpath_length_check
    CHECK (hpath IS NULL OR char_length(hpath) <= 1024)
);

ALTER TABLE public.external_source_links
  ADD COLUMN IF NOT EXISTS operation_id UUID;

CREATE INDEX IF NOT EXISTS external_source_links_user_id_cursor_idx
  ON public.external_source_links (user_id, id);

CREATE INDEX IF NOT EXISTS external_source_links_task_idx
  ON public.external_source_links (task_id, sort_order);

CREATE UNIQUE INDEX IF NOT EXISTS external_source_links_unique_active_target
  ON public.external_source_links (user_id, task_id, source_type, target_id)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS external_source_links_operation_id_unique_idx
  ON public.external_source_links (operation_id)
  WHERE operation_id IS NOT NULL;

COMMENT ON COLUMN public.external_source_links.operation_id IS
  'Client-generated idempotency key for the latest local-first external source link sync operation.';

CREATE OR REPLACE FUNCTION public.prevent_external_source_links_stale_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF OLD.updated_at IS NOT NULL
    AND NEW.updated_at IS NOT NULL
    AND OLD.updated_at > NEW.updated_at + interval '1 second'
  THEN
    RETURN OLD;
  END IF;

  IF OLD.deleted_at IS NOT NULL
    AND NEW.deleted_at IS NULL
    AND OLD.updated_at IS NOT NULL
    AND NEW.updated_at IS NOT NULL
    AND OLD.updated_at >= NEW.updated_at - interval '1 second'
  THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_external_source_links_stale_write()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_external_source_links_prevent_stale_write
  ON public.external_source_links;
CREATE TRIGGER trg_external_source_links_prevent_stale_write
  BEFORE UPDATE ON public.external_source_links
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_external_source_links_stale_write();

ALTER TABLE public.external_source_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.external_source_links FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS external_source_links_owner_select ON public.external_source_links;
DROP POLICY IF EXISTS external_source_links_owner_insert ON public.external_source_links;
DROP POLICY IF EXISTS external_source_links_owner_update ON public.external_source_links;
DROP POLICY IF EXISTS external_source_links_owner_delete ON public.external_source_links;

CREATE POLICY external_source_links_owner_select
  ON public.external_source_links
  FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.tasks task_row
      JOIN public.projects project_row ON project_row.id = task_row.project_id
      WHERE task_row.id = external_source_links.task_id
        AND project_row.owner_id = (SELECT auth.uid())
    )
  );

CREATE POLICY external_source_links_owner_insert
  ON public.external_source_links
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.tasks task_row
      JOIN public.projects project_row ON project_row.id = task_row.project_id
      WHERE task_row.id = external_source_links.task_id
        AND project_row.owner_id = (SELECT auth.uid())
    )
  );

CREATE POLICY external_source_links_owner_update
  ON public.external_source_links
  FOR UPDATE TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.tasks task_row
      JOIN public.projects project_row ON project_row.id = task_row.project_id
      WHERE task_row.id = external_source_links.task_id
        AND project_row.owner_id = (SELECT auth.uid())
    )
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.tasks task_row
      JOIN public.projects project_row ON project_row.id = task_row.project_id
      WHERE task_row.id = external_source_links.task_id
        AND project_row.owner_id = (SELECT auth.uid())
    )
  );

CREATE POLICY external_source_links_owner_delete
  ON public.external_source_links
  FOR DELETE TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.tasks task_row
      JOIN public.projects project_row ON project_row.id = task_row.project_id
      WHERE task_row.id = external_source_links.task_id
        AND project_row.owner_id = (SELECT auth.uid())
    )
  );

REVOKE ALL ON TABLE public.external_source_links FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.external_source_links TO authenticated;
GRANT ALL ON TABLE public.external_source_links TO service_role;

-- ============================================================
-- FINAL CONVERGENCE: 20260715017900 owner-scoped RLS
-- Keep this block after every historical migration fragment.
-- ============================================================

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects FORCE ROW LEVEL SECURITY;
ALTER TABLE public.focus_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.focus_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.routine_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.routine_tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.transcription_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transcription_usage FORCE ROW LEVEL SECURITY;
ALTER TABLE public.user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_preferences FORCE ROW LEVEL SECURITY;
ALTER TABLE public.purge_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purge_rate_limits FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "owner select" ON public.projects;
DROP POLICY IF EXISTS "owner insert" ON public.projects;
DROP POLICY IF EXISTS "owner update" ON public.projects;
DROP POLICY IF EXISTS "owner delete" ON public.projects;

CREATE POLICY "owner select" ON public.projects
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = owner_id);
CREATE POLICY "owner insert" ON public.projects
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = owner_id);
CREATE POLICY "owner update" ON public.projects
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = owner_id)
  WITH CHECK ((SELECT auth.uid()) = owner_id);
CREATE POLICY "owner delete" ON public.projects
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = owner_id AND deleted_at IS NULL);

DROP POLICY IF EXISTS "focus_sessions_select" ON public.focus_sessions;
DROP POLICY IF EXISTS "focus_sessions_insert" ON public.focus_sessions;
DROP POLICY IF EXISTS "focus_sessions_update" ON public.focus_sessions;
DROP POLICY IF EXISTS "focus_sessions_delete" ON public.focus_sessions;

CREATE POLICY "focus_sessions_select" ON public.focus_sessions
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);
CREATE POLICY "focus_sessions_insert" ON public.focus_sessions
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);
CREATE POLICY "focus_sessions_update" ON public.focus_sessions
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);
CREATE POLICY "focus_sessions_delete" ON public.focus_sessions
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "routine_tasks_update" ON public.routine_tasks;
CREATE POLICY "routine_tasks_update" ON public.routine_tasks
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "transcription_usage_update_policy" ON public.transcription_usage;
CREATE POLICY "transcription_usage_update_policy" ON public.transcription_usage
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "Users can view own preferences" ON public.user_preferences;
DROP POLICY IF EXISTS "Users can insert own preferences" ON public.user_preferences;
DROP POLICY IF EXISTS "Users can update own preferences" ON public.user_preferences;
DROP POLICY IF EXISTS "Users can delete own preferences" ON public.user_preferences;

CREATE POLICY "Users can view own preferences" ON public.user_preferences
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);
CREATE POLICY "Users can insert own preferences" ON public.user_preferences
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);
CREATE POLICY "Users can update own preferences" ON public.user_preferences
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);
CREATE POLICY "Users can delete own preferences" ON public.user_preferences
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "purge_rate_limits_own" ON public.purge_rate_limits;

REVOKE ALL ON TABLE public.projects FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.projects TO authenticated;
GRANT ALL ON TABLE public.projects TO service_role;

REVOKE ALL ON TABLE public.focus_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.focus_sessions TO authenticated;
GRANT ALL ON TABLE public.focus_sessions TO service_role;

REVOKE ALL ON TABLE public.routine_tasks FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.routine_tasks TO authenticated;
GRANT ALL ON TABLE public.routine_tasks TO service_role;

REVOKE ALL ON TABLE public.transcription_usage FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.transcription_usage TO authenticated;
GRANT ALL ON TABLE public.transcription_usage TO service_role;

REVOKE ALL ON TABLE public.user_preferences FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_preferences TO authenticated;
GRANT ALL ON TABLE public.user_preferences TO service_role;

REVOKE ALL ON TABLE public.purge_rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.purge_rate_limits TO service_role;

-- ============================================================
-- FINAL CONVERGENCE: 20260715018000 core sync table privileges
-- ============================================================

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;

REVOKE ALL ON TABLE public.tasks, public.connections
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.tasks, public.connections
  TO authenticated;
GRANT ALL ON TABLE public.tasks, public.connections TO service_role;

REVOKE ALL ON TABLE public.task_tombstones, public.connection_tombstones
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT
  ON TABLE public.task_tombstones, public.connection_tombstones
  TO authenticated;
GRANT ALL ON TABLE public.task_tombstones, public.connection_tombstones TO service_role;

REVOKE ALL ON TABLE public.active_tasks, public.active_connections
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.active_tasks, public.active_connections TO authenticated;

-- ============================================================
-- FINAL CONVERGENCE: 20260715018100 default function execute privileges
-- ============================================================

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================
-- FINAL CONVERGENCE: 20260715019000 attachment internal table privileges
-- ============================================================

ALTER TABLE public.attachment_scans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_scans FORCE ROW LEVEL SECURITY;
ALTER TABLE public.quarantined_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quarantined_files FORCE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_cleanup_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_cleanup_jobs FORCE ROW LEVEL SECURITY;

REVOKE ALL
  ON TABLE public.attachment_scans,
           public.quarantined_files,
           public.attachment_cleanup_jobs
  FROM PUBLIC, anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.attachment_scans,
           public.quarantined_files,
           public.attachment_cleanup_jobs
  TO service_role;

-- ============================================================
-- FINAL CONVERGENCE: 20260715019200 cleanup logs cursor and privileges
-- ============================================================

ALTER TABLE public.cleanup_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cleanup_logs FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.cleanup_logs
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON TABLE public.cleanup_logs TO service_role;

-- ============================================================
-- FINAL CONVERGENCE: 20260716000900 function execute privilege convergence
-- ============================================================

DO $$
DECLARE
  function_signature text;
BEGIN
  FOREACH function_signature IN ARRAY ARRAY[
    'public.current_user_id()',
    'public.user_is_project_owner(uuid)',
    'public.user_has_project_access(uuid)',
    'public.user_accessible_project_ids()'
  ]
  LOOP
    IF to_regprocedure(function_signature) IS NULL THEN
      CONTINUE;
    END IF;

    function_signature := to_regprocedure(function_signature)::text;

    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', function_signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', function_signature);
  END LOOP;
END;
$$;

DO $$
DECLARE
  function_signature text;
BEGIN
  FOREACH function_signature IN ARRAY ARRAY[
    'public.update_updated_at_column()',
    'public.trigger_set_updated_at()',
    'public.user_preferences_keep_latest_backup_proof()',
    'public.prevent_tombstoned_connection_writes()',
    'public.record_connection_tombstone()',
    'public.prevent_tombstoned_task_writes()',
    'public.check_version_increment()',
    'public.validate_task_data()',
    'public.update_attachment_scans_timestamp()',
    'public.prevent_soft_deleted_row_resurrection()',
    'public.cleanup_cron_job_run_details(interval)'
  ]
  LOOP
    IF to_regprocedure(function_signature) IS NULL THEN
      CONTINUE;
    END IF;

    function_signature := to_regprocedure(function_signature)::text;

    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', function_signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', function_signature);
  END LOOP;
END;
$$;

-- ============================================================
-- FINAL CONVERGENCE: 20260716001000 widget notify bounded fanout RPC
-- ============================================================

CREATE OR REPLACE FUNCTION public.list_widget_notify_devices(
  p_user_id UUID,
  p_limit INTEGER DEFAULT 100
)
RETURNS TABLE (
  id UUID,
  binding_generation INTEGER,
  installation_id TEXT,
  capabilities JSONB,
  push_token TEXT,
  expires_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT
    device.id,
    device.binding_generation,
    device.installation_id,
    device.capabilities,
    device.push_token,
    device.expires_at
  FROM public.widget_devices AS device
  WHERE p_user_id IS NOT NULL
    AND device.user_id = p_user_id
    AND device.platform = 'android-widget'
    AND device.revoked_at IS NULL
    AND device.expires_at > NOW()
    AND NULLIF(BTRIM(device.push_token), '') IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.widget_instances AS instance
      WHERE instance.user_id = p_user_id
        AND instance.platform = 'android-widget'
        AND instance.device_id = device.id
        AND instance.binding_generation = device.binding_generation
        AND instance.uninstalled_at IS NULL
    )
  ORDER BY device.last_seen_at DESC, device.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100);
$$;

REVOKE ALL ON FUNCTION public.list_widget_notify_devices(UUID, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.list_widget_notify_devices(UUID, INTEGER)
  TO service_role;

COMMENT ON FUNCTION public.list_widget_notify_devices(UUID, INTEGER) IS
  'Returns at most 100 recently active Android widget devices with a current instance binding.';

-- ============================================================
-- FINAL CONVERGENCE: 20260716001100 foreign key index coverage
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_task_tombstones_deleted_by
  ON public.task_tombstones (deleted_by)
  WHERE deleted_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_connection_tombstones_deleted_by
  ON public.connection_tombstones (deleted_by)
  WHERE deleted_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_routine_completions_routine_id
  ON public.routine_completions (routine_id);

CREATE INDEX IF NOT EXISTS idx_routine_completion_events_routine_id
  ON public.routine_completion_events (routine_id);

-- ============================================================
-- FINAL CONVERGENCE: 20260716001200 default sequence privileges
-- ============================================================

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public
  FROM PUBLIC, anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- ============================================================
-- FINAL CONVERGENCE: 20260716001300 sync internal table FORCE RLS
-- ============================================================

ALTER TABLE public.sync_operation_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_operation_log FORCE ROW LEVEL SECURITY;

ALTER TABLE public.sync_protocol_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_protocol_state FORCE ROW LEVEL SECURITY;

-- Legacy unbounded project-head RPC retired after bounded keyset convergence.

ALTER FUNCTION public.list_project_heads_since(TIMESTAMPTZ) SECURITY INVOKER;
ALTER FUNCTION public.list_project_heads_since(TIMESTAMPTZ) STABLE;

REVOKE ALL ON FUNCTION public.list_project_heads_since(TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.list_project_heads_since(TIMESTAMPTZ) IS
  '已退役的 owner-only 无界项目头聚合；客户端使用 list_project_heads_page';

CREATE OR REPLACE FUNCTION public.list_project_heads_page(
  p_since TIMESTAMPTZ,
  p_until TIMESTAMPTZ,
  p_after_updated_at TIMESTAMPTZ,
  p_after_project_id UUID,
  p_limit INTEGER
)
RETURNS TABLE (
  project_id UUID,
  updated_at TIMESTAMPTZ,
  version INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
BEGIN
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF p_until IS NULL THEN
    RAISE EXCEPTION 'p_until is required' USING ERRCODE = '22023';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'p_limit must be between 1 and 100' USING ERRCODE = '22023';
  END IF;

  IF (p_after_updated_at IS NULL) <> (p_after_project_id IS NULL) THEN
    RAISE EXCEPTION 'project-head cursor values must both be null or non-null'
      USING ERRCODE = '22023';
  END IF;

  IF p_since IS NOT NULL AND p_until < p_since THEN
    RAISE EXCEPTION 'p_until must not precede p_since' USING ERRCODE = '22023';
  END IF;

  IF p_after_updated_at IS NOT NULL AND p_after_updated_at > p_until THEN
    RAISE EXCEPTION 'project-head cursor exceeds p_until' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH project_changes AS (
    SELECT
      project.id AS project_id,
      GREATEST(
        COALESCE(project.updated_at, '-infinity'::TIMESTAMPTZ),
        COALESCE((
          SELECT MAX(task.updated_at)
          FROM public.tasks AS task
          WHERE task.project_id = project.id
        ), '-infinity'::TIMESTAMPTZ),
        COALESCE((
          SELECT MAX(connection.updated_at)
          FROM public.connections AS connection
          WHERE connection.project_id = project.id
        ), '-infinity'::TIMESTAMPTZ),
        COALESCE((
          SELECT MAX(task_tombstone.deleted_at)
          FROM public.task_tombstones AS task_tombstone
          WHERE task_tombstone.project_id = project.id
        ), '-infinity'::TIMESTAMPTZ),
        COALESCE((
          SELECT MAX(connection_tombstone.deleted_at)
          FROM public.connection_tombstones AS connection_tombstone
          WHERE connection_tombstone.project_id = project.id
        ), '-infinity'::TIMESTAMPTZ)
      ) AS updated_at,
      COALESCE(project.version, 1)::INTEGER AS version
    FROM public.projects AS project
    WHERE project.owner_id = v_user_id
      AND project.deleted_at IS NULL
  )
  SELECT
    pc.project_id,
    pc.updated_at,
    pc.version
  FROM project_changes AS pc
  WHERE pc.updated_at > COALESCE(p_since, '-infinity'::TIMESTAMPTZ)
    AND pc.updated_at <= p_until
    AND (
      p_after_updated_at IS NULL
      OR (pc.updated_at, pc.project_id) > (p_after_updated_at, p_after_project_id)
    )
  ORDER BY pc.updated_at ASC, pc.project_id ASC
  LIMIT p_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.list_project_heads_page(TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, UUID, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.list_project_heads_page(TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, UUID, INTEGER)
  TO authenticated;

COMMENT ON FUNCTION public.list_project_heads_page(TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, UUID, INTEGER) IS
  '每页最多 100 个 owner 项目头；使用固定水位上界与 updated_at/project_id keyset 游标';

-- Legacy user-project metadata aggregate retired after keyset convergence.

ALTER FUNCTION public.get_user_projects_meta(TIMESTAMPTZ) SECURITY INVOKER;
ALTER FUNCTION public.get_user_projects_meta(TIMESTAMPTZ) STABLE;

REVOKE ALL ON FUNCTION public.get_user_projects_meta(TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.get_user_projects_meta(TIMESTAMPTZ) IS
  '已退役的 owner-only 用户项目元数据聚合；客户端使用 keyset 项目查询与 list_project_heads_page';

-- Legacy dashboard stats RPC retired after local-state convergence.

ALTER FUNCTION public.get_dashboard_stats() SECURITY INVOKER;
ALTER FUNCTION public.get_dashboard_stats() STABLE;

REVOKE ALL ON FUNCTION public.get_dashboard_stats()
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.get_dashboard_stats() IS
  '已退役的 owner-only Dashboard 统计聚合；客户端从本地项目状态计算统计';

-- Legacy service-role mutation RPCs retired after internal-owner convergence.

REVOKE ALL ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v3(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.increment_routine_completion(uuid, uuid, date)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.safe_delete_tasks(uuid[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v2(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.append_task_attachment(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.remove_task_attachment(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid) IS
  'owner-only 旧任务批量 helper；Data API 入口为 sync_upsert_task';
COMMENT ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) IS
  'owner-only 旧永久删除 helper；Data API 入口为 sync_delete_tasks';
COMMENT ON FUNCTION public.increment_routine_completion(uuid, uuid, date) IS
  'owner-only 旧日常完成 helper；Data API 入口为 sync_increment_routine_completion';
COMMENT ON FUNCTION public.safe_delete_tasks(uuid[], uuid) IS
  'owner-only 旧软删除 helper；Data API 入口为 sync_delete_tasks';
COMMENT ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) IS
  'owner-only 旧永久删除兼容 helper，仅保留诊断用途';
COMMENT ON FUNCTION public.append_task_attachment(uuid, jsonb) IS
  'owner-only 旧附件追加 helper；客户端变更走 durable sync';
COMMENT ON FUNCTION public.remove_task_attachment(uuid, text) IS
  'owner-only 旧附件移除 helper；客户端变更走 durable cleanup';

-- Legacy admin and tombstone RPCs retired after durable replacement convergence.

REVOKE ALL ON FUNCTION public.cleanup_deleted_attachments(integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.migrate_project_data_to_v2(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.migrate_all_projects_to_v2()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_tasks(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_task_tombstoned(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.is_connection_tombstoned(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.cleanup_deleted_attachments(integer) IS
  'owner-only 旧附件扫描清理；durable 清理使用 attachment cleanup outbox';
COMMENT ON FUNCTION public.migrate_project_data_to_v2(uuid) IS
  'owner-only 单项目 v1-to-v2 恢复 helper，仅用于有界迁移工具';
COMMENT ON FUNCTION public.migrate_all_projects_to_v2() IS
  'owner-only 全项目 v1-to-v2 恢复 helper，仅用于受控维护';
COMMENT ON FUNCTION public.purge_tasks(uuid[]) IS
  'owner-only 旧永久删除 helper；authenticated Data API 入口为 sync_delete_tasks';
COMMENT ON FUNCTION public.is_task_tombstoned(uuid) IS
  'owner-only 旧单点探测；authenticated 有界入口为 batch_get_tombstones';
COMMENT ON FUNCTION public.is_connection_tombstoned(uuid) IS
  'owner-only 旧单点探测；authenticated 有界入口为 batch_get_tombstones';

-- Internal sync and trigger helpers converged to owner-only execution.

REVOKE ALL ON FUNCTION public.soft_delete_project(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_operation_log_fill_payload_digest()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sync_canonical_payload_digest(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.record_sync_write_quarantine(uuid, uuid, text, uuid, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.prevent_black_box_content_loss()
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.soft_delete_project(uuid) IS
  'owner-only 项目删除 helper；authenticated 客户端使用 sync_delete_project';
COMMENT ON FUNCTION public.sync_operation_log_fill_payload_digest() IS
  'owner-only sync_operation_log payload digest 触发器函数';
COMMENT ON FUNCTION public.sync_canonical_payload_digest(jsonb) IS
  'owner-only quarantine-aware sync canonical digest helper';
COMMENT ON FUNCTION public.record_sync_write_quarantine(uuid, uuid, text, uuid, text, text, text, jsonb) IS
  'owner-only 隔离记录 helper，由 guarded sync write 函数内部调用';
COMMENT ON FUNCTION public.prevent_black_box_content_loss() IS
  'owner-only black-box 内容防丢触发器函数';

-- DR maintenance cron jobs converged after bounded cleanup functions.

DO $cron_jobs$
DECLARE
  v_job RECORD;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'Skipping DR maintenance cron convergence; pg_cron job table is absent.';
  ELSIF to_regprocedure('public.purge_expired_sync_write_quarantine()') IS NULL
    OR to_regprocedure('public.archive_old_task_change_audit(interval)') IS NULL
  THEN
    RAISE NOTICE 'Skipping DR maintenance cron convergence; target functions are absent.';
  ELSE
    FOR v_job IN
      SELECT jobid
      FROM cron.job
      WHERE jobname IN (
        'nanoflow-sync-write-quarantine-gc',
        'nanoflow-task-change-audit-archive'
      )
    LOOP
      PERFORM cron.unschedule(v_job.jobid);
    END LOOP;

    PERFORM cron.schedule(
      'nanoflow-sync-write-quarantine-gc',
      '0 3 * * *',
      $cmd$SELECT public.purge_expired_sync_write_quarantine();$cmd$
    );

    PERFORM cron.schedule(
      'nanoflow-task-change-audit-archive',
      '30 3 * * *',
      $cmd$SELECT public.archive_old_task_change_audit(INTERVAL '180 days');$cmd$
    );
  END IF;
END
$cron_jobs$;

-- Core retention cron jobs converged across fresh-init and upgrades.

DO $core_retention_cron$
DECLARE
  v_job RECORD;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'Skipping core retention cron convergence; pg_cron job table is absent.';
  ELSIF to_regprocedure('public.cleanup_old_deleted_tasks()') IS NULL
    OR to_regprocedure('public.cleanup_old_deleted_connections()') IS NULL
    OR to_regprocedure('public.cleanup_old_logs()') IS NULL
  THEN
    RAISE NOTICE 'Skipping core retention cron convergence; target functions are absent.';
  ELSE
    FOR v_job IN
      SELECT jobid
      FROM cron.job
      WHERE jobname IN (
        'nanoflow-cleanup-deleted-tasks',
        'nanoflow-cleanup-deleted-connections',
        'nanoflow-cleanup-logs'
      )
    LOOP
      PERFORM cron.unschedule(v_job.jobid);
    END LOOP;

    PERFORM cron.schedule(
      'nanoflow-cleanup-deleted-tasks',
      '10 3 * * *',
      $job$SELECT public.cleanup_old_deleted_tasks();$job$
    );

    PERFORM cron.schedule(
      'nanoflow-cleanup-deleted-connections',
      '20 3 * * *',
      $job$SELECT public.cleanup_old_deleted_connections();$job$
    );

    PERFORM cron.schedule(
      'nanoflow-cleanup-logs',
      '30 3 * * *',
      $job$SELECT public.cleanup_old_logs();$job$
    );
  END IF;
END
$core_retention_cron$;

-- Scheduled maintenance functions converged to pg_cron owner-only execution.

REVOKE ALL ON FUNCTION public.cleanup_old_deleted_tasks()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_old_deleted_connections()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_old_logs()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_cron_job_run_details(interval)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_expired_sync_write_quarantine()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.archive_old_task_change_audit(interval)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.cleanup_old_deleted_tasks() IS
  'owner-only 有界清理，由 nanoflow-cleanup-deleted-tasks 调用';
COMMENT ON FUNCTION public.cleanup_old_deleted_connections() IS
  'owner-only 有界清理，由 nanoflow-cleanup-deleted-connections 调用';
COMMENT ON FUNCTION public.cleanup_old_logs() IS
  'owner-only 有界清理，由 nanoflow-cleanup-logs 调用';
COMMENT ON FUNCTION public.cleanup_personal_retention_artifacts() IS
  'owner-only 有界清理，由 nanoflow-personal-retention 调用';
COMMENT ON FUNCTION public.cleanup_cron_job_run_details(interval) IS
  'owner-only 有界清理，由 nanoflow-cron-log-retention 调用';
COMMENT ON FUNCTION public.purge_expired_sync_write_quarantine() IS
  'owner-only 有界清理，由 nanoflow-sync-write-quarantine-gc 调用';
COMMENT ON FUNCTION public.archive_old_task_change_audit(interval) IS
  'owner-only 有界归档，由 nanoflow-task-change-audit-archive 调用';

-- FINAL CONVERGENCE: 20260716015618 redundant index convergence

DO $redundant_index_convergence$
DECLARE
  target RECORD;
  replacement_index REGCLASS;
  replacement_valid BOOLEAN;
  replacement_ready BOOLEAN;
  replacement_btree BOOLEAN;
  replacement_single_key BOOLEAN;
  replacement_columns NAME[];
  predicate_sql TEXT;
  tombstone_primary_valid BOOLEAN;
  tombstone_primary_ready BOOLEAN;
  tombstone_primary BOOLEAN;
  tombstone_primary_btree BOOLEAN;
  tombstone_primary_single_key BOOLEAN;
  tombstone_primary_columns NAME[];
BEGIN
  FOR target IN
    SELECT *
    FROM (
      VALUES
        ('idx_connections_deleted_at_cleanup', 'connections', ARRAY['deleted_at']::NAME[], true),
        ('idx_connections_project', 'connections', ARRAY['project_id']::NAME[], false),
        ('idx_tasks_deleted_cleanup', 'tasks', ARRAY['deleted_at']::NAME[], true)
    ) AS replacement(index_name, table_name, expected_columns, requires_not_null_predicate)
  LOOP
    replacement_index := to_regclass(format('%I.%I', 'public', target.index_name));
    replacement_valid := false;
    replacement_ready := false;
    replacement_btree := false;
    replacement_single_key := false;
    replacement_columns := NULL;
    predicate_sql := NULL;

    SELECT
      index_row.indisvalid,
      index_row.indisready,
      access_method.amname = 'btree',
      index_row.indnkeyatts = 1,
      array_agg(attribute_row.attname ORDER BY key_column.ordinality),
      pg_get_expr(index_row.indpred, index_row.indrelid)
    INTO
      replacement_valid,
      replacement_ready,
      replacement_btree,
      replacement_single_key,
      replacement_columns,
      predicate_sql
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    CROSS JOIN LATERAL unnest(index_row.indkey)
      WITH ORDINALITY AS key_column(attnum, ordinality)
    JOIN pg_attribute AS attribute_row
      ON attribute_row.attrelid = index_row.indrelid
     AND attribute_row.attnum = key_column.attnum
    WHERE index_row.indexrelid = replacement_index
      AND index_row.indrelid = to_regclass(format('%I.%I', 'public', target.table_name))
      AND key_column.ordinality <= index_row.indnkeyatts
    GROUP BY
      index_row.indisvalid,
      index_row.indisready,
      access_method.amname,
      index_row.indnkeyatts,
      index_row.indpred,
      index_row.indrelid;

    IF NOT COALESCE(replacement_valid, false)
      OR NOT COALESCE(replacement_ready, false)
      OR NOT COALESCE(replacement_btree, false)
      OR NOT COALESCE(replacement_single_key, false)
      OR replacement_columns IS DISTINCT FROM target.expected_columns
      OR (
        target.requires_not_null_predicate
        AND (
          predicate_sql IS NULL
          OR predicate_sql NOT ILIKE '%deleted_at%IS NOT NULL%'
        )
      )
      OR (
        NOT target.requires_not_null_predicate
        AND predicate_sql IS NOT NULL
      )
    THEN
      RAISE EXCEPTION 'redundant index replacement is missing or invalid'
        USING DETAIL = format(
          'Index public.%I valid=%s ready=%s btree=%s single_key=%s columns=%s predicate=%s',
          target.index_name,
          replacement_valid,
          replacement_ready,
          replacement_btree,
          replacement_single_key,
          replacement_columns,
          predicate_sql
        );
    END IF;
  END LOOP;

  SELECT
    index_row.indisvalid,
    index_row.indisready,
    index_row.indisprimary,
    access_method.amname = 'btree',
    index_row.indnkeyatts = 1,
    array_agg(attribute_row.attname ORDER BY key_column.ordinality)
  INTO
    tombstone_primary_valid,
    tombstone_primary_ready,
    tombstone_primary,
    tombstone_primary_btree,
    tombstone_primary_single_key,
    tombstone_primary_columns
  FROM pg_index AS index_row
  JOIN pg_class AS index_relation
    ON index_relation.oid = index_row.indexrelid
  JOIN pg_am AS access_method
    ON access_method.oid = index_relation.relam
  CROSS JOIN LATERAL unnest(index_row.indkey)
    WITH ORDINALITY AS key_column(attnum, ordinality)
  JOIN pg_attribute AS attribute_row
    ON attribute_row.attrelid = index_row.indrelid
   AND attribute_row.attnum = key_column.attnum
  WHERE index_row.indrelid = to_regclass('public.task_tombstones')
    AND index_row.indisprimary
    AND index_row.indpred IS NULL
    AND key_column.ordinality <= index_row.indnkeyatts
  GROUP BY
    index_row.indisvalid,
    index_row.indisready,
    index_row.indisprimary,
    access_method.amname,
    index_row.indnkeyatts;

  IF NOT COALESCE(tombstone_primary_valid, false)
    OR NOT COALESCE(tombstone_primary_ready, false)
    OR NOT COALESCE(tombstone_primary, false)
    OR NOT COALESCE(tombstone_primary_btree, false)
    OR NOT COALESCE(tombstone_primary_single_key, false)
    OR tombstone_primary_columns IS DISTINCT FROM ARRAY['task_id']::NAME[]
  THEN
    RAISE EXCEPTION 'task_tombstones primary key is missing or invalid'
      USING DETAIL = format(
        'valid=%s ready=%s primary=%s btree=%s single_key=%s columns=%s',
        tombstone_primary_valid,
        tombstone_primary_ready,
        tombstone_primary,
        tombstone_primary_btree,
        tombstone_primary_single_key,
        tombstone_primary_columns
      );
  END IF;
END
$redundant_index_convergence$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.idx_connections_deleted_cleanup;
DROP INDEX IF EXISTS public.idx_connections_project_id;
DROP INDEX IF EXISTS public.idx_task_tombstones_task_id;
DROP INDEX IF EXISTS public.idx_tasks_deleted_at;
SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260531120000 secure diagnostic view parity

CREATE OR REPLACE VIEW public.project_structure_audit
WITH (security_invoker = true)
AS
SELECT
  p.owner_id,
  p.id AS project_id,
  p.title,
  count(t.id) FILTER (WHERE t.deleted_at IS NULL) AS active_tasks,
  count(t.id) FILTER (WHERE t.deleted_at IS NULL AND t.stage IS NULL) AS stage_null,
  count(t.id) FILTER (WHERE t.deleted_at IS NULL AND t.parent_id IS NOT NULL) AS child_tasks,
  count(t.id) FILTER (
    WHERE t.deleted_at IS NULL
      AND COALESCE(t.content, '') = COALESCE(t.title, '')
  ) AS content_equals_title,
  max(t.updated_at) AS last_task_update
FROM public.projects p
LEFT JOIN public.tasks t ON t.project_id = p.id
WHERE p.deleted_at IS NULL
GROUP BY p.owner_id, p.id, p.title;

REVOKE ALL ON public.project_structure_audit FROM PUBLIC, anon;
GRANT SELECT ON public.project_structure_audit TO authenticated;

CREATE OR REPLACE VIEW public.stage_null_recovery_diagnostics
WITH (security_invoker = true)
AS
WITH active AS (
  SELECT t.*, p.owner_id
  FROM public.tasks t
  JOIN public.projects p ON p.id = t.project_id
  WHERE p.deleted_at IS NULL
    AND t.deleted_at IS NULL
)
SELECT
  a.owner_id,
  a.project_id,
  a.id AS task_id,
  a.title,
  (COALESCE(a.content, '') = COALESCE(a.title, '')) AS materialized_sig,
  a.updated_at,
  COALESCE(child.child_n, 0) AS child_n,
  child.child_stages,
  a.parent_id,
  parent.stage AS parent_stage,
  COALESCE(soft_deleted.soft_deleted_stage_candidates, 0) AS soft_deleted_stage_candidates,
  COALESCE(audit.audit_preimage_candidates, 0) AS audit_preimage_candidates,
  CASE
    WHEN COALESCE(child.child_n, 0) > 0 THEN 'S1'
    WHEN COALESCE(soft_deleted.soft_deleted_stage_candidates, 0) > 0 THEN 'S2'
    WHEN COALESCE(audit.audit_preimage_candidates, 0) > 0 THEN 'S3'
    ELSE 'S4'
  END AS evidence_class
FROM active a
LEFT JOIN active parent ON parent.id = a.parent_id
LEFT JOIN LATERAL (
  SELECT count(*) AS child_n, array_agg(DISTINCT c.stage) AS child_stages
  FROM active c
  WHERE c.parent_id = a.id
) child ON true
LEFT JOIN LATERAL (
  SELECT count(*) AS soft_deleted_stage_candidates
  FROM public.tasks d
  WHERE d.project_id = a.project_id
    AND d.deleted_at IS NOT NULL
    AND d.title = a.title
    AND d.stage IS NOT NULL
) soft_deleted ON true
LEFT JOIN LATERAL (
  SELECT count(*) AS audit_preimage_candidates
  FROM public.task_change_audit audit
  WHERE audit.task_id = a.id
    AND audit.old_stage IS NOT NULL
) audit ON true
WHERE a.stage IS NULL;

REVOKE ALL ON public.stage_null_recovery_diagnostics FROM PUBLIC, anon;
GRANT SELECT ON public.stage_null_recovery_diagnostics TO authenticated;

-- FINAL CONVERGENCE: 20260716024708 diagnostic view privilege convergence

SET LOCAL lock_timeout = '2s';

REVOKE ALL ON TABLE
  public.project_structure_audit,
  public.stage_null_recovery_diagnostics
FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
  public.project_structure_audit,
  public.stage_null_recovery_diagnostics
TO authenticated;

SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260716031311 black-box status NOT NULL convergence

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $black_box_status_preflight$
DECLARE
  null_row_count BIGINT;
BEGIN
  SELECT count(*)
  INTO null_row_count
  FROM public.black_box_entries
  WHERE is_read IS NULL
     OR is_completed IS NULL
     OR is_archived IS NULL
     OR snooze_count IS NULL;

  IF null_row_count > 10000 THEN
    RAISE EXCEPTION 'black_box_entries status NULL backfill exceeds safe migration limit'
      USING DETAIL = format('null_row_count=%s limit=10000', null_row_count),
            HINT = 'Export affected rows and backfill them in reviewed batches before retrying.';
  END IF;
END
$black_box_status_preflight$;

ALTER TABLE public.black_box_entries
  DROP CONSTRAINT IF EXISTS black_box_entries_status_fields_not_null;

ALTER TABLE public.black_box_entries
  ADD CONSTRAINT black_box_entries_status_fields_not_null
  CHECK (
    is_read IS NOT NULL
    AND is_completed IS NOT NULL
    AND is_archived IS NOT NULL
    AND snooze_count IS NOT NULL
  ) NOT VALID;

UPDATE public.black_box_entries
SET
  is_read = COALESCE(is_read, false),
  is_completed = COALESCE(is_completed, false),
  is_archived = COALESCE(is_archived, false),
  snooze_count = COALESCE(snooze_count, 0)
WHERE is_read IS NULL
   OR is_completed IS NULL
   OR is_archived IS NULL
   OR snooze_count IS NULL;

ALTER TABLE public.black_box_entries
  VALIDATE CONSTRAINT black_box_entries_status_fields_not_null;

ALTER TABLE public.black_box_entries
  ALTER COLUMN is_read SET DEFAULT false,
  ALTER COLUMN is_read SET NOT NULL,
  ALTER COLUMN is_completed SET DEFAULT false,
  ALTER COLUMN is_completed SET NOT NULL,
  ALTER COLUMN is_archived SET DEFAULT false,
  ALTER COLUMN is_archived SET NOT NULL,
  ALTER COLUMN snooze_count SET DEFAULT 0,
  ALTER COLUMN snooze_count SET NOT NULL;

ALTER TABLE public.black_box_entries
  DROP CONSTRAINT black_box_entries_status_fields_not_null;

SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260716033440 focus session state required insert convergence

SET LOCAL lock_timeout = '2s';

ALTER TABLE public.focus_sessions
  ALTER COLUMN session_state DROP DEFAULT;

SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260728000200 focus sessions started_at required insert convergence

SET LOCAL lock_timeout = '2s';

ALTER TABLE public.focus_sessions
  ALTER COLUMN started_at DROP DEFAULT;

SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260716043500 widget operational retention

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE INDEX IF NOT EXISTS idx_widget_notify_events_retention
  ON public.widget_notify_events (processed_at, webhook_id);

CREATE INDEX IF NOT EXISTS idx_widget_request_rate_limits_retention
  ON public.widget_request_rate_limits (updated_at, scope_type, scope_key);

CREATE OR REPLACE FUNCTION public.cleanup_widget_operational_state(
  p_retention INTERVAL DEFAULT INTERVAL '30 days',
  p_batch_size INTEGER DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_notify_events_deleted INTEGER := 0;
  v_rate_limits_deleted INTEGER := 0;
  v_result JSONB;
BEGIN
  IF p_retention IS NULL
    OR p_retention < INTERVAL '1 day'
    OR p_retention > INTERVAL '365 days'
  THEN
    RAISE EXCEPTION 'widget retention must be between 1 and 365 days'
      USING ERRCODE = '22023';
  END IF;

  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'widget retention batch size must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;

  WITH expired_events AS MATERIALIZED (
    SELECT events.ctid AS row_ctid
    FROM public.widget_notify_events AS events
    WHERE events.processed_at < v_now - p_retention
    ORDER BY events.processed_at, events.webhook_id
    FOR UPDATE OF events SKIP LOCKED
    LIMIT p_batch_size
  ),
  deleted AS (
    DELETE FROM public.widget_notify_events AS events
    WHERE events.ctid IN (
      SELECT expired_events.row_ctid
      FROM expired_events
    )
    RETURNING 1
  )
  SELECT count(*)::INTEGER
  INTO v_notify_events_deleted
  FROM deleted;

  WITH expired_limits AS MATERIALIZED (
    SELECT limits.ctid AS row_ctid
    FROM public.widget_request_rate_limits AS limits
    WHERE limits.updated_at < v_now - p_retention
      AND (limits.blocked_until IS NULL OR limits.blocked_until <= v_now)
    ORDER BY limits.updated_at, limits.scope_type, limits.scope_key
    FOR UPDATE OF limits SKIP LOCKED
    LIMIT p_batch_size
  ),
  deleted AS (
    DELETE FROM public.widget_request_rate_limits AS limits
    WHERE limits.ctid IN (
      SELECT expired_limits.row_ctid
      FROM expired_limits
    )
    RETURNING 1
  )
  SELECT count(*)::INTEGER
  INTO v_rate_limits_deleted
  FROM deleted;

  v_result := pg_catalog.jsonb_build_object(
    'widget_notify_events_deleted', v_notify_events_deleted,
    'widget_request_rate_limits_deleted', v_rate_limits_deleted,
    'retention_seconds', EXTRACT(EPOCH FROM p_retention)::BIGINT,
    'batch_limit', p_batch_size,
    'cleanup_time', v_now
  );

  IF v_notify_events_deleted + v_rate_limits_deleted > 0 THEN
    INSERT INTO public.cleanup_logs (type, details, created_at)
    VALUES ('widget_operational_retention', v_result, v_now);
  END IF;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.cleanup_widget_operational_state(INTERVAL, INTEGER) IS
  'Deletes bounded 30-day Widget operational state and is callable only by the database owner/pg_cron.';

REVOKE ALL ON FUNCTION public.cleanup_widget_operational_state(INTERVAL, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;

DO $widget_operational_retention_cron$
DECLARE
  v_job RECORD;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'Skipping Widget operational retention schedule; pg_cron job table is absent.';
  ELSIF to_regprocedure('public.cleanup_widget_operational_state(interval,integer)') IS NULL THEN
    RAISE NOTICE 'Skipping Widget operational retention schedule; cleanup function is absent.';
  ELSE
    FOR v_job IN
      SELECT jobid
      FROM cron.job
      WHERE jobname = 'nanoflow-widget-operational-retention'
    LOOP
      PERFORM cron.unschedule(v_job.jobid);
    END LOOP;

    PERFORM cron.schedule(
      'nanoflow-widget-operational-retention',
      '40 3 * * *',
      $job$SELECT public.cleanup_widget_operational_state();$job$
    );
  END IF;
END
$widget_operational_retention_cron$;

SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;


-- FINAL CONVERGENCE: 20260716052000 routine task keyset index

CREATE INDEX IF NOT EXISTS idx_routine_tasks_user_updated_id
  ON public.routine_tasks (user_id, updated_at, id);

DROP INDEX IF EXISTS public.idx_routine_tasks_user_updated;


-- FINAL CONVERGENCE: 20260718003000 project metadata keyset index

CREATE INDEX IF NOT EXISTS idx_projects_owner_updated_id
  ON public.projects (owner_id, updated_at, id);

DROP INDEX IF EXISTS public.idx_projects_owner_id_updated;


-- FINAL CONVERGENCE: 20260718003100 task tombstone keyset pagination

CREATE INDEX IF NOT EXISTS idx_task_tombstones_project_deleted_task
  ON public.task_tombstones (project_id, deleted_at, task_id);

DROP INDEX IF EXISTS public.idx_task_tombstones_project_deleted_desc;
DROP INDEX IF EXISTS public.idx_task_tombstones_project_id;


-- FINAL CONVERGENCE: 20260718003200 tasks created_at keyset convergence

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.tasks
  ALTER COLUMN created_at SET DEFAULT now();

ALTER TABLE public.tasks
  DROP CONSTRAINT IF EXISTS tasks_created_at_not_null_convergence;

ALTER TABLE public.tasks
  ADD CONSTRAINT tasks_created_at_not_null_convergence
  CHECK (created_at IS NOT NULL) NOT VALID;

DO $tasks_created_at_preflight$
DECLARE
  null_row_count BIGINT;
BEGIN
  SELECT count(*)
  INTO null_row_count
  FROM public.tasks
  WHERE created_at IS NULL;

  IF null_row_count > 10000 THEN
    RAISE EXCEPTION 'tasks.created_at NULL backfill exceeds safe migration limit'
      USING DETAIL = format('null_row_count=%s limit=10000', null_row_count),
            HINT = 'Export affected tasks and backfill them in reviewed batches before retrying.';
  END IF;
END
$tasks_created_at_preflight$;

UPDATE public.tasks
SET created_at = COALESCE(created_at, updated_at, now())
WHERE created_at IS NULL;

ALTER TABLE public.tasks
  VALIDATE CONSTRAINT tasks_created_at_not_null_convergence;

ALTER TABLE public.tasks
  ALTER COLUMN created_at SET NOT NULL;

ALTER TABLE public.tasks
  DROP CONSTRAINT tasks_created_at_not_null_convergence;

SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- FRESH-INIT PRELUDE: materialize the full mutation implementations that the
-- stable replay wrappers delegate to. Upgrade installs already obtained these
-- targets from 20260628193000; a consolidated bootstrap must create them here.

SET LOCAL lock_timeout = '2s';

DO $materialize_sync_rpc_targets$
DECLARE
  v_source REGPROCEDURE;
  v_source_definition TEXT;
BEGIN
  IF to_regprocedure('public.sync_upsert_task__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_upsert_task(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_task__unguarded_20260628(JSONB): source public.sync_upsert_task(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_upsert_task__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_task__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_upsert_task(JSONB) RENAME TO sync_upsert_task__unguarded_20260628;
  END IF;

  IF to_regprocedure('public.sync_upsert_connection__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_upsert_connection(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_connection__unguarded_20260628(JSONB): source public.sync_upsert_connection(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_upsert_connection__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_connection__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_upsert_connection(JSONB) RENAME TO sync_upsert_connection__unguarded_20260628;
  END IF;

  IF to_regprocedure('public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_upsert_blackbox_entry(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_blackbox_entry__unguarded_20260628(JSONB): source public.sync_upsert_blackbox_entry(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_upsert_blackbox_entry__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_blackbox_entry__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_upsert_blackbox_entry(JSONB) RENAME TO sync_upsert_blackbox_entry__unguarded_20260628;
  END IF;

  IF to_regprocedure('public.sync_upsert_project__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_upsert_project(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_project__unguarded_20260628(JSONB): source public.sync_upsert_project(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_upsert_project__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_project__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_upsert_project(JSONB) RENAME TO sync_upsert_project__unguarded_20260628;
  END IF;

  IF to_regprocedure('public.sync_upsert_user_preferences__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_upsert_user_preferences(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_user_preferences__unguarded_20260628(JSONB): source public.sync_upsert_user_preferences(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_upsert_user_preferences__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_user_preferences__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_upsert_user_preferences(JSONB) RENAME TO sync_upsert_user_preferences__unguarded_20260628;
  END IF;

  IF to_regprocedure('public.sync_upsert_focus_session__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_upsert_focus_session(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_focus_session__unguarded_20260628(JSONB): source public.sync_upsert_focus_session(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_upsert_focus_session__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_focus_session__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_upsert_focus_session(JSONB) RENAME TO sync_upsert_focus_session__unguarded_20260628;
  END IF;

  IF to_regprocedure('public.sync_upsert_routine_task__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_upsert_routine_task(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_routine_task__unguarded_20260628(JSONB): source public.sync_upsert_routine_task(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_upsert_routine_task__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_upsert_routine_task__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_upsert_routine_task(JSONB) RENAME TO sync_upsert_routine_task__unguarded_20260628;
  END IF;

  IF to_regprocedure('public.sync_increment_routine_completion__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_increment_routine_completion(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_increment_routine_completion__unguarded_20260628(JSONB): source public.sync_increment_routine_completion(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_increment_routine_completion__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_increment_routine_completion__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_increment_routine_completion(JSONB) RENAME TO sync_increment_routine_completion__unguarded_20260628;
  END IF;

  IF to_regprocedure('public.sync_delete_tasks__unguarded_20260628(jsonb)') IS NULL THEN
    v_source := to_regprocedure('public.sync_delete_tasks(jsonb)');
    IF v_source IS NULL THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_delete_tasks__unguarded_20260628(JSONB): source public.sync_delete_tasks(JSONB) is missing';
    END IF;
    v_source_definition := pg_get_functiondef(v_source);
    IF position('sync_delete_tasks__unguarded_20260628' IN v_source_definition) > 0 THEN
      RAISE EXCEPTION 'Cannot materialize public.sync_delete_tasks__unguarded_20260628(JSONB): source already references the missing delegation target';
    END IF;
    ALTER FUNCTION public.sync_delete_tasks(JSONB) RENAME TO sync_delete_tasks__unguarded_20260628;
  END IF;
END;
$materialize_sync_rpc_targets$;

REVOKE ALL ON FUNCTION public.sync_upsert_task__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_upsert_connection__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_upsert_project__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_upsert_user_preferences__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_upsert_focus_session__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_upsert_routine_task__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_delete_tasks__unguarded_20260628(JSONB) FROM PUBLIC, anon, authenticated;

SET LOCAL lock_timeout = DEFAULT;


-- FINAL CONVERGENCE: 20260726000000 sync RPC replay digest stability

-- Keep operation-id replay stable when transport/audit metadata changes after
-- an app upgrade. Business payload fields remain digest-protected.

SET LOCAL lock_timeout = '2s';

ALTER TABLE public.sync_operation_log
  ADD COLUMN IF NOT EXISTS replay_payload_digest TEXT;

SET LOCAL lock_timeout = DEFAULT;

COMMENT ON COLUMN public.sync_operation_log.replay_payload_digest IS
  'Digest of the logical sync mutation with volatile client/deployment envelope fields removed.';

CREATE OR REPLACE FUNCTION public.sync_rpc_replay_payload_digest(p_payload JSONB)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, extensions, pg_temp
AS $$
  SELECT encode(
    extensions.digest(
      (
        COALESCE(p_payload, '{}'::JSONB)
        - 'operation_id'
        - 'operationId'
        - 'protocol_version'
        - 'protocolVersion'
        - 'client_git_sha'
        - 'clientGitSha'
        - 'client_origin'
        - 'clientOrigin'
        - 'deployment_epoch'
        - 'deploymentEpoch'
        - 'deployment_target'
        - 'deploymentTarget'
      )::TEXT,
      'sha256'
    ),
    'hex'
  );
$$;

COMMENT ON FUNCTION public.sync_rpc_replay_payload_digest(JSONB) IS
  'Hashes logical sync mutation fields while excluding volatile retry envelope metadata.';

REVOKE ALL ON FUNCTION public.sync_rpc_replay_payload_digest(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_operation_log_fill_payload_digest()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_payload_digest TEXT := NULLIF(current_setting('app.payload_digest', true), '');
  v_replay_payload_digest TEXT := NULLIF(current_setting('app.replay_payload_digest', true), '');
BEGIN
  IF NEW.payload_digest IS NULL AND v_payload_digest IS NOT NULL THEN
    NEW.payload_digest := v_payload_digest;
  END IF;

  IF NEW.replay_payload_digest IS NULL AND v_replay_payload_digest IS NOT NULL THEN
    NEW.replay_payload_digest := v_replay_payload_digest;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_resolve_operation_replay(
  p_operation_id UUID,
  p_user_id UUID,
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_payload_digest TEXT := encode(extensions.digest(p_payload::TEXT, 'sha256'), 'hex');
  v_replay_payload_digest TEXT := public.sync_rpc_replay_payload_digest(p_payload);
  v_log_existing RECORD;
BEGIN
  PERFORM set_config('app.payload_digest', v_payload_digest, true);
  PERFORM set_config('app.replay_payload_digest', v_replay_payload_digest, true);

  IF p_operation_id IS NULL OR p_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Keep the lock until the outer mutation transaction ends. Concurrent first
  -- use of one operation id must not both miss the log and race on its PK.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_operation_id::TEXT, 0)
  );

  SELECT user_id, payload_digest, replay_payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = p_operation_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_log_existing.user_id IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object(
      'status', 'unauthorized',
      'reason', 'operation_id owned by other user'
    );
  END IF;

  IF v_log_existing.replay_payload_digest IS NOT NULL
    AND v_log_existing.replay_payload_digest IS DISTINCT FROM v_replay_payload_digest
  THEN
    RETURN jsonb_build_object(
      'status', 'unauthorized',
      'reason', 'operation_id_payload_mismatch',
      'operation_id', p_operation_id,
      'existing_payload_digest', v_log_existing.replay_payload_digest,
      'payload_digest', v_replay_payload_digest
    );
  END IF;

  -- Legacy rows have only the full-payload digest. Trust their owner-scoped
  -- operation id so a deploy-envelope change cannot strand an unknown outcome.
  -- Only an exact legacy match is safe to ratchet into the new digest column.
  IF v_log_existing.replay_payload_digest IS NULL
    AND v_log_existing.payload_digest IS NOT DISTINCT FROM v_payload_digest
  THEN
    UPDATE public.sync_operation_log
       SET replay_payload_digest = v_replay_payload_digest
     WHERE operation_id = p_operation_id
       AND user_id = p_user_id
       AND replay_payload_digest IS NULL;
  END IF;

  RETURN COALESCE(
    v_log_existing.result_payload,
    jsonb_build_object(
      'status', v_log_existing.status,
      'reason', v_log_existing.reject_reason
    )
  );
END;
$$;

COMMENT ON FUNCTION public.sync_resolve_operation_replay(UUID, UUID, JSONB) IS
  'Resolves owner-scoped idempotent replay with stable digests and legacy-row compatibility.';

REVOKE ALL ON FUNCTION public.sync_resolve_operation_replay(UUID, UUID, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

DO $sync_rpc_replay_digest_self_check$
DECLARE
  v_base JSONB := jsonb_build_object(
    'operation_id', '11111111-1111-4111-8111-111111111111',
    'protocol_version', 1,
    'client_git_sha', 'release-a',
    'client_origin', 'https://origin-a.example',
    'deployment_epoch', 1,
    'deployment_target', 'production',
    'task', jsonb_build_object('id', '22222222-2222-4222-8222-222222222222', 'title', 'same')
  );
  v_envelope_drift JSONB := jsonb_build_object(
    'operation_id', '33333333-3333-4333-8333-333333333333',
    'protocol_version', 9,
    'client_git_sha', 'release-b',
    'client_origin', 'https://origin-b.example',
    'deployment_epoch', 9,
    'deployment_target', 'replacement',
    'task', jsonb_build_object('id', '22222222-2222-4222-8222-222222222222', 'title', 'same')
  );
  v_business_change JSONB := v_envelope_drift
    || jsonb_build_object(
      'task', jsonb_build_object('id', '22222222-2222-4222-8222-222222222222', 'title', 'changed')
    );
BEGIN
  IF public.sync_rpc_replay_payload_digest(v_base)
    IS DISTINCT FROM public.sync_rpc_replay_payload_digest(v_envelope_drift)
  THEN
    RAISE EXCEPTION 'sync replay digest changes across deployment envelope drift';
  END IF;

  IF public.sync_rpc_replay_payload_digest(v_base)
    IS NOT DISTINCT FROM public.sync_rpc_replay_payload_digest(v_business_change)
  THEN
    RAISE EXCEPTION 'sync replay digest ignores a business payload change';
  END IF;
END;
$sync_rpc_replay_digest_self_check$;

CREATE OR REPLACE FUNCTION public.sync_upsert_task(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_task JSONB := COALESCE(payload->'task', '{}'::JSONB);
  v_task_id UUID := NULLIF(v_task->>'id', '')::UUID;
  v_project_id UUID := NULLIF(v_task->>'project_id', '')::UUID;
  v_write_intent TEXT := COALESCE(NULLIF(v_task->>'write_intent', ''), NULLIF(v_task->>'writeIntent', ''));
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_replay_payload_digest TEXT := public.sync_rpc_replay_payload_digest(payload);
  v_changed_fields JSONB;
  v_replay_result JSONB;
  v_result JSONB;
  v_quarantine_id BIGINT;
BEGIN
  IF v_task_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_task'), hashtext(v_task_id::TEXT));
  END IF;

  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  IF v_task_id IS NOT NULL THEN
    v_changed_fields := public.sync_task_changed_fields(v_task_id, v_task);
  END IF;

  IF v_user IS NOT NULL AND v_op_id IS NOT NULL AND v_task_id IS NOT NULL AND v_project_id IS NOT NULL AND v_changed_fields IS NOT NULL AND v_write_intent IS NULL THEN
    v_quarantine_id := public.record_sync_write_quarantine(
      v_op_id,
      v_user,
      'task',
      v_task_id,
      v_client_git,
      v_client_origin,
      'task_write_intent_required',
      payload
    );
    v_result := jsonb_build_object(
      'status', 'quarantined',
      'decision', 'quarantined',
      'reason', 'task_write_intent_required',
      'operation_id', v_op_id,
      'task_id', v_task_id,
      'changed_fields', v_changed_fields,
      'write_intent', v_write_intent,
      'quarantine_id', v_quarantine_id,
      'audit_id', NULL
    );

    INSERT INTO public.sync_operation_log (
      operation_id,
      user_id,
      entity_type,
      entity_id,
      status,
      reject_reason,
      protocol_version,
      deployment_epoch,
      deployment_target,
      client_git_sha,
      client_origin,
      payload_digest,
      replay_payload_digest,
      result_payload
    )
    VALUES (
      v_op_id,
      v_user,
      'task',
      v_task_id,
      'quarantined',
      'task_write_intent_required',
      v_protocol,
      v_client_epoch,
      v_deployment_target,
      v_client_git,
      v_client_origin,
      v_payload_digest,
      v_replay_payload_digest,
      v_result
    );

    RETURN v_result;
  END IF;

  v_result := public.sync_upsert_task__unguarded_20260628(payload);

  IF v_changed_fields IS NOT NULL
    AND v_result->>'status' IN ('applied', 'remote-newer', 'quarantined')
  THEN
    v_result := jsonb_set(v_result, '{changed_fields}', v_changed_fields, true);
    IF v_user IS NOT NULL AND v_op_id IS NOT NULL THEN
      UPDATE public.sync_operation_log
         SET result_payload = v_result
       WHERE operation_id = v_op_id
         AND user_id = v_user;
    END IF;
  END IF;

  RETURN v_result;
END;
$$;

-- All Data API task writes must pass through sync_upsert_task so existing rows
-- cannot bypass the write-intent and operation-log protocol.
REVOKE ALL ON FUNCTION public.batch_upsert_tasks(jsonb[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_upsert_connection(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_connection__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_blackbox_entry(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_blackbox_entry__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_project(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_project__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_user_preferences(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_user_preferences__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_focus_session(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_focus_session__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_upsert_routine_task(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_routine_task__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_increment_routine_completion(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_increment_routine_completion__unguarded_20260628(payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_delete_project(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_base_updated TIMESTAMPTZ := NULLIF(payload->>'base_updated_at', '')::TIMESTAMPTZ;
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_project_id UUID := (payload->>'project_id')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_deleted TIMESTAMPTZ;
  v_replay_result JSONB;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT owner_id, updated_at, deleted_at
    INTO v_existing_owner, v_existing_updated, v_existing_deleted
    FROM public.projects
    WHERE id = v_project_id
    FOR UPDATE;

  IF NOT FOUND THEN
    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'deleted_count', 0
    );
  ELSE
    IF v_existing_owner IS DISTINCT FROM v_user THEN
      v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'unauthorized',
        'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL AND v_base_updated IS NULL THEN
      v_result := jsonb_build_object(
        'status', 'remote-newer',
        'operation_id', v_op_id,
        'project_id', v_project_id,
        'remote_updated_at', v_existing_updated,
        'reason', 'missing_base_updated_at'
      );
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'remote-newer',
        'missing_base_updated_at', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL AND v_base_updated IS DISTINCT FROM v_existing_updated THEN
      v_result := jsonb_build_object(
        'status', 'remote-newer',
        'operation_id', v_op_id,
        'project_id', v_project_id,
        'remote_updated_at', v_existing_updated,
        'reason', 'cas_mismatch'
      );
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'remote-newer',
        'cas_mismatch', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL THEN
      PERFORM public.soft_delete_project(v_project_id);
      SELECT updated_at INTO v_written_updated FROM public.projects WHERE id = v_project_id;
    ELSE
      v_written_updated := v_existing_updated;
    END IF;

    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'updated_at', v_written_updated
    );
  END IF;

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
  v_max_task_ids CONSTANT INTEGER := 100;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  IF payload ? 'task_ids' AND jsonb_typeof(payload->'task_ids') <> 'array' THEN
    RAISE EXCEPTION 'sync_delete_tasks task_ids must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(COALESCE(payload->'task_ids', '[]'::JSONB)) > v_max_task_ids THEN
    RAISE EXCEPTION 'sync_delete_tasks accepts at most % task ids', v_max_task_ids
      USING ERRCODE = '22023';
  END IF;

  RETURN public.sync_delete_tasks__unguarded_20260628(payload);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_upsert_task(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_connection(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_project(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_user_preferences(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_focus_session(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_upsert_routine_task(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_delete_project(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sync_delete_tasks(JSONB) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.sync_upsert_task(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_connection(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_blackbox_entry(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_project(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_user_preferences(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_focus_session(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_upsert_routine_task(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_increment_routine_completion(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_delete_project(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(JSONB) TO authenticated;

COMMENT ON FUNCTION public.sync_delete_tasks(JSONB) IS
  'Stable replay-digest guarded task delete wrapper capped at 100 task IDs per call.';

-- FINAL CONVERGENCE: 20260728000300 tasks completed_at unused index retirement

DO $tasks_completed_at_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.idx_tasks_project_completed_at');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.tasks'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 2
      AND index_row.indnatts = 2
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NOT NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index idx_tasks_project_completed_at on public.tasks using btree (project_id, completed_at desc) where ((completed_at is not null) and (deleted_at is null))'
      OR normalized_predicate IS DISTINCT FROM
        '((completed_at is not null) and (deleted_at is null))'
    THEN
      RAISE EXCEPTION 'tasks completed_at legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.idx_tasks_project_completed_at on public.tasks(project_id, completed_at DESC) WHERE completed_at IS NOT NULL AND deleted_at IS NULL, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$tasks_completed_at_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.idx_tasks_project_completed_at;
SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260728000400 sync_write_quarantine user reason unused index retirement

DO $sync_write_quarantine_user_reason_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.sync_write_quarantine_user_reason_idx');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.sync_write_quarantine'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 3
      AND index_row.indnatts = 3
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index sync_write_quarantine_user_reason_idx on public.sync_write_quarantine using btree (user_id, reason, created_at desc)'
      OR normalized_predicate IS NOT NULL
    THEN
      RAISE EXCEPTION 'sync_write_quarantine user/reason legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.sync_write_quarantine_user_reason_idx on public.sync_write_quarantine(user_id, reason, created_at DESC) without predicate, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$sync_write_quarantine_user_reason_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.sync_write_quarantine_user_reason_idx;
SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260728000500 widget request rate limits blocked until unused index retirement

DO $widget_request_rate_limits_blocked_until_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.idx_widget_request_rate_limits_blocked_until');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.widget_request_rate_limits'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 1
      AND index_row.indnatts = 1
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NOT NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index idx_widget_request_rate_limits_blocked_until on public.widget_request_rate_limits using btree (blocked_until) where (blocked_until is not null)'
      OR normalized_predicate IS DISTINCT FROM
        '(blocked_until is not null)'
    THEN
      RAISE EXCEPTION 'widget_request_rate_limits blocked_until legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.idx_widget_request_rate_limits_blocked_until on public.widget_request_rate_limits(blocked_until) WHERE blocked_until IS NOT NULL, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$widget_request_rate_limits_blocked_until_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.idx_widget_request_rate_limits_blocked_until;
SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260728000600 widget devices expires_at unused index retirement

DO $widget_devices_expires_at_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.idx_widget_devices_expires_at');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.widget_devices'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 1
      AND index_row.indnatts = 1
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index idx_widget_devices_expires_at on public.widget_devices using btree (expires_at)'
      OR normalized_predicate IS NOT NULL
    THEN
      RAISE EXCEPTION 'widget_devices expires_at legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.idx_widget_devices_expires_at on public.widget_devices(expires_at) without predicate, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$widget_devices_expires_at_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.idx_widget_devices_expires_at;
SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260728000700 sync_operation_log payload_digest unused index retirement

DO $sync_operation_log_payload_digest_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.idx_sync_operation_log_payload_digest');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.sync_operation_log'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 1
      AND index_row.indnatts = 1
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NOT NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index idx_sync_operation_log_payload_digest on public.sync_operation_log using btree (payload_digest) where (payload_digest is not null)'
      OR normalized_predicate IS DISTINCT FROM
        '(payload_digest is not null)'
    THEN
      RAISE EXCEPTION 'sync_operation_log payload_digest legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.idx_sync_operation_log_payload_digest on public.sync_operation_log(payload_digest) WHERE payload_digest IS NOT NULL, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$sync_operation_log_payload_digest_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.idx_sync_operation_log_payload_digest;
SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260728000800 sync_operation_log entity-created unused index retirement

DO $sync_operation_log_entity_created_unused_index_retirement$
DECLARE
  target_index REGCLASS;
  normalized_index_definition TEXT;
  normalized_predicate TEXT;
BEGIN
  target_index := to_regclass('public.idx_sync_operation_log_entity_created');

  IF target_index IS NOT NULL THEN
    SELECT
      lower(regexp_replace(pg_get_indexdef(index_row.indexrelid), '\s+', ' ', 'g')),
      lower(regexp_replace(pg_get_expr(index_row.indpred, index_row.indrelid), '\s+', ' ', 'g'))
    INTO
      normalized_index_definition,
      normalized_predicate
    FROM pg_index AS index_row
    JOIN pg_class AS index_relation
      ON index_relation.oid = index_row.indexrelid
    JOIN pg_am AS access_method
      ON access_method.oid = index_relation.relam
    WHERE index_row.indexrelid = target_index
      AND index_row.indrelid = 'public.sync_operation_log'::regclass
      AND index_row.indisvalid
      AND index_row.indisready
      AND index_row.indnkeyatts = 3
      AND index_row.indnatts = 3
      AND index_row.indexprs IS NULL
      AND index_row.indpred IS NULL
      AND access_method.amname = 'btree';

    IF normalized_index_definition IS DISTINCT FROM
      'create index idx_sync_operation_log_entity_created on public.sync_operation_log using btree (entity_type, entity_id, created_at desc)'
      OR normalized_predicate IS NOT NULL
    THEN
      RAISE EXCEPTION 'sync_operation_log entity-created legacy index is missing or invalid'
        USING DETAIL = format(
          'Expected public.idx_sync_operation_log_entity_created on public.sync_operation_log(entity_type, entity_id, created_at DESC) without predicate, got indexdef=%s predicate=%s',
          normalized_index_definition,
          normalized_predicate
        );
    END IF;
  END IF;
END
$sync_operation_log_entity_created_unused_index_retirement$;

SET LOCAL lock_timeout = '2s';
DROP INDEX IF EXISTS public.idx_sync_operation_log_entity_created;
SET LOCAL lock_timeout = DEFAULT;

-- FINAL CONVERGENCE: 20260729000000 widget black box action idempotency

-- Durable Widget Gate action receipts make weak-network retries replayable
-- without refreshing black-box cooldown or completion timestamps.
CREATE TABLE IF NOT EXISTS public.widget_black_box_action_receipts (
  device_id UUID NOT NULL REFERENCES public.widget_devices(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  user_id UUID NOT NULL,
  entry_id UUID NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('read', 'complete')),
  origin_binding_generation INTEGER NOT NULL CHECK (origin_binding_generation >= 1),
  canonical_response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
  PRIMARY KEY (device_id, operation_id),
  UNIQUE (operation_id),
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_widget_black_box_action_receipts_retention
  ON public.widget_black_box_action_receipts (expires_at, device_id, operation_id);

ALTER TABLE public.widget_black_box_action_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.widget_black_box_action_receipts FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.widget_black_box_action_receipts
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.apply_widget_black_box_action(
  p_user_id UUID,
  p_device_id UUID,
  p_entry_id UUID,
  p_action TEXT,
  p_origin_binding_generation INTEGER,
  p_operation_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $widget_black_box_action$
DECLARE
  v_now TIMESTAMPTZ;
  v_device public.widget_devices%ROWTYPE;
  v_receipt public.widget_black_box_action_receipts%ROWTYPE;
  v_entry public.black_box_entries%ROWTYPE;
  v_result JSONB;
BEGIN
  IF p_user_id IS NULL OR p_device_id IS NULL OR p_entry_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 400,
      'code', 'INVALID_REQUEST',
      'error', 'userId, deviceId, and entryId are required'
    );
  END IF;

  IF p_action IS DISTINCT FROM 'read' AND p_action IS DISTINCT FROM 'complete' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 400,
      'code', 'INVALID_ACTION',
      'error', 'action must be read or complete'
    );
  END IF;

  IF p_origin_binding_generation IS NULL OR p_origin_binding_generation < 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 400,
      'code', 'INVALID_BINDING_GENERATION',
      'error', 'originBindingGeneration must be a positive integer'
    );
  END IF;

  SELECT devices.*
  INTO v_device
  FROM public.widget_devices AS devices
  WHERE devices.id = p_device_id
  FOR UPDATE OF devices;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 401,
      'code', 'TOKEN_INVALID',
      'error', 'Widget device does not exist'
    );
  END IF;

  IF p_operation_id IS NOT NULL THEN
    -- The operation lock also serializes the vanishingly rare cross-device
    -- UUID collision before the globally unique receipt is inspected.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_operation_id::TEXT, 0)
    );
    v_now := pg_catalog.clock_timestamp();

    DELETE FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.operation_id = p_operation_id
      AND receipts.expires_at <= v_now;

    SELECT receipts.*
    INTO v_receipt
    FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.operation_id = p_operation_id
    FOR UPDATE OF receipts;

    IF FOUND THEN
      IF v_device.user_id IS DISTINCT FROM p_user_id
        OR v_receipt.device_id IS DISTINCT FROM p_device_id
        OR v_receipt.user_id IS DISTINCT FROM p_user_id
        OR v_receipt.entry_id IS DISTINCT FROM p_entry_id
        OR v_receipt.action IS DISTINCT FROM p_action
        OR v_receipt.origin_binding_generation IS DISTINCT FROM p_origin_binding_generation
      THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', FALSE,
          'status', 409,
          'code', 'OPERATION_ID_CONFLICT',
          'error', 'operationId is already bound to a different Widget action'
        );
      END IF;

      RETURN v_receipt.canonical_response;
    END IF;
  END IF;

  v_now := pg_catalog.clock_timestamp();

  IF v_device.user_id IS DISTINCT FROM p_user_id THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 401,
      'code', 'BINDING_MISMATCH',
      'error', 'Widget device belongs to another user'
    );
  END IF;

  IF v_device.revoked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 401,
      'code', 'DEVICE_REVOKED',
      'error', 'Widget binding has been revoked'
    );
  END IF;

  IF v_device.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 401,
      'code', 'TOKEN_EXPIRED',
      'error', 'Widget token has expired'
    );
  END IF;

  IF v_device.binding_generation IS DISTINCT FROM p_origin_binding_generation THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 409,
      'code', 'BINDING_GENERATION_MISMATCH',
      'error', 'Widget action originated from a stale binding generation'
    );
  END IF;

  IF p_action = 'read' THEN
    UPDATE public.black_box_entries AS entries
    SET is_read = TRUE
    WHERE entries.id = p_entry_id
      AND entries.user_id = p_user_id
      AND entries.deleted_at IS NULL
    RETURNING entries.* INTO v_entry;
  ELSE
    UPDATE public.black_box_entries AS entries
    SET
      is_completed = TRUE,
      completed_at = COALESCE(entries.completed_at, v_now)
    WHERE entries.id = p_entry_id
      AND entries.user_id = p_user_id
      AND entries.deleted_at IS NULL
    RETURNING entries.* INTO v_entry;
  END IF;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', FALSE,
      'status', 404,
      'code', 'ENTRY_NOT_FOUND',
      'error', 'Black box entry not found for user'
    );
  END IF;

  v_result := pg_catalog.jsonb_build_object(
    'ok', TRUE,
    'entryId', v_entry.id,
    'action', p_action,
    'isRead', v_entry.is_read,
    'isCompleted', v_entry.is_completed,
    'completedAt', v_entry.completed_at,
    'snoozeUntil', v_entry.snooze_until,
    'updatedAt', v_entry.updated_at
  );

  IF p_operation_id IS NOT NULL THEN
    INSERT INTO public.widget_black_box_action_receipts (
      device_id,
      operation_id,
      user_id,
      entry_id,
      action,
      origin_binding_generation,
      canonical_response,
      created_at,
      expires_at
    )
    VALUES (
      p_device_id,
      p_operation_id,
      p_user_id,
      p_entry_id,
      p_action,
      p_origin_binding_generation,
      v_result,
      v_now,
      v_now + INTERVAL '30 days'
    );
  END IF;

  RETURN v_result;
END;
$widget_black_box_action$;

COMMENT ON FUNCTION public.apply_widget_black_box_action(UUID, UUID, UUID, TEXT, INTEGER, UUID) IS
  'Atomically applies or replays one owner-bound Widget Gate black-box action.';

REVOKE ALL ON FUNCTION public.apply_widget_black_box_action(UUID, UUID, UUID, TEXT, INTEGER, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_black_box_action(UUID, UUID, UUID, TEXT, INTEGER, UUID)
  TO service_role;

CREATE OR REPLACE FUNCTION public.cleanup_widget_operational_state(
  p_retention INTERVAL DEFAULT INTERVAL '30 days',
  p_batch_size INTEGER DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_notify_events_deleted INTEGER := 0;
  v_rate_limits_deleted INTEGER := 0;
  v_receipts_deleted INTEGER := 0;
  v_result JSONB;
BEGIN
  IF p_retention IS NULL
    OR p_retention < INTERVAL '1 day'
    OR p_retention > INTERVAL '365 days'
  THEN
    RAISE EXCEPTION 'widget retention must be between 1 and 365 days'
      USING ERRCODE = '22023';
  END IF;

  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'widget retention batch size must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;

  WITH expired_events AS MATERIALIZED (
    SELECT events.ctid AS row_ctid
    FROM public.widget_notify_events AS events
    WHERE events.processed_at < v_now - p_retention
    ORDER BY events.processed_at, events.webhook_id
    FOR UPDATE OF events SKIP LOCKED
    LIMIT p_batch_size
  ),
  deleted AS (
    DELETE FROM public.widget_notify_events AS events
    WHERE events.ctid IN (
      SELECT expired_events.row_ctid
      FROM expired_events
    )
    RETURNING 1
  )
  SELECT count(*)::INTEGER
  INTO v_notify_events_deleted
  FROM deleted;

  WITH expired_limits AS MATERIALIZED (
    SELECT limits.ctid AS row_ctid
    FROM public.widget_request_rate_limits AS limits
    WHERE limits.updated_at < v_now - p_retention
      AND (limits.blocked_until IS NULL OR limits.blocked_until <= v_now)
    ORDER BY limits.updated_at, limits.scope_type, limits.scope_key
    FOR UPDATE OF limits SKIP LOCKED
    LIMIT p_batch_size
  ),
  deleted AS (
    DELETE FROM public.widget_request_rate_limits AS limits
    WHERE limits.ctid IN (
      SELECT expired_limits.row_ctid
      FROM expired_limits
    )
    RETURNING 1
  )
  SELECT count(*)::INTEGER
  INTO v_rate_limits_deleted
  FROM deleted;

  WITH expired_receipts AS MATERIALIZED (
    SELECT receipts.device_id, receipts.operation_id
    FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.expires_at <= v_now
    ORDER BY receipts.expires_at, receipts.device_id, receipts.operation_id
    FOR UPDATE OF receipts SKIP LOCKED
    LIMIT p_batch_size
  ),
  deleted AS (
    DELETE FROM public.widget_black_box_action_receipts AS receipts
    USING expired_receipts
    WHERE receipts.device_id = expired_receipts.device_id
      AND receipts.operation_id = expired_receipts.operation_id
    RETURNING 1
  )
  SELECT count(*)::INTEGER
  INTO v_receipts_deleted
  FROM deleted;

  v_result := pg_catalog.jsonb_build_object(
    'widget_notify_events_deleted', v_notify_events_deleted,
    'widget_request_rate_limits_deleted', v_rate_limits_deleted,
    'widget_black_box_action_receipts_deleted', v_receipts_deleted,
    'retention_seconds', EXTRACT(EPOCH FROM p_retention)::BIGINT,
    'batch_limit', p_batch_size,
    'cleanup_time', v_now
  );

  IF v_notify_events_deleted + v_rate_limits_deleted + v_receipts_deleted > 0 THEN
    INSERT INTO public.cleanup_logs (type, details, created_at)
    VALUES ('widget_operational_retention', v_result, v_now);
  END IF;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.cleanup_widget_operational_state(INTERVAL, INTEGER) IS
  'Deletes bounded 30-day Widget operational state and is callable only by the database owner/pg_cron.';

REVOKE ALL ON FUNCTION public.cleanup_widget_operational_state(INTERVAL, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;


NOTIFY pgrst, 'reload schema';

-- FINAL CONVERGENCE: 20260730000000 transcription usage quota immutability
ALTER TABLE public.transcription_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transcription_usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "transcription_usage_select_policy" ON public.transcription_usage;
DROP POLICY IF EXISTS "transcription_usage_select" ON public.transcription_usage;
DROP POLICY IF EXISTS "transcription_usage_insert_policy" ON public.transcription_usage;
DROP POLICY IF EXISTS "transcription_usage_update_policy" ON public.transcription_usage;
DROP POLICY IF EXISTS "transcription_usage_delete_policy" ON public.transcription_usage;
CREATE POLICY "transcription_usage_select" ON public.transcription_usage FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);
REVOKE ALL ON TABLE public.transcription_usage FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.transcription_usage TO authenticated;
GRANT ALL ON TABLE public.transcription_usage TO service_role;
NOTIFY pgrst, 'reload schema';

-- FINAL CONVERGENCE: 20260428083000 task completed_at trigger init parity

CREATE OR REPLACE FUNCTION public.set_task_completed_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.status = 'completed' THEN
    IF TG_OP = 'INSERT' THEN
      NEW.completed_at := COALESCE(NEW.completed_at, now());
    ELSIF OLD.status IS DISTINCT FROM 'completed' THEN
      NEW.completed_at := COALESCE(NEW.completed_at, now());
    ELSE
      NEW.completed_at := COALESCE(NEW.completed_at, OLD.completed_at, now());
    END IF;
  ELSE
    NEW.completed_at := NULL;
  END IF;

  RETURN NEW;
END;
$$;

GRANT EXECUTE ON FUNCTION public.set_task_completed_at()
  TO PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS set_task_completed_at ON public.tasks;
CREATE TRIGGER set_task_completed_at
  BEFORE INSERT OR UPDATE OF status, completed_at ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.set_task_completed_at();

-- FINAL CONVERGENCE: 20260319153259 get_vault_secret fresh-init parity

CREATE OR REPLACE FUNCTION public.get_vault_secret(p_name text)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = 'pg_catalog', 'vault'
AS $$
  SELECT decrypted_secret
  FROM vault.decrypted_secrets
  WHERE name = p_name
  ORDER BY updated_at DESC
  LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.get_vault_secret(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_vault_secret(text) FROM anon;
REVOKE ALL ON FUNCTION public.get_vault_secret(text) FROM authenticated;
-- FINAL CONVERGENCE: 20260731000000 external source link operation identity
CREATE OR REPLACE FUNCTION public.prevent_external_source_links_stale_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF OLD.operation_id IS NOT NULL
    AND NEW.operation_id = OLD.operation_id
  THEN
    IF ROW(
      OLD.id, OLD.user_id, OLD.task_id, OLD.source_type, OLD.target_id,
      OLD.uri, OLD.label, OLD.hpath, OLD.role, OLD.sort_order,
      OLD.deleted_at, OLD.created_at, OLD.updated_at
    ) IS DISTINCT FROM ROW(
      NEW.id, NEW.user_id, NEW.task_id, NEW.source_type, NEW.target_id,
      NEW.uri, NEW.label, NEW.hpath, NEW.role, NEW.sort_order,
      NEW.deleted_at, NEW.created_at, NEW.updated_at
    ) THEN
      RAISE EXCEPTION 'external_source_links operation replay payload mismatch'
        USING ERRCODE = '22023';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.updated_at IS NOT NULL
    AND NEW.updated_at IS NOT NULL
    AND OLD.updated_at > NEW.updated_at + interval '1 second'
  THEN
    RETURN OLD;
  END IF;

  IF OLD.deleted_at IS NOT NULL
    AND NEW.deleted_at IS NULL
    AND OLD.updated_at IS NOT NULL
    AND NEW.updated_at IS NOT NULL
    AND OLD.updated_at >= NEW.updated_at - interval '1 second'
  THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_external_source_links_stale_write()
  FROM PUBLIC, anon, authenticated;
-- ============================================================
-- 初始化完成
-- ============================================================
-- FINAL CONVERGENCE: 20261115165939 offline command transport parity
-- Keep capabilities empty: legacy ActionQueue remains the active transport until all command features are explicitly enabled.
ALTER TABLE public.sync_protocol_state
  ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '[]'::jsonb;
UPDATE public.sync_protocol_state
SET capabilities='[]'::jsonb
WHERE capabilities IS NULL OR jsonb_typeof(capabilities)<>'array';

-- Source migration 20261114030125_sync_command_capability_probe.sql sha256 2aa6af01b297fc8443c8a2aafc9ebc46ab1da5cee7d4527c7e53861676b0358b
ALTER TABLE public.sync_protocol_state
  ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '[]'::jsonb;

UPDATE public.sync_protocol_state
SET capabilities = '[]'::jsonb
WHERE capabilities IS NULL
   OR jsonb_typeof(capabilities) <> 'array';

CREATE OR REPLACE FUNCTION public.sync_check_protocol()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_min INTEGER;
  v_epoch BIGINT;
  v_capabilities JSONB;
BEGIN
  SELECT min_protocol_version, deployment_epoch, capabilities
    INTO v_min, v_epoch, v_capabilities
    FROM public.sync_protocol_state
    WHERE scope = 'global';

  RETURN jsonb_build_object(
    'minProtocolVersion', COALESCE(v_min, 1),
    'deploymentEpoch', COALESCE(v_epoch, 0),
    'capabilities', CASE
      WHEN jsonb_typeof(COALESCE(v_capabilities, '[]'::jsonb)) = 'array'
        THEN COALESCE(v_capabilities, '[]'::jsonb)
      ELSE '[]'::jsonb
    END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_check_protocol() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_check_protocol() TO authenticated;

COMMENT ON COLUMN public.sync_protocol_state.capabilities IS
  'Explicit server capabilities. Keep empty until the corresponding command transport and replay semantics are deployed and verified.';
COMMENT ON FUNCTION public.sync_check_protocol() IS
  'Returns server min protocol, deployment epoch, and explicit additive capabilities. Empty capabilities keep the new command path in shadow mode.';

-- Source migration 20261114030454_sync_offline_command_ingest_pull.sql sha256 1aaf571d271c9708f803d1182d36a3568f7d24a5b2cf889806fcabd9ef710aee
ALTER TABLE public.sync_protocol_state
  ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS public.sync_command_log (
  operation_id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  installation_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  command TEXT NOT NULL,
  logical_clock_physical_ms BIGINT NOT NULL,
  logical_clock_logical BIGINT NOT NULL,
  base_version BIGINT,
  base_updated_at TEXT,
  dependency_operation_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  intent JSONB NOT NULL DEFAULT '{}'::jsonb,
  normalized_result_patch JSONB NOT NULL DEFAULT '{}'::jsonb,
  field_versions JSONB NOT NULL DEFAULT '{}'::jsonb,
  envelope JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'accepted-shadow',
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sync_command_log_status_check CHECK (status IN ('accepted-shadow', 'idempotent-replay')),
  CONSTRAINT sync_command_log_entity_type_check CHECK (entity_type IN ('task', 'project', 'connection', 'black_box_entry', 'preference', 'focus_session', 'routine_task', 'routine_completion'))
);

CREATE INDEX IF NOT EXISTS idx_sync_command_log_owner_cursor
  ON public.sync_command_log (user_id, logical_clock_physical_ms, logical_clock_logical, device_id, operation_id);
CREATE INDEX IF NOT EXISTS idx_sync_command_log_owner_entity
  ON public.sync_command_log (user_id, entity_type, entity_id);

ALTER TABLE public.sync_command_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_command_log FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.sync_command_log FROM PUBLIC, anon;
GRANT SELECT ON public.sync_command_log TO authenticated;
GRANT ALL ON public.sync_command_log TO service_role;

DROP POLICY IF EXISTS sync_command_log_owner_select ON public.sync_command_log;
CREATE POLICY sync_command_log_owner_select ON public.sync_command_log FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));

CREATE OR REPLACE FUNCTION public.sync_apply_offline_command(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_entity_id UUID;
  v_operation_text TEXT := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '');
  v_entity_type TEXT := NULLIF(payload->>'entityType', '');
  v_entity_id_text TEXT := NULLIF(payload->>'entityId', '');
  v_command TEXT := NULLIF(payload->>'command', '');
  v_installation_id TEXT := NULLIF(COALESCE(payload->>'installationId', payload->>'installation_id'), '');
  v_device_id TEXT := NULLIF(payload->>'deviceId', '');
  v_clock JSONB := COALESCE(payload->'logicalClock', '{}'::jsonb);
  v_physical_ms BIGINT;
  v_logical BIGINT;
  v_existing public.sync_command_log%ROWTYPE;
  v_capabilities JSONB;
  v_capability_enabled BOOLEAN := false;
  v_reason TEXT;
BEGIN
  IF v_user IS NULL THEN RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required'); END IF;
  IF jsonb_typeof(payload) <> 'object' OR v_operation_text IS NULL THEN RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope'); END IF;
  BEGIN v_operation_id := v_operation_text::UUID; EXCEPTION WHEN invalid_text_representation THEN RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id'); END;
  IF v_entity_type IS NULL OR v_entity_id_text IS NULL OR v_command IS NULL OR v_installation_id IS NULL OR v_device_id IS NULL
     OR jsonb_typeof(v_clock) IS DISTINCT FROM 'object'
     OR jsonb_typeof(payload->'normalizedResultPatch') IS DISTINCT FROM 'object'
     OR jsonb_typeof(COALESCE(payload->'dependencyOperationIds', '[]'::jsonb)) IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;
  IF jsonb_typeof(v_clock->'physicalMs') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_clock->'logical') IS DISTINCT FROM 'number'
     OR (payload ? 'baseVersion' AND NULLIF(payload->>'baseVersion', '') IS NOT NULL AND NULLIF(payload->>'baseVersion', '') !~ '^-?[0-9]+$')
     OR (payload ? 'fieldVersions' AND EXISTS (SELECT 1 FROM jsonb_each(payload->'fieldVersions') AS field_entry WHERE jsonb_typeof(field_entry.value) IS DISTINCT FROM 'object' OR jsonb_typeof(field_entry.value->'physicalMs') IS DISTINCT FROM 'number' OR jsonb_typeof(field_entry.value->'logical') IS DISTINCT FROM 'number' OR jsonb_typeof(field_entry.value->'deviceId') IS DISTINCT FROM 'string' OR jsonb_typeof(field_entry.value->'operationId') IS DISTINCT FROM 'string')) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;
  IF v_entity_type NOT IN ('task', 'project', 'connection', 'black_box_entry', 'preference', 'focus_session', 'routine_task', 'routine_completion')
     OR split_part(v_command, '.', 1) NOT IN ('task', 'project', 'connection', 'black_box_entry', 'preference', 'focus_session', 'routine_task', 'routine_completion')
     OR split_part(v_command, '.', 1) <> v_entity_type THEN
    v_reason := 'unsupported-command-entity';
  ELSIF jsonb_typeof(payload->'fieldVersions') IS NOT NULL AND jsonb_typeof(payload->'fieldVersions') <> 'object' THEN
    v_reason := 'invalid-field-versions';
  END IF;
  BEGIN
    v_entity_id := v_entity_id_text::UUID;
    v_physical_ms := (v_clock->>'physicalMs')::BIGINT;
    v_logical := (v_clock->>'logical')::BIGINT;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-identity-or-logical-clock');
  END;
  IF v_physical_ms < 0 OR v_logical < 0 THEN RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock'); END IF;
  SELECT capabilities INTO v_capabilities FROM public.sync_protocol_state WHERE scope = 'global';
  v_capability_enabled := COALESCE(v_capabilities, '[]'::jsonb) @> '["command-envelope-v1"]'::jsonb;
  IF NOT v_capability_enabled THEN v_reason := COALESCE(v_reason, 'command-capability-disabled'); END IF;
  IF v_reason IS NOT NULL THEN
    PERFORM public.record_sync_write_quarantine(v_operation_id, v_user, COALESCE(v_entity_type, 'offline-command'), v_entity_id, NULL, NULL, v_reason, payload);
    RETURN jsonb_build_object('status', 'quarantined', 'reason', v_reason, 'operationId', v_operation_id);
  END IF;
  SELECT * INTO v_existing FROM public.sync_command_log WHERE operation_id = v_operation_id;
  IF FOUND THEN
    IF v_existing.user_id <> v_user THEN RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user'); END IF;
    RETURN jsonb_build_object('status', 'idempotent-replay', 'operationId', v_operation_id, 'entityType', v_existing.entity_type, 'entityId', v_existing.entity_id);
  END IF;
  INSERT INTO public.sync_command_log (operation_id, user_id, installation_id, device_id, entity_type, entity_id, command, logical_clock_physical_ms, logical_clock_logical, base_version, base_updated_at, dependency_operation_ids, intent, normalized_result_patch, field_versions, envelope, status)
  VALUES (v_operation_id, v_user, v_installation_id, v_device_id, v_entity_type, v_entity_id, v_command, v_physical_ms, v_logical, NULLIF(payload->>'baseVersion', '')::BIGINT, NULLIF(COALESCE(payload->>'baseUpdatedAt', payload->>'base_updated_at'), ''), COALESCE(payload->'dependencyOperationIds', '[]'::jsonb), COALESCE(payload->'intent', '{}'::jsonb), payload->'normalizedResultPatch', COALESCE(payload->'fieldVersions', '{}'::jsonb), payload, 'accepted-shadow');
  RETURN jsonb_build_object('status', 'accepted-shadow', 'operationId', v_operation_id, 'entityType', v_entity_type, 'entityId', v_entity_id, 'appliedToDomainTables', false, 'projectionApplied', COALESCE(v_capabilities, '[]'::jsonb) @> '["field-lww-v1"]'::jsonb);
EXCEPTION WHEN unique_violation THEN
  SELECT * INTO v_existing FROM public.sync_command_log WHERE operation_id = v_operation_id;
  IF FOUND AND v_existing.user_id = v_user THEN RETURN jsonb_build_object('status', 'idempotent-replay', 'operationId', v_operation_id); END IF;
  RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
END;
$$;
REVOKE ALL ON FUNCTION public.sync_apply_offline_command(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_apply_offline_command(JSONB) TO authenticated;

CREATE OR REPLACE FUNCTION public.sync_pull_offline_commands(p_after_physical_ms BIGINT DEFAULT 0, p_after_logical BIGINT DEFAULT 0, p_after_device_id TEXT DEFAULT '', p_after_operation_id UUID DEFAULT '00000000-0000-0000-0000-000000000000'::UUID, p_limit INTEGER DEFAULT 100)
RETURNS TABLE (operation_id UUID, user_id UUID, installation_id TEXT, device_id TEXT, entity_type TEXT, entity_id UUID, command TEXT, logical_clock_physical_ms BIGINT, logical_clock_logical BIGINT, base_version BIGINT, base_updated_at TEXT, dependency_operation_ids JSONB, intent JSONB, normalized_result_patch JSONB, field_versions JSONB, envelope JSONB, status TEXT, received_at TIMESTAMPTZ)
LANGUAGE sql SECURITY INVOKER STABLE SET search_path = public, pg_temp AS $$
  SELECT c.operation_id, c.user_id, c.installation_id, c.device_id, c.entity_type, c.entity_id, c.command, c.logical_clock_physical_ms, c.logical_clock_logical, c.base_version, c.base_updated_at, c.dependency_operation_ids, c.intent, c.normalized_result_patch, c.field_versions, c.envelope, c.status, c.received_at
  FROM public.sync_command_log AS c WHERE c.user_id = (SELECT auth.uid())
    AND (c.logical_clock_physical_ms, c.logical_clock_logical, c.device_id, c.operation_id) > (p_after_physical_ms, p_after_logical, p_after_device_id, p_after_operation_id)
  ORDER BY c.logical_clock_physical_ms, c.logical_clock_logical, c.device_id, c.operation_id LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
$$;
REVOKE ALL ON FUNCTION public.sync_pull_offline_commands(BIGINT, BIGINT, TEXT, UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_pull_offline_commands(BIGINT, BIGINT, TEXT, UUID, INTEGER) TO authenticated;

-- Source migration 20261114030701_sync_offline_command_field_lww_projection.sql sha256 871d29bd6abef5a6668b8c3925e5df15f535875481a78639052d0d9aa6cefacd
CREATE TABLE IF NOT EXISTS public.sync_command_projection (
  user_id UUID NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  field_versions JSONB NOT NULL DEFAULT '{}'::jsonb,
  tombstone JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entity_type, entity_id),
  CONSTRAINT sync_command_projection_entity_type_check CHECK (entity_type IN ('task', 'project', 'connection', 'black_box_entry', 'preference', 'focus_session', 'routine_task', 'routine_completion'))
);
CREATE INDEX IF NOT EXISTS idx_sync_command_projection_owner_entity ON public.sync_command_projection (user_id, entity_type, entity_id);
ALTER TABLE public.sync_command_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_command_projection FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.sync_command_projection FROM PUBLIC, anon;
GRANT SELECT ON public.sync_command_projection TO authenticated;
GRANT ALL ON public.sync_command_projection TO service_role;
DROP POLICY IF EXISTS sync_command_projection_owner_select ON public.sync_command_projection;
CREATE POLICY sync_command_projection_owner_select ON public.sync_command_projection FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));
CREATE OR REPLACE FUNCTION public.sync_compare_command_version(existing_version JSONB, incoming_version JSONB)
RETURNS INTEGER LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN existing_version IS NULL THEN 1
    WHEN (incoming_version->>'physicalMs')::BIGINT > (existing_version->>'physicalMs')::BIGINT THEN 1
    WHEN (incoming_version->>'physicalMs')::BIGINT < (existing_version->>'physicalMs')::BIGINT THEN -1
    WHEN (incoming_version->>'logical')::BIGINT > (existing_version->>'logical')::BIGINT THEN 1
    WHEN (incoming_version->>'logical')::BIGINT < (existing_version->>'logical')::BIGINT THEN -1
    WHEN incoming_version->>'deviceId' > existing_version->>'deviceId' THEN 1
    WHEN incoming_version->>'deviceId' < existing_version->>'deviceId' THEN -1
    WHEN incoming_version->>'operationId' > existing_version->>'operationId' THEN 1
    WHEN incoming_version->>'operationId' < existing_version->>'operationId' THEN -1
    ELSE 0 END;
$$;
CREATE OR REPLACE FUNCTION public.sync_apply_command_projection()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  capabilities JSONB;
  current_row public.sync_command_projection%ROWTYPE;
  next_fields JSONB;
  next_versions JSONB;
  incoming_version JSONB;
  existing_version JSONB;
  field_key TEXT;
  field_value JSONB;
  is_delete BOOLEAN := NEW.command LIKE '%.delete' OR NEW.command LIKE '%.permanently_delete';
  is_restore BOOLEAN := NEW.command LIKE '%.restore';
BEGIN
  SELECT capabilities INTO capabilities FROM public.sync_protocol_state WHERE scope = 'global';
  IF NOT (COALESCE(capabilities, '[]'::jsonb) @> '["field-lww-v1"]'::jsonb) THEN RETURN NEW; END IF;
  SELECT * INTO current_row FROM public.sync_command_projection WHERE user_id = NEW.user_id AND entity_type = NEW.entity_type AND entity_id = NEW.entity_id FOR UPDATE;
  next_fields := COALESCE(current_row.fields, '{}'::jsonb);
  next_versions := COALESCE(current_row.field_versions, '{}'::jsonb);
  incoming_version := jsonb_build_object('physicalMs', NEW.logical_clock_physical_ms, 'logical', NEW.logical_clock_logical, 'deviceId', NEW.device_id, 'operationId', NEW.operation_id);
  IF current_row.tombstone IS NOT NULL AND NOT is_restore THEN
    IF public.sync_compare_command_version(current_row.tombstone, incoming_version) >= 0 THEN RETURN NEW; END IF;
  END IF;
  IF is_delete OR is_restore THEN
    IF current_row.tombstone IS NULL OR public.sync_compare_command_version(current_row.tombstone, incoming_version) > 0 THEN
      INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone, updated_at)
      VALUES (NEW.user_id, NEW.entity_type, NEW.entity_id, next_fields, next_versions, CASE WHEN is_delete THEN incoming_version ELSE NULL END, now())
      ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET fields = EXCLUDED.fields, field_versions = EXCLUDED.field_versions, tombstone = EXCLUDED.tombstone, updated_at = EXCLUDED.updated_at;
    END IF;
    RETURN NEW;
  END IF;
  FOR field_key, field_value IN SELECT key, value FROM jsonb_each(NEW.normalized_result_patch) LOOP
    incoming_version := COALESCE(NEW.field_versions->field_key, jsonb_build_object('physicalMs', NEW.logical_clock_physical_ms, 'logical', NEW.logical_clock_logical, 'deviceId', NEW.device_id, 'operationId', NEW.operation_id));
    existing_version := next_versions->field_key;
    IF public.sync_compare_command_version(existing_version, incoming_version) > 0 THEN
      next_fields := jsonb_set(next_fields, ARRAY[field_key], field_value, true);
      next_versions := jsonb_set(next_versions, ARRAY[field_key], incoming_version, true);
    END IF;
  END LOOP;
  INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone, updated_at)
  VALUES (NEW.user_id, NEW.entity_type, NEW.entity_id, next_fields, next_versions, current_row.tombstone, now())
  ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET fields = EXCLUDED.fields, field_versions = EXCLUDED.field_versions, tombstone = EXCLUDED.tombstone, updated_at = EXCLUDED.updated_at;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sync_command_projection ON public.sync_command_log;
CREATE TRIGGER trg_sync_command_projection AFTER INSERT ON public.sync_command_log FOR EACH ROW EXECUTE FUNCTION public.sync_apply_command_projection();
CREATE OR REPLACE FUNCTION public.sync_pull_offline_projections()
RETURNS TABLE (entity_type TEXT, entity_id UUID, fields JSONB, field_versions JSONB, tombstone JSONB, updated_at TIMESTAMPTZ)
LANGUAGE sql SECURITY INVOKER STABLE SET search_path = public, pg_temp AS $$
  SELECT entity_type, entity_id, fields, field_versions, tombstone, updated_at FROM public.sync_command_projection WHERE user_id = (SELECT auth.uid()) ORDER BY entity_type, entity_id;
$$;
REVOKE ALL ON FUNCTION public.sync_compare_command_version(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_compare_command_version(JSONB, JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.sync_apply_command_projection() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_projection() TO service_role;
REVOKE ALL ON FUNCTION public.sync_pull_offline_projections() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_pull_offline_projections() TO authenticated;

-- Source migration 20261114030826_sync_offline_command_domain_apply.sql sha256 b741a13d464865b961db7c965d024a965b35f0d1ab98bcfc37bbac208ea60d3e
CREATE TABLE IF NOT EXISTS public.sync_command_domain_apply_log (
  operation_id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  status TEXT NOT NULL,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_command_domain_apply_log_user
  ON public.sync_command_domain_apply_log (user_id);
ALTER TABLE public.sync_command_domain_apply_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_command_domain_apply_log FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.sync_command_domain_apply_log FROM PUBLIC, anon;
GRANT SELECT ON public.sync_command_domain_apply_log TO authenticated;
GRANT ALL ON public.sync_command_domain_apply_log TO service_role;
DROP POLICY IF EXISTS sync_command_domain_apply_log_owner_select ON public.sync_command_domain_apply_log;
CREATE POLICY sync_command_domain_apply_log_owner_select ON public.sync_command_domain_apply_log FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));
CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  capabilities JSONB;
  domain_result JSONB;
  domain_status TEXT := 'skipped-capability-disabled';
BEGIN
  SELECT capabilities INTO capabilities FROM public.sync_protocol_state WHERE scope = 'global';
  IF NOT (COALESCE(capabilities, '[]'::jsonb) @> '["domain-apply-v1"]'::jsonb) THEN RETURN NEW; END IF;
  BEGIN
    IF NEW.entity_type = 'project' AND NEW.command LIKE '%.delete' THEN
      domain_result := public.sync_delete_project(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project_id', NEW.entity_id, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'task' AND (NEW.command LIKE '%.delete' OR NEW.command LIKE '%.permanently_delete') THEN
      domain_result := public.sync_delete_tasks(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project_id', COALESCE(NEW.normalized_result_patch->>'project_id', NEW.normalized_result_patch->>'projectId'), 'task_ids', jsonb_build_array(NEW.entity_id), 'delete_mode', CASE WHEN NEW.command LIKE '%.permanently_delete' THEN 'purge' ELSE 'soft' END, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'task' THEN
      domain_result := public.sync_upsert_task(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'task', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'project' THEN
      domain_result := public.sync_upsert_project(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'connection' THEN
      domain_result := public.sync_upsert_connection(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'connection', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'black_box_entry' THEN
      domain_result := public.sync_upsert_blackbox_entry(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'entry', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'preference' THEN
      domain_result := public.sync_upsert_user_preferences(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'user_id', NEW.user_id, 'preferences', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'focus_session' THEN
      domain_result := public.sync_upsert_focus_session(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'focus_session', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'routine_task' THEN
      domain_result := public.sync_upsert_routine_task(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'user_id', NEW.user_id, 'routine_task', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'routine_completion' THEN
      domain_result := public.sync_increment_routine_completion(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'user_id', NEW.user_id, 'routine_completion', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSE
      domain_result := jsonb_build_object('status', 'unsupported-domain-entity');
    END IF;
    domain_status := COALESCE(domain_result->>'status', 'unknown');
  EXCEPTION WHEN OTHERS THEN
    domain_result := jsonb_build_object('status', 'domain-apply-error', 'message', SQLERRM);
    domain_status := 'domain-apply-error';
  END;
  INSERT INTO public.sync_command_domain_apply_log(operation_id, user_id, entity_type, entity_id, status, result)
  VALUES (NEW.operation_id, NEW.user_id, NEW.entity_type, NEW.entity_id, domain_status, domain_result)
  ON CONFLICT (operation_id) DO UPDATE SET status = EXCLUDED.status, result = EXCLUDED.result;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS zzz_sync_command_domain_apply ON public.sync_command_log;
CREATE TRIGGER zzz_sync_command_domain_apply AFTER INSERT ON public.sync_command_log FOR EACH ROW EXECUTE FUNCTION public.sync_apply_command_domain_tables();
REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;

-- Source migration 20261114032449_sync_offline_command_projection_ambiguity_fix.sql sha256 9a70b1b7701f7a2732e1680680c4631bb81db5d9ac3f5f7e222b58e76032959d
CREATE OR REPLACE FUNCTION public.sync_apply_command_projection()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_capabilities JSONB;
  current_row public.sync_command_projection%ROWTYPE;
  next_fields JSONB;
  next_versions JSONB;
  incoming_version JSONB;
  existing_version JSONB;
  field_key TEXT;
  field_value JSONB;
  is_delete BOOLEAN := NEW.command LIKE '%.delete' OR NEW.command LIKE '%.permanently_delete';
  is_restore BOOLEAN := NEW.command LIKE '%.restore';
BEGIN
  SELECT s.capabilities INTO v_capabilities FROM public.sync_protocol_state AS s WHERE s.scope = 'global';
  IF NOT (COALESCE(v_capabilities, '[]'::jsonb) @> '["field-lww-v1"]'::jsonb) THEN RETURN NEW; END IF;
  SELECT * INTO current_row FROM public.sync_command_projection WHERE user_id = NEW.user_id AND entity_type = NEW.entity_type AND entity_id = NEW.entity_id FOR UPDATE;
  next_fields := COALESCE(current_row.fields, '{}'::jsonb);
  next_versions := COALESCE(current_row.field_versions, '{}'::jsonb);
  incoming_version := jsonb_build_object('physicalMs', NEW.logical_clock_physical_ms, 'logical', NEW.logical_clock_logical, 'deviceId', NEW.device_id, 'operationId', NEW.operation_id);
  IF current_row.tombstone IS NOT NULL AND NOT is_restore THEN
    IF public.sync_compare_command_version(current_row.tombstone, incoming_version) >= 0 THEN RETURN NEW; END IF;
  END IF;
  IF is_delete OR is_restore THEN
    IF current_row.tombstone IS NULL OR public.sync_compare_command_version(current_row.tombstone, incoming_version) > 0 THEN
      INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone, updated_at)
      VALUES (NEW.user_id, NEW.entity_type, NEW.entity_id, next_fields, next_versions, CASE WHEN is_delete THEN incoming_version ELSE NULL END, now())
      ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET fields = EXCLUDED.fields, field_versions = EXCLUDED.field_versions, tombstone = EXCLUDED.tombstone, updated_at = EXCLUDED.updated_at;
    END IF;
    RETURN NEW;
  END IF;
  FOR field_key, field_value IN SELECT key, value FROM jsonb_each(NEW.normalized_result_patch) LOOP
    incoming_version := COALESCE(NEW.field_versions->field_key, jsonb_build_object('physicalMs', NEW.logical_clock_physical_ms, 'logical', NEW.logical_clock_logical, 'deviceId', NEW.device_id, 'operationId', NEW.operation_id));
    existing_version := next_versions->field_key;
    IF public.sync_compare_command_version(existing_version, incoming_version) > 0 THEN
      next_fields := jsonb_set(next_fields, ARRAY[field_key], field_value, true);
      next_versions := jsonb_set(next_versions, ARRAY[field_key], incoming_version, true);
    END IF;
  END LOOP;
  INSERT INTO public.sync_command_projection(user_id, entity_type, entity_id, fields, field_versions, tombstone, updated_at)
  VALUES (NEW.user_id, NEW.entity_type, NEW.entity_id, next_fields, next_versions, current_row.tombstone, now())
  ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET fields = EXCLUDED.fields, field_versions = EXCLUDED.field_versions, tombstone = EXCLUDED.tombstone, updated_at = EXCLUDED.updated_at;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sync_apply_command_projection() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_projection() TO service_role;

-- Source migration 20261114032615_sync_offline_command_domain_apply_ambiguity_fix.sql sha256 1574d531ac82b45fc48b9aeb019121cd89cb21e116b814d0b1be1befa88d5cea
CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_capabilities JSONB;
  domain_result JSONB;
  domain_status TEXT := 'skipped-capability-disabled';
BEGIN
  SELECT s.capabilities INTO v_capabilities FROM public.sync_protocol_state AS s WHERE s.scope = 'global';
  IF NOT (COALESCE(v_capabilities, '[]'::jsonb) @> '["domain-apply-v1"]'::jsonb) THEN RETURN NEW; END IF;
  BEGIN
    IF NEW.entity_type = 'project' AND NEW.command LIKE '%.delete' THEN
      domain_result := public.sync_delete_project(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project_id', NEW.entity_id, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'task' AND (NEW.command LIKE '%.delete' OR NEW.command LIKE '%.permanently_delete') THEN
      domain_result := public.sync_delete_tasks(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project_id', COALESCE(NEW.normalized_result_patch->>'project_id', NEW.normalized_result_patch->>'projectId'), 'task_ids', jsonb_build_array(NEW.entity_id), 'delete_mode', CASE WHEN NEW.command LIKE '%.permanently_delete' THEN 'purge' ELSE 'soft' END, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'task' THEN
      domain_result := public.sync_upsert_task(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'task', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'project' THEN
      domain_result := public.sync_upsert_project(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'connection' THEN
      domain_result := public.sync_upsert_connection(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'connection', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'black_box_entry' THEN
      domain_result := public.sync_upsert_blackbox_entry(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'entry', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'preference' THEN
      domain_result := public.sync_upsert_user_preferences(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'user_id', NEW.user_id, 'preferences', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'focus_session' THEN
      domain_result := public.sync_upsert_focus_session(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'focus_session', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'routine_task' THEN
      domain_result := public.sync_upsert_routine_task(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'user_id', NEW.user_id, 'routine_task', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'routine_completion' THEN
      domain_result := public.sync_increment_routine_completion(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'user_id', NEW.user_id, 'routine_completion', NEW.normalized_result_patch, 'client_origin', 'offline-command-domain-apply'));
    ELSE
      domain_result := jsonb_build_object('status', 'unsupported-domain-entity');
    END IF;
    domain_status := COALESCE(domain_result->>'status', 'unknown');
  EXCEPTION WHEN OTHERS THEN
    domain_result := jsonb_build_object('status', 'domain-apply-error', 'message', SQLERRM);
    domain_status := 'domain-apply-error';
  END;
  INSERT INTO public.sync_command_domain_apply_log(operation_id, user_id, entity_type, entity_id, status, result)
  VALUES (NEW.operation_id, NEW.user_id, NEW.entity_type, NEW.entity_id, domain_status, domain_result)
  ON CONFLICT (operation_id) DO UPDATE SET status = EXCLUDED.status, result = EXCLUDED.result;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;

-- Source migration 20261114033537_sync_offline_command_domain_apply_nested_payload_fix.sql sha256 daa429635bf41bdd9f5f5461051571e97fa5a0d94a0abd671bf4c0ef89e86800
CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_capabilities JSONB;
  domain_result JSONB;
  domain_status TEXT := 'skipped-capability-disabled';
BEGIN
  SELECT s.capabilities INTO v_capabilities FROM public.sync_protocol_state AS s WHERE s.scope = 'global';
  IF NOT (COALESCE(v_capabilities, '[]'::jsonb) @> '["domain-apply-v1"]'::jsonb) THEN RETURN NEW; END IF;
  BEGIN
    IF NEW.entity_type = 'project' AND NEW.command LIKE '%.delete' THEN
      domain_result := public.sync_delete_project(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project_id', NEW.entity_id, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'task' AND (NEW.command LIKE '%.delete' OR NEW.command LIKE '%.permanently_delete') THEN
      domain_result := public.sync_delete_tasks(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project_id', COALESCE(NEW.normalized_result_patch->>'project_id', NEW.normalized_result_patch->>'projectId'), 'task_ids', jsonb_build_array(NEW.entity_id), 'delete_mode', CASE WHEN NEW.command LIKE '%.permanently_delete' THEN 'purge' ELSE 'soft' END, 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'task' THEN
      domain_result := public.sync_upsert_task(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'task', COALESCE(NEW.normalized_result_patch->'task', NEW.normalized_result_patch), 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'project' THEN
      domain_result := public.sync_upsert_project(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'project', COALESCE(NEW.normalized_result_patch->'project', NEW.normalized_result_patch), 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'connection' THEN
      domain_result := public.sync_upsert_connection(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'connection', COALESCE(NEW.normalized_result_patch->'connection', NEW.normalized_result_patch), 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'black_box_entry' THEN
      domain_result := public.sync_upsert_blackbox_entry(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'entry', COALESCE(NEW.normalized_result_patch->'entry', NEW.normalized_result_patch), 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'preference' THEN
      domain_result := public.sync_upsert_user_preferences(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'base_updated_at', NEW.base_updated_at, 'user_id', NEW.user_id, 'preferences', COALESCE(NEW.normalized_result_patch->'preferences', NEW.normalized_result_patch), 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'focus_session' THEN
      domain_result := public.sync_upsert_focus_session(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'focus_session', COALESCE(NEW.normalized_result_patch->'focus_session', NEW.normalized_result_patch), 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'routine_task' THEN
      domain_result := public.sync_upsert_routine_task(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'user_id', NEW.user_id, 'routine_task', COALESCE(NEW.normalized_result_patch->'routine_task', NEW.normalized_result_patch), 'client_origin', 'offline-command-domain-apply'));
    ELSIF NEW.entity_type = 'routine_completion' THEN
      domain_result := public.sync_increment_routine_completion(jsonb_build_object('operation_id', NEW.operation_id, 'protocol_version', 1, 'user_id', NEW.user_id, 'routine_completion', COALESCE(NEW.normalized_result_patch->'routine_completion', NEW.normalized_result_patch), 'client_origin', 'offline-command-domain-apply'));
    ELSE
      domain_result := jsonb_build_object('status', 'unsupported-domain-entity');
    END IF;
    domain_status := COALESCE(domain_result->>'status', 'unknown');
  EXCEPTION WHEN OTHERS THEN
    domain_result := jsonb_build_object('status', 'domain-apply-error', 'message', SQLERRM);
    domain_status := 'domain-apply-error';
  END;
  INSERT INTO public.sync_command_domain_apply_log(operation_id, user_id, entity_type, entity_id, status, result)
  VALUES (NEW.operation_id, NEW.user_id, NEW.entity_type, NEW.entity_id, domain_status, domain_result)
  ON CONFLICT (operation_id) DO UPDATE SET status = EXCLUDED.status, result = EXCLUDED.result;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;

-- Source migration 20261114094736_sync_offline_command_domain_apply_ack.sql sha256 954223940b5040dc0c95a5a36c0d3a63a39ba4eedd6e722f11b24b6ef1ac019d
-- Gate command-mode acknowledgements on owner-scoped domain apply evidence.
-- Unsupported command kinds are recorded but never translated into an upsert.

CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_capabilities JSONB;
  domain_result JSONB;
  domain_status TEXT := 'skipped-capability-disabled';
  v_supported BOOLEAN := false;
BEGIN
  SELECT s.capabilities INTO v_capabilities
    FROM public.sync_protocol_state AS s WHERE s.scope = 'global';
  IF NOT (COALESCE(v_capabilities, '[]'::jsonb) @> '["domain-apply-v1"]'::jsonb) THEN
    RETURN NEW;
  END IF;

  v_supported := CASE NEW.entity_type
    WHEN 'project' THEN NEW.command IN ('project.create', 'project.update', 'project.delete', 'project.restore')
    WHEN 'task' THEN NEW.command IN (
      'task.create', 'task.update', 'task.delete', 'task.permanently_delete', 'task.restore',
      'task.move', 'task.reorder', 'task.detach', 'task.assign', 'task.tags.update',
      'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update'
    )
    WHEN 'connection' THEN NEW.command IN ('connection.create', 'connection.update', 'connection.restore', 'connection.reorder')
    WHEN 'black_box_entry' THEN NEW.command IN ('black_box_entry.create', 'black_box_entry.update')
    WHEN 'preference' THEN NEW.command IN ('preference.create', 'preference.update')
    WHEN 'focus_session' THEN NEW.command IN ('focus_session.create', 'focus_session.update')
    WHEN 'routine_task' THEN NEW.command IN ('routine_task.create', 'routine_task.update')
    WHEN 'routine_completion' THEN NEW.command = 'routine_completion.create'
    ELSE false
  END;

  IF NOT v_supported THEN
    domain_result := jsonb_build_object('status', 'unsupported-domain-command', 'command', NEW.command, 'entityType', NEW.entity_type);
    domain_status := 'unsupported-domain-command';
  ELSE
    BEGIN
      IF NEW.entity_type = 'project' AND NEW.command = 'project.delete' THEN
        domain_result := public.sync_delete_project(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at, 'project_id', NEW.entity_id,
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'task' AND NEW.command IN ('task.delete', 'task.permanently_delete') THEN
        domain_result := public.sync_delete_tasks(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'project_id', COALESCE(
            NEW.normalized_result_patch->>'project_id',
            NEW.normalized_result_patch->>'projectId',
            NEW.normalized_result_patch->'task'->>'project_id',
            NEW.normalized_result_patch->'task'->>'projectId',
            NEW.envelope->>'projectId',
            NEW.envelope->>'project_id'
          ),
          'task_ids', jsonb_build_array(NEW.entity_id),
          'delete_mode', CASE WHEN NEW.command = 'task.permanently_delete' THEN 'purge' ELSE 'soft' END,
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'task' THEN
        domain_result := public.sync_upsert_task(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'task', COALESCE(NEW.normalized_result_patch->'task', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'project' THEN
        domain_result := public.sync_upsert_project(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'project', COALESCE(NEW.normalized_result_patch->'project', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'connection' THEN
        domain_result := public.sync_upsert_connection(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'connection', COALESCE(NEW.normalized_result_patch->'connection', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'black_box_entry' THEN
        domain_result := public.sync_upsert_blackbox_entry(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'entry', COALESCE(NEW.normalized_result_patch->'entry', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'preference' THEN
        domain_result := public.sync_upsert_user_preferences(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at, 'user_id', NEW.user_id,
          'preferences', COALESCE(NEW.normalized_result_patch->'preferences', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'focus_session' THEN
        domain_result := public.sync_upsert_focus_session(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'focus_session', COALESCE(NEW.normalized_result_patch->'focus_session', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'routine_task' THEN
        domain_result := public.sync_upsert_routine_task(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'user_id', NEW.user_id,
          'routine_task', COALESCE(NEW.normalized_result_patch->'routine_task', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'routine_completion' THEN
        domain_result := public.sync_increment_routine_completion(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'user_id', NEW.user_id,
          'routine_completion', COALESCE(NEW.normalized_result_patch->'routine_completion', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      END IF;
      domain_status := COALESCE(domain_result->>'status', 'unknown');
    EXCEPTION WHEN OTHERS THEN
      domain_result := jsonb_build_object('status', 'domain-apply-error', 'message', SQLERRM);
      domain_status := 'domain-apply-error';
    END;
  END IF;

  INSERT INTO public.sync_command_domain_apply_log(
    operation_id, user_id, entity_type, entity_id, status, result
  ) VALUES (
    NEW.operation_id, NEW.user_id, NEW.entity_type, NEW.entity_id, domain_status, domain_result
  ) ON CONFLICT (operation_id) DO UPDATE SET status = EXCLUDED.status, result = EXCLUDED.result;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;

CREATE OR REPLACE FUNCTION public.sync_get_offline_command_status(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_command_status TEXT;
  v_entity_type TEXT;
  v_entity_id UUID;
  v_domain_status TEXT;
  v_domain_result JSONB;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required');
  END IF;
  IF jsonb_typeof(payload) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-payload');
  END IF;
  BEGIN
    v_operation_id := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id');
  END;
  IF v_operation_id IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'missing-operation-id');
  END IF;

  SELECT c.status, c.entity_type, c.entity_id, d.status, d.result
    INTO v_command_status, v_entity_type, v_entity_id, v_domain_status, v_domain_result
    FROM public.sync_command_log AS c
    LEFT JOIN public.sync_command_domain_apply_log AS d
      ON d.operation_id = c.operation_id AND d.user_id = c.user_id
    WHERE c.operation_id = v_operation_id AND c.user_id = v_user;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'offline-command-not-found', 'operationId', v_operation_id);
  END IF;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_domain_status IN ('applied', 'idempotent-replay') THEN v_domain_status ELSE 'rejected' END,
    'operationId', v_operation_id,
    'commandStatus', v_command_status,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'domainApplyStatus', COALESCE(v_domain_status, 'missing'),
    'domainApplyResult', v_domain_result,
    'appliedToDomainTables', v_domain_status IN ('applied', 'idempotent-replay')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_get_offline_command_status(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_get_offline_command_status(JSONB) TO authenticated;
COMMENT ON FUNCTION public.sync_get_offline_command_status(JSONB) IS
  'Owner-scoped readback for command replay acknowledgement. accepted-shadow is not success until domain-apply status is confirmed.';

-- Source migration 20261114123814_sync_offline_command_exact_allowlist.sql sha256 83d459c669961a7d8ee1c1ae71eacab6eeef242cd68f4c644643d20b73ef5c71
-- Reject unsupported command/entity pairs before they enter the shadow command log.
-- Keep this allowlist aligned with OFFLINE_SYNC_SERVER_DOMAIN_COMMANDS and the domain-apply trigger.
CREATE OR REPLACE FUNCTION public.sync_apply_offline_command(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_entity_id UUID;
  v_operation_text TEXT := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '');
  v_entity_type TEXT := NULLIF(payload->>'entityType', '');
  v_entity_id_text TEXT := NULLIF(payload->>'entityId', '');
  v_command TEXT := NULLIF(payload->>'command', '');
  v_installation_id TEXT := NULLIF(COALESCE(payload->>'installationId', payload->>'installation_id'), '');
  v_device_id TEXT := NULLIF(payload->>'deviceId', '');
  v_clock JSONB := COALESCE(payload->'logicalClock', '{}'::jsonb);
  v_physical_ms BIGINT;
  v_logical BIGINT;
  v_existing public.sync_command_log%ROWTYPE;
  v_capabilities JSONB;
  v_capability_enabled BOOLEAN := false;
  v_reason TEXT;
  v_supported_command BOOLEAN := false;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required');
  END IF;

  IF jsonb_typeof(payload) <> 'object' OR v_operation_text IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;

  BEGIN
    v_operation_id := v_operation_text::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id');
  END;

  IF v_entity_type IS NULL OR v_entity_id_text IS NULL OR v_command IS NULL
     OR v_installation_id IS NULL OR v_device_id IS NULL
     OR jsonb_typeof(v_clock) IS DISTINCT FROM 'object'
     OR jsonb_typeof(payload->'normalizedResultPatch') IS DISTINCT FROM 'object'
     OR jsonb_typeof(COALESCE(payload->'dependencyOperationIds', '[]'::jsonb)) IS DISTINCT FROM 'array'
     THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;

  IF payload ? 'fieldVersions' AND jsonb_typeof(payload->'fieldVersions') IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-field-versions');
  END IF;

  IF jsonb_typeof(v_clock->'physicalMs') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_clock->'logical') IS DISTINCT FROM 'number'
     OR (payload ? 'baseVersion' AND NULLIF(payload->>'baseVersion', '') IS NOT NULL
       AND NULLIF(payload->>'baseVersion', '') !~ '^-?[0-9]+$')
     OR (payload ? 'fieldVersions' AND EXISTS (
       SELECT 1 FROM jsonb_each(payload->'fieldVersions') AS field_entry
       WHERE jsonb_typeof(field_entry.value) IS DISTINCT FROM 'object'
          OR jsonb_typeof(field_entry.value->'physicalMs') IS DISTINCT FROM 'number'
          OR jsonb_typeof(field_entry.value->'logical') IS DISTINCT FROM 'number'
          OR jsonb_typeof(field_entry.value->'deviceId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(field_entry.value->'operationId') IS DISTINCT FROM 'string'
     )) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;

  IF v_entity_type NOT IN ('task', 'project', 'connection', 'black_box_entry', 'preference', 'focus_session', 'routine_task', 'routine_completion')
     OR split_part(v_command, '.', 1) <> v_entity_type THEN
    v_reason := 'unsupported-command-entity';
  ELSE
    v_supported_command := CASE v_entity_type
      WHEN 'project' THEN v_command IN ('project.create', 'project.update', 'project.delete', 'project.restore')
      WHEN 'task' THEN v_command IN (
        'task.create', 'task.update', 'task.delete', 'task.permanently_delete', 'task.restore',
        'task.move', 'task.reorder', 'task.detach', 'task.assign', 'task.tags.update',
        'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update'
      )
      WHEN 'connection' THEN v_command IN ('connection.create', 'connection.update', 'connection.restore', 'connection.reorder')
      WHEN 'black_box_entry' THEN v_command IN ('black_box_entry.create', 'black_box_entry.update')
      WHEN 'preference' THEN v_command IN ('preference.create', 'preference.update')
      WHEN 'focus_session' THEN v_command IN ('focus_session.create', 'focus_session.update')
      WHEN 'routine_task' THEN v_command IN ('routine_task.create', 'routine_task.update')
      WHEN 'routine_completion' THEN v_command = 'routine_completion.create'
      ELSE false
    END;

    IF NOT v_supported_command THEN
      v_reason := 'unsupported-domain-command';
    ELSIF jsonb_typeof(payload->'fieldVersions') IS NOT NULL
          AND jsonb_typeof(payload->'fieldVersions') <> 'object' THEN
      v_reason := 'invalid-field-versions';
    END IF;
  END IF;

  BEGIN
    v_entity_id := v_entity_id_text::UUID;
    v_physical_ms := (v_clock->>'physicalMs')::BIGINT;
    v_logical := (v_clock->>'logical')::BIGINT;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-identity-or-logical-clock');
  END;

  IF v_physical_ms < 0 OR v_logical < 0 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;

  SELECT capabilities
    INTO v_capabilities
    FROM public.sync_protocol_state
    WHERE scope = 'global';
  v_capability_enabled := COALESCE(v_capabilities, '[]'::jsonb) @> '["command-envelope-v1"]'::jsonb;

  IF NOT v_capability_enabled THEN
    v_reason := COALESCE(v_reason, 'command-capability-disabled');
  END IF;

  IF v_reason IS NOT NULL THEN
    PERFORM public.record_sync_write_quarantine(
      v_operation_id,
      v_user,
      COALESCE(v_entity_type, 'offline-command'),
      v_entity_id,
      NULL,
      NULL,
      v_reason,
      payload
    );
    RETURN jsonb_build_object('status', 'quarantined', 'reason', v_reason, 'operationId', v_operation_id);
  END IF;

  SELECT * INTO v_existing
    FROM public.sync_command_log
    WHERE operation_id = v_operation_id;
  IF FOUND THEN
    IF v_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
    END IF;
    RETURN jsonb_build_object(
      'status', 'idempotent-replay',
      'operationId', v_operation_id,
      'entityType', v_existing.entity_type,
      'entityId', v_existing.entity_id
    );
  END IF;

  INSERT INTO public.sync_command_log (
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, base_version,
    base_updated_at, dependency_operation_ids, intent, normalized_result_patch,
    field_versions, envelope, status
  ) VALUES (
    v_operation_id,
    v_user,
    v_installation_id,
    v_device_id,
    v_entity_type,
    v_entity_id,
    v_command,
    v_physical_ms,
    v_logical,
    NULLIF(payload->>'baseVersion', '')::BIGINT,
    NULLIF(COALESCE(payload->>'baseUpdatedAt', payload->>'base_updated_at'), ''),
    COALESCE(payload->'dependencyOperationIds', '[]'::jsonb),
    COALESCE(payload->'intent', '{}'::jsonb),
    payload->'normalizedResultPatch',
    COALESCE(payload->'fieldVersions', '{}'::jsonb),
    payload,
    'accepted-shadow'
  );

  RETURN jsonb_build_object(
    'status', 'accepted-shadow',
    'operationId', v_operation_id,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'appliedToDomainTables', false,
    'projectionApplied', COALESCE(v_capabilities, '[]'::jsonb) @> '["field-lww-v1"]'::jsonb
  );
EXCEPTION WHEN unique_violation THEN
  SELECT * INTO v_existing
    FROM public.sync_command_log
    WHERE operation_id = v_operation_id;
  IF FOUND AND v_existing.user_id = v_user THEN
    RETURN jsonb_build_object('status', 'idempotent-replay', 'operationId', v_operation_id);
  END IF;
  RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
END;
$$;

REVOKE ALL ON FUNCTION public.sync_apply_offline_command(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_apply_offline_command(JSONB) TO authenticated;
COMMENT ON FUNCTION public.sync_apply_offline_command(JSONB) IS
  'Capability-gated command ingest with an exact entity/operation allowlist. Unsupported commands are quarantined before command-log insert.';

-- Source migration 20261114153135_sync_offline_command_projection_index_cleanup.sql sha256 1ee1b02ea643e874d333e5df27f9e79f7b73213ed8b14ba040cbec258de7aeeb
-- The composite primary key already covers owner/entity projection lookups.
-- Remove the identical secondary index to avoid duplicated write and storage cost.
DROP INDEX IF EXISTS public.idx_sync_command_projection_owner_entity;

-- Source migration 20261115165939_sync_offline_command_final_domain_apply_fence.sql sha256 b7fd4200fb91c3ab676af03e2c5b01ed5d6008c2b78d373a86b7fe2ec9e38e3f
-- Final domain-apply override after the exact-allowlist migration sequence.
-- Keeps production capability enabled while fail-closing connection tombstones
-- and stale legacy RPC acknowledgements.

CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_capabilities JSONB;
  domain_result JSONB;
  domain_status TEXT := 'skipped-capability-disabled';
  v_supported BOOLEAN := false;
BEGIN
  SELECT s.capabilities INTO v_capabilities
    FROM public.sync_protocol_state AS s WHERE s.scope = 'global';
  IF NOT (COALESCE(v_capabilities, '[]'::jsonb) @> '["domain-apply-v1"]'::jsonb) THEN
    RETURN NEW;
  END IF;

  v_supported := CASE NEW.entity_type
    WHEN 'project' THEN NEW.command IN ('project.create', 'project.update', 'project.delete', 'project.restore')
    WHEN 'task' THEN NEW.command IN (
      'task.create', 'task.update', 'task.delete', 'task.permanently_delete', 'task.restore',
      'task.move', 'task.reorder', 'task.detach', 'task.assign', 'task.tags.update',
      'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update'
    )
    WHEN 'connection' THEN NEW.command IN ('connection.create', 'connection.update', 'connection.restore', 'connection.reorder')
    WHEN 'black_box_entry' THEN NEW.command IN ('black_box_entry.create', 'black_box_entry.update')
    WHEN 'preference' THEN NEW.command IN ('preference.create', 'preference.update')
    WHEN 'focus_session' THEN NEW.command IN ('focus_session.create', 'focus_session.update')
    WHEN 'routine_task' THEN NEW.command IN ('routine_task.create', 'routine_task.update')
    WHEN 'routine_completion' THEN NEW.command = 'routine_completion.create'
    ELSE false
  END;

  IF NOT v_supported THEN
    domain_result := jsonb_build_object('status', 'unsupported-domain-command', 'command', NEW.command, 'entityType', NEW.entity_type);
    domain_status := 'unsupported-domain-command';
  ELSE
    BEGIN
      IF NEW.entity_type = 'project' AND NEW.command = 'project.delete' THEN
        domain_result := public.sync_delete_project(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at, 'project_id', NEW.entity_id,
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'task' AND NEW.command IN ('task.delete', 'task.permanently_delete') THEN
        domain_result := public.sync_delete_tasks(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'project_id', COALESCE(
            NEW.normalized_result_patch->>'project_id',
            NEW.normalized_result_patch->>'projectId',
            NEW.normalized_result_patch->'task'->>'project_id',
            NEW.normalized_result_patch->'task'->>'projectId',
            NEW.envelope->>'projectId',
            NEW.envelope->>'project_id'
          ),
          'task_ids', jsonb_build_array(NEW.entity_id),
          'delete_mode', CASE WHEN NEW.command = 'task.permanently_delete' THEN 'purge' ELSE 'soft' END,
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'task' THEN
        domain_result := public.sync_upsert_task(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'task', COALESCE(NEW.normalized_result_patch->'task', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'project' THEN
        domain_result := public.sync_upsert_project(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'project', COALESCE(NEW.normalized_result_patch->'project', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'connection' THEN
        domain_result := public.sync_upsert_connection(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'connection', jsonb_build_object(
            'id', COALESCE(NEW.normalized_result_patch->'connection'->>'id', NEW.entity_id::TEXT),
            'project_id', COALESCE(
              NEW.normalized_result_patch->'connection'->>'project_id',
              NEW.normalized_result_patch->'connection'->>'projectId',
              NEW.normalized_result_patch->>'project_id',
              NEW.normalized_result_patch->>'projectId'
            ),
            'source_id', COALESCE(
              NEW.normalized_result_patch->'connection'->>'source_id',
              NEW.normalized_result_patch->'connection'->>'sourceId',
              NEW.normalized_result_patch->'connection'->>'source'
            ),
            'target_id', COALESCE(
              NEW.normalized_result_patch->'connection'->>'target_id',
              NEW.normalized_result_patch->'connection'->>'targetId',
              NEW.normalized_result_patch->'connection'->>'target'
            ),
            'title', NEW.normalized_result_patch->'connection'->>'title',
            'description', NEW.normalized_result_patch->'connection'->>'description',
            'updated_at', COALESCE(
              NEW.normalized_result_patch->'connection'->>'updated_at',
              NEW.normalized_result_patch->'connection'->>'updatedAt'
            ),
            'deleted_at', COALESCE(
              NEW.normalized_result_patch->'connection'->>'deleted_at',
              NEW.normalized_result_patch->'connection'->>'deletedAt'
            )
          ),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'black_box_entry' THEN
        domain_result := public.sync_upsert_blackbox_entry(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at,
          'entry', COALESCE(NEW.normalized_result_patch->'entry', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'preference' THEN
        domain_result := public.sync_upsert_user_preferences(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'base_updated_at', NEW.base_updated_at, 'user_id', NEW.user_id,
          'preferences', COALESCE(NEW.normalized_result_patch->'preferences', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'focus_session' THEN
        domain_result := public.sync_upsert_focus_session(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'focus_session', COALESCE(NEW.normalized_result_patch->'focus_session', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'routine_task' THEN
        domain_result := public.sync_upsert_routine_task(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'user_id', NEW.user_id,
          'routine_task', COALESCE(NEW.normalized_result_patch->'routine_task', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      ELSIF NEW.entity_type = 'routine_completion' THEN
        domain_result := public.sync_increment_routine_completion(jsonb_build_object(
          'operation_id', NEW.operation_id, 'protocol_version', 1,
          'user_id', NEW.user_id,
          'routine_completion', COALESCE(NEW.normalized_result_patch->'routine_completion', NEW.normalized_result_patch),
          'client_origin', 'offline-command-domain-apply'
        ));
      END IF;
      domain_status := COALESCE(domain_result->>'status', 'unknown');
      IF NEW.entity_type = 'connection'
        AND COALESCE(domain_result->>'stale_payload', 'false') = 'true'
        AND domain_status IN ('applied', 'idempotent-replay')
      THEN
        domain_result := jsonb_build_object(
          'status', 'stale-payload',
          'reason', 'legacy-rpc-reported-stale-payload',
          'entityType', NEW.entity_type,
          'entityId', NEW.entity_id,
          'rawRpcResult', domain_result
        );
        domain_status := 'stale-payload';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      domain_result := jsonb_build_object('status', 'domain-apply-error', 'message', SQLERRM);
      domain_status := 'domain-apply-error';
    END;
  END IF;

  INSERT INTO public.sync_command_domain_apply_log(
    operation_id, user_id, entity_type, entity_id, status, result
  ) VALUES (
    NEW.operation_id, NEW.user_id, NEW.entity_type, NEW.entity_id, domain_status, domain_result
  ) ON CONFLICT (operation_id) DO UPDATE SET status = EXCLUDED.status, result = EXCLUDED.result;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS zzz_sync_command_domain_apply ON public.sync_command_log;
CREATE TRIGGER zzz_sync_command_domain_apply
AFTER INSERT ON public.sync_command_log
FOR EACH ROW EXECUTE FUNCTION public.sync_apply_command_domain_tables();

REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;

-- Offline command capture is feature/capability gated; fresh-init leaves capabilities at their empty default.

-- FINAL CONVERGENCE: 20261128100000 offline command receipt identity
-- Source migration sha256 56D6DFF4C1F837091FD5210CB058DFECBD58AD194FD1A5435BB280844D020EE6
-- Bind both normal replay and concurrent unique-key replay to the exact command.
-- Existing receipts deliberately retain NULL digest: an old operation ID alone
-- is not evidence that a newly submitted command was applied.
-- Identity is derived from the retained envelope, avoiding another payload copy.
ALTER TABLE public.sync_command_log
  ADD COLUMN IF NOT EXISTS command_digest TEXT;

CREATE OR REPLACE FUNCTION public.sync_offline_command_identity(payload JSONB, owner_user_id UUID)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $identity$
  SELECT jsonb_build_object(
    'identityVersion', 1,
    'schemaVersion', payload->'schemaVersion',
    'operationId', COALESCE(payload->>'operationId', payload->>'operation_id'),
    'ownerUserId', owner_user_id,
    'installationId', COALESCE(payload->>'installationId', payload->>'installation_id'),
    'deviceId', payload->>'deviceId',
    'logicalClock', COALESCE(payload->'logicalClock', '{}'::jsonb),
    'entityType', payload->>'entityType',
    'entityId', payload->>'entityId',
    'projectId', NULLIF(COALESCE(payload->>'projectId', payload->>'project_id'), ''),
    'command', payload->>'command',
    'intent', COALESCE(payload->'intent', '{}'::jsonb),
    'baseVersion', NULLIF(payload->>'baseVersion', '')::BIGINT,
    'baseUpdatedAt', NULLIF(COALESCE(payload->>'baseUpdatedAt', payload->>'base_updated_at'), ''),
    'normalizedResultPatch', payload->'normalizedResultPatch',
    'dependencyOperationIds', COALESCE(payload->'dependencyOperationIds', '[]'::jsonb),
    'fieldVersions', COALESCE(payload->'fieldVersions', '{}'::jsonb)
  );
$identity$;
REVOKE ALL ON FUNCTION public.sync_offline_command_identity(JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_offline_command_identity(JSONB, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_apply_offline_command(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_entity_id UUID;
  v_operation_text TEXT := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '');
  v_entity_type TEXT := NULLIF(payload->>'entityType', '');
  v_entity_id_text TEXT := NULLIF(payload->>'entityId', '');
  v_command TEXT := NULLIF(payload->>'command', '');
  v_installation_id TEXT := NULLIF(COALESCE(payload->>'installationId', payload->>'installation_id'), '');
  v_device_id TEXT := NULLIF(payload->>'deviceId', '');
  v_clock JSONB := COALESCE(payload->'logicalClock', '{}'::jsonb);
  v_physical_ms BIGINT;
  v_logical BIGINT;
  v_existing public.sync_command_log%ROWTYPE;
  v_capabilities JSONB;
  v_capability_enabled BOOLEAN := false;
  v_reason TEXT;
  v_supported_command BOOLEAN := false;
  v_command_identity JSONB;
  v_command_digest TEXT;
  v_existing_identity JSONB;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required');
  END IF;

  IF jsonb_typeof(payload) <> 'object' OR v_operation_text IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;

  BEGIN
    v_operation_id := v_operation_text::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id');
  END;

  IF v_entity_type IS NULL OR v_entity_id_text IS NULL OR v_command IS NULL
     OR v_installation_id IS NULL OR v_device_id IS NULL
     OR jsonb_typeof(v_clock) IS DISTINCT FROM 'object'
     OR jsonb_typeof(payload->'normalizedResultPatch') IS DISTINCT FROM 'object'
     OR jsonb_typeof(COALESCE(payload->'dependencyOperationIds', '[]'::jsonb)) IS DISTINCT FROM 'array'
     THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;

  IF payload ? 'fieldVersions' AND jsonb_typeof(payload->'fieldVersions') IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-field-versions');
  END IF;

  IF jsonb_typeof(v_clock->'physicalMs') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_clock->'logical') IS DISTINCT FROM 'number'
     OR (payload ? 'baseVersion' AND NULLIF(payload->>'baseVersion', '') IS NOT NULL
       AND NULLIF(payload->>'baseVersion', '') !~ '^-?[0-9]+$')
     OR (payload ? 'fieldVersions' AND EXISTS (
       SELECT 1 FROM jsonb_each(payload->'fieldVersions') AS field_entry
       WHERE jsonb_typeof(field_entry.value) IS DISTINCT FROM 'object'
          OR jsonb_typeof(field_entry.value->'physicalMs') IS DISTINCT FROM 'number'
          OR jsonb_typeof(field_entry.value->'logical') IS DISTINCT FROM 'number'
          OR jsonb_typeof(field_entry.value->'deviceId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(field_entry.value->'operationId') IS DISTINCT FROM 'string'
     )) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;

  IF v_entity_type NOT IN ('task', 'project', 'connection', 'black_box_entry', 'preference', 'focus_session', 'routine_task', 'routine_completion')
     OR split_part(v_command, '.', 1) <> v_entity_type THEN
    v_reason := 'unsupported-command-entity';
  ELSE
    v_supported_command := CASE v_entity_type
      WHEN 'project' THEN v_command IN ('project.create', 'project.update', 'project.delete', 'project.restore')
      WHEN 'task' THEN v_command IN (
        'task.create', 'task.update', 'task.delete', 'task.permanently_delete', 'task.restore',
        'task.move', 'task.reorder', 'task.detach', 'task.assign', 'task.tags.update',
        'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update'
      )
      WHEN 'connection' THEN v_command IN ('connection.create', 'connection.update', 'connection.restore', 'connection.reorder')
      WHEN 'black_box_entry' THEN v_command IN ('black_box_entry.create', 'black_box_entry.update')
      WHEN 'preference' THEN v_command IN ('preference.create', 'preference.update')
      WHEN 'focus_session' THEN v_command IN ('focus_session.create', 'focus_session.update')
      WHEN 'routine_task' THEN v_command IN ('routine_task.create', 'routine_task.update')
      WHEN 'routine_completion' THEN v_command = 'routine_completion.create'
      ELSE false
    END;

    IF NOT v_supported_command THEN
      v_reason := 'unsupported-domain-command';
    ELSIF jsonb_typeof(payload->'fieldVersions') IS NOT NULL
          AND jsonb_typeof(payload->'fieldVersions') <> 'object' THEN
      v_reason := 'invalid-field-versions';
    END IF;
  END IF;

  BEGIN
    v_entity_id := v_entity_id_text::UUID;
    v_physical_ms := (v_clock->>'physicalMs')::BIGINT;
    v_logical := (v_clock->>'logical')::BIGINT;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-identity-or-logical-clock');
  END;

  IF v_physical_ms < 0 OR v_logical < 0 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;

  SELECT capabilities
    INTO v_capabilities
    FROM public.sync_protocol_state
    WHERE scope = 'global';
  v_capability_enabled := COALESCE(v_capabilities, '[]'::jsonb) @> '["command-envelope-v1"]'::jsonb;

  IF NOT v_capability_enabled THEN
    v_reason := COALESCE(v_reason, 'command-capability-disabled');
  END IF;

  IF v_reason IS NOT NULL THEN
    PERFORM public.record_sync_write_quarantine(
      v_operation_id,
      v_user,
      COALESCE(v_entity_type, 'offline-command'),
      v_entity_id,
      NULL,
      NULL,
      v_reason,
      payload
    );
    RETURN jsonb_build_object('status', 'quarantined', 'reason', v_reason, 'operationId', v_operation_id);
  END IF;

  IF payload->>'ownerUserId' IS DISTINCT FROM v_user::TEXT THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'command-owner-mismatch');
  END IF;
  v_command_identity := public.sync_offline_command_identity(payload, v_user);
  v_command_digest := encode(extensions.digest(v_command_identity::TEXT, 'sha256'), 'hex');

  SELECT * INTO v_existing
    FROM public.sync_command_log
    WHERE operation_id = v_operation_id;
  IF FOUND THEN
    IF v_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
    END IF;
    IF v_existing.command_digest IS NULL THEN
      RETURN jsonb_build_object('status', 'reconciliation-pending', 'reason', 'command-receipt-identity-unverified', 'operationId', v_operation_id);
    END IF;
    v_existing_identity := public.sync_offline_command_identity(v_existing.envelope, v_existing.user_id);
    IF v_existing_identity IS DISTINCT FROM v_command_identity
       OR v_existing.command_digest IS DISTINCT FROM v_command_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_id_command_mismatch', 'operationId', v_operation_id);
    END IF;
    RETURN jsonb_build_object(
      'status', 'idempotent-replay',
      'operationId', v_operation_id,
      'entityType', v_existing.entity_type,
      'entityId', v_existing.entity_id,
      'commandIdentity', v_existing_identity,
      'commandDigest', v_existing.command_digest
    );
  END IF;

  INSERT INTO public.sync_command_log (
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, base_version,
    base_updated_at, dependency_operation_ids, intent, normalized_result_patch,
    field_versions, envelope, status, command_digest
  ) VALUES (
    v_operation_id,
    v_user,
    v_installation_id,
    v_device_id,
    v_entity_type,
    v_entity_id,
    v_command,
    v_physical_ms,
    v_logical,
    NULLIF(payload->>'baseVersion', '')::BIGINT,
    NULLIF(COALESCE(payload->>'baseUpdatedAt', payload->>'base_updated_at'), ''),
    COALESCE(payload->'dependencyOperationIds', '[]'::jsonb),
    COALESCE(payload->'intent', '{}'::jsonb),
    payload->'normalizedResultPatch',
    COALESCE(payload->'fieldVersions', '{}'::jsonb),
    payload,
    'accepted-shadow',
    v_command_digest
  );

  RETURN jsonb_build_object(
    'status', 'accepted-shadow',
    'operationId', v_operation_id,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'commandIdentity', v_command_identity,
    'commandDigest', v_command_digest,
    'appliedToDomainTables', false,
    'projectionApplied', COALESCE(v_capabilities, '[]'::jsonb) @> '["field-lww-v1"]'::jsonb
  );
EXCEPTION WHEN unique_violation THEN
  SELECT * INTO v_existing
    FROM public.sync_command_log
    WHERE operation_id = v_operation_id;
  IF FOUND AND v_existing.user_id = v_user THEN
    IF v_existing.command_digest IS NULL THEN
      RETURN jsonb_build_object('status', 'reconciliation-pending', 'reason', 'command-receipt-identity-unverified', 'operationId', v_operation_id);
    END IF;
    v_existing_identity := public.sync_offline_command_identity(v_existing.envelope, v_existing.user_id);
    IF v_existing_identity IS DISTINCT FROM v_command_identity
       OR v_existing.command_digest IS DISTINCT FROM v_command_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_id_command_mismatch', 'operationId', v_operation_id);
    END IF;
    RETURN jsonb_build_object('status', 'idempotent-replay', 'operationId', v_operation_id,
      'commandIdentity', v_existing_identity, 'commandDigest', v_existing.command_digest);
  END IF;
  RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
END;
$$;

REVOKE ALL ON FUNCTION public.sync_apply_offline_command(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_apply_offline_command(JSONB) TO authenticated;
COMMENT ON FUNCTION public.sync_apply_offline_command(JSONB) IS
  'Capability-gated command ingest; operation ID replay is bound to a versioned command identity and SHA-256 digest, excluding deployment metadata.';

CREATE OR REPLACE FUNCTION public.sync_get_offline_command_status(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_command_status TEXT;
  v_entity_type TEXT;
  v_entity_id UUID;
  v_domain_status TEXT;
  v_domain_result JSONB;
  v_command_identity JSONB;
  v_command_digest TEXT;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required');
  END IF;
  IF jsonb_typeof(payload) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-payload');
  END IF;
  BEGIN
    v_operation_id := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id');
  END;
  IF v_operation_id IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'missing-operation-id');
  END IF;

  SELECT c.status, c.entity_type, c.entity_id, d.status, d.result,
      CASE WHEN c.command_digest IS NOT NULL THEN public.sync_offline_command_identity(c.envelope, c.user_id) ELSE NULL END,
      c.command_digest
    INTO v_command_status, v_entity_type, v_entity_id, v_domain_status, v_domain_result, v_command_identity, v_command_digest
    FROM public.sync_command_log AS c
    LEFT JOIN public.sync_command_domain_apply_log AS d
      ON d.operation_id = c.operation_id AND d.user_id = c.user_id
    WHERE c.operation_id = v_operation_id AND c.user_id = v_user;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'offline-command-not-found', 'operationId', v_operation_id);
  END IF;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_command_identity IS NULL OR v_command_digest IS NULL THEN 'reconciliation-pending'
      WHEN v_domain_status IN ('applied', 'idempotent-replay') THEN v_domain_status ELSE 'rejected' END,
    'operationId', v_operation_id,
    'commandStatus', v_command_status,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'commandIdentity', v_command_identity,
    'commandDigest', v_command_digest,
    'domainApplyStatus', COALESCE(v_domain_status, 'missing'),
    'domainApplyResult', v_domain_result,
    'appliedToDomainTables', v_command_identity IS NOT NULL AND v_command_digest IS NOT NULL
      AND v_domain_status IN ('applied', 'idempotent-replay')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_get_offline_command_status(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_get_offline_command_status(JSONB) TO authenticated;
COMMENT ON FUNCTION public.sync_get_offline_command_status(JSONB) IS
  'Owner-scoped readback includes the exact command identity and digest; unbound historical receipts cannot acknowledge a pending command.';

-- FINAL CONVERGENCE: 20261129110000 attachment storage generation paths
-- Keep task purge cleanup receipts bound to the stored object incarnation.
-- CREATE OR REPLACE preserves the existing retired/private ACL; no grants are added.

CREATE OR REPLACE FUNCTION public.purge_tasks_v3(
  p_project_id uuid,
  p_task_ids uuid[]
)
RETURNS purge_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  result purge_result;
  v_owner_id uuid;
  task_record record;
  attachment jsonb;
  attachment_paths text[] := ARRAY[]::text[];
  file_ext text;
  object_id text;
  current_user_id uuid;
  rate_limit_record record;
  max_calls_per_minute CONSTANT integer := 10;
  max_tasks_per_call CONSTANT integer := 100;
BEGIN
  result.purged_count := 0;
  result.attachment_paths := ARRAY[]::text[];
  current_user_id := auth.uid();

  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'p_project_id is required';
  END IF;

  IF p_task_ids IS NULL OR array_length(p_task_ids, 1) IS NULL THEN
    RETURN result;
  END IF;

  IF array_length(p_task_ids, 1) > max_tasks_per_call THEN
    RAISE EXCEPTION 'Too many tasks in single request. Maximum: %', max_tasks_per_call;
  END IF;

  INSERT INTO public.purge_rate_limits (user_id, call_count, window_start)
  VALUES (current_user_id, 1, now())
  ON CONFLICT (user_id) DO UPDATE SET
    call_count = CASE
      WHEN purge_rate_limits.window_start < now() - interval '1 minute'
      THEN 1
      ELSE purge_rate_limits.call_count + 1
    END,
    window_start = CASE
      WHEN purge_rate_limits.window_start < now() - interval '1 minute'
      THEN now()
      ELSE purge_rate_limits.window_start
    END
  RETURNING call_count INTO rate_limit_record;

  IF rate_limit_record.call_count > max_calls_per_minute THEN
    RAISE EXCEPTION 'Rate limit exceeded. Maximum % calls per minute', max_calls_per_minute;
  END IF;

  IF NOT public.user_has_project_access(p_project_id) THEN
    RAISE EXCEPTION 'not authorized';
  END IF;

  SELECT p.owner_id INTO v_owner_id
  FROM public.projects p
  WHERE p.id = p_project_id;

  FOR task_record IN
    SELECT t.id AS task_id, t.attachments
    FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
      AND t.attachments IS NOT NULL
      AND jsonb_array_length(t.attachments) > 0
  LOOP
    FOR attachment IN SELECT * FROM jsonb_array_elements(task_record.attachments)
    LOOP
      file_ext := COALESCE(
        NULLIF(SUBSTRING((attachment->>'name') FROM '\.([^.]+)$'), ''),
        'bin'
      );

      object_id := attachment->>'id';
      IF attachment ? 'storageGeneration' THEN
        IF jsonb_typeof(attachment->'storageGeneration') IS DISTINCT FROM 'string'
          OR (attachment->>'storageGeneration') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
          RAISE EXCEPTION 'invalid attachment storage generation';
        END IF;
        object_id := object_id || '--' || (attachment->>'storageGeneration');
      END IF;

      attachment_paths := array_append(
        attachment_paths,
        v_owner_id::text || '/' ||
        p_project_id::text || '/' ||
        task_record.task_id::text || '/' ||
        object_id || '.' || file_ext
      );

      IF attachment->>'thumbnailUrl' IS NOT NULL THEN
        attachment_paths := array_append(
          attachment_paths,
          v_owner_id::text || '/' ||
          p_project_id::text || '/' ||
          task_record.task_id::text || '/' ||
          object_id || '_thumb.webp'
        );
      END IF;
    END LOOP;
  END LOOP;

  INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
  SELECT purge_scope.task_id, p_project_id, now(), auth.uid()
  FROM (
    SELECT candidate.task_id
    FROM (
      SELECT t.id AS task_id
      FROM public.tasks t
      WHERE t.project_id = p_project_id
        AND t.id = ANY(p_task_ids)

      UNION

      SELECT tt.task_id
      FROM public.task_tombstones tt
      WHERE tt.project_id = p_project_id
        AND tt.task_id = ANY(p_task_ids)
    ) AS candidate
  ) AS purge_scope
  ON CONFLICT (task_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
  SELECT c.id, c.project_id, now(), auth.uid()
  FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids))
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  DELETE FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids));

  WITH del AS (
    DELETE FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
    RETURNING t.id
  )
  SELECT count(*) INTO result.purged_count FROM del;

  result.attachment_paths := COALESCE(attachment_paths, ARRAY[]::text[]);
  RETURN result;
END;
$$;

-- FINAL CONVERGENCE: 20261129120000 blackbox owner conflict fence
-- Close the missing-row authorization race between this SECURITY DEFINER RPC
-- and direct owner-scoped table INSERTs. No business rows or grants are changed.
DO $migration$
DECLARE
  v_oid oid := to_regprocedure('public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb)');
  v_body text;
  v_patched_body text;
  v_definition text;
  v_patched_definition text;
  v_returning constant text := 'RETURNING b.updated_at INTO v_written_updated;';
  v_replacement constant text := $replacement$WHERE b.user_id = v_user
  RETURNING b.updated_at INTO v_written_updated;
  IF NOT FOUND THEN
    v_result := jsonb_build_object(
      'status', 'unauthorized', 'reason', 'entry_owned_by_other',
      'operation_id', v_op_id, 'entry_id', v_entry_id
    );
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target,
      client_git_sha, client_origin, result_payload)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'unauthorized', 'entry_owned_by_other',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);
    RETURN v_result;
  END IF;$replacement$;
BEGIN
  SELECT p.prosrc INTO v_body FROM pg_proc AS p WHERE p.oid = v_oid;
  IF v_oid IS NULL OR md5(v_body) <> 'fea9a5136a4324a9eeaa3ed0d86b8627' THEN
    RAISE EXCEPTION 'blackbox owner conflict migration drift: expected body md5 %, got %',
      'fea9a5136a4324a9eeaa3ed0d86b8627', COALESCE(md5(v_body), '<missing>');
  END IF;
  IF (length(v_body) - length(replace(v_body, v_returning, ''))) / length(v_returning) <> 1
    OR position('ON CONFLICT (id) DO UPDATE' IN v_body) = 0 THEN
    RAISE EXCEPTION 'expected one reviewed blackbox conflict UPDATE RETURNING clause';
  END IF;

  v_patched_body := replace(v_body, v_returning, v_replacement);
  v_definition := pg_get_functiondef(v_oid);
  v_patched_definition := replace(v_definition, v_body, v_patched_body);
  IF v_patched_definition = v_definition THEN
    RAISE EXCEPTION 'failed to patch blackbox owner conflict definition';
  END IF;
  EXECUTE v_patched_definition;

  SELECT p.prosrc INTO v_body FROM pg_proc AS p WHERE p.oid = v_oid;
  IF position('WHERE b.user_id = v_user' IN v_body) = 0
    OR position('IF NOT FOUND THEN' IN v_body) = 0
    OR position('entry_owned_by_other' IN v_body) = 0 THEN
    RAISE EXCEPTION 'blackbox owner conflict migration postcondition failed';
  END IF;
END;
$migration$;

-- FINAL CONVERGENCE: 20261129150000 Black Box stale upsert no-op
-- A stale operation records its deterministic result without touching the entity row;
-- this prevents BEFORE UPDATE timestamp triggers and downstream UPDATE hooks from making
-- an unchanged row appear newer. The historic operation receipt is still written below.
DO $migration$
DECLARE
  v_oid oid;
  v_body text;
  v_expected_md5 text;
  v_definition text;
  v_patched_definition text;
  v_patched_body text;
  v_insert constant text := '  INSERT INTO public.black_box_entries AS b (';
  v_insert_replacement constant text := $stale_branch$  IF v_is_stale THEN
    v_written_updated := v_existing_updated;
  ELSE
  INSERT INTO public.black_box_entries AS b ($stale_branch$;
  v_applied_result_marker constant text := '  v_result := jsonb_build_object('
    || chr(10) || '    ''status'', ''applied'',';
BEGIN
  v_oid := to_regprocedure('public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb)');
  IF v_oid IS NOT NULL THEN
    v_expected_md5 := 'b09c10b5bc8036c7330c10d3945f3244';
  ELSE
    v_oid := to_regprocedure('public.sync_upsert_blackbox_entry(jsonb)');
    v_expected_md5 := '1fe6a884b4b35db8ae54c226a1451399';
  END IF;

  SELECT p.prosrc INTO v_body FROM pg_catalog.pg_proc AS p WHERE p.oid = v_oid;
  IF v_oid IS NULL OR pg_catalog.md5(v_body) <> v_expected_md5 THEN
    RAISE EXCEPTION 'blackbox stale-noop migration drift: expected body md5 %, got %',
      v_expected_md5, COALESCE(pg_catalog.md5(v_body), '<missing>');
  END IF;
  IF (length(v_body) - length(replace(v_body, v_insert, ''))) / length(v_insert) <> 1
    OR (length(v_body) - length(replace(v_body, v_applied_result_marker, ''))) / length(v_applied_result_marker) <> 1
    OR position('v_is_stale := COALESCE(' IN v_body) = 0
    OR position('WHERE b.user_id = v_user' IN v_body) = 0 THEN
    RAISE EXCEPTION 'expected one reviewed owner-fenced blackbox upsert block';
  END IF;

  v_patched_body := replace(v_body, v_insert, v_insert_replacement);
  v_patched_body := replace(v_patched_body, v_applied_result_marker,
    chr(10) || '  END IF;' || chr(10) || chr(10) || v_applied_result_marker);
  IF v_patched_body = v_body THEN
    RAISE EXCEPTION 'failed to branch stale Black Box operations away from the entity write';
  END IF;

  v_definition := pg_catalog.pg_get_functiondef(v_oid);
  v_patched_definition := replace(v_definition, v_body, v_patched_body);
  IF v_patched_definition = v_definition THEN
    RAISE EXCEPTION 'failed to patch Black Box stale upsert function definition';
  END IF;
  EXECUTE v_patched_definition;

  SELECT p.prosrc INTO v_body FROM pg_catalog.pg_proc AS p WHERE p.oid = v_oid;
  IF position('IF v_is_stale THEN' IN v_body) = 0
    OR position('v_written_updated := v_existing_updated;' IN v_body) = 0
    OR position('WHERE b.user_id = v_user' IN v_body) = 0
    OR position('IF NOT FOUND THEN' IN v_body) = 0
    OR position('stale_payload' IN v_body) = 0 THEN
    RAISE EXCEPTION 'Black Box stale-noop postcondition failed';
  END IF;
END;
$migration$;

-- FINAL CONVERGENCE: 20261129160000 Project stale upsert no-op
DO $migration$
DECLARE
  v_public_oid oid := pg_catalog.to_regprocedure('public.sync_upsert_project(jsonb)');
  v_private_oid oid := pg_catalog.to_regprocedure('public.sync_upsert_project__unguarded_20260628(jsonb)');
  v_oid oid;
  v_layout text;
  v_body text;
  v_expected_patched_md5 text;
  v_original record;
  v_after record;
  v_wrapper_body text;
  v_definition text;
  v_patched_body text;
  v_patched_definition text;
  v_marker constant text := '  IF v_existing_updated IS NULL THEN';
  -- Build LF explicitly: raw Windows migration bytes cannot change the inserted body.
  v_guard constant text := pg_catalog.array_to_string(ARRAY[
    '  IF v_is_stale THEN',
    '    v_result := jsonb_build_object(',
    '      ''status'', ''remote-newer'',',
    '      ''operation_id'', v_op_id,',
    '      ''project_id'', v_project_id,',
    '      ''remote_updated_at'', v_existing_updated,',
    '      ''reason'', ''stale_project_payload'',',
    '      ''stale_payload'', TRUE',
    '    );',
    '    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,',
    '      status, reject_reason, protocol_version, deployment_epoch, deployment_target,',
    '      client_git_sha, client_origin, result_payload)',
    '    VALUES (v_op_id, v_user, ''project'', v_project_id, ''remote-newer'', ''stale_project_payload'',',
    '      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);',
    '    RETURN v_result;',
    '  END IF;',
    ''
  ], pg_catalog.chr(10)) || pg_catalog.chr(10);
BEGIN
  IF v_private_oid IS NULL THEN
    v_oid := v_public_oid;
    v_layout := 'public';
  ELSE
    v_oid := v_private_oid;
    v_layout := 'private';
    SELECT p.prosrc INTO v_wrapper_body FROM pg_catalog.pg_proc p WHERE p.oid = v_public_oid;
    IF v_public_oid IS NULL OR pg_catalog.md5(v_wrapper_body) NOT IN (
      '667e26deabfc294a6b2a9bd891c6db37', '466d7ce9bba96fc9ee2bba6adc4679b0'
    ) THEN
      RAISE EXCEPTION 'project stale-noop migration wrapper drift: got %',
        COALESCE(pg_catalog.md5(v_wrapper_body), '<missing>');
    END IF;
  END IF;

  SELECT p.prosrc, p.proowner, p.proacl, p.proconfig, p.prosecdef
    INTO v_original FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
  v_body := v_original.prosrc;
  SELECT approved.patched_md5 INTO v_expected_patched_md5
    FROM (VALUES
      ('public', '0deb49ab6bc849ed4a83db07ed53823c', '5764a6bcb748ff7f70546fbcefa64873'),
      ('public', 'ce790458f6abc2acfbbc93933c8a837f', 'eef3b441fdb3118dafc4a86546e88367'),
      ('private', '10fd372c190c5e3ce0be00791d4c482c', 'f090514d5f1abd97b446b5c0286d1187'),
      ('private', '69cb2492b4bcba4384a9d4771c2cd06d', '17a5a66bc1329edf5979f4eeecc50ad3'),
      ('private', 'cf673b7a56747c874c16644f5791e447', 'cbed6e4561e6178abb8dd7dfb621bd6d'),
      ('private', '0c1887b4d3b7a68b0aac26124479290c', '26f0bdfe4138e14b9ccafcb7c81591ce')
    ) AS approved(layout, body_md5, patched_md5)
    WHERE approved.layout = v_layout AND approved.body_md5 = pg_catalog.md5(v_body);
  IF v_oid IS NULL OR v_expected_patched_md5 IS NULL THEN
    RAISE EXCEPTION 'project stale-noop migration drift for %: got %',
      v_layout, COALESCE(pg_catalog.md5(v_body), '<missing>');
  END IF;
  IF (pg_catalog.length(v_body) - pg_catalog.length(pg_catalog.replace(v_body, v_marker, '')))
      / pg_catalog.length(v_marker) <> 1
    OR position('v_is_stale := COALESCE(' IN v_body) = 0
    OR position('v_skew_grace CONSTANT INTERVAL := INTERVAL ''1 second'';' IN v_body) = 0 THEN
    RAISE EXCEPTION 'expected the reviewed Project stale predicate and one entity-write branch';
  END IF;

  v_patched_body := pg_catalog.replace(v_body, v_marker, v_guard || v_marker);
  IF pg_catalog.md5(v_patched_body) <> v_expected_patched_md5 THEN
    RAISE EXCEPTION 'project stale-noop patch byte postcondition failed';
  END IF;
  v_definition := pg_catalog.pg_get_functiondef(v_oid);
  v_patched_definition := pg_catalog.replace(v_definition, v_body, v_patched_body);
  IF v_patched_definition = v_definition THEN
    RAISE EXCEPTION 'project stale-noop function definition was not changed';
  END IF;
  EXECUTE v_patched_definition;

  SELECT p.prosrc, p.proowner, p.proacl, p.proconfig, p.prosecdef
    INTO v_after FROM pg_catalog.pg_proc p WHERE p.oid = v_oid;
  IF pg_catalog.md5(v_after.prosrc) <> v_expected_patched_md5
    OR v_after.proowner IS DISTINCT FROM v_original.proowner
    OR v_after.proacl IS DISTINCT FROM v_original.proacl
    OR v_after.proconfig IS DISTINCT FROM v_original.proconfig
    OR v_after.prosecdef IS DISTINCT FROM v_original.prosecdef THEN
    RAISE EXCEPTION 'project stale-noop source or security metadata postcondition failed';
  END IF;
  IF v_private_oid IS NOT NULL AND v_wrapper_body IS DISTINCT FROM (
    SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = v_public_oid
  ) THEN
    RAISE EXCEPTION 'project stale-noop changed the public replay wrapper';
  END IF;
END;
$migration$;

-- FINAL CONVERGENCE: 20261129130000 attachment object retirement protocol
-- Every attachment incarnation that enters deletion remains retired permanently.
-- No Storage metadata is changed here. Object operations continue through Storage API.
-- Deploy callers before enabling cleanup; old clients fail closed at restrictive RLS.
CREATE TABLE IF NOT EXISTS public.attachment_object_retirements (
  bucket text NOT NULL DEFAULT 'attachments' CHECK (bucket = 'attachments'),
  object_path text NOT NULL CHECK (length(object_path) BETWEEN 1 AND 1024),
  owner_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  operation_id text NOT NULL CHECK (length(operation_id) BETWEEN 1 AND 255),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 160),
  retired_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, object_path),
  CHECK (object_path LIKE owner_id::text || '/' || project_id::text || '/' || task_id::text || '/%')
);
ALTER TABLE public.attachment_object_retirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_object_retirements FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.attachment_object_retirements FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.attachment_object_retirements TO service_role;
DROP POLICY IF EXISTS attachment_retirements_service_read ON public.attachment_object_retirements;
CREATE POLICY attachment_retirements_service_read ON public.attachment_object_retirements
  FOR SELECT TO service_role USING (true);
COMMENT ON TABLE public.attachment_object_retirements IS
  'Permanent owner-scoped retirement proof. No TTL or completion deletion; it prevents path reuse by stale clients/workers.';

-- Match the browser path builder exactly; legacy objects omit storageGeneration.
CREATE OR REPLACE FUNCTION public.attachment_object_paths(
  p_owner_id uuid, p_project_id uuid, p_task_id uuid, p_attachments jsonb,
  p_active_only boolean DEFAULT false
) RETURNS text[] LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER
SET search_path = pg_catalog AS $paths$
DECLARE
  a jsonb;
  paths text[] := ARRAY[]::text[];
  object_id text;
  file_ext text;
BEGIN
  IF p_attachments IS NULL OR p_attachments = 'null'::jsonb THEN RETURN paths; END IF;
  IF jsonb_typeof(p_attachments) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'attachment metadata must be an array' USING ERRCODE = '22023';
  END IF;
  IF p_owner_id IS NULL OR p_project_id IS NULL OR p_task_id IS NULL THEN
    RAISE EXCEPTION 'attachment path owner/project/task required' USING ERRCODE = '22023';
  END IF;
  FOR a IN SELECT value FROM jsonb_array_elements(p_attachments) LOOP
    IF jsonb_typeof(a) IS DISTINCT FROM 'object'
      OR jsonb_typeof(a->'id') IS DISTINCT FROM 'string'
      OR jsonb_typeof(a->'name') IS DISTINCT FROM 'string'
      OR length(a->>'id') NOT BETWEEN 1 AND 255
      OR (a->>'id') !~ '^[a-zA-Z0-9_-]+$' THEN
      RAISE EXCEPTION 'invalid attachment path identity' USING ERRCODE = '22023';
    END IF;
    IF a ? 'deletedAt' AND a->'deletedAt' <> 'null'::jsonb
      AND jsonb_typeof(a->'deletedAt') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'invalid attachment deletion timestamp' USING ERRCODE = '22023';
    END IF;
    IF p_active_only AND nullif(a->>'deletedAt', '') IS NOT NULL THEN CONTINUE; END IF;
    object_id := a->>'id';
    IF a ? 'storageGeneration' THEN
      IF jsonb_typeof(a->'storageGeneration') IS DISTINCT FROM 'string'
        OR (a->>'storageGeneration') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'invalid attachment storage generation' USING ERRCODE = '22023';
      END IF;
      object_id := object_id || '--' || (a->>'storageGeneration');
    END IF;
    file_ext := regexp_replace(a->>'name', '^.*[.]', '');
    IF file_ext = '' THEN file_ext := 'bin'; END IF;
    -- chr(92) avoids the SQL E-string/regex double-escape boundary for backslash.
    file_ext := translate(regexp_replace(file_ext, '[.]{2,}', '', 'g'), '/' || chr(92) || '<>:"|?*', '');
    file_ext := regexp_replace(file_ext, '[' || chr(1) || '-' || chr(31) || ']', '', 'g');
    -- ECMAScript String.trim whitespace; btrim(text) alone only removes ASCII space.
    file_ext := btrim(file_ext,
      chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160)||chr(5760)||
      chr(8192)||chr(8193)||chr(8194)||chr(8195)||chr(8196)||chr(8197)||chr(8198)||
      chr(8199)||chr(8200)||chr(8201)||chr(8202)||chr(8232)||chr(8233)||
      chr(8239)||chr(8287)||chr(12288)||chr(65279));
    IF length(file_ext) NOT BETWEEN 1 AND 255 OR file_ext !~ '^[a-zA-Z0-9_-]+$' THEN
      RAISE EXCEPTION 'invalid attachment storage extension' USING ERRCODE = '22023';
    END IF;
    paths := array_append(paths, p_owner_id::text || '/' || p_project_id::text || '/' || p_task_id::text || '/' || object_id || '.' || file_ext);
    IF nullif(a->>'thumbnailUrl', '') IS NOT NULL THEN
      paths := array_append(paths, p_owner_id::text || '/' || p_project_id::text || '/' || p_task_id::text || '/' || object_id || '_thumb.webp');
    END IF;
  END LOOP;
  RETURN paths;
END;
$paths$;
REVOKE ALL ON FUNCTION public.attachment_object_paths(uuid,uuid,uuid,jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;


-- Patch only the reviewed attachment-path loop; preserve owner/CAS/tombstone logic and ACL.
DO $purge_paths$
DECLARE
  definition text;
  old_loop text := $old_loop$  FOR task_record IN
    SELECT t.id AS task_id, t.attachments
    FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
      AND t.attachments IS NOT NULL
      AND jsonb_array_length(t.attachments) > 0
  LOOP
    FOR attachment IN SELECT * FROM jsonb_array_elements(task_record.attachments)
    LOOP
      file_ext := COALESCE(
        NULLIF(SUBSTRING((attachment->>'name') FROM '\.([^.]+)$'), ''),
        'bin'
      );

      object_id := attachment->>'id';
      IF attachment ? 'storageGeneration' THEN
        IF jsonb_typeof(attachment->'storageGeneration') IS DISTINCT FROM 'string'
          OR (attachment->>'storageGeneration') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
          RAISE EXCEPTION 'invalid attachment storage generation';
        END IF;
        object_id := object_id || '--' || (attachment->>'storageGeneration');
      END IF;

      attachment_paths := array_append(
        attachment_paths,
        v_owner_id::text || '/' ||
        p_project_id::text || '/' ||
        task_record.task_id::text || '/' ||
        object_id || '.' || file_ext
      );

      IF attachment->>'thumbnailUrl' IS NOT NULL THEN
        attachment_paths := array_append(
          attachment_paths,
          v_owner_id::text || '/' ||
          p_project_id::text || '/' ||
          task_record.task_id::text || '/' ||
          object_id || '_thumb.webp'
        );
      END IF;
    END LOOP;
  END LOOP;
$old_loop$;
  new_loop text := $new_loop$  FOR task_record IN
    SELECT t.id AS task_id, t.attachments
    FROM public.tasks t
    WHERE t.project_id = p_project_id AND t.id = ANY(p_task_ids)
  LOOP
    attachment_paths := attachment_paths || public.attachment_object_paths(
      v_owner_id, p_project_id, task_record.task_id, task_record.attachments, false
    );
  END LOOP;
$new_loop$;
BEGIN
  SELECT pg_get_functiondef(to_regprocedure('public.purge_tasks_v3(uuid,uuid[])')) INTO definition;
  IF definition IS NULL THEN RAISE EXCEPTION 'purge_tasks_v3 prerequisite missing'; END IF;
  IF strpos(definition, old_loop) > 0 THEN
    EXECUTE replace(definition, old_loop, new_loop);
  ELSIF strpos(definition, new_loop) = 0 THEN
    RAISE EXCEPTION 'purge_tasks_v3 attachment-path preimage changed; review before applying';
  END IF;
END;
$purge_paths$;

-- Private core is callable only from trusted definer functions/triggers. The public
-- wrapper authenticates first; outbox INSERT is already service-role only.
CREATE OR REPLACE FUNCTION public.retire_attachment_objects_internal(
  p_owner_id uuid, p_objects jsonb, p_reason text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $retire$
DECLARE
  target record;
  path text;
  v_project_id uuid;
  v_task_id uuid;
  existing_owner uuid;
  persisted_operation_id text;
  existing_paths text[] := ARRAY[]::text[];
  result_objects jsonb := '[]'::jsonb;
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'attachment retirement requires READ COMMITTED isolation' USING ERRCODE = '25000';
  END IF;
  IF p_owner_id IS NULL OR jsonb_typeof(p_objects) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_objects) NOT BETWEEN 1 AND 100
    OR p_reason IS NULL OR length(p_reason) NOT BETWEEN 1 AND 160 THEN
    RAISE EXCEPTION 'invalid attachment retirement request' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_objects) AS e(value)
    WHERE jsonb_typeof(value) IS DISTINCT FROM 'object'
      OR jsonb_typeof(value->'object_path') IS DISTINCT FROM 'string'
      OR jsonb_typeof(value->'operation_id') IS DISTINCT FROM 'string'
      OR length(value->>'operation_id') NOT BETWEEN 1 AND 255
      OR length(value->>'object_path') NOT BETWEEN 1 AND 1024
      OR value->>'object_path' !~ '^[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}/[a-zA-Z0-9_-]+[.][a-zA-Z0-9_-]+$'
      OR split_part(value->>'object_path','/',1) IS DISTINCT FROM p_owner_id::text
  ) THEN
    RAISE EXCEPTION 'invalid attachment retirement identity' USING ERRCODE = '22023';
  END IF;
  -- Metadata writes acquire the same locks. Never lock a task row after these locks.
  -- One retirement RPC acquires its own path set in byte-stable order. A multirow
  -- metadata/cleanup transaction can still form a lock cycle: PostgreSQL aborts
  -- one whole transaction, so callers retain the cleanup intent and retry.
  FOR path IN SELECT object_path FROM (SELECT DISTINCT value->>'object_path' AS object_path FROM jsonb_array_elements(p_objects)) AS ordered_paths ORDER BY object_path COLLATE "C" LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('nanoflow:attachment:attachments:' || path, 0));
  END LOOP;
  FOR target IN SELECT value FROM jsonb_array_elements(p_objects) LOOP
    path := target.value->>'object_path';
    v_project_id := split_part(path,'/',2)::uuid;
    v_task_id := split_part(path,'/',3)::uuid;
    SELECT p.owner_id INTO existing_owner FROM public.projects AS p WHERE p.id = v_project_id;
    IF FOUND AND existing_owner IS DISTINCT FROM p_owner_id THEN
      RETURN jsonb_build_object('status','unauthorized');
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.tasks AS t JOIN public.projects AS p ON p.id = t.project_id
      WHERE t.id = v_task_id AND t.project_id = v_project_id
        AND path = ANY(public.attachment_object_paths(p.owner_id,t.project_id,t.id,t.attachments,true))
    ) THEN
      RETURN jsonb_build_object('status','referenced');
    END IF;
    IF EXISTS (SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path
        AND (r.owner_id <> p_owner_id OR r.project_id <> v_project_id OR r.task_id <> v_task_id)) THEN
      RAISE EXCEPTION 'retirement identity conflict' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path) THEN
      existing_paths := array_append(existing_paths, path);
    END IF;
  END LOOP;
  INSERT INTO public.attachment_object_retirements(bucket,object_path,owner_id,project_id,task_id,operation_id,reason)
    SELECT 'attachments',value->>'object_path',p_owner_id,
      split_part(value->>'object_path','/',2)::uuid,split_part(value->>'object_path','/',3)::uuid,
      value->>'operation_id',p_reason
    FROM jsonb_array_elements(p_objects)
    ON CONFLICT (bucket,object_path) DO NOTHING;
  -- Return the durable row, not the caller's requested operation id. A previous
  -- retirement is a valid path proof, but its persisted identity must remain visible.
  FOR target IN SELECT value FROM jsonb_array_elements(p_objects) LOOP
    path := target.value->>'object_path';
    SELECT r.operation_id INTO persisted_operation_id
    FROM public.attachment_object_retirements AS r
    WHERE r.bucket = 'attachments' AND r.object_path = path;
    IF persisted_operation_id IS NULL THEN
      RAISE EXCEPTION 'attachment retirement receipt missing durable row' USING ERRCODE = 'XX000';
    END IF;
    result_objects := result_objects || jsonb_build_array(jsonb_build_object(
      'path', path,
      'operationId', persisted_operation_id,
      'status', CASE WHEN path = ANY(existing_paths) THEN 'already-retired' ELSE 'retired' END
    ));
  END LOOP;
  RETURN jsonb_build_object('status','retired','ownerId',p_owner_id,'objects',result_objects);
END;
$retire$;
REVOKE ALL ON FUNCTION public.retire_attachment_objects_internal(uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.retire_attachment_objects(p_owner_id uuid,p_objects jsonb,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $rpc$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' AND (auth.uid() IS NULL OR auth.uid() IS DISTINCT FROM p_owner_id) THEN
    RETURN jsonb_build_object('status','unauthorized');
  END IF;
  RETURN public.retire_attachment_objects_internal(p_owner_id,p_objects,p_reason);
END;
$rpc$;
REVOKE ALL ON FUNCTION public.retire_attachment_objects(uuid,jsonb,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retire_attachment_objects(uuid,jsonb,text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.guard_retired_task_attachment_paths()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $guard$
DECLARE
  owner_id uuid;
  path text;
  paths text[];
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'attachment retirement requires READ COMMITTED isolation' USING ERRCODE = '25000';
  END IF;
  SELECT p.owner_id INTO owner_id FROM public.projects AS p WHERE p.id = NEW.project_id;
  paths := public.attachment_object_paths(owner_id,NEW.project_id,NEW.id,NEW.attachments,true);
  FOR path IN SELECT object_path FROM (SELECT DISTINCT unnest(paths) AS object_path) AS ordered_paths ORDER BY object_path COLLATE "C" LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('nanoflow:attachment:attachments:' || path, 0));
    IF EXISTS (SELECT 1 FROM public.attachment_object_retirements AS r
      WHERE r.bucket = 'attachments' AND r.object_path = path) THEN
      RAISE EXCEPTION 'attachment object path is retired; upload a new generation and preserve the local copy'
        USING ERRCODE = '23514', CONSTRAINT = 'attachment_object_path_retired';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION public.guard_retired_task_attachment_paths() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS guard_retired_task_attachment_paths ON public.tasks;
CREATE TRIGGER guard_retired_task_attachment_paths BEFORE INSERT OR UPDATE OF attachments,project_id,id ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.guard_retired_task_attachment_paths();

CREATE OR REPLACE FUNCTION public.retire_attachment_cleanup_job_path()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $outbox$
DECLARE outcome jsonb;
BEGIN
  outcome := public.retire_attachment_objects_internal(NEW.owner_id,
    jsonb_build_array(jsonb_build_object('object_path',NEW.object_path,
      'operation_id','cloud-cleanup:' || md5(NEW.bucket || ':' || NEW.object_path))), 'cloud-cleanup');
  IF outcome->>'status' NOT IN ('retired', 'already-retired') THEN
    RAISE EXCEPTION 'attachment cleanup refused: object remains referenced' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$outbox$;
REVOKE ALL ON FUNCTION public.retire_attachment_cleanup_job_path() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS retire_attachment_cleanup_job_path ON public.attachment_cleanup_jobs;
CREATE TRIGGER retire_attachment_cleanup_job_path BEFORE INSERT ON public.attachment_cleanup_jobs
  FOR EACH ROW EXECUTE FUNCTION public.retire_attachment_cleanup_job_path();

-- Existing durable jobs may have been issued by older workers. Preserve a permanent
-- proof before changing RLS; refuse this migration if any such path is active again.
DO $backfill$
DECLARE batch record; outcome jsonb;
BEGIN
  FOR batch IN
    SELECT owner_id, batch_no, jsonb_agg(jsonb_build_object('object_path',object_path,
      'operation_id','existing-cleanup:' || md5(bucket || ':' || object_path)) ORDER BY object_path COLLATE "C") AS objects
    FROM (
      SELECT jobs.*, (row_number() OVER (PARTITION BY owner_id ORDER BY object_path COLLATE "C") - 1) / 100 AS batch_no
      FROM public.attachment_cleanup_jobs AS jobs
    ) AS bounded_jobs
    GROUP BY owner_id, batch_no ORDER BY owner_id, batch_no
  LOOP
    outcome := public.retire_attachment_objects_internal(batch.owner_id,batch.objects,'existing-cloud-cleanup');
    IF outcome->>'status' NOT IN ('retired', 'already-retired') THEN
      RAISE EXCEPTION 'pending cleanup paths are referenced; preserve objects and review before release';
    END IF;
  END LOOP;
END;
$backfill$;

CREATE OR REPLACE FUNCTION public.attachment_object_upload_allowed(p_bucket text,p_path text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $upload$
BEGIN
  IF p_bucket IS DISTINCT FROM 'attachments' THEN RETURN true; END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'attachment retirement requires READ COMMITTED isolation' USING ERRCODE = '25000';
  END IF;
  IF auth.uid() IS NULL OR split_part(p_path,'/',1) IS DISTINCT FROM auth.uid()::text THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('nanoflow:attachment:attachments:' || p_path, 0));
  RETURN NOT EXISTS(SELECT 1 FROM public.attachment_object_retirements WHERE bucket = p_bucket AND object_path = p_path);
END;
$upload$;
CREATE OR REPLACE FUNCTION public.attachment_object_delete_allowed(p_bucket text,p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $delete$
  SELECT p_bucket IS DISTINCT FROM 'attachments' OR (
    auth.uid() IS NOT NULL AND split_part(p_path,'/',1) = auth.uid()::text
    AND EXISTS(SELECT 1 FROM public.attachment_object_retirements
      WHERE bucket = p_bucket AND object_path = p_path AND owner_id = auth.uid())
  );
$delete$;
REVOKE ALL ON FUNCTION public.attachment_object_upload_allowed(text,text),public.attachment_object_delete_allowed(text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.attachment_object_upload_allowed(text,text),public.attachment_object_delete_allowed(text,text) TO authenticated;

-- Restrictive predicates compose with existing owner policies; other buckets retain
-- their existing behavior. Service-role callers still must use retire-before-remove.
DROP POLICY IF EXISTS attachment_objects_insert_not_retired ON storage.objects;
CREATE POLICY attachment_objects_insert_not_retired ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (public.attachment_object_upload_allowed(bucket_id,name));
DROP POLICY IF EXISTS attachment_objects_update_not_retired ON storage.objects;
CREATE POLICY attachment_objects_update_not_retired ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (public.attachment_object_upload_allowed(bucket_id,name))
  WITH CHECK (public.attachment_object_upload_allowed(bucket_id,name));
DROP POLICY IF EXISTS attachment_objects_delete_requires_retirement ON storage.objects;
CREATE POLICY attachment_objects_delete_requires_retirement ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated
  USING (public.attachment_object_delete_allowed(bucket_id,name));


-- Retention convergence: never physically delete a task before every attachment
-- incarnation has a durable retirement row and a cleanup job. This override is
-- intentionally after the retirement trigger so fresh-init and incremental replay
-- share the same fail-closed path.
CREATE OR REPLACE FUNCTION public.cleanup_old_deleted_tasks()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
  v_attachment_job_count INTEGER := 0;
  task_record RECORD;
  connection_record RECORD;
  attachment_path TEXT;
  attachment_paths TEXT[];
BEGIN
  FOR task_record IN
    SELECT tasks.id AS task_id,
      tasks.project_id,
      projects.owner_id,
      tasks.attachments
    FROM public.tasks AS tasks
    JOIN public.projects AS projects ON projects.id = tasks.project_id
    WHERE tasks.deleted_at IS NOT NULL
      AND tasks.deleted_at < NOW() - INTERVAL '30 days'
    ORDER BY tasks.deleted_at ASC, tasks.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF tasks SKIP LOCKED
  LOOP
    attachment_paths := public.attachment_object_paths(
      task_record.owner_id,
      task_record.project_id,
      task_record.task_id,
      task_record.attachments,
      false
    );

    -- Match the retirement RPC lock order before changing task metadata. If a
    -- restore/upload transaction wins the row or path lock, this transaction
    -- aborts or waits; it never proceeds with an unproven Storage deletion.
    FOR attachment_path IN
      SELECT object_path
      FROM (SELECT DISTINCT unnest(attachment_paths) AS object_path) AS ordered_paths
      ORDER BY object_path COLLATE "C"
    LOOP
      PERFORM pg_advisory_xact_lock(
        hashtextextended('nanoflow:attachment:attachments:' || attachment_path, 0)
      );
    END LOOP;

    IF cardinality(attachment_paths) > 0 THEN
      -- Clear the deleted row's metadata only while its task row is locked. The
      -- cleanup-job trigger then sees no live reference and writes permanent
      -- retirement proof before the task row can be removed.
      UPDATE public.tasks
      SET attachments = NULL
      WHERE id = task_record.task_id;

      INSERT INTO public.attachment_cleanup_jobs (
        bucket, object_path, owner_id, project_id, task_id
      )
      SELECT 'attachments', paths.object_path,
        task_record.owner_id, task_record.project_id, task_record.task_id
      FROM unnest(attachment_paths) AS paths(object_path)
      ON CONFLICT (bucket, object_path) DO NOTHING;
      v_attachment_job_count := v_attachment_job_count + cardinality(attachment_paths);
    END IF;

    INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
    VALUES (task_record.task_id, task_record.project_id, NOW(), NULL)
    ON CONFLICT (task_id) DO UPDATE SET
      project_id = EXCLUDED.project_id,
      deleted_at = EXCLUDED.deleted_at,
      deleted_by = EXCLUDED.deleted_by;

    FOR connection_record IN
      SELECT connections.id AS connection_id, connections.project_id
      FROM public.connections AS connections
      WHERE connections.project_id = task_record.project_id
        AND (connections.source_id = task_record.task_id
          OR connections.target_id = task_record.task_id)
      FOR UPDATE
    LOOP
      INSERT INTO public.connection_tombstones (
        connection_id, project_id, deleted_at, deleted_by
      )
      VALUES (connection_record.connection_id, connection_record.project_id, NOW(), NULL)
      ON CONFLICT (connection_id) DO UPDATE SET
        project_id = EXCLUDED.project_id,
        deleted_at = EXCLUDED.deleted_at,
        deleted_by = EXCLUDED.deleted_by;
      DELETE FROM public.connections WHERE id = connection_record.connection_id;
    END LOOP;

    DELETE FROM public.tasks WHERE id = task_record.task_id;
    v_deleted_count := v_deleted_count + 1;
  END LOOP;

  IF v_deleted_count > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES ('deleted_tasks_cleanup', jsonb_build_object(
      'deleted_count', v_deleted_count,
      'attachment_job_count', v_attachment_job_count,
      'cleanup_time', NOW(),
      'mode', 'bounded_retire_attachment_jobs_then_delete'
    ));
  END IF;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_deleted_tasks()
  FROM PUBLIC, anon, authenticated, service_role;

-- FINAL CONVERGENCE: deny direct hard-delete of attachment-bearing entities
--
-- User-facing deletes must use the owner-scoped sync/purge RPCs. A direct
-- task/project DELETE can cascade through attachments without producing a
-- retirement receipt or cleanup job, so RLS policies alone are insufficient.
DROP POLICY IF EXISTS "owner delete" ON public.projects;
DROP POLICY IF EXISTS projects_delete_optimized ON public.projects;
DROP POLICY IF EXISTS projects_owner_delete ON public.projects;
DROP POLICY IF EXISTS "tasks owner delete" ON public.tasks;
DROP POLICY IF EXISTS tasks_delete_optimized ON public.tasks;
DROP POLICY IF EXISTS tasks_owner_delete ON public.tasks;
REVOKE DELETE ON TABLE public.projects, public.tasks FROM PUBLIC, anon, authenticated;

-- Rebuild core table grants from zero so stale broad ACLs (including
-- TRUNCATE/REFERENCES/TRIGGER/MAINTAIN) cannot survive historical replay.
REVOKE ALL ON TABLE
  public.black_box_entries,
  public.connection_tombstones,
  public.connections,
  public.projects,
  public.task_tombstones,
  public.tasks,
  public.user_preferences
FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.black_box_entries, public.connections, public.user_preferences
TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.projects, public.tasks TO authenticated;
GRANT SELECT, INSERT ON TABLE
  public.task_tombstones, public.connection_tombstones
TO authenticated;

-- FINAL CONVERGENCE: reviewed Nov 30 installed maintenance, retention and graph schema.

-- SOURCE: 20261130161000_bounded_cleanup_old_logs_convergence.sql
-- Converge the live scheduled cleanup function onto the already-reviewed
-- bounded implementation. Production has the bounded scan cleanup but still
-- runs the legacy unbounded cleanup_old_logs DELETE every day.

CREATE OR REPLACE FUNCTION public.cleanup_old_logs()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT integer := 5000;
  v_deleted_count integer := 0;
BEGIN
  WITH candidates AS MATERIALIZED (
    SELECT logs.id
    FROM public.cleanup_logs AS logs
    WHERE logs.created_at < now() - interval '30 days'
    ORDER BY logs.created_at ASC, logs.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF logs SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.cleanup_logs AS logs
    USING candidates
    WHERE logs.id = candidates.id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted_count FROM deleted;

  RETURN v_deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_logs()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_old_logs()
  TO service_role;

COMMENT ON FUNCTION public.cleanup_old_logs() IS
  'Deletes at most 5000 cleanup log rows older than 30 days per invocation.';

-- SOURCE: 20261130162000_schedule_cleanup_attachments.sql
-- Make the retirement-aware attachment cleanup worker reachable on a schedule.
-- The job command stores only a function name; the bearer is read from Vault at
-- execution time and is never embedded in cron.job or a migration file.

CREATE OR REPLACE FUNCTION public.invoke_cleanup_attachments_worker()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, vault, net
AS $$
DECLARE
  v_base_url TEXT := rtrim(public.get_vault_secret('widget_notify_base_url'), '/');
  v_bearer TEXT := public.get_vault_secret('cleanup_attachments_bearer');
  v_request_id BIGINT;
BEGIN
  IF to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') IS NULL THEN
    RAISE EXCEPTION 'pg_net http_post is unavailable; cleanup-attachments cannot be scheduled';
  END IF;
  IF COALESCE(v_base_url, '') = '' OR COALESCE(v_bearer, '') = '' THEN
    RAISE EXCEPTION 'cleanup-attachments scheduler secrets are missing';
  END IF;

  SELECT net.http_post(
    url := v_base_url || '/functions/v1/cleanup-attachments',
    body := '{}'::JSONB,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_bearer
    ),
    timeout_milliseconds := 30000
  ) INTO v_request_id;

  RETURN v_request_id;
END;
$$;

REVOKE ALL ON FUNCTION public.invoke_cleanup_attachments_worker()
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.invoke_cleanup_attachments_worker() IS
  'Enqueues one cleanup-attachments Edge Function invocation using Vault-held URL/bearer.';

DO $schedule$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'pg_cron unavailable; cleanup-attachments schedule skipped';
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'nanoflow-cleanup-attachments') THEN
    PERFORM cron.unschedule('nanoflow-cleanup-attachments');
  END IF;
  PERFORM cron.schedule(
    'nanoflow-cleanup-attachments',
    '50 3 * * *',
    'SELECT public.invoke_cleanup_attachments_worker();'
  );
END;
$schedule$;

-- SOURCE: 20261130163000_retire_legacy_attachment_mutation_service_role.sql
-- Retire the legacy service-role attachment mutation entry points that bypass
-- the retirement/outbox protocol. The reviewed sync_delete_tasks path runs as
-- the postgres-owned SECURITY DEFINER wrapper, so the owner retains EXECUTE and
-- the client continues through sync_delete_tasks only.

REVOKE ALL ON FUNCTION public.purge_tasks(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v2(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v3(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_deleted_attachments(integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.append_task_attachment(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.remove_task_attachment(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.safe_delete_tasks(uuid[], uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.purge_tasks(uuid[]) IS
  'Retired direct purge helper; use sync_delete_tasks.';
COMMENT ON FUNCTION public.purge_tasks_v2(uuid, uuid[]) IS
  'Retired direct purge helper; use sync_delete_tasks.';
COMMENT ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) IS
  'Owner-only purge helper used by sync_delete_tasks; direct service-role calls are retired.';
COMMENT ON FUNCTION public.cleanup_deleted_attachments(integer) IS
  'Retired direct attachment cleanup helper; use the cleanup-attachments worker and outbox.';
COMMENT ON FUNCTION public.append_task_attachment(uuid, jsonb) IS
  'Retired direct attachment mutation helper; use the guarded sync path.';
COMMENT ON FUNCTION public.remove_task_attachment(uuid, text) IS
  'Retired direct attachment mutation helper; use the guarded sync path.';
COMMENT ON FUNCTION public.safe_delete_tasks(uuid[], uuid) IS
  'Owner-only soft-delete helper used by sync_delete_tasks; direct service-role calls are retired.';


-- SOURCE: 20261130164000_durable_explicit_purge_outbox.sql
-- Make explicit task purge durable: delete the task rows and enqueue the
-- attachment cleanup jobs in the same transaction. The cleanup-job trigger
-- writes the retirement proof before the transaction commits, so a client
-- crash after the RPC cannot leave Storage objects without a durable cleanup
-- intent. The returned attachment_paths remain for the existing client path.

CREATE OR REPLACE FUNCTION public.purge_tasks_v3(
  p_project_id uuid,
  p_task_ids uuid[]
)
RETURNS purge_result
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  result purge_result;
  v_owner_id uuid;
  task_record record;
  v_paths text[];
  v_all_paths text[] := ARRAY[]::text[];
  v_jobs jsonb := '[]'::jsonb;
  path text;
  current_user_id uuid;
  rate_limit_record record;
  max_calls_per_minute CONSTANT integer := 10;
  max_tasks_per_call CONSTANT integer := 100;
BEGIN
  result.purged_count := 0;
  result.attachment_paths := ARRAY[]::text[];
  current_user_id := auth.uid();

  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'p_project_id is required';
  END IF;

  IF p_task_ids IS NULL OR array_length(p_task_ids, 1) IS NULL THEN
    RETURN result;
  END IF;

  IF array_length(p_task_ids, 1) > max_tasks_per_call THEN
    RAISE EXCEPTION 'Too many tasks in single request. Maximum: %', max_tasks_per_call;
  END IF;

  INSERT INTO public.purge_rate_limits (user_id, call_count, window_start)
  VALUES (current_user_id, 1, now())
  ON CONFLICT (user_id) DO UPDATE SET
    call_count = CASE
      WHEN purge_rate_limits.window_start < now() - interval '1 minute'
      THEN 1
      ELSE purge_rate_limits.call_count + 1
    END,
    window_start = CASE
      WHEN purge_rate_limits.window_start < now() - interval '1 minute'
      THEN now()
      ELSE purge_rate_limits.window_start
    END
  RETURNING call_count INTO rate_limit_record;

  IF rate_limit_record.call_count > max_calls_per_minute THEN
    RAISE EXCEPTION 'Rate limit exceeded. Maximum % calls per minute', max_calls_per_minute;
  END IF;

  IF NOT public.user_has_project_access(p_project_id) THEN
    RAISE EXCEPTION 'not authorized';
  END IF;

  SELECT p.owner_id INTO v_owner_id
  FROM public.projects p
  WHERE p.id = p_project_id;

  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'project not found';
  END IF;

  FOR task_record IN
    SELECT t.id AS task_id, t.attachments
    FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
    FOR UPDATE OF t
  LOOP
    v_paths := public.attachment_object_paths(
      v_owner_id,
      p_project_id,
      task_record.task_id,
      task_record.attachments,
      false
    );

    IF cardinality(v_paths) > 0 THEN
      FOR path IN
        SELECT object_path
        FROM (SELECT DISTINCT unnest(v_paths) AS object_path) AS ordered_paths
        ORDER BY object_path COLLATE "C"
      LOOP
        PERFORM pg_advisory_xact_lock(
          hashtextextended('nanoflow:attachment:attachments:' || path, 0)
        );
      END LOOP;

      v_all_paths := v_all_paths || v_paths;
      SELECT v_jobs || COALESCE(jsonb_agg(jsonb_build_object(
        'object_path', paths.object_path,
        'owner_id', v_owner_id,
        'project_id', p_project_id,
        'task_id', task_record.task_id
      )), '[]'::jsonb)
        INTO v_jobs
      FROM (SELECT DISTINCT unnest(v_paths) AS object_path) AS paths;
    END IF;
  END LOOP;

  INSERT INTO public.task_tombstones (task_id, project_id, deleted_at, deleted_by)
  SELECT purge_scope.task_id, p_project_id, now(), auth.uid()
  FROM (
    SELECT candidate.task_id
    FROM (
      SELECT t.id AS task_id
      FROM public.tasks t
      WHERE t.project_id = p_project_id
        AND t.id = ANY(p_task_ids)

      UNION

      SELECT tt.task_id
      FROM public.task_tombstones tt
      WHERE tt.project_id = p_project_id
        AND tt.task_id = ANY(p_task_ids)
    ) AS candidate
  ) AS purge_scope
  ON CONFLICT (task_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  INSERT INTO public.connection_tombstones (connection_id, project_id, deleted_at, deleted_by)
  SELECT c.id, c.project_id, now(), auth.uid()
  FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids))
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  DELETE FROM public.connections c
  WHERE c.project_id = p_project_id
    AND (c.source_id = ANY(p_task_ids) OR c.target_id = ANY(p_task_ids));

  WITH del AS (
    DELETE FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.id = ANY(p_task_ids)
    RETURNING t.id
  )
  SELECT count(*) INTO result.purged_count FROM del;

  IF jsonb_array_length(v_jobs) > 0 THEN
    INSERT INTO public.attachment_cleanup_jobs (
      bucket, object_path, owner_id, project_id, task_id
    )
    SELECT 'attachments',
      jobs.value->>'object_path',
      (jobs.value->>'owner_id')::uuid,
      (jobs.value->>'project_id')::uuid,
      (jobs.value->>'task_id')::uuid
    FROM jsonb_array_elements(v_jobs) AS jobs(value)
    ON CONFLICT (bucket, object_path) DO NOTHING;
  END IF;

  result.attachment_paths := COALESCE(v_all_paths, ARRAY[]::text[]);
  RETURN result;
END;
$$;

COMMENT ON FUNCTION public.purge_tasks_v3(uuid, uuid[]) IS
  'Permanently deletes tasks and durably enqueues attachment cleanup jobs before returning.';

-- SOURCE: 20261130165000_attachment_cleanup_dead_letter.sql
-- Bound attachment cleanup retries and dead-letter exhausted jobs instead of
-- retrying forever. The job remains inspectable via attempt_count/last_error;
-- next_attempt_at = infinity prevents further claims.

CREATE OR REPLACE FUNCTION public.fail_attachment_cleanup_job(
  p_bucket text,
  p_object_path text,
  p_claim_token uuid,
  p_error text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_updated boolean := false;
  v_message text := left(coalesce(nullif(btrim(p_error), ''), 'storage delete failed'), 1000);
BEGIN
  UPDATE public.attachment_cleanup_jobs AS jobs
  SET attempt_count = jobs.attempt_count + 1,
      next_attempt_at = CASE
        WHEN jobs.attempt_count + 1 >= 10 THEN 'infinity'::timestamptz
        ELSE now() + make_interval(secs => least(3600, (30 * power(2, least(jobs.attempt_count, 7)))::integer))
      END,
      locked_until = null,
      claim_token = null,
      last_error = CASE
        WHEN jobs.attempt_count + 1 >= 10 THEN left('dead-letter: ' || v_message, 1000)
        ELSE v_message
      END,
      updated_at = now()
  WHERE jobs.bucket = p_bucket
    AND jobs.object_path = p_object_path
    AND jobs.claim_token = p_claim_token
  RETURNING true INTO v_updated;
  RETURN coalesce(v_updated, false);
END;
$$;

REVOKE ALL ON FUNCTION public.fail_attachment_cleanup_job(text, text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_attachment_cleanup_job(text, text, uuid, text)
  TO service_role;

COMMENT ON FUNCTION public.fail_attachment_cleanup_job(text, text, uuid, text) IS
  'Releases a failed cleanup job with exponential backoff; after 10 attempts it is dead-lettered with next_attempt_at=infinity.';

-- SOURCE: 20261130166000_project_owner_rls_deleted_at_convergence.sql
-- RLS policies for tasks, connections, and task tombstones use
-- user_is_project_owner(project_id). The helper must not treat a soft-deleted
-- project as writable. SECURITY DEFINER and the existing ACL are preserved.

CREATE OR REPLACE FUNCTION public.user_is_project_owner(p_project_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND p.owner_id = public.current_user_id()
      AND p.deleted_at IS NULL
  )
$$;

COMMENT ON FUNCTION public.user_is_project_owner(uuid) IS
  'True only for the current owner of an active (not soft-deleted) project.';

-- SOURCE: 20261130167000_project_scoped_graph_fk_convergence.sql
-- Enforce same-project graph references at the database boundary. The unique
-- index is required as the composite FK target; the existing single-column FKs
-- are replaced so parent/connection endpoints cannot cross projects.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_id_project_id
  ON public.tasks (id, project_id);

ALTER TABLE public.tasks
  DROP CONSTRAINT IF EXISTS tasks_parent_id_fkey;
ALTER TABLE public.tasks
  ADD CONSTRAINT tasks_parent_project_fkey
  FOREIGN KEY (parent_id, project_id)
  REFERENCES public.tasks (id, project_id)
  ON DELETE SET NULL (parent_id)
  NOT VALID;

ALTER TABLE public.connections
  DROP CONSTRAINT IF EXISTS connections_source_id_fkey;
ALTER TABLE public.connections
  DROP CONSTRAINT IF EXISTS connections_target_id_fkey;
ALTER TABLE public.connections
  ADD CONSTRAINT connections_source_project_fkey
  FOREIGN KEY (source_id, project_id)
  REFERENCES public.tasks (id, project_id)
  ON DELETE CASCADE
  NOT VALID;
ALTER TABLE public.connections
  ADD CONSTRAINT connections_target_project_fkey
  FOREIGN KEY (target_id, project_id)
  REFERENCES public.tasks (id, project_id)
  ON DELETE CASCADE
  NOT VALID;

ALTER TABLE public.tasks
  VALIDATE CONSTRAINT tasks_parent_project_fkey;
ALTER TABLE public.connections
  VALIDATE CONSTRAINT connections_source_project_fkey;
ALTER TABLE public.connections
  VALIDATE CONSTRAINT connections_target_project_fkey;

COMMENT ON CONSTRAINT tasks_parent_project_fkey ON public.tasks IS
  'Parent task must belong to the same project.';
COMMENT ON CONSTRAINT connections_source_project_fkey ON public.connections IS
  'Connection source must belong to the connection project.';
COMMENT ON CONSTRAINT connections_target_project_fkey ON public.connections IS
  'Connection target must belong to the connection project.';

-- SOURCE: 20261130168000_widget_black_box_receipt_retention.sql
-- Bound the widget black-box action receipt table, which currently has an
-- expires_at column but no retention job. This mirrors the focus receipt
-- cleanup: 5000 rows per invocation, SKIP LOCKED, postgres-owned cron only.

CREATE OR REPLACE FUNCTION public.cleanup_widget_black_box_action_receipts(
  p_batch_size integer DEFAULT 5000
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'black-box receipt batch size must be between 1 and 10000'
      USING ERRCODE = '22023';
  END IF;

  WITH expired AS MATERIALIZED (
    SELECT receipts.ctid
    FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.expires_at <= pg_catalog.clock_timestamp()
    ORDER BY receipts.expires_at, receipts.operation_id
    FOR UPDATE OF receipts SKIP LOCKED
    LIMIT p_batch_size
  ),
  deleted AS (
    DELETE FROM public.widget_black_box_action_receipts AS receipts
    WHERE receipts.ctid IN (SELECT ctid FROM expired)
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_widget_black_box_action_receipts(integer)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.cleanup_widget_black_box_action_receipts(integer) IS
  'Deletes at most the requested batch of expired black-box action receipts.';

DO $schedule$
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'pg_cron unavailable; black-box receipt cleanup schedule skipped';
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'nanoflow-cleanup-widget-black-box-receipts') THEN
    PERFORM cron.unschedule('nanoflow-cleanup-widget-black-box-receipts');
  END IF;
  PERFORM cron.schedule(
    'nanoflow-cleanup-widget-black-box-receipts',
    '55 3 * * *',
    'SELECT public.cleanup_widget_black_box_action_receipts();'
  );
END;
$schedule$;

-- FINAL CONVERGENCE: December 1 graph/CAS and replay recovery terminal state.
-- Static functions were read back after tested forward migrations over exact
-- production preimages. Historical dynamic implementation patches are not replayed here.
ALTER TABLE public.sync_operation_log ADD COLUMN IF NOT EXISTS replay_identity_digest text;
COMMENT ON COLUMN public.sync_operation_log.replay_identity_digest IS
  'v2 SHA256 binding owner, unchanged operation UUID, entity kind/id and stable logical payload. NULL legacy identities require proof before replay.';
ALTER TABLE public.sync_command_log ADD COLUMN IF NOT EXISTS domain_retry_generation SMALLINT NOT NULL DEFAULT 0
  CHECK (domain_retry_generation BETWEEN 0 AND 7);
ALTER TABLE public.sync_command_domain_apply_log
  ADD COLUMN IF NOT EXISTS attempt_count SMALLINT NOT NULL DEFAULT 1 CHECK (attempt_count BETWEEN 1 AND 8),
  ADD COLUMN IF NOT EXISTS attempt_history JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(attempt_history) = 'array' AND jsonb_array_length(attempt_history) <= 8);


-- Tested prevent_tombstoned_task_writes source postimage (blank-line whitespace normalized on emission); body MD5 635ffecd8c95425c5f9c190babdfbaa7.
CREATE OR REPLACE FUNCTION public.prevent_tombstoned_task_writes()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_previous_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_previous_id := OLD.id;
  END IF;

  -- Fence both IDs so an UPDATE cannot evade an existing tombstone by changing ID.
  IF EXISTS (
    SELECT 1 FROM public.task_tombstones tt
    WHERE tt.task_id = NEW.id OR tt.task_id = v_previous_id
  ) THEN
    IF TG_OP = 'UPDATE'
      AND OLD.parent_id IS NOT NULL AND NEW.parent_id IS NULL
      AND (to_jsonb(NEW) - 'parent_id' - 'updated_at')
        IS NOT DISTINCT FROM (to_jsonb(OLD) - 'parent_id' - 'updated_at')
      -- SECURITY DEFINER sees the real table, including rows hidden by client RLS.
      -- A genuine ON DELETE action sees its already-deleted referenced row absent.
      AND NOT EXISTS (SELECT 1 FROM public.tasks parent WHERE parent.id = OLD.parent_id)
    THEN
      -- Ignore client timestamp input. The canonical later BEFORE UPDATE trigger
      -- stamps NOW(), and the unchanged AFTER UPDATE audit records the detach.
      NEW.updated_at := OLD.updated_at;
      RETURN NEW;
    END IF;
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.prevent_tombstoned_task_writes() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_tombstoned_task_writes() FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_delete_project__unguarded_20260628 source postimage (blank-line whitespace normalized on emission); body MD5 68a78511151e785b4777b25554b9b5bc.
CREATE OR REPLACE FUNCTION public.sync_delete_project__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_base_updated TIMESTAMPTZ;
  v_baseline_reason TEXT;
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_project_id UUID := (payload->>'project_id')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_deleted TIMESTAMPTZ;
  v_replay_result JSONB;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT owner_id, updated_at, deleted_at
    INTO v_existing_owner, v_existing_updated, v_existing_deleted
    FROM public.projects
    WHERE id = v_project_id
    FOR UPDATE;

  IF NOT FOUND THEN
    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'deleted_count', 0
    );
  ELSE
    IF v_existing_owner IS DISTINCT FROM v_user THEN
      v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'unauthorized',
        'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    -- Parse only after owner and row-lock checks. Deleted/absent rows remain no-ops.
    IF v_existing_deleted IS NULL THEN
      IF payload->'base_updated_at' IS NULL
        OR payload->'base_updated_at' = 'null'::jsonb
        OR (jsonb_typeof(payload->'base_updated_at') = 'string'
          AND btrim(payload->>'base_updated_at') = '') THEN
        v_baseline_reason := 'missing_base_updated_at';
      ELSIF jsonb_typeof(payload->'base_updated_at') <> 'string'
        OR btrim(payload->>'base_updated_at') !~
          '^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?([Zz]|[+-][0-9]{2}(:[0-9]{2})?)$' THEN
        v_baseline_reason := 'invalid_base_updated_at';
      ELSE
        BEGIN
          v_base_updated := (payload->>'base_updated_at')::timestamptz;
          IF NOT isfinite(v_base_updated) THEN
            v_baseline_reason := 'invalid_base_updated_at';
          END IF;
        EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation OR invalid_time_zone_displacement_value THEN
          v_baseline_reason := 'invalid_base_updated_at';
        END;
      END IF;
    END IF;

    IF v_baseline_reason IS NOT NULL THEN
      v_result := jsonb_build_object(
        'status', 'remote-newer',
        'operation_id', v_op_id,
        'project_id', v_project_id,
        'remote_updated_at', v_existing_updated,
        'reason', v_baseline_reason
      );
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'remote-newer',
        v_baseline_reason, v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL AND v_base_updated IS DISTINCT FROM v_existing_updated THEN
      v_result := jsonb_build_object(
        'status', 'remote-newer',
        'operation_id', v_op_id,
        'project_id', v_project_id,
        'remote_updated_at', v_existing_updated,
        'reason', 'cas_mismatch'
      );
      INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
        status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
        payload_digest, result_payload)
      VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'remote-newer',
        'cas_mismatch', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
        v_payload_digest, v_result);
      RETURN v_result;
    END IF;

    IF v_existing_deleted IS NULL THEN
      PERFORM public.soft_delete_project(v_project_id);
      SELECT updated_at INTO v_written_updated FROM public.projects WHERE id = v_project_id;
    ELSE
      v_written_updated := v_existing_updated;
    END IF;

    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'updated_at', v_written_updated
    );
  END IF;

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'project-delete', v_project_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_delete_project__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_delete_project__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_rpc_replay_identity source postimage (blank-line whitespace normalized on emission); body MD5 09004f3cb857dd1f8ccc37af8fba402b.
CREATE OR REPLACE FUNCTION public.sync_rpc_replay_identity(p_operation_id uuid, p_user_id uuid, p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
DECLARE v_kind text; v_id text; v_shapes integer:=0; v_key text;
BEGIN
  IF p_operation_id IS NULL OR p_user_id IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  FOREACH v_key IN ARRAY ARRAY['task','connection','entry','project','focus_session','routine_task','routine_completion','preferences'] LOOP
    IF p_payload ? v_key THEN v_shapes:=v_shapes+1; END IF;
  END LOOP;
  IF v_shapes>1 THEN RETURN NULL; END IF;
  IF p_payload ? 'task' THEN v_kind:='task'; v_id:=p_payload #>> '{task,id}';
  ELSIF p_payload ? 'connection' THEN v_kind:='connection'; v_id:=p_payload #>> '{connection,id}';
  ELSIF p_payload ? 'entry' THEN v_kind:='blackbox'; v_id:=p_payload #>> '{entry,id}';
  ELSIF p_payload ? 'project' THEN v_kind:='project'; v_id:=p_payload #>> '{project,id}';
  ELSIF p_payload ? 'focus_session' THEN v_kind:='focus-session'; v_id:=p_payload #>> '{focus_session,id}';
  ELSIF p_payload ? 'routine_task' THEN v_kind:='routine-task'; v_id:=p_payload #>> '{routine_task,id}';
  ELSIF p_payload ? 'routine_completion' THEN v_kind:='routine-completion'; v_id:=p_payload #>> '{routine_completion,id}';
  ELSIF p_payload ? 'preferences' THEN v_kind:='user-preferences'; v_id:=p_payload->>'user_id';
  ELSIF p_payload ? 'task_ids' THEN v_kind:='task-delete'; v_id:=p_payload->>'project_id';
  ELSIF p_payload ? 'project_id' THEN v_kind:='project-delete'; v_id:=p_payload->>'project_id';
  ELSE RETURN NULL;
  END IF;
  IF NULLIF(v_id,'') IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('version',2,'operation_id',p_operation_id,'user_id',p_user_id,
    'entity_type',v_kind,'entity_id',v_id::uuid,
    'logical_payload_digest',public.sync_rpc_replay_payload_digest(p_payload));
END;
$$;
ALTER FUNCTION public.sync_rpc_replay_identity(uuid,uuid,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_rpc_replay_identity(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_operation_log_fill_payload_digest source postimage (blank-line whitespace normalized on emission); body MD5 596c5103c6304cf62b51dbd961e527fb.
CREATE OR REPLACE FUNCTION public.sync_operation_log_fill_payload_digest()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE v_context jsonb:=NULLIF(current_setting('app.replay_identity_context',true),'')::jsonb;
BEGIN
  -- A transaction-local GUC survives earlier RPC calls. Only this operation,
  -- owner and entity may consume the current context, once.
  IF v_context->>'operation_id'=NEW.operation_id::text AND v_context->>'user_id'=NEW.user_id::text THEN
    IF v_context->>'entity_type' IS DISTINCT FROM NEW.entity_type
      OR v_context->>'entity_id' IS DISTINCT FROM NEW.entity_id::text THEN
      RAISE EXCEPTION 'receipt entity does not match the bound replay identity' USING ERRCODE='22023';
    END IF;
    NEW.payload_digest:=COALESCE(NEW.payload_digest,v_context->>'payload_digest');
    NEW.replay_payload_digest:=COALESCE(NEW.replay_payload_digest,v_context->>'logical_payload_digest');
    NEW.replay_identity_digest:=COALESCE(NEW.replay_identity_digest,v_context->>'identity_digest');
    PERFORM set_config('app.replay_identity_context','',true);
    PERFORM set_config('app.payload_digest','',true);
    PERFORM set_config('app.replay_payload_digest','',true);
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.sync_operation_log_fill_payload_digest() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_operation_log_fill_payload_digest() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_operation_log_fill_payload_digest() TO "service_role";

-- Tested sync_resolve_operation_replay source postimage (blank-line whitespace normalized on emission); body MD5 ee4da1c6c51f031cddc349d0b8fc6604.
CREATE OR REPLACE FUNCTION public.sync_resolve_operation_replay(p_operation_id uuid, p_user_id uuid, p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_payload_digest text:=encode(extensions.digest(p_payload::text,'sha256'),'hex');
  v_identity jsonb; v_replay_payload_digest text; v_identity_digest text;
  v_log_existing public.sync_operation_log%ROWTYPE;
BEGIN
  -- Clear inherited context even on validation failures and early replay returns.
  PERFORM set_config('app.replay_identity_context','',true);
  PERFORM set_config('app.payload_digest','',true);
  PERFORM set_config('app.replay_payload_digest','',true);
  IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
    RETURN jsonb_build_object('status','unauthorized','reason','no_or_mismatched_auth','operation_id',p_operation_id);
  END IF;
  IF p_operation_id IS NULL OR NULLIF(p_payload->>'operation_id','')::uuid IS DISTINCT FROM p_operation_id THEN
    RETURN jsonb_build_object('status','unauthorized','reason','missing_or_mismatched_operation_id','operation_id',p_operation_id);
  END IF;
  v_identity:=public.sync_rpc_replay_identity(p_operation_id,p_user_id,p_payload);
  IF v_identity IS NULL THEN
    RETURN jsonb_build_object('status','reconciliation-pending','reason','mutation_identity_unproven',
      'operation_id',p_operation_id,'decision','preserve-local-operation');
  END IF;
  v_replay_payload_digest:=v_identity->>'logical_payload_digest';
  v_identity_digest:=encode(extensions.digest(v_identity::text,'sha256'),'hex');
  -- Task wrappers already hold an entity lock. Never wait on an operation lock
  -- while holding it: another wrapper may hold the operation and need the entity.
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(p_operation_id::text,0)) THEN
    RETURN jsonb_build_object('status','reconciliation-pending','reason','operation_in_progress',
      'operation_id',p_operation_id,'decision','preserve-local-operation');
  END IF;
  SELECT * INTO v_log_existing FROM public.sync_operation_log WHERE operation_id=p_operation_id;
  IF NOT FOUND THEN
    PERFORM set_config('app.replay_identity_context',
      (v_identity||jsonb_build_object('payload_digest',v_payload_digest,'identity_digest',v_identity_digest))::text,true);
    PERFORM set_config('app.payload_digest',v_payload_digest,true);
    PERFORM set_config('app.replay_payload_digest',v_replay_payload_digest,true);
    RETURN NULL;
  END IF;
  IF v_log_existing.user_id IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('status','unauthorized','reason','operation_id owned by other user','operation_id',p_operation_id);
  END IF;
  IF v_log_existing.entity_type IS DISTINCT FROM v_identity->>'entity_type'
    OR v_log_existing.entity_id IS DISTINCT FROM (v_identity->>'entity_id')::uuid THEN
    RETURN jsonb_build_object('status','unauthorized','reason','operation_id_entity_mismatch','operation_id',p_operation_id);
  END IF;
  IF(v_log_existing.replay_payload_digest IS NOT NULL AND v_log_existing.replay_payload_digest IS DISTINCT FROM v_replay_payload_digest)
    OR(v_log_existing.replay_identity_digest IS NOT NULL AND v_log_existing.replay_identity_digest IS DISTINCT FROM v_identity_digest) THEN
    RETURN jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',p_operation_id,
      'existing_payload_digest',v_log_existing.replay_payload_digest,'payload_digest',v_replay_payload_digest);
  END IF;
  IF v_log_existing.replay_payload_digest IS NULL AND v_log_existing.replay_identity_digest IS NULL
    AND(v_log_existing.payload_digest IS NULL OR v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest) THEN
    RETURN jsonb_build_object('status','reconciliation-pending','reason','legacy_receipt_identity_unproven',
      'operation_id',p_operation_id,'decision','preserve-local-operation','reconciliation_required',true,
      'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest,
      'replay_payload_digest',v_replay_payload_digest);
  END IF;
  -- Ratchet only proven rows, preserving the original result and raw digest.
  UPDATE public.sync_operation_log
    SET replay_payload_digest=COALESCE(replay_payload_digest,v_replay_payload_digest),
        replay_identity_digest=COALESCE(replay_identity_digest,v_identity_digest)
    WHERE operation_id=p_operation_id AND user_id=p_user_id
      AND(replay_payload_digest IS NULL OR replay_identity_digest IS NULL);
  RETURN COALESCE(v_log_existing.result_payload,
    jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
END;
$$;
ALTER FUNCTION public.sync_resolve_operation_replay(uuid,uuid,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_resolve_operation_replay(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_upsert_focus_session source postimage (blank-line whitespace normalized on emission); body MD5 e4d3b628b8b6cde57b36f73edd9bd7c7.
CREATE OR REPLACE FUNCTION public.sync_upsert_focus_session(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := (payload->>'operation_id')::uuid;
  v_protocol integer := coalesce((payload->>'protocol_version')::integer,0);
  v_client_epoch bigint := coalesce((payload->>'deployment_epoch')::bigint,0);
  v_deployment_target text := payload->>'deployment_target';
  v_client_git text := payload->>'client_git_sha';
  v_client_origin text := payload->>'client_origin';
  v_record jsonb := coalesce(payload->'focus_session','{}'::jsonb);
  v_session_id uuid := (v_record->>'id')::uuid;
  v_target_user uuid := (v_record->>'user_id')::uuid;
  v_session_state jsonb := coalesce(v_record->'session_state','{}'::jsonb);
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_min_protocol integer;
  v_min_epoch bigint;
  v_log_existing record;
  v_result jsonb;
  v_started_at timestamptz;
  v_ended_at timestamptz;
  v_local_updated timestamptz;
  v_local_saved_at timestamptz;
  v_existing_owner uuid;
  v_existing_updated timestamptz;
  v_existing_saved_at timestamptz;
  v_written_updated timestamptz;
  v_is_stale boolean := false;
  v_identity_replay_result JSONB;
BEGIN
  v_identity_replay_result:=public.sync_resolve_operation_replay(v_op_id,v_user,payload);
  IF v_identity_replay_result IS NOT NULL THEN RETURN v_identity_replay_result; END IF;
  if v_user is null then return jsonb_build_object('status','unauthorized','reason','no auth'); end if;
  if v_op_id is null or v_session_id is null or v_target_user is null or v_target_user is distinct from v_user then
    return jsonb_build_object('status','unauthorized','reason','missing_or_mismatched_user');
  end if;
  if jsonb_typeof(v_session_state) is distinct from 'object' then
    return jsonb_build_object('status','unauthorized','reason','invalid_focus_session');
  end if;
  v_started_at := coalesce(nullif(v_record->>'started_at','')::timestamptz,now());
  v_ended_at := nullif(v_record->>'ended_at','')::timestamptz;
  v_local_updated := coalesce(nullif(v_record->>'updated_at','')::timestamptz,now());
  v_local_saved_at := nullif(v_record #>> '{session_state,savedAt}','')::timestamptz;
  perform pg_advisory_xact_lock(hashtext('sync_upsert_focus_session'),hashtext(v_session_id::text));
  perform set_config('app.payload_digest',v_payload_digest,true);
  select user_id,payload_digest,result_payload,status,reject_reason into v_log_existing
  from public.sync_operation_log where operation_id=v_op_id;
  if found then
    if v_log_existing.user_id <> v_user then return jsonb_build_object('status','unauthorized','reason','operation_id owned by other user'); end if;
    if v_log_existing.payload_digest is not null and v_log_existing.payload_digest is distinct from v_payload_digest then
      return jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',v_op_id,'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest);
    end if;
    return coalesce(v_log_existing.result_payload,jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
  end if;
  select min_protocol_version,deployment_epoch into v_min_protocol,v_min_epoch from public.sync_protocol_state where scope='global';
  if v_protocol < coalesce(v_min_protocol,1) or v_client_epoch < coalesce(v_min_epoch,0) then
    v_result := jsonb_build_object('status','client-version-rejected','reason',case when v_protocol < coalesce(v_min_protocol,1) then 'protocol_version_below_min' else 'deployment_epoch_below_min' end,'minProtocolVersion',v_min_protocol,'deploymentEpoch',coalesce(v_min_epoch,0));
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'focus-session',v_session_id,'client-version-rejected',v_result->>'reason',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  select user_id,updated_at,nullif(session_state->>'savedAt','')::timestamptz into v_existing_owner,v_existing_updated,v_existing_saved_at
  from public.focus_sessions where id=v_session_id for update;
  if v_existing_owner is not null and v_existing_owner is distinct from v_user then
    v_result := jsonb_build_object('status','unauthorized','reason','focus_session_owned_by_other_user');
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'focus-session',v_session_id,'unauthorized','focus_session_owned_by_other_user',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  if v_existing_owner=v_user and greatest(v_existing_updated,coalesce(v_existing_saved_at,v_existing_updated)) > greatest(v_local_updated,coalesce(v_local_saved_at,v_local_updated)) then
    v_is_stale := true; v_written_updated := v_existing_updated;
  else
    insert into public.focus_sessions as sessions(id,user_id,started_at,ended_at,session_state,updated_at)
    values(v_session_id,v_target_user,v_started_at,v_ended_at,v_session_state,v_local_updated)
    ON CONFLICT (id) DO UPDATE SET started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, session_state = EXCLUDED.session_state, updated_at = EXCLUDED.updated_at WHERE sessions.user_id = v_user
    RETURNING sessions.updated_at INTO v_written_updated;
  IF NOT FOUND THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'focus_session_owned_by_other_user');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id, status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'focus-session', v_session_id, 'unauthorized', 'focus_session_owned_by_other_user', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_payload_digest, v_result);
    RETURN v_result;
  END IF;
  end if;
  v_result := jsonb_build_object('status','applied','operation_id',v_op_id,'focus_session_id',v_session_id,'updated_at',v_written_updated,'stale_payload',v_is_stale);
  insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
  values(v_op_id,v_user,'focus-session',v_session_id,'applied',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
  return v_result;
end;
$$;
ALTER FUNCTION public.sync_upsert_focus_session(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_focus_session(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_focus_session(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_focus_session(jsonb) TO "service_role";

-- Tested sync_upsert_routine_task source postimage (blank-line whitespace normalized on emission); body MD5 98f34e7abe6b655c396803aa7a1f22b3.
CREATE OR REPLACE FUNCTION public.sync_upsert_routine_task(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := (payload->>'operation_id')::uuid;
  v_protocol integer := coalesce((payload->>'protocol_version')::integer,0);
  v_client_epoch bigint := coalesce((payload->>'deployment_epoch')::bigint,0);
  v_deployment_target text := payload->>'deployment_target';
  v_client_git text := payload->>'client_git_sha';
  v_client_origin text := payload->>'client_origin';
  v_target_user uuid := (payload->>'user_id')::uuid;
  v_task jsonb := coalesce(payload->'routine_task','{}'::jsonb);
  v_task_id uuid := (v_task->>'id')::uuid;
  v_title text := nullif(v_task->>'title','');
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_min_protocol integer; v_min_epoch bigint; v_log_existing record; v_result jsonb;
  v_max_times_per_day integer; v_is_enabled boolean; v_local_updated_text text; v_local_updated timestamptz;
  v_existing_owner uuid; v_existing_updated timestamptz; v_written_updated timestamptz; v_is_stale boolean := false;
  v_identity_replay_result JSONB;
BEGIN
  v_identity_replay_result:=public.sync_resolve_operation_replay(v_op_id,v_user,payload);
  IF v_identity_replay_result IS NOT NULL THEN RETURN v_identity_replay_result; END IF;
  if v_user is null then return jsonb_build_object('status','unauthorized','reason','no auth'); end if;
  if v_op_id is null or v_task_id is null or v_target_user is null or v_target_user is distinct from v_user then
    return jsonb_build_object('status','unauthorized','reason','missing_or_mismatched_user');
  end if;
  if v_title is null then return jsonb_build_object('status','unauthorized','reason','invalid_routine_task'); end if;
  v_max_times_per_day := coalesce((v_task->>'max_times_per_day')::integer,1);
  v_is_enabled := coalesce((v_task->>'is_enabled')::boolean,true);
  v_local_updated_text := nullif(v_task->>'updated_at','');
  v_local_updated := coalesce(v_local_updated_text::timestamptz,now());
  perform pg_advisory_xact_lock(hashtext('sync_upsert_routine_task'),hashtext(v_task_id::text));
  perform set_config('app.payload_digest',v_payload_digest,true);
  select user_id,payload_digest,result_payload,status,reject_reason into v_log_existing from public.sync_operation_log where operation_id=v_op_id;
  if found then
    if v_log_existing.user_id <> v_user then return jsonb_build_object('status','unauthorized','reason','operation_id owned by other user'); end if;
    if v_log_existing.payload_digest is not null and v_log_existing.payload_digest is distinct from v_payload_digest then return jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',v_op_id,'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest); end if;
    return coalesce(v_log_existing.result_payload,jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
  end if;
  select min_protocol_version,deployment_epoch into v_min_protocol,v_min_epoch from public.sync_protocol_state where scope='global';
  if v_protocol < coalesce(v_min_protocol,1) or v_client_epoch < coalesce(v_min_epoch,0) then
    v_result := jsonb_build_object('status','client-version-rejected','reason',case when v_protocol < coalesce(v_min_protocol,1) then 'protocol_version_below_min' else 'deployment_epoch_below_min' end,'minProtocolVersion',v_min_protocol,'deploymentEpoch',coalesce(v_min_epoch,0));
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'routine-task',v_task_id,'client-version-rejected',v_result->>'reason',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  select user_id,updated_at into v_existing_owner,v_existing_updated from public.routine_tasks where id=v_task_id for update;
  if v_existing_owner is not null and v_existing_owner is distinct from v_user then
    v_result := jsonb_build_object('status','unauthorized','reason','routine_task_owned_by_other_user');
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'routine-task',v_task_id,'unauthorized','routine_task_owned_by_other_user',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  if v_existing_owner=v_user and (v_local_updated_text is null or v_existing_updated > v_local_updated) then
    v_is_stale := true; v_written_updated := v_existing_updated;
  else
    insert into public.routine_tasks as tasks(id,user_id,title,max_times_per_day,is_enabled,updated_at)
    values(v_task_id,v_target_user,v_title,v_max_times_per_day,v_is_enabled,v_local_updated)
    ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, max_times_per_day = EXCLUDED.max_times_per_day, is_enabled = EXCLUDED.is_enabled, updated_at = EXCLUDED.updated_at WHERE tasks.user_id = v_user
    RETURNING tasks.updated_at INTO v_written_updated;
  IF NOT FOUND THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'routine_task_owned_by_other_user');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id, status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'routine-task', v_task_id, 'unauthorized', 'routine_task_owned_by_other_user', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_payload_digest, v_result);
    RETURN v_result;
  END IF;
  end if;
  v_result := jsonb_build_object('status','applied','operation_id',v_op_id,'routine_task_id',v_task_id,'updated_at',v_written_updated,'stale_payload',v_is_stale);
  insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
  values(v_op_id,v_user,'routine-task',v_task_id,'applied',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
  return v_result;
end;
$$;
ALTER FUNCTION public.sync_upsert_routine_task(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_routine_task(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_routine_task(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_routine_task(jsonb) TO "service_role";

-- Tested sync_upsert_user_preferences source postimage (blank-line whitespace normalized on emission); body MD5 e5c76546b7ee44482286ef677ab17237.
CREATE OR REPLACE FUNCTION public.sync_upsert_user_preferences(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := (payload->>'operation_id')::uuid;
  v_protocol integer := coalesce((payload->>'protocol_version')::integer,0);
  v_client_epoch bigint := coalesce((payload->>'deployment_epoch')::bigint,0);
  v_deployment_target text := payload->>'deployment_target';
  v_client_git text := payload->>'client_git_sha';
  v_client_origin text := payload->>'client_origin';
  v_target_user uuid := (payload->>'user_id')::uuid;
  v_base_updated_at timestamptz := nullif(payload->>'base_updated_at','')::timestamptz;
  v_preferences jsonb := coalesce(payload->'preferences','{}'::jsonb);
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_min_protocol integer;
  v_min_epoch bigint;
  v_log_existing record;
  v_existing_preferences record;
  v_result jsonb;
  v_written_updated timestamptz;
  v_identity_replay_result JSONB;
BEGIN
  v_identity_replay_result:=public.sync_resolve_operation_replay(v_op_id,v_user,payload);
  IF v_identity_replay_result IS NOT NULL THEN RETURN v_identity_replay_result; END IF;
  if v_user is null then return jsonb_build_object('status','unauthorized','reason','no auth'); end if;
  if v_op_id is null or v_target_user is null or v_target_user is distinct from v_user then
    return jsonb_build_object('status','unauthorized','reason','missing_or_mismatched_user');
  end if;
  if jsonb_typeof(v_preferences) is distinct from 'object' then
    return jsonb_build_object('status','unauthorized','reason','invalid_preferences');
  end if;
  perform pg_advisory_xact_lock(hashtext('sync_upsert_user_preferences'),hashtext(v_target_user::text));
  perform set_config('app.payload_digest',v_payload_digest,true);
  select user_id,payload_digest,result_payload,status,reject_reason into v_log_existing
  from public.sync_operation_log where operation_id=v_op_id;
  if found then
    if v_log_existing.user_id <> v_user then return jsonb_build_object('status','unauthorized','reason','operation_id owned by other user'); end if;
    if v_log_existing.payload_digest is not null and v_log_existing.payload_digest is distinct from v_payload_digest then
      return jsonb_build_object('status','unauthorized','reason','operation_id_payload_mismatch','operation_id',v_op_id,'existing_payload_digest',v_log_existing.payload_digest,'payload_digest',v_payload_digest);
    end if;
    return coalesce(v_log_existing.result_payload,jsonb_build_object('status',v_log_existing.status,'reason',v_log_existing.reject_reason));
  end if;
  select min_protocol_version,deployment_epoch into v_min_protocol,v_min_epoch from public.sync_protocol_state where scope='global';
  if v_protocol < coalesce(v_min_protocol,1) or v_client_epoch < coalesce(v_min_epoch,0) then
    v_result := jsonb_build_object('status','client-version-rejected','reason',case when v_protocol < coalesce(v_min_protocol,1) then 'protocol_version_below_min' else 'deployment_epoch_below_min' end,'minProtocolVersion',v_min_protocol,'deploymentEpoch',coalesce(v_min_epoch,0));
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'user-preferences',v_target_user,'client-version-rejected',v_result->>'reason',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  select updated_at into v_existing_preferences from public.user_preferences where user_id=v_target_user for update;
  if found and (v_base_updated_at is null or v_existing_preferences.updated_at > v_base_updated_at + interval '1 second') then
    v_result := jsonb_build_object('status','remote-newer','remote_updated_at',v_existing_preferences.updated_at,'reason',case when v_base_updated_at is null then 'missing_base_updated_at' else 'remote_updated_at_after_base' end);
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
    values(v_op_id,v_user,'user-preferences',v_target_user,'remote-newer',v_result->>'reason',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
    return v_result;
  end if;
  insert into public.user_preferences as prefs(id,user_id,theme,layout_direction,floating_window_pref,color_mode,auto_resolve_conflicts,local_backup_enabled,local_backup_interval_ms,last_backup_proof_at,focus_preferences,updated_at)
  values(v_target_user,v_target_user,coalesce(nullif(v_preferences->>'theme',''),'default'),coalesce(nullif(v_preferences->>'layout_direction',''),'ltr'),coalesce(nullif(v_preferences->>'floating_window_pref',''),'auto'),coalesce(nullif(v_preferences->>'color_mode',''),'system'),coalesce((v_preferences->>'auto_resolve_conflicts')::boolean,true),coalesce((v_preferences->>'local_backup_enabled')::boolean,false),coalesce((v_preferences->>'local_backup_interval_ms')::integer,3600000),nullif(v_preferences->>'last_backup_proof_at','')::timestamptz,case when v_preferences ? 'focus_preferences' then v_preferences->'focus_preferences' else '{"gateEnabled":true,"strataEnabled":true,"blackBoxEnabled":true,"maxSnoozePerDay":3}'::jsonb end,now())
  on conflict(user_id) do update set
    theme=case when v_preferences ? 'theme' then excluded.theme else prefs.theme end,
    layout_direction=case when v_preferences ? 'layout_direction' then excluded.layout_direction else prefs.layout_direction end,
    floating_window_pref=case when v_preferences ? 'floating_window_pref' then excluded.floating_window_pref else prefs.floating_window_pref end,
    color_mode=case when v_preferences ? 'color_mode' then excluded.color_mode else prefs.color_mode end,
    auto_resolve_conflicts=case when v_preferences ? 'auto_resolve_conflicts' then excluded.auto_resolve_conflicts else prefs.auto_resolve_conflicts end,
    local_backup_enabled=case when v_preferences ? 'local_backup_enabled' then excluded.local_backup_enabled else prefs.local_backup_enabled end,
    local_backup_interval_ms=case when v_preferences ? 'local_backup_interval_ms' then excluded.local_backup_interval_ms else prefs.local_backup_interval_ms end,
    last_backup_proof_at=case when v_preferences ? 'last_backup_proof_at' then excluded.last_backup_proof_at else prefs.last_backup_proof_at end,
    focus_preferences=case when v_preferences ? 'focus_preferences' then excluded.focus_preferences else prefs.focus_preferences end,
    updated_at=now()
  returning prefs.updated_at into v_written_updated;
  v_result := jsonb_build_object('status','applied','operation_id',v_op_id,'user_id',v_target_user,'updated_at',v_written_updated);
  insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,result_payload)
  values(v_op_id,v_user,'user-preferences',v_target_user,'applied',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,v_payload_digest,v_result);
  return v_result;
end;
$$;
ALTER FUNCTION public.sync_upsert_user_preferences(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_user_preferences(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_user_preferences(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_user_preferences(jsonb) TO "service_role";

-- Tested sync_apply_command_domain_tables source postimage (blank-line whitespace normalized on emission); body MD5 154324450286d264ddce4a52c4d2c97b.
CREATE OR REPLACE FUNCTION public.sync_apply_command_domain_tables()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_capabilities JSONB;
  domain_result JSONB;
  domain_status TEXT := 'skipped-capability-disabled';
  v_supported BOOLEAN := false;
  v_previous public.sync_command_domain_apply_log%ROWTYPE;
  v_history JSONB := '[]'::jsonb;
  v_sqlstate TEXT;
  v_retryable BOOLEAN := false;
  v_attempt INTEGER := NEW.domain_retry_generation + 1;
  v_prior_identity_context TEXT := COALESCE(current_setting('app.replay_identity_context',true),'');
  v_prior_payload_digest TEXT := COALESCE(current_setting('app.payload_digest',true),'');
  v_prior_replay_digest TEXT := COALESCE(current_setting('app.replay_payload_digest',true),'');
BEGIN
  SELECT * INTO v_previous FROM public.sync_command_domain_apply_log
    WHERE operation_id = NEW.operation_id AND user_id = NEW.user_id FOR UPDATE;
  IF FOUND THEN
    IF v_previous.status IN ('applied', 'idempotent-replay') THEN RETURN NEW; END IF;
    v_history := v_previous.attempt_history;
    IF jsonb_array_length(v_history) = 0 THEN
      v_history := jsonb_build_array(jsonb_build_object('attempt', 1,
        'status', v_previous.status, 'result', v_previous.result,
        'recordedAt', v_previous.created_at, 'legacyReceipt', true));
    END IF;
  END IF;
  SELECT s.capabilities INTO v_capabilities FROM public.sync_protocol_state s WHERE s.scope='global';
  IF NOT (COALESCE(v_capabilities,'[]'::jsonb) @> '["domain-apply-v1"]'::jsonb) THEN RETURN NEW; END IF;
  v_supported := CASE NEW.entity_type
    WHEN 'project' THEN NEW.command IN ('project.create','project.update','project.delete','project.restore')
    WHEN 'task' THEN NEW.command IN ('task.create','task.update','task.delete','task.permanently_delete','task.restore','task.move','task.reorder','task.detach','task.assign','task.tags.update','task.parking_meta.update','task.attention_items.update','task.todo.update')
    WHEN 'connection' THEN NEW.command IN ('connection.create','connection.update','connection.restore','connection.reorder')
    WHEN 'black_box_entry' THEN NEW.command IN ('black_box_entry.create','black_box_entry.update')
    WHEN 'preference' THEN NEW.command IN ('preference.create','preference.update')
    WHEN 'focus_session' THEN NEW.command IN ('focus_session.create','focus_session.update')
    WHEN 'routine_task' THEN NEW.command IN ('routine_task.create','routine_task.update')
    WHEN 'routine_completion' THEN NEW.command='routine_completion.create'
    ELSE false END;
  IF NOT v_supported THEN
    domain_result:=jsonb_build_object('status','unsupported-domain-command','command',NEW.command,'entityType',NEW.entity_type);
    domain_status:='unsupported-domain-command';
  ELSE
    BEGIN
      -- Nested stable RPCs own their context; restore the caller's frame on exit.
      PERFORM set_config('app.replay_identity_context','',true);
      PERFORM set_config('app.payload_digest','',true);
      PERFORM set_config('app.replay_payload_digest','',true);
      IF NEW.entity_type='project' AND NEW.command='project.delete' THEN
        domain_result:=public.sync_delete_project(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'project_id',NEW.entity_id,'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='task' AND NEW.command IN ('task.delete','task.permanently_delete') THEN
        domain_result:=public.sync_delete_tasks(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'project_id',COALESCE(NEW.normalized_result_patch->>'project_id',NEW.normalized_result_patch->>'projectId',NEW.normalized_result_patch->'task'->>'project_id',NEW.normalized_result_patch->'task'->>'projectId',NEW.envelope->>'projectId',NEW.envelope->>'project_id'),'task_ids',jsonb_build_array(NEW.entity_id),'delete_mode',CASE WHEN NEW.command='task.permanently_delete' THEN 'purge' ELSE 'soft' END,'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='task' THEN
        domain_result:=public.sync_upsert_task(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'task',COALESCE(NEW.normalized_result_patch->'task',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='project' THEN
        domain_result:=public.sync_upsert_project(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'project',COALESCE(NEW.normalized_result_patch->'project',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='connection' THEN
        domain_result:=public.sync_upsert_connection(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'connection',COALESCE(NEW.normalized_result_patch->'connection',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='black_box_entry' THEN
        domain_result:=public.sync_upsert_blackbox_entry(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'entry',COALESCE(NEW.normalized_result_patch->'entry',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='preference' THEN
        domain_result:=public.sync_upsert_user_preferences(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'base_updated_at',NEW.base_updated_at,'user_id',NEW.user_id,'preferences',COALESCE(NEW.normalized_result_patch->'preferences',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='focus_session' THEN
        domain_result:=public.sync_upsert_focus_session(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'focus_session',COALESCE(NEW.normalized_result_patch->'focus_session',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='routine_task' THEN
        domain_result:=public.sync_upsert_routine_task(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'user_id',NEW.user_id,'routine_task',COALESCE(NEW.normalized_result_patch->'routine_task',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      ELSIF NEW.entity_type='routine_completion' THEN
        domain_result:=public.sync_increment_routine_completion(jsonb_build_object('operation_id',NEW.operation_id,'protocol_version',1,'user_id',NEW.user_id,'routine_completion',COALESCE(NEW.normalized_result_patch->'routine_completion',NEW.normalized_result_patch),'client_origin','offline-command-domain-apply'));
      END IF;
      domain_status:=COALESCE(domain_result->>'status','unknown');
      IF domain_status='reconciliation-pending'
        AND domain_result->>'reason'='operation_in_progress'
        AND domain_result->>'operation_id'=NEW.operation_id::TEXT THEN
        -- The resolver did not obtain the operation lock and executed no domain write.
        domain_result:=domain_result || jsonb_build_object('retryable',v_attempt<8,
          'retryScope','operation-lock-not-acquired');
      END IF;
      IF NEW.entity_type='connection' AND COALESCE(domain_result->>'stale_payload','false')='true' AND domain_status IN ('applied','idempotent-replay') THEN
        domain_result:=jsonb_build_object('status','stale-payload','reason','legacy-rpc-reported-stale-payload','entityType',NEW.entity_type,'entityId',NEW.entity_id,'rawRpcResult',domain_result);
        domain_status:='stale-payload';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
      v_retryable := v_sqlstate IN ('40P01', '40001', '55P03');
      domain_result:=jsonb_build_object('status','domain-apply-error','message',SQLERRM,
        'sqlState',v_sqlstate,'retryable',v_retryable AND v_attempt < 8);
      domain_status:='domain-apply-error';
    END;
  END IF;
  PERFORM set_config('app.replay_identity_context',v_prior_identity_context,true);
  PERFORM set_config('app.payload_digest',v_prior_payload_digest,true);
  PERFORM set_config('app.replay_payload_digest',v_prior_replay_digest,true);
  v_history := v_history || jsonb_build_array(jsonb_build_object(
    'attempt', v_attempt, 'status', domain_status, 'result', domain_result,
    'recordedAt', clock_timestamp(), 'commandDigest', NEW.command_digest));
  INSERT INTO public.sync_command_domain_apply_log(
    operation_id,user_id,entity_type,entity_id,status,result,attempt_count,attempt_history)
    VALUES (NEW.operation_id,NEW.user_id,NEW.entity_type,NEW.entity_id,
      domain_status,domain_result,v_attempt,v_history)
    ON CONFLICT (operation_id) DO UPDATE SET status=EXCLUDED.status,result=EXCLUDED.result,
      attempt_count=EXCLUDED.attempt_count,attempt_history=EXCLUDED.attempt_history
    WHERE sync_command_domain_apply_log.user_id = EXCLUDED.user_id;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.sync_apply_command_domain_tables() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO "service_role";

-- Tested sync_retry_offline_command_domain source postimage (blank-line whitespace normalized on emission); body MD5 f3b5762fd31e8afc61eea5c0a3da584f.
CREATE OR REPLACE FUNCTION public.sync_retry_offline_command_domain(p_operation_id uuid, p_identity jsonb, p_digest text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_command public.sync_command_log%ROWTYPE;
  v_domain public.sync_command_domain_apply_log%ROWTYPE;
  v_projection public.sync_command_projection%ROWTYPE;
  v_identity JSONB;
  v_version JSONB;
  v_response JSONB;
BEGIN
  SELECT * INTO v_command FROM public.sync_command_log
    WHERE operation_id = p_operation_id FOR UPDATE;
  IF NOT FOUND OR auth.uid() IS NULL OR v_command.user_id IS DISTINCT FROM auth.uid() THEN
    RETURN jsonb_build_object('status','unauthorized','reason','operation_id_owned_by_other_user');
  END IF;
  v_identity := public.sync_offline_command_identity(v_command.envelope, v_command.user_id);
  IF v_identity IS DISTINCT FROM p_identity
    OR encode(extensions.digest(v_identity::TEXT, 'sha256'), 'hex') IS DISTINCT FROM p_digest
    OR (v_command.command_digest IS NOT NULL AND v_command.command_digest IS DISTINCT FROM p_digest) THEN
    RETURN jsonb_build_object('status','rejected','reason','operation_id_command_mismatch','operationId',p_operation_id);
  END IF;
  SELECT * INTO v_domain FROM public.sync_command_domain_apply_log
    WHERE operation_id = p_operation_id AND user_id = v_command.user_id FOR UPDATE;
  -- Only captured rollback errors and owner/operation-bound lock misses are
  -- proven not executed. Unknown and legacy unproven results remain held.
  IF NOT FOUND THEN
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  END IF;
  IF v_domain.attempt_count >= 8 OR NOT COALESCE(
    (v_domain.status='domain-apply-error'
      AND COALESCE(v_domain.result->>'sqlState','40P01') IN ('40P01','40001','55P03'))
    OR (v_domain.status='reconciliation-pending'
      AND v_domain.result->>'reason'='operation_in_progress'
      AND v_domain.result->>'operation_id'=p_operation_id::TEXT),false) THEN
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.sync_protocol_state WHERE scope='global'
      AND capabilities @> '["domain-apply-v1"]'::jsonb) THEN
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id))
      || jsonb_build_object('status','reconciliation-pending','reason','domain-capability-disabled');
  END IF;
  -- Only a rolled-back domain error may upgrade a historical, unbound receipt.
  IF v_command.command_digest IS NULL AND v_domain.status IS DISTINCT FROM 'domain-apply-error' THEN
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  END IF;
  IF v_command.command_digest IS NULL THEN
    UPDATE public.sync_command_log SET command_digest = p_digest WHERE operation_id = p_operation_id;
    v_command.command_digest := p_digest;
  END IF;
  SELECT * INTO v_projection FROM public.sync_command_projection
    WHERE user_id = v_command.user_id AND entity_type = v_command.entity_type
      AND entity_id = v_command.entity_id FOR UPDATE;
  v_version := jsonb_build_object('physicalMs',v_command.logical_clock_physical_ms,
    'logical',v_command.logical_clock_logical,'deviceId',v_command.device_id,'operationId',v_command.operation_id);
  IF EXISTS (SELECT 1 FROM jsonb_each(COALESCE(v_projection.field_versions,'{}'::jsonb)) AS versions
      WHERE public.sync_compare_command_version(versions.value,v_version) < 0)
    OR (v_projection.tombstone IS NOT NULL AND public.sync_compare_command_version(v_projection.tombstone,v_version) < 0) THEN
    UPDATE public.sync_command_domain_apply_log SET
      status = 'domain-retry-superseded',
      result = jsonb_build_object('status','domain-retry-superseded','retryable',false,
        'reason','newer-command-projection-present','previousResult',v_domain.result)
      WHERE operation_id = p_operation_id AND user_id = v_command.user_id;
    RETURN public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  END IF;
  -- Only this column fires domain retry; INSERT-only LWW projection runs once.
  UPDATE public.sync_command_log SET domain_retry_generation = domain_retry_generation + 1
    WHERE operation_id = p_operation_id AND user_id = v_command.user_id;
  v_response := public.sync_get_offline_command_status(jsonb_build_object('operationId',p_operation_id));
  IF v_response->>'status' = 'applied' THEN
    v_response := jsonb_set(v_response,'{status}','"idempotent-replay"'::jsonb);
  END IF;
  RETURN v_response;
END;
$$;
ALTER FUNCTION public.sync_retry_offline_command_domain(uuid,jsonb,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_retry_offline_command_domain(uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_retry_offline_command_domain(uuid,jsonb,text) TO "service_role";

-- Tested sync_get_offline_command_status source postimage (blank-line whitespace normalized on emission); body MD5 a4d42dee11b42c5b013262fc0078af4b.
CREATE OR REPLACE FUNCTION public.sync_get_offline_command_status(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_command_status TEXT;
  v_entity_type TEXT;
  v_entity_id UUID;
  v_domain_status TEXT;
  v_domain_result JSONB;
  v_command_identity JSONB;
  v_command_digest TEXT;
  v_attempt_count INTEGER;
  v_attempt_history JSONB;
  v_retryable BOOLEAN;
  v_identity_source TEXT;
  v_not_executed_busy BOOLEAN;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required');
  END IF;
  IF jsonb_typeof(payload) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-payload');
  END IF;
  BEGIN
    v_operation_id := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '')::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id');
  END;
  IF v_operation_id IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'missing-operation-id');
  END IF;

  SELECT c.status, c.entity_type, c.entity_id, d.status, d.result,
      CASE WHEN c.command_digest IS NOT NULL OR d.status = 'domain-apply-error'
        THEN public.sync_offline_command_identity(c.envelope, c.user_id) ELSE NULL END,
      COALESCE(c.command_digest, CASE WHEN d.status = 'domain-apply-error' THEN
        encode(extensions.digest(public.sync_offline_command_identity(c.envelope,c.user_id)::TEXT,'sha256'),'hex') ELSE NULL END),
      d.attempt_count, d.attempt_history,
      CASE WHEN c.command_digest IS NOT NULL THEN 'stored-command-digest'
        WHEN d.status = 'domain-apply-error' THEN 'retained-envelope-domain-error' ELSE 'unverified' END
    INTO v_command_status, v_entity_type, v_entity_id, v_domain_status, v_domain_result, v_command_identity, v_command_digest, v_attempt_count, v_attempt_history, v_identity_source
    FROM public.sync_command_log AS c
    LEFT JOIN public.sync_command_domain_apply_log AS d
      ON d.operation_id = c.operation_id AND d.user_id = c.user_id
    WHERE c.operation_id = v_operation_id AND c.user_id = v_user;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'offline-command-not-found', 'operationId', v_operation_id);
  END IF;

  v_not_executed_busy := COALESCE(v_domain_status='reconciliation-pending'
    AND v_domain_result->>'reason'='operation_in_progress'
    AND v_domain_result->>'operation_id'=v_operation_id::TEXT,false);
  v_retryable := v_attempt_count < 8 AND (v_not_executed_busy
    OR (v_domain_status='domain-apply-error'
      AND COALESCE(v_domain_result->>'sqlState','40P01') IN ('40P01','40001','55P03')));

  RETURN jsonb_build_object(
    'status', CASE WHEN v_command_identity IS NULL OR v_command_digest IS NULL THEN 'reconciliation-pending'
      WHEN v_domain_status IN ('applied', 'idempotent-replay') THEN v_domain_status
      WHEN v_not_executed_busy AND NOT v_retryable THEN 'rejected'
      WHEN v_retryable OR v_domain_status IS NULL OR v_domain_status IN ('unknown','reconciliation-pending') THEN 'reconciliation-pending'
      ELSE 'rejected' END,
    'reason', CASE WHEN v_retryable THEN 'domain-apply-retryable'
      WHEN v_domain_status='domain-apply-error' OR v_not_executed_busy THEN 'domain-apply-terminal'
      WHEN v_domain_status='reconciliation-pending' THEN 'domain-apply-result-unverified' ELSE NULL END,
    'operationId', v_operation_id,
    'commandStatus', v_command_status,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'commandIdentity', v_command_identity,
    'commandDigest', v_command_digest,
    'commandIdentitySource', v_identity_source,
    'domainApplyStatus', COALESCE(v_domain_status, 'missing'),
    'domainApplyResult', v_domain_result,
    'domainAttemptCount', COALESCE(v_attempt_count, 0),
    'domainAttemptHistory', COALESCE(v_attempt_history, '[]'::jsonb),
    'domainRetryable', COALESCE(v_retryable, false),
    'domainRetryLimit', 8,
    'appliedToDomainTables', v_command_identity IS NOT NULL AND v_command_digest IS NOT NULL
      AND v_domain_status IN ('applied', 'idempotent-replay')
  );
END;
$$;
ALTER FUNCTION public.sync_get_offline_command_status(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_get_offline_command_status(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_get_offline_command_status(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_get_offline_command_status(jsonb) TO "service_role";

-- Tested sync_apply_offline_command source postimage (blank-line whitespace normalized on emission); body MD5 d82b8c21348a4b2a9d63e58c657a6afa.
CREATE OR REPLACE FUNCTION public.sync_apply_offline_command(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_operation_id UUID;
  v_entity_id UUID;
  v_operation_text TEXT := NULLIF(COALESCE(payload->>'operationId', payload->>'operation_id'), '');
  v_entity_type TEXT := NULLIF(payload->>'entityType', '');
  v_entity_id_text TEXT := NULLIF(payload->>'entityId', '');
  v_command TEXT := NULLIF(payload->>'command', '');
  v_installation_id TEXT := NULLIF(COALESCE(payload->>'installationId', payload->>'installation_id'), '');
  v_device_id TEXT := NULLIF(payload->>'deviceId', '');
  v_clock JSONB := COALESCE(payload->'logicalClock', '{}'::jsonb);
  v_physical_ms BIGINT;
  v_logical BIGINT;
  v_existing public.sync_command_log%ROWTYPE;
  v_capabilities JSONB;
  v_capability_enabled BOOLEAN := false;
  v_reason TEXT;
  v_supported_command BOOLEAN := false;
  v_command_identity JSONB;
  v_command_digest TEXT;
  v_existing_identity JSONB;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'auth_required');
  END IF;

  IF jsonb_typeof(payload) <> 'object' OR v_operation_text IS NULL THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;

  BEGIN
    v_operation_id := v_operation_text::UUID;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-operation-id');
  END;

  IF v_entity_type IS NULL OR v_entity_id_text IS NULL OR v_command IS NULL
     OR v_installation_id IS NULL OR v_device_id IS NULL
     OR jsonb_typeof(v_clock) IS DISTINCT FROM 'object'
     OR jsonb_typeof(payload->'normalizedResultPatch') IS DISTINCT FROM 'object'
     OR jsonb_typeof(COALESCE(payload->'dependencyOperationIds', '[]'::jsonb)) IS DISTINCT FROM 'array'
     THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-command-envelope');
  END IF;

  IF payload ? 'fieldVersions' AND jsonb_typeof(payload->'fieldVersions') IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-field-versions');
  END IF;

  IF jsonb_typeof(v_clock->'physicalMs') IS DISTINCT FROM 'number'
     OR jsonb_typeof(v_clock->'logical') IS DISTINCT FROM 'number'
     OR (payload ? 'baseVersion' AND NULLIF(payload->>'baseVersion', '') IS NOT NULL
       AND NULLIF(payload->>'baseVersion', '') !~ '^-?[0-9]+$')
     OR (payload ? 'fieldVersions' AND EXISTS (
       SELECT 1 FROM jsonb_each(payload->'fieldVersions') AS field_entry
       WHERE jsonb_typeof(field_entry.value) IS DISTINCT FROM 'object'
          OR jsonb_typeof(field_entry.value->'physicalMs') IS DISTINCT FROM 'number'
          OR jsonb_typeof(field_entry.value->'logical') IS DISTINCT FROM 'number'
          OR jsonb_typeof(field_entry.value->'deviceId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(field_entry.value->'operationId') IS DISTINCT FROM 'string'
     )) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;

  IF v_entity_type NOT IN ('task', 'project', 'connection', 'black_box_entry', 'preference', 'focus_session', 'routine_task', 'routine_completion')
     OR split_part(v_command, '.', 1) <> v_entity_type THEN
    v_reason := 'unsupported-command-entity';
  ELSE
    v_supported_command := CASE v_entity_type
      WHEN 'project' THEN v_command IN ('project.create', 'project.update', 'project.delete', 'project.restore')
      WHEN 'task' THEN v_command IN (
        'task.create', 'task.update', 'task.delete', 'task.permanently_delete', 'task.restore',
        'task.move', 'task.reorder', 'task.detach', 'task.assign', 'task.tags.update',
        'task.parking_meta.update', 'task.attention_items.update', 'task.todo.update'
      )
      WHEN 'connection' THEN v_command IN ('connection.create', 'connection.update', 'connection.restore', 'connection.reorder')
      WHEN 'black_box_entry' THEN v_command IN ('black_box_entry.create', 'black_box_entry.update')
      WHEN 'preference' THEN v_command IN ('preference.create', 'preference.update')
      WHEN 'focus_session' THEN v_command IN ('focus_session.create', 'focus_session.update')
      WHEN 'routine_task' THEN v_command IN ('routine_task.create', 'routine_task.update')
      WHEN 'routine_completion' THEN v_command = 'routine_completion.create'
      ELSE false
    END;

    IF NOT v_supported_command THEN
      v_reason := 'unsupported-domain-command';
    ELSIF jsonb_typeof(payload->'fieldVersions') IS NOT NULL
          AND jsonb_typeof(payload->'fieldVersions') <> 'object' THEN
      v_reason := 'invalid-field-versions';
    END IF;
  END IF;

  BEGIN
    v_entity_id := v_entity_id_text::UUID;
    v_physical_ms := (v_clock->>'physicalMs')::BIGINT;
    v_logical := (v_clock->>'logical')::BIGINT;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-identity-or-logical-clock');
  END;

  IF v_physical_ms < 0 OR v_logical < 0 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid-logical-clock');
  END IF;

  SELECT capabilities
    INTO v_capabilities
    FROM public.sync_protocol_state
    WHERE scope = 'global';
  v_capability_enabled := COALESCE(v_capabilities, '[]'::jsonb) @> '["command-envelope-v1"]'::jsonb;

  IF NOT v_capability_enabled THEN
    v_reason := COALESCE(v_reason, 'command-capability-disabled');
  END IF;

  IF v_reason IS NOT NULL THEN
    PERFORM public.record_sync_write_quarantine(
      v_operation_id,
      v_user,
      COALESCE(v_entity_type, 'offline-command'),
      v_entity_id,
      NULL,
      NULL,
      v_reason,
      payload
    );
    RETURN jsonb_build_object('status', 'quarantined', 'reason', v_reason, 'operationId', v_operation_id);
  END IF;

  IF payload->>'ownerUserId' IS DISTINCT FROM v_user::TEXT THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'command-owner-mismatch');
  END IF;
  v_command_identity := public.sync_offline_command_identity(payload, v_user);
  v_command_digest := encode(extensions.digest(v_command_identity::TEXT, 'sha256'), 'hex');

  -- Serialize retries and new commands for the same owner/entity before projection.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_user::TEXT || ':' || v_entity_type || ':' || v_entity_id::TEXT, 401201));

  SELECT * INTO v_existing
    FROM public.sync_command_log
    WHERE operation_id = v_operation_id FOR UPDATE;
  IF FOUND THEN
    IF v_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
    END IF;
    IF v_existing.command_digest IS NULL THEN
      RETURN public.sync_retry_offline_command_domain(v_operation_id, v_command_identity, v_command_digest);
    END IF;
    v_existing_identity := public.sync_offline_command_identity(v_existing.envelope, v_existing.user_id);
    IF v_existing_identity IS DISTINCT FROM v_command_identity
       OR v_existing.command_digest IS DISTINCT FROM v_command_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_id_command_mismatch', 'operationId', v_operation_id);
    END IF;
    RETURN public.sync_retry_offline_command_domain(v_operation_id, v_command_identity, v_command_digest);
  END IF;

  INSERT INTO public.sync_command_log (
    operation_id, user_id, installation_id, device_id, entity_type, entity_id,
    command, logical_clock_physical_ms, logical_clock_logical, base_version,
    base_updated_at, dependency_operation_ids, intent, normalized_result_patch,
    field_versions, envelope, status, command_digest
  ) VALUES (
    v_operation_id,
    v_user,
    v_installation_id,
    v_device_id,
    v_entity_type,
    v_entity_id,
    v_command,
    v_physical_ms,
    v_logical,
    NULLIF(payload->>'baseVersion', '')::BIGINT,
    NULLIF(COALESCE(payload->>'baseUpdatedAt', payload->>'base_updated_at'), ''),
    COALESCE(payload->'dependencyOperationIds', '[]'::jsonb),
    COALESCE(payload->'intent', '{}'::jsonb),
    payload->'normalizedResultPatch',
    COALESCE(payload->'fieldVersions', '{}'::jsonb),
    payload,
    'accepted-shadow',
    v_command_digest
  );

  RETURN jsonb_build_object(
    'status', 'accepted-shadow',
    'operationId', v_operation_id,
    'entityType', v_entity_type,
    'entityId', v_entity_id,
    'commandIdentity', v_command_identity,
    'commandDigest', v_command_digest,
    'appliedToDomainTables', false,
    'projectionApplied', COALESCE(v_capabilities, '[]'::jsonb) @> '["field-lww-v1"]'::jsonb
  );
EXCEPTION WHEN unique_violation THEN
  SELECT * INTO v_existing
    FROM public.sync_command_log
    WHERE operation_id = v_operation_id FOR UPDATE;
  IF FOUND AND v_existing.user_id = v_user THEN
    IF v_existing.command_digest IS NULL THEN
      RETURN public.sync_retry_offline_command_domain(v_operation_id, v_command_identity, v_command_digest);
    END IF;
    v_existing_identity := public.sync_offline_command_identity(v_existing.envelope, v_existing.user_id);
    IF v_existing_identity IS DISTINCT FROM v_command_identity
       OR v_existing.command_digest IS DISTINCT FROM v_command_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_id_command_mismatch', 'operationId', v_operation_id);
    END IF;
    RETURN public.sync_retry_offline_command_domain(v_operation_id, v_command_identity, v_command_digest);
  END IF;
  RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id_owned_by_other_user');
END;
$$;
ALTER FUNCTION public.sync_apply_offline_command(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_apply_offline_command(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_offline_command(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_apply_offline_command(jsonb) TO "service_role";

-- Tested sync_upsert_project source postimage (blank-line whitespace normalized on emission); body MD5 667e26deabfc294a6b2a9bd891c6db37.
CREATE OR REPLACE FUNCTION public.sync_upsert_project(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_project__unguarded_20260628(payload);
END;
$$;
ALTER FUNCTION public.sync_upsert_project(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_project(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_project(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_project(jsonb) TO "service_role";

-- Tested sync_upsert_connection source postimage (blank-line whitespace normalized on emission); body MD5 d60e468523b33219ba0aa44dfd747864.
CREATE OR REPLACE FUNCTION public.sync_upsert_connection(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_connection__unguarded_20260628(payload);
END;
$$;
ALTER FUNCTION public.sync_upsert_connection(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_connection(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_connection(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_connection(jsonb) TO "service_role";

-- Tested sync_upsert_blackbox_entry source postimage (blank-line whitespace normalized on emission); body MD5 94afbe8c80d4f5b5753273ae7862a4a7.
CREATE OR REPLACE FUNCTION public.sync_upsert_blackbox_entry(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_upsert_blackbox_entry__unguarded_20260628(payload);
END;
$$;
ALTER FUNCTION public.sync_upsert_blackbox_entry(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_blackbox_entry(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_blackbox_entry(jsonb) TO "service_role";

-- Tested sync_delete_tasks source postimage (blank-line whitespace normalized on emission); body MD5 01270f038a379eda67b11a20412de688.
CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
  v_max_task_ids CONSTANT INTEGER := 100;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;

  IF payload ? 'task_ids' AND jsonb_typeof(payload->'task_ids') <> 'array' THEN
    RAISE EXCEPTION 'sync_delete_tasks task_ids must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(COALESCE(payload->'task_ids', '[]'::JSONB)) > v_max_task_ids THEN
    RAISE EXCEPTION 'sync_delete_tasks accepts at most % task ids', v_max_task_ids
      USING ERRCODE = '22023';
  END IF;

  RETURN public.sync_delete_tasks__unguarded_20260628(payload);
END;
$$;
ALTER FUNCTION public.sync_delete_tasks(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_delete_tasks(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(jsonb) TO "service_role";

-- Tested sync_delete_project source postimage (blank-line whitespace normalized on emission); body MD5 24868117a3d97a0a99a27c4823714561.
CREATE OR REPLACE FUNCTION public.sync_delete_project(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_delete_project__unguarded_20260628(payload);
END;
$$;
ALTER FUNCTION public.sync_delete_project(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_delete_project(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_delete_project(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_delete_project(jsonb) TO "service_role";

-- Tested batch_upsert_tasks source postimage (blank-line whitespace normalized on emission); body MD5 435c8fcee635e006b135a4c461c983ba.
CREATE OR REPLACE FUNCTION public.batch_upsert_tasks(p_tasks jsonb[], p_project_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_count integer := 0;
  v_task jsonb;
  v_task_id uuid;
  v_user_id uuid;
  v_title text;
  v_content text;
  v_has_content boolean;
  v_has_attachments boolean;
  v_has_tags boolean;
  v_priority text;
  v_due_date timestamptz;
  v_completed_at timestamptz;
  v_has_attention_meta boolean;
  v_cognitive text;
  v_expected int;
  v_wait int;
  v_payload_updated timestamptz;
  v_existing_updated timestamptz;
  v_existing_stage int;
  v_existing_parent uuid;
  v_existing_deleted timestamptz;
  v_existing_exists boolean;
  v_is_stale boolean;
  v_skew_grace constant interval := interval '1 second';
  v_sync_mode text;
  v_write_intent text;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: not authenticated';
  END IF;

  SELECT value INTO v_sync_mode
  FROM public.data_safety_flags
  WHERE key = 'sync_mode';
  v_sync_mode := COALESCE(v_sync_mode, 'normal');

  IF v_sync_mode IN ('read_only', 'quarantine') THEN
    RAISE EXCEPTION 'sync_write_blocked: %', v_sync_mode;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.id = p_project_id
      AND p.owner_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'Unauthorized: not project owner';
  END IF;

  IF COALESCE(array_length(p_tasks, 1), 0) > 100 THEN
    RAISE EXCEPTION 'task batch too large (max 100)';
  END IF;

  FOREACH v_task IN ARRAY p_tasks
  LOOP
    v_title := v_task->>'title';
    v_content := v_task->>'content';
    v_has_content := v_task ? 'content';
    IF v_has_content AND jsonb_typeof(v_task->'content') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='task_content_type_invalid',
        DETAIL='Task content must be a JSON string when supplied; missing content preserves existing text.';
    END IF;
    v_has_attachments := v_task ? 'attachments';
    v_has_tags := v_task ? 'tags';
    v_has_attention_meta := (v_task ? 'attentionMeta') OR (v_task ? 'attention_meta');
    v_task_id := (v_task->>'id')::uuid;
    v_write_intent := COALESCE(
      NULLIF(v_task->>'write_intent', ''),
      NULLIF(v_task->>'writeIntent', ''),
      'task_full_upsert'
    );

    IF v_write_intent NOT IN ('task_full_upsert', 'task_text_update', 'task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN
      RAISE EXCEPTION 'Unsupported task write intent % for task %', v_write_intent, v_task->>'id';
    END IF;

    IF v_title IS NOT NULL AND length(v_title) > 10000 THEN
      RAISE EXCEPTION 'Title too long (max 10000 chars) for task %', v_task->>'id';
    END IF;
    IF v_content IS NOT NULL AND length(v_content) > 1000000 THEN
      RAISE EXCEPTION 'Content too long (max 1000000 chars) for task %', v_task->>'id';
    END IF;

    v_expected := NULLIF(COALESCE(v_task->>'expectedMinutes', v_task->>'expected_minutes'), '')::integer;
    v_wait := NULLIF(COALESCE(v_task->>'waitMinutes', v_task->>'wait_minutes'), '')::integer;
    v_cognitive := NULLIF(COALESCE(v_task->>'cognitiveLoad', v_task->>'cognitive_load'), '');
    v_priority := NULLIF(v_task->>'priority', '');
    v_due_date := NULLIF(COALESCE(v_task->>'dueDate', v_task->>'due_date'), '')::timestamptz;
    v_completed_at := NULLIF(COALESCE(v_task->>'completedAt', v_task->>'completed_at'), '')::timestamptz;

    IF v_expected IS NOT NULL AND (v_expected <= 0 OR v_expected > 14400) THEN
      RAISE EXCEPTION 'expected_minutes out of range (1-14400) for task %', v_task->>'id';
    END IF;
    IF v_wait IS NOT NULL AND (v_wait <= 0 OR v_wait > 14400) THEN
      RAISE EXCEPTION 'wait_minutes out of range (1-14400) for task %', v_task->>'id';
    END IF;
    IF v_cognitive IS NOT NULL AND v_cognitive NOT IN ('low', 'high') THEN
      RAISE EXCEPTION 'cognitive_load must be low or high for task %', v_task->>'id';
    END IF;

    v_payload_updated := NULLIF(v_task->>'updated_at', '')::timestamptz;
    IF v_payload_updated IS NULL THEN
      v_payload_updated := NULLIF(v_task->>'updatedAt', '')::timestamptz;
    END IF;

    v_existing_exists := FALSE;
    SELECT TRUE, t.updated_at, t.stage, t.parent_id, t.deleted_at
      INTO v_existing_exists, v_existing_updated, v_existing_stage, v_existing_parent, v_existing_deleted
      FROM public.tasks t
      WHERE t.id = v_task_id
        AND t.project_id = p_project_id
      FOR UPDATE;

    v_is_stale := COALESCE(
      v_existing_exists
        AND v_payload_updated IS NOT NULL
        AND v_existing_updated IS NOT NULL
        AND v_existing_updated > v_payload_updated + v_skew_grace,
      FALSE
    );

    IF v_existing_exists AND v_payload_updated IS NULL THEN
      CONTINUE;
    END IF;

    IF v_is_stale THEN
      CONTINUE;
    END IF;

    INSERT INTO public.tasks AS existing (
      id, project_id, title, content, stage, parent_id,
      "order", rank, status, x, y, short_id, deleted_at,
      attachments, tags, priority, due_date, completed_at,
      expected_minutes, cognitive_load, wait_minutes, parking_meta, attention_meta
    )
    VALUES (
      v_task_id,
      p_project_id,
      v_title,
      CASE WHEN v_has_content THEN v_content ELSE '' END,
      NULLIF(v_task->>'stage', '')::integer,
      NULLIF(COALESCE(v_task->>'parentId', v_task->>'parent_id'), '')::uuid,
      COALESCE((v_task->>'order')::integer, 0),
      COALESCE((v_task->>'rank')::numeric, 10000),
      COALESCE(v_task->>'status', 'active'),
      COALESCE((v_task->>'x')::numeric, 0),
      COALESCE((v_task->>'y')::numeric, 0),
      COALESCE(v_task->>'shortId', v_task->>'short_id'),
      NULLIF(COALESCE(v_task->>'deletedAt', v_task->>'deleted_at'), '')::timestamptz,
      CASE WHEN v_has_attachments THEN COALESCE(v_task->'attachments', '[]'::jsonb) ELSE '[]'::jsonb END,
      CASE WHEN v_has_tags THEN COALESCE(v_task->'tags', '[]'::jsonb) ELSE '[]'::jsonb END,
      v_priority,
      v_due_date,
      v_completed_at,
      v_expected,
      v_cognitive,
      v_wait,
      COALESCE(v_task->'parkingMeta', v_task->'parking_meta'),
      COALESCE(v_task->'attentionMeta', v_task->'attention_meta')
    )
    ON CONFLICT (id) DO UPDATE SET
      title = CASE WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.title ELSE EXCLUDED.title END,
      content = CASE
        WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.content
        WHEN v_has_content THEN EXCLUDED.content
        ELSE existing.content
      END,
      stage = CASE WHEN v_write_intent IN ('task_text_update', 'task_soft_delete', 'task_attachment_update') THEN existing.stage ELSE EXCLUDED.stage END,
      parent_id = CASE WHEN v_write_intent IN ('task_text_update', 'task_soft_delete', 'task_attachment_update') THEN existing.parent_id ELSE EXCLUDED.parent_id END,
      deleted_at = CASE
        WHEN v_write_intent = 'task_soft_delete' THEN EXCLUDED.deleted_at
        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.deleted_at
        ELSE EXCLUDED.deleted_at
      END,
      "order" = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing."order" ELSE EXCLUDED."order" END,
      rank = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.rank ELSE EXCLUDED.rank END,
      status = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.status ELSE EXCLUDED.status END,
      x = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.x ELSE EXCLUDED.x END,
      y = CASE WHEN v_write_intent IN ('task_text_update', 'task_attachment_update') THEN existing.y ELSE EXCLUDED.y END,
      short_id = CASE WHEN v_write_intent = 'task_attachment_update' THEN existing.short_id ELSE EXCLUDED.short_id END,
      attachments = CASE
        WHEN NOT v_has_attachments THEN existing.attachments
        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_soft_delete') THEN existing.attachments
        ELSE EXCLUDED.attachments
      END,
      tags = CASE
        WHEN NOT v_has_tags THEN existing.tags
        WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.tags
        ELSE EXCLUDED.tags
      END,
      priority = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.priority ELSE EXCLUDED.priority END,
      due_date = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.due_date ELSE EXCLUDED.due_date END,
      completed_at = CASE WHEN v_write_intent IN ('task_text_update', 'task_structure_update', 'task_attachment_update') THEN existing.completed_at ELSE EXCLUDED.completed_at END,
      expected_minutes = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.expected_minutes ELSE EXCLUDED.expected_minutes END,
      cognitive_load = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.cognitive_load ELSE EXCLUDED.cognitive_load END,
      wait_minutes = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.wait_minutes ELSE EXCLUDED.wait_minutes END,
      parking_meta = CASE WHEN v_write_intent IN ('task_structure_update', 'task_attachment_update') THEN existing.parking_meta ELSE EXCLUDED.parking_meta END,
      attention_meta = CASE
        WHEN NOT v_has_attention_meta THEN existing.attention_meta
        WHEN v_write_intent IN ('task_structure_update', 'task_soft_delete', 'task_attachment_update') THEN existing.attention_meta
        ELSE EXCLUDED.attention_meta
      END,
      updated_at = now()
    WHERE existing.project_id = p_project_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Task project mismatch';
    END IF;

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;
ALTER FUNCTION public.batch_upsert_tasks(jsonb[],uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.batch_upsert_tasks(jsonb[],uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_upsert_task__unguarded_20260628 source postimage (blank-line whitespace normalized on emission); body MD5 a663e46d0e8fe0e3133b192c8e63ac0f.
CREATE OR REPLACE FUNCTION public.sync_upsert_task__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_local_updated TIMESTAMPTZ := public.sync_extract_local_updated(payload, 'task');
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_task JSONB := payload->'task';
  v_task_id UUID := (v_task->>'id')::UUID;
  v_project_id UUID := (v_task->>'project_id')::UUID;
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_payload_digest TEXT := encode(extensions.digest(payload::TEXT, 'sha256'), 'hex');
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_project_id UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_stage INTEGER;
  v_existing_parent UUID;
  v_existing_content TEXT;
  v_existing_title TEXT;
  v_existing_deleted TIMESTAMPTZ;
  v_existing_attention_meta JSONB;
  v_payload_stage INTEGER;
  v_payload_parent UUID;
  v_payload_deleted TIMESTAMPTZ;
  v_task_for_write JSONB;
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
  v_sync_mode TEXT;
  v_quarantine_id BIGINT;
  v_origin_unverified BOOLEAN := true;
  v_changed_fields JSONB := '[]'::jsonb;
  v_audit_id BIGINT;
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL OR v_task_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_task'), hashtext(v_task_id::TEXT));

  SELECT user_id, payload_digest, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    IF v_log_existing.payload_digest IS NOT NULL
      AND v_log_existing.payload_digest IS DISTINCT FROM v_payload_digest
    THEN
      RETURN jsonb_build_object(
        'status', 'unauthorized',
        'reason', 'operation_id_payload_mismatch',
        'operation_id', v_op_id,
        'existing_payload_digest', v_log_existing.payload_digest,
        'payload_digest', v_payload_digest
      );
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'decision', 'rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'client-version-rejected',
      v_result->>'reason', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT COALESCE(value, 'normal') INTO v_sync_mode
    FROM public.data_safety_flags
    WHERE key = 'sync_mode';
  v_sync_mode := COALESCE(v_sync_mode, 'normal');

  SELECT NOT EXISTS (
    SELECT 1
    FROM public.sync_trusted_client_deployments d
    WHERE d.client_git_sha = v_client_git
      AND d.deployment_epoch = v_client_epoch
      AND (d.deployment_target IS NULL OR d.deployment_target = v_deployment_target)
      AND d.retired_at IS NULL
  ) INTO v_origin_unverified;

  v_origin_unverified := v_origin_unverified
    OR v_client_git IS NULL OR btrim(v_client_git) = ''
    OR v_client_origin IS NULL OR btrim(v_client_origin) = '';

  SELECT p.owner_id INTO v_existing_owner FROM public.projects p
    WHERE p.id = v_project_id AND p.deleted_at IS NULL
    FOR SHARE NOWAIT;
  IF v_existing_owner IS DISTINCT FROM v_user THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'decision', 'rejected', 'reason', 'project_not_owned');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'unauthorized',
      'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  SELECT t.project_id, p.owner_id, t.updated_at, t.stage, t.parent_id, t.content, t.title, t.deleted_at,
    t.attention_meta
    INTO v_existing_project_id, v_existing_owner, v_existing_updated, v_existing_stage,
      v_existing_parent, v_existing_content, v_existing_title, v_existing_deleted,
      v_existing_attention_meta
    FROM public.tasks t
    JOIN public.projects p ON p.id = t.project_id
    WHERE t.id = v_task_id
    FOR UPDATE OF t;

  IF v_existing_project_id IS NOT NULL
    AND (v_existing_project_id <> v_project_id OR v_existing_owner IS DISTINCT FROM v_user)
  THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'decision', 'rejected', 'reason', 'task_not_owned');
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'unauthorized',
      'task_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);
    RETURN v_result;
  END IF;

  v_payload_stage := NULLIF(v_task->>'stage', '')::INTEGER;
  v_payload_parent := NULLIF(COALESCE(v_task->>'parentId', v_task->>'parent_id'), '')::UUID;
  v_payload_deleted := NULLIF(COALESCE(v_task->>'deletedAt', v_task->>'deleted_at'), '')::TIMESTAMPTZ;

  v_task_for_write := v_task;
  -- The helper already validated sync_extract_local_updated, which may come
  -- from base_updated_at. Carry that exact baseline into the batch boundary.
  IF v_local_updated IS NOT NULL
    AND NOT (v_task_for_write ? 'updated_at')
    AND NOT (v_task_for_write ? 'updatedAt')
  THEN
    v_task_for_write := jsonb_set(v_task_for_write, '{updated_at}', to_jsonb(v_local_updated::TEXT), true);
  END IF;

  v_changed_fields := public.sync_task_changed_fields(v_task_id, v_task);
  IF v_changed_fields IS NULL THEN
    v_changed_fields := jsonb_build_array('insert');
  END IF;

  IF v_existing_project_id IS NOT NULL AND v_local_updated IS NULL THEN
    IF v_sync_mode = 'quarantine' THEN
      v_quarantine_id := public.record_sync_write_quarantine(
        v_op_id, v_user, 'task', v_task_id, v_client_git, v_client_origin, 'missing_task_timestamp', payload
      );
    END IF;

    v_result := jsonb_build_object(
      'status', CASE WHEN v_quarantine_id IS NULL THEN 'remote-newer' ELSE 'quarantined' END,
      'decision', CASE WHEN v_quarantine_id IS NULL THEN 'rejected' ELSE 'quarantined' END,
      'reason', 'missing_task_timestamp',
      'quarantine_id', v_quarantine_id,
      'remote_updated_at', v_existing_updated,
      'changed_fields', v_changed_fields
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, CASE WHEN v_quarantine_id IS NULL THEN 'remote-newer' ELSE 'quarantined' END,
      'missing_task_timestamp', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);

    RETURN v_result;
  END IF;

  IF v_sync_mode = 'read_only' THEN
    v_result := jsonb_build_object(
      'status', 'remote-newer',
      'decision', 'rejected',
      'reason', 'sync_read_only',
      'remote_updated_at', v_existing_updated,
      'changed_fields', v_changed_fields
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'remote-newer',
      'sync_read_only', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);

    RETURN v_result;
  END IF;

  IF v_sync_mode = 'quarantine' THEN
    v_quarantine_id := public.record_sync_write_quarantine(
      v_op_id, v_user, 'task', v_task_id, v_client_git, v_client_origin, 'sync_quarantine', payload
    );
    v_result := jsonb_build_object(
      'status', 'quarantined',
      'decision', 'quarantined',
      'reason', 'sync_quarantine',
      'quarantine_id', v_quarantine_id,
      'changed_fields', v_changed_fields
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'quarantined',
      'sync_quarantine', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);

    RETURN v_result;
  END IF;

  IF v_existing_project_id IS NOT NULL
    AND v_local_updated IS NOT NULL
    AND v_existing_updated IS NOT NULL
    AND v_existing_updated > v_local_updated + v_skew_grace
  THEN
    v_result := jsonb_build_object(
      'status', 'remote-newer',
      'decision', 'rejected',
      'reason', 'stale_task_payload',
      'remote_updated_at', v_existing_updated,
      'changed_fields', v_changed_fields
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
      payload_digest, result_payload)
    VALUES (v_op_id, v_user, 'task', v_task_id, 'remote-newer',
      'stale_task_payload', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_payload_digest, v_result);

    RETURN v_result;
  END IF;

  -- Preserve owner/protocol/LWW decisions above; malformed new writes remain unacknowledged.
  IF (v_task ? 'content') AND jsonb_typeof(v_task->'content') IS DISTINCT FROM 'string' THEN
    RETURN jsonb_build_object(
      'status','reconciliation-pending','reason','task_content_type_invalid',
      'decision','preserve-local-operation','reconciliation_required',true,
      'operation_id',v_op_id,'task_id',v_task_id,
      'payload_digest',v_payload_digest,
      'replay_payload_digest',public.sync_rpc_replay_payload_digest(payload)
    );
  END IF;

  PERFORM set_config('app.operation_id', v_op_id::TEXT, true);
  PERFORM set_config('app.client_git_sha', COALESCE(v_client_git, ''), true);
  PERFORM set_config('app.client_origin', COALESCE(v_client_origin, ''), true);
  PERFORM set_config('app.deployment_epoch', v_client_epoch::TEXT, true);
  PERFORM set_config('app.payload_digest', v_payload_digest, true);
  PERFORM set_config('app.origin_unverified', v_origin_unverified::TEXT, true);

  PERFORM public.batch_upsert_tasks(ARRAY[v_task_for_write], v_project_id);
  SELECT t.updated_at INTO v_written_updated FROM public.tasks t WHERE t.id = v_task_id;
  SELECT a.id INTO v_audit_id
  FROM public.task_change_audit a
  WHERE a.operation_id = v_op_id
    AND a.task_id = v_task_id
  ORDER BY a.id DESC
  LIMIT 1;

  v_result := jsonb_build_object(
    'status', 'applied',
    'decision', 'applied',
    'reason', CASE
      WHEN v_sync_mode = 'audit_only' THEN 'audit_only'
      WHEN v_existing_project_id IS NULL THEN 'insert'
      ELSE 'fresh-local-update'
    END,
    'operation_id', v_op_id,
    'task_id', v_task_id,
    'updated_at', v_written_updated,
    'changed_fields', v_changed_fields,
    'audit_id', v_audit_id,
    'origin_unverified', v_origin_unverified
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin,
    payload_digest, result_payload)
  VALUES (v_op_id, v_user, 'task', v_task_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
    v_payload_digest, v_result);

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_upsert_task__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_task__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_delete_tasks__unguarded_20260628 source postimage (blank-line whitespace normalized on emission); body MD5 a4709f70276ceab3d954e656a552bc12.
CREATE OR REPLACE FUNCTION public.sync_delete_tasks__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_project_id UUID := (payload->>'project_id')::UUID;
  v_delete_mode TEXT := COALESCE(NULLIF(payload->>'delete_mode', ''), 'purge');
  v_task_ids UUID[];
  v_base_map JSONB := payload->'base_updated_at_map';
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_owner_id UUID;
  v_log_existing RECORD;
  v_result JSONB;
  v_deleted_count INTEGER;
  v_attachment_paths TEXT[];
  v_task_id UUID;
  v_existing_updated TIMESTAMPTZ;
  v_base_str TEXT;
  v_base_ts TIMESTAMPTZ;
  v_kept UUID[] := ARRAY[]::UUID[];
  v_skipped UUID[] := ARRAY[]::UUID[];
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
BEGIN
  SELECT COALESCE(array_agg(task_id::UUID), ARRAY[]::UUID[])
    INTO v_task_ids
    FROM jsonb_array_elements_text(COALESCE(payload->'task_ids', '[]'::JSONB)) AS t(task_id);

  IF v_user IS NULL OR v_op_id IS NULL OR v_project_id IS NULL OR array_length(v_task_ids, 1) IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  IF v_delete_mode NOT IN ('soft', 'purge') THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'invalid delete_mode');
  END IF;

  SELECT * INTO v_log_existing FROM public.sync_operation_log WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'task-delete', v_project_id, 'client-version-rejected',
      CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'client-version-rejected',
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
  END IF;

  SELECT owner_id INTO v_owner_id
    FROM public.projects
    WHERE id = v_project_id
      AND owner_id = v_user
      AND deleted_at IS NULL
    FOR SHARE NOWAIT;

  IF v_owner_id IS NULL THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'task-delete', v_project_id, 'unauthorized',
      'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
  END IF;

  -- 当 payload 携带 base_updated_at_map 时，对每个 task 做 stale 判定，剔除"已被远端更新"的 task

  IF v_base_map IS NULL OR jsonb_typeof(v_base_map) IS DISTINCT FROM 'object' THEN
    v_skipped := v_task_ids;
  ELSE
    FOREACH v_task_id IN ARRAY v_task_ids
    LOOP
      SELECT t.updated_at
        INTO v_existing_updated
        FROM public.tasks t
        WHERE t.id = v_task_id
          AND t.project_id = v_project_id
        FOR UPDATE;

      v_base_str := v_base_map->>(v_task_id::TEXT);
      BEGIN
        v_base_ts := NULLIF(v_base_str, '')::TIMESTAMPTZ;
      EXCEPTION WHEN OTHERS THEN
        v_base_ts := NULL;
      END;

      IF v_base_ts IS NULL
        OR NOT isfinite(v_base_ts)
        OR (
          v_existing_updated IS NOT NULL
          AND v_existing_updated > v_base_ts + v_skew_grace
        )
      THEN
        v_skipped := array_append(v_skipped, v_task_id);
      ELSE
        v_kept := array_append(v_kept, v_task_id);
      END IF;
    END LOOP;
  END IF;
  v_task_ids := v_kept;

  -- 全部被剔除：返回 applied + skipped_ids，客户端据此重排队（不阻塞其他 task）
  IF array_length(v_task_ids, 1) IS NULL THEN
    v_result := jsonb_build_object(
      'status', 'applied',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'delete_mode', v_delete_mode,
      'deleted_count', 0,
      'attachment_paths', '[]'::JSONB,
      'skipped_ids', COALESCE(to_jsonb(v_skipped), '[]'::JSONB)
    );

    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
    VALUES (v_op_id, v_user, 'task-delete', v_project_id, 'applied',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

    RETURN v_result;
  END IF;

  IF v_delete_mode = 'soft' THEN
    -- The public wrapper already bounds 100 IDs; owner, active-project and
    -- per-task finite baselines above have locked and filtered this exact set.
    -- Keep rows/content/IDs restorable and let the existing triggers cascade.
    UPDATE public.tasks AS t SET deleted_at=now()
      WHERE t.id=ANY(v_task_ids) AND t.project_id=v_project_id AND t.deleted_at IS NULL;
    GET DIAGNOSTICS v_deleted_count=ROW_COUNT;
    v_attachment_paths := ARRAY[]::TEXT[];
  ELSE
    SELECT purged.purged_count, purged.attachment_paths
      INTO v_deleted_count, v_attachment_paths
      FROM public.purge_tasks_v3(v_project_id, v_task_ids) AS purged;
  END IF;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'project_id', v_project_id,
    'delete_mode', v_delete_mode,
    'deleted_count', COALESCE(v_deleted_count, 0),
    'attachment_paths', COALESCE(to_jsonb(v_attachment_paths), '[]'::JSONB),
    'skipped_ids', COALESCE(to_jsonb(v_skipped), '[]'::JSONB)
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
  VALUES (v_op_id, v_user, 'task-delete', v_project_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_delete_tasks__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_delete_tasks__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_upsert_connection__unguarded_20260628 source postimage (blank-line whitespace normalized on emission); body MD5 fdcb737166c84f502f2a1f4c551bd8f2.
CREATE OR REPLACE FUNCTION public.sync_upsert_connection__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_local_updated TIMESTAMPTZ := public.sync_extract_local_updated(payload, 'connection');
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_conn JSONB := payload->'connection';
  v_local_deleted TIMESTAMPTZ := NULLIF(payload->'connection'->>'deleted_at', '')::TIMESTAMPTZ;
  v_conn_id UUID := (v_conn->>'id')::UUID;
  v_project_id UUID := (v_conn->>'project_id')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_local_freshness TIMESTAMPTZ;
  v_same_id_tombstone_deleted TIMESTAMPTZ;
  v_endpoint_tombstone_deleted TIMESTAMPTZ;
  v_existing_owner UUID;
  v_existing_project_id UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_source UUID;
  v_existing_target UUID;
  v_existing_deleted TIMESTAMPTZ;
  v_is_stale BOOLEAN;
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_conn_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_connection'), hashtext(v_conn_id::TEXT));

  SELECT user_id, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'client-version-rejected',
      CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'client-version-rejected',
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
  END IF;

  SELECT p.owner_id INTO v_existing_owner FROM public.projects p
    WHERE p.id = v_project_id AND p.deleted_at IS NULL
    FOR SHARE NOWAIT;
  IF v_existing_owner IS DISTINCT FROM v_user THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'unauthorized',
      'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.tasks source_task
    JOIN public.tasks target_task ON target_task.id = (v_conn->>'target_id')::UUID
    WHERE source_task.id = (v_conn->>'source_id')::UUID
      AND source_task.project_id = v_project_id
      AND target_task.project_id = v_project_id
      AND source_task.deleted_at IS NULL
      AND target_task.deleted_at IS NULL
  ) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'unauthorized',
      'connection_endpoint_not_in_project', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'connection_endpoint_not_in_project');
  END IF;

  v_local_freshness := GREATEST(
    COALESCE(v_local_updated, '-infinity'::TIMESTAMPTZ),
    COALESCE(v_local_deleted, '-infinity'::TIMESTAMPTZ)
  );

  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted
    FROM public.connection_tombstones ct
    WHERE ct.connection_id = v_conn_id
    LIMIT 1;

  IF v_same_id_tombstone_deleted IS NOT NULL THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'remote-newer',
      'connection_tombstone', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'remote-newer',
      'remote_updated_at', v_same_id_tombstone_deleted,
      'reason', 'connection_tombstone'
    );
  END IF;

  SELECT ct.deleted_at INTO v_endpoint_tombstone_deleted
    FROM public.connection_tombstones ct
    WHERE ct.project_id = v_project_id
      AND ct.source_id = (v_conn->>'source_id')::UUID
      AND ct.target_id = (v_conn->>'target_id')::UUID
    ORDER BY ct.deleted_at DESC
    LIMIT 1;

  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'remote-newer',
      'endpoint_tombstone', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'remote-newer',
      'remote_updated_at', v_endpoint_tombstone_deleted,
      'reason', 'endpoint_tombstone'
    );
  END IF;

  SELECT ct.deleted_at INTO v_endpoint_tombstone_deleted
    FROM public.connection_tombstones ct
    WHERE ct.project_id = v_project_id
      AND ct.source_id IS NULL
      AND ct.target_id IS NULL
    ORDER BY ct.deleted_at DESC
    LIMIT 1;

  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'remote-newer',
      'legacy_endpointless_tombstone', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'remote-newer',
      'remote_updated_at', v_endpoint_tombstone_deleted,
      'reason', 'legacy_endpointless_tombstone'
    );
  END IF;

  -- 抓取 existing 行（包括身份/状态字段），用于陈旧写判定
  SELECT c.project_id, p.owner_id, c.updated_at, c.source_id, c.target_id, c.deleted_at
    INTO v_existing_project_id, v_existing_owner, v_existing_updated, v_existing_source, v_existing_target, v_existing_deleted
    FROM public.connections c
    JOIN public.projects p ON p.id = c.project_id
    WHERE c.id = v_conn_id
    FOR UPDATE OF c;

  IF v_existing_project_id IS NOT NULL
    AND (v_existing_project_id <> v_project_id OR v_existing_owner IS DISTINCT FROM v_user)
  THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'connection', v_conn_id, 'unauthorized',
      'connection_owned_by_other_project', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'connection_owned_by_other_project');
  END IF;

  -- 陈旧写判定：payload.updated_at 比 existing.updated_at 早超过 1s（与 0512 对齐）
  v_is_stale := COALESCE(
    v_existing_updated IS NOT NULL
      AND v_local_updated IS NOT NULL
      AND v_existing_updated > v_local_updated + v_skew_grace,
    FALSE
  );

  IF v_is_stale THEN
    v_result := jsonb_build_object(
      'status', 'remote-newer',
      'operation_id', v_op_id,
      'connection_id', v_conn_id,
      'remote_updated_at', v_existing_updated,
      'reason', 'stale_connection_payload',
      'stale_payload', true
    );
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, reject_reason,
      protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'connection', v_conn_id, 'remote-newer', 'stale_connection_payload',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result
    );
    RETURN v_result;
  END IF;

  INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at)
  VALUES (
    v_conn_id,
    v_project_id,
    (v_conn->>'source_id')::UUID,
    (v_conn->>'target_id')::UUID,
    NULLIF(v_conn->>'title', ''),
    NULLIF(v_conn->>'description', ''),
    NULLIF(v_conn->>'deleted_at', '')::TIMESTAMPTZ,
    NOW()
  )
  ON CONFLICT (id) DO UPDATE
    -- 身份/删除态字段：陈旧 payload 不得洗白
    SET source_id = CASE WHEN v_is_stale THEN v_existing_source ELSE EXCLUDED.source_id END,
        target_id = CASE WHEN v_is_stale THEN v_existing_target ELSE EXCLUDED.target_id END,
        deleted_at = CASE WHEN v_is_stale THEN v_existing_deleted ELSE EXCLUDED.deleted_at END,
        -- 文本字段：LWW，影响有限可接受陈旧覆盖
        title = EXCLUDED.title,
        description = EXCLUDED.description,
        -- updated_at 始终 NOW()，保证 Lamport-clock 单调，便于下游 incremental pull 识别
        updated_at = NOW()
  RETURNING c.updated_at INTO v_written_updated;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'connection_id', v_conn_id,
    'updated_at', v_written_updated,
    'stale_payload', v_is_stale
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
  VALUES (v_op_id, v_user, 'connection', v_conn_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_upsert_connection__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_connection__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested prevent_connection_permanent_id_reuse source postimage (blank-line whitespace normalized on emission); body MD5 d0c70db0e3cfe140c9546c396ea57911.
CREATE OR REPLACE FUNCTION public.prevent_connection_permanent_id_reuse()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_previous_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_previous_id := OLD.id;
  END IF;
  -- Serialize against an existing row's in-flight DELETE before observing its
  -- tombstone. RC takes a fresh SPI snapshot after this statement; RR/Serializable
  -- must lock the old visible tuple and raise 40001 if it was deleted since the
  -- transaction snapshot. A pure BEFORE/AFTER tombstone SELECT cannot do that.
  -- NOWAIT avoids introducing a row-lock wait cycle with ID rewrites or graph
  -- cascades: a competing lock produces retryable 55P03 without a false ACK.
  PERFORM existing.id FROM public.connections existing
    WHERE existing.id = NEW.id
    FOR KEY SHARE NOWAIT;
  -- Global client UUID identity: do not filter by NEW.project_id or trust RLS.
  IF EXISTS (
    SELECT 1 FROM public.connection_tombstones ct
    WHERE ct.connection_id = NEW.id OR ct.connection_id = v_previous_id
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.prevent_connection_permanent_id_reuse() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_connection_permanent_id_reuse() FROM PUBLIC,anon,authenticated,service_role;

-- Tested record_connection_tombstone source postimage (blank-line whitespace normalized on emission); body MD5 db47ff893b78dbbfebe47238e293f4df.
CREATE OR REPLACE FUNCTION public.record_connection_tombstone()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
BEGIN
  -- A physical project cascade removes the parent before child DELETE triggers.
  -- Tombstones have a project FK and would be removed by the same cascade;
  -- skip only when the actual project row is gone, using definer visibility.
  -- Soft-deleted/hidden projects still exist and continue recording tombstones.
  IF NOT EXISTS (SELECT 1 FROM public.projects p WHERE p.id = OLD.project_id) THEN
    RETURN OLD;
  END IF;

  INSERT INTO public.connection_tombstones (
    connection_id,
    project_id,
    source_id,
    target_id,
    deleted_at,
    deleted_by
  )
  VALUES (
    OLD.id,
    OLD.project_id,
    OLD.source_id,
    OLD.target_id,
    now(),
    auth.uid()
  )
  ON CONFLICT (connection_id)
  DO UPDATE SET
    project_id = EXCLUDED.project_id,
    source_id = COALESCE(EXCLUDED.source_id, public.connection_tombstones.source_id),
    target_id = COALESCE(EXCLUDED.target_id, public.connection_tombstones.target_id),
    deleted_at = EXCLUDED.deleted_at,
    deleted_by = EXCLUDED.deleted_by;

  RETURN OLD;
END;
$$;
ALTER FUNCTION public.record_connection_tombstone() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_connection_tombstone() FROM PUBLIC,anon,authenticated,service_role;

-- Tested batch_get_tombstones source postimage (blank-line whitespace normalized on emission); body MD5 a3a2696028e9b5824ca36b3850c26ab5.
CREATE OR REPLACE FUNCTION public.batch_get_tombstones(p_project_ids uuid[])
 RETURNS json
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $$
DECLARE
  v_user_id UUID;
  v_result JSON;
  v_max_project_ids CONSTANT INTEGER := 100;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = 'P0001';
  END IF;

  IF cardinality(COALESCE(p_project_ids, ARRAY[]::UUID[])) > v_max_project_ids THEN
    RAISE EXCEPTION 'batch_get_tombstones accepts at most % project ids', v_max_project_ids
      USING ERRCODE = '22023';
  END IF;

  SELECT json_build_object(
    'task_tombstones',
    COALESCE(
      (SELECT json_agg(json_build_object(
        'project_id', tt.project_id,
        'task_id', tt.task_id,
        'deleted_at', tt.deleted_at
      ))
       FROM public.task_tombstones AS tt
       INNER JOIN public.projects AS p ON p.id = tt.project_id
       WHERE tt.project_id = ANY(p_project_ids)
         AND p.owner_id = v_user_id),
      '[]'::JSON
    ),
    'connection_tombstones',
    COALESCE(
      (SELECT json_agg(json_build_object(
        'project_id', ct.project_id,
        'connection_id', ct.connection_id
      ))
       FROM public.connection_tombstones AS ct
       INNER JOIN public.projects AS p ON p.id = ct.project_id
       WHERE ct.project_id = ANY(p_project_ids)
         AND p.owner_id = v_user_id),
      '[]'::JSON
    )
  ) INTO v_result;

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.batch_get_tombstones(uuid[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.batch_get_tombstones(uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.batch_get_tombstones(uuid[]) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.batch_get_tombstones(uuid[]) TO "service_role";

-- Tested archive_old_task_change_audit source postimage (blank-line whitespace normalized on emission); body MD5 c9e582e5b8242ba52a566095a5e23d13.
CREATE OR REPLACE FUNCTION public.archive_old_task_change_audit(p_retention interval DEFAULT '180 days'::interval)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_moved INTEGER := 0;
BEGIN
  IF p_retention IS NULL OR p_retention <= interval '0' THEN
    RAISE EXCEPTION 'p_retention must be a positive interval'
      USING ERRCODE = '22023';
  END IF;

  WITH candidates AS MATERIALIZED (
    SELECT audit.* FROM public.task_change_audit audit
    WHERE audit.changed_at < now()-p_retention
      AND NOT EXISTS (SELECT 1 FROM public.task_change_audit_archive existing
        WHERE existing.id=audit.id AND to_jsonb(existing) IS DISTINCT FROM to_jsonb(audit))
    ORDER BY audit.changed_at,audit.id LIMIT v_batch_size FOR UPDATE OF audit SKIP LOCKED
  ), archived AS (
    INSERT INTO public.task_change_audit_archive OVERRIDING SYSTEM VALUE
    SELECT * FROM candidates ON CONFLICT(id) DO NOTHING RETURNING id
  ), removed AS (
    DELETE FROM public.task_change_audit audit USING candidates
    WHERE audit.id=candidates.id AND (
      EXISTS(SELECT 1 FROM archived WHERE archived.id=candidates.id)
      OR EXISTS(SELECT 1 FROM public.task_change_audit_archive existing
        WHERE existing.id=candidates.id AND to_jsonb(existing)=to_jsonb(candidates)))
    RETURNING 1
  ) SELECT count(*)::integer INTO v_moved FROM removed;

  RETURN v_moved;
END;
$$;
ALTER FUNCTION public.archive_old_task_change_audit(interval) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.archive_old_task_change_audit(interval) FROM PUBLIC,anon,authenticated,service_role;

-- Tested cleanup_cron_job_run_details source postimage (blank-line whitespace normalized on emission); body MD5 f07470769da7d138e33bb5852a1bd6a3.
CREATE OR REPLACE FUNCTION public.cleanup_cron_job_run_details(p_max_age interval DEFAULT '7 days'::interval)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
DECLARE
  v_batch_size CONSTANT integer := 5000;
  v_deleted_count integer := 0;
BEGIN
  IF p_max_age IS NULL OR p_max_age <= interval '0' THEN
    RAISE EXCEPTION 'p_max_age must be a positive interval'
      USING ERRCODE = '22023';
  END IF;

  IF to_regclass('cron.job_run_details') IS NULL THEN
    RAISE NOTICE 'Skipping cron job_run_details cleanup; pg_cron job_run_details table is absent.';
    RETURN 0;
  END IF;

  EXECUTE $sql$
    WITH candidates AS (
      SELECT ctid
      FROM cron.job_run_details
      WHERE end_time < now() - $1
      ORDER BY end_time ASC, ctid
      LIMIT $2
      FOR UPDATE SKIP LOCKED
    ),
    deleted AS (
      DELETE FROM cron.job_run_details AS details
      USING candidates
      WHERE details.ctid = candidates.ctid
      RETURNING 1
    )
    SELECT count(*)::integer FROM deleted
  $sql$
  INTO v_deleted_count
  USING p_max_age, v_batch_size;

  RETURN v_deleted_count;
END;
$$;
ALTER FUNCTION public.cleanup_cron_job_run_details(interval) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cleanup_cron_job_run_details(interval) FROM PUBLIC,anon,authenticated,service_role;

-- Tested cleanup_personal_retention_artifacts source postimage (blank-line whitespace normalized on emission); body MD5 2c24610c57b7a5c88938a057a345bc5e.
CREATE OR REPLACE FUNCTION public.cleanup_personal_retention_artifacts()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 10000;
  v_focus_sessions_deleted INTEGER := 0;
  v_transcription_usage_deleted INTEGER := 0;
  v_task_tombstones_deleted INTEGER := 0;
  v_connection_tombstones_deleted INTEGER := 0;
BEGIN
  WITH expired_focus_sessions AS MATERIALIZED (
    SELECT sessions.ctid
    FROM public.focus_sessions AS sessions
    WHERE sessions.ended_at IS NOT NULL
      AND sessions.updated_at < now() - interval '30 days'
    ORDER BY sessions.updated_at
    FOR UPDATE OF sessions SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.focus_sessions AS sessions
    WHERE sessions.ctid IN (SELECT ctid FROM expired_focus_sessions)
    RETURNING 1
  )
  SELECT count(*) INTO v_focus_sessions_deleted FROM deleted;

  WITH expired_transcription_usage AS MATERIALIZED (
    SELECT usage.ctid
    FROM public.transcription_usage AS usage
    WHERE usage.created_at < now() - interval '90 days'
    ORDER BY usage.created_at
    FOR UPDATE OF usage SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.transcription_usage AS usage
    WHERE usage.ctid IN (SELECT ctid FROM expired_transcription_usage)
    RETURNING 1
  )
  SELECT count(*) INTO v_transcription_usage_deleted FROM deleted;

  WITH expired_task_tombstones AS MATERIALIZED (
    SELECT tombstones.ctid
    FROM public.task_tombstones AS tombstones
    WHERE tombstones.deleted_at < now() - interval '30 days'
    ORDER BY tombstones.deleted_at
    FOR UPDATE OF tombstones SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.task_tombstones AS tombstones
    WHERE tombstones.ctid IN (SELECT ctid FROM expired_task_tombstones)
    RETURNING 1
  )
  SELECT count(*) INTO v_task_tombstones_deleted FROM deleted;

  WITH expired_connection_tombstones AS MATERIALIZED (
    SELECT tombstones.ctid
    FROM public.connection_tombstones AS tombstones
    WHERE tombstones.deleted_at < now() - interval '30 days'
    ORDER BY tombstones.deleted_at
    FOR UPDATE OF tombstones SKIP LOCKED
    LIMIT v_batch_size
  ),
  deleted AS (
    DELETE FROM public.connection_tombstones AS tombstones
    WHERE tombstones.ctid IN (SELECT ctid FROM expired_connection_tombstones)
    RETURNING 1
  )
  SELECT count(*) INTO v_connection_tombstones_deleted FROM deleted;

  IF (
    v_focus_sessions_deleted
    + v_transcription_usage_deleted
    + v_task_tombstones_deleted
    + v_connection_tombstones_deleted
  ) > 0 THEN
    INSERT INTO public.cleanup_logs (type, details)
    VALUES (
      'personal_retention_cleanup',
      jsonb_build_object(
        'focus_sessions_deleted', v_focus_sessions_deleted,
        'transcription_usage_deleted', v_transcription_usage_deleted,
        'task_tombstones_deleted', v_task_tombstones_deleted,
        'connection_tombstones_deleted', v_connection_tombstones_deleted,
        'batch_limit', v_batch_size,
        'cleanup_time', now()
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'focus_sessions_deleted', v_focus_sessions_deleted,
    'transcription_usage_deleted', v_transcription_usage_deleted,
    'task_tombstones_deleted', v_task_tombstones_deleted,
    'connection_tombstones_deleted', v_connection_tombstones_deleted,
    'batch_limit', v_batch_size
  );
END;
$$;
ALTER FUNCTION public.cleanup_personal_retention_artifacts() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts() FROM PUBLIC,anon,authenticated,service_role;

-- Tested purge_expired_sync_write_quarantine source postimage (blank-line whitespace normalized on emission); body MD5 989e8cbe9d47d9f76c6df2e0e4c763ce.
CREATE OR REPLACE FUNCTION public.purge_expired_sync_write_quarantine()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted INTEGER := 0;
BEGIN
  WITH candidates AS MATERIALIZED (
    SELECT quarantine.id
    FROM public.sync_write_quarantine AS quarantine
    WHERE quarantine.expires_at < now()
      AND quarantine.reviewed_at IS NULL
    ORDER BY quarantine.expires_at ASC, quarantine.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF quarantine SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.sync_write_quarantine AS quarantine
    USING candidates
    WHERE quarantine.id = candidates.id
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$$;
ALTER FUNCTION public.purge_expired_sync_write_quarantine() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.purge_expired_sync_write_quarantine() FROM PUBLIC,anon,authenticated,service_role;

-- Tested update_updated_at_column source postimage (blank-line whitespace normalized on emission); body MD5 301a884953d37769916294bb60562e05.
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.update_updated_at_column() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.update_updated_at_column() FROM PUBLIC,anon,authenticated,service_role;

-- Tested trigger_set_updated_at source postimage (blank-line whitespace normalized on emission); body MD5 da5ac28a58c8b4bb30209bf0d3d7082c.
CREATE OR REPLACE FUNCTION public.trigger_set_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.trigger_set_updated_at() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trigger_set_updated_at() FROM PUBLIC,anon,authenticated,service_role;

-- Tested user_preferences_keep_latest_backup_proof source postimage (blank-line whitespace normalized on emission); body MD5 a0d5c2e50237238fb8eee02ad92fc905.
CREATE OR REPLACE FUNCTION public.user_preferences_keep_latest_backup_proof()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.last_backup_proof_at IS NOT NULL
     AND (
       NEW.last_backup_proof_at IS NULL
       OR NEW.last_backup_proof_at < OLD.last_backup_proof_at
     ) THEN
    NEW.last_backup_proof_at := OLD.last_backup_proof_at;
  END IF;

  RETURN NEW;
END;
$$;
ALTER FUNCTION public.user_preferences_keep_latest_backup_proof() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.user_preferences_keep_latest_backup_proof() FROM PUBLIC,anon,authenticated,service_role;

-- Tested prevent_tombstoned_connection_writes source postimage (blank-line whitespace normalized on emission); body MD5 c8b2dd2b3ab89057853a983611173aa2.
CREATE OR REPLACE FUNCTION public.prevent_tombstoned_connection_writes()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.connection_tombstones WHERE connection_id = NEW.id) THEN
    -- 静默忽略，防止旧客户端数据复活
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.prevent_tombstoned_connection_writes() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_tombstoned_connection_writes() FROM PUBLIC,anon,authenticated,service_role;

-- Tested check_version_increment source postimage (blank-line whitespace normalized on emission); body MD5 cee4985fbedb0dff7b938f6e96ef7a29.
CREATE OR REPLACE FUNCTION public.check_version_increment()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  -- 只在版本号存在且被修改时检查
  IF OLD.version IS NOT NULL AND NEW.version IS NOT NULL THEN
    -- 允许版本号增加或保持不变（用于冲突解决后的强制覆盖）
    -- 但不允许回退
    IF NEW.version < OLD.version THEN
      RAISE WARNING 'Version regression detected: % -> %, allowing update but logging', OLD.version, NEW.version;
      -- 注意：这里只是警告，不阻止更新，因为冲突解决可能需要这样做
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.check_version_increment() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.check_version_increment() FROM PUBLIC,anon,authenticated,service_role;

-- Tested validate_task_data source postimage (blank-line whitespace normalized on emission); body MD5 0afe5cfe0c8e7a4b51a5bf1236b043a5.
CREATE OR REPLACE FUNCTION public.validate_task_data()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  -- 规则 1: 拒绝将 title 和 content 同时置空
  IF (NEW.title IS NULL OR NEW.title = '') AND (NEW.content IS NULL OR NEW.content = '') THEN
    -- 例外：软删除的任务允许
    IF NEW.deleted_at IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Task must have either title or content (task_id: %)', NEW.id;
  END IF;

  -- 规则 2: stage 必须非负（如果有值）
  IF NEW.stage IS NOT NULL AND NEW.stage < 0 THEN
    RAISE EXCEPTION 'Invalid stage value: % (must be >= 0)', NEW.stage;
  END IF;

  -- 规则 3: rank 必须是正数（如果有值）
  IF NEW.rank IS NOT NULL AND NEW.rank < 0 THEN
    RAISE EXCEPTION 'Invalid rank value: % (must be >= 0)', NEW.rank;
  END IF;

  RETURN NEW;
END;
$$;
ALTER FUNCTION public.validate_task_data() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.validate_task_data() FROM PUBLIC,anon,authenticated,service_role;

-- Tested prevent_soft_deleted_row_resurrection source postimage (blank-line whitespace normalized on emission); body MD5 7c2379ec42612b40d67ef36dd6f31951.
CREATE OR REPLACE FUNCTION public.prevent_soft_deleted_row_resurrection()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    RAISE EXCEPTION 'soft-deleted % row cannot be resurrected via sync write', TG_TABLE_NAME
      USING ERRCODE = 'P0001',
            DETAIL = format('id=%s old_deleted_at=%s', COALESCE(NEW.id::text, '<unknown>'), OLD.deleted_at::text),
            HINT = 'Pull latest remote state instead of clearing deleted_at.';
  END IF;

  RETURN NEW;
END;
$$;
ALTER FUNCTION public.prevent_soft_deleted_row_resurrection() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_soft_deleted_row_resurrection() FROM PUBLIC,anon,authenticated,service_role;

-- Tested cascade_soft_delete_connections source postimage (blank-line whitespace normalized on emission); body MD5 2eb5d6f6610aff9ccd3a744543c0b33d.
CREATE OR REPLACE FUNCTION public.cascade_soft_delete_connections()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $$
BEGIN
  -- 仅当 deleted_at 从 NULL 变为非 NULL 时触发（软删除）
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    UPDATE public.connections
    SET deleted_at = NEW.deleted_at
    WHERE deleted_at IS NULL
      AND project_id = NEW.project_id
      AND (source_id = NEW.id OR target_id = NEW.id);
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.cascade_soft_delete_connections() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cascade_soft_delete_connections() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.cascade_soft_delete_connections() TO "service_role";

-- Tested rls_auto_enable source postimage (blank-line whitespace normalized on emission); body MD5 ffa7011c9e19ac4fdf492ccdd75c3e5b.
CREATE OR REPLACE FUNCTION public.rls_auto_enable()
 RETURNS event_trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  cmd RECORD;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table', 'partitioned table')
  LOOP
    IF cmd.schema_name = 'public' THEN
      EXECUTE format('ALTER TABLE IF EXISTS %s ENABLE ROW LEVEL SECURITY', cmd.object_identity);
    END IF;
  END LOOP;
END;
$$;
ALTER FUNCTION public.rls_auto_enable() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO "service_role";

-- Tested sync_upsert_task source postimage (blank-line whitespace normalized on emission); body MD5 e9362d1b5bfa8e83489a0b81f694dc4f.
CREATE OR REPLACE FUNCTION public.sync_upsert_task(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
declare
  v_user uuid := auth.uid();
  v_op_id uuid := nullif(payload->>'operation_id','')::uuid;
  v_task jsonb := coalesce(payload->'task','{}'::jsonb);
  v_task_id uuid := nullif(v_task->>'id','')::uuid;
  v_project_id uuid := nullif(v_task->>'project_id','')::uuid;
  v_write_intent text := coalesce(nullif(v_task->>'write_intent',''),nullif(v_task->>'writeIntent',''));
  v_payload_digest text := encode(extensions.digest(payload::text,'sha256'),'hex');
  v_replay_payload_digest text := public.sync_rpc_replay_payload_digest(payload);
  v_changed_fields jsonb;
  v_replay_result jsonb;
  v_result jsonb;
  v_quarantine_id bigint;
BEGIN
  if v_task_id is not null then perform pg_advisory_xact_lock(hashtext('sync_upsert_task'),hashtext(v_task_id::text)); end if;
  v_replay_result := public.sync_resolve_operation_replay(v_op_id,v_user,payload);
  if v_replay_result is not null then return v_replay_result; end if;
  if v_task_id is not null then v_changed_fields := public.sync_task_changed_fields(v_task_id,v_task); end if;
  if v_user is not null and v_op_id is not null and v_task_id is not null and v_project_id is not null and v_changed_fields is not null and v_write_intent is null then
    v_quarantine_id := public.record_sync_write_quarantine(v_op_id,v_user,'task',v_task_id,payload->>'client_git_sha',payload->>'client_origin','task_write_intent_required',payload);
    v_result := jsonb_build_object('status','quarantined','decision','quarantined','reason','task_write_intent_required','operation_id',v_op_id,'task_id',v_task_id,'changed_fields',v_changed_fields,'write_intent',v_write_intent,'quarantine_id',v_quarantine_id,'audit_id',null);
    insert into public.sync_operation_log(operation_id,user_id,entity_type,entity_id,status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,payload_digest,replay_payload_digest,result_payload)
    values(v_op_id,v_user,'task',v_task_id,'quarantined','task_write_intent_required',coalesce((payload->>'protocol_version')::integer,0),coalesce((payload->>'deployment_epoch')::bigint,0),payload->>'deployment_target',payload->>'client_git_sha',payload->>'client_origin',v_payload_digest,v_replay_payload_digest,v_result);
    return v_result;
  end if;
  v_result := public.sync_upsert_task__unguarded_20260628(payload);
  if v_changed_fields is not null and v_result->>'status' in ('applied','remote-newer','quarantined') then
    v_result := jsonb_set(v_result,'{changed_fields}',v_changed_fields,true);
    if v_user is not null and v_op_id is not null then update public.sync_operation_log set result_payload=v_result where operation_id=v_op_id and user_id=v_user; end if;
  end if;
  return v_result;
end;$$;
ALTER FUNCTION public.sync_upsert_task(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_task(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_task(jsonb) TO "authenticated";

-- Tested sync_increment_routine_completion source postimage (blank-line whitespace normalized on emission); body MD5 82ab96dfd0a643722b4f6716f887bf7c.
CREATE OR REPLACE FUNCTION public.sync_increment_routine_completion(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_replay_result JSONB;
BEGIN
  v_replay_result := public.sync_resolve_operation_replay(v_op_id, v_user, payload);
  IF v_replay_result IS NOT NULL THEN
    RETURN v_replay_result;
  END IF;
  RETURN public.sync_increment_routine_completion__unguarded_20260628(payload);
END;
$$;
ALTER FUNCTION public.sync_increment_routine_completion(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_increment_routine_completion(jsonb) TO "authenticated";

-- Tested sync_upsert_project__unguarded_20260628 source postimage (blank-line whitespace normalized on emission); body MD5 5764a6bcb748ff7f70546fbcefa64873.
CREATE OR REPLACE FUNCTION public.sync_upsert_project__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_local_updated TIMESTAMPTZ := public.sync_extract_local_updated(payload, 'project');
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_project JSONB := payload->'project';
  v_project_id UUID := (v_project->>'id')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_updated TIMESTAMPTZ;
  v_existing_deleted TIMESTAMPTZ;
  v_existing_title TEXT;
  v_existing_description TEXT;
  v_existing_version INTEGER;
  v_existing_migrated BOOLEAN;
  v_is_stale BOOLEAN;
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_project'), hashtext(v_project_id::TEXT));

  SELECT user_id, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'project', v_project_id, 'client-version-rejected',
      CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'client-version-rejected',
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
  END IF;

  SELECT owner_id, updated_at, deleted_at, title, description, version, migrated_to_v2
    INTO v_existing_owner, v_existing_updated, v_existing_deleted,
         v_existing_title, v_existing_description, v_existing_version, v_existing_migrated
    FROM public.projects
    WHERE id = v_project_id
    FOR UPDATE;

  IF v_existing_owner IS NOT NULL AND v_existing_owner <> v_user THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'project', v_project_id, 'unauthorized',
      'project_owned_by_other', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_owned_by_other');
  END IF;

  IF v_existing_deleted IS NOT NULL THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'project', v_project_id, 'deleted-remote-newer',
      'remote_project_tombstone', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'deleted-remote-newer',
      'remote_updated_at', COALESCE(v_existing_updated, v_existing_deleted),
      'reason', 'remote_project_tombstone'
    );
  END IF;

  -- 陈旧写判定（仅对 UPDATE 路径有意义；INSERT 路径下 v_existing_updated 为 NULL → FALSE）
  v_is_stale := COALESCE(
    v_existing_updated IS NOT NULL
      AND v_local_updated IS NOT NULL
      AND v_existing_updated > v_local_updated + v_skew_grace,
    FALSE
  );

  IF v_is_stale THEN
    v_result := jsonb_build_object(
      'status', 'remote-newer',
      'operation_id', v_op_id,
      'project_id', v_project_id,
      'remote_updated_at', v_existing_updated,
      'reason', 'stale_project_payload',
      'stale_payload', TRUE
    );
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target,
      client_git_sha, client_origin, result_payload)
    VALUES (v_op_id, v_user, 'project', v_project_id, 'remote-newer', 'stale_project_payload',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);
    RETURN v_result;
  END IF;

  IF v_existing_updated IS NULL THEN
    INSERT INTO public.projects AS p (id, owner_id, title, description, version, migrated_to_v2, deleted_at, updated_at)
    VALUES (
      v_project_id,
      v_user,
      v_project->>'title',
      NULLIF(v_project->>'description', ''),
      COALESCE((v_project->>'version')::INTEGER, 1),
      COALESCE((v_project->>'migrated_to_v2')::BOOLEAN, TRUE),
      NULLIF(v_project->>'deleted_at', '')::TIMESTAMPTZ,
      NOW()
    )
    RETURNING p.updated_at INTO v_written_updated;
  ELSE
    UPDATE public.projects AS p
    SET title = CASE WHEN v_is_stale THEN v_existing_title ELSE v_project->>'title' END,
        description = CASE
          WHEN v_is_stale THEN v_existing_description
          ELSE NULLIF(v_project->>'description', '')
        END,
        version = CASE
          WHEN v_is_stale THEN COALESCE(v_existing_version, p.version, 1)
          ELSE COALESCE((v_project->>'version')::INTEGER, p.version, 1)
        END,
        migrated_to_v2 = CASE
          WHEN v_is_stale THEN COALESCE(v_existing_migrated, TRUE)
          ELSE COALESCE((v_project->>'migrated_to_v2')::BOOLEAN, TRUE)
        END,
        deleted_at = CASE
          WHEN v_is_stale THEN v_existing_deleted
          ELSE NULLIF(v_project->>'deleted_at', '')::TIMESTAMPTZ
        END,
        updated_at = NOW()
    WHERE p.id = v_project_id
    RETURNING p.updated_at INTO v_written_updated;
  END IF;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'project_id', v_project_id,
    'updated_at', v_written_updated,
    'stale_payload', v_is_stale
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
  VALUES (v_op_id, v_user, 'project', v_project_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_upsert_project__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_project__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_upsert_blackbox_entry__unguarded_20260628 source postimage (blank-line whitespace normalized on emission); body MD5 28b76f9c1c521c0ab35801f0ccc1ac21.
CREATE OR REPLACE FUNCTION public.sync_upsert_blackbox_entry__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := (payload->>'operation_id')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_local_updated TIMESTAMPTZ := public.sync_extract_local_updated(payload, 'entry');
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_entry JSONB := payload->'entry';
  v_entry_id UUID := (v_entry->>'id')::UUID;
  v_project_id UUID := NULLIF(v_entry->>'project_id', '')::UUID;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_existing_owner UUID;
  v_existing_exists BOOLEAN := FALSE;
  v_existing_updated TIMESTAMPTZ;
  v_existing_project UUID;
  v_existing_is_read BOOLEAN;
  v_existing_is_completed BOOLEAN;
  v_existing_completed_at TIMESTAMPTZ;
  v_existing_is_archived BOOLEAN;
  v_existing_snooze_until TIMESTAMPTZ;
  v_existing_snooze_count INTEGER;
  v_existing_deleted TIMESTAMPTZ;
  v_existing_focus_meta JSONB;
  v_is_stale BOOLEAN;
  v_skew_grace CONSTANT INTERVAL := INTERVAL '1 second';
  v_log_existing RECORD;
  v_result JSONB;
  v_written_updated TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL OR v_op_id IS NULL OR v_entry_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('sync_upsert_blackbox_entry'), hashtext(v_entry_id::TEXT));

  SELECT user_id, result_payload, status, reject_reason
    INTO v_log_existing
    FROM public.sync_operation_log
    WHERE operation_id = v_op_id;
  IF FOUND THEN
    IF v_log_existing.user_id <> v_user THEN
      RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'operation_id owned by other user');
    END IF;
    RETURN COALESCE(
      v_log_existing.result_payload,
      jsonb_build_object('status', v_log_existing.status, 'reason', v_log_existing.reject_reason)
    );
  END IF;

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'client-version-rejected',
      CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object(
      'status', 'client-version-rejected',
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
  END IF;

  SELECT TRUE, b.user_id, b.updated_at, b.project_id, b.is_read, b.is_completed,
      b.completed_at, b.is_archived, b.snooze_until, b.snooze_count, b.deleted_at, b.focus_meta
    INTO v_existing_exists, v_existing_owner, v_existing_updated, v_existing_project,
      v_existing_is_read, v_existing_is_completed, v_existing_completed_at, v_existing_is_archived,
      v_existing_snooze_until, v_existing_snooze_count, v_existing_deleted, v_existing_focus_meta
    FROM public.black_box_entries b
    WHERE b.id = v_entry_id
    FOR UPDATE;

  IF v_existing_exists AND v_existing_owner IS NOT NULL AND v_existing_owner <> v_user THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'unauthorized',
      'entry_owned_by_other', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'entry_owned_by_other');
  END IF;

  IF v_project_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.projects p WHERE p.id = v_project_id AND p.owner_id = v_user
  ) THEN
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'unauthorized',
      'project_not_owned', v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin);
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
  END IF;

  IF length(COALESCE(v_entry->>'content', '')) > 1000000 THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'content_too_large');
  END IF;

  IF v_entry ? 'focus_meta' AND pg_column_size(v_entry->'focus_meta') > 262144 THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'focus_meta_too_large');
  END IF;

  v_is_stale := COALESCE(
    v_existing_exists
      AND v_local_updated IS NOT NULL
      AND v_existing_updated IS NOT NULL
      AND v_existing_updated > v_local_updated + v_skew_grace,
    FALSE
  );

  IF v_is_stale THEN
    v_written_updated := v_existing_updated;
  ELSE
  INSERT INTO public.black_box_entries AS b (
    id, user_id, project_id, content, date, created_at, updated_at,
    is_read, is_completed, completed_at, is_archived, snooze_until,
    snooze_count, deleted_at, focus_meta
  )
  VALUES (
    v_entry_id,
    v_user,
    v_project_id,
    v_entry->>'content',
    COALESCE(NULLIF(v_entry->>'date','')::DATE, CURRENT_DATE),
    COALESCE(NULLIF(v_entry->>'created_at','')::TIMESTAMPTZ, NOW()),
    NOW(),
    COALESCE((v_entry->>'is_read')::BOOLEAN, FALSE),
    COALESCE((v_entry->>'is_completed')::BOOLEAN, FALSE),
    CASE
      WHEN COALESCE((v_entry->>'is_completed')::BOOLEAN, FALSE) THEN
        COALESCE(NULLIF(v_entry->>'completed_at','')::TIMESTAMPTZ, NULLIF(v_entry->>'completedAt','')::TIMESTAMPTZ, NOW())
      ELSE NULL
    END,
    COALESCE((v_entry->>'is_archived')::BOOLEAN, FALSE),
    NULLIF(v_entry->>'snooze_until','')::TIMESTAMPTZ,
    COALESCE((v_entry->>'snooze_count')::INTEGER, 0),
    NULLIF(v_entry->>'deleted_at','')::TIMESTAMPTZ,
    v_entry->'focus_meta'
  )
  ON CONFLICT (id) DO UPDATE
    SET content = CASE WHEN v_is_stale THEN b.content ELSE EXCLUDED.content END,
        date = CASE WHEN v_is_stale THEN b.date ELSE EXCLUDED.date END,
        project_id = CASE WHEN v_is_stale THEN v_existing_project ELSE EXCLUDED.project_id END,
        is_read = CASE WHEN v_is_stale THEN v_existing_is_read ELSE EXCLUDED.is_read END,
        is_completed = CASE WHEN v_is_stale THEN v_existing_is_completed ELSE EXCLUDED.is_completed END,
        completed_at = CASE WHEN v_is_stale THEN v_existing_completed_at ELSE EXCLUDED.completed_at END,
        is_archived = CASE WHEN v_is_stale THEN v_existing_is_archived ELSE EXCLUDED.is_archived END,
        snooze_until = CASE WHEN v_is_stale THEN v_existing_snooze_until ELSE EXCLUDED.snooze_until END,
        snooze_count = CASE WHEN v_is_stale THEN v_existing_snooze_count ELSE EXCLUDED.snooze_count END,
        deleted_at = CASE WHEN v_is_stale THEN v_existing_deleted ELSE EXCLUDED.deleted_at END,
        focus_meta = CASE WHEN v_is_stale THEN v_existing_focus_meta ELSE EXCLUDED.focus_meta END,
        updated_at = CASE WHEN v_is_stale THEN b.updated_at ELSE NOW() END
  WHERE b.user_id = v_user
  RETURNING b.updated_at INTO v_written_updated;
  IF NOT FOUND THEN
    v_result := jsonb_build_object(
      'status', 'unauthorized', 'reason', 'entry_owned_by_other',
      'operation_id', v_op_id, 'entry_id', v_entry_id
    );
    INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
      status, reject_reason, protocol_version, deployment_epoch, deployment_target,
      client_git_sha, client_origin, result_payload)
    VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'unauthorized', 'entry_owned_by_other',
      v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);
    RETURN v_result;
  END IF;


  END IF;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'entry_id', v_entry_id,
    'updated_at', v_written_updated,
    'stale_payload', v_is_stale
  );

  INSERT INTO public.sync_operation_log (operation_id, user_id, entity_type, entity_id,
    status, protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload)
  VALUES (v_op_id, v_user, 'blackbox', v_entry_id, 'applied',
    v_protocol, v_client_epoch, v_deployment_target, v_client_git, v_client_origin, v_result);

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_increment_routine_completion__unguarded_20260628 source postimage (blank-line whitespace normalized on emission); body MD5 cdd60c9c86dbc29bd2b25c3db27ce70d.
CREATE OR REPLACE FUNCTION public.sync_increment_routine_completion__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_target_user UUID := NULLIF(payload->>'user_id', '')::UUID;
  v_completion JSONB := COALESCE(payload->'routine_completion', '{}'::JSONB);
  v_completion_id UUID := NULLIF(v_completion->>'id', '')::UUID;
  v_routine_id UUID := NULLIF(v_completion->>'routine_id', '')::UUID;
  v_date_key DATE := NULLIF(v_completion->>'date_key', '')::DATE;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_result JSONB;
  v_next_count INTEGER;
  v_updated_at TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL
    OR v_completion_id IS NULL
    OR v_routine_id IS NULL
    OR v_date_key IS NULL
    OR v_target_user IS NULL
    OR v_target_user IS DISTINCT FROM v_user
  THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing_or_mismatched_user');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_completion_id::TEXT, 0)
  );

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, reject_reason,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'client-version-rejected', v_result->>'reason', v_protocol,
      v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_result
    );
    RETURN v_result;
  END IF;

  PERFORM 1
    FROM public.routine_tasks
    WHERE id = v_routine_id
      AND user_id = v_user
    FOR UPDATE;
  IF NOT FOUND THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'routine_not_owned');
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, reject_reason,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'unauthorized', 'routine_not_owned', v_protocol, v_client_epoch,
      v_deployment_target, v_client_git, v_client_origin, v_result
    );
    RETURN v_result;
  END IF;

  INSERT INTO public.routine_completion_events (id, routine_id, user_id, date_key)
  VALUES (v_completion_id, v_routine_id, v_user, v_date_key)
  ON CONFLICT (id) DO NOTHING;

  IF NOT FOUND THEN
    SELECT count, updated_at
      INTO v_next_count, v_updated_at
      FROM public.routine_completions
      WHERE user_id = v_user
        AND routine_id = v_routine_id
        AND date_key = v_date_key;

    v_result := jsonb_build_object(
      'status', 'idempotent-replay',
      'operation_id', v_op_id,
      'routine_completion_id', v_completion_id,
      'routine_id', v_routine_id,
      'date_key', v_date_key,
      'count', COALESCE(v_next_count, 0),
      'updated_at', COALESCE(v_updated_at, NOW())
    );
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'idempotent-replay', v_protocol, v_client_epoch, v_deployment_target,
      v_client_git, v_client_origin, v_result
    );
    RETURN v_result;
  END IF;

  INSERT INTO public.routine_completions (id, routine_id, user_id, date_key, count)
  VALUES (v_completion_id, v_routine_id, v_user, v_date_key, 1)
  ON CONFLICT (user_id, routine_id, date_key) DO UPDATE
  SET count = public.routine_completions.count + 1
  RETURNING count, updated_at INTO v_next_count, v_updated_at;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'routine_completion_id', v_completion_id,
    'routine_id', v_routine_id,
    'date_key', v_date_key,
    'count', v_next_count,
    'updated_at', v_updated_at
  );
  INSERT INTO public.sync_operation_log (
    operation_id, user_id, entity_type, entity_id, status,
    protocol_version, deployment_epoch, deployment_target, client_git_sha,
    client_origin, result_payload
  ) VALUES (
    v_op_id, v_user, 'routine-completion', v_completion_id,
    'applied', v_protocol, v_client_epoch, v_deployment_target,
    v_client_git, v_client_origin, v_result
  );
  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_increment_routine_completion__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested sync_task_changed_fields source postimage (blank-line whitespace normalized on emission); body MD5 86b33a18fa8de2f4cd4fd7c41021e86f.
CREATE OR REPLACE FUNCTION public.sync_task_changed_fields(p_task_id uuid, p_task jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
declare v_remote public.tasks%rowtype;v_changed_fields jsonb:='[]'::jsonb;
begin
 select task.* into v_remote from public.tasks task join public.projects project on project.id=task.project_id where task.id=p_task_id and project.owner_id=auth.uid();
 if not found then return null; end if;
 if (p_task?'project_id') and v_remote.project_id is distinct from nullif(p_task->>'project_id','')::uuid then v_changed_fields:=v_changed_fields||jsonb_build_array('project_id'); end if;
 if ((p_task?'parent_id') or(p_task?'parentId')) and v_remote.parent_id is distinct from nullif(coalesce(p_task->>'parent_id',p_task->>'parentId'),'')::uuid then v_changed_fields:=v_changed_fields||jsonb_build_array('parent_id'); end if;
 if (p_task?'title') and v_remote.title is distinct from p_task->>'title' then v_changed_fields:=v_changed_fields||jsonb_build_array('title'); end if;
 if (p_task?'content') and v_remote.content is distinct from p_task->>'content' then v_changed_fields:=v_changed_fields||jsonb_build_array('content'); end if;
 if (p_task?'stage') and v_remote.stage is distinct from nullif(p_task->>'stage','')::integer then v_changed_fields:=v_changed_fields||jsonb_build_array('stage'); end if;
 if (p_task?'order') and v_remote."order" is distinct from nullif(p_task->>'order','')::integer then v_changed_fields:=v_changed_fields||jsonb_build_array('order'); end if;
 if (p_task?'rank') and v_remote.rank is distinct from nullif(p_task->>'rank','')::numeric then v_changed_fields:=v_changed_fields||jsonb_build_array('rank'); end if;
 if (p_task?'status') and v_remote.status is distinct from p_task->>'status' then v_changed_fields:=v_changed_fields||jsonb_build_array('status'); end if;
 if (p_task?'x') and v_remote.x is distinct from nullif(p_task->>'x','')::numeric then v_changed_fields:=v_changed_fields||jsonb_build_array('x'); end if;
 if (p_task?'y') and v_remote.y is distinct from nullif(p_task->>'y','')::numeric then v_changed_fields:=v_changed_fields||jsonb_build_array('y'); end if;
 if ((p_task?'short_id') or(p_task?'shortId')) and v_remote.short_id is distinct from coalesce(p_task->>'short_id',p_task->>'shortId') then v_changed_fields:=v_changed_fields||jsonb_build_array('short_id'); end if;
 if (p_task?'priority') and v_remote.priority is distinct from p_task->>'priority' then v_changed_fields:=v_changed_fields||jsonb_build_array('priority'); end if;
 if ((p_task?'due_date') or(p_task?'dueDate')) and v_remote.due_date is distinct from nullif(coalesce(p_task->>'due_date',p_task->>'dueDate'),'')::timestamptz then v_changed_fields:=v_changed_fields||jsonb_build_array('due_date'); end if;
 if ((p_task?'expected_minutes') or(p_task?'expectedMinutes')) and v_remote.expected_minutes is distinct from nullif(coalesce(p_task->>'expected_minutes',p_task->>'expectedMinutes'),'')::integer then v_changed_fields:=v_changed_fields||jsonb_build_array('expected_minutes'); end if;
 if ((p_task?'cognitive_load') or(p_task?'cognitiveLoad')) and v_remote.cognitive_load is distinct from coalesce(p_task->>'cognitive_load',p_task->>'cognitiveLoad') then v_changed_fields:=v_changed_fields||jsonb_build_array('cognitive_load'); end if;
 if ((p_task?'wait_minutes') or(p_task?'waitMinutes')) and v_remote.wait_minutes is distinct from nullif(coalesce(p_task->>'wait_minutes',p_task->>'waitMinutes'),'')::integer then v_changed_fields:=v_changed_fields||jsonb_build_array('wait_minutes'); end if;
 if (p_task?'tags') and v_remote.tags is distinct from nullif(p_task->'tags','null'::jsonb) then v_changed_fields:=v_changed_fields||jsonb_build_array('tags'); end if;
 if (p_task?'attachments') and v_remote.attachments is distinct from nullif(p_task->'attachments','null'::jsonb) then v_changed_fields:=v_changed_fields||jsonb_build_array('attachments'); end if;
 if ((p_task?'deleted_at') or(p_task?'deletedAt')) and v_remote.deleted_at is distinct from nullif(coalesce(p_task->>'deleted_at',p_task->>'deletedAt'),'')::timestamptz then v_changed_fields:=v_changed_fields||jsonb_build_array('deleted_at'); end if;
 if ((p_task?'completed_at') or(p_task?'completedAt')) and v_remote.completed_at is distinct from nullif(coalesce(p_task->>'completed_at',p_task->>'completedAt'),'')::timestamptz then v_changed_fields:=v_changed_fields||jsonb_build_array('completed_at'); end if;
 if ((p_task?'parking_meta') or(p_task?'parkingMeta')) and v_remote.parking_meta is distinct from nullif(coalesce(p_task->'parking_meta',p_task->'parkingMeta'),'null'::jsonb) then v_changed_fields:=v_changed_fields||jsonb_build_array('parking_meta'); end if;
 if ((p_task?'attention_meta') or(p_task?'attentionMeta')) and v_remote.attention_meta is distinct from nullif(coalesce(p_task->'attention_meta',p_task->'attentionMeta'),'null'::jsonb) then v_changed_fields:=v_changed_fields||jsonb_build_array('attention_meta'); end if;
 return v_changed_fields;
end;$$;
ALTER FUNCTION public.sync_task_changed_fields(uuid,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_task_changed_fields(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Tested cleanup_widget_operational_state source postimage (blank-line whitespace normalized on emission); body MD5 f98f66b04f5fd9e84cfc2d25facd68d5.
CREATE OR REPLACE FUNCTION public.cleanup_widget_operational_state(p_retention interval DEFAULT '30 days'::interval, p_batch_size integer DEFAULT 5000)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
declare v_now timestamptz:=pg_catalog.clock_timestamp();v_notify_events_deleted integer:=0;v_rate_limits_deleted integer:=0;v_result jsonb;
begin
 if p_retention is null or p_retention<interval '1 day' or p_retention>interval '365 days' then raise exception 'widget retention must be between 1 and 365 days' using errcode='22023'; end if;
 if p_batch_size is null or p_batch_size<1 or p_batch_size>10000 then raise exception 'widget retention batch size must be between 1 and 10000' using errcode='22023'; end if;
 with expired_events as materialized(select events.ctid row_ctid from public.widget_notify_events events where events.processed_at<v_now-p_retention order by events.processed_at,events.webhook_id for update of events skip locked limit p_batch_size),deleted as(delete from public.widget_notify_events events where events.ctid in(select row_ctid from expired_events) returning 1) select count(*)::integer into v_notify_events_deleted from deleted;
 with expired_limits as materialized(select limits.ctid row_ctid from public.widget_request_rate_limits limits where limits.updated_at<v_now-p_retention and(limits.blocked_until is null or limits.blocked_until<=v_now) order by limits.updated_at,limits.scope_type,limits.scope_key for update of limits skip locked limit p_batch_size),deleted as(delete from public.widget_request_rate_limits limits where limits.ctid in(select row_ctid from expired_limits) returning 1) select count(*)::integer into v_rate_limits_deleted from deleted;
 v_result:=pg_catalog.jsonb_build_object('widget_notify_events_deleted',v_notify_events_deleted,'widget_request_rate_limits_deleted',v_rate_limits_deleted,'retention_seconds',extract(epoch from p_retention)::bigint,'batch_limit',p_batch_size,'cleanup_time',v_now);
 if v_notify_events_deleted+v_rate_limits_deleted>0 then insert into public.cleanup_logs(type,details,created_at) values('widget_operational_retention',v_result,v_now); end if;
 return v_result;
end;$$;
ALTER FUNCTION public.cleanup_widget_operational_state(interval,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cleanup_widget_operational_state(interval,integer) FROM PUBLIC,anon,authenticated,service_role;

-- Tested invoke_cleanup_attachments_worker source postimage (blank-line whitespace normalized on emission); body MD5 bfa228ab27915e4ab9e29bc039456e49.
CREATE OR REPLACE FUNCTION public.invoke_cleanup_attachments_worker()
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'vault', 'net'
AS $$
DECLARE
  v_base_url TEXT := rtrim(public.get_vault_secret('widget_notify_base_url'), '/');
  v_bearer TEXT := public.get_vault_secret('cleanup_attachments_bearer');
  v_request_id BIGINT;
  v_dispatch_ref TEXT;
BEGIN
  IF to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') IS NULL THEN
    RAISE EXCEPTION 'pg_net http_post is unavailable; cleanup-attachments cannot be scheduled';
  END IF;
  IF COALESCE(v_base_url, '') = '' OR COALESCE(v_bearer, '') = '' THEN
    RAISE EXCEPTION 'cleanup-attachments scheduler secrets are missing';
  END IF;

  -- Diagnostic correlation only: no entity identity, bearer, URL or payload enters this digest.
  v_dispatch_ref := 'cleanup-dispatch-v1-' || pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.clock_timestamp()::text || ':' || pg_catalog.pg_backend_pid()::text
        || ':' || pg_catalog.txid_current()::text || ':' || pg_catalog.statement_timestamp()::text,
      'UTF8'
    )), 'hex'
  );

  SELECT net.http_post(
    url := v_base_url || '/functions/v1/cleanup-attachments',
    body := '{}'::JSONB,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_bearer,
      'x-nanoflow-dispatch-ref', v_dispatch_ref
    ),
    timeout_milliseconds := 30000
  ) INTO v_request_id;

  RAISE LOG 'nanoflow_cleanup_dispatch ref=% request_id=%', v_dispatch_ref, v_request_id;
  RETURN v_request_id;
END;
$$;
ALTER FUNCTION public.invoke_cleanup_attachments_worker() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.invoke_cleanup_attachments_worker() FROM PUBLIC,anon,authenticated,service_role;

DROP TRIGGER IF EXISTS zzz_sync_command_domain_apply ON public.sync_command_log;
CREATE TRIGGER zzz_sync_command_domain_apply
AFTER INSERT OR UPDATE OF domain_retry_generation ON public.sync_command_log
FOR EACH ROW EXECUTE FUNCTION public.sync_apply_command_domain_tables();
DROP INDEX IF EXISTS public.idx_tasks_id_project_id;
-- FINAL CONVERGENCE: explicit audited dead-letter inspection and recovery.
-- Service-only, explicit recovery for exhausted durable attachment cleanup jobs.
-- Keep the original failure and immutable recovery receipt after job completion.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE public.attachment_cleanup_recovery_events (
  recovery_id uuid PRIMARY KEY,
  bucket text NOT NULL,
  object_path text NOT NULL,
  owner_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  expected_updated_at timestamptz NOT NULL,
  previous_attempt_count integer NOT NULL,
  previous_error text,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  recovered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  result_payload jsonb NOT NULL
);
ALTER TABLE public.attachment_cleanup_recovery_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attachment_cleanup_recovery_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.attachment_cleanup_recovery_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.attachment_cleanup_recovery_events TO service_role;
CREATE INDEX idx_attachment_cleanup_recovery_object
  ON public.attachment_cleanup_recovery_events(bucket,object_path,recovered_at DESC);

CREATE FUNCTION public.inspect_attachment_cleanup_dead_letters(
  p_limit integer DEFAULT 100,
  p_after_updated_at timestamptz DEFAULT NULL,
  p_after_object_path text DEFAULT NULL
)
RETURNS TABLE(bucket text,object_path text,owner_id uuid,project_id uuid,task_id uuid,
  attempt_count integer,last_error text,updated_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $inspect$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500
    OR (p_after_updated_at IS NULL) <> (p_after_object_path IS NULL)
    OR (p_after_updated_at IS NOT NULL AND NOT isfinite(p_after_updated_at)) THEN
    RAISE EXCEPTION 'invalid dead-letter page' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT j.bucket,j.object_path,j.owner_id,j.project_id,j.task_id,
    j.attempt_count,j.last_error,j.updated_at
  FROM public.attachment_cleanup_jobs j
  WHERE j.next_attempt_at='infinity'::timestamptz AND j.attempt_count>=10
    AND (p_after_updated_at IS NULL OR (j.updated_at,j.object_path)>(p_after_updated_at,p_after_object_path))
  ORDER BY j.updated_at,j.object_path LIMIT p_limit;
END;
$inspect$;

CREATE FUNCTION public.requeue_attachment_cleanup_dead_letter(
  p_recovery_id uuid,p_bucket text,p_object_path text,p_expected_updated_at timestamptz,p_reason text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $requeue$
DECLARE
  v_previous public.attachment_cleanup_recovery_events%ROWTYPE;
  v_job public.attachment_cleanup_jobs%ROWTYPE;
  v_result jsonb;
  v_reason text:=btrim(p_reason);
BEGIN
  IF p_recovery_id IS NULL OR p_bucket IS DISTINCT FROM 'attachments'
    OR nullif(btrim(p_object_path),'') IS NULL OR p_expected_updated_at IS NULL
    OR NOT isfinite(p_expected_updated_at) OR nullif(v_reason,'') IS NULL OR length(v_reason)>1000 THEN
    RAISE EXCEPTION 'recovery requires identity, finite baseline and reason' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('attachment-cleanup-recovery:'||p_recovery_id::text,0));
  SELECT * INTO v_previous FROM public.attachment_cleanup_recovery_events WHERE recovery_id=p_recovery_id;
  IF FOUND THEN
    IF v_previous.bucket IS DISTINCT FROM p_bucket OR v_previous.object_path IS DISTINCT FROM p_object_path
      OR v_previous.expected_updated_at IS DISTINCT FROM p_expected_updated_at OR v_previous.reason IS DISTINCT FROM v_reason THEN
      RAISE EXCEPTION 'recovery id reused with different intent' USING ERRCODE='23505';
    END IF;
    RETURN v_previous.result_payload;
  END IF;
  SELECT * INTO v_job FROM public.attachment_cleanup_jobs
    WHERE bucket=p_bucket AND object_path=p_object_path FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','missing','recovery_id',p_recovery_id); END IF;
  IF v_job.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('status','conflict','recovery_id',p_recovery_id,'current_updated_at',v_job.updated_at);
  END IF;
  IF v_job.next_attempt_at IS DISTINCT FROM 'infinity'::timestamptz OR v_job.attempt_count<10
    OR v_job.claim_token IS NOT NULL OR (v_job.locked_until IS NOT NULL AND v_job.locked_until>clock_timestamp()) THEN
    RETURN jsonb_build_object('status','not_dead_letter','recovery_id',p_recovery_id);
  END IF;
  UPDATE public.attachment_cleanup_jobs SET attempt_count=0,next_attempt_at=now(),
    locked_until=NULL,claim_token=NULL,last_error=NULL,updated_at=clock_timestamp()
  WHERE bucket=p_bucket AND object_path=p_object_path;
  v_result:=jsonb_build_object('status','requeued','recovery_id',p_recovery_id,
    'bucket',p_bucket,'object_path',p_object_path,'previous_attempt_count',v_job.attempt_count);
  INSERT INTO public.attachment_cleanup_recovery_events(recovery_id,bucket,object_path,owner_id,project_id,task_id,
    expected_updated_at,previous_attempt_count,previous_error,reason,result_payload)
  VALUES(p_recovery_id,p_bucket,p_object_path,v_job.owner_id,v_job.project_id,v_job.task_id,
    p_expected_updated_at,v_job.attempt_count,v_job.last_error,v_reason,v_result);
  RETURN v_result;
END;
$requeue$;

CREATE INDEX idx_attachment_cleanup_dead_letters
  ON public.attachment_cleanup_jobs(updated_at,object_path)
  WHERE next_attempt_at='infinity'::timestamptz AND attempt_count>=10;
REVOKE ALL ON FUNCTION public.inspect_attachment_cleanup_dead_letters(integer,timestamptz,text)
  FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.requeue_attachment_cleanup_dead_letter(uuid,text,text,timestamptz,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.inspect_attachment_cleanup_dead_letters(integer,timestamptz,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.requeue_attachment_cleanup_dead_letter(uuid,text,text,timestamptz,text) TO service_role;
COMMENT ON TABLE public.attachment_cleanup_recovery_events IS
  'Immutable explicit dead-letter recovery receipts; survives cleanup job completion for export and explanation.';

-- FINAL CONVERGENCE: full composite graph FK lookup prefixes.
-- Full child-key prefixes for the validated same-project graph foreign keys.
-- Parent and target single-key indexes are superseded, not duplicated.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
DECLARE v_name text; v_old oid;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['idx_tasks_parent_project','idx_connections_source_project','idx_connections_target_project'] LOOP
    IF to_regclass('public.'||v_name) IS NOT NULL THEN
      RAISE EXCEPTION 'unreviewed graph lookup index already exists: %',v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['idx_tasks_parent_id','idx_connections_target_id'] LOOP
    v_old:=to_regclass('public.'||v_name);
    IF v_old IS NULL OR NOT EXISTS(SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      JOIN pg_am a ON a.oid=c.relam JOIN pg_attribute p ON p.attrelid=i.indrelid AND p.attnum=i.indkey[0]
      WHERE i.indexrelid=v_old AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisunique
        AND NOT i.indisprimary AND NOT i.indisexclusion AND NOT i.indisreplident AND NOT i.indisclustered
        AND i.indnkeyatts=1 AND i.indnatts=1 AND i.indpred IS NULL AND i.indexprs IS NULL AND a.amname='btree'
        AND ((v_name='idx_tasks_parent_id' AND i.indrelid='public.tasks'::regclass AND p.attname='parent_id')
          OR(v_name='idx_connections_target_id' AND i.indrelid='public.connections'::regclass AND p.attname='target_id')))
      OR EXISTS(SELECT 1 FROM pg_constraint WHERE conindid=v_old)
      OR EXISTS(SELECT 1 FROM pg_depend WHERE refclassid='pg_class'::regclass AND refobjid=v_old) THEN
      RAISE EXCEPTION 'old graph lookup index definition/dependency drift: %',v_name;
    END IF;
  END LOOP;
END;
$preflight$;
CREATE INDEX idx_tasks_parent_project ON public.tasks(parent_id,project_id);
CREATE INDEX idx_connections_source_project ON public.connections(source_id,project_id);
CREATE INDEX idx_connections_target_project ON public.connections(target_id,project_id);
DROP INDEX public.idx_tasks_parent_id;
DROP INDEX public.idx_connections_target_id;
COMMENT ON INDEX public.idx_connections_source_project IS
  'Covers same-project source FK checks; source_target separately serves ordered endpoint-pair lookup.';
-- Revert only by recreating both reviewed old single-key indexes before retiring
-- these three new indexes; do not revert the graph FKs or delete entity records.


-- Connection physical-delete receipt and permanent ID fences: tested terminal hooks.
DROP TRIGGER IF EXISTS trg_prevent_connection_permanent_id_update ON public.connections;
CREATE TRIGGER trg_prevent_connection_permanent_id_update BEFORE UPDATE OF id ON public.connections FOR EACH ROW WHEN ((old.id IS DISTINCT FROM new.id)) EXECUTE FUNCTION public.prevent_connection_permanent_id_reuse();
DROP TRIGGER IF EXISTS trg_prevent_connection_permanent_insert ON public.connections;
CREATE TRIGGER trg_prevent_connection_permanent_insert BEFORE INSERT ON public.connections FOR EACH ROW EXECUTE FUNCTION public.prevent_connection_permanent_id_reuse();
DROP TRIGGER IF EXISTS trg_record_connection_tombstone ON public.connections;
CREATE TRIGGER trg_record_connection_tombstone AFTER DELETE ON public.connections FOR EACH ROW EXECUTE FUNCTION public.record_connection_tombstone();
DROP TRIGGER IF EXISTS trg_cascade_soft_delete_connections ON public.tasks;
CREATE TRIGGER trg_cascade_soft_delete_connections AFTER UPDATE OF deleted_at ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.cascade_soft_delete_connections();

-- Scheduled maintenance functions converged to pg_cron owner-only execution.
-- Preserve postgres-owned cron access while closing unused service-role mutation RPCs.
-- No runtime caller exists for these seven scheduled-only maintenance functions.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $maintenance_owner$
DECLARE v_signature text;
BEGIN
  FOREACH v_signature IN ARRAY ARRAY[
    'public.cleanup_old_deleted_tasks()',
    'public.cleanup_old_deleted_connections()',
    'public.cleanup_old_logs()',
    'public.cleanup_personal_retention_artifacts()',
    'public.cleanup_cron_job_run_details(interval)',
    'public.purge_expired_sync_write_quarantine()',
    'public.archive_old_task_change_audit(interval)'
  ] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=to_regprocedure(v_signature)
      AND proowner='postgres'::regrole AND prosecdef) THEN
      RAISE EXCEPTION 'scheduled maintenance owner/source contract drift: %',v_signature;
    END IF;
  END LOOP;
END;
$maintenance_owner$;
REVOKE ALL ON FUNCTION public.cleanup_old_deleted_tasks()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_old_deleted_connections() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_old_logs() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.cleanup_cron_job_run_details(interval) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.purge_expired_sync_write_quarantine() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.archive_old_task_change_audit(interval) FROM PUBLIC, anon, authenticated, service_role;

-- Final owner-audit/retired read surface and least-privilege API parity.
REVOKE EXECUTE ON FUNCTION public.get_all_projects_data(timestamptz), public.get_dashboard_stats(), public.get_projects_list(integer,integer), public.get_user_projects_meta(timestamptz) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON TABLE public.sync_operation_log FROM PUBLIC,anon,authenticated;
GRANT SELECT ON TABLE public.sync_operation_log TO authenticated;
REVOKE EXECUTE ON FUNCTION public.get_accessible_project_probe(uuid), public.get_project_sync_watermark(uuid), public.get_resume_recovery_probe(uuid), public.get_user_projects_watermark(), public.get_black_box_sync_watermark() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.attachment_object_upload_allowed(text,text),public.attachment_object_delete_allowed(text,text),public.sync_pull_offline_commands(bigint,bigint,text,uuid,integer),public.sync_pull_offline_projections() TO service_role;
-- Keep the existing frozen Vault helper private; no new Vault reads are introduced.
REVOKE EXECUTE ON FUNCTION public.get_vault_secret(text),public.is_task_tombstoned(uuid),public.is_connection_tombstoned(uuid) FROM PUBLIC,anon,authenticated,service_role;
-- Same production DDL safety hook; verify creation privilege in installation tests.
DO $fresh_rls_event$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtname='ensure_rls') THEN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND rolsuper) THEN
   EXECUTE 'CREATE EVENT TRIGGER ensure_rls ON ddl_command_end EXECUTE FUNCTION public.rls_auto_enable()';
  ELSE
   RAISE NOTICE 'Optional ensure_rls event hook requires a platform superuser; application tables retain their explicitly installed RLS policies.';
  END IF;
 ELSIF NOT EXISTS(SELECT 1 FROM pg_event_trigger WHERE evtname='ensure_rls' AND evtevent='ddl_command_end' AND evtenabled='O' AND evtfoid='public.rls_auto_enable()'::regprocedure) THEN
  RAISE EXCEPTION 'fresh RLS event trigger source drift';
 END IF;
END; $fresh_rls_event$;
ALTER TABLE public.black_box_entries DROP CONSTRAINT IF EXISTS chk_black_box_content_not_empty;
ALTER TABLE public.black_box_entries ADD CONSTRAINT chk_black_box_content_not_empty CHECK (((content IS NOT NULL) AND (content <> ''::text)));
ALTER TABLE public.external_source_links DROP CONSTRAINT IF EXISTS external_source_links_target_id_check;
ALTER TABLE public.external_source_links ADD CONSTRAINT external_source_links_target_id_check CHECK ((target_id ~ '^\d{14}-[A-Za-z0-9]{7}$'::text));
ALTER TABLE public.external_source_links DROP CONSTRAINT IF EXISTS external_source_links_uri_check;
ALTER TABLE public.external_source_links ADD CONSTRAINT external_source_links_uri_check CHECK ((uri ~ '^siyuan://blocks/\d{14}-[A-Za-z0-9]{7}\?focus=1$'::text));
ALTER TABLE public.user_preferences ALTER COLUMN focus_preferences SET DEFAULT '{"gateEnabled": true, "strataEnabled": true, "blackBoxEnabled": true, "maxSnoozePerDay": 3, "spotlightEnabled": true}'::jsonb;
DROP INDEX IF EXISTS public.idx_routine_completions_user_routine_dk;
DROP INDEX IF EXISTS public.idx_task_tombstones_task_id;
-- Explicit fresh-install terminal table/view privileges.
REVOKE ALL ON TABLE public."active_connections" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON TABLE public."active_connections" TO "authenticated";
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."active_connections" TO "service_role";
REVOKE ALL ON TABLE public."active_tasks" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON TABLE public."active_tasks" TO "authenticated";
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."active_tasks" TO "service_role";
REVOKE ALL ON TABLE public."app_config" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."app_config" TO "service_role";
GRANT SELECT ON TABLE public."app_config" TO "anon";
GRANT SELECT ON TABLE public."app_config" TO "authenticated";
REVOKE ALL ON TABLE public."attachment_cleanup_jobs" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."attachment_cleanup_jobs" TO "service_role";
REVOKE ALL ON TABLE public."attachment_cleanup_recovery_events" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON TABLE public."attachment_cleanup_recovery_events" TO "service_role";
REVOKE ALL ON TABLE public."attachment_object_retirements" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON TABLE public."attachment_object_retirements" TO "service_role";
REVOKE ALL ON TABLE public."attachment_scans" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."attachment_scans" TO "service_role";
REVOKE ALL ON TABLE public."black_box_entries" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."black_box_entries" TO "service_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."black_box_entries" TO "authenticated";
REVOKE ALL ON TABLE public."circuit_breaker_logs" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."circuit_breaker_logs" TO "service_role";
GRANT SELECT,INSERT ON TABLE public."circuit_breaker_logs" TO "authenticated";
REVOKE ALL ON TABLE public."cleanup_logs" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."cleanup_logs" TO "service_role";
REVOKE ALL ON TABLE public."connection_tombstones" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."connection_tombstones" TO "service_role";
GRANT SELECT,INSERT ON TABLE public."connection_tombstones" TO "authenticated";
REVOKE ALL ON TABLE public."connections" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."connections" TO "service_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."connections" TO "authenticated";
REVOKE ALL ON TABLE public."data_safety_flag_audit" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."data_safety_flag_audit" TO "service_role";
REVOKE ALL ON TABLE public."data_safety_flags" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."data_safety_flags" TO "service_role";
REVOKE ALL ON TABLE public."external_source_links" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."external_source_links" TO "service_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."external_source_links" TO "authenticated";
REVOKE ALL ON TABLE public."focus_sessions" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."focus_sessions" TO "service_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."focus_sessions" TO "authenticated";
REVOKE ALL ON TABLE public."project_members" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."project_members" TO "service_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."project_members" TO "authenticated";
REVOKE ALL ON TABLE public."project_structure_audit" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."project_structure_audit" TO "service_role";
GRANT SELECT ON TABLE public."project_structure_audit" TO "authenticated";
REVOKE ALL ON TABLE public."projects" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."projects" TO "service_role";
GRANT SELECT,INSERT,UPDATE ON TABLE public."projects" TO "authenticated";
REVOKE ALL ON TABLE public."purge_rate_limits" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."purge_rate_limits" TO "service_role";
REVOKE ALL ON TABLE public."quarantined_files" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."quarantined_files" TO "service_role";
REVOKE ALL ON TABLE public."routine_completion_events" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."routine_completion_events" TO "service_role";
REVOKE ALL ON TABLE public."routine_completions" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."routine_completions" TO "service_role";
GRANT SELECT ON TABLE public."routine_completions" TO "authenticated";
REVOKE ALL ON TABLE public."routine_tasks" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."routine_tasks" TO "service_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."routine_tasks" TO "authenticated";
REVOKE ALL ON TABLE public."stage_null_recovery_diagnostics" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."stage_null_recovery_diagnostics" TO "service_role";
GRANT SELECT ON TABLE public."stage_null_recovery_diagnostics" TO "authenticated";
REVOKE ALL ON TABLE public."sync_command_domain_apply_log" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."sync_command_domain_apply_log" TO "service_role";
GRANT SELECT ON TABLE public."sync_command_domain_apply_log" TO "authenticated";
REVOKE ALL ON TABLE public."sync_command_log" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."sync_command_log" TO "service_role";
GRANT SELECT ON TABLE public."sync_command_log" TO "authenticated";
REVOKE ALL ON TABLE public."sync_command_projection" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."sync_command_projection" TO "service_role";
GRANT SELECT ON TABLE public."sync_command_projection" TO "authenticated";
REVOKE ALL ON TABLE public."sync_operation_log" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."sync_operation_log" TO "service_role";
GRANT SELECT ON TABLE public."sync_operation_log" TO "authenticated";
REVOKE ALL ON TABLE public."sync_protocol_state" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."sync_protocol_state" TO "service_role";
GRANT SELECT ON TABLE public."sync_protocol_state" TO "authenticated";
REVOKE ALL ON TABLE public."sync_trusted_client_deployments" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."sync_trusted_client_deployments" TO "service_role";
REVOKE ALL ON TABLE public."sync_write_quarantine" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."sync_write_quarantine" TO "service_role";
REVOKE ALL ON TABLE public."task_change_audit" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."task_change_audit" TO "service_role";
GRANT SELECT ON TABLE public."task_change_audit" TO "authenticated";
REVOKE ALL ON TABLE public."task_change_audit_archive" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."task_change_audit_archive" TO "service_role";
REVOKE ALL ON TABLE public."task_tombstones" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."task_tombstones" TO "service_role";
GRANT SELECT,INSERT ON TABLE public."task_tombstones" TO "authenticated";
REVOKE ALL ON TABLE public."tasks" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."tasks" TO "service_role";
GRANT SELECT,INSERT,UPDATE ON TABLE public."tasks" TO "authenticated";
REVOKE ALL ON TABLE public."transcription_usage" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON TABLE public."transcription_usage" TO "authenticated";
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."transcription_usage" TO "service_role";
REVOKE ALL ON TABLE public."user_preferences" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."user_preferences" TO "service_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public."user_preferences" TO "authenticated";
REVOKE ALL ON TABLE public."widget_black_box_action_receipts" FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON TABLE public."widget_devices" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."widget_devices" TO "service_role";
REVOKE ALL ON TABLE public."widget_focus_action_receipts" FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON TABLE public."widget_instances" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."widget_instances" TO "service_role";
REVOKE ALL ON TABLE public."widget_notify_events" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."widget_notify_events" TO "service_role";
REVOKE ALL ON TABLE public."widget_notify_throttle" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."widget_notify_throttle" TO "service_role";
REVOKE ALL ON TABLE public."widget_request_rate_limits" FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN ON TABLE public."widget_request_rate_limits" TO "service_role";
-- Black Box terminal owner-only lifecycle policy; other reviewed fresh policies retain their original initPlan forms.
DROP POLICY IF EXISTS "black_box_select_policy" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_insert_policy" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_update_policy" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_delete_policy" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_select_optimized" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_insert_optimized" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_update_optimized" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_delete_optimized" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_owner_select" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_owner_insert" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_owner_update" ON public.black_box_entries;
DROP POLICY IF EXISTS "black_box_owner_delete" ON public.black_box_entries;
CREATE POLICY "black_box_owner_delete" ON public.black_box_entries AS PERMISSIVE FOR DELETE TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid)));
CREATE POLICY "black_box_owner_insert" ON public.black_box_entries AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));
CREATE POLICY "black_box_owner_select" ON public.black_box_entries AS PERMISSIVE FOR SELECT TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid)));
CREATE POLICY "black_box_owner_update" ON public.black_box_entries AS PERMISSIVE FOR UPDATE TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));
-- Final effective grants read back from the deployed 125-function production catalog.
REVOKE ALL ON FUNCTION public.append_task_attachment(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.apply_widget_black_box_action(uuid,uuid,uuid,text,integer,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_black_box_action(uuid,uuid,uuid,text,integer,uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.apply_widget_focus_action(uuid,uuid,integer,uuid,text,uuid,integer,boolean,uuid,timestamp with time zone,jsonb,jsonb,timestamp with time zone,uuid,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.apply_widget_focus_action(uuid,uuid,integer,uuid,text,uuid,integer,boolean,uuid,timestamp with time zone,jsonb,jsonb,timestamp with time zone,uuid,text,integer) TO "service_role";
REVOKE ALL ON FUNCTION public.archive_old_task_change_audit(interval) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.attachment_object_delete_allowed(text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.attachment_object_delete_allowed(text,text) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.attachment_object_delete_allowed(text,text) TO "service_role";
REVOKE ALL ON FUNCTION public.attachment_object_paths(uuid,uuid,uuid,jsonb,boolean) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.attachment_object_upload_allowed(text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.attachment_object_upload_allowed(text,text) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.attachment_object_upload_allowed(text,text) TO "service_role";
REVOKE ALL ON FUNCTION public.batch_get_tombstones(uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.batch_get_tombstones(uuid[]) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.batch_get_tombstones(uuid[]) TO "service_role";
REVOKE ALL ON FUNCTION public.batch_upsert_tasks(jsonb[],uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.capture_task_change_audit() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.capture_task_change_audit() TO "service_role";
REVOKE ALL ON FUNCTION public.cascade_soft_delete_connections() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.cascade_soft_delete_connections() TO "service_role";
REVOKE ALL ON FUNCTION public.check_version_increment() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.claim_attachment_cleanup_jobs(integer,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_attachment_cleanup_jobs(integer,integer) TO "service_role";
REVOKE ALL ON FUNCTION public.claim_attachment_scan_rescan(uuid,uuid,integer,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_attachment_scan_rescan(uuid,uuid,integer,integer) TO "service_role";
REVOKE ALL ON FUNCTION public.claim_due_attachment_scan_rescans(integer,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_due_attachment_scan_rescans(integer,integer) TO "service_role";
REVOKE ALL ON FUNCTION public.claim_task_attachment_cleanup(uuid,uuid,timestamp with time zone,jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_task_attachment_cleanup(uuid,uuid,timestamp with time zone,jsonb,jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.cleanup_cron_job_run_details(interval) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_deleted_attachments(integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_expired_scan_records() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_scan_records() TO "service_role";
REVOKE ALL ON FUNCTION public.cleanup_old_deleted_connections() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_old_deleted_tasks() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_old_logs() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_personal_retention_artifacts() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_widget_black_box_action_receipts(integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_widget_focus_action_receipts(interval,integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.cleanup_widget_operational_state(interval,integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.complete_attachment_cleanup_job(text,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.complete_attachment_cleanup_job(text,text,uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.consume_transcription_quota(uuid,date,integer,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.consume_transcription_quota(uuid,date,integer,integer) TO "service_role";
REVOKE ALL ON FUNCTION public.consume_widget_rate_limit(text,text,integer,integer,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.consume_widget_rate_limit(text,text,integer,integer,integer) TO "service_role";
REVOKE ALL ON FUNCTION public.current_user_id() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.current_user_id() TO "authenticated";
GRANT EXECUTE ON FUNCTION public.current_user_id() TO "service_role";
REVOKE ALL ON FUNCTION public.enforce_data_safety_freeze() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.enforce_data_safety_freeze() TO "service_role";
REVOKE ALL ON FUNCTION public.fail_attachment_cleanup_job(text,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.fail_attachment_cleanup_job(text,text,uuid,text) TO "service_role";
REVOKE ALL ON FUNCTION public.get_accessible_project_probe(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_accessible_project_probe(uuid) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.get_accessible_project_probe(uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.get_all_projects_data(timestamp with time zone) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.get_black_box_sync_watermark() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_black_box_sync_watermark() TO "authenticated";
GRANT EXECUTE ON FUNCTION public.get_black_box_sync_watermark() TO "service_role";
REVOKE ALL ON FUNCTION public.get_dashboard_stats() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.get_full_project_data(uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.get_project_sync_watermark(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_project_sync_watermark(uuid) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.get_project_sync_watermark(uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.get_projects_list(integer,integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.get_resume_recovery_probe(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_resume_recovery_probe(uuid) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.get_resume_recovery_probe(uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.get_server_time() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_server_time() TO "anon";
GRANT EXECUTE ON FUNCTION public.get_server_time() TO "authenticated";
GRANT EXECUTE ON FUNCTION public.get_server_time() TO "service_role";
REVOKE ALL ON FUNCTION public.get_user_projects_meta(timestamp with time zone) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.get_user_projects_watermark() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_user_projects_watermark() TO "authenticated";
GRANT EXECUTE ON FUNCTION public.get_user_projects_watermark() TO "service_role";
REVOKE ALL ON FUNCTION public.get_vault_secret(text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.guard_retired_task_attachment_paths() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.increment_routine_completion(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.inspect_attachment_cleanup_dead_letters(integer,timestamp with time zone,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.inspect_attachment_cleanup_dead_letters(integer,timestamp with time zone,text) TO "service_role";
REVOKE ALL ON FUNCTION public.invoke_cleanup_attachments_worker() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.invoke_widget_notify_webhook() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.invoke_widget_notify_webhook() TO "service_role";
REVOKE ALL ON FUNCTION public.is_connection_tombstoned(uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.is_task_tombstoned(uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.list_project_heads_page(timestamp with time zone,timestamp with time zone,timestamp with time zone,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.list_project_heads_page(timestamp with time zone,timestamp with time zone,timestamp with time zone,uuid,integer) TO "authenticated";
REVOKE ALL ON FUNCTION public.list_project_heads_since(timestamp with time zone) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.list_widget_notify_devices(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.list_widget_notify_devices(uuid,integer) TO "service_role";
REVOKE ALL ON FUNCTION public.migrate_all_projects_to_v2() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.migrate_project_data_to_v2(uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.prevent_black_box_content_loss() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.prevent_connection_permanent_id_reuse() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.prevent_external_source_links_stale_write() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prevent_external_source_links_stale_write() TO "service_role";
REVOKE ALL ON FUNCTION public.prevent_soft_deleted_row_resurrection() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.prevent_tombstoned_connection_writes() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.prevent_tombstoned_task_writes() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.purge_expired_sync_write_quarantine() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.purge_tasks(uuid[]) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v2(uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.purge_tasks_v3(uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.record_connection_tombstone() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.record_sync_write_quarantine(uuid,uuid,text,uuid,text,text,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.release_transcription_quota(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.release_transcription_quota(uuid,uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.remove_task_attachment(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.requeue_attachment_cleanup_dead_letter(uuid,text,text,timestamp with time zone,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.requeue_attachment_cleanup_dead_letter(uuid,text,text,timestamp with time zone,text) TO "service_role";
REVOKE ALL ON FUNCTION public.retire_attachment_cleanup_job_path() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.retire_attachment_objects(uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.retire_attachment_objects(uuid,jsonb,text) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.retire_attachment_objects(uuid,jsonb,text) TO "service_role";
REVOKE ALL ON FUNCTION public.retire_attachment_objects_internal(uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO "service_role";
REVOKE ALL ON FUNCTION public.safe_delete_tasks(uuid[],uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.set_black_box_completed_at() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.set_black_box_completed_at() TO "service_role";
REVOKE ALL ON FUNCTION public.set_data_safety_flag(text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.set_data_safety_flag(text,text) TO "service_role";
REVOKE ALL ON FUNCTION public.set_task_completed_at() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.set_task_completed_at() TO PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_task_completed_at() TO "anon";
GRANT EXECUTE ON FUNCTION public.set_task_completed_at() TO "authenticated";
GRANT EXECUTE ON FUNCTION public.set_task_completed_at() TO "service_role";
REVOKE ALL ON FUNCTION public.soft_delete_project(uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO "service_role";
REVOKE ALL ON FUNCTION public.sync_apply_command_projection() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_projection() TO "service_role";
REVOKE ALL ON FUNCTION public.sync_apply_offline_command(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_offline_command(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_apply_offline_command(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_canonical_payload_digest(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_check_protocol() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_check_protocol() TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_check_protocol() TO "service_role";
REVOKE ALL ON FUNCTION public.sync_compare_command_version(jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_compare_command_version(jsonb,jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_delete_project(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_delete_project(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_delete_project(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_delete_project__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_delete_tasks(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_delete_tasks__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_extract_local_updated(jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_extract_local_updated(jsonb,text) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_extract_local_updated(jsonb,text) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_get_offline_command_status(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_get_offline_command_status(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_get_offline_command_status(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_increment_routine_completion(jsonb) TO "authenticated";
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_offline_command_identity(jsonb,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_offline_command_identity(jsonb,uuid) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_offline_command_identity(jsonb,uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_operation_log_fill_payload_digest() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_operation_log_fill_payload_digest() TO "service_role";
REVOKE ALL ON FUNCTION public.sync_pull_offline_commands(bigint,bigint,text,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_pull_offline_commands(bigint,bigint,text,uuid,integer) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_pull_offline_commands(bigint,bigint,text,uuid,integer) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_pull_offline_projections() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_pull_offline_projections() TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_pull_offline_projections() TO "service_role";
REVOKE ALL ON FUNCTION public.sync_resolve_operation_replay(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_retry_offline_command_domain(uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_retry_offline_command_domain(uuid,jsonb,text) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_rpc_replay_identity(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_rpc_replay_payload_digest(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_task_changed_fields(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_blackbox_entry(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_blackbox_entry(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_upsert_blackbox_entry__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_connection(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_connection(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_connection(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_upsert_connection__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_focus_session(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_focus_session(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_focus_session(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_upsert_project(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_project(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_project(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_upsert_project__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_routine_task(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_routine_task(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_routine_task(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.sync_upsert_task(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_task(jsonb) TO "authenticated";
REVOKE ALL ON FUNCTION public.sync_upsert_task__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.sync_upsert_user_preferences(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sync_upsert_user_preferences(jsonb) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.sync_upsert_user_preferences(jsonb) TO "service_role";
REVOKE ALL ON FUNCTION public.trigger_set_updated_at() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.update_attachment_scans_timestamp() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.update_attachment_scans_timestamp() TO "service_role";
REVOKE ALL ON FUNCTION public.update_updated_at_column() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.user_accessible_project_ids() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.user_accessible_project_ids() TO "authenticated";
GRANT EXECUTE ON FUNCTION public.user_accessible_project_ids() TO "service_role";
REVOKE ALL ON FUNCTION public.user_has_project_access(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.user_has_project_access(uuid) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.user_has_project_access(uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.user_is_project_owner(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.user_is_project_owner(uuid) TO "authenticated";
GRANT EXECUTE ON FUNCTION public.user_is_project_owner(uuid) TO "service_role";
REVOKE ALL ON FUNCTION public.user_preferences_keep_latest_backup_proof() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.validate_task_data() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.widget_summary_wave1(uuid,date,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.widget_summary_wave1(uuid,date,integer) TO "service_role";

-- Bootstrap compatibility aliases have no terminal caller and never exist in the live production catalog.
DROP FUNCTION IF EXISTS public.sync_upsert_focus_session__unguarded_20260628(jsonb);
DROP FUNCTION IF EXISTS public.sync_upsert_routine_task__unguarded_20260628(jsonb);
DROP FUNCTION IF EXISTS public.sync_upsert_user_preferences__unguarded_20260628(jsonb);

-- Owner-scoped deleted-project tombstones remain readable for offline recovery.
DROP POLICY IF EXISTS connection_tombstones_owner_select ON public.connection_tombstones;
CREATE POLICY connection_tombstones_owner_select ON public.connection_tombstones
  FOR SELECT TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
    )
  );
DROP POLICY IF EXISTS task_tombstones_owner_select ON public.task_tombstones;
CREATE POLICY task_tombstones_owner_select ON public.task_tombstones
  FOR SELECT TO authenticated
  USING (
    project_id IN (
      SELECT project_row.id
      FROM public.projects AS project_row
      WHERE project_row.owner_id = (SELECT auth.uid())
    )
  );

-- Source migration 20261206040000_offline_task_delete_domain_receipts.sql
-- Preserve all other domain translations. Fail closed on unreviewed function bodies.
-- No historical migration replay; reviewed live preimage and fresh-init preimage only.
DO $migration$
DECLARE
  definition text;
  body_hash text;
  normalized_body text;
  baseline_replacement text;
  expected_postimage text;
  baseline_anchor text := '          ''base_updated_at'', NEW.base_updated_at,' || chr(10) || '          ''project_id'', COALESCE(';
  receipt_anchor text := '      domain_status := COALESCE(domain_result->>''status'', ''unknown'');';
  receipt_guard text := $guard$
      IF NEW.entity_type = 'task' AND NEW.command IN ('task.delete', 'task.permanently_delete')
        AND domain_status IN ('applied', 'idempotent-replay')
        AND (
          jsonb_typeof(domain_result->'skipped_ids') IS DISTINCT FROM 'array'
          OR domain_result->'skipped_ids' IS DISTINCT FROM '[]'::jsonb
          OR jsonb_typeof(domain_result->'deleted_count') IS DISTINCT FROM 'number'
          OR COALESCE(domain_result->>'deleted_count', '') !~ '^[0-9]+$'
        )
      THEN
        domain_result := jsonb_build_object(
          'status', 'reconciliation-pending',
          'reason', 'task-delete-not-confirmed',
          'entityType', NEW.entity_type, 'entityId', NEW.entity_id,
          'rawRpcResult', domain_result
        );
        domain_status := 'reconciliation-pending';
      END IF;
$guard$;
BEGIN
  receipt_guard := replace(receipt_guard, chr(13) || chr(10), chr(10));
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))), replace(pg_get_functiondef(p.oid), chr(13) || chr(10), chr(10)),
    replace(p.prosrc, chr(13) || chr(10), chr(10)) INTO body_hash, definition, normalized_body
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='sync_apply_command_domain_tables'
      AND p.pronargs=0 AND p.prorettype='trigger'::regtype;
  IF body_hash IS NULL THEN RAISE EXCEPTION 'domain apply function missing'; END IF;
  -- Running this after init-supabase.sql is a supported no-op. Only the exact
  -- reviewed postimages are accepted here; never infer state from a substring.
  -- a302d... is the exact outer-LF-trimmed postimage of the reviewed 6b preimage.
  IF body_hash IN ('a6e7dfa78fe6762e8aef7f47ba5151fe','d308f517497e753e3240d203a7d27ce3','a302d3c48f38986a18b3a2a9ab9daf79') THEN
    RAISE NOTICE 'offline task delete receipt boundary already present and verified';
    RETURN;
  END IF;
  -- Two exact reviewed preimages. Both differ only in outer newline characters;
  -- their function bodies share the same compressed anchors.
  IF body_hash NOT IN ('154324450286d264ddce4a52c4d2c97b','6b48a1e4fd5e022df00c82f6aa00c6ee') THEN
    RAISE EXCEPTION 'unreviewed domain apply preimage: %',body_hash;
  END IF;
  baseline_anchor := '''base_updated_at'',NEW.base_updated_at,''project_id'',COALESCE(';
  baseline_replacement := '''base_updated_at'',NEW.base_updated_at,''base_updated_at_map'',jsonb_build_object(NEW.entity_id::text,NULLIF(NEW.base_updated_at,'''')),''project_id'',COALESCE(';
  receipt_anchor := '      domain_status:=COALESCE(domain_result->>''status'',''unknown'');';
  expected_postimage := md5(replace(replace(normalized_body, baseline_anchor, baseline_replacement), receipt_anchor, receipt_anchor || receipt_guard));
  IF (length(definition)-length(replace(definition, baseline_anchor, '')))/length(baseline_anchor) <> 1
    OR (length(definition)-length(replace(definition, receipt_anchor, '')))/length(receipt_anchor) <> 1 THEN
    RAISE EXCEPTION 'domain apply patch anchors are not unique';
  END IF;
  definition := replace(definition, baseline_anchor, baseline_replacement);
  definition := replace(definition, receipt_anchor, receipt_anchor || receipt_guard);
  EXECUTE definition;
  SELECT md5(replace(p.prosrc, chr(13) || chr(10), chr(10))) INTO body_hash
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='sync_apply_command_domain_tables'
      AND p.pronargs=0 AND p.prorettype='trigger'::regtype;
  IF body_hash IS DISTINCT FROM expected_postimage THEN
    RAISE EXCEPTION 'domain apply post-patch hash mismatch: expected %, got %',expected_postimage,body_hash;
  END IF;
END;
$migration$;

REVOKE ALL ON FUNCTION public.sync_apply_command_domain_tables() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_apply_command_domain_tables() TO service_role;

-- Source migration 20261206050000_task_delete_replay_boundary.sql
-- Forward convergence for the current checkout and reviewed live task-helper body.
-- Legacy fresh-init service_role ACL is preserved, never granted on production.
-- Durable task-delete replay boundary.
-- Forward-only body convergence for the private task upsert helper. The public
-- wrapper, owner/protocol/LWW ordering, ACLs and operation identity stay
-- unchanged. A purged/tombstoned task returns a durable remote-newer receipt
-- instead of resurrecting content or raising an unclassifiable Task project
-- mismatch. The boundary also:
--   * classifies a tombstone by task id (its primary key), never by the payload
--     project, and fails closed when the tombstone belongs to another owner;
--   * recovers deletion evidence from the owner-scoped DELETE audit when a
--     legacy purge left no tombstone;
--   * allows only an explicit restore (task_soft_delete + deletedAt NULL) to
--     write over a soft-deleted row, so partial writes stay stale no-ops.
-- Idempotent: a database whose helper already has the postimage body is left
-- unchanged, so running this after init-supabase.sql is safe.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $task_delete_boundary$
DECLARE
  v_oid oid:=pg_catalog.to_regprocedure('public.sync_upsert_task__unguarded_20260628(jsonb)');
  v_body text; v_definition text; v_old text; v_new text; v_count integer;
  v_before_owner oid; v_before_acl aclitem[]; v_before_config text[];
  v_already_converged boolean:=false;
  v_legacy_init boolean:=false;
  v_expected_postimage text;
  v_expected_strict_postimage text;
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'task delete boundary requires the reviewed private task helper';
  END IF;
  SELECT replace(prosrc,chr(13) || chr(10),chr(10)),proowner,proacl,proconfig
    INTO v_body,v_before_owner,v_before_acl,v_before_config
    FROM pg_catalog.pg_proc WHERE oid=v_oid;
  IF v_body IS NULL
    OR md5(v_body) NOT IN ('a663e46d0e8fe0e3133b192c8e63ac0f','2206f1ab8265adf005e3694d47d73fb0',
      '69fb05bd991722d9bab94181f1f6af0d','8068cbd99b5973320690e3d57587a604',
      '4a90099fceb08c61544af6879785656a','632be2fd651f817eeaabf0f862c7bad0')
    OR v_before_owner<>'postgres'::regrole
    OR NOT(SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid=v_oid)
    OR v_before_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']::text[]
    OR EXISTS(SELECT 1 FROM pg_catalog.pg_proc p,
      LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
      WHERE p.oid=v_oid AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE'
        AND NOT(md5(v_body) IN ('69fb05bd991722d9bab94181f1f6af0d','8068cbd99b5973320690e3d57587a604','632be2fd651f817eeaabf0f862c7bad0')
          AND a.grantee='service_role'::regrole))
  THEN
    RAISE EXCEPTION 'task delete boundary source/owner/path/private ACL drift: body %',md5(v_body);
  END IF;

  v_legacy_init:=md5(v_body) IN ('69fb05bd991722d9bab94181f1f6af0d','8068cbd99b5973320690e3d57587a604','632be2fd651f817eeaabf0f862c7bad0');
  v_expected_postimage:=CASE WHEN v_legacy_init THEN '8068cbd99b5973320690e3d57587a604'
    ELSE '2206f1ab8265adf005e3694d47d73fb0' END;
  v_expected_strict_postimage:=CASE WHEN v_legacy_init THEN '632be2fd651f817eeaabf0f862c7bad0' ELSE '4a90099fceb08c61544af6879785656a' END;
  IF md5(v_body) IN (v_expected_postimage,v_expected_strict_postimage) THEN
    v_already_converged:=true;
  END IF;

  IF NOT v_already_converged THEN
    v_old:=$declaration$  v_audit_id BIGINT;$declaration$;
    v_new:=$declaration$  v_audit_id BIGINT;
  v_tombstone_deleted TIMESTAMPTZ;
  v_tombstone_owner UUID;
  v_deleted_evidence TIMESTAMPTZ;$declaration$;
    v_old:=replace(v_old,chr(13) || chr(10),chr(10));
    v_new:=replace(v_new,chr(13) || chr(10),chr(10));
    v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
    IF v_count<>1 THEN
      RAISE EXCEPTION 'task delete boundary declaration marker count %',v_count;
    END IF;
    v_body:=replace(v_body,v_old,v_new);

    v_old:=$terminal$  IF v_existing_project_id IS NOT NULL
    AND v_local_updated IS NOT NULL
    AND v_existing_updated IS NOT NULL
    AND v_existing_updated > v_local_updated + v_skew_grace
  THEN$terminal$;
    v_new:=$terminal$  -- task_tombstones is keyed by task_id alone, so classify the tombstone by
  -- task id (not by the payload project) and by its owning project.
  SELECT tt.deleted_at,p.owner_id INTO v_tombstone_deleted,v_tombstone_owner
    FROM public.task_tombstones tt
    LEFT JOIN public.projects p ON p.id=tt.project_id
    WHERE tt.task_id=v_task_id;

  IF v_tombstone_deleted IS NOT NULL AND v_tombstone_owner IS DISTINCT FROM v_user THEN
    v_result:=jsonb_build_object('status','unauthorized','decision','rejected','reason','task_not_owned');
    INSERT INTO public.sync_operation_log (operation_id,user_id,entity_type,entity_id,
      status,reject_reason,protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,
      payload_digest,result_payload)
    VALUES (v_op_id,v_user,'task',v_task_id,'unauthorized',
      'task_not_owned',v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,
      v_payload_digest,v_result);
    RETURN v_result;
  END IF;

  -- A legacy purge that lost its tombstone still leaves an owner-scoped DELETE
  -- audit row; treat that as deletion evidence so stale snapshots cannot
  -- resurrect the row.
  IF v_tombstone_deleted IS NULL AND v_existing_project_id IS NULL THEN
    SELECT max(deleted.changed_at) INTO v_deleted_evidence
    FROM (
      SELECT a.changed_at FROM public.task_change_audit a
      WHERE a.task_id=v_task_id AND a.op='DELETE' AND a.owner_id=v_user
      UNION ALL
      SELECT ar.changed_at FROM public.task_change_audit_archive ar
      WHERE ar.task_id=v_task_id AND ar.op='DELETE' AND ar.owner_id=v_user
    ) AS deleted;
  END IF;

  IF v_tombstone_deleted IS NOT NULL OR v_deleted_evidence IS NOT NULL THEN
    v_result:=jsonb_build_object(
      'status','remote-newer','decision','rejected','reason','remote-tombstone',
      'operation_id',v_op_id,'task_id',v_task_id,
      'remote_updated_at',COALESCE(v_existing_updated,v_tombstone_deleted,v_deleted_evidence),
      'changed_fields',v_changed_fields
    );
    INSERT INTO public.sync_operation_log (
      operation_id,user_id,entity_type,entity_id,status,reject_reason,
      protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,
      payload_digest,result_payload
    ) VALUES (
      v_op_id,v_user,'task',v_task_id,'remote-newer','remote-tombstone',
      v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,
      v_payload_digest,v_result
    );
    RETURN v_result;
  END IF;

  -- Only an explicit restore (task_soft_delete with deletedAt NULL) may write
  -- over a soft-deleted row; any other intent is a stale partial write.
  IF v_existing_project_id IS NOT NULL AND v_existing_deleted IS NOT NULL
    AND COALESCE(NULLIF(v_task->>'write_intent',''),NULLIF(v_task->>'writeIntent',''),'task_full_upsert')
      IN ('task_full_upsert','task_text_update','task_structure_update','task_attachment_update')
  THEN
    v_result:=jsonb_build_object(
      'status','remote-newer','decision','rejected','reason','task_deleted',
      'operation_id',v_op_id,'task_id',v_task_id,
      'remote_updated_at',v_existing_updated,
      'changed_fields',v_changed_fields
    );
    INSERT INTO public.sync_operation_log (
      operation_id,user_id,entity_type,entity_id,status,reject_reason,
      protocol_version,deployment_epoch,deployment_target,client_git_sha,client_origin,
      payload_digest,result_payload
    ) VALUES (
      v_op_id,v_user,'task',v_task_id,'remote-newer','task_deleted',
      v_protocol,v_client_epoch,v_deployment_target,v_client_git,v_client_origin,
      v_payload_digest,v_result
    );
    RETURN v_result;
  END IF;

  IF v_existing_project_id IS NOT NULL
    AND v_local_updated IS NOT NULL
    AND v_existing_updated IS NOT NULL
    AND v_existing_updated > v_local_updated + v_skew_grace
  THEN$terminal$;
    v_old:=replace(v_old,chr(13) || chr(10),chr(10));
    v_new:=replace(v_new,chr(13) || chr(10),chr(10));
    v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
    IF v_count<>1 THEN
      RAISE EXCEPTION 'task delete boundary terminal marker count %',v_count;
    END IF;
    v_body:=replace(v_body,v_old,v_new);

    IF md5(v_body)<>v_expected_postimage THEN
      RAISE EXCEPTION 'task delete boundary postimage mismatch: %',md5(v_body);
    END IF;

    SELECT replace(pg_catalog.pg_get_functiondef(v_oid),chr(13) || chr(10),chr(10)) INTO v_definition;
    EXECUTE replace(v_definition,(SELECT replace(prosrc,chr(13) || chr(10),chr(10)) FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  END IF;

  -- A write-intent label without an explicit deletion field is not a restore.
  IF md5(v_body)<>v_expected_strict_postimage THEN
    v_old:=$explicit_restore$    AND COALESCE(NULLIF(v_task->>'write_intent',''),NULLIF(v_task->>'writeIntent',''),'task_full_upsert')
      IN ('task_full_upsert','task_text_update','task_structure_update','task_attachment_update')$explicit_restore$;
    v_new:=$explicit_restore$    AND (
      COALESCE(NULLIF(v_task->>'write_intent',''),NULLIF(v_task->>'writeIntent',''),'task_full_upsert')
        IS DISTINCT FROM 'task_soft_delete'
      OR (v_payload_deleted IS NULL
        AND COALESCE(v_task->'deletedAt',v_task->'deleted_at') IS DISTINCT FROM 'null'::jsonb)
      OR (v_task ? 'deletedAt' AND v_task ? 'deleted_at'
        AND v_task->'deletedAt' IS DISTINCT FROM v_task->'deleted_at')
    )$explicit_restore$;
    v_old:=replace(v_old,chr(13) || chr(10),chr(10));
    v_new:=replace(v_new,chr(13) || chr(10),chr(10));
    v_count:=(length(v_body)-length(replace(v_body,v_old,'')))/length(v_old);
    IF v_count<>1 THEN RAISE EXCEPTION 'task explicit restore marker count %',v_count; END IF;
    v_body:=replace(v_body,v_old,v_new);
    IF md5(v_body)<>v_expected_strict_postimage THEN
      RAISE EXCEPTION 'task explicit restore postimage mismatch: %',md5(v_body);
    END IF;
    SELECT replace(pg_catalog.pg_get_functiondef(v_oid),chr(13) || chr(10),chr(10)) INTO v_definition;
    EXECUTE replace(v_definition,(SELECT replace(prosrc,chr(13) || chr(10),chr(10)) FROM pg_catalog.pg_proc WHERE oid=v_oid),v_body);
  END IF;

  IF EXISTS(SELECT 1 FROM pg_catalog.pg_proc WHERE oid=v_oid AND (
      proowner IS DISTINCT FROM v_before_owner
      OR proacl IS DISTINCT FROM v_before_acl
      OR proconfig IS DISTINCT FROM v_before_config
      OR prosecdef IS DISTINCT FROM true
    ))
  THEN
    RAISE EXCEPTION 'task delete boundary changed non-body function metadata';
  END IF;
END;
$task_delete_boundary$;
COMMENT ON FUNCTION public.sync_upsert_task__unguarded_20260628(jsonb) IS
  'Owner/protocol/LWW task upsert; tombstone, delete-audit and soft-delete replay return a durable remote-newer receipt without mutating task data.';
NOTIFY pgrst,'reload schema';


-- Source migration 20261206070000_task_structure_revision.sql
-- Server-owned structural revision. This is a version counter, never an entity ID.
-- Foundation only: an inverse still requires an owner/operation-bound actual postimage receipt.
-- Content-only writes do not invalidate a structural receipt. Older writers cannot reset it.
DO $preflight$
DECLARE existing_function record; existing_column record;
BEGIN
  SELECT a.atttypid, a.attnotnull, a.attidentity, a.attgenerated, pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS default_value
    INTO existing_column FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid='public.tasks'::regclass AND a.attname='structure_revision' AND NOT a.attisdropped;
  IF FOUND AND (existing_column.atttypid IS DISTINCT FROM 'bigint'::regtype
    OR NOT existing_column.attnotnull OR existing_column.default_value IS DISTINCT FROM '0'
    OR existing_column.attidentity<>'' OR existing_column.attgenerated<>''
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid='public.tasks'::regclass
      AND c.contype='c' AND c.convalidated
      AND pg_catalog.pg_get_expr(c.conbin,c.conrelid)='(structure_revision >= 0)')) THEN
    RAISE EXCEPTION 'unreviewed tasks.structure_revision column contract';
  END IF;
  SELECT p.prosrc,p.prosecdef,p.proconfig,p.prorettype INTO existing_function
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='guard_task_structure_revision' AND p.pronargs=0;
  IF FOUND AND (pg_catalog.md5(pg_catalog.replace(existing_function.prosrc,chr(13)||chr(10),chr(10))) IS DISTINCT FROM '808dd2c164422291e9324227b0525f9c'
    OR existing_function.prosecdef OR existing_function.prorettype IS DISTINCT FROM 'trigger'::regtype
    OR existing_function.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[]) THEN
    RAISE EXCEPTION 'unreviewed guard_task_structure_revision function contract';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid='public.tasks'::regclass
    AND t.tgname='zz_task_structure_revision_guard' AND (t.tgtype<>23 OR t.tgenabled<>'O'
      OR t.tgattr::text<>'' OR t.tgqual IS NOT NULL OR t.tgnargs<>0
      OR t.tgfoid IS DISTINCT FROM pg_catalog.to_regprocedure('public.guard_task_structure_revision()'))) THEN
    RAISE EXCEPTION 'unreviewed zz_task_structure_revision_guard trigger contract';
  END IF;
END;
$preflight$;

ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS structure_revision bigint NOT NULL DEFAULT 0
  CHECK (structure_revision >= 0);
COMMENT ON COLUMN public.tasks.structure_revision IS
  'Server-owned monotonic structural version, not an entity ID; content-only writes preserve it. Legacy revision zero is not historical inverse evidence.';

CREATE OR REPLACE FUNCTION public.guard_task_structure_revision()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.structure_revision := 0;
  ELSIF ROW(NEW.project_id, NEW.parent_id, NEW.stage, NEW."order", NEW.rank, NEW.x, NEW.y, NEW.short_id, NEW.deleted_at, NEW.parking_meta)
    IS DISTINCT FROM ROW(OLD.project_id, OLD.parent_id, OLD.stage, OLD."order", OLD.rank, OLD.x, OLD.y, OLD.short_id, OLD.deleted_at, OLD.parking_meta) THEN
    NEW.structure_revision := OLD.structure_revision + 1;
  ELSE
    NEW.structure_revision := OLD.structure_revision;
  END IF;
  RETURN NEW;
END;
$function$;

-- Run after the existing normalization/validation BEFORE triggers, not only UPDATE OF:
-- the comparison must observe actual row changes, including legacy-writer omissions.
CREATE OR REPLACE TRIGGER zz_task_structure_revision_guard
BEFORE INSERT OR UPDATE ON public.tasks
FOR EACH ROW EXECUTE FUNCTION public.guard_task_structure_revision();
REVOKE ALL ON FUNCTION public.guard_task_structure_revision() FROM PUBLIC,anon,authenticated,service_role;
NOTIFY pgrst,'reload schema';

-- Source migration 20261207090000_connection_identity_version.sql
-- CONNECTION IDENTITY ROLLOUT (compatibility-first candidate, not yet published).
-- Missing rollout row means legacy: v1 writes keep the historical endpoint-unique
-- semantics and a capability header never changes the owner mode.
-- Only an explicit service_role rollout call may enable dual. Ordinary inserts,
-- legacy SQL, RPC replay and HTTP requests must never turn on floor 2.
-- Floor 2 is an audited hard gate, not part of normal connection writes.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.connection_identity_owner_floors (
  owner_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  floor SMALLINT NOT NULL DEFAULT 1 CHECK (floor IN (1, 2)),
  activated_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.connection_identity_owner_floors IS
  'Audited owner-level hard floor. Missing row means 1. Only service_role rollout may set floor 2.';
ALTER TABLE public.connection_identity_owner_floors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_identity_owner_floors FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.connection_identity_owner_floors FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.connection_identity_rollout (
  owner_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'legacy' CHECK (mode IN ('legacy', 'dual', 'hard')),
  reason TEXT,
  updated_by TEXT NOT NULL DEFAULT 'service_role',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.connection_identity_rollout IS
  'Owner rollout gate. Missing row means legacy. dual permits v2 writes while keeping legacy v1 compatible. hard additionally enables the irreversible floor-2 request gate.';
ALTER TABLE public.connection_identity_rollout ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_identity_rollout FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.connection_identity_rollout FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.connections
  ADD COLUMN IF NOT EXISTS identity_version SMALLINT NOT NULL DEFAULT 1;

DO $connection_identity_column$
DECLARE v_column RECORD;
BEGIN
  SELECT a.atttypid, a.attnotnull, a.attidentity, a.attgenerated,
         pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value
    INTO v_column
    FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
   WHERE a.attrelid='public.connections'::regclass
     AND a.attname='identity_version' AND NOT a.attisdropped;
  IF NOT FOUND
     OR v_column.atttypid IS DISTINCT FROM 'smallint'::regtype
     OR NOT v_column.attnotnull
     OR v_column.default_value IS DISTINCT FROM '1'
     OR v_column.attidentity <> '' OR v_column.attgenerated <> '' THEN
    RAISE EXCEPTION 'unreviewed connections.identity_version column contract';
  END IF;
END;
$connection_identity_column$;

DO $connection_identity_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid='public.connections'::regclass AND c.contype='c' AND c.convalidated
      AND pg_catalog.pg_get_expr(c.conbin,c.conrelid)='(identity_version = ANY (ARRAY[1, 2]))') THEN
    ALTER TABLE public.connections
      ADD CONSTRAINT connections_identity_version_check CHECK (identity_version IN (1,2));
  END IF;
END;
$connection_identity_check$;

-- Header is a capability declaration only. It never mutates rollout state.
CREATE OR REPLACE FUNCTION public.connection_identity_request_is_v2()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE(
    (current_setting('request.headers', true)::jsonb)->>'x-nanoflow-connection-identity' = '2',
    false
  );
$function$;

CREATE OR REPLACE FUNCTION public.connection_identity_request_is_service_role()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE(
    (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb)->>'role' = 'service_role',
    false
  );
$function$;

CREATE OR REPLACE FUNCTION public.connection_identity_request_can_write_v2()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT public.connection_identity_request_is_v2()
      OR public.connection_identity_request_is_service_role();
$function$;

CREATE OR REPLACE FUNCTION public.connection_identity_owner_mode()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE((
    SELECT r.mode
      FROM public.connection_identity_rollout r
     WHERE r.owner_id = auth.uid()
  ), 'legacy');
$function$;

CREATE OR REPLACE FUNCTION public.connection_identity_owner_floor()
RETURNS smallint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE((
    SELECT f.floor
      FROM public.connection_identity_owner_floors f
     WHERE f.owner_id = auth.uid()
  ), 1::smallint);
$function$;

-- Every legacy request takes the shared owner lock before reading mode. A hard
-- rollout takes the exclusive form, so an in-flight legacy request either
-- completes while the owner is still dual or observes hard after it commits.
CREATE OR REPLACE FUNCTION public.connection_identity_owner_floor_lock_shared()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE v_owner uuid := auth.uid();
BEGIN
  IF v_owner IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('nanoflow.connection.identity.floor'),
    hashtext(v_owner::text)
  );
END;
$function$;

-- Controlled rollout only. No ordinary connection write calls this function.
CREATE OR REPLACE FUNCTION public.set_connection_identity_rollout(
  p_owner_id uuid,
  p_mode text,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_floor smallint;
BEGIN
  IF NOT public.connection_identity_request_is_service_role() THEN
    RAISE EXCEPTION 'connection identity rollout requires service_role'
      USING ERRCODE='42501';
  END IF;
  IF p_owner_id IS NULL OR p_mode NOT IN ('legacy', 'dual', 'hard') THEN
    RAISE EXCEPTION 'invalid connection identity rollout'
      USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_owner_id) THEN
    RAISE EXCEPTION 'connection identity rollout owner missing'
      USING ERRCODE='23503';
  END IF;

  IF p_mode = 'hard' THEN
    PERFORM pg_advisory_xact_lock(
      hashtext('nanoflow.connection.identity.floor'),
      hashtext(p_owner_id::text)
    );
    INSERT INTO public.connection_identity_rollout(owner_id, mode, reason, updated_by, updated_at)
      VALUES (p_owner_id, 'hard', p_reason, 'service_role', now())
      ON CONFLICT (owner_id) DO UPDATE
        SET mode = 'hard', reason = EXCLUDED.reason,
            updated_by = 'service_role', updated_at = now();
    INSERT INTO public.connection_identity_owner_floors(owner_id, floor, activated_at, updated_at)
      VALUES (p_owner_id, 2, now(), now())
      ON CONFLICT (owner_id) DO UPDATE
        SET floor = 2,
            activated_at = COALESCE(public.connection_identity_owner_floors.activated_at, now()),
            updated_at = now();
    RETURN jsonb_build_object('owner_id', p_owner_id, 'mode', 'hard', 'floor', 2);
  END IF;

  SELECT f.floor INTO v_floor
    FROM public.connection_identity_owner_floors f
   WHERE f.owner_id = p_owner_id;
  IF v_floor = 2 THEN
    RAISE EXCEPTION 'connection identity hard floor cannot be lowered'
      USING ERRCODE='23514';
  END IF;

  INSERT INTO public.connection_identity_rollout(owner_id, mode, reason, updated_by, updated_at)
    VALUES (p_owner_id, p_mode, p_reason, 'service_role', now())
    ON CONFLICT (owner_id) DO UPDATE
      SET mode = EXCLUDED.mode, reason = EXCLUDED.reason,
          updated_by = 'service_role', updated_at = now();
  RETURN jsonb_build_object('owner_id', p_owner_id, 'mode', p_mode, 'floor', 1);
END;
$function$;

-- Owner-scoped capability read. Missing state, an unauth caller or a read error
-- fails closed to legacy in the client; it never has a side effect.
CREATE OR REPLACE FUNCTION public.get_connection_identity_capability()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  WITH state AS (
    SELECT public.connection_identity_owner_mode() AS mode,
           public.connection_identity_owner_floor() AS floor
  )
  SELECT jsonb_build_object(
    'mode', s.mode,
    'floor', s.floor,
    'v2_write_allowed', s.mode IN ('dual', 'hard')
  )
  FROM state s;
$function$;

-- Legacy requests are admitted in legacy and dual. Only hard mode rejects a
-- request without the v2 header. The shared lock is taken before mode/floor reads.
CREATE OR REPLACE FUNCTION public.enforce_connection_identity_request()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_owner uuid := auth.uid();
  v_role text := COALESCE(
    (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb)->>'role',
    ''
  );
  v_mode text;
  v_floor smallint;
BEGIN
  IF v_owner IS NULL OR v_role = 'service_role' THEN
    RETURN;
  END IF;
  IF public.connection_identity_request_is_v2() THEN
    RETURN;
  END IF;
  PERFORM public.connection_identity_owner_floor_lock_shared();
  v_mode := public.connection_identity_owner_mode();
  IF v_mode <> 'hard' THEN
    RETURN;
  END IF;
  v_floor := public.connection_identity_owner_floor();
  IF v_floor >= 2 THEN
    RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';
  END IF;
  RAISE EXCEPTION 'connection identity hard rollout is missing floor 2'
    USING ERRCODE='P0001';
END;
$function$;

-- RLS must not expose v2 siblings to legacy requests. A v2-capable client sees
-- both versions; service_role bypasses RLS for maintenance.
CREATE OR REPLACE FUNCTION public.connection_identity_row_visible(p_identity_version smallint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE(p_identity_version, 1) = 1
      OR public.connection_identity_request_is_v2();
$function$;

REVOKE ALL ON FUNCTION public.connection_identity_request_is_v2() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_request_is_service_role() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_request_can_write_v2() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_owner_mode() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_owner_floor() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_owner_floor_lock_shared() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_connection_identity_rollout(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_connection_identity_capability() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.enforce_connection_identity_request() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.connection_identity_row_visible(smallint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.connection_identity_row_visible(smallint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_connection_identity_capability() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_connection_identity_rollout(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.enforce_connection_identity_request()
  TO anon, authenticated, service_role, authenticator;

-- Install only when authenticator has no other pre-request hook. A conflicting
-- unknown external hook is a HOLD, never overwritten.
DO $connection_identity_hook$
DECLARE v_config text[];
BEGIN
  SELECT rolconfig INTO v_config FROM pg_roles WHERE rolname='authenticator';
  IF EXISTS (SELECT 1 FROM unnest(COALESCE(v_config, ARRAY[]::text[])) item
             WHERE item LIKE 'pgrst.db_pre_request=%') THEN
    IF NOT EXISTS (SELECT 1 FROM unnest(v_config) item
                   WHERE item = 'pgrst.db_pre_request=public.enforce_connection_identity_request') THEN
      RAISE EXCEPTION 'connection identity hook HOLD: authenticator already has an unknown pgrst.db_pre_request';
    END IF;
  ELSE
    ALTER ROLE authenticator SET pgrst.db_pre_request = 'public.enforce_connection_identity_request';
  END IF;
END;
$connection_identity_hook$;
NOTIFY pgrst, 'reload config';

-- Patch only the exact reviewed live helper body. This keeps v2 endpoint
-- tombstones independent while preserving the legacy endpoint uniqueness rule.
DO $connection_identity_rpc$
DECLARE
  v_fn oid := pg_catalog.to_regprocedure('public.sync_upsert_connection__unguarded_20260628(jsonb)');
  v_definition text;
  v_body text;
  v_after text;
  v_expected text;
  v_version_anchor text := '  v_local_deleted TIMESTAMPTZ := NULLIF(payload->''connection''->>''deleted_at'', '''')::TIMESTAMPTZ;';
  v_version_decl text := v_version_anchor || chr(10) || '  v_identity_version SMALLINT := COALESCE((v_conn->>''identity_version'')::SMALLINT, 1);';
  v_tombstone_anchor text := '  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness THEN';
  v_tombstone_guard text := '  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness' || chr(10) || '    AND v_identity_version = 1 THEN';
  v_columns_anchor text := 'INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at)';
  v_columns_patched text := 'INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at, identity_version)';
  v_values_anchor text := '    NULLIF(v_conn->>''deleted_at'', '''')::TIMESTAMPTZ,' || chr(10) || '    NOW()';
  v_values_patched text := '    NULLIF(v_conn->>''deleted_at'', '''')::TIMESTAMPTZ,' || chr(10) || '    NOW(),' || chr(10) || '    v_identity_version';
  v_update_anchor text := '        updated_at = NOW()';
  v_update_patched text := v_update_anchor || ',' || chr(10) || '        identity_version = GREATEST(c.identity_version, EXCLUDED.identity_version)';
  v_floor_anchor text := '  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted';
  v_floor_guard text := '  IF public.connection_identity_owner_floor() = 2' || chr(10)
    || '    AND NOT public.connection_identity_request_is_v2() THEN' || chr(10)
    || '    RAISE EXCEPTION ''UPGRADE_REQUIRED'' USING ERRCODE=''P0001'';' || chr(10)
    || '  END IF;' || chr(10);
BEGIN
  IF v_fn IS NULL THEN RAISE EXCEPTION 'connection upsert helper missing'; END IF;
  SELECT replace(pg_catalog.pg_get_functiondef(v_fn),chr(13)||chr(10),chr(10)),
         replace(p.prosrc,chr(13)||chr(10),chr(10))
    INTO v_definition,v_body FROM pg_catalog.pg_proc p WHERE p.oid=v_fn;
  IF position(v_version_decl IN v_body) > 0
     AND (length(v_body)-length(replace(v_body,v_tombstone_guard,'')))/length(v_tombstone_guard)=2
     AND position(v_columns_patched IN v_body)>0
     AND position(v_values_patched IN v_body)>0
     AND position(v_update_patched IN v_body)>0
     AND position(v_floor_guard IN v_body)>0 THEN
    RAISE NOTICE 'connection identity RPC already at reviewed postimage';
    RETURN;
  END IF;
  IF pg_catalog.md5(v_body) <> 'fdcb737166c84f502f2a1f4c551bd8f2' THEN
    RAISE EXCEPTION 'unreviewed connection upsert preimage: %', pg_catalog.md5(v_body);
  END IF;
  IF (length(v_definition)-length(replace(v_definition,v_version_anchor,'')))/length(v_version_anchor)<>1
     OR (length(v_definition)-length(replace(v_definition,v_tombstone_anchor,'')))/length(v_tombstone_anchor)<>2
     OR (length(v_definition)-length(replace(v_definition,v_columns_anchor,'')))/length(v_columns_anchor)<>1
     OR (length(v_definition)-length(replace(v_definition,v_values_anchor,'')))/length(v_values_anchor)<>1
     OR (length(v_definition)-length(replace(v_definition,v_update_anchor,'')))/length(v_update_anchor)<>1
     OR (length(v_definition)-length(replace(v_definition,v_floor_anchor,'')))/length(v_floor_anchor)<>1 THEN
    RAISE EXCEPTION 'connection identity patch anchors do not match the reviewed live body';
  END IF;
  v_expected := replace(replace(replace(replace(replace(
    v_body,
    v_version_anchor,v_version_decl),
    v_tombstone_anchor,v_tombstone_guard),
    v_columns_anchor,v_columns_patched),
    v_values_anchor,v_values_patched),
    v_update_anchor,v_update_patched);
  v_expected := replace(v_expected, v_floor_anchor, v_floor_guard || v_floor_anchor);
  v_definition := replace(v_definition,v_version_anchor,v_version_decl);
  v_definition := replace(v_definition,v_tombstone_anchor,v_tombstone_guard);
  v_definition := replace(v_definition,v_columns_anchor,v_columns_patched);
  v_definition := replace(v_definition,v_values_anchor,v_values_patched);
  v_definition := replace(v_definition,v_update_anchor,v_update_patched);
  v_definition := replace(v_definition, v_floor_anchor, v_floor_guard || v_floor_anchor);
  EXECUTE v_definition;
  SELECT replace(p.prosrc,chr(13)||chr(10),chr(10)) INTO v_after FROM pg_catalog.pg_proc p WHERE p.oid=v_fn;
  IF v_after IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'connection identity RPC postimage mismatch: expected %, got %',
      pg_catalog.md5(v_expected), pg_catalog.md5(v_after);
  END IF;
END;
$connection_identity_rpc$;

-- v1 keeps the historical endpoint uniqueness. v2 rows are excluded, so two
-- independent ids may share endpoints without collapsing either relation.
DROP INDEX IF EXISTS public.uq_connections_project_source_target_active;
CREATE UNIQUE INDEX IF NOT EXISTS uq_connections_project_source_target_active_v1
  ON public.connections (project_id, source_id, target_id)
  WHERE deleted_at IS NULL AND identity_version = 1;

CREATE INDEX IF NOT EXISTS idx_connections_project_source_target
  ON public.connections (project_id, source_id, target_id);

-- A v2 write requires an explicit dual/hard owner rollout. A legacy writer may
-- not promote, downgrade, delete, or relink onto an active v2 relation.
CREATE OR REPLACE FUNCTION public.guard_connection_identity_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_mode text := public.connection_identity_owner_mode();
  v_service boolean := public.connection_identity_request_is_service_role();
  v_can_write_v2 boolean := public.connection_identity_request_can_write_v2();
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.identity_version = 2 AND NOT v_can_write_v2 THEN
      RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';
    END IF;
    IF OLD.identity_version = 2 AND NOT v_service AND v_mode NOT IN ('dual', 'hard') THEN
      RAISE EXCEPTION 'CONNECTION_IDENTITY_NOT_ENABLED' USING ERRCODE='P0001';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.identity_version NOT IN (1, 2) THEN
    RAISE EXCEPTION 'invalid connection identity version' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.identity_version = 2 AND NEW.identity_version <> 2 THEN
      RAISE EXCEPTION 'connection identity version cannot be downgraded' USING ERRCODE='23514';
    END IF;
    IF NEW.identity_version = 2 AND OLD.identity_version <> 2 THEN
      RAISE EXCEPTION 'connection identity version cannot be promoted' USING ERRCODE='23514';
    END IF;
    IF OLD.identity_version = 2 AND NOT v_can_write_v2 THEN
      RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';
    END IF;
  END IF;

  IF NEW.identity_version = 2 THEN
    IF NOT v_can_write_v2 THEN
      RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';
    END IF;
    IF NOT v_service AND v_mode NOT IN ('dual', 'hard') THEN
      RAISE EXCEPTION 'CONNECTION_IDENTITY_NOT_ENABLED' USING ERRCODE='P0001';
    END IF;
  ELSIF NOT v_can_write_v2 AND (
    (TG_OP = 'INSERT'
      AND NOT EXISTS (
        SELECT 1 FROM public.connections same
         WHERE same.id = NEW.id
      )
      AND EXISTS (
       SELECT 1 FROM public.connections c
        WHERE c.project_id = NEW.project_id
          AND c.source_id = NEW.source_id
          AND c.target_id = NEW.target_id
          AND c.deleted_at IS NULL
          AND c.identity_version = 2
          AND c.id <> NEW.id
      ))
    OR (TG_OP = 'UPDATE'
      AND (OLD.source_id IS DISTINCT FROM NEW.source_id OR OLD.target_id IS DISTINCT FROM NEW.target_id)
      AND EXISTS (
        SELECT 1 FROM public.connections c
         WHERE c.project_id = NEW.project_id
           AND c.source_id = NEW.source_id
           AND c.target_id = NEW.target_id
           AND c.deleted_at IS NULL
           AND c.identity_version = 2
           AND c.id <> NEW.id
      ))
  ) THEN
    RAISE EXCEPTION 'connection endpoint identity conflict' USING ERRCODE='23505';
  END IF;

  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS zz_connection_identity_version_guard ON public.connections;
CREATE TRIGGER zz_connection_identity_version_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.connections
  FOR EACH ROW EXECUTE FUNCTION public.guard_connection_identity_version();
REVOKE ALL ON FUNCTION public.guard_connection_identity_version() FROM PUBLIC,anon,authenticated,service_role;

-- Legacy requests see only v1 rows. A v2-capable client sees v1 and v2.
-- UPDATE/DELETE policies prevent a legacy caller from targeting v2 by id even
-- if a stale local projection contains that id.
DROP POLICY IF EXISTS "connections owner select" ON public.connections;
DROP POLICY IF EXISTS "connections owner insert" ON public.connections;
DROP POLICY IF EXISTS "connections owner update" ON public.connections;
DROP POLICY IF EXISTS "connections owner delete" ON public.connections;
DROP POLICY IF EXISTS connections_select_optimized ON public.connections;
DROP POLICY IF EXISTS connections_insert_optimized ON public.connections;
DROP POLICY IF EXISTS connections_update_optimized ON public.connections;
DROP POLICY IF EXISTS connections_delete_optimized ON public.connections;
DROP POLICY IF EXISTS connections_owner_select ON public.connections;
DROP POLICY IF EXISTS connections_owner_insert ON public.connections;
DROP POLICY IF EXISTS connections_owner_update ON public.connections;
DROP POLICY IF EXISTS connections_owner_delete ON public.connections;
DROP POLICY IF EXISTS connections_identity_select ON public.connections;
DROP POLICY IF EXISTS connections_identity_insert ON public.connections;
DROP POLICY IF EXISTS connections_identity_update ON public.connections;
DROP POLICY IF EXISTS connections_identity_delete ON public.connections;

CREATE POLICY connections_identity_select ON public.connections
  FOR SELECT TO authenticated
  USING (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  );
CREATE POLICY connections_identity_insert ON public.connections
  FOR INSERT TO authenticated
  WITH CHECK (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  );
CREATE POLICY connections_identity_update ON public.connections
  FOR UPDATE TO authenticated
  USING (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  )
  WITH CHECK (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  );
CREATE POLICY connections_identity_delete ON public.connections
  FOR DELETE TO authenticated
  USING (
    public.user_is_project_owner(project_id)
    AND public.connection_identity_row_visible(identity_version)
  );

COMMENT ON COLUMN public.connections.identity_version IS
  '1 = legacy endpoint-unique relation; 2 = explicit independent relation identity (monotonic, never downgraded).';

NOTIFY pgrst, 'reload schema';


-- Source migration 20261207110000_task_structure_keep_children_manifest.sql
-- Operation-bound structural pre/post manifest for keep-children deletes.
-- Candidate only: requires 20261206070000_task_structure_revision.sql.
-- This migration does not alter legacy sync_delete_tasks or client transport.
--
-- A manifest is trustworthy only when:
--   * the owner comes from auth.uid(), never from the payload;
--   * every member preimage is read under row lock inside this transaction;
--   * every member matches its explicit expected pre structure_revision;
--   * exactly the declared member set changes, with no missing or extra rows;
--   * forward and restore are each one database transaction.
-- Full task rows, title, content, attachments, tags and attention metadata are
-- deliberately not stored: restore writes structure fields only.

DO $preflight$
BEGIN
  IF to_regclass('public.tasks') IS NULL OR to_regclass('public.projects') IS NULL THEN
    RAISE EXCEPTION '20261207110000 requires public.tasks and public.projects';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.tasks'::regclass
      AND a.attname = 'structure_revision'
      AND NOT a.attisdropped
      AND a.atttypid = 'bigint'::regtype
      AND a.attnotnull
  ) THEN
    RAISE EXCEPTION '20261207110000 requires 20261206070000_task_structure_revision.sql';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.tasks'::regclass
      AND t.tgname = 'zz_task_structure_revision_guard'
      AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION '20261207110000 requires the enabled structure revision trigger';
  END IF;
END;
$preflight$;

-- The global connection resurrection guard stays fail-closed for normal sync writes.
-- A keep-children restore may clear connection.deleted_at only while the trusted
-- SECURITY DEFINER restore function is executing as the manifest-table owner and
-- only for the exact connection ids pre-authorized in this transaction.
--
-- Reviewed-source gate: replace only the exact production preimage
-- (body_md5=7c2379ec42612b40d67ef36dd6f31951) or the exact postimage emitted by
-- this migration (body_md5=9dd156243dc3fb13d1f23839e5a52748). Unknown drift
-- fails closed before the global guard is rewritten.
DO $resurrection_guard_source_gate$
DECLARE
  v_oid OID := pg_catalog.to_regprocedure('public.prevent_soft_deleted_row_resurrection()');
  v_md5 TEXT;
  v_config TEXT;
  v_owner TEXT;
  v_security BOOLEAN;
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'prevent_soft_deleted_row_resurrection() is missing; review required';
  END IF;
  SELECT pg_catalog.md5(p.prosrc),
         pg_catalog.replace(COALESCE(pg_catalog.array_to_string(p.proconfig, ','), ''), ' ', ''),
         pg_catalog.pg_get_userbyid(p.proowner),
         p.prosecdef
    INTO v_md5, v_config, v_owner, v_security
    FROM pg_catalog.pg_proc p
   WHERE p.oid = v_oid;
  IF v_security IS DISTINCT FROM FALSE
    OR v_owner IS DISTINCT FROM 'postgres'
    OR v_config NOT IN ('search_path=public,pg_temp', 'search_path=pg_catalog,pg_temp')
    OR v_md5 NOT IN (
      '7c2379ec42612b40d67ef36dd6f31951',
      '9dd156243dc3fb13d1f23839e5a52748'
    ) THEN
    RAISE EXCEPTION 'prevent_soft_deleted_row_resurrection source drift; review required'
      USING DETAIL = pg_catalog.format(
        'md5=%s config=%s owner=%s secdef=%s', v_md5, v_config, v_owner, v_security
      );
  END IF;
  IF pg_catalog.has_function_privilege('anon', v_oid, 'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE')
    OR pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'prevent_soft_deleted_row_resurrection ACL drift; review required';
  END IF;
END;
$resurrection_guard_source_gate$;

CREATE OR REPLACE FUNCTION public.prevent_soft_deleted_row_resurrection()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    IF TG_TABLE_NAME = 'connections'
      AND current_user = (
        SELECT pg_catalog.pg_get_userbyid(c.relowner)
        FROM pg_catalog.pg_class c
        WHERE c.oid = 'public.task_structure_operation_manifests'::REGCLASS
      )
      AND NEW.id::TEXT = ANY (
        pg_catalog.string_to_array(
          COALESCE(pg_catalog.current_setting('nanoflow.connection_structure_restore_ids', true), ''),
          ','
        )
      )
    THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'soft-deleted % row cannot be resurrected via sync write', TG_TABLE_NAME
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.format('id=%s old_deleted_at=%s', COALESCE(NEW.id::TEXT, '<unknown>'), OLD.deleted_at::TEXT),
            HINT = 'Pull latest remote state instead of clearing deleted_at.';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.prevent_soft_deleted_row_resurrection() FROM PUBLIC, anon, authenticated, service_role;

DO $resurrection_guard_postimage$
DECLARE
  v_md5 TEXT;
BEGIN
  SELECT pg_catalog.md5(p.prosrc) INTO v_md5
    FROM pg_catalog.pg_proc p
   WHERE p.oid = pg_catalog.to_regprocedure('public.prevent_soft_deleted_row_resurrection()');
  IF v_md5 IS DISTINCT FROM '9dd156243dc3fb13d1f23839e5a52748' THEN
    RAISE EXCEPTION 'prevent_soft_deleted_row_resurrection postimage mismatch'
      USING DETAIL = pg_catalog.format('md5=%s', v_md5);
  END IF;
END;
$resurrection_guard_postimage$;

CREATE TABLE IF NOT EXISTS public.task_structure_operation_manifests (
  operation_id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind = 'keep-children'),
  request_digest TEXT NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  manifest_digest TEXT NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  member_count INTEGER NOT NULL CONSTRAINT task_structure_operation_manifests_member_count_min CHECK (member_count >= 1),
  connection_count INTEGER NOT NULL DEFAULT 0 CHECK (connection_count >= 0),
  connection_manifest JSONB NOT NULL DEFAULT '[]'::JSONB CHECK (jsonb_typeof(connection_manifest) = 'array'),
  status TEXT NOT NULL CHECK (status IN ('applied', 'restored')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  restored_at TIMESTAMPTZ,
  restore_operation_id UUID,
  restore_request_digest TEXT CHECK (
    restore_request_digest IS NULL OR restore_request_digest ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT task_structure_operation_manifests_restore_shape CHECK (
    (status = 'applied' AND restored_at IS NULL AND restore_operation_id IS NULL
      AND restore_request_digest IS NULL)
    OR
    (status = 'restored' AND restored_at IS NOT NULL AND restore_operation_id IS NOT NULL
      AND restore_request_digest IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS public.task_structure_operation_members (
  operation_id UUID NOT NULL
    REFERENCES public.task_structure_operation_manifests(operation_id) ON DELETE CASCADE,
  task_id UUID NOT NULL,
  pre_structure_revision BIGINT NOT NULL CHECK (pre_structure_revision >= 0),
  post_structure_revision BIGINT NOT NULL,
  pre_parent_id UUID,
  pre_stage INTEGER,
  pre_order INTEGER,
  pre_rank NUMERIC,
  pre_x NUMERIC,
  pre_y NUMERIC,
  pre_short_id VARCHAR(20),
  pre_deleted_at TIMESTAMPTZ,
  pre_parking_meta JSONB,
  post_parent_id UUID,
  post_stage INTEGER,
  post_order INTEGER,
  post_rank NUMERIC,
  post_x NUMERIC,
  post_y NUMERIC,
  post_short_id VARCHAR(20),
  post_deleted_at TIMESTAMPTZ,
  post_parking_meta JSONB,
  PRIMARY KEY (operation_id, task_id),
  CONSTRAINT task_structure_operation_members_revision_forward
    CHECK (post_structure_revision > pre_structure_revision),
  CONSTRAINT task_structure_operation_members_structural_change CHECK (
    ROW(pre_parent_id, pre_stage, pre_order, pre_rank, pre_x, pre_y, pre_short_id, pre_deleted_at, pre_parking_meta)
      IS DISTINCT FROM
    ROW(post_parent_id, post_stage, post_order, post_rank, post_x, post_y, post_short_id, post_deleted_at, post_parking_meta)
  )
);

ALTER TABLE public.task_structure_operation_members
  ADD COLUMN IF NOT EXISTS pre_parking_meta JSONB,
  ADD COLUMN IF NOT EXISTS post_parking_meta JSONB;

ALTER TABLE public.task_structure_operation_manifests
  ADD COLUMN IF NOT EXISTS connection_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS connection_manifest JSONB NOT NULL DEFAULT '[]'::JSONB;

ALTER TABLE public.task_structure_operation_manifests
  DROP CONSTRAINT IF EXISTS task_structure_operation_manifests_member_count_check,
  DROP CONSTRAINT IF EXISTS task_structure_operation_manifests_member_count_min;
ALTER TABLE public.task_structure_operation_manifests
  ADD CONSTRAINT task_structure_operation_manifests_member_count_min CHECK (member_count >= 1);

ALTER TABLE public.task_structure_operation_members
  DROP CONSTRAINT IF EXISTS task_structure_operation_members_structural_change;
ALTER TABLE public.task_structure_operation_members
  ADD CONSTRAINT task_structure_operation_members_structural_change CHECK (
    ROW(pre_parent_id, pre_stage, pre_order, pre_rank, pre_x, pre_y, pre_short_id, pre_deleted_at, pre_parking_meta)
      IS DISTINCT FROM
    ROW(post_parent_id, post_stage, post_order, post_rank, post_x, post_y, post_short_id, post_deleted_at, post_parking_meta)
  );

CREATE INDEX IF NOT EXISTS idx_task_structure_manifests_owner_project
  ON public.task_structure_operation_manifests (owner_id, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_structure_manifests_project_id
  ON public.task_structure_operation_manifests (project_id);
CREATE INDEX IF NOT EXISTS idx_task_structure_members_task
  ON public.task_structure_operation_members (task_id);

ALTER TABLE public.task_structure_operation_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_structure_operation_manifests FORCE ROW LEVEL SECURITY;
ALTER TABLE public.task_structure_operation_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_structure_operation_members FORCE ROW LEVEL SECURITY;
-- FORCE RLS applies even to the table owner. SECURITY DEFINER functions may
-- write only when their owner has BYPASSRLS (or is superuser); the post-create
-- preflight below refuses deployment instead of silently weakening FORCE.
-- Policies below are bound to the actual function owner, not a hard-coded role.
DROP POLICY IF EXISTS task_structure_manifests_owner_access
  ON public.task_structure_operation_manifests;
DROP POLICY IF EXISTS task_structure_members_owner_access
  ON public.task_structure_operation_members;

REVOKE ALL ON TABLE public.task_structure_operation_manifests
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.task_structure_operation_members
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.task_structure_manifest_digest(
  p_owner_id UUID,
  p_project_id UUID,
  p_operation_id UUID,
  p_kind TEXT,
  p_body JSONB
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
  SELECT encode(extensions.digest(
    convert_to(
      jsonb_build_object(
        'owner_id', p_owner_id,
        'project_id', p_project_id,
        'operation_id', p_operation_id,
        'kind', p_kind,
        'body', p_body
      )::text,
      'UTF8'
    ),
    'sha256'
  ), 'hex');
$function$;

REVOKE ALL ON FUNCTION public.task_structure_manifest_digest(uuid, uuid, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- Validate the caller declaration without touching business rows.
DROP FUNCTION IF EXISTS public.task_structure_validate_members(jsonb);
CREATE OR REPLACE FUNCTION public.task_structure_validate_members(p_members JSONB)
RETURNS TABLE (
  task_id UUID,
  expected_pre_revision BIGINT,
  pre_parent_id UUID,
  pre_stage INTEGER,
  pre_order INTEGER,
  pre_rank NUMERIC,
  pre_x NUMERIC,
  pre_y NUMERIC,
  pre_short_id VARCHAR(20),
  pre_deleted_at TIMESTAMPTZ,
  pre_parking_meta JSONB,
  post_parent_id UUID,
  post_stage INTEGER,
  post_order INTEGER,
  post_rank NUMERIC,
  post_x NUMERIC,
  post_y NUMERIC,
  post_short_id VARCHAR(20),
  post_deleted_at TIMESTAMPTZ,
  post_parking_meta JSONB
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_count INTEGER;
  v_distinct INTEGER;
BEGIN
  IF p_members IS NULL OR jsonb_typeof(p_members) <> 'array'
    OR jsonb_array_length(p_members) < 1 THEN
    RAISE EXCEPTION 'keep-children member-set-incomplete' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_members) item
    WHERE jsonb_typeof(item) <> 'object'
  ) THEN
    RAISE EXCEPTION 'keep-children member must be an object' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_members) item
    WHERE NOT (item ?& ARRAY[
      'task_id','expected_pre_revision','parent_id','stage','order','rank','x','y','short_id','deleted_at','parking_meta',
      'post_parent_id','post_stage','post_order','post_rank','post_x','post_y','post_short_id','post_deleted_at','post_parking_meta'
    ])
  ) THEN
    RAISE EXCEPTION 'keep-children member is missing pre/post fields' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_members) item
    WHERE jsonb_typeof(item->'parking_meta') NOT IN ('object','null')
       OR jsonb_typeof(item->'post_parking_meta') NOT IN ('object','null')
  ) THEN
    RAISE EXCEPTION 'keep-children parking metadata must be object or null' USING ERRCODE = '22023';
  END IF;
  SELECT count(*), count(DISTINCT item->>'task_id')
    INTO v_count, v_distinct
  FROM jsonb_array_elements(p_members) item;
  IF v_count <> v_distinct THEN
    RAISE EXCEPTION 'keep-children duplicate member task_id' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT
    (item->>'task_id')::UUID,
    (item->>'expected_pre_revision')::BIGINT,
    NULLIF(item->>'parent_id', '')::UUID,
    NULLIF(item->>'stage', '')::INTEGER,
    (item->>'order')::INTEGER,
    (item->>'rank')::NUMERIC,
    (item->>'x')::NUMERIC,
    (item->>'y')::NUMERIC,
    NULLIF(item->>'short_id', '')::VARCHAR(20),
    NULLIF(item->>'deleted_at', '')::TIMESTAMPTZ,
    NULLIF(item->'parking_meta', 'null'::JSONB),
    NULLIF(item->>'post_parent_id', '')::UUID,
    NULLIF(item->>'post_stage', '')::INTEGER,
    (item->>'post_order')::INTEGER,
    (item->>'post_rank')::NUMERIC,
    (item->>'post_x')::NUMERIC,
    (item->>'post_y')::NUMERIC,
    NULLIF(item->>'post_short_id', '')::VARCHAR(20),
    NULLIF(item->>'post_deleted_at', '')::TIMESTAMPTZ,
    NULLIF(item->'post_parking_meta', 'null'::JSONB)
  FROM jsonb_array_elements(p_members) AS item;
END;
$function$;

REVOKE ALL ON FUNCTION public.task_structure_validate_members(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.task_structure_assert_valid_tree(p_project_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_active_count BIGINT;
  v_walk_count BIGINT;
  v_max_depth INTEGER;
BEGIN
  SELECT count(*) INTO v_active_count FROM public.tasks
  WHERE project_id = p_project_id AND deleted_at IS NULL;
  WITH RECURSIVE walk(id, parent_id, stage, depth, path) AS (
    SELECT t.id, t.parent_id, t.stage, 1, ARRAY[t.id]
    FROM public.tasks t
    WHERE t.project_id = p_project_id AND t.deleted_at IS NULL AND t.parent_id IS NULL
    UNION ALL
    SELECT c.id, c.parent_id, c.stage, w.depth + 1, w.path || c.id
    FROM walk w
    JOIN public.tasks c ON c.parent_id = w.id AND c.project_id = p_project_id AND c.deleted_at IS NULL
    WHERE w.depth < 100 AND NOT c.id = ANY(w.path)
  )
  SELECT count(*), COALESCE(max(depth), 0) INTO v_walk_count, v_max_depth FROM walk;
  IF v_walk_count <> v_active_count THEN
    RAISE EXCEPTION 'task structure tree has cycle/orphan/cross-project parent' USING ERRCODE = 'P0001';
  END IF;
  IF v_max_depth > 100 THEN
    RAISE EXCEPTION 'task structure tree exceeds max depth 100' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.tasks c JOIN public.tasks p
      ON p.id = c.parent_id AND p.project_id = c.project_id
    WHERE c.project_id = p_project_id AND c.deleted_at IS NULL AND p.deleted_at IS NULL
      AND c.stage IS NOT NULL AND p.stage IS NOT NULL AND c.stage <> p.stage + 1
  ) THEN
    RAISE EXCEPTION 'task structure tree has invalid stage depth' USING ERRCODE = 'P0001';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.task_structure_assert_valid_tree(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Forward: one transaction applies the complete keep-children structure and
-- writes the actual pre/post manifest. No caller-supplied preimage is trusted;
-- the declared structure values are compared with the locked actual rows.
CREATE OR REPLACE FUNCTION public.sync_apply_task_structure_keep_children_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_deleted_task_id UUID := NULLIF(payload->>'deleted_task_id', '')::UUID;
  v_members JSONB := payload->'members';
  v_connections JSONB := COALESCE(payload->'connections', '[]'::JSONB);
  v_request_digest TEXT;
  v_existing public.task_structure_operation_manifests%ROWTYPE;
  v_count INTEGER;
  v_declared_count INTEGER;
  v_actual_count INTEGER;
  v_direct_child_count INTEGER;
  v_changed_count INTEGER;
  v_connection_count INTEGER;
  v_actual_connection_count INTEGER;
  v_connection_manifest JSONB := '[]'::JSONB;
  v_pre_parent_id UUID;
  v_pre_parent_stage INTEGER;
  v_manifest_digest TEXT;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_deployment_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
BEGIN
  IF v_owner IS NULL OR v_project_id IS NULL OR v_operation_id IS NULL OR v_deleted_task_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  DROP TABLE IF EXISTS pg_temp._declared_members;
  CREATE TEMP TABLE _declared_members ON COMMIT DROP AS
  SELECT * FROM public.task_structure_validate_members(v_members);
  SELECT count(*) INTO v_declared_count FROM pg_temp._declared_members;
  IF v_declared_count < 1 THEN
    RAISE EXCEPTION 'keep-children member-set-incomplete' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_temp._declared_members m WHERE m.task_id = v_deleted_task_id) THEN
    RAISE EXCEPTION 'deleted_task_id must be a member' USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(v_connections) <> 'array'
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_connections) item
      WHERE jsonb_typeof(item) <> 'object' OR NOT (item ? 'connection_id')
    ) THEN
    RAISE EXCEPTION 'keep-children connections must be concrete objects' USING ERRCODE = '22023';
  END IF;
  DROP TABLE IF EXISTS pg_temp._declared_connections;
  CREATE TEMP TABLE _declared_connections ON COMMIT DROP AS
  SELECT DISTINCT (item->>'connection_id')::UUID AS connection_id
  FROM jsonb_array_elements(v_connections) AS item;
  IF (SELECT count(*) FROM pg_temp._declared_connections) <> jsonb_array_length(v_connections) THEN
    RAISE EXCEPTION 'keep-children duplicate connection_id' USING ERRCODE = '22023';
  END IF;

  v_request_digest := public.task_structure_manifest_digest(
    v_owner, v_project_id, v_operation_id, 'keep-children',
    jsonb_build_object(
      'members', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'task_id', m.task_id,
          'expected_pre_revision', m.expected_pre_revision::text,
          'parent_id', m.pre_parent_id, 'stage', m.pre_stage, 'order', m.pre_order,
          'rank', m.pre_rank, 'x', m.pre_x, 'y', m.pre_y, 'short_id', m.pre_short_id,
          'deleted_at', m.pre_deleted_at, 'parking_meta', m.pre_parking_meta,
          'post_parent_id', m.post_parent_id, 'post_stage', m.post_stage, 'post_order', m.post_order,
          'post_rank', m.post_rank, 'post_x', m.post_x, 'post_y', m.post_y,
          'post_short_id', m.post_short_id, 'post_deleted_at', m.post_deleted_at,
          'post_parking_meta', m.post_parking_meta
        ) ORDER BY m.task_id)
        FROM pg_temp._declared_members m
      ), '[]'::jsonb),
      'connections', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('connection_id', c.connection_id) ORDER BY c.connection_id)
        FROM pg_temp._declared_connections c
      ), '[]'::jsonb)
    )
  );

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_operation_id::text, 0));

  SELECT * INTO v_existing FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id FOR UPDATE;
  IF FOUND THEN
    IF v_existing.owner_id <> v_owner OR v_existing.project_id <> v_project_id OR v_existing.kind <> 'keep-children' THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_identity_mismatch');
    END IF;
    IF v_existing.request_digest <> v_request_digest THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_payload_mismatch');
    END IF;
    IF v_existing.status = 'restored' THEN
      RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_already_restored', 'operation_id', v_operation_id);
    END IF;
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status,
      protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload
    ) VALUES (
      v_operation_id, v_owner, 'task-structure-keep-children', v_project_id, 'idempotent-replay',
      v_protocol, v_deployment_epoch, v_deployment_target, v_client_git, v_client_origin,
      jsonb_build_object(
        'status', 'idempotent-replay', 'operation_id', v_operation_id, 'project_id', v_project_id,
        'member_count', v_existing.member_count, 'connection_count', v_existing.connection_count,
        'request_digest', v_existing.request_digest, 'manifest_digest', v_existing.manifest_digest
      )
    ) ON CONFLICT (operation_id) DO NOTHING;
    RETURN jsonb_build_object(
      'status', 'idempotent-replay', 'operation_id', v_operation_id, 'project_id', v_project_id,
      'member_count', v_existing.member_count, 'connection_count', v_existing.connection_count,
      'request_digest', v_existing.request_digest, 'manifest_digest', v_existing.manifest_digest,
      'connection_manifest', v_existing.connection_manifest,
      'members', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'task_id', m.task_id, 'pre_revision', m.pre_structure_revision::text,
          'post_revision', m.post_structure_revision::text
        ) ORDER BY m.task_id)
        FROM public.task_structure_operation_members m WHERE m.operation_id = v_operation_id
      ), '[]'::jsonb)
    );
  END IF;

  PERFORM 1 FROM public.projects p WHERE p.id = v_project_id AND p.owner_id = v_owner FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
  END IF;

  PERFORM 1 FROM public.tasks t WHERE t.project_id = v_project_id ORDER BY t.id FOR UPDATE;

  SELECT count(*) INTO v_actual_count FROM public.tasks t
  WHERE t.project_id = v_project_id AND t.id IN (SELECT task_id FROM pg_temp._declared_members);
  IF v_actual_count <> v_declared_count THEN
    RAISE EXCEPTION 'keep-children member missing' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_temp._declared_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_project_id
    WHERE t.structure_revision <> m.expected_pre_revision
      OR t.parent_id IS DISTINCT FROM m.pre_parent_id
      OR t.stage IS DISTINCT FROM m.pre_stage
      OR t."order" IS DISTINCT FROM m.pre_order
      OR t.rank IS DISTINCT FROM m.pre_rank
      OR t.x IS DISTINCT FROM m.pre_x
      OR t.y IS DISTINCT FROM m.pre_y
      OR t.short_id IS DISTINCT FROM m.pre_short_id
      OR t.deleted_at IS DISTINCT FROM m.pre_deleted_at
      OR t.parking_meta IS DISTINCT FROM m.pre_parking_meta
  ) THEN
    RAISE EXCEPTION 'keep-children declared preimage mismatch' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_temp._declared_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_project_id
    WHERE m.pre_parent_id IS NOT DISTINCT FROM m.post_parent_id
      AND m.pre_stage IS NOT DISTINCT FROM m.post_stage
      AND m.pre_order IS NOT DISTINCT FROM m.post_order
      AND m.pre_rank IS NOT DISTINCT FROM m.post_rank
      AND m.pre_x IS NOT DISTINCT FROM m.post_x
      AND m.pre_y IS NOT DISTINCT FROM m.post_y
      AND m.pre_short_id IS NOT DISTINCT FROM m.post_short_id
      AND m.pre_deleted_at IS NOT DISTINCT FROM m.post_deleted_at
      AND m.pre_parking_meta IS DISTINCT FROM m.post_parking_meta
  ) THEN
    RAISE EXCEPTION 'keep-children parking-only member is not revisioned' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_temp._declared_members m WHERE m.pre_deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'keep-children member already deleted' USING ERRCODE = 'P0001';
  END IF;

  SELECT m.pre_parent_id INTO v_pre_parent_id FROM pg_temp._declared_members m WHERE m.task_id = v_deleted_task_id;
  IF v_pre_parent_id IS NOT NULL THEN
    SELECT t.stage INTO v_pre_parent_stage FROM public.tasks t
    WHERE t.id = v_pre_parent_id AND t.project_id = v_project_id AND t.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'keep-children deleted parent parent is not active' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT count(*) INTO v_direct_child_count FROM public.tasks t
  WHERE t.project_id = v_project_id AND t.parent_id = v_deleted_task_id AND t.deleted_at IS NULL;
  IF v_direct_child_count <> (
    SELECT count(*) FROM pg_temp._declared_members m
    WHERE m.pre_parent_id = v_deleted_task_id AND m.task_id <> v_deleted_task_id
  ) THEN
    RAISE EXCEPTION 'keep-children direct child set mismatch' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_temp._declared_members m
    WHERE m.task_id = v_deleted_task_id AND m.post_deleted_at IS NOT NULL
      AND m.post_stage IS NULL AND m.post_parking_meta IS NULL
      AND m.post_parent_id IS NOT DISTINCT FROM m.pre_parent_id
  ) THEN
    RAISE EXCEPTION 'keep-children deleted postimage invalid' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1
  FROM public.connections c
  WHERE c.project_id = v_project_id
    AND c.id IN (SELECT connection_id FROM pg_temp._declared_connections)
  ORDER BY c.id
  FOR UPDATE;

  SELECT count(*) INTO v_actual_connection_count
  FROM public.connections c
  WHERE c.project_id = v_project_id
    AND c.deleted_at IS NULL
    AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id);
  SELECT count(*) INTO v_connection_count FROM pg_temp._declared_connections;
  IF v_actual_connection_count <> v_connection_count THEN
    RAISE EXCEPTION 'keep-children connection set mismatch' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_temp._declared_connections d
    LEFT JOIN public.connections c
      ON c.id = d.connection_id
     AND c.project_id = v_project_id
     AND c.deleted_at IS NULL
     AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id)
    WHERE c.id IS NULL
  ) THEN
    RAISE EXCEPTION 'keep-children declared connection preimage mismatch' USING ERRCODE = 'P0001';
  END IF;

  DROP TABLE IF EXISTS pg_temp._connection_preimage;
  CREATE TEMP TABLE _connection_preimage ON COMMIT DROP AS
  SELECT c.id AS connection_id, c.project_id, c.source_id, c.target_id,
    c.title, c.description, c.updated_at, c.deleted_at, c.identity_version
  FROM public.connections c
  JOIN pg_temp._declared_connections d ON d.connection_id = c.id
  WHERE c.project_id = v_project_id;

  IF EXISTS (
    SELECT 1 FROM pg_temp._declared_members m
    WHERE m.task_id <> v_deleted_task_id AND (
      m.post_deleted_at IS NOT NULL
      OR (m.pre_parent_id = v_deleted_task_id AND m.post_parent_id IS DISTINCT FROM v_pre_parent_id)
      OR (m.pre_parent_id IS DISTINCT FROM v_deleted_task_id AND m.post_parent_id IS DISTINCT FROM m.pre_parent_id)
    )
  ) THEN
    RAISE EXCEPTION 'keep-children member role transition invalid' USING ERRCODE = 'P0001';
  END IF;

  DROP TABLE IF EXISTS pg_temp._preimage;
  CREATE TEMP TABLE _preimage ON COMMIT DROP AS
  SELECT t.id AS task_id, t.structure_revision AS pre_structure_revision,
    t.parent_id AS pre_parent_id, t.stage AS pre_stage, t."order" AS pre_order,
    t.rank AS pre_rank, t.x AS pre_x, t.y AS pre_y, t.short_id AS pre_short_id,
    t.deleted_at AS pre_deleted_at, t.parking_meta AS pre_parking_meta
  FROM public.tasks t
  WHERE t.project_id = v_project_id AND t.id IN (SELECT task_id FROM pg_temp._declared_members);

  UPDATE public.tasks t
  SET parent_id = m.post_parent_id, stage = m.post_stage, "order" = m.post_order,
      rank = m.post_rank, x = m.post_x, y = m.post_y, short_id = m.post_short_id,
      deleted_at = m.post_deleted_at, parking_meta = m.post_parking_meta, updated_at = now()
  FROM pg_temp._declared_members m
  WHERE t.id = m.task_id AND t.project_id = v_project_id;
  GET DIAGNOSTICS v_changed_count = ROW_COUNT;
  IF v_changed_count <> v_declared_count THEN
    RAISE EXCEPTION 'keep-children changed member count % != %', v_changed_count, v_declared_count USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_temp._preimage p
    JOIN public.tasks t ON t.id = p.task_id AND t.project_id = v_project_id
    JOIN pg_temp._declared_members m ON m.task_id = p.task_id
    WHERE t.structure_revision <> p.pre_structure_revision + 1
      OR t.parent_id IS DISTINCT FROM m.post_parent_id
      OR t.stage IS DISTINCT FROM m.post_stage
      OR t."order" IS DISTINCT FROM m.post_order
      OR t.rank IS DISTINCT FROM m.post_rank
      OR t.x IS DISTINCT FROM m.post_x
      OR t.y IS DISTINCT FROM m.post_y
      OR t.short_id IS DISTINCT FROM m.post_short_id
      OR t.deleted_at IS DISTINCT FROM m.post_deleted_at
      OR t.parking_meta IS DISTINCT FROM m.post_parking_meta
  ) THEN
    RAISE EXCEPTION 'keep-children postimage mismatch' USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.task_structure_assert_valid_tree(v_project_id);

  UPDATE public.connections c
  SET deleted_at = (SELECT post_deleted_at FROM pg_temp._declared_members WHERE task_id = v_deleted_task_id),
      updated_at = now()
  FROM pg_temp._declared_connections d
  WHERE c.id = d.connection_id AND c.project_id = v_project_id;
  GET DIAGNOSTICS v_changed_count = ROW_COUNT;
  IF v_changed_count <> v_connection_count THEN
    RAISE EXCEPTION 'keep-children connection changed count % != %', v_changed_count, v_connection_count USING ERRCODE = 'P0001';
  END IF;

  DROP TABLE IF EXISTS pg_temp._connection_manifest_body;
  CREATE TEMP TABLE _connection_manifest_body ON COMMIT DROP AS
  SELECT p.connection_id, p.project_id AS pre_project_id, p.source_id AS pre_source_id,
    p.target_id AS pre_target_id, p.title AS pre_title, p.description AS pre_description,
    p.updated_at AS pre_updated_at, p.deleted_at AS pre_deleted_at, p.identity_version AS pre_identity_version,
    c.project_id AS post_project_id, c.source_id AS post_source_id, c.target_id AS post_target_id,
    c.title AS post_title, c.description AS post_description, c.updated_at AS post_updated_at,
    c.deleted_at AS post_deleted_at, c.identity_version AS post_identity_version
  FROM pg_temp._connection_preimage p
  JOIN public.connections c ON c.id = p.connection_id AND c.project_id = v_project_id;
  SELECT count(*) INTO v_connection_count FROM pg_temp._connection_manifest_body;
  IF v_connection_count <> (SELECT count(*) FROM pg_temp._declared_connections)
    OR EXISTS (
      SELECT 1 FROM pg_temp._connection_manifest_body m
      WHERE m.post_deleted_at IS DISTINCT FROM (
        SELECT post_deleted_at FROM pg_temp._declared_members WHERE task_id = v_deleted_task_id
      )
        OR m.post_project_id IS DISTINCT FROM m.pre_project_id
        OR m.post_source_id IS DISTINCT FROM m.pre_source_id
        OR m.post_target_id IS DISTINCT FROM m.pre_target_id
        OR m.post_identity_version IS DISTINCT FROM m.pre_identity_version
    ) THEN
    RAISE EXCEPTION 'keep-children connection postimage mismatch' USING ERRCODE = 'P0001';
  END IF;
  v_connection_manifest := COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'connection_id', m.connection_id,
      'pre_project_id', m.pre_project_id, 'pre_source_id', m.pre_source_id,
      'pre_target_id', m.pre_target_id, 'pre_title', m.pre_title,
      'pre_description', m.pre_description, 'pre_updated_at', m.pre_updated_at,
      'pre_deleted_at', m.pre_deleted_at, 'pre_identity_version', m.pre_identity_version,
      'post_project_id', m.post_project_id, 'post_source_id', m.post_source_id,
      'post_target_id', m.post_target_id, 'post_title', m.post_title,
      'post_description', m.post_description, 'post_updated_at', m.post_updated_at,
      'post_deleted_at', m.post_deleted_at, 'post_identity_version', m.post_identity_version
    ) ORDER BY m.connection_id)
    FROM pg_temp._connection_manifest_body m
  ), '[]'::JSONB);

  DROP TABLE IF EXISTS pg_temp._manifest_body;
  CREATE TEMP TABLE _manifest_body ON COMMIT DROP AS
  SELECT p.task_id, p.pre_structure_revision, t.structure_revision AS post_structure_revision,
    p.pre_parent_id, p.pre_stage, p.pre_order, p.pre_rank, p.pre_x, p.pre_y,
    p.pre_short_id, p.pre_deleted_at, p.pre_parking_meta,
    t.parent_id AS post_parent_id, t.stage AS post_stage, t."order" AS post_order,
    t.rank AS post_rank, t.x AS post_x, t.y AS post_y, t.short_id AS post_short_id,
    t.deleted_at AS post_deleted_at, t.parking_meta AS post_parking_meta
  FROM pg_temp._preimage p JOIN public.tasks t ON t.id = p.task_id AND t.project_id = v_project_id;
  SELECT count(*) INTO v_count FROM pg_temp._manifest_body;
  IF v_count <> v_declared_count THEN
    RAISE EXCEPTION 'keep-children manifest member count mismatch' USING ERRCODE = 'P0001';
  END IF;

  v_manifest_digest := public.task_structure_manifest_digest(
    v_owner, v_project_id, v_operation_id, 'manifest',
    jsonb_build_object('members', (SELECT jsonb_agg(jsonb_build_object(
      'task_id', m.task_id, 'pre_revision', m.pre_structure_revision::text,
      'post_revision', m.post_structure_revision::text,
      'pre_parent_id', m.pre_parent_id, 'pre_stage', m.pre_stage, 'pre_order', m.pre_order,
      'pre_rank', m.pre_rank, 'pre_x', m.pre_x, 'pre_y', m.pre_y, 'pre_short_id', m.pre_short_id,
      'pre_deleted_at', m.pre_deleted_at, 'pre_parking_meta', m.pre_parking_meta,
      'post_parent_id', m.post_parent_id, 'post_stage', m.post_stage, 'post_order', m.post_order,
      'post_rank', m.post_rank, 'post_x', m.post_x, 'post_y', m.post_y,
      'post_short_id', m.post_short_id, 'post_deleted_at', m.post_deleted_at,
      'post_parking_meta', m.post_parking_meta
    ) ORDER BY m.task_id) FROM pg_temp._manifest_body m), 'connections', v_connection_manifest)
  );

  INSERT INTO public.task_structure_operation_manifests (
    operation_id, owner_id, project_id, kind, request_digest, manifest_digest, member_count,
    connection_count, connection_manifest, status
  ) VALUES (v_operation_id, v_owner, v_project_id, 'keep-children', v_request_digest, v_manifest_digest,
    v_count, v_connection_count, v_connection_manifest, 'applied');

  INSERT INTO public.task_structure_operation_members (
    operation_id, task_id, pre_structure_revision, post_structure_revision,
    pre_parent_id, pre_stage, pre_order, pre_rank, pre_x, pre_y, pre_short_id, pre_deleted_at, pre_parking_meta,
    post_parent_id, post_stage, post_order, post_rank, post_x, post_y, post_short_id, post_deleted_at, post_parking_meta
  )
  SELECT v_operation_id, m.task_id, m.pre_structure_revision, m.post_structure_revision,
    m.pre_parent_id, m.pre_stage, m.pre_order, m.pre_rank, m.pre_x, m.pre_y, m.pre_short_id, m.pre_deleted_at, m.pre_parking_meta,
    m.post_parent_id, m.post_stage, m.post_order, m.post_rank, m.post_x, m.post_y, m.post_short_id, m.post_deleted_at, m.post_parking_meta
  FROM pg_temp._manifest_body m;

  -- Durable operation settlement: the manifest row is the inverse source of truth and
  -- sync_operation_log carries the same operation for uniform audit/replay diagnostics.
  -- Soft-deleted tasks/connections intentionally do NOT write irreversible tombstones,
  -- because those triggers would permanently block the exact restore path above.
  INSERT INTO public.sync_operation_log (
    operation_id, user_id, entity_type, entity_id, status,
    protocol_version, deployment_epoch, deployment_target, client_git_sha, client_origin, result_payload
  ) VALUES (
    v_operation_id, v_owner, 'task-structure-keep-children', v_project_id, 'applied',
    v_protocol, v_deployment_epoch, v_deployment_target, v_client_git, v_client_origin,
    jsonb_build_object(
      'status', 'applied', 'operation_id', v_operation_id, 'project_id', v_project_id,
      'member_count', v_count, 'connection_count', v_connection_count,
      'request_digest', v_request_digest, 'manifest_digest', v_manifest_digest
    )
  ) ON CONFLICT (operation_id) DO NOTHING;

  RETURN jsonb_build_object(
    'status', 'applied', 'operation_id', v_operation_id, 'project_id', v_project_id,
    'member_count', v_count, 'connection_count', v_connection_count,
    'request_digest', v_request_digest, 'manifest_digest', v_manifest_digest,
    'connection_manifest', v_connection_manifest,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'task_id', m.task_id, 'pre_revision', m.pre_structure_revision::text,
        'post_revision', m.post_structure_revision::text
      ) ORDER BY m.task_id) FROM pg_temp._manifest_body m
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_apply_task_structure_keep_children_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_apply_task_structure_keep_children_v1(jsonb)
  TO authenticated;

-- Restore: only the exact stored postimage set is invertible. Any later
-- structural change or a missing member refuses the whole operation with zero
-- writes. The restore writes structure fields only, preserving later content.
CREATE OR REPLACE FUNCTION public.sync_restore_task_structure_operation_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_restore_operation_id UUID := NULLIF(payload->>'restore_operation_id', '')::UUID;
  v_manifest_digest TEXT := payload->>'manifest_digest';
  v_existing public.task_structure_operation_manifests%ROWTYPE;
  v_count INTEGER;
  v_deleted_task_id UUID;
  v_deleted_parent_count INTEGER;
  v_restore_digest TEXT;
  v_receipt JSONB := '[]'::jsonb;
BEGIN
  IF v_owner IS NULL OR v_operation_id IS NULL OR v_restore_operation_id IS NULL
    OR v_manifest_digest IS NULL OR v_manifest_digest !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;

  SELECT * INTO v_existing FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_found'); END IF;
  IF v_existing.owner_id <> v_owner OR v_existing.kind <> 'keep-children' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'manifest_not_owned');
  END IF;
  IF v_existing.manifest_digest <> v_manifest_digest THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_digest_mismatch');
  END IF;

  v_restore_digest := public.task_structure_manifest_digest(
    v_owner, v_existing.project_id, v_restore_operation_id, 'restore',
    jsonb_build_object('source_operation_id', v_operation_id, 'manifest_digest', v_manifest_digest)
  );

  IF v_existing.status = 'restored' THEN
    IF v_existing.restore_operation_id = v_restore_operation_id AND v_existing.restore_request_digest = v_restore_digest THEN
      RETURN jsonb_build_object(
        'status', 'idempotent-replay', 'operation_id', v_operation_id,
        'restore_operation_id', v_restore_operation_id, 'project_id', v_existing.project_id,
        'manifest_digest', v_manifest_digest, 'restored_count', v_existing.member_count,
        'connection_count', v_existing.connection_count,
        'restored_connection_count', v_existing.connection_count,
        'connection_ids', COALESCE((
          SELECT pg_catalog.jsonb_agg(item->>'connection_id' ORDER BY item->>'connection_id')
          FROM pg_catalog.jsonb_array_elements(v_existing.connection_manifest) item
        ), '[]'::jsonb),
        'members', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'task_id', m.task_id, 'restored_revision', (m.post_structure_revision + 1)::text
          ) ORDER BY m.task_id)
          FROM public.task_structure_operation_members m WHERE m.operation_id = v_operation_id
        ), '[]'::jsonb)
      );
    END IF;
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'operation_already_restored');
  END IF;

  SELECT count(*) INTO v_count FROM public.task_structure_operation_members m WHERE m.operation_id = v_operation_id;
  IF v_count <> v_existing.member_count OR v_count < 1 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_count_mismatch');
  END IF;
  IF v_existing.connection_count <> jsonb_array_length(v_existing.connection_manifest)
    OR v_existing.connection_count <> (
      SELECT count(DISTINCT item->>'connection_id') FROM jsonb_array_elements(v_existing.connection_manifest) item
    ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'connection_count_mismatch');
  END IF;

  PERFORM 1 FROM public.projects p WHERE p.id = v_existing.project_id FOR UPDATE;
  PERFORM 1 FROM public.tasks t WHERE t.project_id = v_existing.project_id ORDER BY t.id FOR UPDATE;

  IF (SELECT count(*) FROM public.tasks t WHERE t.project_id = v_existing.project_id
      AND t.id IN (SELECT m.task_id FROM public.task_structure_operation_members m WHERE m.operation_id = v_operation_id)) <> v_count THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_missing');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.task_structure_operation_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_existing.project_id
    WHERE m.operation_id = v_operation_id
      AND (t.structure_revision <> m.post_structure_revision
        OR t.parent_id IS DISTINCT FROM m.post_parent_id
        OR t.stage IS DISTINCT FROM m.post_stage
        OR t."order" IS DISTINCT FROM m.post_order
        OR t.rank IS DISTINCT FROM m.post_rank
        OR t.x IS DISTINCT FROM m.post_x
        OR t.y IS DISTINCT FROM m.post_y
        OR t.short_id IS DISTINCT FROM m.post_short_id
        OR t.deleted_at IS DISTINCT FROM m.post_deleted_at
        OR t.parking_meta IS DISTINCT FROM m.post_parking_meta)
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_revision_or_postimage_mismatch');
  END IF;

  SELECT count(*) INTO v_deleted_parent_count
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id AND m.pre_deleted_at IS NULL AND m.post_deleted_at IS NOT NULL;
  SELECT m.task_id INTO v_deleted_task_id
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id AND m.pre_deleted_at IS NULL AND m.post_deleted_at IS NOT NULL
  LIMIT 1;
  IF v_deleted_parent_count <> 1 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'deleted_parent_identity_mismatch');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.tasks t
    WHERE t.project_id = v_existing.project_id AND t.parent_id = v_deleted_task_id AND t.deleted_at IS NULL
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'external_child_added_under_deleted_parent');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(v_existing.connection_manifest) AS m(
      connection_id UUID, post_project_id UUID, post_source_id UUID, post_target_id UUID,
      post_title TEXT, post_description TEXT, post_updated_at TIMESTAMPTZ,
      post_deleted_at TIMESTAMPTZ, post_identity_version INTEGER
    )
    LEFT JOIN public.connections c
      ON c.id = m.connection_id AND c.project_id = v_existing.project_id
    WHERE c.id IS NULL
      OR c.project_id IS DISTINCT FROM m.post_project_id
      OR c.source_id IS DISTINCT FROM m.post_source_id
      OR c.target_id IS DISTINCT FROM m.post_target_id
      OR c.title IS DISTINCT FROM m.post_title
      OR c.description IS DISTINCT FROM m.post_description
      OR c.updated_at IS DISTINCT FROM m.post_updated_at
      OR c.deleted_at IS DISTINCT FROM m.post_deleted_at
      OR c.identity_version IS DISTINCT FROM m.post_identity_version
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'connection_postimage_mismatch');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.connections c
    WHERE c.project_id = v_existing.project_id
      AND c.deleted_at IS NULL
      AND (c.source_id = v_deleted_task_id OR c.target_id = v_deleted_task_id)
      AND c.id NOT IN (
        SELECT (item->>'connection_id')::UUID FROM jsonb_array_elements(v_existing.connection_manifest) item
      )
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'external_connection_added_to_deleted_task');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.task_structure_operation_members m
    LEFT JOIN public.tasks p ON p.id = m.pre_parent_id AND p.project_id = v_existing.project_id
    LEFT JOIN public.task_structure_operation_members pm
      ON pm.operation_id = m.operation_id AND pm.task_id = m.pre_parent_id
    WHERE m.operation_id = v_operation_id AND m.pre_parent_id IS NOT NULL
      AND NOT (
        (pm.task_id IS NOT NULL AND pm.pre_deleted_at IS NULL)
        OR (pm.task_id IS NULL AND p.id IS NOT NULL AND p.deleted_at IS NULL)
      )
  ) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'parent_not_restorable');
  END IF;

  UPDATE public.tasks t
  SET parent_id = m.pre_parent_id, stage = m.pre_stage, "order" = m.pre_order,
      rank = m.pre_rank, x = m.pre_x, y = m.pre_y, short_id = m.pre_short_id,
      deleted_at = m.pre_deleted_at, parking_meta = m.pre_parking_meta, updated_at = now()
  FROM public.task_structure_operation_members m
  WHERE m.operation_id = v_operation_id AND t.id = m.task_id AND t.project_id = v_existing.project_id;

  IF EXISTS (
    SELECT 1 FROM public.task_structure_operation_members m
    JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_existing.project_id
    WHERE m.operation_id = v_operation_id
      AND (t.structure_revision <> m.post_structure_revision + 1
        OR t.parent_id IS DISTINCT FROM m.pre_parent_id
        OR t.stage IS DISTINCT FROM m.pre_stage
        OR t."order" IS DISTINCT FROM m.pre_order
        OR t.rank IS DISTINCT FROM m.pre_rank
        OR t.x IS DISTINCT FROM m.pre_x
        OR t.y IS DISTINCT FROM m.pre_y
        OR t.short_id IS DISTINCT FROM m.pre_short_id
        OR t.deleted_at IS DISTINCT FROM m.pre_deleted_at
        OR t.parking_meta IS DISTINCT FROM m.pre_parking_meta)
  ) THEN
    RAISE EXCEPTION 'structure restore postcondition mismatch' USING ERRCODE = 'P0001';
  END IF;

  PERFORM public.task_structure_assert_valid_tree(v_existing.project_id);

  PERFORM pg_catalog.set_config(
    'nanoflow.connection_structure_restore_ids',
    COALESCE((
      SELECT pg_catalog.string_agg(item->>'connection_id', ',' ORDER BY item->>'connection_id')
      FROM pg_catalog.jsonb_array_elements(v_existing.connection_manifest) item
    ), ''),
    true
  );

  UPDATE public.connections c
  SET project_id = m.pre_project_id,
      source_id = m.pre_source_id,
      target_id = m.pre_target_id,
      title = m.pre_title,
      description = m.pre_description,
      updated_at = now(),
      deleted_at = m.pre_deleted_at,
      identity_version = m.pre_identity_version
  FROM jsonb_to_recordset(v_existing.connection_manifest) AS m(
    connection_id UUID, pre_project_id UUID, pre_source_id UUID, pre_target_id UUID,
    pre_title TEXT, pre_description TEXT, pre_updated_at TIMESTAMPTZ,
    pre_deleted_at TIMESTAMPTZ, pre_identity_version INTEGER
  )
  WHERE c.id = m.connection_id AND c.project_id = v_existing.project_id;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(v_existing.connection_manifest) AS m(
      connection_id UUID, pre_project_id UUID, pre_source_id UUID, pre_target_id UUID,
      pre_title TEXT, pre_description TEXT, pre_deleted_at TIMESTAMPTZ, pre_identity_version INTEGER
    )
    LEFT JOIN public.connections c
      ON c.id = m.connection_id AND c.project_id = v_existing.project_id
    WHERE c.id IS NULL
      OR c.project_id IS DISTINCT FROM m.pre_project_id
      OR c.source_id IS DISTINCT FROM m.pre_source_id
      OR c.target_id IS DISTINCT FROM m.pre_target_id
      OR c.title IS DISTINCT FROM m.pre_title
      OR c.description IS DISTINCT FROM m.pre_description
      OR c.deleted_at IS DISTINCT FROM m.pre_deleted_at
      OR c.identity_version IS DISTINCT FROM m.pre_identity_version
  ) THEN
    RAISE EXCEPTION 'connection restore postcondition mismatch' USING ERRCODE = 'P0001';
  END IF;

  PERFORM pg_catalog.set_config('nanoflow.connection_structure_restore_ids', '', true);

  UPDATE public.task_structure_operation_manifests m
  SET status = 'restored', restored_at = now(), restore_operation_id = v_restore_operation_id,
      restore_request_digest = v_restore_digest
  WHERE m.operation_id = v_operation_id;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'task_id', m.task_id, 'restored_revision', t.structure_revision::text
  ) ORDER BY m.task_id), '[]'::jsonb)
  INTO v_receipt
  FROM public.task_structure_operation_members m
  JOIN public.tasks t ON t.id = m.task_id AND t.project_id = v_existing.project_id
  WHERE m.operation_id = v_operation_id;

  RETURN jsonb_build_object(
    'status', 'applied', 'operation_id', v_operation_id,
    'restore_operation_id', v_restore_operation_id, 'project_id', v_existing.project_id,
    'manifest_digest', v_manifest_digest, 'restored_count', v_count,
    'connection_count', v_existing.connection_count,
    'restored_connection_count', v_existing.connection_count,
    'connection_ids', COALESCE((
          SELECT pg_catalog.jsonb_agg(item->>'connection_id' ORDER BY item->>'connection_id')
          FROM pg_catalog.jsonb_array_elements(v_existing.connection_manifest) item
        ), '[]'::jsonb), 'members', v_receipt
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_restore_task_structure_operation_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_restore_task_structure_operation_v1(jsonb)
  TO authenticated;

-- Exact structural readback for client preflight. Revision is always decimal text.
CREATE OR REPLACE FUNCTION public.sync_read_task_structure_members_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_task_ids UUID[];
BEGIN
  IF v_owner IS NULL OR v_project_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;
  IF jsonb_typeof(payload->'task_ids') <> 'array' THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'task_ids_must_be_array');
  END IF;
  SELECT array_agg(value::UUID)
    INTO v_task_ids
  FROM jsonb_array_elements_text(payload->'task_ids') AS value;
  IF v_task_ids IS NULL OR cardinality(v_task_ids) = 0 OR cardinality(v_task_ids) > 500 THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'invalid_task_ids');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.projects p WHERE p.id = v_project_id AND p.owner_id = v_owner
  ) THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'project_not_owned');
  END IF;
  IF (SELECT count(*) FROM public.tasks t
      WHERE t.project_id = v_project_id AND t.id = ANY(v_task_ids)) <> cardinality(v_task_ids) THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'member_missing');
  END IF;
  RETURN jsonb_build_object(
    'status', 'ok',
    'project_id', v_project_id,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'task_id', t.id,
        'structure_revision', t.structure_revision::text,
        'parent_id', t.parent_id,
        'stage', t.stage,
        'order', t."order",
        'rank', t.rank,
        'x', t.x,
        'y', t.y,
        'short_id', t.short_id,
        'deleted_at', t.deleted_at,
        'parking_meta', t.parking_meta
      ) ORDER BY t.id)
      FROM public.tasks t
      WHERE t.project_id = v_project_id AND t.id = ANY(v_task_ids)
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_read_task_structure_members_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_read_task_structure_members_v1(jsonb)
  TO authenticated;

-- Owner-bound readback of the exact forward manifest and revision receipt.
CREATE OR REPLACE FUNCTION public.sync_get_task_structure_operation_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_operation_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_existing public.task_structure_operation_manifests%ROWTYPE;
BEGIN
  IF v_owner IS NULL OR v_operation_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;
  SELECT * INTO v_existing
  FROM public.task_structure_operation_manifests m
  WHERE m.operation_id = v_operation_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_found');
  END IF;
  IF v_existing.owner_id <> v_owner OR v_existing.kind <> 'keep-children' THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'manifest_not_owned');
  END IF;
  RETURN jsonb_build_object(
    'status', 'ok',
    'manifest_status', v_existing.status,
    'operation_id', v_existing.operation_id,
    'project_id', v_existing.project_id,
    'member_count', v_existing.member_count,
    'connection_count', v_existing.connection_count,
    'request_digest', v_existing.request_digest,
    'manifest_digest', v_existing.manifest_digest,
    'connection_manifest', v_existing.connection_manifest,
    'restore_operation_id', v_existing.restore_operation_id,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'task_id', m.task_id,
        'pre_revision', m.pre_structure_revision::text,
        'post_revision', m.post_structure_revision::text,
        'pre_parent_id', m.pre_parent_id,
        'pre_stage', m.pre_stage,
        'pre_order', m.pre_order,
        'pre_rank', m.pre_rank,
        'pre_x', m.pre_x,
        'pre_y', m.pre_y,
        'pre_short_id', m.pre_short_id,
        'pre_deleted_at', m.pre_deleted_at,
        'pre_parking_meta', m.pre_parking_meta,
        'post_parent_id', m.post_parent_id,
        'post_stage', m.post_stage,
        'post_order', m.post_order,
        'post_rank', m.post_rank,
        'post_x', m.post_x,
        'post_y', m.post_y,
        'post_short_id', m.post_short_id,
        'post_deleted_at', m.post_deleted_at,
        'post_parking_meta', m.post_parking_meta
      ) ORDER BY m.task_id)
      FROM public.task_structure_operation_members m
      WHERE m.operation_id = v_operation_id
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_get_task_structure_operation_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_get_task_structure_operation_v1(jsonb)
  TO authenticated;

-- Owner/project/task-bound recovery lookup for a device that never saw the
-- original queue receipt. Only an applied keep-children manifest whose member
-- transition is exactly active -> deleted is eligible.
CREATE OR REPLACE FUNCTION public.sync_get_task_structure_operation_for_task_v1(payload JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_owner UUID := auth.uid();
  v_project_id UUID := NULLIF(payload->>'project_id', '')::UUID;
  v_deleted_task_id UUID := NULLIF(payload->>'deleted_task_id', '')::UUID;
  v_existing public.task_structure_operation_manifests%ROWTYPE;
BEGIN
  IF v_owner IS NULL OR v_project_id IS NULL OR v_deleted_task_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing required fields');
  END IF;
  SELECT m.* INTO v_existing
  FROM public.task_structure_operation_manifests m
  JOIN public.task_structure_operation_members dm
    ON dm.operation_id = m.operation_id
  WHERE m.owner_id = v_owner
    AND m.project_id = v_project_id
    AND m.kind = 'keep-children'
    AND m.status = 'applied'
    AND dm.task_id = v_deleted_task_id
    AND dm.pre_deleted_at IS NULL
    AND dm.post_deleted_at IS NOT NULL
  ORDER BY m.created_at DESC, m.operation_id DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'rejected', 'reason', 'manifest_not_found');
  END IF;
  RETURN jsonb_build_object(
    'status', 'ok',
    'manifest_status', v_existing.status,
    'operation_id', v_existing.operation_id,
    'project_id', v_existing.project_id,
    'deleted_task_id', v_deleted_task_id,
    'member_count', v_existing.member_count,
    'connection_count', v_existing.connection_count,
    'request_digest', v_existing.request_digest,
    'manifest_digest', v_existing.manifest_digest,
    'connection_manifest', v_existing.connection_manifest,
    'restore_operation_id', v_existing.restore_operation_id,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'task_id', m.task_id,
        'pre_revision', m.pre_structure_revision::text,
        'post_revision', m.post_structure_revision::text,
        'pre_parent_id', m.pre_parent_id,
        'pre_stage', m.pre_stage,
        'pre_order', m.pre_order,
        'pre_rank', m.pre_rank,
        'pre_x', m.pre_x,
        'pre_y', m.pre_y,
        'pre_short_id', m.pre_short_id,
        'pre_deleted_at', m.pre_deleted_at,
        'pre_parking_meta', m.pre_parking_meta,
        'post_parent_id', m.post_parent_id,
        'post_stage', m.post_stage,
        'post_order', m.post_order,
        'post_rank', m.post_rank,
        'post_x', m.post_x,
        'post_y', m.post_y,
        'post_short_id', m.post_short_id,
        'post_deleted_at', m.post_deleted_at,
        'post_parking_meta', m.post_parking_meta
      ) ORDER BY m.task_id)
      FROM public.task_structure_operation_members m
      WHERE m.operation_id = v_existing.operation_id
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sync_get_task_structure_operation_for_task_v1(jsonb)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sync_get_task_structure_operation_for_task_v1(jsonb)
  TO authenticated;

-- Every SECURITY DEFINER function below runs as its owner. FORCE RLS cannot be
-- bypassed by the table owner unless that role has BYPASSRLS or is superuser.
-- Fail the migration before exposing the RPCs if this invariant is false.
DO $force_rls_guard$
DECLARE
  v_owner NAME;
  v_bypass BOOLEAN;
  v_super BOOLEAN;
BEGIN
  SELECT r.rolname, r.rolbypassrls, r.rolsuper
    INTO v_owner, v_bypass, v_super
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.sync_apply_task_structure_keep_children_v1(jsonb)'::regprocedure;
  IF v_owner IS NULL OR NOT (v_bypass OR v_super) THEN
    RAISE EXCEPTION 'FORCE RLS requires a BYPASSRLS/superuser owner for keep-children RPCs';
  END IF;

  EXECUTE format(
    'CREATE POLICY task_structure_manifests_owner_access ON public.task_structure_operation_manifests FOR ALL TO %I USING (owner_id = auth.uid()) WITH CHECK (owner_id = auth.uid())',
    v_owner
  );
  EXECUTE format(
    'CREATE POLICY task_structure_members_owner_access ON public.task_structure_operation_members FOR ALL TO %I USING (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = auth.uid())) WITH CHECK (EXISTS (SELECT 1 FROM public.task_structure_operation_manifests m WHERE m.operation_id = task_structure_operation_members.operation_id AND m.owner_id = auth.uid()))',
    v_owner
  );
END;
$force_rls_guard$;
COMMENT ON TABLE public.task_structure_operation_manifests IS
  'Owner/project-bound keep-children structural operation manifest; never a full task backup.';
COMMENT ON TABLE public.task_structure_operation_members IS
  'Structural pre/post projections only; content and attachments are intentionally absent.';
COMMENT ON FUNCTION public.sync_apply_task_structure_keep_children_v1(jsonb) IS
  'Atomic keep-children forward with actual pre/post structure manifest and per-member revision/declaration CAS.';
COMMENT ON FUNCTION public.sync_restore_task_structure_operation_v1(jsonb) IS
  'Exact structural inverse for a stored keep-children manifest; content is preserved.';

NOTIFY pgrst, 'reload schema';

-- FINAL CONVERGENCE: 20261205032000 routine completion event identity guard
-- Forward-only convergence: preserve the immutable bootstrap and existing events.
-- No data rewrite, grant widening, ID remapping, or aggregate deletion.
CREATE OR REPLACE FUNCTION public.sync_increment_routine_completion__unguarded_20260628(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  v_user UUID := auth.uid();
  v_op_id UUID := NULLIF(payload->>'operation_id', '')::UUID;
  v_protocol INTEGER := COALESCE((payload->>'protocol_version')::INTEGER, 0);
  v_client_epoch BIGINT := COALESCE((payload->>'deployment_epoch')::BIGINT, 0);
  v_deployment_target TEXT := payload->>'deployment_target';
  v_client_git TEXT := payload->>'client_git_sha';
  v_client_origin TEXT := payload->>'client_origin';
  v_target_user UUID := NULLIF(payload->>'user_id', '')::UUID;
  v_completion JSONB := COALESCE(payload->'routine_completion', '{}'::JSONB);
  v_completion_id UUID := NULLIF(v_completion->>'id', '')::UUID;
  v_routine_id UUID := NULLIF(v_completion->>'routine_id', '')::UUID;
  v_date_key DATE := NULLIF(v_completion->>'date_key', '')::DATE;
  v_min_protocol INTEGER;
  v_min_epoch BIGINT;
  v_result JSONB;
  v_next_count INTEGER;
  v_updated_at TIMESTAMPTZ;
  v_existing public.routine_completion_events%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'no auth');
  END IF;
  IF v_op_id IS NULL
    OR v_completion_id IS NULL
    OR v_routine_id IS NULL
    OR v_date_key IS NULL
    OR v_target_user IS NULL
    OR v_target_user IS DISTINCT FROM v_user
  THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'reason', 'missing_or_mismatched_user');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_completion_id::TEXT, 0)
  );

  SELECT min_protocol_version, deployment_epoch INTO v_min_protocol, v_min_epoch
    FROM public.sync_protocol_state WHERE scope = 'global';
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_client_epoch < COALESCE(v_min_epoch, 0) THEN
    v_result := jsonb_build_object(
      'status', 'client-version-rejected',
      'reason', CASE
        WHEN v_protocol < COALESCE(v_min_protocol, 1) THEN 'protocol_version_below_min'
        ELSE 'deployment_epoch_below_min'
      END,
      'minProtocolVersion', v_min_protocol,
      'deploymentEpoch', COALESCE(v_min_epoch, 0)
    );
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, reject_reason,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'client-version-rejected', v_result->>'reason', v_protocol,
      v_client_epoch, v_deployment_target, v_client_git, v_client_origin,
      v_result
    );
    RETURN v_result;
  END IF;

  PERFORM 1
    FROM public.routine_tasks
    WHERE id = v_routine_id
      AND user_id = v_user
    FOR UPDATE;
  IF NOT FOUND THEN
    v_result := jsonb_build_object('status', 'unauthorized', 'reason', 'routine_not_owned');
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status, reject_reason,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'unauthorized', 'routine_not_owned', v_protocol, v_client_epoch,
      v_deployment_target, v_client_git, v_client_origin, v_result
    );
    RETURN v_result;
  END IF;

  INSERT INTO public.routine_completion_events (id, routine_id, user_id, date_key)
  VALUES (v_completion_id, v_routine_id, v_user, v_date_key)
  ON CONFLICT (id) DO NOTHING;

  IF NOT FOUND THEN
    -- Event identity is immutable. A primary-key collision alone is not a replay.
    -- The event advisory lock serializes completion RPCs; the row lock also fences
    -- trusted maintenance while the stored identity is compared.
    SELECT * INTO v_existing FROM public.routine_completion_events
      WHERE id = v_completion_id FOR SHARE;
    IF NOT FOUND OR v_existing.user_id IS DISTINCT FROM v_user
      OR v_existing.routine_id IS DISTINCT FROM v_routine_id
      OR v_existing.date_key IS DISTINCT FROM v_date_key THEN
      v_result := jsonb_build_object(
        'status', 'quarantined',
        'reason', 'routine_completion_identity_conflict',
        'operation_id', v_op_id,
        'routine_completion_id', v_completion_id
      );
      -- Do not expose the other owner's stored identity or mutate its event/count.
      INSERT INTO public.sync_operation_log (
        operation_id, user_id, entity_type, entity_id, status, reject_reason,
        protocol_version, deployment_epoch, deployment_target, client_git_sha,
        client_origin, result_payload
      ) VALUES (
        v_op_id, v_user, 'routine-completion', v_completion_id,
        'quarantined', 'routine_completion_identity_conflict',
        v_protocol, v_client_epoch, v_deployment_target, v_client_git,
        v_client_origin, v_result
      );
      RETURN v_result;
    END IF;

    SELECT count, updated_at
      INTO v_next_count, v_updated_at
      FROM public.routine_completions
      WHERE user_id = v_user
        AND routine_id = v_routine_id
        AND date_key = v_date_key;

    v_result := jsonb_build_object(
      'status', 'idempotent-replay',
      'operation_id', v_op_id,
      'routine_completion_id', v_completion_id,
      'routine_id', v_routine_id,
      'date_key', v_date_key,
      'count', COALESCE(v_next_count, 0),
      'updated_at', COALESCE(v_updated_at, NOW())
    );
    INSERT INTO public.sync_operation_log (
      operation_id, user_id, entity_type, entity_id, status,
      protocol_version, deployment_epoch, deployment_target, client_git_sha,
      client_origin, result_payload
    ) VALUES (
      v_op_id, v_user, 'routine-completion', v_completion_id,
      'idempotent-replay', v_protocol, v_client_epoch, v_deployment_target,
      v_client_git, v_client_origin, v_result
    );
    RETURN v_result;
  END IF;

  INSERT INTO public.routine_completions (id, routine_id, user_id, date_key, count)
  VALUES (v_completion_id, v_routine_id, v_user, v_date_key, 1)
  ON CONFLICT (user_id, routine_id, date_key) DO UPDATE
  SET count = public.routine_completions.count + 1
  RETURNING count, updated_at INTO v_next_count, v_updated_at;

  v_result := jsonb_build_object(
    'status', 'applied',
    'operation_id', v_op_id,
    'routine_completion_id', v_completion_id,
    'routine_id', v_routine_id,
    'date_key', v_date_key,
    'count', v_next_count,
    'updated_at', v_updated_at
  );
  INSERT INTO public.sync_operation_log (
    operation_id, user_id, entity_type, entity_id, status,
    protocol_version, deployment_epoch, deployment_target, client_git_sha,
    client_origin, result_payload
  ) VALUES (
    v_op_id, v_user, 'routine-completion', v_completion_id,
    'applied', v_protocol, v_client_epoch, v_deployment_target,
    v_client_git, v_client_origin, v_result
  );
  RETURN v_result;
END;
$$;
ALTER FUNCTION public.sync_increment_routine_completion__unguarded_20260628(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.sync_increment_routine_completion__unguarded_20260628(jsonb) FROM PUBLIC,anon,authenticated,service_role;
