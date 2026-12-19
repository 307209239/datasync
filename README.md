# DBX 数据同步（DBX Data Sync）

DBX 插件：对比两个数据库之间的**表数据**，预览差异并生成同步 SQL，在目标库的单个事务中执行新增、更新和删除——体验对标 Navicat 的「数据同步」功能。

- 插件 ID：`com.dbxsync.datasync`
- 当前版本：`0.1.0`
- 支持平台：Windows x64 / macOS / Linux（Rust sidecar，按宿主平台构建）
- 界面语言：简体中文 / English（跟随 DBX 语言设置切换）

![差异结果与执行报告](docs/screenshots/step3-report.png)

## 功能特性

- **任意组合数据源**：MySQL / MariaDB、PostgreSQL、SQLite 两两互相同步（同类型或跨类型均可）。
- **像 Navicat 一样的四步工作流**
  1. 选择源表 / 目标表（连接、数据库 / 模式、表、可选 WHERE 过滤条件），支持一键交换源与目标。
  2. 列映射与匹配键：自动匹配同名同义列，自动识别主键作为匹配键；可手动增删映射、更换匹配键；设置比较规则与最大读取行数。
  3. 差异结果：分页网格展示新增 / 更新 / 删除 / 相同行；更新行同时显示旧值与新值，删除行显示目标旧值；支持按动作筛选、逐行或批量勾选（新增、更新默认勾选，删除默认不勾选，相同行不可选）。
  4. 预览 SQL → 确认执行 → 查看报告：支持一键重新比对、丢弃比对结果。
- **SQL 预览与复制**：按目标方言生成 `DELETE` → `UPDATE` → `INSERT` 顺序的语句，可复制到剪贴板。
- **安全执行**：所有语句在目标库的**单个事务**中执行；默认任一语句失败即整体回滚。勾选「某条语句失败时继续执行其余语句」后，每条语句使用 `SAVEPOINT` 保护，失败语句单独回滚，已成功的语句最终提交，并在报告中标记部分失败。
- **执行报告**：成功 / 失败条数、耗时、失败语句的序号、动作、匹配键、错误信息与出错 SQL（最多展示 100 条，超出提示）。
- **实时进度与连接感知**：执行时通过 `datasync/progress` 事件显示进度条；DBX 中连接打开 / 断开时自动刷新可用连接列表。
- **双语界面与主题适配**：完整的中英文文案；颜色、圆角、字体均使用 DBX 主题 token，自动适配亮色 / 暗色主题。

## 界面预览

| 步骤 1：选择表 | 步骤 2：列映射与匹配键 |
| --- | --- |
| ![选择表](docs/screenshots/step1-select-tables.png) | ![列映射](docs/screenshots/step2-column-mapping.png) |

| 步骤 3：差异结果 | 确认执行 |
| --- | --- |
| ![差异网格](docs/screenshots/step3-diff-grid.png) | ![确认执行](docs/screenshots/step3-confirm-execute.png) |

## 安装

打包产物位于 `dist/com.dbxsync.datasync-0.1.0-windows-x64.dbxp`（未签名开发包，另附 `.artifact.json`）。

1. 打开 DBX → **插件中心**，开启「允许安装未签名开发包」。
2. 选择「安装本地插件」，选中 `.dbxp` 文件。
3. 安装后，插件会提供三种连接类型：`MySQL / MariaDB`、`PostgreSQL`、`SQLite`，以及一个名为「数据同步 / Data Sync」的工作台。

### 准备连接

插件自带连接类型（`datasync-mysql`、`datasync-postgres`、`datasync-sqlite`），与 DBX 内置连接分开管理：

1. 在 DBX 的「连接」页新建连接，类型选择插件提供的 MySQL / PostgreSQL / SQLite，填写地址与账号（SQLite 填写数据库文件的绝对路径，文件需已存在）。
2. **源库和目标库都需要在 DBX 中分别打开一次**（点击左侧连接），插件 sidecar 通过宿主的 `connection/connect` 建立会话；未打开的连接不会出现在工作台的下拉列表中。
3. 打开插件工作台「数据同步」，顶栏会显示「已打开 N 个连接」。

> 插件只读取「已通过 DBX 打开」的连接会话来执行元数据读取、数据比对与同步；断开连接后，对应连接会从工作台自动移除并重置已选表与比对结果。

## 使用流程

### 第 1 步：选择表

- 左侧卡片为**源表**（读取数据），右侧为**目标表**（写入数据）。
- 分别选择连接、数据库 / 模式（MySQL、SQLite 为 `database`，PostgreSQL 为 `schema`）与表；点击中间的交换按钮可互换源与目标。
- 「过滤条件」会分别下推到源表与目标表的查询中（`WHERE` 后的 SQL 片段，**不含 `WHERE` 关键字**），例如 `status = 1 AND created_at >= '2024-01-01'`。过滤条件不同可能导致键集合不同，产生额外的新增 / 删除。
- 卡片底部显示列数与主键信息。选好两张表后点击「下一步：列映射与选项」。

### 第 2 步：列映射与匹配键

- **自动匹配**：先按列名精确匹配；未匹配的源列再按大小写不敏感的唯一同名目标列匹配。源表主键对应的列会自动勾选为**匹配键**。
- **匹配键**：用于在两表之间定位「同一行」，通常选择主键或唯一键。匹配键必须能唯一标识每一行；若出现重复键，比对会直接报错并提示涉及的表，不会静默覆盖。
- 可手动修改每一行的源列 / 目标列、勾选或取消匹配键、添加或删除列映射；未映射的源列会在下方提示。
- **比较选项**
  - 忽略首尾空格：比较前去除字符串两端空白。
  - 忽略大小写：字符串比较不区分大小写（生成 SQL 时仍使用源表的原始值）。
  - NULL 视为空字符串：`NULL` 与 `''` 比较时视为相等（注意：执行同步时仍按源值写入，若要把目标改成空串，请确保源值确实是 `''`）。
  - 最大读取行数：默认 `100000`，可设置 `1 ~ 1,000,000`。
- 点击「开始比对」。

### 第 3 步：差异与执行

- 顶部标签：全部、仅差异、已选、新增、更新、删除、相同（均带计数），点击可筛选当前页。
- 网格列：勾选框、操作徽章、各目标列（列头标记匹配键；当源列与目标列名称不同时显示 `← 源列`）。
  - 新增行：以绿色展示源值。
  - 更新行：变更列以绿色显示新值（源）、红色删除线显示旧值（目标）；未变更列保持普通样式。
  - 删除行：显示目标值并加删除线。
  - 相同行：不可勾选。
  - `NULL`、二进制（`BLOB (n 字节)`）有专门展示；鼠标悬停可查看源 / 目标类型。
- 勾选操作：全选、全不选、勾选全部删除；行勾选与「已选 / 新增 / 更新 / 删除」计数实时更新。
- **预览 SQL**：打开 SQL 预览弹窗，最多返回 2000 条语句（超出时提示已截断），支持复制 SQL。
- **执行同步（N）**：弹出确认框，显示目标表、连接、总语句数以及删除 / 更新 / 新增的分布，并提示单事务语义。可勾选「某条语句失败时继续执行其余语句」。
  - 不勾选：任一语句失败 → 整个事务回滚，报告显示「执行失败，事务已回滚」。
  - 勾选：失败语句回滚到自己的 `SAVEPOINT`，其余成功语句提交，报告显示部分失败及逐条错误。
- 执行期间按钮与勾选框锁定，模态框显示进度。执行完成后显示报告卡片，并允许「重新比对」或「丢弃结果」。
- 如果两张表完全一致，会展示「两张表的数据完全一致」的空状态，可直接重新比对或丢弃结果。

## 同步语义与注意事项

- **语句顺序**：始终为 `DELETE` → `UPDATE` → `INSERT`，避免同键冲突与唯一索引顺序问题（例如先删后插可复用被删除的唯一值）。
- **UPDATE 只更新变更列**：`SET` 子句只包含发生变化的非键列，`WHERE` 使用目标表当前值的匹配键；若匹配键列为空则使用 `IS NULL`。写入值取自源表行。
- **字面量按目标列类型生成**：字符串按方言转义（含单引号转义 / 反斜杠差异），二进制按方言输出十六进制字面量（如 `X'01FF'`），日期时间、数值做规范化；无法安全转换的极端值会直接报错而不是生成可疑 SQL。
- **事务边界**：一个目标连接上的一个事务；不支持跨多个目标库的分布式事务。某些 DDL 或数据库隐式提交行为不受插件控制，请自行确认目标引擎特性（如 MySQL 中表引擎为 MyISAM 时不支持事务）。
- **SQLite**：只打开已存在的数据库文件（`SQLITE_OPEN_READ_WRITE`），不会自动创建新库；源与目标应为两个不同的文件。
- **过滤条件**：原样拼入查询的 `WHERE` 子句，请只使用可信的 SQL 片段；不要包含 `WHERE` 关键字或结尾分号。
- **大表**：两侧数据会全量加载到内存后比对；行数超过「最大读取行数」会报错中止（不会只比对前 N 行）。建议先用过滤条件缩小范围，或按分片多次同步。
- **视图**：表下拉列表中会列出视图，但向视图写入是否可行取决于数据库；建议只同步普通表，或为视图配置 `INSTEAD OF` 触发器。

### 已知限制

- 暂不支持 Oracle、SQL Server、ClickHouse 等其它数据库。
- MySQL / PostgreSQL 支持 `disable / prefer / require` 三种 SSL 模式（建立 TLS 加密连接），但**不校验证书**，也不支持自定义 CA 或客户端证书。
- 比对需要至少一个匹配键列；不支持无键表的整行匹配。
- 只能对当前结果中正在分页展示的行逐行勾选（单页支持 50 / 100 / 200 / 500 行），跨页批量操作请用「全选 / 全不选 / 勾选全部删除」。
- 后端最多同时保留 **8** 个比对结果（LRU 淘汰旧结果）；过期的 `diffId` 会提示重新比对。
- 执行结果中最多返回 **100** 条错误明细（`errorsTruncated` 标记截断）。
- 数据同步为显式触发的一次性操作，不支持定时任务或增量 CDC。

## 项目结构

```
dbx-data-sync/
├─ manifest.json          # 插件清单：连接类型、工作台贡献、权限与双语本地化
├─ dbx-plugin.toml        # 打包配置：Rust 后端目录 / 二进制名、打包包含 assets 与 ui
├─ .dbx-store.json        # 插件商店展示文案
├─ assets/                # 插件与数据库图标（SVG）
├─ backend/               # Rust Sidecar（JSON Lines 协议）
│  ├─ Cargo.toml
│  └─ src/
│     ├─ main.rs          # Sidecar 入口、RPC 分发、比对缓存、执行与进度事件
│     ├─ driver.rs        # MySQL / PostgreSQL / SQLite 连接、元数据、读取、事务执行
│     ├─ dialect.rs       # 各方言标识符引用与字面量渲染
│     ├─ value.rs         # Cell 值模型、规范化、键比较
│     ├─ diff.rs          # 比对规则、键匹配、差异分类与选择统计
│     └─ sqlgen.rs        # 根据差异生成 UPDATE / INSERT / DELETE SQL
├─ ui/
│  └─ index.html          # 单文件工作台前端（内联 CSS + JS，零外部请求）
├─ scripts/
│  └─ e2e-sqlite.mjs      # 基于 SQLite 的端到端协议测试（Node.js 22+）
├─ docs/screenshots/      # README 截图
└─ sdk/                   # 本地 Sidecar SDK 源码（开发测试时通过 patch 引用）
```

## 开发

要求：Node.js 22+、Rust 稳定工具链、对应 C 编译器（Windows 上需 MSVC 生成工具；SQLite 通过 `rusqlite` 的 `bundled` 特性静态编译）。

### 本地浏览器调试

```bash
dbx-plugin dev --path . --port 5190
```

CLI 会自动构建 Rust 后端并加载 `ui/index.html`。打开 `http://127.0.0.1:5190`，在左侧保存并打开两个连接后即可进入工作台调试。开发凭据以明文保存在 `.dbx-dev/`，该目录已在 `.gitignore` 中排除。

> 如果 `dbx-plugin dev` 在 Windows 上遇到 `Failed to clean up ... (os error 5)`（杀毒软件 / 同步盘占用构建目录），可把 Cargo 的 target 目录指到系统盘临时目录，例如：
> `CARGO_TARGET_DIR=C:/Temp/dbx-target dbx-plugin dev --path . --port 5190 --data-dir C:/Temp/dbx-dev-data`

### 后端单元测试

`Cargo.toml` 以版本号依赖 `dbx-plugin-sdk`（打包时由 CLI 注入内置 SDK 路径）。本地直接运行测试时，通过 `--config` 把 SDK patch 到仓库内的 `sdk/`：

```bash
cd backend
cargo test --config 'patch.crates-io.dbx-plugin-sdk.path="../sdk/dbx-plugin-sdk"'
```

共 17 个单元测试，覆盖方言引用与字面量、值规范化、比对规则、重复键检测、SQL 生成顺序等。

### 端到端测试（SQLite）

E2E 脚本会创建两个临时 SQLite 数据库，启动 Sidecar 走完 JSON-RPC 全流程：握手、连接测试 / 连接 / 断开、命名空间与表元数据、比对、分页与筛选、勾选、SQL 预览与截断、单事务执行、重新比对、手动映射与二进制字面量、非法参数、过滤下推、比较规则、整事务回滚、继续执行（SAVEPOINT）、空差异、丢弃结果与未知方法。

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
| `host.workbench` | 注册「数据同步」工作台界面 |
| `host.events` | 接收连接变化、语言环境变化等宿主事件；向前端发送比对进度 |
| `host.storage` | 预留的宿主存储权限 |

## 许可

Apache-2.0
