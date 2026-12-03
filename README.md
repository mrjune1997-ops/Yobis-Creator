# YOBIS Creator

Photoshop 图片生成面板：调用本机图片服务或网页版生图渠道，把结果写成
Photoshop 图层。支持文生图、图生图、参考图、选区贴合与蒙版、AI 分层。

**当前版本：2.7.3**

> ⚠️ **请先读许可**：本项目为「源码公开的自定义许可」，**仅限个人非商业
> 使用，禁止逆向工程与二次开发，永久免费**。它不是 OSI 开源许可证。
> 详见 [LICENSE](LICENSE)。

---

## 目录结构

```
open-source/
├── LICENSE                 个人使用许可协议（必读）
├── NOTICE                  版权与第三方声明
├── CONTRIBUTING.md         贡献指南
├── CODE_OF_CONDUCT.md      行为准则
├── README.md               本文件
├── .gitignore              排除一切凭据与二进制
├── .github/                Issue / PR 模板
├── cep/com.yobis.creator/  CEP 面板源码（2.7.3）
│   ├── main.js             面板逻辑、CDP 网页渠道引擎
│   ├── index.html / style.css
│   ├── host.jsx            ExtendScript 宿主端
│   ├── cdp-bridge.ps1      无 Node 时的 PowerShell 桥接
│   ├── icons/              图标
│   └── CSXS/manifest.xml   CEP 清单（版本 2.7.3）
├── uxp/                    UXP 插件源码
├── tests/                  静态与真机测试（不消耗额度）
└── docs/
    ├── config.example.toml 服务配置示例（无真实值）
    └── token.example.json  账号结构示例（无真实值）
```

**本仓库不含**：本机服务程序（EXE 二进制）、任何真实账号/Token/Cookie/
API Key、`service/data/` 运行数据、历史版本与安装包。

---

## 功能

- 文生图 / 图生图，9 种预设比例与自定义尺寸
- 多张参考图（最多 6 张）与拖动排序
- 选区贴合生成并自动建蒙版、保留软边
- 1–10 层 AI 分层描述
- 生图渠道：ChatGPT、火山方舟、阿里云百炼、豆包/千问/Gemini 网页版
- 网页版渠道由面板直连浏览器调试端口，登录一次复用登录态
- 网络检测可识别 Gemini 节点地区不可用、未登录等状态

---

## 使用前提

1. Adobe Photoshop（CEP 面板免 Adobe 登录；UXP 需免费 Adobe ID）。
2. 一个本机图片服务（本项目仅提供前端，服务需自行准备）。
3. 相应生图渠道的账号或 API Key（自行配置，不随仓库分发）。

安装与配置的完整说明见项目文档 `README` 原文；本仓库仅收录可公开的
源码与示例配置。

---

## 本地检查（无需真实账号，不消耗额度）

```bash
node --check cep/com.yobis.creator/main.js
node tests/web-channels.test.cjs
node tests/core.mock.test.cjs
node tests/renew.reload.test.cjs
node tests/placeall.test.cjs
```

需要 Node.js。部分测试会连接本机 `127.0.0.1:9222` 调试浏览器做真机输入
验证，仅写入文本、不点发送、不消耗额度；如未启动调试浏览器可跳过。

---

## 安全与隐私

- 仓库内**没有任何真实凭据**，`service/data/` 已被 `.gitignore` 排除。
- 请勿在 Issue / PR 中粘贴账号、Token、邮箱、手机号或本机路径。
- 用户账号与 API Key 仅在本地保存，由用户自行管理。
- 若发现疑似凭据泄漏，请立即联系作者轮换。

---

## 许可与联系

《YOBIS Creator 个人使用许可协议》：个人非商业、永久免费、禁止逆向与
二次开发。商业使用或二次开发需书面授权。

作者：潘俊杰（Jerry）
电话：18938352675
邮箱：mr.june1997@gmail.com

完整条款见 [LICENSE](LICENSE)。GitHub 不提供法律意见，如有疑问请咨询专业人士。
