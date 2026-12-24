# Killfield TAS 桌面端实验版（Tauri v2 + 增量热更新 + 按需模型下载）

> 本目录与桌面端相关改动为**本地实验版本**，未推送到任何远程仓库。

## 架构概览

1. **Tauri v2 原生桌面壳（`desktop/src-tauri/`）**
   - 使用 Windows 系统自带的 Edge WebView2 渲染现有 `modified/viewer/`，彻底消除黑色终端窗口与浏览器标签页干扰。
   - 静默拉起随包内置的 `runtime/python.exe launch.py`（`CREATE_NO_WINDOW`），并通过 **Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) + Stdin EOF 监控** 双重确保主窗口关闭或强制结束时后台进程立即回收，绝不残留僵尸进程。
   - **便携/安装双模式自动隔离**：
     - **安装版**：程序装在 `%LOCALAPPDATA%\Programs\Killfield TAS\`（每用户安装，无需管理员 UAC 弹窗），用户工程、草稿、对战历史、热更新叠加层与按需下载的大模型全部保存在 `%LOCALAPPDATA%\Killfield TAS\userdata\`，升级或重装永不覆盖用户数据。
     - **便携/开发版**：exe 同级存在 `portable.flag` 或处于源码工作区时，自动读写本地 `userdata/`。

2. **三层文件解析与文件级增量热更新（`app_updater.py` + `launch.py`）**
   - `GET /modified/viewer/<path>` 按优先级解析：
     1. `userdata/app-overlay/modified/viewer/<path>`（增量热更新叠加层，SHA-256 校验后原子切换）
     2. `userdata/builtin-models/<asset>`（按需下载缓存的 5 个大模型权重）
     3. `<app_dir>/modified/viewer/<path>`（基础安装文件；若检测到 Git LFS 文本指针自动识别为“未下载”并返回 `404 + X-Killfield-Model-Missing`）
   - 95% 的日常版本更新仅需下载改动的 JS/CSS/HTML（几百 KB～2 MB），2–5 秒完成，不重下 500 MB 模型，并支持一键**回滚上一版**。
   - 支持在无 `_ssl` 模块的精简 `runtime/python.exe` 下自动调用 Windows 系统内置 `curl.exe`（Schannel TLS + HTTP Range 断点续传）。

3. **5 个大模型按需下载（总计省下 524.6 MB 安装包体积）**
   - 轻量 NSIS 安装包内置全部前端、WASM 引擎、嵌入式 Python 与 16 款中轻量模型；
   - `T1.0`（220 MB）、`T0.8r2`（125 MB）、`T0.5`（111 MB）、`R2.1`（47 MB）、`V7.1`（22 MB）在「模型库」或首次选用时自动断点续传下载，完整校验 SHA-256 后落盘，并支持随时在模型库或「桌面端与更新」弹窗中清理磁盘缓存。

---

## 国内免费模型托管平台实测对比（2026-12-15 无代理直连实测）

| 平台 | 实测直连速度（无代理） | 单文件/免费额度 | HTTP Range 断点续传直链 | 推荐度 |
| --- | --- | --- | --- | --- |
| **魔搭社区 ModelScope（`modelscope.cn`）** | **7.35–12.56 MB/s**（阿里云 CDN，220 MB 约 18 秒） | 免费 Git LFS，支持数十 GB 单文件 | **支持**（`HTTP 206`，免登录直连 API `/api/v1/models/<repo>/repo?Revision=master&FilePath=...` 及 `/resolve/master/...`） | **★★★★★ 首选主源** |
| **腾讯云 CNB（`cnb.cool`）** | 国内腾讯云 CDN 高速稳定 | 免费 **100 GiB** Git 对象 + **100 GiB** LFS/制品/Release 附件 | **支持**（Release 附件直链或 LFS，且你已有 `cnb.cool` 凭据） | **★★★★★ 极佳主源/安装包发布源** |
| **hf-mirror.com** | **0.16–0.38 MB/s** | 零额外上传（直接镜像现有 Hugging Face Space） | **支持**（`HTTP 206`，现已直接可用） | **★★★★☆ 零配置默认保底源** |
| **Gitee 免费个人仓** | Raw 文本 `0.56s` 响应 | **不支持 Git LFS**，非 LFS 单文件 ≤ 100 MB | 仅适合托管代码与 `release-manifest.json` 增量热更新 | **★★★★☆ 代码/增量更新源** |
| **Hugging Face 官方** | 国内直连超时（需代理） | 免费托管全部模型与在线 Space | 支持（海外/代理高速） | **★★★☆☆ 海外兜底源** |
| **蓝奏云** | 网页端快但无稳定直链 | 免费版单文件上限 **100 MB**（`t10`/`t08r2`/`t05` 全超限） | **不支持稳定程序直链与 Range 续传**，有动态防盗链 | **★☆☆☆☆ 不推荐用于自动下载** |

### 推荐组合（已内置到「桌面端与更新」设置）
- **代码/UI 增量热更新**：`Gitee Raw`（国内 0.5s 响应）→ `hf-mirror.com` → `Hugging Face` → `GitHub Raw`
- **5 个大模型按需下载**：**魔搭社区 ModelScope（或腾讯云 CNB）主源** → **`hf-mirror.com`（零配置即用）** → `Hugging Face`
- **NSIS 轻量安装包分发**：**腾讯云 CNB Release**（100 GiB 免费 + 腾讯云 CDN 国内直连高速）+ GitHub Release 同步发布。

---

## 一键构建命令

```powershell
# 1. 构建轻量桌面端 + Windows NSIS 安装包（不含 5 个大权重，安装后按需下载）
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\build-desktop.ps1

# 2. 若需构建全量离线整合安装包（包含全部 525 MB 大权重）
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\build-desktop.ps1 -Full

# 3. 单独生成用于发布的增量更新清单 release-manifest.json
.\runtime\python.exe .\desktop\build-manifest.py --version 0.2.0

# 4. 运行增量热更新与断点续传模型下载自动化测试
.\runtime\python.exe .\desktop\test_updater.py
```
