# 贡献指南（Contributing）

感谢你关注 YOBIS Creator。在参与之前，请先阅读本文件与根目录的 `LICENSE`。

## ⚠️ 先读这一条：许可范围

本项目采用《YOBIS Creator 个人使用许可协议》——**仅限个人非商业使用，
禁止逆向工程与二次开发，永久免费**。它不是 OSI 开源许可证。

因此：

- 我们**不接受**以增加商业用途、去除使用限制、二次开发派生为目的的贡献；
- 提交 Issue 与文档改进（错别字、使用说明、Bug 反馈）是受欢迎的；
- 任何贡献都视为同意遵守 `LICENSE` 的条款。

## 绝对禁止提交的内容

以下信息一律不得出现在 Issue、PR、提交或任何文件中：

- 真实账号、Token、Cookie、API Key、`service/data/token.json`
- `config.toml` 中的真实密钥、`note` 字段中的账号邮箱/手机号
- 本机绝对路径、用户名、安装日志
- HAR 抓包文件、网页会话导出

这些路径已在 `.gitignore` 中排除。发现误提交请立即联系作者删除并**撤销/轮换凭据**。

## 前置条件（请自行确认，不要依赖他人代跑）

在提交 PR 前，请自行运行并确认通过：

```bash
node --check cep/com.yobis.creator/main.js
node tests/web-channels.test.cjs
node tests/core.mock.test.cjs
node tests/renew.reload.test.cjs
node tests/placeall.test.cjs
```

说明：需要本机已安装 Node.js；无需真实账号或 API Key（测试不消耗额度）。

## Issue 规范

- 提交前先搜索是否已有相同 Issue。
- 使用对应模板（Bug 反馈 / 功能建议）。
- 描述问题时附上：版本号、操作系统、复现步骤、期望与实际行为。
- **不要**粘贴任何真实日志中的账号名、Token、邮箱或路径。

## 分支与提交

- 从默认分支切出独立分支，不要直接在默认分支提交。
- 分支命名：`fix/简短描述`、`docs/简短描述`、`feat/简短描述`。
- 提交信息格式：`类型: 简短描述`（类型如 `fix` / `docs` / `test` / `chore`），
  正文按需补充说明，一句话讲清改了什么、为什么。
- 一个提交做一件事，逻辑相关改动放在一起。

## Pull Request 规范

- 按 PR 模板填写，关联 Issue 时使用 `Closes #编号`。
- 描述改动内容与验证方式，说明跑过哪些测试。
- 确认没有包含任何凭据或个人数据。
- 合并不由贡献者自行完成，由维护者审查后处理。

## 联系

作者：潘俊杰（Jerry） · 邮箱：mr.june1997@gmail.com

GitHub 并非律师，本指南与 `LICENSE` 不构成法律意见；如有法律疑问请咨询专业人士。
