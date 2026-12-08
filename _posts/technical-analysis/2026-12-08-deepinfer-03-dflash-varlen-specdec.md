---
title: "DeepInfer 源码解析 03：DSpark / DFlash 并行投机解码与变长验证"
date: 2026-12-08 12:02:00 +0800
description: "拆解 DeepInfer 中 DSpark/DFlash 并行块草稿、一阶低秩 Markov 修正、Confidence Head 与置信度驱动的变长验证机制，以及其在零开销调度下的 GPU 端 TileLang 实时排程实现。"
tags: [LLM, Inference, DeepInfer]
math: true
mermaid: true
---

在[上一篇](/blog/2026/12/08/deepinfer-02-sparse-mla-yoco-cache/)中，我们剖析了 DeepInfer 如何通过 Sparse MLA、C2 压缩与 YOCO Bounded Replay 压缩长上下文 KV 访存与预填充算力。然而在解码阶段，单靠降低每层访存仍无法突破每步仅产出一个 token 的串行上限；而传统自回归 MTP（Multi-Token Prediction）与固定长度投机验证，在高并发生产负载下依然存在显著的效率损失。

本文基于 `deepseek-ai/deepinfer`（`main` 分支，commit `68f0edb`）与 DeepSeek-V4.1-Flash 的实际配置，从算法与系统协同的第一性原理出发，拆解 **DSpark / DFlash 并行块草稿**、**Confidence Head 与 `MTPInfoPool` 状态管理**、**带在线漂移估计的置信度变长验证**，以及其在**零开销调度（ZOS）下沉至 GPU 端 TileLang 内核实时排程**的完整实现，并为[下一篇](/blog/2026/12/08/deepinfer-04-zos-graphs-determinism/)的零开销运行时与确定性采样铺垫数据通路。

<!--more-->

## 1. 传统自回归 MTP 与定长验证的效率瓶颈

在 EP64 / DP64 宽专家并行 Decode 集群上，投机解码（Speculative Decoding）的端到端有效吞吐取决于“单步期望接收 token 数”与“单步总耗时”的比值：

$$
\mathrm{TPS}_{\mathrm{eff} }(Q) = \frac{\mathbb{E}\bigl[\text{accepted tokens}(Q)\bigr]}{T_{\mathrm{main} }(Q) + T_{\mathrm{sample} }(N, Q) + T_{\mathrm{draft} }(N)}
$$

传统自回归 MTP（串行前向 $K$ 步起草）配合固定长度验证（每条请求固定验证 $1 + K$ 个 token）在两条路径上同时损失了收益：

1. **串行起草延迟（$T_{\mathrm{draft} }$ 随 $K$ 线性放大）**：自回归草稿模型必须逐 token 串行前向并采样 $K$ 次，不仅带来 $K$ 倍权重读取与内核发射开销，也使草稿侧的 MoE All-to-All 通信次数成倍增加。
2. **高并发下的无效验证算力（$T_{\mathrm{main} }(Q)$ 进入算力爬坡区）**：不同请求、不同位置的草稿接收概率差异显著。低并发时主模型受限于权重带宽，多验证几个低概率草稿几乎不增加步时；但当单卡并发升至 60–96 条请求时，固定 5 步验证会使单卡查询总数达到 $60 \times 6 = 360$ 乃至 $96 \times 6 = 576$，Attention 与 MoE 已进入耗时随 token 数明显增长的区间。此时继续验证接收率仅 10%–20% 的尾部草稿，只会以高昂算力换取极低边际产出。

DeepInfer 采用算法—系统协同方案：**DSpark / DFlash 将草稿前向改为单次并行块推理**（辅以一阶低秩 Markov 修正恢复相邻 token 依赖），再由 **Confidence Head 预测逐位置接收概率，在运行时按边际吞吐最优动态裁剪每个请求的验证长度**。

## 2. DFlash / DSpark 并行块草稿架构

在 DeepSeek-V4.1-Flash 配置中，主模型共 40 层（L0–L39，`hidden_size=5120`，`hc_mult=4`，`sliding_window=128`，384 个路由专家、每 token 激活 6 个），其后挂载 **3 层 DFlash 草稿层**（`num_nextn_predict_layers=3`，层号 L40–L42）。这 3 层全部为纯滑窗注意力（`compress_ratios` 末尾 3 项均为 `0`，无全局压缩 KV），MoE 规模也大幅轻量化（`dspark_n_routed_experts=128`、`dspark_num_experts_per_tok=3`），单次前向即可并行预测 `dspark_block_size=5` 个草稿 token（默认 `DEEPINFER_USE_NEXTN_DECODE=5`）。

```mermaid
flowchart LR
    subgraph MainGraph["Main Model CUDA Graph (Step N)"]
        L37["L37-39 attn_norm_forward"] --> Store["dflash_input_store (FP32 mean over 4 HC streams)"]
        Store --> Proj["projection + projection_norm + main_kv_proj"]
        Proj --> MainCache["DFlash.update_main_cache → SWA Ring Cache"]
    end

    subgraph SampleVerify["TargetSampling CUDA Graph"]
        Verify["Rejection Sampling + finalize_sampling"] --> VC["VerifiedContext (golden_tokens, last_valid_offset, emitted_stop_token)"]
    end

    subgraph DFlashGraph["DFlash CUDA Graph (Fixed Stride B=5)"]
        Init["[golden, noise, noise, noise, noise] Embedding"] --> Layers["3x DFlashDecoderLayer (Bidirectional Block + SWA)"]
        Meta["get_fused_dflash_get_input → dflash_kv_index"] --> Layers
        Layers --> Logits["post_norm + lm_head (all 5 positions once)"]
        Logits --> Loop["5-step Markov W1/W2 + ConfidenceHead + fused_sample"]
        Loop --> Pool["store_mtp_info → MTPInfoPool + MappedHost"]
    end

    MainGraph --> SampleVerify
    VC --> Init
    VC --> Meta
    MainCache --> Layers
```

### 2.1 目标层特征捕获与主图内 `update_main_cache`

DFlash 草稿层不维护长上下文全局 KV，而是捕获主模型最深 3 层的特征作为条件输入，并将其投影写入草稿层的历史 SWA Key 缓存：

1. **L37–39 特征捕获**：在 `deepinfer/model_executor/models/deepseek.py` 与 `decoder_layer.py` 中，`DeepseekModel` 按 `dspark_target_layer_ids = [37, 38, 39]` 为这 3 层分配槽位 `dflash_input_index`（0、1、2），预分配拼接缓冲 `dflash_input`（形状 `[num_tokens, 3 * 5120]`，BF16）。每层完成 `attn_norm_forward` 后，`DeepseekDecoderLayer._store_dflash_input` 调用 TileLang 算子 `dflash_input_store`（`deepinfer/model_executor/layers/tilelang_ops/cuda/dflash.py`），对 4 路 Hyper-Connections 残差流 `residual.residual`（`[n, 4, 5120]`）按固定顺序在 FP32 中累加求均值，再一次性舍入回 BF16 写入对应切片。顺序 FP32 累加避免树形归约或中间 BF16 截断造成位级偏差。在 YOCO prefill compact 模式下，`DeepseekModel._init_yoco` 校验所有目标层同处 consumer 半区（L37–39 均在 L20 之后），并在边界层同步将 `dflash_input` 与 `dflash_metadata` 切换为 compact 视图。
2. **主图内融合写入草稿 SWA Cache**：主模型 40 层前向结束、尚未离开 `DeepseekModel.forward` 时，直接调用 `dflash.update_main_cache(dflash_input, dflash_metadata, kv_caches)`（`models/mtp/dflash.py`）。该方法顺序执行 `projection`（`15360 -> 5120`）、`projection_norm` 与合并了 3 层 `Wkv.A` 权重的 `main_kv_proj`（`5120 -> 3 * 512`），一次 GEMM 产出全部 3 层的 `main_k`，再由各层 `DFlashAttention.update_main_cache`（`v4_modules/attn.py`）通过 `fused_norm_rope_cast_store_kvcache` 完成 RMSNorm、RoPE、MXFP8（`e4m3` + `ue8m0`）量化并按 `slot_mapping_store_swa` 写入 `swa_cache`。Decode 阶段它**随主模型 CUDA Graph 一并捕获回放**，消除额外 CPU 发射开销。
3. **为何在验证前写入全部 Decode Token 的 Main Key 是安全的？** 主模型回放时尚无验证结果，本轮所有 `seqlen_q` 个 token（包括随后将被拒绝的草稿）都会写入草稿 SWA 环形缓存。这一看似激进的写入完全安全，依赖两条系统不变量：

   - **环形缓存回退余量**：`get_runtime_backtracking_tokens(max_nextn)`（`deepinfer/environ.py`）预留 `3 * max_nextn + 1`（`max_nextn = 5` 时为 16）个额外槽位，使 `swa_block_size` 至少为 $128 + 16 = 144$。即便本轮全部草稿写入，模 `swa_block_size` 环绕也绝不会覆盖最后接收位置 $p_{\mathrm{acc} }$ 之前长度为 128 的有效历史窗口。
   - **被拒绝槽位在读取前必然被新草稿覆写**：设请求本轮首 token 位置为 $p_0$、本轮查询数为 $q_r$（对应 `seqlen_q`）、验证通过的草稿数为 $k$（对应 `last_valid_offset`），则最后被接收的位置为 $p_{\mathrm{acc} } = p_0 + k$。被拒绝的旧草稿落在 $[p_{\mathrm{acc} } + 1,\; p_0 + q_r - 1]$，长度至多为 `dflash_block_size`。紧随其后的 `DFlash.forward_drafts` 会把新一轮 5 个草稿键写入 $[p_{\mathrm{acc} } + 1,\; p_{\mathrm{acc} } + 5]$，其物理环槽 `(ap + 1 + bx) % swa_block_size + so` **严格覆写所有被拒绝位置**；草稿注意力则在写完后才读取 $[p_{\mathrm{acc} } - 127,\; p_{\mathrm{acc} } + 5]$。由此免去按接收掩码屏蔽写回的条件分支，保持主模型图捕获的静态形态。

### 2.2 并行块前向、融合索引构造与 `DFlashCudaGraphRunner`

验证完成后，`DFlash.run_drafts` 在固定步幅（`req_cnt * 5`）布局下一次跑完 3 层草稿前向：

- **块输入构造**：`_embed_draft_init_tokens` 为每条请求填充长度为 5 的 token 块 `[golden, noise, noise, noise, noise]`，第 0 位放刚确定的 `golden_tokens`，其余 4 位填 `dspark_noise_token_id = 128799`，展平后查共享 `embed_tokens`。
- **单内核生成元数据（`get_fused_dflash_get_input`）**：`input_metadata/dflash.py` 与 `tilelang_ops/cuda/get_kv_index.py` 按每个 `(req_idx, bx)` 一个 CTA（32 线程）并发算出草稿写回槽位 `dflash_newx_slot_mapping_store`、位置 `positions = ap + 1 + bx`、继承的 `valid_token_mask` / `gate_force_random`，以及注意力索引矩阵 `dflash_kv_index`（形状 `[req_cnt * 5, pad64(128 + 5) = 192]`）。对每个请求，`start_pos = ap - (window_size - 1)`，前 128 列索引历史主模型键 $[p_{\mathrm{acc} } - 127,\; p_{\mathrm{acc} }]$，后 5 列索引本轮刚写入的草稿键 $[p_{\mathrm{acc} } + 1,\; p_{\mathrm{acc} } + 5]$，负位置或越界列填 `-1`；Padding 请求以 `ftp < 0` 标记并统一输出 `-1` 槽位与 `False` 掩码。同一请求的 5 个草稿槽共享相同的 `dflash_kv_index` 行，形成**块内双向全注意力 + 历史 128-token 滑窗注意力**。
- **3 层 `DFlashDecoderLayer` 并行计算**：每层 `DFlashAttention.forward_drafts` 优先复用 `v41f_qkv_lora_decode`，否则在独立 `kv_stream` 上将草稿 KV 的 Norm/RoPE/MXFP8 写回与 `q_b_proj` 重叠，随后调用 `decode_mla_mqa_sparse` 读取单一 `swa_cache` 与 `dflash_kv_index`，再经 `_wv_and_o_proj` 和 128 专家 MoE 输出隐藏状态。3 层结束后经 `HCLayerMixin.hc_post` 与 `mhc_pre_apply_mix`（shifted HC）产出 `hidden_states_before_norm`。
- **独立图捕获（`DFlashCudaGraphRunner`）**：`worker/dflash_cuda_graph_runner.py` 以 `DEEPINFER_DFLASH_CUDAGRAPH_BATCH_SIZE_INTERVAL = 8` 为步长，按请求数从大到小在**与主模型共享的 `graph_memory_pool` 和 `graph_stream`** 上捕获草稿图。回放时，单次 TileLang 启动 `copy_dflash_decode_input`（`tilelang_ops/dflash_copy.py`）将活跃输入与 `ftp = -1` 的 padding 尾部装入静态缓冲，一次 `graph.replay()` 完成元数据构造、3 层前向、Markov 采样与池写回。CP 场景下，follower rank 仅拷贝 `first_token_positions`，并在图内经 `cp_broadcast_multi_tensor` 接收 driver 广播的 `last_valid_offset` 与 `golden_tokens`。

### 2.3 一阶低秩 Markov 修正与防碰撞 RNG 位置哈希

并行块前向虽把 5 个草稿位置压进一次 Transformer 计算，但基础 logits 缺少相邻草稿间的显式条件依赖。DSpark 在 `DFlash.sample_drafts` 中利用 `MarkovGPTHead`（`v4_modules/heads.py`）以极低开销补齐一阶局部转移依赖：

1. 对全部 `req_cnt * 5` 行一次性完成 `post_norm` 与 `get_logits(..., self.lm_head.weight)`，得到基础 logits 矩阵 `logits_next`。
2. 在 5 步轻量循环（`step_i = 0..4`）中取出切片 `logits = logits_next[step_i :: 5]`，用上一步已确定的 token $t_{i-1}$（第 0 步为 `golden_tokens`，此后为前一步草稿）查低秩嵌入 `markov_w1`（`VocabParallelEmbedding(129280, 256)`），经 `markov_w2`（`ReplicatedLinear(256, 129280, use_fp32_output=True)`）以 `out_acc=logits` 原地叠加：

$$
\ell^{(i)} = \ell_{\mathrm{base} }^{(i)} + W_2 \, W_1\bigl[t_{i-1}\bigr], \qquad W_1 \in \mathbb{R}^{V \times r},\; W_2 \in \mathbb{R}^{V \times r},\; r = 256
$$

秩 $r = 256 \ll d_{\mathrm{model} } = 5120$，每步仅需一次极小 GEMM，即可将前驱 token 的强条件信息注入下一步 logits 与置信度评估。

随后调用 `fused_sample` 采样草稿。为确保无偏投机采样与跨轮独立性，DeepInfer 实施了严格的 **RNG 命名空间隔离与二维位置哈希**（`tilelang_ops/common.py`、`fused_sample.py`、`cuda/prepare_verification_input.py`）：

- **种子命名空间隔离**：草稿采样传入 `tag="mtp"`，内核将请求种子平移 `_MTP_SEED_OFFSET = 1000000007`，主模型验证使用 `tag="default"`（偏移为 0），令草稿抽样与目标拒绝采样处于完全不相交的 Philox 子流。
- **起点与步号分离哈希**：若直接以绝对 token 位置索引 RNG，某草稿被拒后下一轮重生成同一绝对位置时会复用相同随机数，破坏统计独立性。DeepInfer 引入大素数乘子 `DRAFT_POS_HASH_MUL = 10000019`（并在 `DFlash.__init__` 强制校验 `runtime_max_model_len <= 10000019`），将 `(生成起点, 块内步号)` 注入式编码为一维 64 位位置：

$$
\begin{aligned}
\mathrm{pos}_{\mathrm{draft} }(r, i) &= \bigl(p_0(r) + k_r\bigr) + (i + 1) \cdot 10000019, \quad i \in \lbrace 0, \dots, 4 \rbrace, \\
\mathrm{pos}_{\mathrm{verify} }(r, s) &= p_0(r) + s \cdot 10000019, \quad s \in \lbrace 0, \dots, q_r - 1 \rbrace.
\end{aligned}
$$

其中 $p_0(r) = L_k(r) - q_r + 1$（$L_k(r)$ 为 `seqlen_k[r]`）由 `csrc/engine/prepare_sample.cpp` 写入，$k_r$ 为 `last_valid_offset[r]`，$q_r$ 为 `seqlen_q[r]`。由于每轮验证后新的生成起点严格递增且始终小于 $10000019$，1M 上下文内任何跨轮重试与验证均不会发生 Philox 位置碰撞。

## 3. Confidence Head 与 `MTPInfoPool` 状态交接

在 `DFlash.sample_drafts` 的 5 步循环中，每步查表得到 $w_1 = W_1[t_{i-1}]$ 后、采样之前，立即通过 `ConfidenceHead` 预测当前位置的条件接收概率。

### 3.1 `confidence_head_fused`：融合点积与分步温度校准

`AcceptRatePredictor`（`v4_modules/heads.py`）是一个维度为 `(5120 + 256) -> 1` 的无偏置线性头，直接消费 **`hidden_states_before_norm`**（保留幅值信息）与前驱嵌入 `w1`。

为避免拼接拷贝，`tilelang_ops/cuda/dflash.py` 实现 `confidence_head_fused_tl`：每请求一个 CTA（128 线程），分段流水读取 strided 隐藏状态切片（要求 `hidden_stride % 8 == 0`）与 `markov_emb`，在 FP32 中累加点积后乘以分步温度倒数并截断到 $[-60, 60]$ 计算 Sigmoid：

$$
p_{r,i} = \sigma\!\left(\operatorname{clip}\!\left(\frac{\langle h_{r,i},\, w_h \rangle + \langle W_1[t_{r,i-1}],\, w_m \rangle}{T_i},\; -60,\; 60\right)\right)
$$

温度参数 `DEEPINFER_DFLASH_CONFIDENCE_HEAD_TEMPERATURE` 支持标量或逗号分隔的逐位置元组（长度须等于 `DEEPINFER_USE_NEXTN_DECODE`），用于独立校准不同步长位置的置信度偏差；结果直接写回 strided 切片 `confidence_rates[:, step_i]`。

### 3.2 `MTPInfoPool` 槽位布局、双端写回与 Stop-Token 清零

为避免请求进出或重排时搬运庞大的 `[req_cnt, 5, vocab_size]` 草稿 logprobs 张量，`MTPInfoPool`（`layers/mtp_info_pool.py`）采用**按调度器固定 slot 寻址的常驻 GPU 池**：

| 缓冲区 | 形状与类型 | 作用与 Slot 0 保留约定 |
| --- | --- | --- |
| `token_ids` | `[(max_num_seqs + 1) * nextn]` (`int32`) | 草稿 token ID；Slot 0 预填 `pad_token_id = vocab_size - 1` |
| `logprobs` | `[(max_num_seqs + 1) * nextn, prob_width]` (`fp32`) | 草稿对数概率（`prob_width = force_topk or vocab_size`）；Slot 0 全 $-\infty$，仅 `pad_token_id` 处为 `0`（`force_topk` 时位于第 0 列） |
| `logprobs_index` | `[(max_num_seqs + 1) * nextn, force_topk]` (`int32`, 可选) | 仅 `force_topk > 0` 分配；Slot 0 首列索引为 `pad_token_id` |
| `confidence` | `[(max_num_seqs + 1) * nextn]` (`fp32`) | 原始逐位置置信度；Slot 0 预填 `1.0` |

`Scheduler`（`csrc/engine/scheduler.hpp`）通过 `free_mtp_info_slots` 为每条运行中请求分配唯一 `info_slot`（`1..max_num_seqs`），构造 `SequenceMetadata` 时通过 `take_draft_info_slot()` 分配本轮读取槽 `mtp_info_read_slot`（首次 decode 无真实草稿时指向安全的 Slot 0）与写回槽 `mtp_info_write_slot`。

`MTPInfoPool.store` 通过单内核 `store_mtp_info_tl`（`tilelang_ops/cuda/store_mtp_info.py`）同时完成三项工作：

1. **保护 Slot 0**：`write_slots[req] == 0` 时跳过 GPU 池写回，维持 Slot 0 常量填充不被污染，同时仍完整覆写返回给调度器的主机行。
2. **GPU 池与 `MappedHostMemoryTensor` 同步双写**：内核通过 UVA 映射的锁页内存指针直接写出 `token_ids_cpu` 与 `confidence_cpu`，免去独立 D2H 拷贝。
3. **Stop-Token 置信度清零**：`finalize_sampling_tl`（`tilelang_ops/cuda/sampler.py`）扫描每个请求本轮全部已接收草稿与最终采样 token，只要命中 `stop_token_ids`（未开启 `ignore_eos` 时的 `eos_id`），即置位 `emitted_stop_token[req]` 并经 `VerifiedContext` 传给 DFlash。`store_mtp_info_tl` 随后将**原始置信度**写入 `confidence_pool`（供 `get_accept_result_tl` 计算 `predicted_accept_rates` 校准指标），而把**设备输出 `confidence[req, :]` 与主机输出 `confidence_cpu[req, :]` 全部清零为 `0.0`**——这样在 ZOS 下，即便 CPU 尚未后处理回收该已结束请求，下一轮 GPU 变长排程也不会为其分配多余验证预算。

### 3.3 `prepare_verification_input` 与 `VerifiedContext` 交接闭环

在 `Sampler.forward`（`layers/sampler.py`）中，`TargetSampling` 与 `DFlash` 的 CUDA Graph 在同一流上顺序回放，由流顺序天然保证对 `MTPInfoPool` 的跨步“先读后写”安全：

- **`prepare_verification_input_tl`**（`tilelang_ops/cuda/prepare_verification_input.py`）：按每 warp（32 线程）负责一条请求，在单次启动内将请求级采样参数展开为 `total_q` 行级张量，生成 `row_to_req`、`is_verify = (step + 1 < length)`、`dst_sample_positions = src + step * DRAFT_POS_HASH_MUL`，从 `MappedHostMemoryTensor` 读取结构化输出 `so_mask`，并将图 bucket 尾部 padding 置 `row_to_req = -1`、`is_verify = False`。
- **`VerifiedContext` 交接**：`TargetSampling.sample` 依次执行 `process_sampling`、`get_accept_result`（前缀存活扫描并归约各步平均预测累乘接收率 `predicted_accept_rates` 写回主机）与 `finalize_sampling`，将设备端 `sampled_token_ids_gpu`、`last_valid_offset`、`emitted_stop_token` 封装为 `VerifiedContext` 零拷贝交接给 `DFlash.decode_forward`。

## 4. 置信度驱动的变长验证调度

获得逐请求、逐位置的条件接收率预测 $p_{r,k}$ 后，调度器需要决定：**本步总共验证多少个 token（选定哪一档 CUDA Graph），以及各请求分别验证几步？**

### 4.1 数学建模：累乘接收率、前缀单调性与统计独立性

设当前批次包含 $N$ 条活跃请求，每条有 $K = 5$ 个候选草稿。按投机验证的串行接受语义，第 $j$ 个草稿（$0 \le j < K$）只有在前面 $0,\dots,j-1$ 全部通过时才会贡献有效输出，其**边际期望收益**为置信度前缀累乘（由 `scheduler.hpp` 的 `process_MTPInfo` 计算）：

$$
c_{r,j} = \prod_{k=0}^{j} p_{r,k}, \qquad 0 \le j < K.
$$

由于 $p_{r,k} \in [0, 1]$，每条请求上天然满足**单调非增** $c_{r,0} \ge c_{r,1} \ge \dots \ge c_{r,K-1}$。因此对任意总验证预算 $Q \in [N,\; N(1+K)]$，扣除每条请求必有的 1 个 golden token 后，将全部 $N \cdot K$ 个候选按 $c_{r,j}$ 全局降序排列（平局按请求下标升序打破）并选取前 $Q - N$ 个，**在每条请求上自动构成合法的连续前缀**，且严格达到预算 $Q$ 下的全局最大期望接收数。

记 CUDA Graph 档位序列为 $G_0 < G_1 < \dots < G_{M-1}$。对每个可行档位 $G_i \ge N$，令本地实际查询数为 $q_i = \min(G_i,\; N(1+K))$、覆盖 $q_i$ 的最小图档位为 $g(q_i)$，其期望产出与估计耗时分别为：

$$
\begin{aligned}
\mathbb{E}[\text{tokens}(G_i)] &= N + \sum_{m=0}^{q_i - N - 1} c_{(m)}, \\
\hat{T}_{\mathrm{step} }(G_i) &= T_{\mathrm{base} }\bigl(g(q_i)\bigr) + \hat{s} \cdot g(q_i) + \hat{T}_{\mathrm{sampler} }(N).
\end{aligned}
$$

其中 $c_{(m)}$ 为降序排列后的第 $m$ 个累乘接收率。`MTPVarlen::schedule`（`csrc/engine/mtp_varlen.hpp`）遍历全部可行档位，直接选取有效吞吐最大的档位：

$$
Q^{\star} = \arg\max_{G_i \ge N} \frac{\mathbb{E}[\text{tokens}(G_i)]}{\hat{T}_{\mathrm{step} }(G_i)}.
$$

> **为何连非 ZOS 模式也用 $N-2$ 轮锁定总预算？** `csrc/engine/mtp_varlen.hpp`（第 172–218 行）维护两个队列：`acc_queue_for_bsz` **始终取第 $N-2$ 轮的 `accept_rates`** 计算总预算 `best_bsz`（`process_cnt == schedule_cnt` 时取 `prev_accept_rates`，ZOS 异步滞后一步时取 `accept_rates`），而 `acc_queue_for_seqs_q` 才取第 $N-1$ 轮数据分配逐请求长度（ZOS 下由 GPU 端重写）。除保持 ZOS / 非 ZOS 行为一致外，更深层的原因是**统计无偏性**：草稿 $i$ 会经 `markov_w1` 进入后续位置 $i+1,\dots,K-1$ 的置信度；若总预算 `best_bsz` 依赖第 $N-1$ 轮置信度，则草稿 $i$ 的采样结果就会经后续置信度反过来改变全局阈值，影响自身是否被验证。用 $N-2$ 轮锁定全局预算后，结合 $c_{r,k} \le c_{r,i}$（$k > i$）的单调性，后续位置绝不可能挤掉前面位置的排名，彻底消除变长裁剪对拒绝采样分布的潜在偏置。

### 4.2 基准曲线缓存与在线漂移估计

静态基准曲线无法覆盖线上 KV 长度增长与动态并发变化，DeepInfer 通过三层机制做在线漂移修正：

1. **启动基准曲线与共享缓存（`profile_decode_perf` & `DecodePerfCache`）**：图捕获结束后，`worker/model_runner.py` 逆序遍历所有图档位（置 `valid_token_mask` 与 `gate_force_random` 为 `True` 模拟均匀路由），执行 `NUM_WARMUP = 1`、`NUM_MEASURE = 5`、`NUM_TRIM = 1` 截尾均值计时，再在 EP 组内 `all_reduce` 求均。`worker/decode_perf_cache.py` 按 `(time_unit="ms", model, batch_sizes, DP/CP/EP)` 的 SHA-256 哈希缓存曲线，rank 0 通过 `.tmp` + `fsync` + `os.replace` 原子落盘并广播；旧文件清理采用 `ttl_s + 2h` 宽限窗口（默认 TTL 为 1 小时），避免并发进程读取时被提前删除。
2. **前向耗时斜率在线拟合（`ForwardRuntimeEstimator`）**：上下文增长对主模型耗时的抬升主要表现为随 `graph_size` 近似线性的增量斜率 $\hat{s}$（ms/token）。每步结束后，`LLMEngine.post_process` 通过 `forward_events` 测得实测前向耗时 $t_{\mathrm{fwd} }$，输入归一化残差 $r_t = \bigl(t_{\mathrm{fwd} } - T_{\mathrm{base} }(g)\bigr) / g$。`ForwardRuntimeEstimator` 维护长度 `_window_size = 5000` 的滑动窗口与**两级动态中位数**：先按 `graph_size` 分桶，每桶以双 `std::multiset` 平衡树（`MedianTracker`）维护残差中位数；再把样本数达到 `_min_samples = 10` 的各桶中位数等权汇入第二级 `MedianTracker` 取中位数，单步更新仅 $O(\log W)$。使用时取 $\hat{s} = \max(0.0,\, \text{median})$，防止负斜率外推到大档位产生非正耗时。
3. **采样与草稿耗时追踪（`SamplerRuntimeEstimator`）**：针对无静态曲线的 TargetSampling + DFlash 阶段，按 `num_seqs` 分桶并辅以全局回退估计器，在 `_window_size = 9`（门槛 `_min_samples = 5`）短滑窗内取中位数，由 `sample_events` 实测耗时更新。

### 4.3 跨 DP 同步策略与 EP64/DP64 量化收益分析

Wide-EP / DP64 集群中各 rank 需在每层 MoE All-to-All 处同步：若快 rank 独自缩小 $Q$，仍会被慢 rank 的步时拖住，白白损失免费验证机会。`DEEPINFER_MTP_DP_SYNC_ALGORITHM` 提供四种跨 DP 策略（`environ.py`、`scheduler.hpp`、`mtp_varlen.hpp`）：

- **`disable` 与 `auto`**：保留各 rank 本地最优 `local_best_q`，不执行跨 DP 同步。在 `68f0edb` 的 `scheduler.hpp`（第 115–116 行）中，`auto` 默认解析为 `disable`（线上 Decode Load Balancer 已将各 rank 并发与 KV 长度拉齐）。
- **`simple`**：跨 DP 执行 `allgather({local_best_q, num_seqs})`，取各 rank 最优 $Q$ 的上中位数（`choices[size / 2]`），与全局最大并发 `max_num_seqs` 取大后向上对齐至合法图档位。开销极小，能抑制极端慢 rank 拉偏。
- **`complex`**：先经一次 3 元素 `allreduce(MAX)` 收集 $[\min_r Q_r^{\star},\; \max_r Q_r^{\star}]$ 与 $\max_r N_r$ 锁定候选档位区间 $[G_{\mathrm{first} }, G_{\mathrm{last} })$，再对该区间内各 rank 的期望收益向量 $E_r(G)$ 做 `allreduce(SUM)`、耗时向量 $T_r(G)$ 做 `allreduce(MAX)`，选取全局集群吞吐 $\bigl(\sum_r E_r(G)\bigr) / \bigl(\max_r T_r(G)\bigr)$ 最大的档位，决策最精确，代价是增加两次小向量归约。

在 `doc/inference_deployment_qa.md` 公布的 EP64 / DP64 Open-PerfectBlend 基准测试中，动态变长验证相对 Fixed-5 的收益曲线清晰呈现了并发拐点：

| 并发数 (seqs/rank) | Fixed-5 平均验证长度 | 动态变长平均验证长度 | Fixed-5 平均接收长度 | 动态变长平均接收长度 | Fixed-5 估计吞吐 (tok/s/rank) | 动态变长估计吞吐 (tok/s/rank) | 动态 vs Fixed-5 增益 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 16 | 5 | 4.44 | 3.32 | 3.24 | 4891 | 4816 | -1.5% |
| 32 | 5 | 3.65 | 3.25 | 3.17 | 8964 | 9111 | +1.6% |
| 48 | 5 | 3.94 | 3.30 | 3.26 | 12032 | 12467 | +3.6% |
| 60 | 5 | 3.58 | 3.30 | 3.21 | 13730 | 14466 | +5.4% |
| 72 | 5 | 3.24 | 3.29 | 3.12 | 14962 | 15961 | +6.7% |
| 96 | 5 | 3.24 | 3.30 | 3.15 | 16817 | 18660 | +11.0% |

从 Roofline 视角不难解释增益为何从 `-1.5%` 翻转至 `+11.0%`：

- **低并发负增益（`conc = 16`，`-1.5%`）**：每卡仅 $16 \times 6 = 96$ 个验证 token，主模型仍处于权重访存主导的平坦区。裁剪 11.2% 的验证草稿（5.00 → 4.44）几乎换不来图耗时下降，反而损失了 0.08 个可接受 token（3.32 → 3.24）并引入少量变长调度开销。
- **中并发跨越拐点（`conc = 32`–`48`，`+1.6%` → `+3.6%`）**：查询总数进入 192–288 区间，步时对 token 数的敏感度上升，削减 21%–27% 低置信度草稿省下的步时开始超过 1%–2% 的接收长度微降。
- **高并发显著放量（`conc = 60` 生产工作点 `+5.4%`，`conc = 96` 达 `+11.0%`）**：Fixed-5 的总查询数攀升至 360–576，已深度进入计算与激活带宽爬坡区。动态调度凭借高区分度的置信度排序，**削减 28.4%–35.2% 的验证草稿（5.00 → 3.58 / 3.24），却几乎完整保留了平均接收长度（3.30 → 3.21 / 3.15）**，将单位算力吞吐推高至 +5.4% 乃至 +11.0%。

## 5. 与零开销调度（ZOS）的耦合：GPU 端实时变长排程

开启零开销调度（`DEEPINFER_ZERO_OVERHEAD_SCHEDULING=1`）后，执行循环变为 `Forward(N)` 与 `Post-Process(N-1)` 重叠，再启动 `Sample(N)` 并推迟 `Post-Process(N)`（详见[第四篇](/blog/2026/12/08/deepinfer-04-zos-graphs-determinism/)）。此时出现了一个棘手的时空错位：

当 CPU 运行 `schedule(N)` 准备第 $N$ 步输入时，GPU 上第 $N-1$ 步的 `TargetSampling(N-1)` 与 `DFlash(N-1)` 仍在异步执行——**第 $N-1$ 轮置信度 `confidence_rates_gpu` 尚未返回 CPU**。若为此等待 GPU 同步，ZOS 消除的主机气泡就会重新暴露。

### 5.1 两级解耦：CPU 锁总预算，GPU 算逐请求配额

DeepInfer 将决策一分为二，彻底消除了同步等待：

1. **CPU 侧仅锁总预算 `best_bsz`**：`MTPVarlen::schedule` 利用主机已有、仅滞后一轮的第 $N-2$ 轮 `accept_rates`（`schedule_cnt == process_cnt + 1`）确定最优图档位与总查询数 `total_q`。
2. **GPU 侧用最新置信度重写 `seqlens_q`**：在启动 `execute_main_model(N)` 前，`Worker._correct_seqlens_qk`（`worker/worker.py`）若检测到当前批次与上一步存在交集且上一步为 Decode，则先异步 H2D 拷贝 `remap`、`seqlens_q`、`seqlens_k`，紧接着在 GPU 默认流上发射 `compute_seqlens_q_by_confidence_rates`，直接读取**驻留显存的第 $N-1$ 轮 `prev.sampler_output.confidence_rates_gpu`**，就地更新设备端 `seqlens_q` 与 `cu_seqlens_q`，同时经 `MappedHostMemoryTensor` 将结果写回锁页主机缓冲 `seqlens_q_cpu` 并记录 `ready_evt`；随后在同一流上执行 `compute_seqlens_k_zos` 修正 `seqlens_k`。

```mermaid
sequenceDiagram
    participant CPU as CPU Engine / Worker
    participant GPU as GPU Default Stream
    participant HostMem as Pinned Host Memory

    Note over CPU,GPU: Step N-1 in-flight on GPU (ZOS Deferred Post-Process)
    GPU->>GPU: Main Forward(N-1) + DFlash.update_main_cache
    GPU->>GPU: TargetSampling(N-1) → VerifiedContext
    GPU->>GPU: DFlash(N-1) → confidence_rates_gpu + store_mtp_info
    GPU-->>HostMem: store_mtp_info writes token_ids_cpu, confidence_cpu

    Note over CPU: CPU schedules Step N using N-2 accept_rates
    CPU->>CPU: schedule(N) → lock total_q (best_bsz) + graph bucket
    CPU->>GPU: Launch compute_seqlens_q_by_confidence_rates(N)
    GPU->>GPU: Phase 1-3 reads N-1 confidence_rates_gpu → seqlens_q, cu_seqlens_q
    GPU-->>HostMem: Phase 3 writes seqlens_q_cpu via MappedHostMemoryTensor
    CPU->>GPU: Record ready_evt + Launch compute_seqlens_k_zos + Main Forward(N)

    Note over CPU,GPU: Overlap window: CPU post-processes N-1 while GPU runs Main(N)
    CPU->>HostMem: Sync sample_end_evt(N-1) + post_process(N-1)
    CPU->>HostMem: Sync ready_evt (already done) + update_metadata_for_sampling_zos
    CPU->>GPU: Launch TargetSampling(N) + DFlash(N)
```

这一流水线的零阻塞关键在于事件交错：`Main Forward(N)` 直接在 GPU 端消费新鲜的 `seqlens_q` / `cu_seqlens_q`，**发射前向全程零同步**；在 GPU 执行主模型前向的几毫秒内，CPU 并行完成 `post_process(N-1)`；待进入 `execute_sample(N)` 前同步 `ready_evt` 时，变长排程内核早已完成，CPU 零等待读取 `seqlens_q_cpu` 并调用 `scheduler_outputs.update_metadata_for_sampling_zos`（`csrc/engine/zos.cpp`）刷新逐请求采样元数据与 `mtp_info_read_slot`。

### 5.2 三阶段 TileLang 排程内核剖析

`compute_seqlens_q_by_confidence_rates_tl`（`tilelang_ops/cuda/schedule_mtp_varlen.py`）把 Remap、累乘、全局 Top-K 与前缀和压缩进单个 TileLang 函数的三个阶段（均配 `T.pdl_sync()` 支持 Hopper/Blackwell 依赖启动重叠）：

1. **Phase 1：融合 Remap 与累乘（`n_seq` 个 CTA，128 线程）**
   每个 CTA 处理一条活跃请求 `pid`，读取 `prev_idx = remap[pid]`。若 `prev_idx == -1`（新进请求或刚完成 Prefill）则累乘器直接置 `0.0`；否则串行遍历 `nextn`（5 步）读取 `prev_confidence_rates[prev_idx, j]` 做前缀累乘写入 `cum_rates[pid, j]`。此前被 `store_mtp_info_tl` 清零的已结束请求在此自然全为 `0.0`，不占额外名额。
2. **Phase 2：无排序并行 Rank Top-K（`n_seq` 个 CTA，128 线程）**
   单卡 Decode 并发 $N$ 通常在几十到几百，总候选数 $N \cdot K$ 仅几百至一千出头，整个 `cum_rates` 仅数 KiB，可常驻 L1/L2 Cache。内核放弃多趟全局基数/双调排序，改用**直接并行 Rank 计数**：

   - CTA `pid` 将本请求的 `nextn` 个累乘率缓存至寄存器 `my_rates`，分配块内规约器 `rank_reducer = T.alloc_reducer((nextn,), T.int32, replication="all")`；
   - 128 个线程经 `T.Parallel(n_seq * nextn)` 并行扫描全部候选 `other_idx`，对每个本地位置 `j`（展平下标 `my_flat_idx = pid * nextn + j`）统计严格胜出的对手数：`other_rate > my_rates[j]`，或平局且 `other_idx < my_flat_idx`；
   - `T.finalize_reducer` 归约后，`rank_reducer[j]` 即为该元素在全局降序稳定排序中的精确名次；统计满足 `rank_reducer[j] < total_q - n_seq` 的位置数 `num_tokens`，写出 `seqlens_q[pid] = 1 + num_tokens`。

   该方案无全局数据搬移与多内核同步，且平局规则与 CPU 参考实现 `torch.argsort(..., descending=True, stable=True)` **逐位严格等价**。
3. **Phase 3：分块前缀和与零拷贝主机写回（1 个 CTA，256 线程）**
   单 CTA 以 256 为块宽分批扫描 `0 .. num_seqs_with_padding - 1`（覆盖活跃序列与初始化为 `1` 的 padding 槽，将共享内存占用锁定在 `1 KiB`）。每块将 `seqlens_q[idx]` 载入共享内存 `vals` 的同时**顺手写入 `MappedHostMemoryTensor` 映射的 `seqlens_q_cpu[idx]`**，随后块内 `T.cumsum(vals, dim=0)` 并叠加跨块累计值 `running`，写出 `cu_seqlens_q[idx]`。

Ascend 950DT 后端（`tilelang_ops/asc/schedule_mtp_varlen.py`）以同一 TileLang 抽象实现，仅在入口校验 `n_seq * nextn * 4 <= 32 KiB` 以确保完整驻留 NPU Unified Buffer。

## 6. 小结

回顾 DeepInfer 的投机解码栈，高吞吐增益源自四层设计的紧密咬合：

- **算法与架构层**：DSpark / DFlash 以 3 层纯 SWA 轻量 MoE 和块内双向注意力把 5 步草稿压成单次前向，并用秩 256 的一阶 Markov 修正低成本补齐相邻草稿依赖；
- **执行与状态层**：`DFlash.update_main_cache` 融入主模型 CUDA Graph，借助 SWA 环槽余量与覆写不变量免除验证前屏蔽；`MTPInfoPool` 与 `store_mtp_info_tl` 通过固定 slot、UVA 双写与 stop-token 清零打通验证—起草闭环；
- **调度与建模层**：利用累乘置信度单调性支撑贪心前缀最优，结合 `DecodePerfCache` 与两级中位数滑窗在线追踪漂移，在 EP64 / DP64 生产并发点（60–96 reqs/rank）实现 +5.4% 至 +11.0% 的吞吐增益；
- **运行时耦合层**：将变长排程拆为“CPU 用 $N-2$ 轮锁总预算 + GPU 三阶段 TileLang 内核用 $N-1$ 轮实时排程并零拷贝写回”，在不破坏 ZOS 无气泡流水的前提下完整兑现变长验证收益。

在[DeepInfer 源码解析 04：零开销调度、三层图捕获与确定性采样](/blog/2026/12/08/deepinfer-04-zos-graphs-determinism/)中，我们将深入支撑这套投机解码流水线的底层运行时：统一 Prefill + Decode 零开销调度、三层共享池图捕获、`MappedHostMemoryTensor` 以及定点数确定性拒绝采样。
