---
title: "DeepInfer 源码解析 02：Sparse MLA、C2 压缩与 YOCO 双层缓存"
date: 2026-12-08 12:01:00 +0800
description: "基于 DeepSeek-V4.1-Flash 与 DeepInfer (68f0edb)，剖析 C1/C2 压缩、FP4 Indexer 候选块级联、FlashMLA 融合投影、YOCO Bounded Replay 与双层缓存物理布局。"
tags: [LLM, Inference, DeepInfer]
math: true
mermaid: true
---

在[上一篇](/blog/2026/12/08/deepinfer-01-overview-codesign/)中，我们从系统全局梳理了 DeepSeek-V4.1-Flash 与 `deepseek-ai/deepinfer`（本文基线为 `main` 分支 commit `68f0edb`）的软硬协同框架。本文聚焦推理引擎中最直接决定 1M 上下文可行性的核心子系统：**注意力计算路径与双层缓存架构**。

在百万 token 上下文下，标准 Transformer 推理同时撞上三堵墙：显存与带宽墙（KV Cache 体积随层数和长度线性爆炸）、Prefill 算力墙（即便有前缀缓存，未命中后缀仍需穿过全部层），以及状态持久化矛盾（滑窗注意力 SWA 依赖精确的局部窗口状态，却不能与 72 小时至 7 天的跨请求前缀缓存互相拖累）。DeepInfer 并没有在单一维度上做修补，而是把 C2 压缩、跨层拓扑共享、FP4 Indexer 候选块级联、FlashMLA 融合投影、YOCO Bounded Replay 以及 Paged Block / Fixed-Slot State 双池存储编织成一套自洽的工程体系。

<!--more-->

## 1. 1M 上下文的内存、算力与前缀缓存三难问题

以 `DeepSeek-V4.1-Flash`（`config.json`）的实际规格为坐标系：主干共 40 层（`L0`–`L39`），隐藏维 `hidden_size = 5120`，64 个查询头（`head_dim = 512`），1 个共享 KV 头（`kv_lora_rank = 448` 与 `qk_rope_head_dim = 64` 拼成 512 维单向量），滑窗宽度 $W = 128$；上下文通过 YaRN（`factor = 16`、`original_max_position_embeddings = 65536`）扩展至 `max_position_embeddings = 1,048,576`（1M）。

若退回到无跨层共享、无序列压缩、BF16 存储的常规 40 层 MLA，单 token 的 KV 体积为 $40 \times 512 \times 2\text{ B} = 40{,}960\text{ B}$，一条 1M 序列仅主 KV 就占 **40 GiB**——不仅远超单卡 HBM 并发容忍度，也会把跨节点 3FS 分布式缓存与 P-to-D 传输带宽迅速打满。

DeepSeek-V4.1-Flash 在模型与运行时层面叠加了四重压缩杠杆（均由 `deepinfer/hugging_face/config.py` 与 `deepinfer/worker/cache_engine.py` 精确落地）：

1. **序列维 C2 压缩**：编码器侧 `L2`–`L19` 采用 2:1 软门控压缩（`compress_ratios` 在 `L0`–`L1` 为 `0`，`L2`–`L19` 为 `2`，`L20`–`L39` 为 `1`），将历史压缩 KV 长度减半。
2. **层维拓扑共享**：40 层主干中仅有 **4 个 KV Source 层**（`kv_source_layer_ids = [2, 8, 14, 20]`）真正分配主 KV 与 Indexer K 缓存，其中 `L20`–`L39` 全部 20 个解码器层共享 `L20` 唯一一份 C1 缓存。
3. **位宽维 FP4 量化**：主 KV 默认启用 `V41_FP4_FORMAT`（每 16 通道共享 1 个 E4M3 scale，**288 B/token**），Indexer K 使用 `FP4_INDEX_KV_FORMAT`（每 32 通道共享 1 个 UE8M0 scale，**68 B/token**）。
4. **SWA 状态解耦**：每层 128-token 的局部滑窗（MXFP8，**528 B/token**）不进入按页增长的 KV 块，而是剥离到固定槽位的 `StateBlock` 环形缓冲中；开启 YOCO 截断后，仅持久化前 20 层编码器 SWA 状态，后 20 层解码器 SWA 通过 Bounded Replay 在 Prefill 末尾低成本重建。

把这四项乘在一起，每 128-token 逻辑页在 40 层上的有效载荷仅为：

$$
3 \times 64 \times (288 + 68) + 1 \times 128 \times (288 + 68) = 113{,}920\text{ B}.
$$

经 128 B 与 288 B 的最小公倍数（1,152 B）对齐后，单页物理步长恰好为 **114,048 B**（**891 B/token**），单条 1M 序列全部 40 层的 Paged KV 总大小压缩至 **891 MiB（约 0.87 GiB）**，较 40 层 BF16 MLA 缩减约 **46 倍**。这也是生产环境得以用专用 3FS 集群（约 100 PiB SSD、10+2 纠删码）为 Agent 流量保留 **72 小时**、为 Chatbot 流量保留 **7 天**前缀缓存的前提（`doc/inference_deployment_qa.md`）。

## 2. 两阶段稀疏注意力、C1/C2 压缩与候选块级联

### 2.1 `SharedLayerTopology` 的三级细化共享链

DeepInfer 在 `deepinfer/model_executor/models/v4_modules/cross_layer.py` 中用不可变对象 `SharedLayerTopology` 表达跨层共享拓扑，并在初始化阶段做 fail-fast 校验。模型将共享拆解为三个粒度依次变细的映射：`layer_kv_map`（主 KV `ca_cache`）、`layer_index_k_map`（Indexer K `ica_cache`）与 `layer_index_module_map`（Indexer 选出的 `topk_indices`）。三者必须满足连续区段划分及嵌套细化不变式：

$$
\text{index-topk} \subseteq \text{index-K} \subseteq \text{KV},
\qquad
\text{layer\_kv\_map}[n_{\text{prefill} }] = n_{\text{prefill} }.
$$

后一条约束禁止主 KV 共享跨越 YOCO 边界层（`n_prefill_layer = 20`）。在 `DeepSeek-V4.1-Flash` 中，40 层主干（外加 3 层纯 SWA 的 DFlash 草稿层）被清晰划分为三段：

| 层区间 | 角色 | `compress_ratio` | KV / Index-K Source | Index Top-k Source | 候选块来源 |
| --- | --- | --- | --- | --- | --- |
| `L0`–`L1` | Encoder 纯 SWA | 0 | 无 | 无 | 无 |
| `L2`–`L19` | Encoder 稀疏 MLA | 2 (C2) | `L2`, `L8`, `L14`（每 6 层 1 组） | `L2`, `L8`, `L14` | 无（全序列 MQA） |
| `L20`–`L39` | YOCO Decoder 稀疏 MLA | 1 (C1) | 全部共享 `L20` | `L20`, `L24`, `L28`, `L32`, `L36`（每 4 层 1 组） | `L20` 产出，后 4 组消费 |

运行时通过单次前向中新建的 `CrossLayerRuntime` 传递 6 类单槽跨层状态：`shared_hidden`、`pre_rope_kv`、`topk_indices`（及拼接 SWA 后的 `prefill_kv_index`）、`block_candidate_idxs`、`loaded_prefill_kv` 和 `loaded_prefill_index_kv`。由于区段连续且层号单调递增，每个 consumer 直接读取槽位中最近一次 source 写入的张量即可；例如 Prefill 阶段同一个 share-KV 区段只需在 source 层做一次 `load_paged_kv_cache` 解压主 KV，后续层复用同一块 `loaded_prefill_kv` 缓冲区，仅覆写前部的 SWA 区域。

### 2.2 C2 逐通道加权压缩与 FP32 `ca_state` 环形缓冲

在 `L2`–`L19` 的 KV source 层，参数容器 `SoftmaxAPEGatedColumnParallelLora`（`v4_modules/mla_attn.py`）使用一对不经 FP8 量化的 BF16 线性层 `Gate` 与 `A`，将 5120 维隐状态分别投影为 512 维打分向量 $g\_t$ 与 512 维潜向量 $a\_t$（在 `V4Attention` 中合并为单次 FP32 输出投影 `current_hidden_proj`）。随后 `Compressor`（`v4_modules/compress.py`）调用 TileLang 算子 `compress_and_update_state_prefill` / `compress_and_update_state_decode`（`tilelang_ops/compress.py` 与 `tilelang_ops/cuda/compress.py`），在 **FP32 精度**下对每组连续 $r = 2$ 个 token 执行逐通道 softmax 加权归约，再转回 BF16：

$$
\tilde{c}_{b, d} = \sum_{i=0}^{r-1} \frac{\exp\bigl(g_{rb+i, d} - m_{b,d}\bigr)}{\sum_{j=0}^{r-1} \exp\bigl(g_{rb+j, d} - m_{b,d}\bigr)} \, a_{rb+i, d},
\qquad
m_{b,d} = \max_{0 \le j < r} g_{rb+j, d}.
$$

C2 压缩要求位置 $2b$ 与 $2b+1$ 同时到齐才能产出压缩块 $b$（其 RoPE 位置记为 `positions_c = 2b`，见 `prepare_tensor_input_v4.cpp`）。在 Chunked Prefill 切到奇数边界、Decode 逐 token 生成或投机解码回退时，上一轮残留的未配对 token 必须安全暂存。为此，每个 C2 KV source 层（仅 `L2`、`L8`、`L14` 三层）在 `StateBlock` 尾部维护一段 FP32 环形缓冲 `ca_state`，形状为 `[num_state_slots, state_cache_size, 2, 512]`，同时保存 `score` 与 `latent`，且槽位长度满足：

$$
\text{state\_cache\_size} \ge r + \text{max\_seqlen\_q} - 1.
$$

Prefill 路径下核函数先读取旧状态完成跨 chunk 首个压缩块，再将当前 chunk 末尾至多 `state_cache_size` 个 token 写入环形缓冲；开启 Context Parallelism（CP）时，`prepare_cp_kv_pre_norm` 将其拆为 `"compute"` 与 `"store"` 两阶段，先在各 rank 本地完成完整 C2 组压缩，再只通信减半后的 BF16 压缩结果与极短的 FP32 尾部状态包。Decode 路径则先由全体 query 将各自的 `(score, latent)` 写入 `state_cache`，再仅对凑满压缩组（满足 `abs_pos % 2 == 1`）的 token 触发压缩，其余尚未配对的偶数位（`abs_pos % 2 == 0`）对应的 `slot_mapping_store_ca` 置 `-1` 不落缓存。

产出压缩后的 `kv_pre_norm` 后，`Compressor.forward_store_kv_cache` 通过单一融合算子 `fused_norm_rope_cast_store_kvcache` 完成 RMSNorm、尾部 64 维 RoPE（`offset = 448`）、FP4 量化与写入 `ca_cache`；同时借助 `out_stage="norm"` 在同一核内顺带导出 **RMSNorm 之后、RoPE 之前**的 `pre_rope_kv`，避免额外一轮显存读写。

### 2.3 FP4 Indexer 与 L20 候选块级联剪枝

V4.1 的稀疏索引器 `MQA`（`v4_modules/index_attn.py`）采用 `use_kproj = True` 架构：index-K 并非直接从 5120 维隐状态重算，而是由 `KProject`（`v4_modules/compress.py`）直接从主压缩器的 `pre_rope_kv`（512 维）线性投影到 `index_head_dim = 128` 维，再经 `k_norm`、尾部 64 维 RoPE 与 MXFP4 量化写入 `ica_cache`。由于上游主压缩已完成 C2 归约，index-K 无需独立的 `ica_state` 环形状态。

值得注意的物理细节是，`FP4_INDEX_KV_FORMAT`（`tilelang_ops/cache_common.py`）单 token 占 **68 B**（64 B E2M1 数据 + 4 B UE8M0 scale），但与主 KV / SWA 的 token-interleaved 布局不同，它采用 **block-wide 分区布局**（页内先存全部 token 的 64 B 数据段，再存全部 token 的 4 B scale 段），以直接迎合 DeepGEMM 的分页读取模式。

打分阶段，32 个 Indexer 查询头（`q_B` 来自 `q_a_norm` 的 FP8 输出）经 RoPE 与 FP4 量化后，与各头的 BF16 权重 `weights_proj`（GPU 上通过 `_align_mqa_weights` 补齐至 16 B 行步长）送入 DeepGEMM 计算稀疏检索分数：

$$
s(q, k) = \sum_{h=1}^{32} w_{q, h} \, \operatorname{ReLU}\bigl(\langle q_h, k \rangle\bigr).
$$

- **Prefill 分块调度**：`MQA._topk_prefill` 将 query 沿行维切成不大于 `8192` 的分块（受 `DEEPINFER_INDEX_ATTN_MEMORY_LIMIT`（默认 10 GiB）与 `psum_row_bytes` 共同约束，并按 8 行对齐以配合 `candidate_block_max` 的 32 B 元数据对齐；源码注释指出 chunk 过大反而会导致 MQA 核降频）。
- **两级筛选与 L20 候选块级联**：对于 `L20`（`candidate_source_layer_id = 20`，压缩比 C1），虽然序列长度可达 1M，但它是整个解码器半区唯一需要运行全量 `deep_gemm.fp8_fp4_mqa_logits`（Prefill）或 `fp8_fp4_paged_mqa_logits`（Decode）的层。算出 BF16 `p_sum` 后，除了调用 `deep_select.interface.topk` 选出本段的 **top-512** 压缩 token 外，`L20` 还会调用 `candidate_block_max`（`tilelang_ops/candidate_blocks.py`）：
  1. 以 `candidate_block_size = 8` 个连续 key 为一块取块内最大值（上限截断至最大有限 BF16），并将**最后一个有效块强制置为 $+\infty$** 以确保最新尾部块永不丢失，行步长补齐至 1024 B 满足 `deep_select` 约束；
  2. 选出 `candidate_topk_blocks = 2048` 个候选块索引（共 $2048 \times 8 = 16{,}384$ 个 key），存入 `CrossLayerRuntime.block_candidate_idxs`。
- **后段 64 倍剪枝**：后续四个解码器索引源层 `L24`、`L28`、`L32`、`L36` 全部跳过全序列扫描。它们先用 `get_candidate_compact_lens` 统计每个 query 在 2048 个候选块内的有效 token 数，并生成（且在同组跨层缓存）DeepGEMM 稀疏调度元数据（Prefill 使用 `get_sparse_mqa_logits_metadata(..., use_unaligned_ks=True)` 适配未对齐的序列起始偏移，Decode 使用 `get_paged_sparse_mqa_logits_metadata` 且校验 `compressed_block_size % 8 == 0` 保证候选块不跨 KV 页）。随后调用 `fp8_fp4_sparse_mqa_logits` / `fp8_fp4_paged_sparse_mqa_logits`，仅对 **16,384 个候选 key** 计算 logits——在 1M 上下文下计算量与访存量直接缩减 **64 倍**——选出各段 top-512 后再由 `restore_candidate_indices_inplace` 映射回全局序列下标（Decode 阶段再经 `convert_kv_index` 原地转换为 KV Cache 物理槽位）。

## 3. V41F 融合投影与 FlashMLA 后端

### 3.1 权重合并、双路径注意力与共轭 RoPE

在 `V4Attention`（`v4_modules/attn.py`）中，DeepInfer 首先在权重加载阶段消除零散小 GEMM：

- **Q/SWA-KV 投影融合**：在 HF V4.1-Flash 中 `yoco_swa_share_hidden = False`，所有层的 SWA KV 均由当前层隐状态投影，因此 `Wq.A`（`5120 -> 1280`）与 `Wkv.A`（`5120 -> 512`）合并为单个 FP8 线性层 `q_a_kv_swa_proj`（`5120 -> 1792`）。
- **主 Q 与 Indexer Q 融合**：在 8 个索引源层（`has_local_index = True`），`Wq.B`（`1280 -> 64 × 512 = 32768`）与 `index_attn.q_B`（`1280 -> 32 × 128 = 4096`）合并为 `q_b_proj`（`1280 -> 36864`），普通消费层保持 `32768`。
- **按输入源聚合压缩投影**：非 YOCO 层将 `PackedWkv.Gate`、`PackedWkv.A` 与 `index_attn.weights_proj` 合并为 `current_hidden_proj`；YOCO 消费层的 KV 投影则单独留在 `shared_hidden_kv_proj`，以便在 YOCO compaction 边界用全长隐状态更新主 KV。

核心注意力统一经由 `layers/attention_backend.py` 调度至 FlashMLA，但 Prefill 与 Decode 采用了截然不同的 KV 喂入方式：

- **Prefill 单缓冲拼接**：`V4Attention` 分配一段连续 BF16 缓冲区 `[cached SWA | current SWA | compressed KV]`，由 `kv_index_cat` 将 `[total_q, 128]` 的滑窗下标与偏移后的 `[total_q, 512]` 主索引拼成 640 列索引表，单次调用 `prefill_attn_varlen_sparse`。由于 `swa_cache` 是环形数组，当前 chunk 写入的尾部槽位可能覆盖本 chunk 靠前 token 仍需读取的历史槽位，因此代码严格保证先 `load_paged_kv_cache(swa_cache)` 再 `store_kv_cache(kv_swa)`。
- **Decode 双页表直读**：`decode_mla_mqa_sparse` 将 `swa_cache`（MXFP8，528 B）作为主 `key_cache`、`ca_cache`（FP4，288 B）作为 `key_cache_extra` 传入单次 FlashMLA 核函数，连同 FP32 per-head `attn_sink_params` 在片上完成反量化与聚合，HBM 中完全不物化 BF16 KV。

更深一层的设计藏在 `flash_mla.fused_norm_rope_attn_rope_cast` 的命名里：为什么注意力前后有**两次 RoPE**？因为 V4.1 采用 512 维单向量共享 KV（`head_dim_v = qk_head_dim = 512`），尾部 64 维携带了键位置 $p\_j$ 的旋转矩阵 $R(p\_j)$。注意力输出 $O\_i = \sum\_j \alpha\_{ij} v\_j$ 的尾部 64 维仍残留绝对旋转 $R(p\_j)$，必须在输出端乘以查询位置的**共轭 RoPE** $R(p\_i)^\top = R(-p\_i)$：

$$
R(p_i)^\top \sum_j \alpha_{ij} R(p_j) k^{\text{pe} }_j = \sum_j \alpha_{ij} R(p_j - p_i) k^{\text{pe} }_j,
$$

从而赋予 Value 相对位置不变性。常规路径在 `_wv_and_o_proj` 中显式调用 `rotary_emb(..., conjugate=True)` 并单独量化；而在满足条件时（`use_fused_norm_rope_attn_rope_cast = True`，在稀疏层与纯 SWA 层、且头数受支持时默认启用，仅对 dense packed-KV 解码禁用），`fused_norm_rope_attn_rope_cast` 将 **Q norm（HF V4.1 关闭 `use_qnorm`）→ Q 前向 RoPE → 稀疏 Attention → 输出共轭 RoPE → per-32 UE8M0 FP8 量化**五步融为一核，直接输出 TMA 对齐列主序 scale 的 `(output_fp8, output_sf)`。

为了省去核内转置与重排开销，`V4AttentionBase` 在模型加载阶段即对静态权重做离线置换：对 `q_b_proj` 前 `32768` 行（不触碰拼接在后的 `index_q_b`）调用 `fused_norm_rope_attn_rope_cast.permute_q_b_proj`，对已用 `deep_gemm.transform_sf_into_required_layout(..., recipe=(1, 1, 32))` 整理好 scale 的 `Wv` 权重调用 `permute_wv_proj`。

### 3.2 `fp8_einsum` 与 Decode 专属 V41F 超级核函数

注意力输出进入分组低秩还原层 `Wv`（`o_groups = 8`，每组 `4096 -> 1024`，总计 8192 维）与 `out_proj`（`8192 -> 5120`）。在 Prefill 或常规回退路径中，`_wv_and_o_proj` 调用 `deep_gemm.fp8_einsum("bhr,hdr->bhd", ..., recipe=(1, 1, 32))`，在 `use_fp8_einsum_output = True` 时直接产出 `(wv_fp8, wv_sf)` 喂给 `out_proj`，全程停留在 FP8 域。

面向带宽敏感的 Decode 阶段，`v4_modules/v41f_projections.py` 额外引入了两个 DeepGEMM 实验性融合核（仅在 `not is_prompt`、`not DEEPINFER_BATCH_INVARIANT`，且硬件为 **Blackwell SM100 偶数 SM** 或 **昇腾 32 AI Core** 时启用）：

1. **`deep_gemm.experimental.v41f_wv_o_proj`**：将分组 `fp8_einsum`（`8 × 4096 -> 8 × 1024`）与 `out_proj`（`8192 -> 5120`）融为单核，消除 8192 维中间激活写回 HBM 的流量，直接输出 BF16 残差增量。
2. **`deep_gemm.experimental.v41f_qkv_lora`**：面向精确形状 `5120 -> 1792 -> 32768/36864`，将 `q_a_kv_swa_proj`、`q_a_norm`、`kv_swa_norm`、`q_b_proj` 以及 SWA KV 的 RoPE + MXFP8 量化写入 `swa_cache` 全部融为单核。一个值得留意的源码细节是：`init_v41f_qkv_lora` 严格校验 `attn.q_a_norm.out_scale == 2.0`，而在当前 `68f0edb` 的 HF V4.1 加载路径中（`mla_attn.py`），`q_norm` 权重已吸收缩放因子使 `out_scale = 1.0`，因此 HF 导出权重会优雅回退到标准融合权重路径——并利用独立辅助流 `kv_stream` 将 `_prepare_swa_kv` 写入与 `_project_q_b` 计算并行掩盖。

## 4. YOCO Decoder SWA Bounded Replay：将 Prefill 算力近乎减半

### 4.1 问题本质与精确可见域公式

在 YOCO（CED，Cross-Encoder-Decoder）架构下，`L20`–`L39` 的主 KV 全部由 `L20` 入口的隐状态投影而来。表面上看，Prefill 阶段对非末尾 token 似乎不再需要运行 `L20`–`L39` 的 MoE 与注意力——但有一个致命障碍：**这 20 个解码器层各自拥有独立的 `W = 128` 滑窗 SWA**。若要逐位精确地构建解码首步所需的全部 20 层 SWA 状态，感受野逐层向前累加，需要把末尾 $20 \times 128 = 2{,}560$ 个 token 全部送入解码器层计算（`doc/inference_deployment_qa.md`）。

DeepInfer 的解法是 **Decoder SWA Bounded Replay**：在 Prefill 阶段人为截断解码器半区的 SWA 感受野，规定所有解码器层只保留每个序列末尾 $K$ 个 token（环境变量 `DEEPINFER_YOCO_PREFILL_KEEP_TOKENS`）构成的矩形窗口。`csrc/engine/input_metadata/prepare_tensor_input_v4.cpp` 中的 `yoco_swa_visibility` 用一条统一公式同时定义所有模式下的可见 key 下界：

$$
\text{abs\_lo} = \operatorname{clamp}\Bigl(\max\bigl(\text{pos} - W + 1,\; \text{data\_len} - K,\; \text{valid\_start}\bigr),\; 0,\; \text{pos} + 1\Bigr).
$$

式中 `pos` $= q\_{\text{start} } + j$ 是 query token 的绝对位置，`data_len`（记为 $N$）是序列当前总长（抢占重算时包含已生成 token），`valid_start` 是 zero-state 重算下的 SWA 有效下界（常规为 0）。当 $\text{pos} < N - K$ 时，上式钳位到 $\text{pos} + 1$，可见域为空。对落在保留区间内的 token，可见区间 $[\text{lo}, \text{pos}]$（其中 $\text{lo}$ 即 `abs_lo`）再按 `q_start` 拆成 section 1（历史环形缓冲）与 section 2（当前 chunk 新增）两段，以 4 元组 pivot 紧凑传给 GPU 展开。

C++ 入口强制校验截断窗口下界：

$$
K \ge W + B,
$$

其中 $W = 128$ 为滑窗大小，$B$ 为业务回退上限（`DEEPINFER_MAX_BACKTRACKING_TOKENS`）。在生产配置下，投机解码（宽度 5）跨 128 边界最多超调 5 个 token，由 6 个回退余量吸收（即 $128 + 6 = 134$）；仓库中 `examples/benchmark.py` 与 `examples/yoco/yoco_equiv.py` 默认推荐 `KEEP_TOKENS = 140`，在此基础上留出冗余，同时依然将解码器 Prefill 长度锁死在常数级（对 32K/1M prompt 而言，后 20 层计算量几乎归零，总 Prefill 计算量近乎减半）。

### 4.2 `off`、`mask` 与 `compact` 三模式及 L20 压缩边界

通过 `DEEPINFER_YOCO_PREFILL_TRUNCATION_MODE`，DeepInfer 提供三种模式：

- **`off`**：关闭截断，全长跑完 40 层。
- **`mask`**：不裁减 token 行数，但在 `L20` 通过 `input_metadata.get_mask_view()` 将 SWA pivots 替换为 `yoco_mask_swa_index_pivots`（矩形外 token 的可见域全置 `-1`）。该模式不省算力，专作数值对齐基准。
- **`compact`**：真正移除截断区 token，但必须保证 **`L20` 的主 KV 与 Indexer K 仍覆盖全序列**。

`compact` 模式在 `L20`（`yoco_boundary_layer_idx = 20`）的协作横跨 `deepseek.py`、`decoder_layer.py`、`v4_modules/yoco.py`、`input_metadata/yoco.py` 与 `attn.py`：

```mermaid
flowchart TD
    E["L0–L19 Encoder (全量 total_q 行，含 C2 压缩)"] --> B["L20 入口：DeepseekModel 切换 metadata"]
    B --> M1["consumer_full_metadata 存入 CrossLayerRuntime"]
    B --> M2["input_metadata 切为 get_consumer_view() (compact 行数)"]
    B --> D0["dflash_input 同步重分配为 compact 行数 (目标层 L37–L39)"]
    E --> C["DeepseekDecoderLayer(L20)：compact_yoco_boundary()"]
    C --> F1["保留 full_inputs 执行 attn_norm -> consumer_full_hidden"]
    C --> C1["裁减 hidden_states / HCLazyPostData / topk_indices / block_candidate_idxs"]
    F1 --> KV["V4Attention._store_yoco_full_kv()"]
    M1 --> KV
    KV --> W1["全量投影 shared_hidden_kv_proj -> 写 L20 ca_cache 与 ica_cache"]
    C1 --> Q1["L20–L39 Decoder 主路径 (每请求仅 <= 140 行)"]
    M2 --> Q1
    W1 -. "后续仅读缓存，跳过 KV 写入" .-> Q1
    Q1 --> OUT["L37–L39 写入 compact dflash_input -> Output Norm & Sampling"]
    D0 --> OUT
```

具体有四处精巧的边界处理：

1. **占位 token 与零写保护**：在 Chunked Prefill 靠前的 chunk 中，可能整个 chunk 都位于 $N - K$（即 `data_len - keep_tokens`）之前。`prepare_tensor_input_v4.cpp` 将截断前缀定义为 `clip_prefix = clamp(data_len - K - q_start, 0, q_len - 1)`，故意在每条序列上至少保留 **1 个占位 token** 以避免空序列破坏 varlen 算子，同时显式将其 `yoco_consumer_slot_mapping_store_swa` 置为 `-1`，绝不污染 SWA 环形缓冲。
2. **mHC 延迟残差与 DFlash 同步裁减**：DeepSeek-V4.1 启用了 4 流 Hyper-Connections（`hc_mult = 4`），层间传递的是包含 `residual`、`post_layer_mix`、`comb_res_mix`、`pre_layer_mix` 四张张量的 `HCLazyPostData`。`compact_yoco_boundary` 通过 `gather_hc_lazy` 将四者同步收缩，同时裁减跨层携带的 `topk_indices` / `block_candidate_idxs` 并清空旧候选调度缓存。此外，因为 DFlash 的 3 个目标层 `[37, 38, 39]` 全部位于 consumer 半区（`_init_yoco` 会断言不能跨边界，且 Engram 层 `[1, 14]` 必须全在 producer 半区），`DeepseekModel.forward` 在 `L20` 同步按 compact 行数重分配 `dflash_input`。
3. **全量写 KV 与紧凑算 Query 解耦**：在 `L20`，`DeepseekDecoderLayer` 先对未裁减的 `full_inputs` 运行 `attn_norm_forward` 提取 `consumer_full_hidden`，随后在 `V4Attention.forward` 内调用 `_store_yoco_full_kv` 走 `shared_hidden_kv_proj` 将全序列的 C1 主 KV 和 Indexer K 写入 `ca_cache` / `ica_cache`。紧接着常规前向检测到 `consumer_full_metadata is not None`，直接跳过 KV 存储，仅对每条序列末尾 $\le 140$ 个 compact query 执行 MQA top-k、FlashMLA 与 MoE。
4. **CP > 1 先 compact 再重切 zigzag**：开启 Context Parallelism 时，full 布局下保留行可能分散在不同 CP rank 上。`get_consumer_view` 复用 `prepare_cp_mirror` 对 compact 长度重新做 zigzag 切分，并用 `yoco_cp_boundary_fused` 生成重分布索引；若整个 batch 的保留行恰好只落在单个 rank 上，直接退化为单源 `cp.broadcast`，否则执行 `cp.all_gather` 完成边界重排。

### 4.3 `yoco_equiv.py` 的 L1 / L2 数值等价性验证

为了证明 `compact` 裁减在复杂分块、多请求混批、VL 图文展开乃至 DFlash 投机解码下与 `mask` 语义严格一致，DeepInfer 配备了双层验证脚本 `examples/yoco/yoco_equiv.py`（配合 `examples/yoco/run_yoco_equiv_l2.sh`）：

- **L1（`mask-compact`，元数据级 CPU 验证）**：无需加载模型权重，直接调用 C++ 扩展 `prepare_prompt_v4`，对 10 类边界场景（`short_lt_keep`、`eq_keep`、`chunked_c0_all_clipped`、`chunked_c1_all_clipped`、`rect_at_chunk_start`、`rect_inside_chunk`、`rect_cuts_history`、`mixed_batch` 等）分别展开 `mask` 与 `compact` 的 pivots，逐行核对可见 key 集合是否等于解析参考集、压缩 `ks`/`ke` 区间是否一致、占位 token 写槽位规则是否合法，以及所有仅在 `mask` 侧出现的行可见域必须严格为空。
- **L2（`logp` + `compare`，端到端 GPU 逐位验证）**：固定 `DEEPINFER_BATCH_INVARIANT=1`、关闭 EPLB 与 ZOS、采用 golden token teacher forcing，分别以 `mask`（`--compact 0`）与 `compact`（`--compact 1`）跑完多档长度 prompt（含短于 `keep_tokens`、多 chunk 全截断、图文混合等）及 8 步 decode。离线对比工具严格断言每步的 `token_logprobs`、`top_token_ids` 与 `top_logprobs` 达到 **bitwise 一致**；当传入 `--mtp > 0` 时，还会对比 DFlash 置信头输出的 `confidence_score`（draft hidden 对 DFlash main cache 做注意力的直接函数），一旦主干一致但 confidence 分歧即可立即定位 `dflash_input` 在 L20 截断边界的写入偏差。

## 5. 双层缓存物理布局、KVStore 对齐与硬件内存分配

### 5.1 Paged `gpu_blocks` 与 Fixed-Slot `StateBlock` 物理布局

`deepinfer/worker/cache_engine.py` 将设备端 KV 显存彻底拆分为两个生命周期、分配策略和落盘路径都完全独立的连续字节池：

```mermaid
flowchart LR
    subgraph PoolA["Pool A: Paged gpu_blocks (128 tok/block, 114,048 B/block)"]
        direction TB
        B0["Block 0: Dummy 保留页 (CUDA Graph padding)"]
        B1["Block k: L2(C2) ica 4352B + ca 18432B = 22784B"]
        B2["L8(C2) 22784B、L14(C2) 22784B"]
        B3["L20(C1) ica 8704B + ca 36864B = 45568B"]
        B4["Pad 128B -> lcm(128, 288)=1152B 对齐"]
    end

    subgraph PoolB["Pool B: Fixed-Slot gpu_states (每序列 1 个 StateBlock)"]
        direction TB
        S0["Stored Region: L0–L19 Encoder SWA (20层, 每层32B对齐)"]
        S1["Dropped Region: L20–L39 Consumer SWA (+3 DFlash SWA)"]
        S2["Dropped Region: L2/L8/L14 C2 ca_state (FP32 环形缓冲)"]
        S3["总槽位按 lcm(32, 528)=1056B 对齐"]
    end

    PoolA -->|"异步写回 / 3FS 10+2 EC (72h–7d TTL)"| FS["专用 3FS SSD 集群"]
    S0 -->|"按 128 粒度重排落内存 (state_size_to_disk ≈ 1.415 MB)"| DRAM["本机 Host DRAM + 400G VLAN 拉取"]
    PoolB -->|"TO_CE=True: 完整重排 + 直拷 C2 state"| CE["Decode 实例 (CE)"]
```

两个池的关键工程细节如下：

- **Paged `gpu_blocks` 布局与对齐**：逻辑块大小固定为 `resolved_tokens_per_block = 128`。`KVCacheManager.process` 仅在 4 个 source 层推进偏移：每层先切 `ica_cache`（68 B/tok，块内 data/scale 分段，按 32 B 对齐），再切 `ca_cache`（288 B/tok，token-interleaved `[256B E2M1 | 32B E4M3]`，按 32 B 对齐）；其余 36 个共享层直接通过 `cache_list[mapped_id]` 别名同一底层张量。`finalize()` 必须同时满足 DeepGEMM 索引核要求的 **128 B** 块步长对齐与主注意力槽位寻址要求的 **288 B** 整除约束，因此取 $\operatorname{lcm}(128, 288) = 1{,}152\text{ B}$，将 113,920 B 载荷补齐 128 B（仅 0.11% 开销）至 **114,048 B/block**。
- **`freelist` 与 `buddy` 分配器**（`csrc/engine/block_manager.hpp`、`csrc/engine/block_allocator.cpp`）：`BlockManager` 保留 Block 0 作为永不分配的占位块（`num_free_blocks = num_blocks - 1`），内置引用计数 `ref_counts_` 支持前缀共享固定（`pin_blocks`），并通过 `BlockManagerMutexAcquire` 按固定锁序（先 `state_manager` 后 `block_manager`）原子预留双池资源。状态槽位固定使用 `FifoBlockAllocator`（`freelist`），而 Paged KV 块可通过 `DEEPINFER_KV_BLOCK_ALLOCATOR` 在 `freelist` 与 `BuddyBlockAllocator`（`buddy`）之间切换：`buddy` 维护 $2^{\text{order} }$ 双向循环空闲链表，批量分配时从最大空闲块前缀切分，增量分配 `allocate_next(last)` 优先尝试紧邻块 `last + 1`，批量释放时先扫描最长连续升序段再按 `block_id ^ (1 << order)` 逐级合并，为 3FS 批量搬运与 `load_paged_kv_cache` 合并访存段保持物理连续性。
- **Fixed-Slot `StateBlock` 分区布局**：槽位总数按 `int(max_num_seqs * 1.2) + 1` 预分配（0 号槽位同样留给 CUDA Graph padding）。`StateBlock` 按“是否需要跨请求持久化”从低地址到高地址切为两段：
  - **Stored Region**：存放开启 YOCO 截断时必须保留的 **20 层编码器 SWA**（`L0`–`L19`），每层按 32 B 对齐。在生产环长 134（128 窗 + 6 投机回退）下，`state_size_to_disk` 精确等于 $20 \times 134 \times 528 = 1{,}415{,}040\text{ B}$（**约 1.415 MB**），由于 $134 \times 528 = 70{,}752$ 本身被 32 整除，层间零填充。在开源运行时启用 `DEEPINFER_USE_NEXTN_DECODE = 5` 时，`get_runtime_backtracking_tokens` 会为两轮 target 加一轮 draft 预留 $3 \times 5 + 1 = 16$ 槽位（`swa_block_size_inference = 144`）。
  - **Dropped Region**：紧随其后，依次存放 **20 层 YOCO 消费端 SWA**（`L20`–`L39`，含 DFlash 时再加 3 层草稿 SWA `L40`–`L42`）以及 **`L2`/`L8`/`L14` 三层 C2 `ca_state` FP32 环形缓冲**（整个槽位最后按 $\operatorname{lcm}(32, 528) = 1{,}056\text{ B}$ 对齐）。正因这种“前留后弃”布局，落盘时只需截取前 `state_size_to_disk` 字节，无需逐层跳拷；而 PE 向 CE 迁移请求（`TO_CE = True`）时则完整传输两区——对两组 SWA 做环形重排，对 `ca_state` 直接块拷贝。

### 5.2 128-Token KVStore 落盘粒度、环形重排与命中退避策略

`KVSTORE_GRAIN = 128` 是一条贯穿全系统的对齐契约：Block KV 与 SWA State **仅在 token 位置为 128 的整数倍处落盘**。这一对齐附带了一个极为优雅的副产物——C2 压缩窗口大小 $r = 2$ 整除 128，因此所有落盘点天然落在完整的 C2 块边界上，**`ca_state` 永远不存在跨落盘边界的未配对状态**，彻底免除了压缩状态持久化。

但 Prefill 请求的总长几乎不会恰好是 128 的倍数（且 Prefill 结束时需保留末尾 1 个 token 再向下取整到 128 倍数，见 `doc/inference_deployment_qa.md`）。若 SWA 环形缓冲只有推理所需的 $B\_{\text{inf} }$ 个槽位，计算到 `128 + 127` 时，落在 `128` 之前的历史窗口早已被覆盖。因此开启 `DEEPINFER_PREFILL_STORE_EXTRA_STATE` 后，`get_kvstore_swa_block_size` 将 Prefill 侧的 SWA 环容量扩张为：

$$
B_{\text{kvstore} } = B_{\text{inf} } + \text{EXTRA\_SIZE}(128) + K_{\text{yoco} }.
$$

落盘与恢复时，`GPUCacheInterface` 调用两个 TileLang 核 `select_state_slice` 与 `load_state_to_cache`（`tilelang_ops/state_cache.py`）在两个不同模周期的环形数组间重排窗口 $[p\_{\text{hit} } - B\_{\text{inf} },\, p\_{\text{hit} })$：

$$
\text{state\_tensor}[:, p \bmod B_{\text{inf} }] \;\longleftrightarrow\; \text{state\_cache}[:, p \bmod B_{\text{kvstore} }],
\qquad
p \in \bigl[p_{\text{hit} } - B_{\text{inf} },\, p_{\text{hit} }\bigr).
$$

在集群存储侧（`doc/inference_deployment_qa.md`），Paged Block KV 存入专用 3FS SSD 集群，而 1.415 MB 的 Encoder SWA State 不落盘，仅驻留生产它的计算节点 Host DRAM，通过分布在 Entrypoint 的逻辑统一内存目录索引，跨机命中时走 400G VLAN 拉回。由于两者存储介质与驱逐周期不同，SWA 可能在 Block KV 命中时缺失。DeepInfer 以 **Encoder / Decoder 双重 Bounded Replay 命中策略**化解这一不一致：

1. **命中上限截断**：对长度为 $L$ 的输入，为给 Decoder SWA Bounded Replay 留出重构区间，最大允许命中长度上限钉死在 $L - 134$（128 窗 + 6 投机回退）。
2. **两级查询与单块退避**：先查 3FS Block KV 得到 128 对齐的命中长度 $L\_1 \le L - 134$，再查内存目录中 $[L\_1 - 128, L\_1]$ 区间是否存在对应的 Encoder SWA 状态。若 SWA 命中，则最终命中长度为 $L\_1$；若 SWA 缺失，则**向前回退一个块至 $L\_1 - 128$**，触发 **Encoder SWA Bounded Replay**——将这 128 个回退 token 连同未命中后缀一起送入前向，但在回退段内**只重算并填满 Encoder SWA 状态，原有 Block KV 原样复用、不重算也不覆写**。

至此，无论 SWA 驻留内存是否被换出，前缀缓存命中长度几乎完全由 72h–7d 持久化的 Block KV 决定，最坏代价也只是常数级的 128-token 重放。

### 5.3 跨平台物理分配：CUDA 直调与昇腾 1 GiB HBM 大页

在底层显存分配上，`CacheEngine._alloc_gpu_uint8` 绕过 PyTorch Caching Allocator，直接调用底层驱动分配整块线性物理内存（`csrc/cuda_utils.cpp` 调 `cuMemAlloc`，`csrc/asc_utils.cpp` 调 `aclrtMalloc`），既避免碎片，又支持零拷贝跨进程/跨卡 IPC 导出（用于 CP > 1 或同机共享）。

针对华为昇腾 NPU 的 HBM 页表特性，`csrc/asc_utils.cpp` 对 `gpu_blocks`（`is_kvcache = True`）与普通张量做了明确区分：

```cpp
const aclrtMemMallocPolicy policy =
    is_kvcache ? ACL_MEM_MALLOC_HUGE1G_ONLY : ACL_MEM_MALLOC_HUGE_FIRST;
const size_t request = round_up_page_size(
    size, is_kvcache ? kHuge1GPageSize : kRequestAlignUnit);
```

稀疏注意力在 1M 上下文下会按 top-512 物理块索引做大跨度随机 gather，若使用 4 KiB 或 2 MiB 页，数十 GiB 的 KV 缓存池极易引发严重的 TLB miss。强制用 **1 GiB 大页（`ACL_MEM_MALLOC_HUGE1G_ONLY`）**承载 `gpu_blocks`，将整个 KV 池的页表项压到几十条以内，同时满足 NPU IPC 导出要求的 2 MiB 地址对齐（配合 `ACL_RT_IPC_MEM_EXPORT_FLAG_DISABLE_PID_VALIDATION` 与 `ACL_RT_IPC_MEM_IMPORT_FLAG_ENABLE_PEER_ACCESS`）。相对较小的 `gpu_states` 则退回 `ACL_MEM_MALLOC_HUGE_FIRST` 与 4 KiB 对齐，兼顾利用率。

---

回顾全篇，DeepInfer 在注意力与缓存层面呈现出极强的纵深协同：C2 压缩、跨层共享与 FP4 量化把 1M 上下文的 KV 压到每 token 891 B；L20 候选块级联为解码器后段带来 64 倍索引剪枝；YOCO Bounded Replay 把解码器 Prefill 计算量砍半并保证与全量掩码逐位等价；双层缓存与 128-token 落盘契约则把 72 小时 3FS 持久化与易失的 SWA 局部状态彻底解耦。这套机制在 Prefill 末端与 Decode 步中留下的紧凑特征与回退余量，将直接服务于下一篇——[DeepInfer 源码解析 03：DSpark / DFlash 并行投机解码与变长验证](/blog/2026/12/08/deepinfer-03-dflash-varlen-specdec/)。
