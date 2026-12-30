# Killfield TAS

[![Version](https://img.shields.io/badge/release-v0.2.5-0ea5e9?style=flat-square)](https://github.com/L-Shy-P/Killfield-TAS/releases/latest)
[![Built-in AI](https://img.shields.io/badge/Built--in%20AI-25-22c55e?style=flat-square)](#2-25-款内置-ai-与操作辅助)
[![Platform](https://img.shields.io/badge/platform-Web%20%7C%20Windows%20Desktop-6366f1?style=flat-square)](https://github.com/L-Shy-P/Killfield-TAS/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square)](LICENSE)

**Killfield TAS** 是由 [L-Shy-P](https://github.com/L-Shy-P) 基于 [Cichlider/killfield](https://github.com/Cichlider/killfield) 开发的 TankTrouble（坦克动荡）全功能竞技场、地图编辑器与确定性逐帧 TAS（Tool-Assisted Superplay）编辑器。

项目将 **观看（Watch）**、**变速 / 无悔逐帧对战（Play）**、**确定性逐帧 TAS 编辑器（TAS）** 与 **TankTrouble 风格地图编辑器（Maps）** 整合在同一套本地 Rust/WASM 引擎之上，内置 **25 款 AI 模型**（覆盖大型神经网络、混合神经搜索与纯搜索算法）、实时操作辅助与评分系统、持续自动录制与只读录像兼容、多地图工程与 WebM 视频渲染、暗夜微光深色模式与独立配色体系，并提供支持 **SHA-256 增量热更新** 与国内高速镜像加速的 **Windows 原生桌面端**。

### 平台入口

| 平台 | 用途 | 链接 |
| --- | --- | --- |
| **Hugging Face Space** | 浏览器免安装在线体验（与主仓同步） | [L-Shy-P/Killfield-TAS](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS) |
| **GitHub** | 主代码仓、Issue 反馈与 Windows 安装包发布 | [L-Shy-P/Killfield-TAS](https://github.com/L-Shy-P/Killfield-TAS) · [Releases](https://github.com/L-Shy-P/Killfield-TAS/releases/latest) |
| **Gitee** | 国内代码镜像与增量热更新源 | [L_Shy_P/killfield-tas](https://gitee.com/L_Shy_P/killfield-tas) |
| **魔搭社区 ModelScope** | 5 款内置大模型权重国内高速镜像 | [LShyP666/Killfield-TAS-models](https://modelscope.cn/models/LShyP666/Killfield-TAS-models) |

- **中文详细使用说明**：[使用说明(How to use).md](使用说明(How%20to%20use).md)
- **桌面端架构与打包说明**：[desktop/DESKTOP-README.md](desktop/DESKTOP-README.md)
- **上游引擎与源码**：[Cichlider/killfield](https://github.com/Cichlider/killfield)（[MIT License](https://github.com/Cichlider/killfield/blob/main/LICENSE)）

---

## 核心特性

### 1. 四大核心模式无缝切换

- **观看（Watch）**：25 款内置 AI 自由对抗，统一采用左红右黑比分板，支持实时胜率评估（WDL）、随机种子 / 自制地图图库轮播与持续自动录制。
- **对战（Play）**：
  - **变速对战**：支持 `1–50 FPS` 自由变速，实时显示「帧率（倍率）」；
  - **无悔逐帧对战**：与 TAS 一致的逐帧操控手感，松键即步进下一帧（回车空操作步进），隐藏时间轴且不可反悔；
  - **对局节奏与统计 HUD**：支持快进结算、玩家阵亡后恢复 `1×` 加速（死亡后加速）、固定开局停顿时长（跨速率保持设定秒数或帧数）、轮盘规划、对手延迟与可定制零封/连胜统计栏（含全屏控制条与触控隐藏开关）。
- **TAS 编辑器（TAS）**：
  - **双录制模式与残影编辑**：支持逐帧 / 实时录制、切换按键 / 覆盖本帧、精准回档定位与自动生成结算帧；自动步进同时覆盖新老帧（按住 `Shift` 微调不步进）；「删除后续」保留灰色残影参考，可按 `Shift+Enter` 采纳原操作或一键恢复；
  - **只读录像与源版兼容**：支持导入上游源网站与游戏内录制文件，未修改时自动以只读模式打开并渲染无 TAS 标识视频，需要编辑时一键转为 TAS 工程；
  - **多地图独立配置与自制地图**：每张地图可独立指定种子或接入自制地图（随 `.json` 工程内嵌保存，带前后版本兼容降级解析规范），累计跨图比分；
  - **中途无缝切换状态型 AI**：中途将操作方切换至 `T1.0`、`T0.8r2`、`T0.5`、`R2.1`、`Prism 2`、`Neon`、`Infinity` 系列等状态型 AI 时，自动按本局前缀历史预热内部状态，保证与操作辅助完全一致。
- **地图编辑器与图库（Maps）**：
  - 复刻 TankTrouble 交互手感的自制地图工具：自适应网格尺寸、拖拽快速扩张、滚轮缩放平移、镜像对称编辑（轴线展开动画与隐藏半区）、喷漆调色盘、色彩预设与墙壁边框开关；
  - 支持不限数量的通用 / 红方 / 黑方出生点，右键双手柄设定角度随机范围（默认 360°）；实时校验连通性与隔离区域，超大尺寸（`> 12×10`）自动标注「无法运行神经网络」并保留纯算法 AI 支持；
  - 支持命名、分组、克隆权重合并（`×N`）、自定义随机地图预设、顺序/随机列表轮播，并可在对战和 TAS 页面内弹窗直改并即时应用。

### 2. 25 款内置 AI 与操作辅助

模型库与所有下拉选择器统一按「神经网络优先、大模型优先、高版本优先」排序，纯搜索 / 经典算法模型置于分割线下方：

| 分类 | 内置控制器 | 说明 |
| --- | --- | --- |
| **大型神经网络（5 款）** | `T1.0 网络`、`T0.8r2 网络`、`T0.5 网络`、`R2.1 网络`、`V7.1 (9.25B)` | 后台按需加载/下载，支持 WDL 局势评估与安全结算搜索（`V7.1` 为独立引擎，仅观看与对战可用） |
| **中轻量策略与神经搜索（17 款）** | `Neon 3`、`Neon 3 激进版`、`Neon 2`、`Prism 2`、`Neon 1.5`、`Neon 1`、`Anchor V3`、`KataRun2 u38`、`Fable 5.2`、`HybridNight 2`、`Anchor2`、`Hybrid (源版)`、`HybridNight`、`Anchor`、`Hybrid`、`Infinity G1`、`Infinity G2` | 覆盖策略网络、MLP 引导束搜索、双边 PUCT 神经树与确定性搜索混合架构，全员支持 TAS 回档一致 |
| **纯搜索与经典算法（3 款）** | `Infinity (纯搜索)`、`Killfield`、`Laika` | 零神经网络纯搜索（315 KB）与实时 MPC / 经典规划器，支持超大自制地图 |

- **便携模型库**：支持后台按需加载、下载、清理缓存与卸载释放内存，支持直接导入同架构自定义权重（`manifest.json + .bin`）。
- **操作辅助与评分**：提供 9 宫格走位与射击双维度评分、6 级评价总览、WDL 胜率条、逐帧建议与连续推演（Rollout）、`Tab` / `Enter` 一键采纳，以及可选画布意图叠加层。

### 3. Windows 原生桌面端与增量热更新

- **Tauri v2 + Edge WebView2 桌面壳**：无边框自定义标题栏、多显示器自适应窗口、免管理员 UAC 每用户安装；静默托管本地后端并在关闭窗口时通过 Windows Job Object 彻底回收，无残留进程。
- **真实 SHA-256 增量热更新与回滚**：基于 `release-manifest.json` 的文件级 SHA-256 内容哈希校验，自动检测更新，日常升级仅下载变更的前端文件（几百 KB～数 MB）并支持一键回滚。
- **按需下载与智能镜像**：轻量安装包不捆绑 525 MB 大模型权重；国内用户自动优先走 **魔搭社区 ModelScope** 断点续传权重、**Gitee / HF-Mirror** 增量热更新，海外自动走 **Hugging Face / GitHub**；支持自定义视频、工程、草稿、地图与模型目录。

### 4. 高效操控、自动录制与视频渲染

- **小键盘一体化 + 自定义键位**：小键盘 `1–9` 9 宫格直选方向（`9` 为 `↑→`、`5` 为无操作）、`+` 组合开火、`/` `*` 逐帧步进、`.` 空操作跳过、`-` 全局播放 / 暂停、`Enter` 采纳建议；顶栏「快捷键」弹窗可自定义或清空按键。
- **持续自动录制与工程管理**：观看与对战默认自动录制并自动分文件保存（可关闭或开启自动清理）；悬浮对战历史支持原地左侧画布回放、跳转 TAS、复制、下载与渲染；工程管理支持收藏、归档、右键重命名、剪贴板文件复制粘贴与草稿恢复。
- **按图下载与视频渲染**：支持按地图勾选导出 `.json` 工程，或渲染 720p / 1080p（25 / 30 / 60 FPS，含游戏音效、左红右黑比分板，仅 TAS 工程附带右上角 TAS 标识）WebM 视频。

### 5. 配色体系与命令行工具

- **跟随系统浅/深色 + 独立调色盘**：支持浅色与「暗夜微光」深色模式并自动跟随系统；UI 主题、地图配色、红方坦克、黑方坦克、子弹均可独立配色并按浅/深色分别保存。
- **CLI 与智能体工作流**：内置 [`tools/tas-cli.mjs`](tools/tas-cli.mjs) 与 [`.agents/skills/killfield-tas-editor`](.agents/skills/killfield-tas-editor/SKILL.md)，基于同一套本地 WASM 引擎支持无头分析、渲染与位级精确编辑。

---

## 快速开始

### 方式一：浏览器在线体验（推荐快速试用）
直接打开 **[Hugging Face Space · Killfield TAS](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS)** 即可游玩、编辑地图与制作 TAS，无需安装。

### 方式二：Windows 桌面端安装包（推荐长期使用）
1. 前往 **[GitHub Releases](https://github.com/L-Shy-P/Killfield-TAS/releases/latest)** 下载最新版 `Killfield.TAS_*_x64-setup.exe`；
2. 双击安装（每用户目录，无需管理员权限），首次需要大型模型时可在「模型库」中高速按需下载；
3. 后续打开软件将自动检测增量热更新，无需重复下载完整安装包。

### 方式三：本地源码运行（Windows / Python）
1. 克隆仓库（GitHub 或 Gitee 镜像）：
   ```bash
   git clone https://github.com/L-Shy-P/Killfield-TAS.git
   # 国内镜像：
   # git clone https://gitee.com/L_Shy_P/killfield-tas.git
   ```
2. 双击根目录 `启动(start).bat`，或运行 `python launch.py`；
3. 浏览器将自动打开 `http://127.0.0.1:8623/modified/viewer/?tas`。

> **本地数据隐私**：个人工程、草稿、对战历史、自制地图与本地缓存模型均存放在 `userdata/`（安装版位于 `%LOCALAPPDATA%\Killfield TAS\userdata\`），已被 `.gitignore` 忽略，升级或提交代码均不会泄露或覆盖个人数据。

### 开发与测试
```bash
# 运行前端单元测试（需要 Node.js）
node --test modified/viewer/tests/*.test.mjs

# 运行桌面端热更新与模型下载测试
python desktop/test_updater.py

# 构建 Windows 桌面端安装包（需 Rust + Tauri CLI + NSIS）
powershell -NoProfile -ExecutionPolicy Bypass -File .\desktop\build-desktop.ps1
```

---

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `modified/viewer/` | 网页前端源码、WASM 引擎、25 款内置 AI 资产、地图编辑器与前端测试 |
| `modified/engine/` | 修改版 Rust 游戏引擎源码 |
| `desktop/` | Tauri v2 Windows 桌面端外壳、自定义 NSIS 安装向导与增量清单生成脚本 |
| `tools/` | `tas-cli.mjs` / `tas-engine.mjs` 无头分析编辑工具与线上同步脚本 |
| `launch.py` / `draft_store.py` / `app_updater.py` | 本地服务入口、工程/地图/草稿磁盘后端与 SHA-256 热更新/模型下载器 |
| `.agents/skills/killfield-tas-editor/` | 供 AI 智能体调用的 TAS 分析与编辑技能 |
| `original/` | 上游 `Cichlider/killfield` 原始只读备份 |
| `userdata/` | 本机个人工程、草稿、对战历史与按需模型缓存（已被 `.gitignore` 忽略） |

---

## Overview (English)

**Killfield TAS**, created by [L-Shy-P](https://github.com/L-Shy-P), is an all-in-one arena, interactive map editor, and deterministic frame-by-frame TAS editor for TankTrouble, built on [Cichlider/killfield](https://github.com/Cichlider/killfield).

- **Try Online**: [huggingface.co/spaces/L-Shy-P/Killfield-TAS](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS)
- **Windows Desktop App**: [GitHub Releases](https://github.com/L-Shy-P/Killfield-TAS/releases/latest) (Tauri v2 + WebView2 frameless window, per-user NSIS installer, SHA-256 delta hot-updates with rollback, on-demand resumable large-model downloads via ModelScope / HF-Mirror / Hugging Face)
- **4 Integrated Modes**:
  - **Watch**: 25 built-in AIs with live WDL evaluation, custom map playlists, and continuous auto-recording.
  - **Play**: Variable-speed `1–50 FPS` combat, no-undo frame-by-frame mode, fast settle, post-death `1×` speedup, fixed opening pause duration, customizable shutout/streak stats HUD.
  - **TAS**: Frame-by-frame & live capture, rewind, ghost frames on delete (`Shift+Enter` adopt), auto-settle, read-only replay mode for upstream/in-game recordings (watermark-free export unless edited), embedded custom maps with forward/backward compatibility salvage, and seamless mid-round stateful AI takeover.
  - **Maps**: TankTrouble-style interactive map editor with auto-sizing grid, drag-expand, mirror symmetry + half-hide animation, paint spray can & presets, wall border toggle, unlimited Universal/Red/Black spawns with dual-handle angle ranges, connectivity & oversized (`>12×10`) checks, weighted map playlists (`×N`), and custom random-map presets.
- **25 Built-in AIs & Operation Assist**: Includes `T1.0`, `T0.8r2`, `T0.5`, `R2.1`, `V7.1 (9.25B)`, `Neon 3 / 3 Aggro / 2 / 1.5 / 1`, `Prism 2`, `Anchor V3`, `KataRun2 u38`, `Fable 5.2`, `HybridNight 2`, `Anchor2`, `Hybrid`, `Infinity G1`, `Infinity G2`, `Infinity (Search)`, `Killfield`, and `Laika`, with 9-way movement + fire scoring, WDL bar, rollout suggestions, and custom weight import.
- **Ergonomics & CLI**: All-in-one Numpad controls (`1–9`, `+`, `/`, `*`, `.`, `-`, `Enter`), customizable keybindings, Light / Dark (system-follow) with independent UI / Map / Tank / Bullet palettes, selective per-map `.json` & WebM (720p/1080p, 25/30/60 FPS, audio) export, plus headless [`tools/tas-cli.mjs`](tools/tas-cli.mjs).

---

## 致谢与许可

- 游戏核心引擎、物理与基础策略基于 **[Cichlider/killfield](https://github.com/Cichlider/killfield)**（[MIT License](LICENSE)）。
- **Fable 5.2** 来源自 [hu2148284557-debug/fable-challenge](https://github.com/hu2148284557-debug/fable-challenge)，原始署名保留于 [`modified/viewer/src/vendor/LICENSE-fable-killfield.txt`](modified/viewer/src/vendor/LICENSE-fable-killfield.txt)。
- **Infinity G1 / G2 / 纯搜索** 与 **KataRun2 u38** 来自 [yumingyuan2/killfield](https://github.com/yumingyuan2/killfield)（MIT License），文件校验信息见 [`modified/viewer/assets/infinity/SOURCE.md`](modified/viewer/assets/infinity/SOURCE.md)。
