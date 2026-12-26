# 本地开发与测试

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

## 本地协议验证

运行 `npm ci` 和 `npm run check`。检查需要 Node.js、Python 3、svn、svnadmin 和 curl。
脚本使用本地 Workers 运行时及持久化 DO 与 R2，重启后再验证标准 SVN 客户端。
支持普通文件、嵌套目录和版本化属性。支持完整深度工作副本的混合基准更新，以及同仓库文件与子目录的带历史复制。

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

## 客户端兼容验收

本地可以组合设置 `SVN_TEST_ACCESS=1`、`SVN_TEST_SPARSE=1`、`SVN_TEST_HISTORY=1` 和 `SVN_TEST_LOCKS=1` 后运行 `npm run check`。

已验证的客户端操作包括普通文件锁、工作副本移动、整份目录工作副本切换、指定修订合并、普通 blame 和同仓库目录 externals。合并跟踪和自动重整合仍待实现。Blame 的文件历史报告目前限制为 8 MiB 的累计完整内容，不包含合并来源归因。

## 管理后台与仓库隔离

运行 `npm run check:panel` 在本地临时实例上执行浏览器回归测试。默认使用已安装的 Chrome，也可以通过 `CHROME_BIN` 指定 Chromium 可执行文件。

运行 `bash scripts/check-admin.sh` 验证后台页面响应、成员和仓库管理接口，以及通过标准 SVN 命令检查配置效果。

运行 `bash scripts/check-repositories.sh` 验证仓库隔离、目录读写限制、历史读取限制、递归删除保护和独立导出。

## 迁移测试

运行 `bash scripts/check-dump.sh` 验证从原生 SVN 到 CF SVN Hub 再回到原生 SVN 的往返流程。

运行 `SVN_TEST_LARGE_DUMP=1 bash scripts/check-dump.sh` 可以验证超过 16 MiB 的完整仓库和单修订超过 100 条路径的分批导入。

线上 dump 往返验收必须使用空白测试实例。设置 `CF_SVN_DUMP_TEST=1` 部署时会使用独立的 `cf-svn-hub-dump-test` Worker 和 `cf-svn-hub-dump-test-files` R2 存储桶。配置测试管理员令牌后，将地址置于 `SVN_TEST_ORIGIN`，再运行 dump 验收脚本。若本机的 SVN 客户端需要代理，可以设置 `SVN_TEST_PROXY`。

## SVN 性能验证

```sh
npx vite build
node scripts/check-performance.mjs
python3 scripts/bench-svn.py
SVN_BENCH_MS=230 SVN_BENCH_SIZES=100,500 python3 scripts/bench-svn.py
```

基准脚本只访问本地临时仓库，每个文件有独立内容。脚本在本地转发每个 HTTP 请求前等待指定的毫秒数，默认 40 毫秒。它记录标准 SVN 客户端查询、首次检出、无变更更新、再次检出的耗时和请求数，并逐个校验两次检出的文件。对比不同版本前应分别重新构建。转发器会缓冲响应，结果包含客户端磁盘写入，不代表线上 Cloudflare 的实际延迟。

- 客户端请求批量更新时，服务器在 REPORT 中按顺序返回文件属性和 svndiff 数据，不超过 64 KiB 的文件每批最多并发读取 5 个。更大的文件在同一响应中按不超过 64 KiB 的窗口分段传输，后续小文件继续批量读取。超过 1000 个待传输文件或客户端不请求批量内容时，改用独立 GET。上述阈值只影响传输方式。
- 每个仓库在内存中缓存最多 4096 个不超过 64 KiB 的文件，内容合计不超过 4 MiB。读取缓存前仍需校验当前账号和路径权限。未命中时仍需从 R2 逐个读取对象。
- 仓库按每页 256 条记录读取修订和路径，保留最近构建的 8 棵目录树。初次发布有文件的修订或导入时尝试保存最新目录树，此后每隔 64 个修订再次尝试。单份快照上限 1 MiB，超出时沿用已有快照和增量记录，或从修订记录构建。旧仓库无需重新导入。
