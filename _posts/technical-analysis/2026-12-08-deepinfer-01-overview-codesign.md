---
title: "DeepInfer 源码解析 01：DeepSeek-V4.1-Flash 模型架构与核心算法全景"
date: 2026-12-08 12:00:00 +0800
description: "从第一性原理全面解析 DeepSeek-V4.1-Flash 的 40+3 层架构与核心算法：CED 与 SWA Bounded Replay、MLA 与 CSA2 稀疏注意力、Single-Pass mHC、Engram 条件记忆、细粒度 MoE 与 VL 融合、DSpark 投机解码及全栈低精度量化。"
tags: [LLM, Inference, DeepInfer]
math: true
mermaid: false
---

大语言模型推理效率的天花板，从来不是单靠推理框架在运行时“压榨”出来的，而是**模型架构与底层硬件约束在第一性原理上共同收敛的结果**。面向百万上下文（1M Context）的 Agentic 长程交互与原生多模态推理负载，单纯依靠传统的稠密 Transformer 或常规 MoE 架构，会在计算、显存带宽、长周期 KV Cache 存储以及串行生成延迟四个维度上同时撞墙。

作为 **DeepInfer 源码解析系列（共六篇）** 的开篇，本文刻意退后一步，不陷入任何具体源码文件或底层算子实现，而是纯粹从**模型架构与核心算法**的视角，完整拆解 DeepSeek-V4.1-Flash 的全部结构创新——包括 **CED 非对称编解码与 SWA Bounded Replay**、**MLA 基座与 CSA2 层级稀疏注意力**、**Single-Pass mHC 流形约束超连接**、**Engram 条件记忆**、**细粒度 MoE 与原生多模态融合**、**DSpark 并行投机解码**以及**全栈低精度量化图谱**。理解了这份“为什么这样设计模型”的算法蓝图，后续五篇对 DeepInfer 推理引擎源码、融合算子与超节点并行系统的剖析便会水到渠成。

<!--more-->

## 1. 总体架构与设计哲学

### 1.1 1M 上下文 Agentic 负载的第一性原理瓶颈

在长上下文多轮对话、代码库级 Agent 以及高并发在线服务场景下，标准 Decoder-only 大模型面临四道互相耦合的物理墙：

1. **Prefill 算力与首字延迟墙（TTFT）**：百万级上下文即便依赖前缀缓存（Prefix Cache），首次推理或长后缀未命中时仍需让全部 $L$ 个 token 穿过每一层 Attention 与 MoE，计算量随层数和长度双线性膨胀。
2. **Decode KV Cache 容量与带宽墙**：传统 40 层全精度（BF16）MLA 架构，即便已经将 KV 压缩为每层 512 维单潜向量，单 token 仍需占用 $40 \times 512 \times 2\ \text{B} = 40{,}960\ \text{B}$，一条 1M 序列仅 KV Cache 就高达 **40 GiB**。这不仅吞噬高并发 Decode 所需的 HBM 空间，也让跨请求的 72 小时以上分布式前缀缓存存储与 P-to-D 传输带宽难以为继。
3. **静态知识容量与动态推理参数的耦合墙**：传统 MoE 把“世界知识、常见实体与局部短语记忆”和“复杂逻辑推理能力”混存在同一批专家 FFN 参数中。为了记下更多静态长尾知识，模型不得不盲目扩充每层专家数或激活计算量，白白浪费宝贵的 FLOPs 与 HBM 带宽。
4. **自回归解码的串行延迟墙**：在超大并发的宽专家并行集群中，每步生成 1 个 token 受限于访存带宽；而传统自回归多步投机解码（MTP）又带来线性增长的串行草稿延迟，定长验证更会在高并发算力爬坡区浪费大量验证计算在低概率尾部草稿上。

DeepSeek-V4.1-Flash 的设计哲学可以用一句话概括：**把每一份计算、每一字节显存和每一种位宽，精准投放到最具信息密度的位置**。整网通过六大算法支柱正面击穿上述四道墙：用 **CED + SWA Bounded Replay** 将 Prefill 计算量砍半；用 **CSA2 + FP4 量化** 将全局 KV Cache 压缩 **46 倍**至 **890 Bytes/token**；用 **Single-Pass mHC** 提升深层表征容量同时消除双倍残差读写；用 **Engram 条件记忆** 把近 200B 静态知识解耦到 $O(1)$ 查表中；用 **W4A8 细粒度 MoE** 兼顾高容量与低激活访存；最后用 **DSpark 并行块草稿 + 置信度变长验证** 打破逐词生成上限。

### 1.2 参数账本、激活规模与全局规格

DeepSeek-V4.1-Flash 是一个总参数规模约 **763B**、原生支持图文多模态与 **1M（1,048,576）** 上下文的异构混合架构。其核心参数与激活账本如下：

| 构成模块 | 参数量（约） | 核心组成与角色 | 推理期激活特征 |
| --- | ---: | --- | --- |
| **40 层语言主干（含词表/输出头）** | **551.6B（~552B）** | 40 层细粒度 MoE（545.1B）+ MLA/CSA2/SWA 注意力（5.1B）+ 词表与 LM Head（1.3B）+ mHC（0.04B） | **Prefill 仅激活 ~8B**（前 20 层 Encoder 约 7.9B）；**Decode 激活 ~16B**（全 40 层约 15.5B，含 LM Head 约 16.1B） |
| **Engram 条件记忆** | **196.9B（~196B 嵌入表）** | L1 与 L14 两层 24 头质数 N-gram 静态嵌入表（196.6B）+ 上下文门控投影（0.3B） | $O(1)$ 稀疏哈希查表，不随词表大小增加 FLOPs；仅在 Encoder 半区执行 |
| **原生视觉编码器（ViT + Projector）** | **0.49B（~0.5B）** | 32 层 ViT（0.41B）+ $3\times 3$ 降采样两层 GELU 投影器（0.07B） | 仅在含图像输入的 Prefill 阶段按需激活，可与语言主干分离部署 |
| **DSpark 投机草稿模块** | **14.2B** | 3 层纯 SWA 轻量 MoE（14.08B）+ 目标特征投影 / 秩 256 Markov 头 / Confidence Head（0.15B） | 仅在 Decode 阶段激活，单次前向激活约 **0.95B** 参数并并行产出 5 个草稿 token |
| **整网合计** | **~763B** | **40 层主干（L0–L39）+ 3 层 DSpark 草稿（L40–L42）** | **全局 KV Cache 仅 890 B/token（46× 压缩）；1M 上下文仅 ~890 MiB** |

> **关键数字直觉**：从“总参数 763B”到“Prefill 激活 ~8B / Decode 激活 ~16B”，DeepSeek-V4.1-Flash 实现了接近 **1:50 ~ 1:95** 的超高稀疏度。同时，**Prefill 阶段激活参数只有 Decode 阶段的一半**——这并非来自不同的专家路由数，而是源自第 2 节将展开的 CED 非对称编解码架构。

### 1.3 40+3 层四段异构拓扑与完整超参数参考

DeepSeek-V4.1-Flash 的 40 个主干层（`L0–L39`）并非同构堆叠，加上 3 个 DSpark 草稿层（`L40–L42`），整网清晰划分为四个功能区段：

| 层范围 | 阶段角色 | 压缩比 | 注意力与 CSA2 模式 | 全局 KV / Index-K 源层 | 稀疏索引源层（Top-512） | 特殊结构挂载点 |
| --- | --- | :---: | --- | --- | --- | --- |
| `L0–L1`（2 层） | Encoder 起始层 | `0` | 纯 SWA（窗宽 128，Base RoPE） | 无（不建全局 KV） | 无 | `L1` 挂载第 1 组 **Engram** |
| `L2–L19`（18 层） | Encoder 主体 | `2`（C2） | SWA + C2 压缩 CSA2（16× YaRN） | `Full`：`L2, L8, L14`（每 6 层 1 组） | `L2, L8, L14`（`Reuse` 复用同组） | `L14` 挂载第 2 组 **Engram** |
| `L20–L39`（20 层） | CED Decoder | `1`（C1） | SWA + C1 无损 CSA2（16× YaRN） | `Full`：`L20`（后 20 层全共享） | `Full`：`L20`；`Reindex`：`L24, L28, L32, L36`（每 4 层） | `L20` 产出 2048×8 候选块；`L37–L39` 提取 **DSpark** 特征 |
| `L40–L42`（3 层） | DSpark 草稿层 | `0` | 纯 SWA（窗宽 128，块内双向） | 各自独立 SWA 缓存 | 无 | 轻量 MoE（128 路由 Top-3 + 1 共享）、**Markov 头**、**Confidence Head** |

![DeepSeek-V4.1-Flash 40+3 层整体架构与数据流全景](/assets/posts/deepinfer/01-v41f-overall-architecture.svg)

为便于后续各节与系列源码篇随时查阅，下表汇总了 DeepSeek-V4.1-Flash 的全部核心架构超参数：

| 维度类别 | 超参数项 | 精确取值 |
| --- | --- | --- |
| **基础主干** | 词表大小 / 隐藏维度 $H$ / 主干层数 / 归一化 $\epsilon$ | `129,280` / `5,120` / `40`（`L0–L39`） / `1e-20`（RMSNorm） |
| **上下文与位置编码** | 最大长度 / 原生长度 / YaRN 因子 / $\beta\_{\text{fast} }, \beta\_{\text{slow} }$ / `mscale` | `1,048,576`（1M）/ `65,536` / `16` / `32`, `1` / 关闭（`False`） |
| **RoPE 频率基数** | 纯 SWA 层基数 $\theta\_{\text{swa} }$ / CSA2 层基数 $\theta\_{\text{csa2} }$ / RoPE 维度 | `10,000` / `160,000` / `64`（交错式，作用于 512 维尾部） |
| **MLA 与双路注意力** | Query 头数 / 共享 KV 头数 / 头维 $d$ / Q-LoRA 秩 / O-LoRA 分组×秩 | `64` / `1` / `512`（`448` 内容 + `64` RoPE）/ `1,280` / `8 × 1,024` |
| **SWA 与 CSA2 稀疏索引** | SWA 窗宽 $W$ / 稀疏 Top-K / Indexer 头数×维 / 候选块数×块宽 | `128` / `512` / `32 × 128` / `2,048 × 8`（= `16,384` 候选 token） |
| **Single-Pass mHC** | 残差流路数 $m$ / Sinkhorn 迭代步数 / 数值稳定项 $\epsilon\_{\text{hc} }$ / 偏移模式 | `4` / `20` / `1e-6` / 开启半层偏移（Single-Pass / Shifted） |
| **Engram 条件记忆** | 挂载层 / 压缩词表 / N-gram 阶数×头数 / 头维 / L1 与 L14 行数 | `L1, L14` / `99,092` / `2,3,4-gram × 8`（24 表）/ `256` / `384,006,168` 与 `384,016,682` |
| **主干 MoE** | 路由专家数 / 激活数 Top-K / 共享专家 / 中间维 / 评分 / 路由 / 缩放 / 截断 | `384` / `6` / `1` / `2,304` / `sqrtsoftplus` / `noaux_tc` / `1.5` / `swiglu_limit = 10.0` |
| **原生多模态（VL）** | ViT 层数 / 隐藏维 / 头数 / SwiGLU 维 / Patch / 空间降采样 / 投影器 | `32` / `1,024` / `16` / `2,816` / `14`（2D RoPE）/ `3×3`（9× 压缩）/ 两层 GELU（`9216→5120→5120`） |
| **DSpark 投机草稿** | 草稿层数 / 目标特征层 / 草稿块宽 $K$ / 噪声 ID / Markov 秩 / 轻量 MoE | `3`（`L40–L42`）/ `L37, L38, L39` / `5` / `128,799` / `256` / `128` 路由 Top-3 + `1` 共享 |

---

## 2. CED 非对称编解码与 SWA Bounded Replay

### 2.1 非对称 20+20 编解码切分：为何 Prefill 计算量近乎减半

在标准 40 层 Decoder-only 模型中，每一层都必须基于本层的隐状态独立投影并缓存 KV。因此，当一条长度为 $L$（例如 100K 甚至 1M）的 Prompt 到达时，全部 $L$ 个 token 必须完整穿过全部 40 层，没有任何一层可以跳过。

DeepSeek-V4.1-Flash 采用 **CED（Causal Encoder-Decoder，因果编解码架构，其跨层共享思路对应业界所称的 YOCO / You Only Cache Once，后续源码篇中亦沿用 YOCO 简称）**，将 40 层主干从中间一分为二：

- **前 20 层（`L0–L19`）构成 Causal Encoder（因果编码器）**：采用因果注意力对输入序列进行逐层语义编码。其中 `L0–L1` 为纯 SWA 层，`L2–L19` 每 6 层构建一组 C2（2:1 压缩）全局 KV（共 3 组：`L2, L8, L14`），并且两层 Engram（`L1, L14`）也全部收束在 Encoder 半区内。
- **后 20 层（`L20–L39`）构成 Decoder（解码器）**：所有 20 个 Decoder 层的全局长程 KV Cache **不再各自投影**，而是全部共享 `L20` 入口处由 Encoder 最终输出隐状态投影出的**唯一一份 C1（1:1 无损）全局 KV**！

这种非对称拓扑在 Prefill 阶段释放出巨大的算力红利：对于 Prompt 中绝大多数历史 token（除紧邻生成起点的末尾片段外），一旦它们走完前 20 层 Encoder 并在 `L20` 入口将全序列的全局 KV（及 Index-K）一次性投影落盘，**后续生成新 token 时，Decoder 的长程注意力只需要查这张共享全局 KV 表，而永远不再需要历史 token 在 `L20–L39` 上的隐状态！**

换言之，只要跳过历史 token 在 `L20–L39` 上的前向计算，Prefill 阶段对长上下文的每 token 激活参数就会从全网 40 层的 **~16B** 骤降至前 20 层的 **~8B**，总计算量近乎减半。

### 2.2 20 层 SWA 的精确重放困境（2,560-Token 依赖锥）

然而，从理论蓝图走向真正可行的 Prefill 截断，横亘着一个棘手的算法矛盾：**后 20 层 Decoder 虽然共享同一份全局 KV，但每一层依然持有各自独立的、窗宽 $W = 128$ 的滑动窗口注意力（SWA）！**

如果我们希望 Decode 首步（位置 $L$）在 `L20–L39` 这 20 层里看到的每一层 SWA 缓存都与“全序列跑完 40 层”逐位等价，反向追踪因果感受野会发现一个迅速扩张的**依赖锥（Dependency Cone）**：

- `L39` 的 SWA 需要位置 $[L - 128,\; L - 1]$ 在 `L39` 的输入隐状态（共 128 个 token）；
- 为了得到这 128 个 token 在 `L39` 的精确隐状态，`L38` 的 SWA 又必须看到它们各自向前延伸 127 步的键，所需区间扩张到 $[L - 255,\; L - 1]$；
- 依此类推，沿着 20 个 Decoder 层逐层回溯，精确重建 20 层 SWA 状态需要把 Prompt 末尾长达 $20 \times 128 = \mathbf{2{,}560}$ 个 token 全部送入 `L20–L39` 执行完整计算！

对于长度为 1K–8K 的常见请求，2,560 个 token 的尾巴足以吞噬掉 CED 截断的大半收益；更糟糕的是，它意味着任何与前缀缓存的拼接都必须为 20 层 Decoder SWA 维护极其复杂的跨层依赖状态。

### 2.3 SWA Bounded Replay：用矩形感受野将重放锁死在 $O(1)$ 常数代价

DeepSeek-V4.1-Flash 的破局之道是 **SWA Bounded Replay（滑动窗口有界重放）**——从训练与推理语义上统一约定：**不再追求跨越 20 层的三角形精确依赖锥，而是将重放区间显式截断在一个固定宽度的矩形窗口内**。

形式化地，假设从绝对位置 $s$ 开始执行有界重放，则在重放段内的任意查询位置 $i \ge s$，其 SWA 可见键范围被严格钳位在重放起点 $s$ 之后：

$$
\mathcal{W}_{\text{replay} }(i; s) = \bigl[\max(s,\; i - W + 1),\; i\bigr], \qquad W = 128.
$$

即位置 $i$ 的查询只关注区间 $[\max(s, i - 127),\; i]$ 内的键，彻底切断对 $s$ 之前任何历史 SWA 键的因果依赖。这样一来，无论网络深度是 20 层还是更深、上下文长度是 4K 还是 1M，重放所需的 token 数永远被锁死在**常数级 $O(1)$（窗宽 $W = 128$ 加上极小的投机回退余量，如 $128 + 6 = 134$）**！

![CED 编解码切分与 SWA Bounded Replay 感受野对比](/assets/posts/deepinfer/01-ced-swa-bounded-replay.svg)

这一极简的数学约定在系统架构的两个关键环节同时生效，形成对称的双重红利：

1. **Decoder SWA Bounded Replay（Prefill 算力减半）**：
   Prefill 时，整条长度 $L$ 的 Prompt 完整穿过前 20 层 Encoder，并在 `L20` 入口将全部 $L$ 个 token 投影写入共享全局 KV（与 Index-K）；紧接着，**只保留序列末尾 $K$ 个 token（核心为 $W = 128$，叠加投机解码跨边界回退余量后仅约 134–140 个 token）** 进入 `L20–L39` 做有界重放，重建 Decode 所需的 20 层 Decoder SWA 状态。这部分重建结果仅供本次请求的后续 Decode 使用，**永远不需要写入跨请求的前缀缓存**。对于长上下文输入，后 20 层 Prefill 计算几乎归零，总 Prefill FLOPs 实打实缩减近一半。
2. **Encoder SWA Bounded Replay（解耦前缀缓存与易失 SWA 状态）**：
   由于 Decoder SWA 永不持久化，跨请求前缀缓存中唯一需要额外关心的滑窗状态只剩前 20 层 Encoder SWA（每序列仅 $20 \times 134 \times 528\ \text{B} \approx 1.415\ \text{MB}$）。然而在分布式生产环境中，体量庞大、按 128-token 分块持久化在分布式 SSD（如 3FS）上的全局 Block KV 可以留存 3–7 天，而轻量易失的 Encoder SWA 状态通常仅暂存在计算节点主机内存中，二者生命周期天然错配。
   借助 Encoder SWA Bounded Replay，前缀缓存的命中策略变得极为简洁优雅：假设全局 Block KV 命中了对齐到 128 倍数的长度 $L\_1$（为给 Decoder 重放预留尾巴，命中上限不超过 $L - 134$）。若对应的 Encoder SWA 状态也在内存中命中，则直接从 $L\_1$ 继续；**若 Encoder SWA 状态已被驱逐缺失，系统只需向前回退恰好 1 个块（128 个 token）至 $L\_1 - 128$**，把这 128 个回退 token 连同未命中后缀一起送入 Encoder——在回退段内**仅重建并填满 20 层 Encoder SWA 状态，已命中的全局 Block KV 原样复用、既不重算也不覆写**。

> **系统直觉**：SWA Bounded Replay 把“前缀缓存命中率”与“易失滑窗状态存留率”彻底解耦。即便 SWA 状态 100% 丢失，最坏代价也不过是常数级的 128-token 局部重算，丝毫不会拖累 72 小时至 7 天长周期 Block KV 缓存的复用率。这套截断与双池缓存的工程落地，将在[第二篇](https://miyaal.github.io/blog/2026/12/08/deepinfer-02-sparse-mla-yoco-cache/)结合源码详细剖析。

---

## 3. 注意力核心：MLA 基座、CSA2 与 SWA 双路协同

如果说 CED 解决了 Prefill 的算力墙，那么 DeepSeek-V4.1-Flash 的注意力引擎——以单层 **MLA（Multi-Head Latent Attention）** 为基座，将 **SWA** 与 **CSA2（Compressed Sparse Attention 2）** 在同一 Softmax 空间中双路协同——则彻底击穿了 1M 上下文的 KV 存储墙与长程检索算力墙。

### 3.1 单层 MLA 基座：低秩潜空间、共轭 RoPE 与 Attention Sink

在每一层注意力内部，输入隐状态 $h\_i \in \mathbb{R}^{5120}$（已经过 RMSNorm）通过以下四项精巧结构完成特征交互：

1. **Query 低秩分解（Q-LoRA）**：先经降维投影映射到 1,280 维瓶颈空间并施加 RMSNorm，再展开为 64 个 512 维查询头：

   $$
   q_a = \operatorname{RMSNorm}\bigl(W_Q^A h_i\bigr) \in \mathbb{R}^{1280}, \qquad Q_i = W_Q^B q_a \in \mathbb{R}^{64 \times 512}.
   $$

   值得注意的是，在 8 个配备稀疏索引器的层中，索引器的查询头同样直接投影自同一个 1,280 维瓶颈向量 $q\_a$，进一步复用低秩特征。
2. **单头共享 KV 潜向量与尾部 64 维 RoPE**：与早期 MLA 分离存储 $c^{KV}$ 与 $k^R$ 不同，V4.1-Flash 的每一条 KV 路径（无论 SWA 还是 CSA2）都投影为单一共享 KV 头对应的 512 维统一向量，由前 **448 维无位置编码内容潜空间**与尾部 **64 维交错式 RoPE 位置子空间**组成。经 RMSNorm 后，对尾部 64 维施加绝对位置旋转矩阵 $R(p\_j)$，得到同时兼作 Key 与 Value 的统一缓存向量 $c\_j = \bigl[c\_j^{\text{nope} };\; R(p\_j)\, c\_j^{\text{pe} }\bigr] \in \mathbb{R}^{512}$。
3. **Value 侧共轭 RoPE（Conjugate RoPE）与分组 O-LoRA**：因为 Key 与 Value 共享同一个 512 维向量 $c\_j$，注意力加权聚合出的输出 $o\_{i,h} = \sum\_j \alpha\_{i,j}^{(h)} c\_j$ 在尾部 64 维上仍残留着键位置 $p\_j$ 的绝对旋转 $R(p\_j)$。为了让 Value 同样具备**相对位置不变性**，模型在注意力聚合之后立即对每个头输出的尾部 64 维施加查询位置的**共轭（逆）旋转** $R(p\_i)^\top = R(-p\_i)$：

   $$
   R(p_i)^\top \sum_j \alpha_{i,j}^{(h)} R(p_j)\, c_j^{\text{pe} } = \sum_j \alpha_{i,j}^{(h)} R(p_j - p_i)\, c_j^{\text{pe} }.
   $$

   完成共轭旋转后，64 个 512 维注意力头按 **8 组（每组 8 头，拼接宽度 $8 \times 512 = 4096$）** 进入分组低秩输出投影（Grouped O-LoRA），每组独立压缩至 1,024 维（共 $8 \times 1024 = 8192$ 维），最终经输出矩阵 $W\_O \in \mathbb{R}^{5120 \times 8192}$ 映回 5,120 维隐空间。
4. **Per-Head FP32 Attention Sink 与双基数 RoPE / 16× YaRN**：
   - **Attention Sink**：每个注意力头 $h \in \lbrace 1, \dots, 64 \rbrace$ 维护一个可学习的 FP32 标量汇聚偏置 $s\_h^{\text{sink} }$，在 Softmax 分母中扮演一个“值向量恒为零的虚拟 token”：

     $$
     \alpha_{i,j}^{(h)} = \frac{\exp\bigl(\langle q_{i,h},\, k_j \rangle / \sqrt{512}\bigr)}{\exp\bigl(s_h^{\text{sink} }\bigr) + \sum_{k \in \mathcal{N}(i)} \exp\bigl(\langle q_{i,h},\, k_k \rangle / \sqrt{512}\bigr)}.
     $$

     当局部滑窗或稀疏 Top-K 集合中不存在高度相关的历史 token 时，注意力头可以将多余的概率质量平稳倾倒进 $s\_h^{\text{sink} }$，避免被迫把权重强行压在窗口边界或起始 token 上，显著提升滑窗截断与稀疏检索下的数值稳定性。
   - **双基数 RoPE 与 16× YaRN**：纯 SWA 层（`L0–L1` 及 DSpark `L40–L42`）仅关注最近 128 个 token，使用标准 Base RoPE（$\theta\_{\text{swa} } = 10{,}000$，无长度外推缩放）；所有含 CSA2 长程路径的层（`L2–L39`）则采用高频基数 $\theta\_{\text{csa2} } = 160{,}000$，并在 65,536 原生上下文上施加 **16× YaRN** 频域插值（$\beta\_{\text{fast} } = 32$、$\beta\_{\text{slow} } = 1$，且关闭温度缩放 `mscale = False`），以固定 $1/\sqrt{512}$ 缩放因子平滑支撑 **1,048,576（1M）** 上下文长度。

### 3.2 SWA 与 CSA2 统一 Softmax 双路协同

在 `L2–L39` 这 38 个长程注意力层中，每个查询 token $i$ 同时消费两条互补的键值来源，并在**单次统一 Softmax 空间**内完成概率归一化与值聚合：

- **近程精确路（SWA）**：当前层独享的最近 $W = 128$ 个未压缩局部 token，KV 采用较高精度的 **MXFP8** 存储（528 B/token），确保局部句法、近距指代与代码缩进等细节零失真；
- **远程稀疏路（CSA2）**：由稀疏索引器从历史全局压缩 KV 库中检索出的 **Top-512** 个高相关键（Encoder 段为 2:1 压缩块，覆盖约 1,024 原始 token 语义；Decoder 段为 1:1 原始粒度），KV 采用紧凑的 **FP4** 存储（288 B/token）。

记查询 $i$ 对应的有效局部滑窗集合为 $\mathcal{N}\_{\text{swa} }(i)$（至多 128 项），稀疏检索集合为 $\mathcal{N}\_{\text{csa2} }(i)$（至多 512 项），双路统一注意力的输出直接写为：

$$
o_{i,h} = \sum_{j \in \mathcal{N}_{\text{swa} }(i) \cup \mathcal{N}_{\text{csa2} }(i)} \frac{\exp(a_{i,j}^{(h)})}{\exp(s_h^{\text{sink} }) + \sum_{k \in \mathcal{N}_{\text{swa} }(i)} \exp(a_{i,k}^{(h)}) + \sum_{k \in \mathcal{N}_{\text{csa2} }(i)} \exp(a_{i,k}^{(h)})} \, c_j.
$$

这种“**近程稠密高精度（128）+ 远程稀疏低位宽（512）+ 虚拟汇聚槽（1）**”的联合 Softmax 设计，无需任何额外门控网络就能让每个注意力头自适应地分配近程与远程权重；同时每 token 的核心注意力计算复杂度被严格封顶在常数 $128 + 512 = 640$ 个 KV 槽位上，完全摆脱上下文长度 $L$ 的束缚。

### 3.3 CSA2 三重压缩杠杆：C2 门控压缩、三模式跨层共享与层级稀疏索引

CSA2（Compressed Sparse Attention 2）之所以能在百万上下文下同时把 KV 存储压缩 46 倍、把稀疏检索压缩至常数复杂度，依靠的是三根正交且紧密咬合的算法杠杆：

#### 杠杆一：C2 2:1 逐通道 Softmax 门控压缩

在 Encoder 的 3 个 KV 源层（`L2, L8, L14`）中，序列压缩比设为 $r = 2$（即 **C2 压缩**）。相比粗暴的步长采样或均匀平均池化，CSA2 为每个源层配备一对高精度 BF16 线性投影：值投影 $W\_A \in \mathbb{R}^{512 \times 5120}$ 生成候选潜向量 $a\_t = W\_A h\_t$，门控投影 $W\_{\text{gate} } \in \mathbb{R}^{512 \times 5120}$ 生成逐通道重要性打分 $g\_t = W\_{\text{gate} } h\_t$。对每对连续不重叠的 token $(2b,\; 2b+1)$，在 **FP32 精度**下沿每个通道 $d \in \lbrace 0, \dots, 511 \rbrace$ 独立做 Softmax 加权融合：

$$
\tilde{c}_{b, d} = \sum_{i=0}^{r-1} \frac{\exp\bigl(g_{rb+i, d} - m_{b,d}\bigr)}{\sum_{j=0}^{r-1} \exp\bigl(g_{rb+j, d} - m_{b,d}\bigr)} \, a_{rb+i, d}, \qquad m_{b,d} = \max_{0 \le j < r} g_{rb+j, d}, \qquad r = 2.
$$

融合后的 $\tilde{c}\_b$ 经 RMSNorm 得到 **RoPE 前压缩潜向量** $c\_b^{\text{pre} }$（直接馈送给下游 Index-K 投影，免去二次压缩），再以块起始位置 $p\_b = 2b$ 对尾部 64 维施加 YaRN RoPE 并量化为 FP4 存入全局缓存。逐通道 Softmax 允许不同通道分别保留偶位或奇位 token 的高信息量特征，比标量门控拥有高得多的信息保真度。而在 Decoder 唯一源层 `L20`，压缩比 $r = 1$（**C1 模式**），单 token Softmax 恒为 1，故无需门控投影 $W\_{\text{gate} }$，仅保留 $W\_A$ 以 1:1 原始分辨率无损承接后 20 层的精细语义查询。

#### 杠杆二：静态三模式跨层共享与嵌套区段不变量

在全网 38 个 CSA2 层（`L2–L39`）中，每一层按静态拓扑划分为三种角色：

- **`Full` 模式（4 层：`L2, L8, L14, L20`）**：完整持有 Main KV 投影（C2 或 C1）、Index-K 投影与稀疏索引器，同时产出全局 Main KV、全局 Index-K 与本段 Top-512 索引。
- **`Reindex` 模式（4 层：`L24, L28, L32, L36`）**：不产生、不存储任何全局 KV 或 Index-K（全部复用 `L20` 的单份缓存），但持有独立的索引器 Query 与头权重投影，每 4 层结合最新深层语义重新检索一组专属的 Top-512 索引。
- **`Reuse` 模式（其余 30 层：`L3–7, L9–13, L15–19, L21–23, L25–27, L29–31, L33–35, L37–39`）**：既不存储全局 KV，也不运行稀疏索引器，直接复用前方最近源层产出的全局 KV 与 Top-512 索引（仅保留本层独立的 SWA 滑窗与 Q/O 投影）。

这三个共享维度的源层集合满足严格的**连续区段嵌套不变量**：

$$
S_{\text{KV} } \subseteq S_{\text{index-K} } \subseteq S_{\text{index-topk} },
$$

在 V4.1-Flash 中精确实例化为：

$$
\lbrace 2, 8, 14, 20 \rbrace \subseteq \lbrace 2, 8, 14, 20 \rbrace \subseteq \lbrace 2, 8, 14, 20, 24, 28, 32, 36 \rbrace,
$$

同时强制约束 $L\_{20} \in S\_{\text{KV} }$，禁止跨层 KV 共享越过 CED 编解码边界。其逻辑必然性一目了然：Top-K 索引下标指向 Index-K 缓存，而 Index-K 缓存投影自 Main KV 的 RoPE 前潜向量 $c\_b^{\text{pre} }$，因此更细粒度的共享区段绝不能跨越更粗粒度的源层边界。

#### 杠杆三：层级稀疏索引器（FP4 MQA + L20 候选块级联剪枝）

即使只有 8 个索引源层，若在 1M 上下文下让后 4 个 Decoder `Reindex` 层每次都扫描全部百万个键，索引器本身也会沦为新的瓶颈。CSA2 的稀疏索引器采用两级协同设计：

1. **轻量级 FP4 多头打分器**：索引器由 $H\_{\text{idx} } = 32$ 个 128 维查询头（自共享 Q-LoRA 瓶颈 $q\_a \in \mathbb{R}^{1280}$ 投影）与 1 个 128 维共享索引键（直接从 512 维 RoPE 前主潜向量 $c\_b^{\text{pre} }$ 经 BF16 线性层 + RMSNorm + 64 维 YaRN RoPE 得到）构成。查询与索引键统一量化为 **MXFP4**，配合每 token 由隐状态 $h\_i$ 投影出的 32 维 BF16 头权重 $w\_i \in \mathbb{R}^{32}$，按如下公式计算检索相关性：

   $$
   s(q_i, k_j) = \sum_{h=1}^{32} w_{i,h} \, \operatorname{ReLU}\bigl(\langle q_{i,h},\, k_j \rangle\bigr).
   $$

   在点积后施加 $\operatorname{ReLU}$ 再非负加权求和，既避免了不同检索头之间的正负抵消，又使打分函数对 4-bit 低精度量化噪声具备极强的鲁棒性。
2. **L20 候选块最大池化级联剪枝（Decoder 检索复杂度降至 $O(1)$）**：
   `L20` 是整个 Decoder 半区**唯一**需要对全序列（最高 1M 长度）运行全量索引打分的层。算出所有历史位置的打分 $s(q\_i, k\_j)$ 后，`L20` 除选出本段使用的 Top-512 外，还会把全序列按连续 **8 个键为一块**做**块内最大池化（Block Max-Pooling）**——同时将每个查询的**最后一个有效块强制设为 $+\infty$**，保证最新尾部上下文绝不被误剪——并从中筛出分数最高的 **2,048 个候选块**，构成容量为 $2{,}048 \times 8 = \mathbf{16{,}384}$ 个候选 token 的精选池。
   随后，Decoder 内的四个 `Reindex` 层（`L24, L28, L32, L36`）**不再触碰全序列**，而是全部约束在这 16,384 个候选键内计算精细打分并挑选各自的 Top-512！在 1M 上下文下，单次重索引的计算量与访存量直接暴降 **$64\times$**（$1{,}048{,}576 / 16{,}384 = 64$），使后 20 层 Decoder 的重索引开销彻底脱离上下文总长 $L$，收敛为**常数复杂度 $O(1)$**。

![CSA2 与 SWA 双路注意力及层级稀疏索引机制](/assets/posts/deepinfer/01-csa2-swa-attention.svg)

### 3.4 全局 KV Cache 890 Bytes/token 逐字节推导

将“4 个 KV 源层 + Encoder C2 2:1 压缩 + 双 FP4 量化格式”三项杠杆叠乘，我们可以精确推导出 DeepSeek-V4.1-Flash 每 token 的全局 KV Cache 占用：

- **Main Sparse KV 单槽字节数**（512 维，FP4 `e2m1` 数据 + per-16 `e4m3` 缩放因子）：
  - 量化数据：$512 \times 4\ \text{bits} / 8 = \mathbf{256\ \text{B} }$；
  - 缩放因子：$(512 / 16) \times 1\ \text{B} = \mathbf{32\ \text{B} }$；
  - 合计：**$288\ \text{B}$ / 压缩槽位**。
- **Indexer K 单槽字节数**（128 维，MXFP4 `e2m1` 数据 + per-32 `ue8m0` 缩放因子）：
  - 量化数据：$128 \times 4\ \text{bits} / 8 = \mathbf{64\ \text{B} }$；
  - 缩放因子：$(128 / 32) \times 1\ \text{B} = \mathbf{4\ \text{B} }$；
  - 合计：**$68\ \text{B}$ / 压缩槽位**。

将上述单槽字节数按各源层的压缩比均摊到每一个原始序列 token 上：

| 全局缓存构成 | 源层列表 | 层数 | 序列压缩比 | Main KV 均摊 | Index-K 均摊 | 小计（B/token） |
| --- | --- | :---: | :---: | ---: | ---: | ---: |
| Encoder C2 组 | `L2, L8, L14` | 3 | 2:1 | $288 / 2 = 144\ \text{B}$ | $68 / 2 = 34\ \text{B}$ | $3 \times (144 + 34) = \mathbf{534\ \text{B} }$ |
| Decoder C1 组（L20–L39 全共享） | `L20` | 1 | 1:1 | $288\ \text{B}$ | $68\ \text{B}$ | $1 \times (288 + 68) = \mathbf{356\ \text{B} }$ |
| **全网 40 层全局 KV 合计** | **4 个 KV 源层** | **4** | — | **720 B** | **170 B** | **890 Bytes/token** |

$$
\text{Global KV per token} = 3 \times (144 + 34) + 1 \times (288 + 68) = 534 + 356 = \mathbf{890\ \text{Bytes/token} }.
$$

与无跨层共享、无序列压缩的标准 40 层 BF16 MLA（$40 \times 512 \times 2 = 40{,}960\ \text{B/token}$）相比，DeepSeek-V4.1-Flash 实现了 **$40{,}960 / 890 \approx 46.02\times$（约 46 倍）** 的惊人压缩比！一条完整的 **1M（1,048,576）** 上下文序列，全网 40 层的全局 KV Cache 仅占约 **890 MiB（~0.87 GiB）**（注：在实际引擎按 128-token 分页并满足硬件字节步长对齐后为 891 B/token，仅增 0.11% 填充）。至于 40 层 SWA 局部缓存，每层采用 MXFP8（512 B 数据 + 16 B per-32 UE8M0 缩放 = **528 B/token**），但它属于定长环形状态，不随序列长度增长，持久化 20 层 Encoder SWA 每序列仅占 $1.415\ \text{MB}$ 常量空间。

---

## 4. Single-Pass mHC：流形约束超连接与半层偏移残差主干

### 4.1 从标准残差到流形约束超连接（mHC）

标准 Transformer 依赖单一残差通道 $x^{(t+1)} = x^{(t)} + \mathcal{F}\_t(x^{(t)})$ 在深度方向传递信息。所有历史浅层特征与当前深层特征被迫叠加在同一个维度为 $H = 5120$ 的向量空间内，随着网络变深和任务多模态化，单一通道逐渐显现出**残差带宽瓶颈（Residual Capacity Bottleneck）**。

Hyper-Connections（HC）将单路残差扩展为 $m = 4$ 路并行残差流 $X^{(t)} \in \mathbb{R}^{4 \times H}$，在每个子层 $t$（Attention 或 MoE，40 层主干共 80 个子层）引入可学习的动态跨流混合。然而，如果不加任何几何约束，连续 80 个任意 $4 \times 4$ 混合矩阵相乘 $\prod\_{t=0}^{79} M\_{\text{res} }^{(t)}$ 极易引发谱范数指数级膨胀或坍缩，导致大规模预训练梯度爆炸与数值崩溃。

**mHC（Manifold-Constrained Hyper-Connections，流形约束超连接）** 通过将残差混合矩阵严格投影到 **Birkhoff 多面体（双随机矩阵流形 $\mathcal{B}\_m$）** 上，在保留 4 路高维特征路由能力的同时，从数学上彻底锁死了深层信号传递的稳定性。

### 4.2 动态混流投影与 20 步 Sinkhorn-Knopp 双随机投影

在任意子层 $t$，将当前四路残差状态 $X^{(t)} \in \mathbb{R}^{4 \times 5120}$ 展平为 $\tilde{x}^{(t)} \in \mathbb{R}^{20480}$，经过 RMSNorm（$\epsilon\_{\text{norm} } = 10^{-20}$）与 FP32 线性投影矩阵 $W\_{\text{hc} }^{(t)} \in \mathbb{R}^{24 \times 20480}$（将通道拆分为 $4 + 4 + 16 = 24$ 维），并叠加可学习动态缩放系数 $\alpha \in \mathbb{R}^3$（初始化为 $0.01$）与近恒等静态偏置 $b$（初始化使输入选定单路、残差混合近单位阵、回写权重近 $1.0$）：

$$
u^{(t)} = W_{\text{hc} }^{(t)} \, \operatorname{RMSNorm}\bigl(\operatorname{vec}(X^{(t)})\bigr) = \bigl[u_{\text{pre} }^{(t)};\; u_{\text{post} }^{(t)};\; \operatorname{vec}(u_{\text{res} }^{(t)})\bigr] \in \mathbb{R}^{24}.
$$

三组混流系数均在 **FP32** 中生成：

- **输入汇聚权重（非负）**：$w\_{\text{pre} }^{(t)} = \sigma\bigl(\alpha\_{\text{pre} } u\_{\text{pre} }^{(t)} + b\_{\text{pre} }\bigr) + \epsilon\_{\text{hc} } \in \mathbb{R}^{4}$；
- **输出回写权重（范围 $(0, 2)$）**：$w\_{\text{post} }^{(t)} = 2\,\sigma\bigl(\alpha\_{\text{post} } u\_{\text{post} }^{(t)} + b\_{\text{post} }\bigr) \in \mathbb{R}^{4}$；
- **原始残差混流对数矩阵**：$\tilde{M}\_{\text{res} }^{(t)} = \alpha\_{\text{res} } u\_{\text{res} }^{(t)} + b\_{\text{res} } \in \mathbb{R}^{4 \times 4}$。

随后对 $\tilde{M}\_{\text{res} }^{(t)}$ 执行 **20 步 Sinkhorn-Knopp 交替归一化迭代**（$\epsilon\_{\text{hc} } = 10^{-6}$）：先逐行做数值稳定的指数归一化并加 $\epsilon\_{\text{hc} }$ 初始化正矩阵，再交替进行行归一化与列归一化共 20 轮：

$$
M^{(k-\frac{1}{2})}_{ij} = \frac{M^{(k-1)}_{ij} }{\sum_{j'=1}^{4} M^{(k-1)}_{ij'} + \epsilon_{\text{hc} } }, \qquad
M^{(k)}_{ij} = \frac{M^{(k-\frac{1}{2})}_{ij} }{\sum_{i'=1}^{4} M^{(k-\frac{1}{2})}_{i'j} + \epsilon_{\text{hc} } }, \qquad k = 1, \dots, 20.
$$

迭代收敛得到的 $M\_{\text{res} }^{(t)} = M^{(20)} \in \mathcal{B}\_4$ 是严格的**双随机矩阵（Doubly Stochastic Matrix）**：所有元素非负，且每行之和与每列之和均为 1。Birkhoff 多面体 $\mathcal{B}\_4$ 赋予了残差主干三条优美的数学性质：

1. **谱范数与谱半径有界（$\lVert M\_{\text{res} }^{(t)} \rVert\_2 \le 1,\; \rho(M\_{\text{res} }^{(t)}) \le 1$）**：由 Birkhoff–von Neumann 定理，任意双随机矩阵均为置换矩阵的凸组合；每个置换矩阵都是谱范数为 1 的正交阵，故凸组合的谱范数严格不超过 1，彻底杜绝特征能量放大。
2. **乘法封闭性**：任意有限个双随机矩阵的乘积依然是双随机矩阵。因此无论网络堆叠 80 个还是更多子层，复合残差传播算子 $\prod\_\tau M\_{\text{res} }^{(\tau)}$ 始终保持总信号质量守恒，既不爆炸也不坍缩。
3. **非负读写防止相消干涉**：$w\_{\text{pre} }^{(t)} > 0$ 与 $w\_{\text{post} }^{(t)} > 0$ 保证了跨流聚合与写回为良态非负组合，避免了多流之间的破坏性正负抵消。

在原始 mHC 中，每个子层 $t$ 的完整状态更新方程为：

$$
h_{\text{in} }^{(t)} = \bigl(w_{\text{pre} }^{(t)}\bigr)^{\!\top} X^{(t)}, \qquad
y^{(t)} = \mathcal{F}_t\!\bigl(\operatorname{RMSNorm}(h_{\text{in} }^{(t)})\bigr), \qquad
X^{(t+1)} = M_{\text{res} }^{(t)} X^{(t)} + w_{\text{post} }^{(t)} \otimes y^{(t)}.
$$

### 4.3 Single-Pass（Shifted）mHC：半层偏移消除双遍访存与末层折叠头

原始 mHC 在训练稳定性上表现优异，但在推理期暴露出一个刺眼的内存带宽瓶颈：4 路 BF16 残差主干每 token 体积达 $4 \times 5120 \times 2\ \text{B} = \mathbf{40\ \text{KiB} }$。观察原始 mHC 在子层边界处的数据依赖关系：

- 必须先将上一子层输出 $y^{(t-1)}$ 回写并混合出新的四路状态 $X^{(t)}$；
- 接着**第一遍通读全部 40 KiB 的 $X^{(t)}$**，完成 RMSNorm 平方和归约与 $24 \times 20480$ 投影，才能算出当前子层的输入权重 $w\_{\text{pre} }^{(t)}$；
- 算完 $w\_{\text{pre} }^{(t)}$ 后，还必须**第二遍重新读取全部 40 KiB 的 $X^{(t)}$**，才能执行加权汇聚 $h\_{\text{in} }^{(t)} = (w\_{\text{pre} }^{(t)})^\top X^{(t)}$！
- 此外，走完第 39 层 FFN 后，还必须在输出端额外挂载一个独立的末层折叠投影头，才能把 4 路残差折回单路送入 LM Head。

DeepSeek-V4.1-Flash 提出的 **Single-Pass mHC（代码实现中亦称 Shifted mHC）** 用一个极其优雅的算法改动打破了这道串行依赖锁：**将输入汇聚系数 $w\_{\text{pre} }$ 的生效时机整体向后偏移半个子层！**

具体而言，在子层 $t$ 计算出的 $w\_{\text{pre} }^{(t)}$ **不再用于当前子层 $t$**，而是传递给**下一个子层 $t+1$** 使用；当前子层 $t$ 的输入汇聚直接使用上一个子层 $t-1$ 已经预先算好的 $w\_{\text{pre} }^{(t-1)}$：

$$
\begin{aligned}
X^{(t)} &= M_{\text{res} }^{(t-1)} X^{(t-1)} + w_{\text{post} }^{(t-1)} \otimes y^{(t-1)}, \\
h_{\text{in} }^{(t)} &= \bigl(w_{\text{pre} }^{(t-1)}\bigr)^{\!\top} X^{(t)}, \\
\bigl(w_{\text{pre} }^{(t)},\; w_{\text{post} }^{(t)},\; M_{\text{res} }^{(t)}\bigr) &= \operatorname{MixProjSinkhorn}\!\bigl(X^{(t)}\bigr).
\end{aligned}
$$

由于 $w\_{\text{pre} }^{(t-1)}$ 在进入子层 $t$ 之前**已经就绪**，子层 $t$ 在片上逐块流式扫描 $X^{(t-1)}$ 生成 $X^{(t)}$ 的**同一遍（Single Pass）** 中，即可在寄存器内同步完成三件事：(1) 写出更新后的四路残差 $X^{(t)}$，(2) 顺手用已知的 $w\_{\text{pre} }^{(t-1)}$ 累加出本层单路输入 $h\_{\text{in} }^{(t)}$ 及其 RMSNorm 统计量，(3) 同步累加动态投影 $W\_{\text{hc} }^{(t)} \operatorname{vec}(X^{(t)})$ 产出供下个子层使用的 $(w\_{\text{pre} }^{(t)}, w\_{\text{post} }^{(t)}, M\_{\text{res} }^{(t)})$！

首尾边界的处理同样浑然天成：

- **首子层入口（`L0` Attention，$t = 0$）**：将单路词嵌入广播为 4 路初始残差 $X^{(0)}$，并约定恒等独热权重 $w\_{\text{pre} }^{(-1)} = [1, 0, 0, 0]^\top$ 直接选取第 0 路作为 `L0` Attention 输入；
- **末子层出口（`L39` FFN 结束，$t = 79$）**：`L39` FFN 偏移产出的 $w\_{\text{pre} }^{(79)}$ 在主干末端直接作用到最终四路状态 $X^{(80)}$ 上，将其折叠为单路 $h\_{\text{out} } = (w\_{\text{pre} }^{(79)})^\top X^{(80)} \in \mathbb{R}^{5120}$ 送入最终 RMSNorm 与 LM Head——**彻底消除了独立的末层多流折叠头**（在 3 层 DSpark 草稿主干中也复用同一机制）。

![标准残差、原始 mHC 与 Single-Pass Shifted mHC 对比](/assets/posts/deepinfer/01-single-pass-mhc.svg)

> **系统直觉**：Single-Pass mHC 不仅从算法图上削掉了近一半的 4 路残差 HBM 读写流量，还让“上一子层残差回写 + 本子层混流投影/20 步 Sinkhorn + 本子层 RMSNorm + 动态 MXFP8 量化”得以融合为单一持久化核函数，并在 FFN 入口零拷贝直达 MoE 通信缓冲区。

---

## 5. Engram 条件记忆：O(1) 静态知识解耦与上下文门控

### 5.1 正交稀疏范式：条件计算（MoE）与条件记忆（Engram）

MoE 架构的核心思想是**条件计算（Conditional Computation）**：根据输入语义动态路由到极少数专家执行矩阵乘法。但在自然语言与代码中，存在海量的**静态局部模式**——专有名词、API 签名、固定搭配、跨语种短语与事实实体。用深层 MoE 的多层乘加计算去“现场重构”这些确定性的局部知识，本质上是用昂贵的动态算力去模拟一张静态查表。

DeepSeek-V4.1-Flash 在 `L1` 与 `L14` 两层引入了与 MoE 正交的第二条稀疏轴——**Engram（Conditional Memory，条件记忆）**。它在两层中共挂载了约 **196.6B** 参数的静态 N-gram 嵌入表（加上投影共 **196.9B**），却几乎不增加任何计算量：每个 token 仅通过 $O(1)$ 哈希查表提取局部静态记忆，再经轻量的上下文门控精准融合进 4 路 mHC 残差主干中。

### 5.2 Engram 四步核心算法

#### 第一步：词表语义归一化压缩（129,280 → 99,092）

原始 BPE 词表（129,280 个 token）中充斥着大量因大小写、重音符号或前导空白不同而被拆分的语义等价词（例如 `"Apple"`、`" apple"`、`"APPLE"`）。若直接对原始 ID 建 N-gram 哈希表，等价短语会分散到不同桶中，大幅稀释记忆容量并降低长尾泛化能力。

Engram 在词表层面建立了一张确定性的静态折叠映射：逐一解码原始词表（保留特殊控制 token），对合法 UTF-8 文本依次执行六步归一化流水线：

$$
\text{NFKC} \;\longrightarrow\; \text{NFD} \;\longrightarrow\; \text{StripAccents} \;\longrightarrow\; \text{Lowercase} \;\longrightarrow\; \text{连续空白折叠为单空格} \;\longrightarrow\; \text{Strip}.
$$

其中包含两处防御性细节：一是对纯单空格 token 先用私有区哨兵字符保护再恢复，防止 `Strip` 将其折叠为空串；二是对解码后含非法字节替换符（`\ufffd`）的不完整 UTF-8 字节片段跳过归一化、直接保留其原始词表拼写，杜绝不同字节片发生误碰撞。经此压缩，有效词表从 **129,280** 精简至 **`99,092`**（压缩率约 23.3%）。同时，所有越界的多模态图像占位符在运行时统一映为图像哨兵（`-1`），使其不参与文本 N-gram 统计。

#### 第二步：多阶多头全局唯一质数 N-gram 哈希

对于序列中位置 $t$ 的当前压缩词 ID $c\_t$ 及其前序历史窗口 $(c\_t, c\_{t-1}, c\_{t-2}, c\_{t-3})$（最大阶数 $N\_{\max} = 4$，若越过句首或碰到图像哨兵则填充压缩后的 PAD 词 ID），Engram 同时提取 **2-gram、3-gram、4-gram** 三阶局部上下文。

为显著降低哈希冲突概率，每阶 N-gram 配备 **8 个独立哈希头**，单层共计 $3 \times 8 = \mathbf{24}$ 张嵌入子表。其哈希寻址机制具有两重数学保障：

1. **按层独立的奇数 64 位滚动异或哈希**：每层以由层号派生的确定性随机种子（以大素数 10,007 为层号步长）生成 $N\_{\max} = 4$ 个有界奇数 64 位乘子 $(m\_{l,0}, m\_{l,1}, m\_{l,2}, m\_{l,3})$，通过递推异或构造各阶 $n$-gram 哈希指纹（$n \in \lbrace 2, 3, 4 \rbrace$）：

   $$
   \phi_{l, n}(t) = \bigoplus_{s=0}^{n-1} \bigl(c_{t-s} \cdot m_{l, s}\bigr).
   $$

2. **全局互异质数桶长**：以 `16,000,000` 为下界，按 `(层号, N-gram 阶数, 头号)` 顺序依次选取**两层 48 个头全局互不相同的连续质数** $P\_{l, n, h}$ 作为各子表行数，并取模定位桶内行号 $\phi\_{l,n}(t) \bmod P\_{l,n,h}$。

将每层 24 个质数精确求和，即得到两层静态嵌入表的确切规模：

- **`L1` 层**：`384,006,168` 行；
- **`L14` 层**：`384,016,682` 行。

每行嵌入向量维度为 `256`，单 token 查出全部 24 个头后沿通道拼接，得到宽度为 $24 \times 256 = \mathbf{6{,}144}$ 维的静态记忆向量 $e\_t \in \mathbb{R}^{6144}$。两层合计 $768{,}022{,}850 \times 256 \approx \mathbf{196.61\text{B} }$ 参数，在 FP8 存储下原始权重体积约 **183.1 GiB**（外加每 32 维 1 字节 UE8M0 缩放因子约 **5.72 GiB**）。

#### 第三步：上下文感知 RMSNorm 点积门控与 4 路残差注入

静态 N-gram 查表得到的 $e\_t$ 是上下文无关的——同一个短语（如 `"Apple"` 或 `"Java"`）在不同语境下含义迥异，且哈希冲突不可避免。因此，Engram 绝不能直接把 $e\_t$ 盲目加进隐状态，而是引入**面向 4 路 mHC 残差流的上下文感知门控（Context-Aware Gating）**：

1. **融合键值投影**：用单一 FP8 线性投影将 $e\_t \in \mathbb{R}^{6144}$ 映射为 **4 路独立的键向量** $k\_0, k\_1, k\_2, k\_3 \in \mathbb{R}^{5120}$（分别对应 4 路 mHC 流）以及 **1 个共享的值向量** $v \in \mathbb{R}^{5120}$（总输出宽度 $(4 + 1) \times 5120 = 25{,}600$）。
2. **RMSNorm 归一化点积与有符号平方根门控**：在当前层上一子层残差回写完毕、本层注意力输入汇聚尚未执行前的精确时点，取四路残差状态 $x\_c \in \mathbb{R}^{5120}$（$c \in \lbrace 0, 1, 2, 3 \rbrace$），分别用每路可学习 RMSNorm 权重 $w\_c^{(q)}, w\_c^{(k)}$ 归一化后计算缩放相似度，再经**有符号平方根压缩**（以 $\epsilon\_{\text{clamp} } = 10^{-6}$ 防止零点梯度发散）和 Sigmoid 生成标量门控 $g\_c \in (0, 1)$：

   $$
   s_c = \frac{\bigl\langle \operatorname{RMSNorm}_{w_c^{(q)} }(x_c),\; \operatorname{RMSNorm}_{w_c^{(k)} }(k_c) \bigr\rangle}{\sqrt{H} }, \qquad
   g_c = \sigma\!\Bigl(\operatorname{sign}(s_c)\,\sqrt{\max\bigl(|s_c|,\; \epsilon_{\text{clamp} }\bigr)}\Bigr).
   $$

   有符号平方根压缩柔和地拉开了小幅值相关信号在 Sigmoid 零点附近的区分度，同时抑制了极端大点积导致的门控饱和。
3. **残差注入与视觉掩码屏蔽**：当且仅当当前 token 非图像 token 时，将门控调制后的记忆值注入对应残差流（图像 token 强制置零跳过）：

   $$
   x_c' = x_c + \mathbb{I}[\text{non-image}] \cdot g_c \cdot v, \qquad c \in \lbrace 0, 1, 2, 3 \rbrace.
   $$

#### 第四步：为何精准挂载于 `L1` 与 `L14`？

Engram 的落点选择（`L1` 与 `L14`）蕴含着深刻的三重算法-系统协同考量：

- **不在 `L0` 而在 `L1`（尽早卸载 + 上下文消歧）**：`L0` 的纯 SWA 注意力与 MoE 先为每个 token 建立起初步的局部上下文表征，使 `L1` 处的上下文门控得以准确消歧（分辨多义短语并过滤哈希噪声），随即在网络最浅处就把静态词法/实体知识卸离，把后面数十层 MoE 的宝贵容量彻底留给高阶抽象推理。
- **二次挂载在 `L14`（深层语义再检索）**：经过 14 层含 C2 长程稀疏注意力的语义演化，隐状态已掌握篇章级语境，此时二次注入独立的 24 表静态记忆，能以更精准的门控召回实体背景知识。
- **严格留在 Encoder 半区（$< L\_{20}$）与前向入口异步预取**：因为 `L1` 与 `L14` 全部位于 CED 边界层 `L20` 之前，Prefill 阶段对 Decoder 半区的截断完全不会波及 Engram；更妙的是，Engram 查表地址**只依赖原始输入 token ID，完全不依赖任何中间层激活**！这意味着推理系统在进入 `L0` 之前就能立刻算出 `L1` 和 `L14` 的全部查表地址，异步从低成本主机 DRAM 预取 183 GiB 静态权重——`L1` 的拉取隐藏在 `L0` 的整层计算背后，`L14` 的拉取更享有 `L0–L13` 整整 14 层计算做掩体，几乎做到零延迟暴露！

![Engram 条件记忆算法全流程](/assets/posts/deepinfer/01-engram-conditional-memory.svg)

---

## 6. 细粒度 MoE 主干与原生多模态（VL）融合

### 6.1 细粒度路由专家与无辅助损失负载均衡

DeepSeek-V4.1-Flash 在全部 40 个主干层中统一部署细粒度 MoE（无前几层稠密 FFN 特例），每层包含 **384 个路由专家**（每 token 激活 **Top-6**）与 **1 个常驻共享专家**，每个专家均为 SwiGLU 结构，中间维度为 `2,304`。相较于粗粒度专家，384 选 6 的超细粒度拆分提供了高达 $\binom{384}{6} \approx 4.3 \times 10^{12}$ 种专家组合空间，而单层激活 FFN 参数仅相当于 7 个窄专家（约 248M）。

其门控路由与激活函数包含三处针对大规模稳定训练与低精度推理的关键设计：

1. **`sqrtsoftplus` 独立专家评分函数**：输入隐状态 $h \in \mathbb{R}^{5120}$ 经 BF16 路由矩阵 $W\_{\text{gate} } \in \mathbb{R}^{384 \times 5120}$ 产生 FP32 原始路由对数 $r\_i = w\_{g,i}^\top h$，再经 `sqrtsoftplus` 映射为非负亲和度分数：

   $$
   s_i = \sqrt{\operatorname{softplus}(r_i)} = \sqrt{\ln\bigl(1 + e^{r_i}\bigr)}, \qquad i \in \lbrace 1, \dots, 384 \rbrace
   $$

   （数值上对 $r\_i > 20$ 取线性渐近 $\operatorname{softplus}(r\_i) \approx r\_i$ 防溢出）。相比 `softmax`，各专家分数互相独立，避免未入选专家挤占梯度；相比 `sigmoid`（在大正值区迅速饱和于 1 导致头部专家区分度坍塌），$\sqrt{\ln(1+e^r)}$ 在正半轴以亚线性速度 $\sqrt{r}$ 温和增长，既保持头部专家间清晰的相对权重区分，又避免极端 logit 引发单专家垄断。
2. **`noaux_tc` 无辅助损失动态偏置路由**：为防止训练期引入负载均衡辅助损失（Auxiliary Loss）干扰主语言建模目标，模型为每层维护一组不参与梯度反传、动态调节的 FP32 负载均衡校正偏置 $b^{(m)} \in \mathbb{R}^{384}$（$m \in \lbrace \text{text}, \text{image} \rbrace$）。**选路与赋权严格解耦**：选路时叠加偏置挑出 Top-6，计算专家权重时则使用**无偏原始分数**做归一化并乘以路由缩放系数 $\gamma = 1.5$：

   $$
   \mathcal{T} = \operatorname{TopK}_{i \in \lbrace 1,\dots,384 \rbrace}\!\bigl(s_i + b_i^{(m)},\; K = 6\bigr), \qquad
   g_i = \gamma \cdot \frac{s_i}{\sum_{j \in \mathcal{T} } s_j + \epsilon}, \quad i \in \mathcal{T} \quad (\gamma = 1.5,\; \epsilon = 10^{-20}).
   $$

   最终 MoE 层输出为共享专家与 6 个加权路由专家之和：$y\_{\text{MoE} } = \operatorname{FFN}\_{\text{shared} }(h) + \sum\_{i \in \mathcal{T} } g\_i \, \operatorname{FFN}\_i(h)$。
3. **有界 SwiGLU 激活截断（`swiglu_limit = 10.0`）**：在所有专家的 SwiGLU 计算前，对门控分支 $u$ 施加单侧上界截断、对上投影分支 $v$ 施加双侧对称截断（截断阈值 $C = 10.0$）：

   $$
   \operatorname{SwiGLU}_{\text{clamped} }(u, v) = \operatorname{SiLU}\!\bigl(\min(u,\; C)\bigr) \odot \operatorname{clip}(v,\; -C,\; C), \qquad C = 10.0.
   $$

   这一简洁约束彻底封杀了深层 MoE 中间激活极易出现的巨型离群值（Outliers），为第 8 节的 per-32 MXFP8 激活量化与 W4A8 路由专家计算奠定了坚实的数值基础。

### 6.2 原生视觉编码与 3×3 空间压缩

DeepSeek-V4.1-Flash 原生集成视觉-语言（VL）理解能力，视觉前端由三段紧耦合模块构成，全程运行在 BF16 精度下：

1. **32 层高分辨率 ViT**：以 $14 \times 14$ 像素为 Patch 大小将输入图像切分为 RGB Patch，线性嵌入至 `1,024` 维，穿过 **32 层**标准双向（非因果）Transformer Block：每层含 `16` 个注意力头（每头 64 维）、RMSNorm（$\epsilon = 10^{-6}$）与 SwiGLU FFN（隐藏维 `2,816`，即 $\lceil 1024 \times 2.7 \rceil\_{128}$）。位置编码采用 **2D RoPE**（$\theta = 10{,}000$，将 64 维头维均分为行坐标 32 维与列坐标 32 维，支持最大边长 4,096 的动态分辨率网格；单图经下采样后视觉 token 上限为 `1,024`）。
2. **$3 \times 3$ 空间降采样与两层 GELU 投影器**：直接把 ViT 产出的稠密 patch 序列喂入语言主干会造成严重的视觉 token 膨胀。模型采用 $3 \times 3$ 空间邻域**通道拼接降采样（$9\times$ 空间 token 压缩）**，将每 9 个相邻 patch 的 1,024 维特征无损拼为 `9,216` 维（保留完整空间高频信息而非粗糙平均池化），随后经两层 GELU MLP 投影器（$9{,}216 \to 5{,}120 \to 5{,}120$）对齐至语言主干隐空间。
3. **可学习二维结构边界嵌入**：为避免将二维图像网格展平为 1D token 流后丢失长宽比与换行拓扑，词表侧额外配备三个 5,120 维可学习视觉边界嵌入——`<|image_start|>`、`<|image_end|>` 与 `<|image_newline|>`，在图像特征行末与起止处原地回填，让语言主干的 1D 注意力清晰感知图像的二维行边界。

### 6.3 跨模态行为契约：双模态路由偏置与条件记忆隔离

在 DeepSeek-V4.1-Flash 中，图像 token 进入 40 层语言主干后，并非与文本 token 完全无差别地混算，而是通过一条贯穿全网（包括跨越 `L20` CED 截断边界）的逐 token 视觉掩码，严格履行两条**跨模态行为契约**：

1. **MoE 双模态独立路由偏置**：视觉 patch 与文本 token 的激活分布差异显著，若共用同一组负载均衡偏置，图文混批时极易出现某些专家被图像 token 淹没、而文本专家闲置的失衡现象。因此，全网 40 层 MoE 门控都同时持有**文本偏置 $b^{(\text{text} )}$** 与**视觉偏置 $b^{(\text{image} )}$** 两套独立 FP32 向量，按 token 模态精准切换选路偏置。
2. **Engram 视觉隔离**：在 `L1` 与 `L14` 的 Engram 模块中，视觉 token 既被映射为图像哨兵（截断后续文本的 N-gram 历史回溯，防止跨模态错误拼接哈希），又在上下文门控阶段强制屏蔽残差写入（保持 $x\_c' = x\_c$），确保文本静态记忆表绝不污染视觉特征流。

---

## 7. DSpark 投机解码：并行块草稿、低秩 Markov 修正与置信度变长验证

### 7.1 传统自回归 MTP 与定长验证的双重瓶颈

在大规模宽专家并行 Decode 集群上，投机解码的实际有效吞吐等于“单步期望接收 token 数”与“单步总耗时”之比：

$$
\mathrm{TPS}_{\text{eff} }(Q) = \frac{\mathbb{E}\bigl[\text{accepted tokens}(Q)\bigr]}{T_{\text{main} }(Q) + T_{\text{sample} }(N, Q) + T_{\text{draft} }(N)}.
$$

传统的自回归多步预测（MTP）加固定长度验证存在两处硬伤：一方面，自回归起草 $K$ 个草稿 token 必须串行执行 $K$ 轮草稿模型前向与采样，草稿耗时 $T\_{\text{draft} }$ 随 $K$ 线性放大；另一方面，当单卡并发升至 60–96 条请求时，固定验证 5 个草稿会使主模型单步查询总数攀升至 360–576，主模型进入算力与激活带宽爬坡区，此时对接收概率仅 10%–20% 的低置信尾部草稿继续花真金白银的算力去验证，边际收益极低。

DeepSeek-V4.1-Flash 内置了原生投机解码架构 **DSpark（代码实现与后续篇目中亦称 DFlash）**，通过**并行块草稿 + 一阶低秩 Markov 修正 + 置信度驱动的变长验证**三位一体彻底破解上述瓶颈。

### 7.2 三层半自回归并行块草稿

DSpark 在 40 层主干之后挂载 **3 层轻量级草稿解码器（`L40–L42`）**，通过单次前向即可并行预测一个包含 $K = 5$ 个草稿 token 的块：

1. **主模型深层特征注入草稿 SWA 缓存**：主模型在完成 `L37, L38, L39` 最深三层前向时，将每层的 4 路 mHC 残差在 FP32 中取均值折叠为单路 5,120 维特征，三层拼接为 15,360 维后经线性投影与 RMSNorm 压缩回 5,120 维，再一次性投影写入 3 层 DSpark 各自的历史 SWA KV 缓存。草稿层不维护任何长程全局 KV，纯粹以这三层浓缩的高阶语义作为历史条件。
2. **块输入与混合注意力掩码**：已知本轮刚验证通过的最新确定 token $y\_0$（Golden Token），DSpark 构造长度为 $K = 5$ 的并行输入块 $\bigl[y\_0,\; [\text{NOISE}],\; [\text{NOISE}],\; [\text{NOISE}],\; [\text{NOISE}]\bigr]$（噪声占位符 `id = 128,799`），复用主干词嵌入表查出嵌入向量，一次性送入 3 层草稿解码器。
   在每一草稿层内部，注意力采用**纯 SWA 混合可见域**：全部 5 个草稿位置既单向关注最近 128 个由主干深层特征投影出的历史键 $[p\_{\text{acc} } - 127,\; p\_{\text{acc} }]$，又在**当前 5-token 草稿块内部执行全双向注意力** $[p\_{\text{acc} } + 1,\; p\_{\text{acc} } + 5]$，使 5 个草稿槽在 3 层前向中充分交互。
3. **轻量化主干结构**：3 层草稿层沿用与主干一致的 64 头 MLA-SWA 与 Single-Pass Shifted mHC（同样无独立末层折叠头），但将 MoE 规模大幅精简为 **128 个路由专家、每 token 激活 Top-3 + 1 个共享专家**，单次前向仅激活约 **0.95B** 参数。前向结束后，复用主干的共享 LM Head 一次性吐出 5 个草稿位置的并行预归一化隐状态 $h\_1, \dots, h\_5 \in \mathbb{R}^{5120}$ 与基础词表 logits $z\_1, \dots, z\_5 \in \mathbb{R}^{129280}$。

### 7.3 一阶低秩 Markov 修正头（Rank = 256）

纯并行块预测虽然把 5 步起草压缩成了 1 次 Transformer 前向，但存在一个固有缺陷：给定前缀后，基础 logits $z\_1, \dots, z\_5$ 在条件上相互独立——例如遇到多义起头词时，位置 1 与位置 2 可能各自押注不同分支的词片，导致联合接收率大幅滑坡。

DSpark 用极低代价的**一阶低秩 Markov 修正头（秩 $r = 256$）** 补齐相邻草稿之间的显式转移依赖。在一次前向拿到全部 5 个基础 logits 后，模型执行 5 步极轻量的串行采样循环（$i = 1, \dots, 5$，初始前驱 $y\_0$ 为 Golden Token）：用上一步刚采样出的草稿 token $y\_{i-1}$ 查低秩嵌入表 $W\_1 \in \mathbb{R}^{V \times 256}$，再经低秩输出投影 $W\_2 \in \mathbb{R}^{V \times 256}$ 叠加到当前步基础 logits 上，随后采样 $y\_i$：

$$
z_i' = z_i + W_2 \, W_1(y_{i-1}), \qquad W_1 \in \mathbb{R}^{129280 \times 256},\; W_2 \in \mathbb{R}^{129280 \times 256}.
$$

由于秩 $r = 256 \ll H = 5120$，每步修正仅仅是一次 256 维向量乘以词表矩阵的极小计算，**不增加任何 Transformer 层前向或 MoE 通信**，却足以将前驱 token 的强局部语法与子词衔接信息实时注入下一步采样分布中（同时草稿采样与主干验证在 RNG 空间按起点与步号二维分离，确保被拒位置跨轮重采样时严格统计独立）。

### 7.4 置信度预测头与边际收益最优的变长验证

在 Markov 修正循环的每一步 $i$ 中，取得前驱低秩嵌入 $W\_1(y\_{i-1})$ 后，DSpark 立即调用 **Confidence Head**（一个无偏置的 $(5120 + 256) \to 1$ 线性预测头），直接消费**归一化之前的草稿隐状态 $h\_i$**（保留幅值所蕴含的不确定度信息）与前驱嵌入 $W\_1(y\_{i-1})$，结合分步校准温度 $T\_i$ 与 $[-60, 60]$ 数值钳位，预测该步草稿将被主模型接受的条件概率 $p\_i$：

$$
p_i = \sigma\!\left(\operatorname{clip}\!\left(\frac{\langle h_i,\, w_h \rangle + \langle W_1(y_{i-1}),\, w_m \rangle}{T_i},\; -60,\; 60\right)\right).
$$

按照投机解码的串行拒绝采样语义，请求 $r$ 的第 $k$ 个草稿（$1 \le k \le K$）只有在前面 $1, \dots, k-1$ 全部通过验证时才能贡献有效输出。因此，验证槽位 $(r, k)$ 带来的**边际期望接收 token 收益**恰好等于其前缀累乘概率：

$$
P_{r, k} = \prod_{i=1}^{k} p_{r, i}, \qquad 1 \le k \le K.
$$

这一形式化引出一个极其优美的**前缀单调性定理**：因为 $p\_{r,i} \in [0, 1]$，每条请求上天然满足 $P\_{r,1} \ge P\_{r,2} \ge \dots \ge P\_{r,K}$。因此，对于任意批次的 $N$ 条请求与任意总验证查询预算 $Q \in [N,\; N(1 + K)]$（每条请求固定保留 1 个待验 Golden Token），只需把全部 $N \cdot K$ 个候选槽位按 $P\_{r,k}$ 全局降序排序并选取前 $Q - N$ 个，**所选集合在每条请求上自动构成合法的连续前缀，且严格达到预算 $Q$ 下的全局最大期望接收数**：

$$
\mathbb{E}\bigl[\text{accepted}(Q)\bigr] = N + \sum_{m=1}^{Q - N} P_{(m)}, \qquad
Q^{\star} = \arg\max_{Q} \frac{\mathbb{E}\bigl[\text{accepted}(Q)\bigr]}{\hat{T}_{\text{step} }(Q)}.
$$

结合硬件实测步时曲线 $\hat{T}\_{\text{step} }(Q)$ 动态求解最优总预算 $Q^{\star}$，推理系统就能为高置信请求保留完整 5 步验证、而果断砍掉低置信请求的尾部草稿。在生产级 EP64/DP64 基准（Open-PerfectBlend）上，置信度驱动的变长验证将平均每步验证草稿长度削减了 **约 30%**（从定长 5.00 降至 3.24–4.44，60 并发工作点为 3.58），而平均接收长度几乎纹丝不动（3.30 → 3.21），在 60–96 高并发区间直接兑现 **+5.4% 至 +11.0%** 的端到端吞吐净增益。

![DSpark 并行块草稿、低秩 Markov 修正与置信度变长验证](/assets/posts/deepinfer/01-dspark-speculative-decoding.svg)

---

## 8. 全栈低精度量化图谱

DeepSeek-V4.1-Flash 并没有对全网粗暴施加统一的位宽量化，而是严格遵循**“按访存/算力瓶颈分配压缩杠杆，按数值敏感度守卫精度堡垒”**的原则，在权重、激活与三类 KV 缓存上构建了一套精密的三层混合精度图谱（FP4 + MXFP8 + BF16/FP32）。

### 8.1 三大精准落点：外科手术式 FP4

4-bit 量化（`e2m1`）具有极致的显存与带宽压缩比，但动态范围窄、对异常值极为敏感。V4.1-Flash 仅在**显存占用最大或带宽瓶颈最剧烈的三处位置**精准部署 FP4，并因地制宜定制了两种不同的分组缩放粒度：

1. **Main Sparse KV Cache（FP4 `e2m1` + per-16 `e4m3` 缩放 → 288 B/token）**：长程全局 KV 直接决定 1M 上下文的 HBM 与分布式存储体量。采用类 NVFP4 的细粒度 per-16 块缩放配合高精度 `e4m3` 浮点缩放因子（无全局二次缩放），相比 BF16 压缩 4 倍，同时用更细的分组尺度牢牢守住百万上下文远程召回的注意力保真度。
2. **Indexer Q/K 与 Index-K Cache（MXFP4 `e2m1` + per-32 `ue8m0` 缩放 → 68 B/token）**：稀疏索引器的职责是粗筛 Top-512 候选集合，且其 `ReLU` 非负加权打分机制对量化噪声高度宽容。采用标准 MXFP4（每 32 通道共享 1 字节 2 的幂次 `ue8m0` 指数缩放），在 1M 全序列扫描与 2,048 候选块级联中极大降低显存带宽与硬件 Tensor Core 计算成本。
3. **MoE 路由专家权重（MXFP4 `e2m1` + per-32 `ue8m0` 缩放 → W4A8 计算）**：全网 40 层 384 个路由专家（543.6B）加 DSpark 3 层 128 个路由专家（13.6B）合计约 **557.2B** 参数，是静态权重显存和 Decode 权重加载带宽的绝对大头。将路由专家的门控/上投影与下投影权重离线量化为 MXFP4，运行时与动态 MXFP8 激活执行 **W4A8（FP8 × FP4）** 混合精度矩阵乘，在不牺牲激活精度的前提下将专家权重体积与访存腰斩。

### 8.2 算力主力：全链路 MXFP8（per-32 UE8M0）

对于既要求高算力吞吐、又对精度比稀疏检索更敏感的密集投影与局部状态，全网统一以 **MXFP8（`e4m3` 数据 + `ue8m0` 缩放）** 作为主力格式：

- **权重按 `[32, 32]` 块级缩放、激活按 `1 × 32` 行级动态缩放**：覆盖全部注意力低秩投影（$W\_Q^A, W\_Q^B, W\_{KV}^A, W\_V, W\_O$ 及索引器 $q\_B$）、MoE 常驻共享专家以及 Engram 的融合键值投影；
- **Engram 196.6B 静态嵌入表**：权重以 `e4m3` 配合每行 `1 × 32` 的 `ue8m0` 缩放存储，原始表体量压至约 183.1 GiB，极小的 5.72 GiB 缩放因子可常驻显存/高速互联域；
- **SWA 局部滑窗 KV Cache（528 B/token）**：相比远程 FP4 主 KV，近程 128-token 窗口采用 MXFP8（512 B 数据 + 16 B 缩放）保存，既保护局部高精度句法特征，又因为窗口长度为常数 128 而不会带来随上下文增长的存储压力。

### 8.3 数值堡垒：BF16 与 FP32 的关键守卫

凡是涉及**跨层残差累积、概率归一化敏感节点、跨 80 子层递推几何约束、路由门控决策以及视觉编码特征提取**的模块，虽然参数量占比微乎其微，却直接决定整网的收敛稳定性与精度底线，因此坚决保留在 BF16 与 FP32：

| 精度层级 | 核心组件 / 张量 | 缩放格式与粒度 | 设计动机与瓶颈定位 |
| --- | --- | --- | --- |
| **FP4（高精缩放）** | Main Sparse KV Cache（512 维） | per-16 `e4m3`（288 B/tok） | 压低 1M 长上下文全局 KV 存储与带宽，同时保住长程注意力精度 |
| **MXFP4** | Indexer Q / K 与 Index-K Cache（128 维） | per-32 `ue8m0`（68 B/tok） | 匹配 `ReLU` 非负加权检索的高容错性，最大化长序列索引吞吐 |
| **W4A8（MXFP4×MXFP8）** | MoE 全部路由专家权重（约 557B） | 权重/激活均 per-32 `ue8m0` | 减半超大 MoE 权重显存占用与 Decode 阶段权重读取流量 |
| **MXFP8** | 注意力投影、共享专家、Engram 表/投影、SWA KV（528 B/tok） | 权重 `[32, 32]` / 激活与嵌入 `1×32` `ue8m0` | 算力受限 GEMM 与局部高精度滑窗的黄金平衡点 |
| **BF16** | 词嵌入、LM Head、MoE 路由门控矩阵、C2 压缩投影 $W\_A$/$W\_{\text{gate} }$、Indexer 键投影与头权重投影、32 层 ViT 与投影器、4 路 mHC 残差主干、DSpark Markov 头与 Confidence Head | 无量化 | 保护词表空间、压缩门控、路由决策、视觉特征与跨层残差主干免受低位宽截断 |
| **FP32** | mHC 全套混流参数与 20 步 Sinkhorn 迭代、C2 逐通道 Softmax、MoE 文本/视觉双偏置、Per-Head Attention Sink、Confidence Head 点积与累乘概率 | 无量化（高精度累加） | 守卫 80 子层双随机流形约束、Softmax 归约、无偏选路与投机概率校准的数值精度 |

---

## 9. 总结与系列阅读导览

纵观 DeepSeek-V4.1-Flash 的完整架构，其惊人的推理性价比并非某一项孤立技巧的功劳，而是一张严丝合缝的算法-系统协同网络：CED 编解码切分叠加 SWA Bounded Replay 将百万上下文 Prefill 算力近乎减半；CSA2 的三杠杆压缩与双 FP4 格式把全局 KV Cache 压缩 46 倍至 890 Bytes/token，并把 Decoder 重索引锁死在 $O(1)$ 常数复杂度；Single-Pass mHC 兼得四流残差表达力与单遍内存访问；Engram 将近 200B 静态知识解耦到 $O(1)$ 异步预取查表中；384 选 6 的 W4A8 细粒度 MoE 配合原生双模态契约支撑高容量低激活；DSpark 则以单次并行块起草、秩 256 Markov 修正与置信度变长验证打破了高并发解码的串行上限。

正是这套面向硬件物理边界深度共设的模型架构，使得开源推理框架 **DeepInfer** 得以在多厂商商用加速器（NVIDIA SM100 GPU 与华为昇腾 950DT NPU）上，以 E/P/D 分离部署（普通 8 卡机做 Prefill、64–128 卡超节点做 Wide-EP Decode、独立 3FS 集群提供 72 小时至 7 天长周期前缀缓存）支撑起单集群日均 **155 万亿（155T）tokens/day** 的生产级吞吐基线。

模型算法打开了理论上限，而将每一项理论红利真正兑现为线上零气泡吞吐与逐位确定性输出，则需要极其硬核的推理系统工程。下表梳理了本文每一项模型架构创新所释放的系统红利、引入的工程挑战，以及它们在后续五篇 DeepInfer 源码解析中的落地位置：

| 模型架构创新（本文） | 释放的系统红利 | 引入的新工程挑战 | 对应 DeepInfer 源码解析篇目 |
| --- | --- | --- | --- |
| **CED + SWA Bounded Replay** | Prefill 算力近乎减半；72h–7d Block KV 与易失 SWA 状态解耦 | `L20` 边界全量写 KV 与紧凑算 Query 协同；双池缓存对齐与 128-token 环形重排 | [源码解析 02：Sparse MLA、C2 压缩与 YOCO 双层缓存](https://miyaal.github.io/blog/2026/12/08/deepinfer-02-sparse-mla-yoco-cache/) |
| **MLA + CSA2（C2 + 三模式 + 层级索引）** | 全局 KV 仅 890 B/tok（46× 压缩）；Decoder 重索引 $O(1)$ | C2 跨 Chunk/Decode 奇数边界状态机；FP4 索引核与候选块级联调度；双路融合 FlashMLA | [源码解析 02：Sparse MLA、C2 压缩与 YOCO 双层缓存](https://miyaal.github.io/blog/2026/12/08/deepinfer-02-sparse-mla-yoco-cache/) |
| **DSpark 并行草稿 + Markov + Confidence Head** | 1 次前向出 5 草稿；高并发削减 ~30% 验证算力，吞吐提升 +5%–11% | 验证前写草稿缓存覆写安全；异步调度下 GPU 端零同步实时变长排程与无偏预算锁定 | [源码解析 03：DSpark / DFlash 并行投机解码与变长验证](https://miyaal.github.io/blog/2026/12/08/deepinfer-03-dflash-varlen-specdec/) |
| **Single-Pass mHC + 高并发图回放与确定性需求** | 消除四路残差双遍读写，省去末层折叠头 | 跨子层大核融合直写通信缓冲；Prefill/Decode 统一零开销异步调度、三层共享池图捕获与 Batch-Invariant 采样 | [源码解析 04：零开销调度、三层图捕获与确定性采样](https://miyaal.github.io/blog/2026/12/08/deepinfer-04-zos-graphs-determinism/) |
| **384 选 6 细粒度 W4A8 MoE + 196B Engram 静态记忆** | 超低激活计算 + 近 200B 静态知识 $O(1)$ 查表 | 超节点 Wide-EP64–128 融合计算通信（Mega-MoE）、在线热专家动态重排（EPLB）、Engram 主机内存单边 RDMA 预取与 Mirror-CP | [源码解析 05：Wide-EP、Mega-MoE、在线 EPLB 与 Mirror-CP](https://miyaal.github.io/blog/2026/12/08/deepinfer-05-wide-ep-mega-moe-eplb/) |
| **FP4 / MXFP8 / BF16 全栈低精度 + 原生 32L ViT** | 精准压榨每一代芯片张量算力与带宽极限 | SM100 GPU 与昇腾 950DT NPU 双平台统一抽象、TileLang 跨平台自定义算子栈与全链路 Profiling 观测 | [源码解析 06：多硬件抽象、TileLang 算子生态与 Profiling 体系](https://miyaal.github.io/blog/2026/12/08/deepinfer-06-multi-hardware-tilelang-profiling/) |

### 全系列篇目索引

1. [DeepInfer 源码解析 01：DeepSeek-V4.1-Flash 模型架构与核心算法全景](https://miyaal.github.io/blog/2026/12/08/deepinfer-01-overview-codesign/)（本文）
2. [DeepInfer 源码解析 02：Sparse MLA、C2 压缩与 YOCO 双层缓存](https://miyaal.github.io/blog/2026/12/08/deepinfer-02-sparse-mla-yoco-cache/)
3. [DeepInfer 源码解析 03：DSpark / DFlash 并行投机解码与变长验证](https://miyaal.github.io/blog/2026/12/08/deepinfer-03-dflash-varlen-specdec/)
4. [DeepInfer 源码解析 04：零开销调度、三层图捕获与确定性采样](https://miyaal.github.io/blog/2026/12/08/deepinfer-04-zos-graphs-determinism/)
5. [DeepInfer 源码解析 05：Wide-EP、Mega-MoE、在线 EPLB 与 Mirror-CP](https://miyaal.github.io/blog/2026/12/08/deepinfer-05-wide-ep-mega-moe-eplb/)
6. [DeepInfer 源码解析 06：多硬件抽象、TileLang 算子生态与 Profiling 体系](https://miyaal.github.io/blog/2026/12/08/deepinfer-06-multi-hardware-tilelang-profiling/)
