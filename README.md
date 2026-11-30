# 币价速览 · Crypto Ticker

一个简约的 Windows 加密货币行情小组件，可置顶查看 Binance 现货与 USDT 永续价格，并通过 Codex CLI 获取 AI 盘面诊断。

![应用图标](dist/app-icon.png)

## 下载与运行

在 [Releases](https://github.com/yunliushangchuan/crypto-ticker/releases) 下载最新的 Windows x64 EXE，双击启动。

运行环境需要 Windows 10/11 x64、.NET Framework 4.6.2 或以上，以及 Microsoft Edge WebView2 Runtime。已在 Windows 11 x64 上验证。缺少 WebView2 时可安装 [Microsoft 官方运行时](https://developer.microsoft.com/microsoft-edge/webview2/)。

行情通过网络获取。接口可用性取决于交易所服务、所在地区和网络连接。

## 功能

- **现货与合约** — 切换 Binance 现货和 USDT 本位永续，分别保存自选。
- **秒级行情** — 按秒绘制收到的最新成交价，显示滚动 24 小时涨跌幅，连接失败时尝试备用数据域名。
- **自选列表** — 默认 BTC/USDT 和 ETH/USDT，支持搜索和添加其他交易对。
- **K 线与分时** — 点击交易对打开图表，支持 1、5、15 分钟、1、4 小时和日线，以及近 24 小时分时图。
- **图表交互** — 拖动回看、滚轮缩放、十字线价格与时间标记、开高低收读数，拖到左侧可加载更早的 K 线。
- **Auto 复位** — 回到最新区间，恢复默认缩放并自动适配价格轴。
- **桌面置顶** — 保留自选、市场选择和置顶设置。
- **AI 诊断与策略助手** — 默认连接本机 Codex CLI，可分析当前盘面、支撑阻力和短线风险。

## 使用 AI

1. 安装 [Codex CLI](https://github.com/openai/codex) 或带有 CLI 的 Codex 桌面应用。
2. 在终端运行以下命令，用自己的 ChatGPT 账号登录。

   ```powershell
   codex login
   ```

3. 打开小组件的 AI 设置，选择 **ChatGPT · Codex CLI**，点击 **测试连接**。
4. 点开图表里的 **AI 诊断**，或使用主界面的策略助手。

模型留空时使用 Codex CLI 默认模型，也可在设置中填写支持的模型 ID。模型访问权限与额度取决于自己的账号。

每次分析会把当前市场、价格和 K 线快照交给 Codex。程序在后台开启临时只读会话，支持取消和超时。自动策略更新可在 AI 设置中关闭或调整间隔。

其他可选通道包括 Google Gemini 与自定义 OpenAI 兼容配置。网络服务还需要满足桌面 WebView2 的连接策略。

自选及偏好保存在当前 Windows 用户的 `%LOCALAPPDATA%\SpotTickerWidget`。

## 从源码构建

在 Windows PowerShell 7 中，从仓库根目录执行：

```powershell
.\desktop\build.ps1
```

脚本使用 Windows .NET Framework 自带的 64 位 C# 编译器。首次构建会从 NuGet 下载 WebView2 SDK，并将界面、图标与 SDK 文件嵌入 EXE。

输出文件位于 `desktop/out/币价速览.exe`。构建前请先关闭正在运行的同路径程序。

## 项目结构

| 路径 | 内容 |
| --- | --- |
| `dist/` | 行情列表、市场切换、数据连接与公共界面资源 |
| `desktop/Widget.cs` | WinForms 窗口与 WebView2 宿主 |
| `desktop/CodexBridge.cs` | Codex CLI 连接、消息解析与任务取消 |
| `desktop/chart.*` | K 线、分时与图表交互 |
| `desktop/ai.js`、`desktop/advisor.*` | AI 接入、诊断与策略助手 |
| `desktop/build.ps1` | Windows EXE 构建脚本 |
| [项目说明.md](项目说明.md) | 功能演变、数据链路、实现与验证记录 |

合约视图显示最新成交价。交易平台的标记价格、订单成交价与现货价格可能不同。AI 输出供研究参考，使用时需自行评估风险。
