# Killfield TAS

[![Version](https://img.shields.io/badge/release-v0.2.5-0ea5e9?style=flat-square)](https://github.com/L-Shy-P/Killfield-TAS/releases/latest)
[![Top AIs](https://img.shields.io/badge/Built--in%20AI-25%20%28T1.0%20%7C%20Infinity%29-22c55e?style=flat-square)](#2-25-款顶级-ai-集结神经网络--搜索算法)
[![Online Demo](https://img.shields.io/badge/Try%20Online-HF%20Space-f59e0b?style=flat-square)](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS)
[![License: MIT](https://img.shields.io/badge/license-MIT-6366f1?style=flat-square)](LICENSE)

**Killfield TAS** 是基于 [Cichlider/killfield](https://github.com/Cichlider/killfield) 构建的 TankTrouble（坦克动荡）**游戏 AI 实验室、顶级 AI 对战竞技场、逐帧 TAS 编辑器与自定义地图编辑器**。

| 平台 | 用途 | 入口 |
| --- | --- | --- |
| **Hugging Face Space** | 免安装浏览器在线体验（与主仓同步） | [L-Shy-P/Killfield-TAS](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS) |
| **GitHub** | 主仓库、Issue 反馈与 Windows 安装包发布 | [L-Shy-P/Killfield-TAS](https://github.com/L-Shy-P/Killfield-TAS) · [Releases](https://github.com/L-Shy-P/Killfield-TAS/releases/latest) |
| **Gitee** | 国内代码镜像与增量热更新源 | [L_Shy_P/killfield-tas](https://gitee.com/L_Shy_P/killfield-tas) |
| **魔搭社区 ModelScope** | 5 款大型神经网络权重国内高速镜像 | [LShyP666/Killfield-TAS-models](https://modelscope.cn/models/LShyP666/Killfield-TAS-models) |

- 详细操作手册：[使用说明(How to use).md](使用说明(How%20to%20use).md) · 桌面端架构：[desktop/DESKTOP-README.md](desktop/DESKTOP-README.md)

---

## 四大核心优势

### 1. 高性能游戏引擎与确定性 JSON 录像 —— 开箱即用的 AI 实验室
- 继承自 [Cichlider/killfield](https://github.com/Cichlider/killfield) 的 **Rust / WebAssembly 高性能物理引擎**，精准复现 25 Hz 步进、坦克动力学与反弹弹道，支持纯浏览器本地零延迟运行。
- **确定性 JSON 录像机制**：完整记录地图种子、每帧输入力度、开火事件与双方控制器状态，跨机器位级一致复现；兼容上游源网站录像格式，未修改时自动以只读录像模式播放并支持无 TAS 标识导出。
- **AI 评测与实验环境**：支持 25 款内置 AI 自由混战观战、实时胜率（WDL）评估、便携导入同架构自定义模型权重（`manifest.json + .bin`），并提供基于同一套 WASM 引擎的无头 CLI 工具（[`tools/tas-cli.mjs`](tools/tas-cli.mjs)）与智能体技能（[`.agents/skills/killfield-tas-editor`](.agents/skills/killfield-tas-editor/SKILL.md)），方便批量回放分析、策略验证与算法研究。

### 2. 25 款顶级 AI 集结（神经网络 × 搜索算法）
模型库与全部下拉选择器统一按「神经网络优先 → 大模型优先 → 高版本优先」排列，纯搜索与经典算法置于分割线下方：

| 体系 | 内置顶级 AI | 特点 |
| --- | --- | --- |
| **大型神经网络（5 款）** | `T1.0 网络`、`T0.8r2 网络`、`T0.5 网络`、`R2.1 网络`、`V7.1 (9.25B)` | 顶级自包含观测神经网络，带 WDL 局势评估与安全结算搜索，后台按需下载/加载（`V7.1` 为独立引擎，仅观看与对战可用） |
| **中轻量策略与神经搜索（17 款）** | `Neon 3`、`Neon 3 激进版`、`Neon 2`、`Prism 2`、`Neon 1.5`、`Neon 1`、`Anchor V3`、`KataRun2 u38`、`Fable 5.2`、`HybridNight 2`、`Anchor2`、`Hybrid (源版)`、`HybridNight`、`Anchor`、`Hybrid`、`Infinity G1`（MLP 引导束搜索）、`Infinity G2`（双边 PUCT 神经树） | 覆盖强化学习策略网络与神经引导树/束搜索混合架构，全部支持 TAS 确定性回档 |
| **纯搜索与规划算法（3 款）** | `Infinity (纯搜索)`、`Killfield`（实时 MPC 规划器）、`Laika` | 仅 315 KB 零神经网络纯搜索与经典弹道规划算法，并支持 `> 12×10` 超大自制地图 |

### 3. 逐帧 TAS 编辑器 —— 随时回档 + AI 实时辅助操作
- **逐帧与顶级 AI 交手，随时回档重来**：支持逐帧 / 实时录制、切换按键 / 覆盖本帧、精准回档定位、自动步进（按住 `Shift` 原地微调）以及「删除后续」保留灰色残影（`Shift+Enter` 采纳原操作 / 一键恢复），轻松在任意关键帧反复打磨极限操作。
- **打不过？直接调用 AI 操作辅助**：任意帧可指定任意内置 AI（如 `T1.0`、`T0.8r2`、`T0.5` 等）给出 **9 宫格走位评分 + 开火/停火评分、6 级评价总览、WDL 胜率条与连续推演（Rollout）建议**，按 `Tab` / `Enter` 一键采纳，也可开启画布意图叠加层直观查看 AI 的瞄准线与走位意图。
- **中途无缝切换状态型 AI**：对局中途将操作方切换至 `T1.0`、`T0.5`、`Prism 2`、`Neon`、`Infinity` 等状态型 AI 时，自动用本局前缀历史预热其内部状态，与辅助建议保持一致。

### 4. TankTrouble 风格地图编辑器
- **丝滑交互式制图**：自动尺寸网格、拖拽快速扩张、滚轮平滑缩放平移、镜像对称编辑（轴线展开动画与隐藏半区）、喷漆调色与预设配色、墙壁边框显示开关。
- **出生点与规则校验**：不限数量的通用 / 红方 / 黑方出生点，右键双手柄自由设定出生朝向随机范围（默认 360°）；自动校验连通性、隔离区域与 AI 尺寸上限（`> 12×10` 自动标示「无法运行神经网络」）。
- **图库管理与无缝接入**：支持命名、分组、克隆合并（`×N` 权重）、自定义随机地图预设与顺序/随机轮播列表；可在观看、对战与 TAS 中原地弹窗编辑当前地图，自制地图也可随 TAS `.json` 工程内嵌分享。

---

## 更多实用功能

- **变速与无悔逐帧对战（Play）**：支持 `1–50 FPS` 自由变速与无悔逐帧对战，提供快进结算、死亡后 `1×` 加速、固定开局停顿时长、轮盘规划与可定制零封/连胜统计 HUD。
- **自动录制、工程管理与视频渲染**：观看/对战默认持续自动录制，悬浮历史支持原地回放与一键转入 TAS；工程支持收藏、归档、按图勾选导出 `.json` 或渲染 720p / 1080p（25 / 30 / 60 FPS，含音效与左红右黑比分板）WebM 视频。
- **小键盘一体化与外观定制**：小键盘 `1–9` 直选方向、`+` 组合开火、`/` `*` 步进、`.` 跳过、`-` 播放、`Enter` 采纳，顶栏支持自定义按键；支持跟随系统浅/深色与独立 UI / 地图 / 坦克 / 子弹调色盘。
- **Windows 原生桌面端**：基于 Tauri v2 + WebView2，免 UAC 安装，支持 **SHA-256 增量热更新与一键回滚**，国内自动优选 **魔搭社区 ModelScope** 拉取大权重与 **Gitee / HF-Mirror** 增量更新。

---

## 快速开始

- **在线体验（零安装）**：直接访问 **[Hugging Face Space · Killfield TAS](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS)**。
- **Windows 桌面端**：前往 **[GitHub Releases](https://github.com/L-Shy-P/Killfield-TAS/releases/latest)** 下载 `Killfield.TAS_*_x64-setup.exe` 安装运行。
- **本地源码启动**：
  ```bash
  git clone https://github.com/L-Shy-P/Killfield-TAS.git
  # 国内镜像：git clone https://gitee.com/L_Shy_P/killfield-tas.git
  ```
  双击 `启动(start).bat` 或执行 `python launch.py`，自动打开 `http://127.0.0.1:8623/modified/viewer/?tas`。
  > 个人工程、草稿、对战历史、自制地图与按需缓存模型保存在 `userdata/`（安装版位于 `%LOCALAPPDATA%\Killfield TAS\userdata\`），已由 `.gitignore` 忽略。

### 开发与测试
```bash
node --test modified/viewer/tests/*.test.mjs   # 前端与引擎单元测试
python desktop/test_updater.py                 # 桌面端增量热更新测试
```

---

## Overview (English)

**Killfield TAS** is a TankTrouble **AI laboratory, 25-AI arena, deterministic frame-by-frame TAS editor, and interactive map editor** built on [Cichlider/killfield](https://github.com/Cichlider/killfield).

1. **High-Performance Rust/WASM Engine & Deterministic JSON Replays (AI Lab)** — 25 Hz deterministic TankTrouble physics and ricochet ballistics running locally in browser, Windows desktop, or headless CLI (`tools/tas-cli.mjs`), with portable JSON replays and custom model weight import (`manifest.json + .bin`).
2. **25 Top Built-in AIs (Neural Networks & Search Algorithms)** — Features heavyweight observer neural nets (`T1.0`, `T0.8r2`, `T0.5`, `R2.1`, `V7.1 (9.25B)`), RL/hybrid networks (`Neon`, `Prism 2`, `Anchor V3`, `KataRun2 u38`, `Fable 5.2`, `Hybrid`, `Infinity G1 / G2`), and pure search / MPC algorithms (`Infinity (Search)`, `Killfield`, `Laika`).
3. **Frame-by-Frame TAS with Rewind & AI Operation Assist** — Battle top AIs frame by frame, rewind to any tick, keep ghost frames on delete, and invoke any built-in AI for real-time 9-way movement + fire move scoring, WDL win-rate evaluation, rollout suggestions, and one-key `Tab`/`Enter` adoption.
4. **TankTrouble-Style Map Editor** — Auto-sizing grid, drag-expand, mirror symmetry, spray-can paint & presets, unlimited Universal/Red/Black spawns with dual-handle angle ranges, connectivity/AI checks, weighted playlists, and embedded custom maps inside TAS `.json` projects.

Also includes variable-speed (`1–50 FPS`) & no-undo frame-by-frame Play, continuous auto-recording, selective per-map `.json` / WebM video rendering, all-in-one Numpad & custom keybindings, dark mode + independent palettes, and a Windows Tauri v2 desktop app with SHA-256 delta hot-updates.

---

## 致谢与开源许可

- 核心游戏引擎、物理与基础策略基于 **[Cichlider/killfield](https://github.com/Cichlider/killfield)**（[MIT License](LICENSE)）。
- **Fable 5.2** 来自 [hu2148284557-debug/fable-challenge](https://github.com/hu2148284557-debug/fable-challenge)，原署名保留于 [`modified/viewer/src/vendor/LICENSE-fable-killfield.txt`](modified/viewer/src/vendor/LICENSE-fable-killfield.txt)。
- **Infinity G1 / G2 / 纯搜索** 与 **KataRun2 u38** 来自 [yumingyuan2/killfield](https://github.com/yumingyuan2/killfield)（MIT License），校验信息见 [`modified/viewer/assets/infinity/SOURCE.md`](modified/viewer/assets/infinity/SOURCE.md)。
