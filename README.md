# DBX 数据同步（DBX Data Sync）

DBX 插件：在首页选择「数据同步」或「结构同步」，像 Navicat 一样分步完成两个数据库之间的同步——**数据同步**一次对比并同步多张表的数据（新增 / 更新 / 删除），**结构同步**对比表结构（列、主键、索引）并生成、预览、部署 `CREATE / ALTER / DROP` 脚本。

- 插件 ID：`com.dbxsync.datasync`
- 当前版本：`0.3.0`
- 支持平台：Windows x64 / macOS / Linux（Rust sidecar，按宿主平台构建）
- 界面语言：简体中文 / English（跟随 DBX 语言设置切换）
- 支持的数据库：MySQL / MariaDB、PostgreSQL、SQLite（数据同步支持两两跨库组合；结构同步按目标方言生成 DDL）

![首页选择工具](docs/screenshots/home-tools.png)

## 功能特性

- **首页选择工具（0.3.0 新增）**：工作台打开后不再直接进入表列表，而是在首页以两张工具卡片呈现「数据同步」与「结构同步」，并显示当前已打开的连接数与刷新按钮。
- **数据同步**
  - 左右两栏选择源 / 目标连接与数据库（模式），多张表一次勾选并自动按同名配对，可逐行手动改配、设置 `WHERE` 条件；单次最多 20 张表。
  - 逐表映射：每张表可打开「字段映射 / 键映射」弹窗，支持自动匹配、添加 / 删除映射行、勾选匹配键；也可直接使用默认映射。
  - 两种比较模式：**比较 & 预览**（进入结果页确认后部署）或 **比较 & 部署**（比较完成后直接跳到部署并执行）。
  - 结果页：上方结果表按表展示新增 / 更新 / 删除 / 相同计数与已选 / 语句数，点击行切换当前表；下方**双栏差异预览**（左源右目标，逐行勾选、镜像高亮、变更单元格着色）带分页条与「仅差异 / 全部 / 新增 / 更新 / 删除 / 相同」筛选及整表勾选操作。
  - 部署页：「部署脚本」页签按表分段展示带 SQL 语法高亮的同步语句并支持复制；「消息日志」页签在执行前给出待部署提示，执行后展示逐表结果与错误明细。
- **结构同步（0.3.0 新增）**
  - 选择表：列出两库的表并标注仅在源 / 仅在目标 / 两库均存在；默认勾选源库中存在的表，仅在目标库存在的表默认不勾选（勾选后会生成 `DROP TABLE`，列表中有醒目提示）；视图不会进入结构同步列表。
  - 结构比较：逐表比较表存在性、列（类型、可空、默认值、自增、主键标记）、主键（列顺序与约束名）与二级索引（名称、唯一性、列顺序），生成新增 / 删除 / 修改计数与变更明细。
  - 结构结果页：结果表展示新建 / 删除 / 修改 / 相同计数与 DDL 条数；下方预览展示变更清单（新增 / 删除 / 修改徽章 + 对象 + 详情）、左右结构对照表（变更列高亮、`PK` 标记）、索引标签与警告提示。
  - 部署：按目标方言生成 DDL 脚本（MySQL / PostgreSQL / SQLite，含 SQLite 重建表并保留数据），逐表预览、复制并执行；消息日志展示逐表成功 / 失败 / 回滚与错误语句。
- **通用体验**
  - 统一向导：步骤条（选择源与目标 → 选择表 / 选择表与映射 → 比较结果 / 结构比较结果 → 部署）+ 底部操作栏，左右源 / 目标卡片展示连接类型、名称、主机、端口、数据库、用户名与服务器版本（`sync/connection_info`）。
  - 连接感知：顶栏显示已打开连接数，监听 `datasync/connections-changed` 自动刷新；连接丢失时重置对应侧并回退到第 1 步。
  - 实时进度：比较与部署通过 `datasync/progress` 事件驱动全屏进度遮罩（完成数 / 总数与当前表）。
  - 双语与主题：完整中英文文案，跟随 `env` 事件切换语言；颜色、圆角、字体使用主题变量，内置亮色 / 暗色主题覆盖。

## 界面预览

| 首页：选择同步工具 | 选择源与目标（步骤 1） |
| --- | --- |
| ![首页](docs/screenshots/home-tools.png) | ![源与目标](docs/screenshots/step1-source-target.png) |

| 数据同步：选择表与映射 | 字段 / 键映射弹窗 |
| --- | --- |
| ![数据同步选择表](docs/screenshots/data-step2-tables.png) | ![映射弹窗](docs/screenshots/data-mapping-modal.png) |

| 数据同步：差异结果与双栏预览 | 数据同步：部署脚本 |
| --- | --- |
| ![差异结果](docs/screenshots/data-step3-diff-preview.png) | ![部署脚本](docs/screenshots/data-step4-script.png) |

| 数据同步：执行日志 | 数据同步：全部一致 |
| --- | --- |
| ![执行日志](docs/screenshots/data-step4-log.png) | ![全部一致](docs/screenshots/data-step3-same.png) |

| 结构同步：选择表 | 结构同步：结构结果与对照 |
| --- | --- |
| ![结构同步选择表](docs/screenshots/structure-step2-tables.png) | ![结构结果](docs/screenshots/structure-step3-diff.png) |

| 结构同步：部署 DDL 脚本 | 结构同步：执行日志 |
| --- | --- |
| ![结构部署脚本](docs/screenshots/structure-step4-script.png) | ![结构执行日志](docs/screenshots/structure-step4-log.png) |

| English UI |
| --- |
| ![English home](docs/screenshots/home-english.png) |

## 安装

打包产物位于 `dist/com.dbxsync.datasync-0.3.0-windows-x64.dbxp`（未签名开发包，另附 `.artifact.json`）。

1. 打开 DBX → **插件中心**，开启「允许安装未签名开发包」。
2. 选择「安装本地插件」，选中 `.dbxp` 文件。
3. 安装后，插件提供三种连接类型：`MySQL / MariaDB`、`PostgreSQL`、`SQLite`，以及一个名为「数据同步 / Data Sync」的工作台。

### 准备连接

插件自带连接类型（`datasync-mysql`、`datasync-postgres`、`datasync-sqlite`），与 DBX 内置连接分开管理：

1. 在 DBX 的「连接」页新建连接，类型选择插件提供的 MySQL / PostgreSQL / SQLite，填写地址与账号（SQLite 填写数据库文件的绝对路径，文件需已存在）。
2. **源库和目标库都需要在 DBX 中分别打开一次**（点击左侧连接），插件 sidecar 通过宿主的 `connection/connect` 建立会话；未打开的连接不会出现在工作台的下拉列表中。
3. 打开插件工作台，首页会显示「已打开 N 个连接」，选择「数据同步」或「结构同步」进入向导。

> 插件只使用「已通过 DBX 打开」的连接会话来执行元数据读取、比对与部署；断开连接后，对应连接会从工作台自动移除，已选配对与结果会被重置或提示重试。

## 使用流程

### 首页

- 两张工具卡片分别进入「数据同步」与「结构同步」，两者共用同一套源 / 目标选择（步骤 1）与部署页面框架。
- 顶栏「刷新连接」重新读取已打开连接；未检测到连接时会提示先在 DBX 中打开源库与目标库。

### 数据同步

1. **选择源与目标**：左侧为源（读取参考），右侧为目标（将被修改），分别选择连接与数据库 / 模式（PostgreSQL 为数据库 + schema）；信息框显示类型、名称、主机、端口、数据库、用户名与服务器版本。可一键交换源与目标；「选项」可设置整批比较规则。
2. **选择表和映射**：
   - 表格每行是一组表配对：勾选框、源表下拉、目标表下拉、键映射按钮、字段映射按钮、可选的 `WHERE` 条件输入框（`WHERE` 后的 SQL 片段）。默认按同名表自动配对，源表无同名目标时目标留空且不可勾选；仅有目标表的行默认不勾选。
   - 点击「键映射 / 字段映射」打开映射弹窗：字段映射页签可自动匹配、添加 / 删除列映射并查看两侧类型；键映射页签勾选用于定位同一行的匹配键（至少一个，默认取源表主键）；保存时校验不完整、重复的源 / 目标列与空匹配键。
   - 选择比较模式：「比较 & 预览」（推荐，先看结果再部署）或「比较 & 部署」（比较完成后自动进入部署并执行）。
3. **比较结果**：
   - 工具栏：显示相同表（等价于「全部」）、结果下拉筛选（仅差异 / 仅相同 / 全部）。
   - 上方结果表：每张表一行，显示源表、目标表、新增 / 更新 / 删除 / 相同计数与消息（语句数为已勾选变更数；失败的表示红并带错误信息）；点击行切换当前表，勾选框可整表全选 / 取消。
   - 下方预览：左右双栏只读对照（源 / 目标同屏，变更单元格绿色 / 红色删除线高亮），源侧带行勾选框与操作行（新增、更新默认勾选，删除默认不勾选，相同行不可选）；目标侧镜像选中高亮。
   - 预览工具：当前表筛选标签（仅差异 / 全部 / 新增 / 更新 / 删除 / 相同）、全选当前表 / 全不选当前表 / 勾选删除行、分页（上一页 / 下一页，50 / 100 / 200 / 500 条每页）、页脚显示当前页行数与已选统计。
   - 底部：上一步、重新比较、下一步（有已勾选变更时可进入部署）。
4. **部署**：
   - 「部署脚本」：显示 2 张表 / 语句数 / 目标方言、复制脚本按钮、「某条语句失败时继续执行其余语句」开关、「开始」按钮；脚本按表分段（`-- 源 → 目标 (N 条语句)`）并高亮 SQL 关键字、字符串、数字与注释。
   - 点击「开始」后全屏进度遮罩显示执行进度，完成后自动切到「消息日志」：执行前为比较提示（逐表已选语句数），执行后为部署结果（成功 / 部分失败 / 回滚、逐表语句数、耗时、错误序号 / 错误信息 / 出错 SQL）。
   - 执行完成后可返回「比较结果」查看，或点「重新比较」按当前配对与规则重新生成结果。

### 结构同步

1. **选择源与目标**：与数据同步相同（源结构为基准，目标结构将被修改）。
2. **选择表**：列出两库中所有普通表（忽略大小写合并），每行显示表名、源库是否存在、目标库是否存在及说明（两库均存在 / 仅在源库：将在目标库新建 / 仅在目标库：勾选后将删除目标表）。默认勾选源库中存在的表；仅在目标库存在的表默认不勾选，勾选后会生成 `DROP TABLE`。同样提供「比较 & 预览 / 比较 & 部署」模式。
3. **结构比较结果**：
   - 上方结果表：源表、目标表、新建 / 删除 / 修改 / 相同计数与消息（DDL 条数或错误信息）；点击行切换当前表，可勾选 / 取消每张表是否参与部署（无变更、失败或已执行的表不可勾选）。
   - 下方预览：标题行显示结构变更、源 / 目标结构标签与 DDL 条数；变更清单逐条列出「新增 / 删除 / 修改」徽章、对象（表 / 列 / 主键 / 索引）、名称与详情；左右结构对照表展示列名、类型、可空、默认值（变更列 / 行高亮，主键带 `PK` 标记），下方列出索引标签，底部展示警告（如不支持属性的范围提示、SQLite 重建表备份提示）。
   - 底部可「重新比较」或「下一步」进入部署。
4. **部署**：
   - 「部署脚本」按目标方言高亮显示全部选表的 DDL 语句与警告；「消息日志」在部署前后展示逐表执行结果（成功 / 失败 / 回滚、耗时、错误语句）。
   - 部署完成后结果写入目标库（例如创建缺失表与索引、删除多余列 / 索引 / 表、重建 SQLite 表并保留数据），执行进度通过进度遮罩展示。

## 同步语义与注意事项

### 数据同步

- **语句顺序**：每张表内始终为 `DELETE` → `UPDATE` → `INSERT`，避免同键冲突与唯一索引顺序问题。
- **UPDATE 只更新变更列**：`SET` 子句只包含发生变化的非键列，`WHERE` 使用目标表当前值的匹配键；写入值取自源表行。
- **字面量按目标列类型生成**：字符串按方言转义，二进制按方言输出十六进制字面量（如 `X'01FF'`），日期时间、数值做规范化；无法安全转换的极端值会直接报错。
- **事务边界**：每张表在其目标连接上使用独立事务（默认失败回滚该表、其余表继续执行；勾选「某条语句失败时继续执行其余语句」后表内每条语句以 `SAVEPOINT` 保护，失败语句单独回滚、已成功语句提交）。表与表之间不共享事务，前表已提交的更改不会因后表失败而撤销。
- **比较规则**：「忽略首尾空格」「忽略大小写」「NULL 视为空字符串」对整批生效；最大读取行数按表计算（默认 100000，范围 1 ~ 1,000,000），超过即报错中止该表而不影响其它表。
- **匹配键**：用于定位同一行，必须唯一标识每一行；出现重复键会直接报错并提示涉及的表。每张表至少需要一个匹配键，默认取源表主键对应的列。
- **过滤条件**：`WHERE` 后的 SQL 片段，源 / 目标分别生效；不要包含 `WHERE` 关键字或结尾分号；同一侧所有已选表共用。
- **SQLite**：只打开已存在的数据库文件（`SQLITE_OPEN_READ_WRITE`），不会自动创建新库。
- **视图**：数据同步列表会列出视图，但向视图写入是否可行取决于数据库；建议只同步普通表，或为视图配置 `INSTEAD OF` 触发器。

### 结构同步

- **比较范围**：表存在性；列（数据类型、是否可空、默认值、是否自增、是否为主键列）；主键（列与顺序、约束名）；二级索引（名称、唯一性、列顺序）。
- **不比较**：外键、触发器、注释、存储引擎、字符集 / 排序规则、分区、`CHECK` 约束；表达式索引与部分索引会被跳过（预览中会有警告提示）。
- **DDL 生成**：
  - MySQL：`ALTER TABLE … ADD / DROP / MODIFY / CHANGE COLUMN`、`DROP / ADD PRIMARY KEY`、`ADD [UNIQUE] INDEX`、`DROP INDEX`。
  - PostgreSQL：`ALTER TABLE … ADD / DROP COLUMN`、`ALTER COLUMN … TYPE / SET|DROP NOT NULL / SET|DROP DEFAULT`、`ADD GENERATED BY DEFAULT AS IDENTITY`、`DROP CONSTRAINT <pk>`、`ADD PRIMARY KEY`、`CREATE [UNIQUE] INDEX … ON schema.table`、`DROP INDEX schema.name`。
  - SQLite：加列 / 删列 / 加删索引使用普通 `ALTER TABLE` / `CREATE INDEX` / `DROP INDEX`；当列定义变化（类型、可空、默认值、自增）或主键变化时采用**整表重建**：创建临时表 `st__dbxsync_new` → 按共享列复制数据 → 删除旧表 → 重命名新表 → 重建索引。预览与日志会提示先备份目标数据；SQLite 要求新增 `NOT NULL` 列必须带默认值，否则执行会失败。
- **方言与跨库**：DDL 始终按**目标连接方言**生成；当源与目标方言不同时，预览警告会提示类型改写与可能的兼容性问题。
- **仅普通表**：视图不会出现在结构同步选择列表；若直接调用协议请求视图，比较会返回明确错误。同批请求重复表名（忽略大小写）或空列表会被拒绝。
- **执行语义**：按表顺序依次在目标连接执行其 DDL；每张表单独执行，某张表失败不会中断其余表的部署，报告会逐表列出成功 / 失败 / 回滚与错误信息。
  - PostgreSQL / SQLite 的表级 DDL 在事务中执行，失败会回滚该表（SQLite 重建表涉及多步语句，失败按表事务回滚）。
  - **MySQL DDL 会隐式提交**，无法回滚（协议中该表 `transactional: false` 且不计入 `rolledBack`），请在部署前确认脚本。
- **默认勾选**：比较后有变更的表默认选中；仅在目标库存在、源库不存在的表默认不选中（勾选即会在部署时 `DROP TABLE`）；无变更、比较失败或已执行的表不可勾选，重复执行会跳过已执行的表。
- **上限与缓存**：单次结构比较最多 100 张表；结构批次缓存最多保留 8 批（LRU 淘汰），过期后需重新比较。

### 已知限制

- 暂不支持 Oracle、SQL Server、ClickHouse 等其它数据库。
- MySQL / PostgreSQL 支持 `disable / prefer / require` 三种 SSL 模式（建立 TLS 加密连接），但不校验证书，也不支持自定义 CA 或客户端证书。
- 数据同步单次最多 20 张表，结构同步单次最多 100 张表；数据同步批次共享 64 个单表结果缓存与 8 个批次缓存（LRU），结构同步保留 8 个批次。
- 数据同步只支持按匹配键逐行对齐，不支持无键表的整行匹配；逐行勾选只作用于当前分页（单页 50 / 100 / 200 / 500 行），跨页批量操作用「全选当前表 / 全不选当前表 / 勾选删除行」。
- SQL 预览整批最多返回 2000 条语句；每张表的执行报告最多返回 100 条错误明细（`errorsTruncated` 标记截断）。
- 结构同步不处理外键、触发器、注释、存储引擎、字符集 / 排序规则、分区、`CHECK` 约束、表达式 / 部分索引与视图；SQLite 重建表期间会锁定该表，生产环境请先备份。
- 同步为显式触发的一次性操作，不支持定时任务、增量 CDC 或跨表外键依赖排序。

## 后端协议（JSON Lines）

Sidecar 通过 stdio JSON Lines 与宿主通信，插件对外方法如下（均通过 `window.dbxPlugin.invoke(method, params)` 调用）：

| 方法 | 说明 |
| --- | --- |
| `sync/connections` | 列出已通过 DBX 打开的连接（`{ connections: [{ id, name, dialect, host, port, database, username }] }`） |
| `sync/namespaces` | 入参 `{ connectionId }`；返回 `{ kind: "database" \| "schema", items, default }` |
| `sync/tables` | 入参 `{ connectionId, namespace }`；返回 `{ tables: [{ name, kind }] }`（`kind` 为 `table` 或 `view`） |
| `sync/connection_info` | 入参 `{ connectionId }`；返回连接信息与 `serverVersion`（如 `SQLite 3.55.0`、`MySQL …`、`PostgreSQL …`） |
| `sync/table_meta` | 入参 `{ connectionId, namespace, table }`；返回列与主键元数据（行映射弹窗使用） |
| `sync/compare_tables` | 入参 `{ tables: [{ source, target, pairs?, keyPairs? }], options? }`；一次比对 0~20 张表，返回 `{ batchId, results, summary }`，成功项带 `diffId`、计数、列与勾选统计，失败项为 `{ status: "error", error, … }` |
| `sync/page` | 入参 `{ diffId, filter, offset, limit }`；分页读取差异行（`filter`：`diff` / `all` / `insert` / `update` / `delete` / `same`） |
| `sync/select` | 入参 `{ diffId, ids? / actions?, value }`；逐行或整表勾选 / 取消，返回 `selectedCount` 与 `selectedByAction` |
| `sync/preview_batch` | 入参 `{ batchId, maxStatements? }`；按表返回已勾选语句与合并 SQL |
| `sync/execute_batch` | 入参 `{ batchId, continueOnError? }`；按表独立事务执行，返回 `{ success, total, executed, failed, rolledBack, tables, elapsedMs }` |
| `sync/discard_batch` | 丢弃批次及其全部 `diffId` |
| `structure/compare` | 入参 `{ source: { connectionId, namespace }, target: { … }, tables: [tableName] }`；返回 `{ batchId, entries, summary }`，每项含 `status / error / selected / executed / counts / hasChanges / changes / statements / sourceStructure / targetStructure / warnings` |
| `structure/select` | 入参 `{ batchId, index, selected }`；切换某张表是否参与部署 |
| `structure/preview` | 入参 `{ batchId }`；返回 `{ sections, sql, totalStatements, dialect }`（仅包含已勾选且有变更的表，按表分段并合并 SQL） |
| `structure/execute` | 入参 `{ batchId, continueOnError? }`；逐表在目标连接执行 DDL，返回 `{ success, total, executed, failed, rolledBack, tables: [{ table, dialect, transactional, success, executed, failed, rolledBack, errors, … }] }` |
| `structure/discard` | 入参 `{ batchId }`；丢弃结构比较批次 |

单表兼容方法 `sync/compare`、`sync/preview_sql`、`sync/execute`、`sync/discard` 保持可用。事件方面：`datasync/connections-changed` 通知连接变化；`datasync/progress` 的 `kind` 为 `compare` / `execute`（数据同步）或 `struct-compare` / `struct-execute`（结构同步），携带 `batchId`、`done` / `total`、`table`、`overallDone` / `overallTotal` 等进度字段。

## 项目结构

```
dbx-data-sync/
├─ manifest.json          # 插件清单：连接类型、工作台贡献、权限与双语本地化（0.3.0）
├─ dbx-plugin.toml        # 打包配置：Rust 后端目录 / 二进制名、打包包含 assets 与 ui
├─ .dbx-store.json        # 插件商店展示文案与更新日志
├─ assets/                # 插件与数据库图标（SVG）
├─ backend/               # Rust Sidecar（JSON Lines 协议）
│  ├─ Cargo.toml
│  └─ src/
│     ├─ main.rs          # Sidecar 入口、RPC 分发、批次缓存、比对 / 执行与结构同步流程
│     ├─ driver.rs        # MySQL / PostgreSQL / SQLite 连接、元数据与表结构读取、事务执行
│     ├─ structure.rs     # 结构差异比较、DDL 生成（含 SQLite 表重建）与警告
│     ├─ dialect.rs       # 各方言标识符引用与字面量渲染
│     ├─ value.rs         # Cell 值模型、规范化、键比较
│     ├─ diff.rs          # 比对规则、键匹配、差异分类与选择统计
│     └─ sqlgen.rs        # 根据差异生成 UPDATE / INSERT / DELETE SQL
├─ ui-src/                # 工作台前端源码（i18n.js / style.css / app.js）
├─ ui/
│  └─ index.html          # 由 scripts/build-ui.mjs 生成并内联 CSS + JS 的单文件前端
├─ scripts/
│  ├─ build-ui.mjs        # 打包 ui-src → ui/index.html
│  └─ e2e-sqlite.mjs      # 基于 SQLite 的端到端协议测试（Node.js 22+）
├─ docs/screenshots/      # README 截图
└─ sdk/                   # 本地 Sidecar SDK 源码（开发测试时通过 patch 引用）
```

## 开发

要求：Node.js 22+、Rust 稳定工具链、对应 C 编译器（Windows 上需 MSVC 生成工具；SQLite 通过 `rusqlite` 的 `bundled` 特性静态编译）。

### 修改前端界面

```bash
node scripts/build-ui.mjs   # 将 ui-src/{i18n.js,style.css,app.js} 拼装为 ui/index.html
```

前端无构建依赖、零外部请求；`ui/index.html` 为可直接加载的单文件。

### 本地浏览器调试

```bash
dbx-plugin dev --path . --port 5190
```

CLI 会自动构建 Rust 后端并加载 `ui/index.html`。打开 `http://127.0.0.1:5190`，在左侧保存并打开两个连接后即可在首页选择工具调试。开发凭据以明文保存在 `.dbx-dev/`，该目录已在 `.gitignore` 中排除。

> 如果 `dbx-plugin dev` 在 Windows 上遇到 `Failed to clean up ... (os error 5)`（杀毒软件 / 同步盘占用构建目录），可把 Cargo 的 target 目录指到系统盘临时目录，例如：
> `CARGO_TARGET_DIR=C:/Temp/dbx-target dbx-plugin dev --path . --port 5190 --data-dir C:/Temp/dbx-dev-data`

### 后端单元测试

`Cargo.toml` 以版本号依赖 `dbx-plugin-sdk`（打包时由 CLI 注入内置 SDK 路径）。本地直接运行测试时，通过 `--config` 把 SDK patch 到仓库内的 `sdk/`：

```bash
cd backend
cargo test --config 'patch.crates-io.dbx-plugin-sdk.path="../sdk/dbx-plugin-sdk"'
```

共 25 个单元测试，覆盖方言引用与字面量、值规范化、比对规则、重复键检测、SQL 生成顺序，以及结构差异比较与各方言 DDL 生成（MySQL / PostgreSQL / SQLite 含重建表）等。

### 端到端测试（SQLite）

E2E 脚本会创建两个临时 SQLite 数据库，启动 Sidecar 走完 JSON-RPC 全流程：握手、连接测试 / 连接 / 断开、命名空间与表元数据、单表与多表数据比对、分页与筛选、勾选、SQL 预览与截断、事务执行与回滚、继续执行（SAVEPOINT）、比较规则、过滤下推、批量比对与批量执行、批次丢弃与过期；以及结构同步能力——`sync/connection_info`、`structure/compare` 对表 / 列 / 主键 / 索引差异的计数与变更明细（含视图报错、仅源 / 仅目标表、空表与非空表）、`structure/select`、`structure/preview` 的分段与合并 SQL、`structure/execute` 的逐表部署与失败隔离（`struct_bad` 加 `NOT NULL` 列失败回滚、`struct_rebuild` 重建保留数据、幂等跳过已执行表）、参数校验与 `structure/discard` 过期。

```bash
# 方式一：构建后端后直接运行（设置 CARGO_TARGET_DIR 时脚本会自动查找 debug / release 产物）
cd backend && cargo build --config 'patch.crates-io.dbx-plugin-sdk.path="../sdk/dbx-plugin-sdk"'
cd .. && node scripts/e2e-sqlite.mjs

# 方式二：显式传入二进制路径（例如打包产物中解压出的二进制，或 dist/.build-* 下的产物）
node scripts/e2e-sqlite.mjs /path/to/dbx-plugin-dbx-data-sync.exe
```

成功时输出 `All E2E checks passed.`。

### 打包

```bash
dbx-plugin package .
```

该命令会以 release 配置构建 Rust 后端，暂存 `manifest.json`、`assets/`、`ui/`，并在 `dist/` 生成未签名的 `.dbxp` 候选包与 `.artifact.json`（包含目标平台、SHA-256 与大小）。

> Windows 上如果构建目录所在磁盘（例如 D 盘同步盘 / 网络盘）出现 `Failed to clean up ... os error 5`，可把输出目录临时指到本地系统盘，再把产物复制回 `dist/`：
> `dbx-plugin package . --output-dir C:/Temp/dbx-dist`

## 权限

| 权限 | 用途 |
| --- | --- |
| `host.workbench` | 注册「数据同步」工作台界面（首页选择数据同步 / 结构同步） |
| `host.events` | 接收连接变化、语言环境变化等宿主事件；向前端发送比较 / 执行进度 |
| `host.storage` | 预留的宿主存储权限 |

## 许可

Apache-2.0
