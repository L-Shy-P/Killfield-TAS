# Killfield 两版整合交付

独立便携发行目录（解压或移动到任意路径后，双击根目录 `启动.bat` 即可运行）。

## 启动与目录

```text
Killfield/
├── 启动.bat             直接打开 TAS（唯一入口）
├── launch.py            仅用Python标准库，本机HTTP
├── 使用说明.md
├── verify.py            全文件SHA256检查
├── sources.json         原版来源与修改版说明
├── files.sha256.json    逐文件复制核验清单
├── original/            原版源码备份，不设启动页入口
└── modified/            七AI+TAS源码、viewer、模型、测试和文档
```

只需本机Python，不安装额外包。启动器默认8623端口，被占用会打印并使用空闲端口。`启动.bat` 直接打开 TAS；根目录首页也只保留 TAS 一个入口。不要直接双击viewer/index.html。两版均带预编译WASM，不需要先编译Rust。整个交付目录可移动。

## 原版来源

原版直接解包本地`Downloads/killfield-main (1).zip`，上游commit `4afcebe48a115cd0fed2a5b06fc15673b7a7fcdd`（ZIP comment），2026-09-30。原ZIP SHA256：`d142281706fe9fe220457764a04faa5115b45c00fe8b4c112169af701589a9a9`。

142 entries、展开3174845字节，CRC完整、安全路径，无训练数据或检查点。保留整个原包，不从改过的工作副本猜测还原。原版的较新Hybrid/gated推理器、排行榜/回放等保持原配套，不与修改版模型混用；本地观看/对战不需提交排行榜。

## 修改版来源

以`game_core/参考AI/Hybrid/killfield-main/`中的最新TAS/Rust快照为基础，合入`game_core/hybrid_night_viewer`的三种附加模型及增强推理器。2026-11-18新增Fable 5.2；以下七AI在观看、对战、TAS中共用一个注册表，TAS另外允许手动座位：

| AI | 实际执行路径 |
|---|---|
| Hybrid | 原六AI页hybrid.bin，未更换模型 |
| Fable 5.2 | 上游原配v17b网络、tanh门控推理器及引擎副本生存搜索；固定步数保证回档一致 |
| HybridNight | hybrid_night.bin及其manifest，gated残差推理 |
| Anchor | anchor.bin及manifest，当前last.pt导出 |
| Anchor2 | anchor2.bin及manifest，当前best.pt导出，与Anchor不同 |
| Laika | 同一Rust引擎内置AI |
| Killfield | 同一Rust引擎MPC |

五个网络均schema24/1028观测/18动作；旧Hybrid无gated，原另外三种使用gated增强。Fable独立保留上游网络和推理器。原增强推理器与旧实现对原Hybrid的真WASM100帧逐值比较，1800 logits和100动作差异0。

TAS完整保存引擎状态与JS控制器选择；导出指纹覆盖五套模型及Fable搜索实现/预算，快照包含Fable缓存活路。旧三AI/六AI文件仅在全部对应旧指纹完全匹配且未伪称使用Fable时兼容；缺对应指纹拒绝。保留定制下拉、完整历史滚动、控制器立即切换及定位不闪中间帧修复。

2026-11-13防丢稿重构：只读回放与明确录制分离，保持设置独立于已录输入，整项撤销/重做，危险操作先归档确认。项目v2使用真实自然地图边界拆分输入，比分连续，项目种子影响整段序列。启动器增加`draft_store.py`，草稿存于`userdata/tas-drafts/`；该目录不在发行资产清单，更新程序不得覆盖或删除。浏览器只在用户选择后恢复草稿。详细操作与快捷键见TAS使用说明；11-12已交付测试数属于旧版，新增验收另记11-13历史。

## 验证与打包

`viewer/tests/six-ai-tas.test.mjs`现已扩展为七AI，执行实际生产driveHybridSeats路由、五个真模型与正式WASM：各录制120帧，回0、定位73帧存槽、回120、载槽、导出导入再到120，逐IEEE字段一致。每个网络实际推理360次，Fable确实执行搜索。原理、固定预算与三组各100局的分析见修改版`docs/Fable-5.2.md`；完整回归与交付核验见当日历史。

`_tools/package_killfield.py --output <全新工作区目录>`构建可审查交付物，不覆盖已有目录；原版校验ZIP再解包，修改版带源码与运行资产，排除target/.git/训练数据/备份。`python verify.py`核对全部发行文件。最终复制后再次核验SHA256清单。

旧项目内副本留作开发与历史兼容，不删除既有脚本/训练依赖；日常使用统一从此交付目录启动。原`killfield_ref`属于早期纯JS版，本次不作为原版来源；原六AI页面单独文件夹不再是新的交付入口。旧项目根TAS入口本次也已接入完整六AI开发源，不再是三AI独立功能分支。
