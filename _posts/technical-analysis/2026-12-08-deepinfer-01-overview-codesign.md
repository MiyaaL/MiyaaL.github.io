---
title: "DeepInfer 源码解析 01：架构全景与 DeepSeek-V4.1-Flash 算法-系统协同"
date: 2026-12-08 12:00:00 +0800
description: "基于 deepinfer（commit 68f0edb）源码，剖析 DeepSeek-V4.1-Flash 的 40+3 层共享拓扑、mHC、Engram 条件记忆、全栈低精度与多模态流水线的算法-系统协同设计。"
tags: [LLM, Inference, DeepInfer]
math: true
mermaid: true
---

大模型在线服务的成本边界，从来不是单靠推理框架压榨出来的，而是模型结构与系统硬件在第一性原理上共同收敛的结果。开源仓库 `deepseek-ai/deepinfer`（本文基线为 `main` 分支 commit `68f0edb`）承载了 DeepSeek-V4.1-Flash 的大规模生产推理引擎。顺着它的模型定义、算子融合与并行原语往下读，会发现 V4.1-Flash 几乎每一个核心结构创新——跨层 KV/索引共享、YOCO 编解码切分、Shifted mHC 四路残差主干、主机内存卸载的 Engram 条件记忆、W4A8/FP4 全栈低精度，以及解耦的多模态视觉链路——都精准对应着超节点集群中的显存带宽、互联流量或存储成本瓶颈。

本文作为 DeepInfer 六篇源码解析系列的开篇，先从生产部署约束与开源边界出发，完整梳理 DeepSeek-V4.1-Flash 的 40+3 层模型拓扑，再深入拆解 mHC、Engram、低精度图谱与 Vision-Language 流水线在 `deepinfer` 中的工程落地。后续五篇将分别展开注意力与 KV 压缩、DSpark 投机解码、零开销调度与确定性执行、Wide-EP / Mega-MoE 与多硬件抽象生态。

<!--more-->

## 1. 生产约束与 DeepInfer 的架构边界

在阅读任何一行模型代码之前，必须先看清这套系统为之设计的物理与经济约束。根据 `doc/inference_deployment_qa.md` 与 `README.md`，DeepSeek-V4.1-Flash 推理系统从立项起围绕三个硬目标构建：

1. **多厂商加速器原生支持**：同一套框架同时跑在 NVIDIA SM100 GPU 与华为 Ascend 950DT NPU（aarch64 主机）上，分别基于 CUDA 13.2+ 与 CANN 9.3 发挥各自硬件上限。
2. **基于通用商用硬件组织 E/P/D 分离部署**：Vision Encoder（VE）使用廉价单卡实例；Prefill 使用普通 8 卡机器，取显存可容纳的最小并行度（EP2–8 / DP2–8），以兼顾专家与数据并行负载均衡并压低 NVLink 流量；Decode 使用 64–128 卡超节点，在单个 scale-up 域内拉满 Wide-EP（EP64–128 / DP64–128），通过增大每专家有效 batch size 将 MoE 从显存带宽受限推向算力受限。生产中 P 与 D 的卡数比约 1:1，因此最小高效部署单元为 64 卡 Prefill + 64 卡 Decode。
3. **72 小时以上的长周期 KV Cache 留存**：依托独立 3FS 分布式存储集群（约 100 PiB SSD，按逻辑容量约 14.4 TB/GPU，采用 10+2 纠删码，读路径并发访问 11 个存储节点并取最先返回的 10 份解码），为 Agent 流量提供 3 天（跨周末复用）、为 Chatbot 流量提供 7 天的 prefix cache 留存；而体量极小的 SWA 状态缓存（每序列 `state_size_to_disk` = $20 \times 134 \times 528\ \text{B} = 1{,}415{,}040\ \text{B}$）则常驻本地主机内存，跨机命中时通过 400G VLAN 拉取。

在这套体系支撑下，单集群日均服务量达到 **155 万亿（155T）tokens/day**；按谷时定价折算，单卡每小时营收分别达到 **47.5 美元**（SM100）与 **17.6 美元**（950DT-PC16 UBL128）。至于并行策略取舍，线上默认不开启 TP（通信开销高）和 CP（实测端到端比 DP 慢至多 5%，且可能劣化 EP 负载均衡，V4.1 本身在全 cache miss 下的尾延迟已足够低），不过引擎内部完整保留了 Mirror-CP 实现供极端长上下文场景使用。

需要明确的是，本次开源的 `deepinfer` 聚焦于离线/引擎核心层，与内部完整线上服务之间存在清晰边界：

| 层次 | 开源范围（DeepInfer `68f0edb` + `deepseek-recipe`） | 未包含的内部设施 |
| --- | --- | --- |
| 引擎与算子 | 模型前向、FlashMLA / DeepGEMM / DeepEP / TileKernels / DeepSelect 与自定义 TileLang 算子（内部 FlashMLA 多一项手写 SASS 优化，Decode 核快 5%–10%，端到端差距不超过 5%） | 部分内部实验版算子与更迭中的内部草稿模型 |
| 调度与执行 | 异步零开销调度（ZOS）、三层图捕获、DSpark 变长验证、YOCO SWA Bounded Replay、Batch-Invariant 推理、定点数确定性采样、结构化输出、DP / Mirror-CP / Wide-EP + EPLB | — |
| 集群与存储 | 引擎侧 E/P/D 分离所需的大部分原语；配套开源 `deepseek-recipe`（Rust 多协议 API 编解码与流式解析） | 独立 3FS `kvcache-store` 服务、跨机集群级 E/P/D 调度控制面、全局 Prefill / Decode / VE Load Balancer |

为了兼顾深度与全局视野，本系列按如下六篇递进展开：

| 篇目 | 主题与链接 | 核心剖析对象 |
| --- | --- | --- |
| 源码解析 01 | [架构全景与 DeepSeek-V4.1-Flash 算法-系统协同](/blog/2026/12/08/deepinfer-01-overview-codesign/)（本文） | 生产边界、40+3 层共享拓扑、mHC、Engram、低精度图谱、VL 流水线 |
| 源码解析 02 | [Sparse MLA、C2 压缩与 YOCO 双层缓存](/blog/2026/12/08/deepinfer-02-sparse-mla-yoco-cache/) | 两阶段稀疏索引、C2 边界状态机、YOCO Prefill 截断与 KV 缓存布局 |
| 源码解析 03 | [DSpark / DFlash 并行投机解码与变长验证](/blog/2026/12/08/deepinfer-03-dflash-varlen-specdec/) | 3 层块扩散草稿、Markov 头、Confidence Head 与 GPU 动态预算重排 |
| 源码解析 04 | [零开销调度、三层图捕获与确定性采样](/blog/2026/12/08/deepinfer-04-zos-graphs-determinism/) | ZOS 流水线重叠、主模型/采样/DFlash CUDA Graph、Batch-Invariant 保证 |
| 源码解析 05 | [Wide-EP、Mega-MoE、在线 EPLB 与 Mirror-CP](/blog/2026/12/08/deepinfer-05-wide-ep-mega-moe-eplb/) | `SymmBuffer` 融合路由计算通信、UDMA/NVLink 在线专家重排、CP 镜像切分 |
| 源码解析 06 | [多硬件抽象、TileLang 算子生态与 Profiling 体系](/blog/2026/12/08/deepinfer-06-multi-hardware-tilelang-profiling/) | SM100 与 Ascend 950DT 统一平台层、TileLang 算子栈与性能观测工具链 |

## 2. DeepSeek-V4.1-Flash 层拓扑与跨层共享机制

从 `DeepSeek-V4.1-Flash-1017/config.json` 与 `deepinfer/hugging_face/config.py` 可以精确还原模型的全部静态维度：词表大小 `129,280`，隐藏维度 $H = 5120$，最大上下文 `1,048,576`（基于 65,536 原生长度做 16 倍 YaRN 扩展，`mscale=False`）；注意力为 64 个头、单共享 KV 头（`head_dim=512`，其中 `qk_rope_head_dim=64`，从而内部 `kv_lora_rank=448`），配有 `q_lora_rank=1280`、`o_lora_rank=1024`（`o_groups=8`）与 `sliding_window=128`；MoE 主干每层含 `384` 个路由专家（Top-6 激活，`moe_intermediate_size=2304`，`sqrtsoftplus` 评分 + `noaux_tc` 路由、`routed_scaling_factor=1.5`、`swiglu_limit=10.0`）加 `1` 个共享专家。

### 2.1 40+3 层的四段异构拓扑

`config.py` 中的 `_build_attn_module_list` 将 40 个主干层、1 个 `MainPredictHeadHC` 占位项（`None`）和 3 个 DFlash 草稿层统一排布；`_n_prefill_layer` 则以 `compress_ratios` 中第一个取值等于 `1` 的层号作为编解码分界点（$N_{\text{prefill} } = 20$）。整网在逻辑上清晰地划分为四个区段：

| 层范围 | 角色 | `compress_ratio` | 注意力与缓存形态 | KV / Index-K 源层 | Index-TopK 源层 | 特殊模块与挂载点 |
| --- | --- | --- | --- | --- | --- | --- |
| `L0–L1` | Encoder 起始层 | `0` | 纯 SWA（窗宽 128，`sparse_stage=0`） | 各自独立 | 无 | `L1` 挂载第 1 组 Engram |
| `L2–L19` | Encoder 主体（18 层） | `2`（C2） | SWA + C2 压缩 Sparse MLA（`index_topk=512`） | `2, 8, 14`（每 6 层一组） | `2, 8, 14` | `L14` 挂载第 2 组 Engram |
| `L20–L39` | YOCO Consumer（20 层） | `1`（C1） | SWA + C1 Sparse MLA（`index_topk=512`） | `20`（20 层全共享） | `20, 24, 28, 32, 36`（每 4 层重算） | `L20` 为候选块源层（2048×8 块）；`L37–L39` 抽取 DFlash 特征 |
| `L40–L42`（运行时层号） | DFlash 草稿（3 层） | `0` | 纯 SWA（窗宽 128），独立缓存 | 各自独立 | 无 | 精简 MoE（128 路由专家 Top-3 + 1 共享专家）、`MarkovGPTHead`（秩 256）、`ConfidenceHead` |

下面用数据流图串联起从输入 Embedding 到 DFlash 输出的完整拓扑，以及关键跨层信息的流向：

```mermaid
flowchart TD
    In["Token IDs + Raw RGB Images"] --> Emb["MultimodalEmbedding / ViT + MlpProjector"]
    In -.->|"DeepseekModel.forward 入口异步发射"| EngFetch["EngramRuntime.fetch (主机内存单边 RDMA 预取)"]
    Emb --> Expand["expand_to_mhc: 4 路残差主干 (n, 4, 5120)"]
    Expand --> L01["L0-L1: 纯 SWA (窗宽 128)"]
    EngFetch -.->|"L1 hook"| L01
    L01 --> Enc["L2-L19 (Encoder, C2 压缩): KV/Index-K/TopK 源 = L2, L8, L14"]
    EngFetch -.->|"L14 hook"| Enc
    Enc --> Bound["L20 YOCO 截断边界 (compact_yoco_boundary)"]
    Bound -->|"full_hidden 仅更新 L20 主 KV/Index-K"| L20KV["L20 全局主 KV + Index-K + 2048x8 候选块源"]
    Bound -->|"compact 尾部序列继续前向"| Cons["L20-L39 (YOCO Consumer, C1): TopK 源 = L20/24/28/32/36"]
    L20KV -.->|"跨 20 层共享主 KV / Index-K / 候选块"| Cons
    Cons -->|"L37-L39 提取注意力输入特征"| DFlash["DFlash L40-L42 (3 层 SWA + 128E Top-3 MoE)"]
    Cons --> FinalMix["Shifted mHC 末层 pre_layer_mix + output_norm + LM Head"]
```

这种拓扑背后是极致的存储与算力压缩：全网 40 个主干层中，真正持有压缩 KV 投影 `PackedWkv` 并持久化主 KV 缓存（`ca_cache`）的只有 **4 个 KV 源层（L2、L8、L14、L20）**，后 20 层全部复用 L20 的单份主 KV；而承担稀疏索引计算的 `MQAIndexer` 只在 **8 个索引源层（L2、L8、L14、L20、L24、L28、L32、L36）** 实例化（见 `v4_modules/builder.py` 的 `V41Builder._build_block` 与 `_attach_shared_index_k`）。更进一步，L20 还是 `candidate_source_layer_id`，在 `candidate_block_size=8` 的块粒度上以 `max` 归约筛出 `candidate_topk_blocks=2048` 个候选块（覆盖 $2048 \times 8 = 16{,}384$ 个候选 token，远大于最终 `index_topk=512`），后续消费者中的四个索引源层（L24/28/32/36）只需在这 2048 个候选块内打分选 Top-512，无需反复扫描百万级全上下文。

### 2.2 `SharedLayerTopology` 的区段细化链与不变量

`deepinfer/model_executor/models/v4_modules/cross_layer.py` 中的 `SharedLayerTopology` 在 `DeepseekForCausalLM.__init__` 与 `V41Builder.build_model` 阶段各构造一次，将配置归一化为覆盖全部 `main + NextN` 层的三个映射数组：`layer_kv_map`、`layer_index_k_map` 与 `layer_index_module_map`（MTP 层自指，不参与共享）。

为了在构造期 fail-fast 地消除所有跨层语义歧义，`_validate` 强制要求三张映射都必须是**连续区段式（contiguous segments）**——即每个消费者指向其前方最近的源层，且区段划分满足严格的嵌套细化链：

$$
\text{index-topk} \subseteq \text{index-K} \subseteq \text{KV}
$$

在代码（`_validate_map_refines`）中，这一关系表述为对任意层 $l$ 均有 $\text{coarse}[\text{fine}[l]] = \text{coarse}[l]$；等价到源层集合，则要求粗区段起点必然是细区段起点：

$$
S_{\text{KV} } \subseteq S_{\text{index-K} } \subseteq S_{\text{index-topk} }
$$

在 V4.1-Flash 中，具体对应 $\lbrace 2, 8, 14, 20 \rbrace \subseteq \lbrace 2, 8, 14, 20 \rbrace \subseteq \lbrace 2, 8, 14, 20, 24, 28, 32, 36 \rbrace$。其物理原因非常直接：Index-TopK 消费者直接读取源层的索引结果，该结果对应于 Index-K 源层的 `ica_cache`；而 `ica_cache` 又由 `k_proj` 投影自 KV 源层的压缩 KV（`pre_rope_kv`），因此任何一跳都不能跨越更粗一级的区段边界。此外，`_validate` 还强制约束 `layer_kv_map[n_prefill_layer] == n_prefill_layer`，禁止 KV 共享跨越 L20 的 YOCO 截断边界，并校验候选块消费者与源层拥有相同的 `kv_compress_ratio` 且候选容量不小于 `index_topk`。

### 2.3 `CrossLayerRuntime` 的六类单槽跨层值

正因为 `SharedLayerTopology` 保证了区段连续性且层循环按 `layer_id` 严格递增执行，每次 `DeepseekModel.forward` 创建的 `CrossLayerRuntime`（`cross_layer.py:230-280`）完全不需要用字典按层号索引历史中间张量，所有跨层状态均采用**单槽（single-slot）原地覆写**，消费者恒定消费前方最近源层写入的值。其核心承载六类跨层数据：

1. `shared_hidden`：YOCO 首个消费者层的 `attn-norm` BF16 hidden，供后续需要共享 hidden 的消费者层使用。
2. `pre_rope_kv`：最近 KV 源层在施加 RoPE 之前的压缩 KV，供同区段内的 Index-K 源层做 `k_proj` 消费（Index-K 消费者直接复用源层缓存，不读此槽）。
3. `topk_indices`（配套 `prefill_kv_index: PrefillKVIndexCache`）：最近索引源层选出的 Top-K 下标以及 Prefill 期拼接好的 SWA+Main 索引视图。
4. `block_candidate_idxs`（配套 `candidate_mqa_lens` 与 `candidate_mqa_schedule_metadata`）：候选块源层（L20）选出的 `[num_tok, 2048]` 候选块下标及其组内复用的 DeepGEMM 稀疏 MQA 调度元数据。
5. `loaded_prefill_kv`（及 `loaded_prefill_kv_main_offset`）：Prefill 期 KV 源层从分页 `ca_cache` 解压出的临时 KV 张量，同区段共享 KV 的消费者直接复用该缓冲，只覆写其中极短的 SWA 片段，避免重复解压 Main KV。
6. `loaded_prefill_index_kv`：Prefill 期 Index-K 源层加载好的索引 KV 及 scale 对，同 Index-K 区段内的多个索引源层（如 L24/28/32/36）直接复用并重算各自的 MQA logits。

源码中还有一处值得注意的细节：在 V4.1-Flash 的默认配置下（`yoco_swa_share_hidden=False`，且消费者半区只有 L20 这唯一一个 KV 源层），`yoco.py` 中的 `yoco_shared_hidden_required()` 返回 `False`，因此常规路径无需跨层长期滞留 `shared_hidden`。而开启 `DEEPINFER_YOCO_PREFILL_TRUNCATION_MODE=compact` 后，`DeepseekModel.forward` 在进入 L20 前将完整 `input_metadata` 暂存到 `cross_layer_runtime.consumer_full_metadata` 并把主路径切换为 `get_consumer_view()`；L20 内部再调用 `compact_yoco_boundary`（`decoder_layer.py:134-142`）将完整未截断的 L20 `attn-norm` 隐藏态存入 `consumer_full_hidden`，专供全序列主 KV / Index-K 写库，而 L20–L39 的其余计算仅在截断后的末尾紧凑窗口上执行，几乎将 Prefill 阶段的后端计算量减半。关于 C2 压缩与 YOCO Bounded Replay 的细节，将在 [第二篇](/blog/2026/12/08/deepinfer-02-sparse-mla-yoco-cache/) 展开。

## 3. mHC 的推理期重构：Shifted HC、延迟回写与 Mega-MHC 融合

Manifold-Constrained Hyper-Connections（mHC）将传统单路残差流扩展为 `hc_mult = 4` 路并行残差主干（形状 `[n, 4, 5120]`），在训练期带来更强的跨深度特征混合能力，但在推理期引入了一个尖锐的系统挑战：4 路 BF16 主干每 token 占 `40 KiB`，如果每层 Attention 和 FFN 前后都各自执行一次独立的混流读写与归一化，全网 80 个子层将产生海量非矩阵乘（memory-bound）的 HBM 往返。DeepInfer 在 `v4_modules/hc.py`、`hc_blocks.py`、`hc_lazy.py`、`mhc_modeling.py` 与 `mhc_ops.py` 中，通过三层协同设计把这部分开销几乎压平。

### 3.1 四路残差主干与 20 步 Sinkhorn 双随机投影

在 `DeepseekDecoderLayer` 首个子层（L0 Attention）入口，嵌入输出经 `expand_to_mhc` 扩展为四路主干 $X^{(0)} \in \mathbb{R}^{n \times 4 \times H}$。随后每个子层 $t$（Attention 或 FFN）都持有一组 FP32 动态混流参数（`hc_blocks.py`）：

- 投影权重 `fn`：形状 $[(2 + m)m, mH] = [24, 20480]$（HF 权重已将 `hc_norm` 权重折叠进列中，故推理时 `norm_weight=None`）；
- 动态缩放系数 `scale`：形状 `(3,)`，初始化为 `0.01`，分别缩放 pre / post / res 三段动态分量；
- 静态偏置 `base`：形状 `(24,)`，由 `pre=3.0`、`post=0.0`、`res=3.0` 构造。

推理时先通过 split-K TF32 矩阵乘（`deep_gemm.tf32_hc_prenorm_gemm`）同步计算 $X^{(t)}$ 的扁平投影与平方和，经 RMSNorm（`hc_norm_eps = 1e-20`）和 `mhc_pre_split_mixes` 拆分为三组 FP32 系数：输入汇聚权重 $w\_{\text{pre} }^{(t)} \in \mathbb{R}^{4 \times 1}$、输出回写权重 $w\_{\text{post} }^{(t)} \in \mathbb{R}^{4 \times 1}$（乘以 `hc_post_mult_value = 2.0`），以及残差主干混合矩阵 $\tilde{M}\_{\text{res} }^{(t)} \in \mathbb{R}^{4 \times 4}$。

为防止 80 个子层连续相乘导致残差范数发散或坍缩，`sinkhorn_normalize` 对 $\tilde{M}\_{\text{res} }^{(t)}$ 执行 **20 轮 Sinkhorn-Knopp 迭代**（`hc_sinkhorn_iters = 20`，`hc_eps = 1e-6`），将其投影到双随机矩阵流形（Birkhoff 多面体，所有元素非负且每行每列之和均为 1），得到 $M\_{\text{res} }^{(t)}$。随后子层输出 $y^{(t)} \in \mathbb{R}^{n \times H}$ 按如下方式回写四路主干（`mhc_post`）：

$$
X^{(t+1)} = M_{\text{res} }^{(t)} X^{(t)} + w_{\text{post} }^{(t)} \otimes y^{(t)}
$$

### 3.2 Shifted HC：半层偏移消除 `HCHead`

标准（非偏移）mHC 中，子层 $t$ 必须等自己算完 $w_{\text{pre} }^{(t)}$ 后，再对 $X^{(t)}$ 做加权汇聚生成本层输入，并在 40 层末尾额外挂载一个 `HCHead`（`mhc_head`）将四路主干折回单路。

V4.1-Flash 启用了 **`hc_shifted = True`**（`config.py:299`、`hc.py:57-60`）：将 `pre_layer_mix` 整体向后偏移半个子层。具体而言，L0 Attention 直接以单位/独热方式读取第 0 路残差 `next_residual[:, 0, :]`；从 L0 FFN 起，每个子层 $t$ 实际应用的是**前一个子层 $t-1$ 算好并随 `HCLazyPostData` 传递过来的 `pre_layer_mix`**，而本子层新算出的 `pre_layer_mix` 则留给子层 $t+1$ 使用。走到第 39 层 FFN 结束时，最后一次传递出来的 `residual.pre_layer_mix` 在 `DeepseekModel.forward` 末尾直接经 `mhc_pre_apply_mix` 将四路主干折叠为 `[n, 5120]` 后送入 `output_norm`（`deepseek.py:257-258`），彻底省去了独立的 `HCHead` 参数与一次末层混流投影（`self.hc_head = None`）。

### 3.3 `HCLazyPostData` 与 `deep_gemm.mega_mhc` 跨子层融合

单有 Shifted HC 还不够。如果子层 $t-1$ 算完后立即把 `hc_post` 写回 HBM，子层 $t$ 再把同一个 `[n, 4, 5120]` 主干重新读出来做 `pre`、`apply_mix`、`RMSNorm` 和 FP8 量化，带宽仍会被白白浪费一倍。

`HCLayerMixin` 的解法是**延迟回写（Lazy Post）**：子层 $t-1$ 计算完 `pre` 后，把旧主干与三组混合系数打包进轻量容器 `HCLazyPostData(residual, post_layer_mix, comb_res_mix, pre_layer_mix)`（`hc_lazy.py`），作为 `residual` 返回值原样交接给子层 $t$。直到进入子层 $t$ 的 `attn_norm_forward` / `ffn_norm_forward` 时，才在 `_hc_fused_post_pre` 中把“上一子层的 `post` + 本子层的 `pre` + RMSNorm + 动态 MXFP8 量化”合并为一次操作。

在满足融合条件——无 `hc_post_intervention` 干预钩子、`hc_mult == 4`、且 `fn.shape[1]` 整除 `4 * 1024`（V4.1-Flash 为 `20480 % 4096 == 0`）——的绝大多数子层中，`_mega_mhc`（`hc.py:220-308`）直接发射单个 **`deep_gemm.mega_mhc`** 内核，在片上寄存器/共享内存内一口气完成：

1. 用上一子层的 `post_mix` 与 `comb_res_mix` 更新四路主干 `new_residual`；
2. 对 `new_residual` 做动态投影、RMSNorm、系数拆分与 20 轮 Sinkhorn 迭代，产出本子层的延迟回写系数（`new_post_mix`、`new_comb_res_mix`，在进入下一子层时执行回写）以及偏移给下一子层使用的输入汇聚系数 `new_prev_mix`，一并打包进新的 `HCLazyPostData`；
3. 用上一子层传来的 `prev_pre_mix` 汇聚单路输入并执行子层 `RMSNorm`，输出 `y_bf16`；
4. 按下游算子所需的物理布局直接写出动态 MXFP8 激活 `y_fp8` 及其 UE8M0 scale。

其中最精妙的衔接发生在 FFN 入口（`hc.py:137, 250-254` 与 `mlp.py:280-307, 542-544`）：`DeepseekMoE.fused_norm_cast_kwargs` 会把 Mega-MoE 对称通信缓冲区 `deep_gemm.SymmBuffer` 的预分配指针——`sym_buffer.x[:num_tokens]`、`sym_buffer.x_sf[:num_tokens]` 以及 GPU 共享专家所需的 `sym_buffer.shared_l1_acts_sf[:num_tokens]`（连同 `extra_sf_block_m`）——直接注入 `deep_gemm.mega_mhc`。也就是说，**mHC 回写、混流、归一化与双路 scale 量化后的结果零拷贝直达 MoE 通信缓冲区**，随后 `mega_moe_forward` 直接通过指针断言确认就位，无需任何额外 HBM 拷贝。只有在两个特例下才会退出 `mega_mhc` 走分步核：L0 Attention 入口（刚完成 `expand_to_mhc`，不存在前序 `post`），以及挂载了 Engram 的 L1/L14 Attention 入口（必须在 `post` 与 `pre` 之间插入 `hc_post_intervention` 回调）。

## 4. Engram 条件记忆：大词表哈希卸载与计算通信重叠

为了把静态局部短语/实体知识从昂贵的 MoE 专家参数中剥离出来，V4.1-Flash 在 **L1 与 L14**（均位于 Encoder 半区，严格小于 $N_{\text{prefill} } = 20$，从而满足 `deepseek.py:137-139` 中 YOCO compaction 不跨 Engram 层的约束）引入了 $O(1)$ 查表式条件记忆模块 Engram（`v4_modules/engram.py`、`engram_metadata.py`、`engram_parameters.py`）。

### 4.1 词表压缩与质数分桶 N-gram 表规模

Engram 的寻址分为静态词表归一化与多头质数哈希两步：

1. **词表压缩（`CompressedVocabulary` / `CompressedTokenizer`）**：初始化时在 CPU 上对原始 129,280 词表逐 token 解码，并对合法 UTF-8 文本依次执行 `NFKC -> NFD -> StripAccents -> Lowercase -> 空白折叠 -> Strip` 归一化（含 `\ufffd` 的无效字节片段保留原始词表拼写以防碰撞），将大小写与重音等价词合并，把有效词表压缩至 **`99,092`**（`engram_compressed_vocab_size`）。运行时通过 C++ 单遍映射 `encode_compressed` 将原始 token 转为压缩 ID，并将越界的多模态图像哨兵统一映为 `IMAGE_SENTINEL = -1`。
2. **全局唯一质数多头表（`EngramLayout` / `NgramHashMapping`）**：配置 `engram_max_ngram_size = 4` 对应 2-gram、3-gram、4-gram 共 3 阶，每阶 8 个哈希头（`engram_n_heads = 8`），每层共 24 张子表。`EngramLayout.from_cfg` 以 `engram_vocab_size = 16,000,000` 为下界，使用 `sympy.nextprime` 按配置顺序为两层 48 个头分配**全局互异的质数行数**。将每层 24 个质数求和，恰好得到 `config.json` 中记录的精确行数：L1 为 **`384,006,168`** 行，L14 为 **`384,016,682`** 行。

按 `engram_head_dim = 256` 且权重以 FP8（`float8_e4m3fn`）存储计算，仅 L1 与 L14 两张嵌入表的原始 FP8 权重就高达约 **183.1 GiB**（$7.68 \times 10^8 \times 256\ \text{B}$），绝无可能在每张 GPU 的 HBM 中全量复制；而其配套的 per-32 UE8M0 scale 每行仅占 8 字节，两层合计约 **5.72 GiB**，完全可以常驻设备显存。

### 4.2 ENP 分片、主机内存单边 RDMA 与 NVLink Scale

针对“权重极大、Scale 极小”的非对称特征，DeepInfer 引入了独立的 Engram 并行组 **ENP**（`PG.engram_parallel_group()`，Prefill 使用 ENP8，Decode 取与 DP/EP 相同的并行度），将每层嵌入表按行补齐到 `lcm(256, enp_size)` 后均分到各 rank（每 rank 仅持 `1 / ENP` 分片）。

在权重物化与初始化阶段（`deepseek.py:518-522`、`containers.py:96-98`、`engram.py:100-105, 214-231`、`userbuffer.py:144-181`）：

- **GPU 平台默认主机内存卸载**：环境变量 `DEEPINFER_ENGRAM_FORCE_GPU_STORAGE` 在 NVIDIA GPU 上默认为 `False`（而在 Ascend NPU 上因暂不支持 CPU offload，被 `environ.py:155` 强制置为 `True`，全表驻留 NPU 显存）。加载时，GPU 各 rank 将本地 `1 / ENP` FP8 权重切片直接物化在 CPU 主机内存，并通过 `deep_ep.EngramBuffer(use_cpu_rdma_storage=True)` 注册为 RDMA 可读区域；`EngramRuntime.initialize()` 借助 `cuda_view_for_write` 在不拷贝数据的前提下把主机指针交给 `EngramBuffer.write`。
- **Scale 留在 GPU / NVLink 路径**：各 rank 将本地 FP32 形式的 UE8M0 scale 经 `_pack_ue8m0_to_int` 打包为 `PLATFORM.fp8_sf_type`（CUDA 每 4 字节打包 1 个 `int32`，每行 2 个 `int32`；Ascend 每 2 字节打包 1 个 `int16`，每行 4 个 `int16`），在 GPU 上执行 `gather_sf()`（`dist.all_gather_into_tensor`）送入 `EngramBuffer` 的显存区并释放 Python 临时存储，使查表所需的 scale 全程留在显存/NVLink 侧，避免走慢速主机路径。

### 4.3 前向入口后台预取与 `hc_post_intervention` 门控融合

真正的延迟隐藏发生在 `DeepseekModel.forward` 的最顶端（`deepseek.py:204-216`）——**甚至在 L0 开始计算之前**：

1. 若为 Prefill，先调用 `input_metadata.prepare_ngram_token_ids`（`input_metadata.py:363-380`），在设备端用 TileLang 核 `prepare_prefill_ngram` 将紧凑传入的 `prefill_ngram_tokens`（每序列含 $N-1$ 个历史 token 接本轮 query）展开为 `[total_q, 4]`（CP 模式下按 `mirror_cp_index` 同步重排）。
2. 紧接着调用 `self.engram_runtime.fetch(ngram_token_ids, images_seq_mask, is_prompt=...)`：先用 `tile_kernels.engram.engram_hash`（按每层独立随机种子 `seed + 10007 * layer_id` 生成奇数 `int64` 乘子）算出两层全部 24 头的全局行号，再调用 `self._buffer.fetch(hashes, use_tma_aligned_col_major_sf=True)` 异步发射**单边 RDMA 读请求**，让网卡在后台直接把远程/本地主机内存中的 FP8 行拉入 GPU 缓冲区，并立即返回 `{1: hook_1, 14: hook_14}`。

这样一来，L1 的主机内存 RDMA 拉取被完全掩盖在 L0 的全层计算背后，而 L14 的拉取则有整整 L0–L13 十四层计算做掩体。当层循环执行到 L1 或 L14 时，`DeepseekDecoderLayer.forward` 把 `self.engram` 包装为 `hc_post_intervention` 回调传入 `attn_norm_forward`（`decoder_layer.py:111-118`）。在 `hc_post` 更新完四路残差主干、且本层 `mhc_pre_apply_mix` 尚未执行前的精确时点，`Engram.forward` 触发：

1. 调用 `embed_hook()` 收割已就绪的 FP8 嵌入向量（拼接后宽度 $3 \times 8 \times 256 = 6144$）及 TMA 对齐列主序 UE8M0 scale；
2. 通过 FP8 `fused_kv_projection` 一次性投影到 `5120 × (4 + 1) = 25,600` 维，拆形为 `[total_q, 5, 5120]`；
3. 调用 `tile_kernels.engram.engram_gate_fwd`，利用加载期已预先融合的 `weight_fused`（来自 `engram.q_weight` 与 `engram.k_weight`），结合 `image_token_mask=images_seq_mask`，将条件记忆门控结果原地（`inplace=True`）注入四路残差主干。

## 5. 全栈低精度图谱与多模态 VL 流水线

### 5.1 全栈低精度体系：NVFP4、MXFP8 与 MXFP4 的协同分工

DeepSeek-V4.1-Flash 并非“一刀切”地量化整网，而是依据算子瓶颈（访存 vs 算力）与数值敏感度，在权重、激活与三类 KV 缓存上组合了五种精度格式（源码见 `tilelang_ops/cache_common.py`、`v4_modules/containers.py`、`layers/linear.py`、`v4_modules/mla_attn.py` 与 `v4_modules/mlp.py`）：

| 组件 / 张量 | 数据格式 | Scale 粒度与格式 | 单 Token 字节 / 关键说明 |
| --- | --- | --- | --- |
| Main Sparse KV 缓存（`V41_FP4_FORMAT`） | FP4 `e2m1`（512 维） | per-16 `e4m3`（类 NVFP4，无全局 scale） | **288 B/token**（256 B 数据 + 32 B scale），token-interleaved（`data` 紧接 `scale`）；回退选项为 MXFP8（528 B） |
| SWA KV 缓存（`V41_FORMAT`） | FP8 `e4m3`（512 维） | per-32 `ue8m0`（MXFP8） | **528 B/token**（512 B 数据 + 16 B scale），token-interleaved；兼作主机内存状态缓存格式 |
| Indexer Q/K 与缓存（`FP4_INDEX_KV_FORMAT`） | FP4 `e2m1`（128 维） | per-32 `ue8m0`（MXFP4） | **68 B/token**（64 B 数据 + 4 B scale），块级分离存储（整块 `data` 区与 `scale` 区分离）；`weights_proj` 与 `p_sum` 保持 BF16 |
| MoE 路由专家（`w1/w3`, `w2`） | **W4A8（`fp8xfp4`）**：权重 MXFP4 `e2m1` × 激活 MXFP8 `e4m3` | 权重与激活均为 per-32 `ue8m0` | 权重 2 元素压入 1 个 `int8`；Scale 按列主序打包进 `PLATFORM.fp8_sf_type`（CUDA `int32` / Ascend `int16`） |
| 注意力投影、共享专家、Engram `wkv` 与嵌入表 | MXFP8 `e4m3` | 权重 `[32, 32]` 块级 `ue8m0`；激活与 Engram 嵌入表为 `1×32` 行级 `ue8m0` | `ReplicatedLinear` 统一走 `recipe=(1, 1, 32)` FP8 GEMM；`get_fp8_casting_granularity()` 固定为 32 |
| 敏感线性层与主干态 | **BF16** / **FP32** | 无量化 | **BF16**：`tok_emb`、`lm_head`、MoE `TopKGate.Wgate`（FP32 输出）、压缩器 `PackedWkv.A/Gate`（`A` 覆盖全部 C1/C2 的 KV 源层，`Gate` 仅 C2 层存在）、Indexer `k_proj`/`weights_proj`、ViT 与 `MlpProjector`、四路残差主干；**FP32**：mHC 全套参数与 Sinkhorn、MoE 路由偏置、`attn_sink_params` |

从 `containers.py:62-135` 与 `platform.py:69, 161` 可以看到一个很干净的跨硬件抽象：无论是在 CUDA（4 个 UE8M0 字节压入 1 个 `int32`，`sf_pack_granularity = 128`）还是 Ascend（2 个 UE8M0 字节压入 1 个 `int16`，`sf_pack_granularity = 64`），模型层只依赖 `PLATFORM.fp8_sf_type` 来推导打包宽度与步长，无需在业务代码里写平台分支。

### 5.2 视觉编码器与 `images_seq_mask` 的全链路贯通

多模态入口由 `DeepseekVLForCausalLM`（`models/deepseek_vl.py`）和 `vision_encoder/`（`vit.py`、`fused_linear.py`、`downsample.py`、`mlp_projector.py`、`vl_aligner.py`）协同完成，核心围绕**减少 CPU/PCIe 预处理开销**与**保证图像掩码跨并行/截断边界不失真**两条主线设计。

**GPU 侧端到端视觉编码流水线**：

- **前缀缓存图片预剥离与裸 RGB 直传**：`DeepseekVLForCausalLM._split_cached_prefix` 在构造输入前先把完全命中 KV cache 的前缀图像段替换为等长 dummy 文本，跳过无效图像解码，同时在 `images_spatial_crop` 与 `images_input_size` 头部补零保持数组下标对齐。对于真正需要编码的图片，CPU worker 只做 resize 并拼接裸 uint8 RGB 字节（`images_raw`，累计偏移 `cu_raw_bytes` 使用 `int64` 防止超过 2 GiB 溢出），把居中补齐、归一化与切 patch 全部下沉到 GPU 的 `rgb_pad_to_patches` 内核（`vl_aligner.py:138-149`），省去了膨胀的 FP32/BF16 PCIe 传输。
- **32 层 ViT 与 SM100 GEMM Epilogue 融合**：`VisionTransformer` 固定采用 `patch_size=14`、`embed_dim=1024`、`depth=32`、`num_heads=16`、SwiGLU 隐藏维 `2816`（`1024 × 2.7` 向上对齐 128）、2D RoPE（预生成最大边长 4096）与非因果 FlashAttention。在 NVIDIA SM100 上且处于满 SM 预算时，`VisionTransformer.initialize_runtime()` 自动启用 `fused_linear.py` 的融合路径，将每层中 `attn.proj + bias + 残差加 + norm2`（`bf16_gemm_nt_with_bias_add_norm_n1024_k1024`）、`mlp.linear1 + SwiGLU`（`bf16_gemm_nt_with_swiglu_n5632_k1024`）和 `mlp.linear2 + 残差加 + 下一层 norm1/fc_norm`（`bf16_gemm_nt_with_add_norm_n1024_k2816`）全部融进 DeepGEMM cooperative epilogue，大幅削减 32 层 ViT 的内核发射与显存读写。
- **元数据驱动的 3×3 降采样与原地回填**：`downsample_with_metadata`（`downsample.py`）预先在单张 `int64` 元数据张量中打包输入/输出 patch 前缀和与图像归属 ID，驱动 TileLang 算子 `batch_downsample_tl` 按 `downsample_ratio = 3` 做 $3 \times 3$ 通道拼接（`1024 -> 9216`），经两层 GELU `MlpProjector`（`9216 -> 5120 -> 5120`）投影到语言主干维度，最后由 `replace_input_embeds` 将图像特征与学习到的 `image_start`、`image_end`、`image_newline` 参数原地写入 `hidden_states`（在 Mirror-CP 下仅回填属于本 rank 的行）。

**`images_seq_mask` 贯穿主干的三段契约**：

在 V4.1-Flash 中，图像与文本 token 进入语言主干后并非完全同构，而是依靠布尔张量 `images_seq_mask` 维系两处细粒度行为差异，一旦缺失或错位不会报错、只会静默掉点（`deepseek_vl.py:190-196`）：

1. **生成与缓存命中兜底**：带图 batch 中由 `mm_token_type >= TokenType.IMAGE` 推导（涵盖 `IMAGE` 及 4 类边界/填充 token）；若整批请求无图，或图片全命中 prefix cache 导致 `images_raw` 为空，`_prepare_vl_metadata` 会在 `prepare_for_mirror_cp` 之前根据越界哨兵区间 `[vocab_size, vocab_size + 5)`（`ImageTokenOffset.NUM_SPECIAL = 5`）从 `input_ids` 反推出 `images_seq_mask`，确保所有路径行为严格一致。
2. **跨 Mirror-CP 与 YOCO Compaction 边界的布局同步**：开启 Mirror-CP 时，`InputMetadataVL._prepare_for_mirror_cp` 先把全局原件保存在 `images_seq_mask_full`，再按 `mirror_cp_index` 重排当前视图；跨过 L20 YOCO 截断边界时，`InputMetadataV4VL.get_consumer_view`（`input_metadata.py:597-612`）显式对 `images_seq_mask` 执行紧凑重排（CP 下二次 gather 到 compact-mirror 布局）——它是**唯一跨越 YOCO compaction 边界后仍需被消费者层消费的多模态 per-token 字段**。
3. **主干双消费点**：
   - **MoE 路由门控（`DeepseekMoE.gate_forward`）**：40 层全链路调用 `deep_gemm.bf16_mega_gate` 时同时传入文本偏置 `e_score_correction_bias` 与视觉偏置 `e_score_correction_bias_vl`（HF `ffn.gate.bias_vl`），按 `image_token_mask=images_seq_mask` 为图像与文本 token 施加独立的负载均衡偏置；
   - **Engram 查表与门控（`EngramRuntime.fetch` / `Engram.forward`）**：同时传入 `engram_hash` 与 `engram_gate_fwd`，将图像 token 干净地屏蔽在文本 n-gram 条件记忆检索与残差注入之外。

## 6. 小结与系列阅读导览

通观 `deepinfer` 的顶层骨架可以看到，DeepSeek-V4.1-Flash 的高性价比推理并非某一项孤立优化的结果，而是一条严密咬合的算法-系统协同链条：4 个 KV 源层配合 8 个索引源层与 L20 候选块机制，把百万上下文的 KV 存储与检索开销压低一个量级；Shifted mHC 与 `HCLazyPostData` 让 4 路残差主干在 `deep_gemm.mega_mhc` 里一次性直通 MoE `SymmBuffer`；183 GiB 的 Engram 静态记忆经 ENP 主机内存分片与前向入口单边 RDMA 预取，把容量压力转移到廉价 DRAM 并藏在层计算之后；再辅以 W4A8 路由专家、288 B/token FP4 主 KV、68 B/token FP4 索引缓存以及 GPU 融合的视觉流水线，共同支撑起单集群 155T tokens/day 的吞吐基线。

接下来，[DeepInfer 源码解析 02：Sparse MLA、C2 压缩与 YOCO 双层缓存](/blog/2026/12/08/deepinfer-02-sparse-mla-yoco-cache/) 将切入注意力与 KV 缓存核心，深入拆解两阶段稀疏索引、C2 边界状态机、分页缓存物理布局与 YOCO 截断重放的实现细节。
