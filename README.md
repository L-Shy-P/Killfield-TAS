# Killfield TAS

**Killfield TAS** 是由 [L-Shy-P](https://github.com/L-Shy-P) 基于 [Cichlider/killfield](https://github.com/Cichlider/killfield) 开发的 TankTrouble（坦克动荡）全功能浏览器竞技场与逐帧 TAS（Tool-Assisted Superplay）编辑器。

项目将 **观看（Watch）**、**变速 / 逐帧对战（Play）** 与 **确定性逐帧 TAS 编辑器（TAS）** 整合在同一套本地 Rust/WASM 引擎之上，内置 **21 款 AI 模型**、实时操作辅助与评分系统、持续自动录制与原地回放、统一工程与多地图导出管理，以及深色模式和自定义调色盘。

- **在线体验（免安装）**：[Hugging Face Space · L-Shy-P/Killfield-TAS](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS)
- **中文详细说明**：[使用说明(How to use).md](使用说明(How%20to%20use).md)
- **上游引擎与源码**：[Cichlider/killfield](https://github.com/Cichlider/killfield)（[MIT License](https://github.com/Cichlider/killfield/blob/main/LICENSE)）

---

## 核心特性

### 1. 三种模式无缝切换
- **观看（Watch）**：21 款内置 AI 自由对抗，支持实时胜率评估（WDL）与自动录制。
- **对战（Play）**：
  - **变速对战**：支持 `1–50 FPS` 自由变速，实时显示「帧率（倍率）」；
  - **无悔逐帧对战**：类似 TAS 的逐帧输入体验，松键即推进下一帧（回车空操作步进），不显示时间轴且不可反悔；
  - **对局节奏辅助**：快进结算、玩家阵亡后恢复 `1×` 加速（死亡后加速）、固定开局停顿时长（跨速率保持设定时长或帧数）、轮盘规划与对手延迟配置。
- **TAS 编辑器（TAS）**：
  - 支持逐帧 / 实时录制、切换按键 / 覆盖本帧、精准回档定位与多地图独立种子（累计比分）；
  - **自动步进与残影编辑**：自动步进覆盖新老帧（按住 `Shift` 微调不步进）；「删除后续」保留灰色残影参考，可按 `Shift+Enter` 采纳原操作或一键恢复；支持自动生成结算帧；
  - **中途无缝切换 AI**：中途将操作方由玩家切换至状态型 AI（如 `T1.0`、`T0.8r2`、`T0.5`、`R2.1`、`Prism 2`、`Neon`）时自动按本局前缀历史预热内部状态，保证与操作辅助结果完全一致。

### 2. 21 款内置 AI 与操作辅助
- **内置控制器**：完整收录 `T1.0 网络`、`T0.8r2 网络`、`T0.5 网络`、`R2.1 网络`、`V7.1 (9.25B)`、`Neon 3 / 3激进版 / 2 / 1.5 / 1`、`Prism 2`、`Anchor V3`、`Fable 5.2`、`HybridNight 2`、`Anchor2`、`Hybrid (源版)`、`HybridNight`、`Anchor`、`Hybrid`、`Killfield` 与 `Laika`。
- **按需后台加载**：启动默认仅加载 4 款轻量模型以控制内存占用；其余大模型可在「模型库」中后台按需加载或卸载，并支持导入兼容权重（`.html` / `.bin` / `manifest.json + .bin`）。
- **操作辅助与评分**：提供 9 宫格走位与射击双维度评分、6 级评价总览、逐帧评价 / 连续推演（Rollout）建议、`Tab` / `Enter` 一键采纳，以及可选画布意图叠加层。

### 3. 小键盘一体化与自定义快捷键
- **小键盘单手全控**：`1–9` 9 宫格直选方向（如 `9` 即 `↑→`、`5` 为无操作）、`+` 组合开火、`/` `*` 上一帧 / 下一帧、`.` 空操作跳过、`-` 全局播放 / 暂停、`Enter` 采纳 AI 建议。
- **可编辑键位**：顶栏「快捷键」弹窗内可直接修改或清空驾驶与编辑按键，并对小键盘物理键位做严格隔离。

### 4. 自动录制、对战历史与工程管理
- **持续自动录制与悬浮对战历史**：观看/对战默认持续自动录制并自动分文件保存（可按需关闭或开启自动清理）；悬浮历史抽屉支持原地左侧画布回放、一键跳转 TAS 编辑、复制、下载、渲染视频与定位文件夹。
- **统一工程管理**：支持收藏、归档、右键重命名、剪贴板文件复制与粘贴导入、草稿恢复；支持按地图勾选独立 **下载工程（`.json`）** 或 **渲染视频（720p / 1080p WebM，含音效与比分）**，同时兼容原版录像导入导出。

### 5. 主题外观与命令行工具
- **三态主题 + 调色盘**：内置浅色、页面深色、全深色主题，并可按主题分别自定义界面与战场配色。
- **CLI 工具**：提供 [`tools/tas-cli.mjs`](tools/tas-cli.mjs)，基于同一套本地 WASM 引擎执行逐帧状态分析、批量评估与无损编辑。

---

## 快速开始

### 在线运行
直接访问 **[Hugging Face Space](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS)** 即可在浏览器中使用，无需下载配置。

### 本地运行（Windows）
1. 克隆或下载本仓库；
2. 双击根目录 `启动(start).bat`（或执行 `python launch.py`）；
3. 浏览器将自动打开 `http://127.0.0.1:8623/modified/viewer/?tas`。

> **本地数据隐私**：你的个人工程、草稿、对战历史与本地导入模型保存在 `userdata/` 目录中，已列入 `.gitignore`，不会被提交或上传。

### 开发与校验
```bash
# 校验发行文件清单
python verify.py

# 运行前端单元测试（需要 Node.js）
node --test modified/viewer/tests/*.test.mjs
```

---

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `modified/viewer/` | 网页前端源码、WASM 引擎、21 款内置 AI 权重与前端测试 |
| `modified/engine/` | 修改版 Rust 游戏引擎源码 |
| `tools/` | `tas-cli.mjs` / `tas-engine.mjs` 命令行分析与编辑工具 |
| `launch.py` / `draft_store.py` / `启动(start).bat` | 本地服务入口与工程/草稿磁盘读写后端 |
| `original/` | 上游 `Cichlider/killfield` 原始备份（只读参照） |
| `userdata/` | 本机个人工程、草稿与对战历史（已被 `.gitignore` 忽略） |

---

## Overview (English)

**Killfield TAS**, created by [L-Shy-P](https://github.com/L-Shy-P), is a browser and local arena + deterministic frame-by-frame TAS editor built on [Cichlider/killfield](https://github.com/Cichlider/killfield).

- **Live Demo**: [huggingface.co/spaces/L-Shy-P/Killfield-TAS](https://huggingface.co/spaces/L-Shy-P/Killfield-TAS)
- **3 Modes**: **Watch** (AI vs AI with live WDL evaluation), **Play** (1–50 FPS variable speed, no-undo frame-by-frame combat, fast settle, post-death 1× speedup, fixed opening pause duration), and **TAS** (deterministic frame-by-frame & live capture, rewind, ghost frames on delete, auto-settle, multi-map independent seeds, seamless mid-round stateful AI takeover).
- **21 Built-in AIs & Operation Assist**: Includes `T1.0`, `T0.8r2`, `T0.5`, `R2.1`, `V7.1 (9.25B)`, `Neon`, `Prism 2`, `Anchor V3`, `Fable 5.2`, `HybridNight 2`, `Hybrid`, `Killfield`, and `Laika`, with on-demand background loading, custom model import, 9-way movement + fire move scoring, and rollout suggestions.
- **Ergonomics & Workflow**: All-in-one Numpad controls (`1–9`, `+`, `/`, `*`, `.`, `-`, `Enter`), customizable keybindings, Light / Page-Dark / Full-Dark themes with custom color palette, continuous auto-recording with floating Match History & in-place replay, selective per-map `.json` download & WebM video rendering, plus `tools/tas-cli.mjs` for CLI analysis.

## Credits & License

- Built on [Cichlider/killfield](https://github.com/Cichlider/killfield) (MIT License).
- Additional Fable attribution is preserved in [`modified/viewer/src/vendor/LICENSE-fable-killfield.txt`](modified/viewer/src/vendor/LICENSE-fable-killfield.txt).
