# 家中 vm2api 的 PostgreSQL 切换与回退

适用对象为 `192.168.50.10:/opt/vm2api` 的 x86 网关。候选版本为上游 `v2.0.5`（`61dd7debc`）与订阅定制提交 `55efae1f1`。生产的权威数据仍在 SQLite。批准正式窗口后按下文操作。演练的验收数据见[演练记录](./subscriptions-postgres-rehearsal.md)。

## 迁移边界

| 对象 | 处理方式 | 对账项目 |
| --- | --- | --- |
| 用户、角色、密钥和账号凭据 | 导入原始 ID、密钥哈希和密文，沿用生产解密配置及文件权限 | 对源库逐列计算 SHA-256，独立验证用户隔离和密钥转让前后的用量归属 |
| 套餐、订阅和绑定 | 导入共享槽位、API 端点、优先级、有效期、限流配置和参考槽位 | 每名用户的订阅和可用资源一致；同一槽可继续绑定多个套餐 |
| 明细、用量、审计 | 导入原始用量明细、调试表、订阅扣费账本、未结算预留、响应归属和通知去重状态，再回填仪表盘 | 逐笔金额、Token、个人日周用量、额度重置边界、下一笔账本序号 |
| 上游与定制表结构 | 分别维护 `schema_migrations` 和 `custom_pg_schema_migrations`，复核各自 SQL 校验和；源库的定制迁移历史另存 | 12 张定制业务表及 1 张来源历史表，保留 `groups` 的 5 个历史字段和 `usage_logs` 的 4 个扩展字段。未知表、列或受保护字段异常即暂停 |
| 槽位、宿主服务和外部配置 | 沿用现有 KVM 磁盘、Docker 卷、槽位目录、账号凭据、配置、机器标识和 Gemini 权益文件 | 三个槽位逐槽验收。检查 Gemini 宿主的实际数据，配置其专用 `craggemini` schema。公网域名、Tunnel、Turnstile 和 Telegram 继续使用生产配置 |

PG 写入保留上游同步兼容接口；关键的并发与预留操作由数据库事务和行锁串行化，使用稳定请求 ID 防止重复扣费。日额度按北京时间和手动重置水位计算，跟随槽位的周额度还包括官方窗口与提前重置事件。

## 维护窗口

1. 在家中主机记录生产镜像 ID、compose 配置、槽位清单、调度状态、监控和实际运行进程。重新检查磁盘、内存和端口余量，准备 PG 18、Redis 8 的专用生产卷、密码和缓存前缀。家中网关使用 host 网络；仅向本机回环公开数据库和缓存端口。保留现有挂载和端口 8787。核对候选镜像 ID、运行时源码提交、payload 清单，执行 `node scripts/verify-subscriptions-release.mjs <运行时提交> --image`。
2. 提前完成镜像与槽位文件预热、容量检查和回滚归档。归档旧镜像、compose、配置、密钥材料、槽位清单及挂载关系，确认旧镜像可启动。保留三个可恢复的部署归档及当前七份每日备份。生产备份仅由 root 读取。操作面板或外部写入口进入维护状态，等待正在传输的响应结束，检查预留、后台任务与延后写入。核对遗留预留对应的请求再处理。停写期间避免两套网关、通知和任务同时工作。
3. 停止旧写入进程后，在宿主用 SQLite backup API 从 `/opt/vm2api/data/kin.db` 生成**当次**的一致性快照。写下快照 SHA-256 和带 `Z` 的 UTC 对账时刻，执行 `PRAGMA quick_check` 和 `PRAGMA foreign_key_check`，保留原库、WAL 和权限。选用刚创建、无人连接的空生产目标库；确认连接的库名并通过 PG 身份校验，再开始导入。生产连接串通过权限 0600 的环境文件传递。
4. 在候选镜像中执行下列命令。导入器会创建上游和定制 PG 结构，保留源 ID、序列与幂等标识。完整复制调试数据。任一校验不通过就保持维护状态，允许从封存快照重新导入到另一个空库。

   ```sh
   node scripts/migrate-sqlite-to-pg.mjs --sqlite /snapshot/kin.db --preflight --json
   node scripts/migrate-sqlite-to-pg.mjs --sqlite /snapshot/kin.db --verify --rollup
   node scripts/verify-subscriptions-pg.mjs --sqlite /snapshot/kin.db --at "$AUDIT_UTC"
   ```

   另用新旧镜像分别运行 `scripts/digest-subscription-windows.mjs --at "$AUDIT_UTC"`，旧镜像使用额外的 SQLite 工作副本及 `--sqlite /snapshot/work.db`。确认订阅数、两种额度、两种下次重置时间及摘要一致。源库内真实标识和请求正文仅在宿主校验，不进入报告。

5. 对账通过后，在仍限制用户写入的状态启动候选网关。复用现有环境和槽位挂载，显式指定 PG 和 Redis 配置。验证 `/health`、`/console/`、已授权的 `/api/panel/database/metrics`、订阅与本人用量，检查监控和备份作业。确认 `db_engine=postgres`、Redis 正常、三条槽位绑定正确、Turnstile 和 Telegram 设置生效。运行 `node scripts/verify-subscriptions-release.mjs <运行时提交>` 核验发布文件与两套 PG 迁移校验和。模型实测使用经授权的专门测试身份，确认一次请求只结算一次。
6. 按当前选用的内核核对 `ClaudeKVM`、`GPTPlus`、`GPTPro` 中的 worker / CLI / 内核。KVM 需要进 guest 核对。实际运行的进程读取 `/proc/<pid>/exe` 计算 SHA-256；按需内核记录文件哈希与未运行状态。核对活动网关的 Node、已加载源码所对应的镜像 ID、已启动时间和运行的配套进程。通过后恢复入口与通知，仅让一套服务产生写入。记录首次生产 PG 备份并实际校验可读性。

## 回退与时间预算

- **开放生产写入前**可以直接停候选网关，恢复旧镜像、配置和当次封存的 SQLite，核对旧网关健康与槽位状态后恢复入口。演练已用旧生产镜像启动 SQLite 副本并得到 HTTP 200。
- **开放生产写入后**应先冻结写入并保存 PG 最新数据。优先使用同一 PG 数据恢复兼容镜像，或将可用 PG 备份恢复到独立库、核对账本并处理备份后的增量。直接启用切换前 SQLite 会丢掉新增扣费、密钥及用户改动。PG 到 SQLite 的反向增量回放未经过本次验收。
- 首次维护建议预留 **15–20 分钟**。数据复制与逐行核对耗时见演练报告。这个预算还包含服务启停和槽位核验。公网恢复的实际时间取决于待结束请求与 KVM 重载。镜像构建、全量备份恢复测试和大文件下载均可在开窗前完成。
