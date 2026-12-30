# Killfield TAS Windows 桌面端架构说明（Tauri v2 + SHA-256 增量热更新 + 按需模型下载）

本目录包含 Killfield TAS 的 Windows 原生桌面端外壳、自定义 NSIS 安装向导、增量更新清单生成器与自动化测试。正式安装包随版本发布于 [GitHub Releases](https://github.com/L-Shy-P/Killfield-TAS/releases)。

## 架构概览

1. **Tauri v2 原生桌面壳（`desktop/src-tauri/`）**
   - 使用 Windows 系统自带的 Edge WebView2 渲染 `modified/viewer/`，配备无边框自定义标题栏与多显示器自适应窗口尺寸，彻底消除终端黑框与浏览器标签页干扰。
   - 静默拉起随包内置的 `runtime/python.exe launch.py`（`CREATE_NO_WINDOW`），并通过 **Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) + Stdin EOF 监控** 双重保证主窗口关闭或异常退出时后台进程立即回收，绝不残留僵尸进程。
   - **安装版 / 便携版自动隔离**：
     - **安装版**：程序安装在 `%LOCALAPPDATA%\Programs\Killfield TAS\`（每用户安装，无需管理员 UAC 弹窗），用户工程、草稿、对战历史、自制地图、热更新叠加层与按需下载的大模型全部保存在 `%LOCALAPPDATA%\Killfield TAS\userdata\`（且支持在应用内自定义各数据目录），升级或重装永不覆盖用户数据。
     - **便携 / 开发版**：exe 同级存在 `portable.flag` 或处于源码工作区时，自动读写本地 `userdata/`。

2. **三层文件解析与真实 SHA-256 增量热更新（`app_updater.py` + `launch.py`）**
   - `GET /modified/viewer/<path>` 按优先级解析：
     1. `userdata/app-overlay/modified/viewer/<path>`（增量热更新叠加层，SHA-256 逐文件校验后原子切换）
     2. `userdata/builtin-models/<asset>`（按需下载缓存的 5 个大模型权重）
     3. `<app_dir>/modified/viewer/<path>`（基础安装文件；若检测到 Git LFS 文本指针自动识别为「未下载」并返回 `404 + X-Killfield-Model-Missing`）
   - 基于 `release-manifest.json` 的真实文件级 SHA-256 内容哈希（`contentHash`）比对，同版本号下若文件有差异也会识别为可更新/修复；95% 的日常版本更新仅需下载变更的 JS/CSS/HTML（几百 KB～数 MB），2–5 秒完成，支持自动检测更新与一键**回滚上一版**。
   - 在精简嵌入式 Python 环境下自动调用 Windows 系统内置 `curl.exe`（Schannel TLS + HTTP Range 断点续传）。

3. **5 款大型模型按需下载（省下 524.6 MB 安装包体积）**
   - 轻量 NSIS 安装包内置全部前端、WASM 引擎、嵌入式 Python 与 20 款中轻量及纯搜索 AI；
   - `T1.0 网络`（220.3 MB）、`T0.8r2 网络`（124.5 MB）、`T0.5 网络`（111.0 MB）、`R2.1 网络`（46.6 MB）、`V7.1 (9.25B)`（22.3 MB）在「模型库」或首次选用时自动断点续传下载，完整校验 SHA-256 后落盘，并支持随时清理磁盘缓存。

---

## 国内外镜像源策略

桌面端内置地区感知的自动镜像路由（也可在「版本与更新」弹窗中手动切换）：

- **代码 / UI 增量热更新**：
  - 国内优先：`Gitee Raw`（`L_Shy_P/killfield-tas`）→ `hf-mirror.com` → `Hugging Face` → `GitHub Raw`
  - 海外优先：`GitHub Raw`（`L-Shy-P/Killfield-TAS`）→ `Hugging Face` → `Gitee Raw`
- **5 款大模型按需下载**：
  - 国内优先：**魔搭社区 ModelScope**（`LShyP666/Killfield-TAS-models`，阿里云 CDN 实测 7–12 MB/s，支持 HTTP Range 断点续传）→ `hf-mirror.com` → `Hugging Face`
  - 海外优先：`Hugging Face`（`L-Shy-P/Killfield-TAS`）→ `ModelScope` → `hf-mirror.com`
- **Windows 安装包分发**：[GitHub Releases](https://github.com/L-Shy-P/Killfield-TAS/releases)

---

## 构建与测试命令

```powershell
# 1. 构建轻量桌面端 + Windows NSIS 安装包（不含 5 个大权重，安装后按需下载）
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\build-desktop.ps1

# 2. 若需构建全量离线整合安装包（包含全部 525 MB 大权重）
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\build-desktop.ps1 -Full

# 3. 单独重新生成带 SHA-256 与 contentHash 的 release-manifest.json
python .\desktop\build-manifest.py --also-root

# 4. 运行增量热更新与断点续传模型下载自动化测试
python .\desktop\test_updater.py
```
