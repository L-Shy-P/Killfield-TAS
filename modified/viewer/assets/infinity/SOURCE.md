# Infinity 系列与 KataRun2 u38 模型来源

全部来自开源仓库 [yumingyuan2/killfield](https://github.com/yumingyuan2/killfield)（MIT License, Copyright (c) 2026 Cichlider）。

| 文件 | 对应 AI | 大小 | SHA-256 |
| --- | --- | ---: | --- |
| `kf_infinity.wasm` | Infinity / G1 / G2 共用搜索内核 | 315,747 B | `6b4b937c91496ade50f16053148493625c678902da677c1f7b556c172430c203` |
| `infinity_guide_v1.bin` + `.json` | Infinity G1（MLP 引导束搜索，112,874 参数） | 451,496 B | `be5e057323ff900e0c44866dfebe10e1b881a3d20fceea74ba51b1f80e3aadb3` |
| `infinity_guide_v2.bin` + `.json` | Infinity G2（双边 PUCT 神经树，70,656 参数） | 282,624 B | `066013146d97688cc59abde3399ef1e110e4bff9c0fdef0f370e4070af774777` |
| `infinity_g2_tree.wasm` | Infinity G2 物理推演与探测模块 | 323,548 B | `963640991fcb244d37d97d1fafa7af8c1270df976e922514ee9ae074f0d922dc` |
| `../challenge_u38.bin` + `.json` | KataRun2 u38（PPO 联赛实验检查点，268,669 参数） | 1,074,676 B | `2684e35f365a76b5f4fb8835406d18947350d4939790d030cd743cd0ea591e10` |

未修改本仓库的 `kf_engine.wasm`。
