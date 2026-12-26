# SVN 仓库迁移

## 准备目标仓库

在后台选择「仓库 → 新建仓库 → 等待导入 dump」。**不要选择「创建空仓库」**，该选项会创建 r0，无法再导入历史。

在仓库设置中复制导入命令。下文以仓库 `team` 为例，请替换域名和仓库名。管理工具使用 `/_repos/team`，SVN 客户端使用 `/svn/team`。省略仓库路径会操作默认仓库 `project`。

## 导入

在装有 Python 3 和 Subversion 的电脑上，从项目根目录运行命令。将环境变量 `SVN_AUTH` 设为管理员的 `用户名:个人令牌`。已有完整 dump 文件时跳过第一条命令。

```sh
svnadmin dump /path/to/source-repository > source.dump
python3 scripts/svn-dump.py load https://your-worker.example/_repos/team source.dump
```

导入完成后，在后台核对最新修订和目录内容，重新配置成员权限。用标准客户端检出并抽查历史版本，确认无误后再切换团队仓库地址。

## 导出与恢复

```sh
python3 scripts/svn-dump.py dump https://your-worker.example/_repos/team exported.dump
svnadmin create restored
svnadmin load restored < exported.dump
svnadmin verify restored
```

## 限制与断点续传

- `load` 仅适用于等待导入的未初始化仓库。输入必须是从 r0 开始的完整 SVN dump。工具在本地用 `svnadmin load` 和 `svnadmin dump` 规范化输入，因此也可以读取 `svnadmin dump --deltas` 的输出。文件对象逐个上传，每个对象最多 16 MiB。修订和路径变更分开存储，每批最多 100 条路径变更。全部校验后才发布仓库。
- 导入中断时，用脚本打印的 ID 和同一份 dump 运行 `load ... --import-id <ID>`。导入会跳过已上传的对象，并从服务端确认的批次继续。
- `dump` 导出标准 SVN dump。若输出文件已存在，工具会报错。可以用 `svnadmin load` 将导出文件恢复到一个空的原生 SVN 仓库。
- 导入和导出保留仓库 UUID、修订号、修订属性、目录、二进制内容、节点属性和复制来源。成员令牌、服务器锁和未提交事务由实例单独管理。
- 仓库导入可以包含超过 4 MiB 的历史文件。日常 SVN 提交仍受 4 MiB 单文件写入限制。

## 旧版平面仓库初始化（可选）

以下方式用于兼容原有的平面测试仓库。

用 `python3 scripts/export-snapshots.py /path/to/local/svn-repository > manifest.json` 导出小型本地仓库。
导出器在仓库包含子目录或 SVN 属性时返回错误。请用测试仓库验证。

用管理员凭据通过 HTTPS 向 `/_seed` 发送 JSON 文件，方法为 PUT。
初始化只允许发布一次。完成后用相同凭据访问 `/svn/project`。
