# CF SVN Hub

部署在 Cloudflare 上的单组织私有 SVN 仓库服务。

**当前写入限制**：单文件写入上限为 **4 MiB**。上限按服务端重建后的完整文件大小计算。

## 功能概览

- 使用 Cloudflare Workers、Durable Objects 和 R2 托管仓库。
- 通过 HTTPS 支持标准 SVN 客户端。
- 支持多个私有仓库，以及检出、更新、提交和查看历史。

- 在网页后台浏览文件、复制 SVN 地址、管理成员和目录权限。
- 使用标准 SVN dump 格式迁移仓库，保留修订、属性和复制历史。

项目处于原型验证阶段，尚未覆盖所有 SVN 操作。迁移前请保留原仓库并验证导出结果。Cloudflare 免费额度取决于实际请求量和存储量。

[首版实现方案](docs/v1-design.md)

## 本地快速体验

准备 Node.js、npm 和 SVN 命令行客户端。在项目根目录运行以下命令。

```sh
npm ci
npx vite build
PORT=8787 SVN_REPOSITORIES='{}' SVN_STATE_DIR=.cloudflare/local-data node scripts/serve-read-only.mjs
```

打开 [本地管理后台](http://127.0.0.1:8787/admin/)。未设置 `SVN_AUTH` 或 `SVN_MEMBERS` 时，本地脚本使用用户名 `demo` 和令牌 `local-demo-only`。这组凭据仅供本机测试。

在「仓库」中创建名为 `team` 的空仓库。另开终端运行以下命令，提示输入密码时填写令牌。

```sh
svn checkout http://127.0.0.1:8787/svn/team team --username demo --no-auth-cache
cd team
echo 'Hello SVN' > hello.txt
svn add hello.txt
svn commit -m "首次提交" --username demo --no-auth-cache
svn log -l 1 --username demo --no-auth-cache
```

上面的启动命令将本地数据保存在 `.cloudflare/local-data`。省略 `SVN_STATE_DIR` 时，重启后数据会丢失。

## 部署到 Cloudflare

1. 在目标账号启用 R2，创建私有存储桶 `cf-svn-hub-files`。如需改名，请同步修改 [部署配置](cloudflare.config.ts)。
2. 在项目根目录登录 Cloudflare，核对预览中的账号、Worker 名称和绑定，再部署。

   ```sh
   npm ci
   npx cf auth login
   npx cf deploy --dry-run
   npx cf deploy
   ```

3. 在 Cloudflare 控制台打开 Worker `cf-svn-hub` 的变量和密钥设置。添加加密密钥 `SVN_AUTH`，值按 `用户名:随机令牌` 填写，使用英文冒号和高强度 ASCII 随机令牌。不要将真实令牌写入代码或提交到 Git。
4. 新组织建议同时添加文本变量 `SVN_REPOSITORIES`，值为 `{}`，保存并部署配置。省略该变量会预设兼容仓库 `project`，其根目录规则允许所有成员写入，实际权限仍受成员角色限制。
5. 打开部署地址下的 `/admin/`，用上一步配置的用户名和令牌登录。按[首次使用](#首次使用)创建仓库并授权。迁移已有仓库时请选择「等待导入 dump」。创建空仓库会发布 r0，之后无法向该仓库执行 `load`。

Worker 通过绑定访问 Durable Objects 和 R2。组织配置保存在一个 `Management` 实例中，每个仓库按需创建独立的 `Repository` 实例，文件共用同一个私有 R2 桶。日常新建仓库无需重新部署或登录 Cloudflare。

## 本地协议验证

运行 `npm ci` 和 `npm run check`。检查需要 Node.js、Python 3、svn、svnadmin 和 curl。
脚本使用本地 Workers 运行时及持久化 DO 与 R2，重启后再验证标准 SVN 客户端。
支持普通文件、嵌套目录和版本化属性。支持完整深度工作副本的混合基准更新，以及同仓库文件与子目录的带历史复制。

## 旧版平面仓库初始化（可选）

一般迁移请使用[标准 SVN dump 和 load](#标准-svn-dump-和-load)。以下方式用于兼容原有的平面测试仓库。

用 `python3 scripts/export-snapshots.py /path/to/local/svn-repository > manifest.json` 导出小型本地仓库。
导出器在仓库包含子目录或 SVN 属性时返回错误。请用测试仓库验证。

用管理员凭据通过 HTTPS 向 `/_seed` 发送 JSON 文件，方法为 PUT。
初始化只允许发布一次。完成后用相同凭据访问 `/svn/project`。

线上验收使用空白测试实例。把部署地址和测试凭据分别置于 `SVN_TEST_ORIGIN` 与 `SVN_AUTH` 环境变量，再运行 `npm run check`。
该检查会用临时 SVN 仓库初始化测试实例。已经初始化的实例会拒绝再次导入。

## 提交验证

运行 `SVN_TEST_WRITE=1 npm run check` 验证 SVN 1.14 客户端的提交。检查覆盖普通文件修改、二进制文件新增、删除、过期冲突和历史读取。本地运行还会在提交后重启运行时，再读历史文件。

服务接受 SVN HTTP v2 的基础提交事务与 svndiff0。文件内容写入 R2 后，服务器用一笔 DO 事务检查冲突并发布修订。重复提交同一事务会返回已发布的修订。管理员可以手动清理超时事务和未引用对象。

线上提交验收会修改测试仓库。仅在包含标准验收数据且最新修订为 r2 的测试实例上启用。若测试仓库已初始化，额外设置 `SVN_TEST_RESUME=1`。代理环境可以用 `SVN_TEST_PROXY` 指定 SVN 使用的 HTTP 代理。

运行 `SVN_TEST_TREE=1 npm run check` 验证嵌套目录和版本化属性。检查使用 `svn mkdir`、`svn propset`、`svn propdel`、`svn propget`、`svn ls -R`、`svn commit` 和 `svn update`。读取旧修订可以查到属性修改或目录删除前的数据。旧的快照导出工具仍只接受平面仓库。带目录和历史的仓库使用下文的标准 dump 工具。

对已初始化的 HTTPS 测试仓库，可以设置 `SVN_TEST_TREE=only`，并沿用上文的地址和凭据变量。
此模式会在仓库中提交目录及属性改动，最后提交目录删除。测试修订会保留。

运行 `SVN_TEST_HISTORY=1 npm run check` 验证混合基准更新和带历史复制。检查使用 `svn update`、`svn copy`、`svn info`、`svn log -v` 和 `svn cat -r`，并确认旧修订可沿复制关系回读。对已初始化的线上测试仓库，设置 `SVN_TEST_HISTORY=only`，沿用线上地址和凭据变量。验收会提交测试路径并在最后提交删除，历史修订保留。

## 组织成员与权限

日常管理请使用网页后台。首次保存后台设置前，也可以用 Worker 密钥 `SVN_MEMBERS` 保存成员 JSON 数组。每名成员包含 `username`、`role` 和 `tokenSha256`。角色为 `admin`、`write` 或 `read`。为每名成员生成独立随机令牌，将令牌的 SHA-256 小写十六进制摘要写入配置。把原令牌私下交给成员，供 SVN 客户端在 HTTPS 上登录。

- `admin` 可以初始化仓库、提交和强制处理文件锁。
- `write` 可以提交及管理自己的文件锁。
- `read` 可以检出、更新和查历史。
- 删除成员或替换其摘要可以撤销旧令牌。每次请求都会检查当前配置。设置 `SVN_MEMBERS` 后，旧的 `SVN_AUTH` 凭据失效。

## 客户端兼容验收

本地可以组合设置 `SVN_TEST_ACCESS=1`、`SVN_TEST_SPARSE=1`、`SVN_TEST_HISTORY=1` 和 `SVN_TEST_LOCKS=1` 后运行 `npm run check`。

已验证的客户端操作包括普通文件锁、工作副本移动、整份目录工作副本切换、指定修订合并、普通 blame 和同仓库目录 externals。合并跟踪和自动重整合仍待实现。Blame 的文件历史报告目前限制为 8 MiB 的累计完整内容，不包含合并来源归因。

## 废弃数据清理

管理员可以通过 HTTPS 向 `/_cleanup` 发送 POST。默认预览。检查结果后，用 `/_cleanup?mode=apply` 执行。接口每次最多扫描 100 个 R2 对象，并清理最多 100 条已过期的事务或导入记录。跟随返回的 `nextCursor` 扫描下一页。如果 `moreExpired` 为真，可以继续调用，直到清完过期记录。

清理保护所有已发布修订和有效事务引用的数据，也保护尚在写入的对象。事务和导入暂存的有效期为 24 小时。仅使用该项目的专用 R2 存储桶。近期提交的文件即使已从最新修订删除，只要历史还在引用就会保留。

本地验证可运行 `node scripts/check-cleanup.mjs` 与 `SVN_TEST_CLEANUP=1 npm run check`。

## 标准 SVN dump 和 load

使用管理员凭据访问测试实例。把 `SVN_AUTH` 设为管理员的 `用户名:令牌`，再运行：

```sh
python3 scripts/svn-dump.py load https://your-worker.example source.dump
python3 scripts/svn-dump.py dump https://your-worker.example exported.dump
```

- `load` 仅适用于等待导入的未初始化仓库。输入必须是从 r0 开始的完整 SVN dump。工具在本地用 `svnadmin load` 和 `svnadmin dump` 规范化输入，因此也可以读取 `svnadmin dump --deltas` 的输出。文件对象逐个上传，每个对象最多 16 MiB。修订和路径变更分开存储，每批最多 100 条路径变更。全部校验后才发布仓库。
- 导入中断时，用脚本打印的 ID 和同一份 dump 运行 `load ... --import-id <ID>`。导入会跳过已上传的对象，并从服务端确认的批次继续。
- `dump` 导出标准 SVN dump。若输出文件已存在，工具会报错。可以用 `svnadmin load` 将导出文件恢复到一个空的原生 SVN 仓库。
- 导入和导出保留仓库 UUID、修订号、修订属性、目录、二进制内容、节点属性和复制来源。成员令牌、服务器锁和未提交事务由实例单独管理。
- 仓库导入可以包含超过 4 MiB 的历史文件。日常 SVN 提交仍受 4 MiB 单文件写入限制。

运行 `bash scripts/check-dump.sh` 验证从原生 SVN 到 CF SVN Hub 再回到原生 SVN 的往返流程。

运行 `SVN_TEST_LARGE_DUMP=1 bash scripts/check-dump.sh` 可以验证超过 16 MiB 的完整仓库和单修订超过 100 条路径的分批导入。读协议暂时仍在请求内重建修订快照。

线上 dump 往返验收必须使用空白测试实例。设置 `CF_SVN_DUMP_TEST=1` 部署时会使用独立的 `cf-svn-hub-dump-test` Worker 和 `cf-svn-hub-dump-test-files` R2 存储桶。配置测试管理员令牌后，将地址置于 `SVN_TEST_ORIGIN`，再运行 dump 验收脚本。若本机的 SVN 客户端需要代理，可以设置 `SVN_TEST_PROXY`。

## 多仓库和目录权限

首次保存后台设置前，可以在 Worker 的 `SVN_REPOSITORIES` 配置中声明仓库名和规则。每个仓库使用独立 Durable Object。新增仓库使用各自的 R2 键前缀。原有 `project` 仓库保留原地址和存储位置。

```json
{
  "project": [
    {"user":"*","path":"","access":"read"}
  ],
  "team": [
    {"user":"*","path":"","access":"read"},
    {"user":"alice","path":"docs","access":"write"},
    {"user":"*","path":"private","access":"none"}
  ]
}
```

- 仓库名使用小写字母、数字和连字符。团队仓库地址为 `/svn/team`。
- `path` 是仓库内相对路径。空字符串代表根目录。最具体的路径规则优先，同一路径上个人规则优先于通配规则。访问子路径必须可以读取其所有父目录。
- `access` 可设为 `none`、`read` 或 `write`。成员角色仍是权限上限。管理员可以访问所有已声明仓库。设置仓库配置后，未声明的仓库或未获授权的路径默认拒绝访问。
- 对部分目录不可读的成员，目录列表、检出、更新和历史文件读取按目录规则过滤。仓库日志与 blame 暂不可用。撤销权限无法移除成员已经检出的本地文件。
- 管理员可以将 `https://your-worker.example/_repos/team` 作为标准 dump 工具的地址。导入完成后，成员使用 `/svn/team`。旧的根级导入、导出和清理接口仍指向 `project`。

运行 `bash scripts/check-repositories.sh` 验证仓库隔离、目录读写限制、历史读取限制、递归删除保护和独立导出。

## 网页管理后台

管理员访问 `/admin/`，用管理员账号和个人令牌登录。网页可以创建 SVN 仓库、添加成员、修改角色、重置或撤销令牌，以及设置仓库的目录权限。

- 新仓库可以直接初始化为 r0，也可以选择「等待导入 dump」。后者是标准 dump 导入的目标。
- 添加成员或重置令牌时，可以自动生成或自定义个人令牌。自动生成的令牌只显示一次。自定义令牌不回显。后台只保存 SHA-256 摘要。
- 首次在网页保存设置时，后台会将现有的 `SVN_MEMBERS`、`SVN_REPOSITORIES` 或兼容凭据导入管理实例。此后，以管理实例中的设置为准。仓库数据仍存放在各自的 Durable Object 和 R2 路径中。
- 当前登录的管理员不能在自己的会话中撤销账号、降级或重置自己的令牌。可以用另一名管理员操作。

### 浏览文件和复制 SVN 地址

管理员点击仓库名打开文件页，也可以在仓库详情中选择「文件」。文件页显示最新修订。点击目录名进入子目录，点击上方路径返回任意上级。搜索框只筛选当前目录。

- 在路径栏或列表中点击「复制 URL」，可以复制仓库、目录或文件的 SVN 地址。地址不含令牌。接收者仍必须具备对应的 SVN 权限。
- 路径包含 `@` 时，文件页额外提供「复制 SVN 命令」。命令在目标地址末尾补上 `@`，防止 SVN 命令行将文件名的一部分解析为修订号。
- 支持预览不超过 512 KiB 的 UTF-8 文本和不超过 4 MiB 的 PNG、JPEG、GIF、WebP 图片。其他格式或更大的文件可以下载。
- 文件页只读，沿用管理后台的管理员身份验证。复制的 SVN 地址指向当前路径，不固定到某次提交。

### 桌面工作台

- 浏览器地址记录仓库、视图及路径。可以收藏文件和目录页面。浏览器后退、前进时会恢复当前会话内的目录筛选和列表位置。地址栏是管理页面链接，「复制 URL」复制 SVN 客户端地址。
- 右击文件行或点击「···」，可以复制路径、复制 URL、下载或进入目录权限页。文件和权限页共用左侧目录树。等待导入的仓库直接打开设置。
- 「权限」按目录列出成员、全局角色、直接规则或继承来源、实际权限。网页阻止为个人保存因父目录或角色限制而无法生效的授权。父目录授权会影响继承它的子目录，请核对预览再确认。
- 点击成员名可查看各仓库的访问情况。点击其中的仓库名，进入该成员所在的权限页。成员账号属于组织，在仓库中新建账号时，其他仓库的通配规则也会生效。

### 删除和恢复仓库

1. 打开「仓库」，点击目标仓库右侧的「删除」。
2. 核对仓库名，点击「移入回收站」。移入后，SVN 地址和导入、导出接口停止接受新请求。回收站保留历史、目录规则和仓库名，不自动清理。
3. 在「回收站」选择「恢复」可以恢复原地址和历史。撤销成员时，回收站中该成员的个人规则也会移除。

**永久删除前，请停止提交和导入，并备份仓库。** 在「回收站」选择「永久删除」，输入完整仓库名。永久删除开始后无法恢复。后台分批清理 R2 文件和仓库元数据。若请求中断，请刷新回收站并选择「继续删除」。完成后可以重用仓库名。同名新仓库不会沿用原来的历史、权限或 UUID，必须重新检出。

### 自定义令牌

在「成员」中选择「添加成员」或「重置令牌」，将「个人令牌」切换为「自定义令牌」。输入两次相同的令牌。自定义令牌长度为 6 至 128 位，限 ASCII 可见字符，不含空格。建议使用密码管理器生成较长的随机令牌。重置后旧令牌立即失效。更新 SVN 客户端保存的密码。

### 首次使用

1. 在「仓库」中选择「新建仓库」。从零开始时选「创建空仓库」。迁移时选「等待导入 dump」，从仓库详情复制导入命令。已有配置中未发布的仓库也显示为等待导入。
2. 在「权限」中点击「新建成员」。保存令牌后继续授权。只读角色不能提交，读写角色仍受目录规则限制。管理员可以读写全部仓库。
3. 在仓库详情中添加目录规则。新仓库默认仅管理员可以访问。先为成员授予根目录 `/` 的读取权限，再配置子目录。根目录读取权限会向下继承，请检查需要保密的子目录。选择「所有成员」时，规则也适用于将来加入的成员。
4. 在左侧目录树选择目录，核对右侧成员的实际权限。在「设置」中复制检出命令。使用成员用户名登录，密码填个人令牌。

「刷新数据」重新读取成员、规则和仓库状态。多个管理员同时修改规则或角色时，请刷新冲突提示中的配置，核对实际权限后再保存。

运行 `npm run check:panel` 在本地临时实例上执行浏览器回归测试。默认使用已安装的 Chrome，也可以通过 `CHROME_BIN` 指定 Chromium 可执行文件。

运行 `bash scripts/check-admin.sh` 验证后台页面响应、成员和仓库管理接口，以及通过标准 SVN 命令检查配置效果。

## 检出排障

先从后台复制仓库地址，用标准客户端测试。将示例域名、仓库名和用户名替换为实际值。

```sh
svn info https://your-worker.example/svn/team --username alice --no-auth-cache
```

- 出现 `E170013` 和 `E120108` 时，连接意外中断。仅凭这两个错误无法判断账号权限。先检查同一台电脑能否打开后台，再核对域名、HTTPS 连接及客户端网络设置。服务本身不要求配置代理。
- 反复提示登录时，确认使用成员用户名和个人令牌。重置过令牌后，请更新客户端保存的密码。首次在后台保存配置后，修改 Worker 初始密钥不会重置已有成员的令牌。
- 登录后无法读取仓库时，确认仓库已初始化且未删除。普通成员还需具备目标路径及其所有父目录的读取权限。
