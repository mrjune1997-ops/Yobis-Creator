# YOBIS Creator

Photoshop 图片生成面板：调用本机图片服务或网页版生图渠道，把结果写成
Photoshop 图层。支持文生图、图生图、参考图、选区贴合与蒙版、AI 分层。

**当前版本：**2.16.0 修复即梦「未处于生图页面」**：即梦 `mode` 无条件返回 `{ok:true}` 不检查页面；`genericSubmitScript` 的 `pick()` 可能点错按钮（页面上有多个「生成」匹配项）。改为检查 URL 含 `?type=image` + 专属 `jimengSubmitScript()` 用 `data-testid="dreamina.generator.submit"` 精确定位。`web-channels.test.cjs` 172 PASS。

**2.16.0 修复豆包直连文字写不进去**：`runDoubaoWebMulti` 里误用未定义的 `cfg`（抛 `ReferenceError` 打断流程且无提示），表现为「图片已上传但文字写不进去」。改为固定走 CDP `Input.insertText`，并新增 `doubaoReadScript()` 写后读回校验。`web-channels.test.cjs` 167 PASS。

**2.16.0 尺寸控制点（参考即梦 / Lovart 交互）**：文生图与工坊的尺寸区改成「可拖拽画布框 + 8 个控制点 + 11 个预设点选」。数据源仍是原有的 `<select>`，控制点只做双向绑定——拖控制点或点预设都写回 select 再走统一刷新，因此切换渠道 / 模型 / 清晰度 / 参考图后，控制点位置、预设选中态、像素读数必然同步，不存在第二份状态。比例收敛到分子 ≤ 64、分母 ≤ 32；`auto` 或缺少画布/参考图时显示虚线占位并隐藏控制点。新增 `size-pad.test.cjs`（57 PASS）。

2.16.0**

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
├── cep/com.yobis.creator/  CEP 面板源码（2.16.0）
│   ├── main.js             面板逻辑、CDP 网页渠道引擎
│   ├── index.html / style.css
│   ├── host.jsx            ExtendScript 宿主端
│   ├── cdp-bridge.ps1      无 Node 时的 PowerShell 桥接
│   ├── icons/              图标
│   └── CSXS/manifest.xml   CEP 清单（版本 2.16.0）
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
- 生图渠道：ChatGPT、火山方舟、阿里云百炼、豆包/千问/Gemini/即梦/Lovart 网页版、Gemini API（Nano Banana 3）
- 网页版渠道由面板直连浏览器调试端口，登录一次复用登录态
- 网络检测可识别 Gemini 节点地区不可用、未登录等状态

---

## 下载源码

两种方式任选：

1. 在 GitHub 仓库页面点 **Code → Download ZIP**，解压后得到项目根目录。
2. 使用 Git：

```bash
git clone https://github.com/mrjune1997-ops/Yobis-Creator.git
cd Yobis-Creator
```

解压 / clone 后，根目录应能直接看到 `LICENSE`、`README.md`、`cep/`、`uxp/`。
不要额外再套一层 `open-source/` 目录。

> 本仓库只包含可公开的源码与示例配置，**不含**本机图片服务 EXE、一键安装脚本、
> 真实账号、Token、Cookie、API Key 或运行数据。需要一键安装包（含服务程序与
> 启动脚本）时，请向作者获取 `YOBIS-Creator-CEP-v2.16.0-Jerry.zip`。

---

## 安装方式

### 方式 A：CEP 面板（推荐，Windows，免 Adobe 登录）

1. 确认已安装 Adobe Photoshop。CEP 面板不需要登录 Adobe ID。
2. 把仓库里的 `cep/com.yobis.creator` 整个目录复制到：

```text
%APPDATA%\Adobe\CEP\extensions\com.yobis.creator
```

   复制完成后，应能看到：

```text
%APPDATA%\Adobe\CEP\extensions\com.yobis.creator\CSXS\manifest.xml
```

3. 以**当前用户**身份启用未签名 CEP 面板调试开关。用 PowerShell 执行：

```powershell
9..15 | ForEach-Object {
  New-ItemProperty -Path "HKCU:\Software\Adobe\CSXS.$_" -Name PlayerDebugMode -Value "1" -PropertyType String -Force | Out-Null
}
```

   该开关只影响当前用户，不需要管理员权限。

4. **完全退出 Photoshop 再重新打开**。只点面板刷新不够，CEP 只在启动时扫描扩展目录。
5. 在 Photoshop 菜单打开：**窗口 → 扩展功能 → YOBIS Creator**  
   英文版为 **Window → Extensions → YOBIS Creator**。

> 如果你拿到的是一键安装包 `YOBIS-Creator-CEP-v2.16.0-Jerry.zip`，解压后双击
> `install-cep.cmd` 会自动完成复制与注册表开关；随后仍需完全退出 Photoshop 再打开。

### 方式 B：UXP 源码（可选，需要 Adobe ID）

`uxp/` 目录是 UXP 插件源码，可用 UXP Developer Tool 加载 `manifest.json` 调试。
它需要 Photoshop 25+ 和 Creative Cloud 已登录 Adobe ID；未登录时安装器可能返回 `-631`。
本仓库不含已签名的 `.ccx` 安装包。

---

## 配置

### 1. 本机服务地址与密钥

面板顶部“本机服务”默认预填：

```text
http://127.0.0.1:8200/v1
```

通常使用默认值即可。服务密钥由面板从本机服务自动读取，不需要手动填写。
远程服务仅支持 HTTPS；本机回环地址可以使用 HTTP。

点击 **测试连接**，显示 `✓ 服务连通` 即表示服务可用；如果失败，请先启动本机图片服务。
一键安装包中可使用 `start-service.cmd`；源码仓库不含服务程序，需要自行准备兼容服务。

### 2. API 渠道配置

ChatGPT、火山方舟、阿里云百炼等 API 渠道需要各自账号或 API Key。
真实配置由本机服务保存在 `service/data/config.toml` 与 `service/data/token.json`，
**不要放进本仓库，也不要提交到 GitHub**。示例结构见：

- `docs/config.example.toml`
- `docs/token.example.json`

面板中某些国产渠道支持直接填写 Key 并写回本机服务；也可以按服务说明修改配置后重启服务。
配置示例中的 `[app] api_key` / `[app] app_key` 只是示例字段名，不代表真实值。

### 3. 网页版渠道配置（豆包 / 千问 / Gemini / 即梦 / Lovart）

网页版渠道不走 API Key，靠浏览器登录态：

1. 在 Photoshop 面板选择图片通道：`doubao_web`、`qwen_web`、`gemini_web`、`jimeng_web` 或 `lovart_web`。
2. 点击 **启动网页版浏览器**。面板会启动带调试端口 `9222` 的独立 Edge 窗口，
   不影响你日常使用的浏览器。
3. 在弹出的 Edge 里登录对应网站一次：
   - 豆包：`https://www.doubao.com/`
   - 千问：`https://www.qianwen.com/`
   - Gemini：`https://gemini.google.com/app?pli=1`
   - 即梦：`https://jimeng.jianying.com/`（国内可直连，需进入「图片生成」页面）
   - Lovart：`https://www.lovart.ai/`（需要能访问海外网络，需打开 ChatCanvas）
4. 之后会话会复用；生成时不要关闭这个调试浏览器窗口。

如果没有一键服务，也可以手动启动调试浏览器：

```powershell
msedge.exe --remote-debugging-port=9222 --user-data-dir="%LOCALAPPDATA%\YobisCreator\EdgeDebug"
```

启动后再打开上述网站登录一次即可。若面板使用网页版渠道时报连不上 `9222`，
通常就是这个浏览器没启动，或端口被别的程序占用。

说明：

- Gemini 需要能访问 Google 的网络环境。面板 **网络检测** 会识别“当前国家/地区不可用”并提示切换节点。
- 千问网页版使用 Slate 编辑器，输入方式与豆包 / Gemini 不同；源码里已做兼容。
- 参考图上传在千问 / Gemini 页面是动态插入的上传框，第一次使用时按页面提示确认相关条款。
- 千问带参考图需要账号已开通图生图权益，否则「参考图」按钮为禁用状态，只能用纯文生图。
- **即梦 / Lovart 目前是「通用自适应」接入，尚未做真机 DOM 校准**：
  输入框取可见且面积最大的 `contenteditable` / `textarea`，发送按钮按 aria-label 与文本匹配，
  结果图按「发送前快照 + 协议 + 尺寸 + 占位类」过滤。站点专属选择器待真机校准后替换。
  Lovart 是 Agent + 画布型产品，结果可能渲染在画布而非 `<img>` 上，若抓不到图需要单独适配。

### 4. Gemini API 渠道（Nano Banana 3）

面板直连 `generativelanguage.googleapis.com`，**不经过本机服务**（服务端是 EXE，无法新增 provider）。

1. 图片通道选「Gemini API（Nano Banana 3）」。
2. 在「通道 API Key」里粘贴**付费** API Key（该模型无免费额度），点保存。
   Key 只写在扩展目录的 `gemini-api.json`，不进仓库、不写服务配置。
3. 点「测试连接」会只列模型验证 Key 与连通性，不产生生成消耗。

能力：文生图 / 图生图（最多 14 张参考图）、透明 PNG（`background=TRANSPARENT`）、
分层 PNG（图层分解，`background` 必须 AUTO）、分层 SVG（`task=SVG_LAYERING`，仅置入 PNG 图层）、
4K / 8K 放大（`task=upscale`，非原生）。请求走浏览器网络栈，自动遵循系统代理；
需要能访问海外网络。

> ⚠️ 请求与响应字段名按官方文档整理，**尚未真机验证**；全部集中在 `main.js` 的
> `GEMINI_API.field` 里，真机校准后只改这一处。

### 5. Node 与 PowerShell 桥接

有 Node.js 时，面板直连 CDP；部分 Photoshop 的 CEP 环境不提供 Node，
此时面板会自动调用扩展目录里的 `cdp-bridge.ps1` 走 PowerShell 桥接。
使用桥接需要 Windows PowerShell 5 或更高版本，并确保 `cdp-bridge.ps1` 与 `main.js`
在同一个扩展目录中。

---

## 常见问题

- **面板不显示**：确认 `PlayerDebugMode=1` 已写入，且 Photoshop 已完全退出后重开。
- **测试连接失败**：先启动本机服务；默认地址应为 `http://127.0.0.1:8200/v1`。
- **网页版渠道报端口 9222 错误**：先点“启动网页版浏览器”，或手动执行上面的 `msedge.exe` 命令。
- **Gemini 显示地区不可用**：切换代理节点后再做一次网络检测。
- **找不到 API Key 配置项**：请看 `docs/config.example.toml` 和 `docs/token.example.json`；真实值只在本地服务中存在。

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
