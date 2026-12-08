---
title: "DeepInfer 源码解析 04：零开销调度、三层图捕获与确定性采样"
date: 2026-12-08 12:03:00 +0800
description: "剖析 DeepInfer 如何通过统一零开销调度、三层共享池图捕获与 MappedHostMemoryTensor、定点数二叉树耦合拒绝采样及异步结构化输出，消除主机侧气泡并保证批不变确定性。"
tags: [LLM, Inference, DeepInfer]
math: true
mermaid: true
---

本篇是 DeepInfer（基于 `deepseek-ai/deepinfer` 仓库 `main` 分支 commit `68f0edb`）源码深度解析系列的第四篇。在[第三篇](/blog/2026/12/08/deepinfer-03-dflash-varlen-specdec/)中，我们拆解了 DFlash 投机草稿模型与基于置信度的动态变长验证；而在下一篇[第五篇](/blog/2026/12/08/deepinfer-05-wide-ep-mega-moe-eplb/)中，我们将转向集群级的 Wide-EP、Mega-MoE 与 Mirror-CP。在此之前，决定单实例有效算力上限的核心矛盾必须先被拆解：**当稀疏注意力与投机解码将单步计算压入毫秒级后，CPU 调度、元数据构建、H2D 拷贝、采样同步与结构化约束往往反超 GPU 计算成为新的性能墙**。

更棘手的是，「极致异步流水」与「比特级批不变确定性（Batch-Invariant）」通常互相掣肘：隐藏主机延迟需要调度提前于采样下发，而确定性往往伴随着禁用融合核、插入同步点或难以规避的浮点拒绝采样误差。本文基于 `68f0edb` 源码，系统剖析 DeepInfer 运行时的四根支柱：统一 Decode + Prefill 零开销调度（ZOS）、三层共享池图捕获与 `MappedHostMemoryTensor`、全栈批不变推理与定点数二叉树耦合拒绝采样，以及 NUMA 隔离的异步投机感知结构化输出。

<!--more-->

## 1. 毫秒级推理的主机侧墙与确定性困境

在经典的同步推理循环 `schedule -> forward -> sample -> post-process` 中，CPU 与 GPU 交替阻塞，主机开销会在毫秒级 Decode 与 Chunked Prefill 场景被急剧放大：

- **元数据打包与同步气泡**：每步必须等上步采样结果回传主机，CPU 才能统计接受的草稿数、更新 Paged KV `block_tables` 与 Engram n-gram 窗口，再把数十个零散小张量逐个拷入显存。
- **细粒度发射与后台毛刺**：投机解码链路串联了主模型、LM Head、词表位掩码、拒绝采样、Top-K 抽取和 DFlash 草稿前向；若由 Python 逐核发射，再叠加周期性 GC 与 XGrammar 同步语法编译，GPU 计算流会被切得支离破碎。
- **确定性与性能的正面冲突**：动态合批中同一请求落入不同 batch size 或排列顺序时，GEMM split-K、FlashMLA KV 切分、EP 专家多副本归约，以及浮点拒绝采样 $\max(0, p\_i - q\_i)$ 的相消舍入，都会造成输出分叉。

DeepInfer 将「无气泡异步流水」与「批不变确定性」统一进同一运行时合约：CPU 提前一拍异步调度，所有依赖上步采样结果的修正全数下沉到 GPU 就地完成；主机与设备共享固定地址 pinned 缓冲并用事件精确护栏；采样则完全切到无状态定点数整数算术，在零回退性能代价的前提下实现逐比特复现。

## 2. 统一 Decode + Prefill 零开销调度（ZOS）与底层管道

### 2.1 四阶段异步循环与 `forbid_cuda_sync()` 守卫

DeepInfer 在 `Worker.execute_model_step`（`deepinfer/worker/worker.py`）中将 Prefill、Decode、ZOS 开关及空跑占位步统一为四阶段流水线 `Forward(N) -> Post-Process(N-1) -> Sample(N) -> Defer(N)`：

1. **`Forward(N)`**：Driver Worker 在非占位 Decode 步先调用 `_correct_seqlens_qk` 下发轻量 GPU 修正核，再调用 `ModelRunner.execute_main_model` 发射主模型前向。
2. **`Post-Process(N-1)`**：趁 GPU 执行 `Forward(N)`，CPU 调用 `_post_process_step(self.prev_step_state)` 同步上一步的 `sample_end_evt`，随后完成 `ModelRunner.post_process` 与 `LLMEngine.post_process`（更新 `Sequence`、提交 KV 记账、构建 `RequestOutput`、回收池化对象）。
3. **`Sample(N)`**：若有跨步修正，先等待 `correction.ready_evt.synchronize()` 并将 GPU 写回的 `seqlens_q_cpu` 刷新到 CPU 元数据，再通过 `ModelRunner.execute_sample` 发射目标验证采样与 DFlash 草稿生成，最后执行 `pre_sampler_sync` 并记录 `sample_end_evt`。
4. **`Defer(N)`**：开启 `DEEPINFER_ZERO_OVERHEAD_SCHEDULING=1` 时直接把 `curr_step_state` 暂存到 `self.prev_step_state` 返回，使 `Schedule(N+1)` 与 `Sample(N)` 并行重叠；关闭 ZOS 时则在原地等待 `sample_end_evt` 并完成本步后处理。

```mermaid
flowchart TB
    subgraph CPU["Host CPU 主线程（Driver Worker / LLMEngine）"]
        direction LR
        C1["Schedule(N) 与输入打包"] --> C2["发射 Forward(N) [forbid_cuda_sync]"]
        C2 --> C3["同步 sample_end_evt(N-1) 执行 Post-Process(N-1)"]
        C3 --> C4["同步 ready_evt(N) 刷新采样元数据"]
        C4 --> C5["发射 Sample(N) [forbid_cuda_sync] + pre_sampler_sync"]
        C5 --> C6["Defer(N) 立即进入 Schedule(N+1)"]
    end

    subgraph GPU["Device 计算流（主模型 / 采样 / DFlash）"]
        direction LR
        G0["Sample(N-1) + DFlash(N-1)"] --> G1["ZOS GPU 修正核 + Forward(N) Graph Replay"]
        G1 --> G2["TargetSampling(N) Graph Replay"]
        G2 --> G3["DFlash(N) Graph Replay"]
        G3 --> G4["Forward(N+1) 连续无气泡执行"]
    end

    C2 -.->|"异步入队"| G1
    G0 -.->|"sample_end_evt(N-1)"| C3
    G1 -.->|"ready_evt(N) 写回 seqlens_q_cpu"| C4
    C5 -.->|"异步入队"| G2
    G3 -.->|"sample_end_evt(N)"| C6
```

为了防止热路径混入任何隐式同步（如 `.item()` 或非 pinned 拷贝），`ModelRunner.execute_main_model` 与 `execute_sample`（`deepinfer/worker/model_runner.py`）均被 `forbid_cuda_sync()` 包裹。该守卫由 `deepinfer/utils.py` 中的 `_SyncDebugArbiter` 实现：内部调用 `torch.cuda.set_sync_debug_mode("error")`，拦截一切 PyTorch 可见的隐式同步，而 PyTorch 调试模式不拦截 `torch.cuda.Event.synchronize()`，从而精确放行 ZOS 的显式事件等待；生命周期同步操作可通过 `allow_cuda_sync()` 临时豁免，调试期可用 `DEEPINFER_DISABLE_SYNC_GUARD=1` 关闭。

### 2.2 Decode ZOS：滞后元数据的 GPU 就地闭环修正

ZOS 调度第 $N$ 步时，第 $N-1$ 步的采样尚未结束，CPU 既不知晓上步真实接受的草稿数与新采样 token，也拿不到 DFlash 置信度。DeepInfer 联合 `csrc/engine/zos.cpp`、`deepinfer/model_executor/input_metadata/prepare_tensor_input_zos.py` 与四个 TileLang 核，把这套修正彻底留在设备端闭环。

**跨步对齐（`prepare_zos_inputs`）**：比对当前与上一步批次的 `seq_id`（同序走 $O(N)$ 快路径，否则用 `unordered_map`），生成 pinned `remap`（命中上步下标 $j$，新序列为 $-1$）、`seqlens_q` 与 `seqlens_k`。由于 `Scheduler::schedule()` 为每个在途 Decode 步在 `total_inflight_tokens` 中按最乐观宽度 `max_seqlen_q = nextn + 1` 预留记账，且 `prepare_zos_inputs` 在 `nextn > 0` 时先扣除估算 `seqlen_q`，此时 `seqlens_k[i]` 对应基线 `cache.num_tokens + (nextn + 1)`。

**GPU 变长 $q$ 与精确 $k$ 修正**：在 `Worker._correct_seqlens_qk` 将三张量批量 H2D 后，开启 `DEEPINFER_ENABLE_MTP_VARLEN` 时先执行 `compute_seqlens_q_by_confidence_rates`（`deepinfer/model_executor/layers/tilelang_ops/schedule_mtp_varlen.py`），按 `remap` 直接读取显存里的 `confidence_rates_gpu` 重分配总预算 `total_q`，更新设备端 `seqlens_q` 与前缀和 `cu_seqlens_q`，同时经 `MappedHostMemoryTensor` 将修正值直写回 pinned `seqlens_q_cpu` 并记录 `ready_evt`。紧接着 `compute_seqlens_k_zos`（`deepinfer/model_executor/layers/tilelang_ops/compute_seqlens_k_zos.py`）读取上步设备端接受数 $a \in [0, \text{nextn}]$（即 `prev_num_accepted_tokens[j]`），将 `seqlens_k[i]` 与 `seqlens_q[i]` 记作 $k\_i, q\_i$，就地修正：

$$
k_i \leftarrow k_i + q_i - (\text{nextn} - a)
$$

展开可见，预留基线 $L\_{\text{cached} } + (\text{nextn} + 1)$ 减去未接受草稿数 $(\text{nextn} - a)$ 后恰好等于 $L\_{\text{cached} } + (a + 1)$（即 `cache.num_tokens` 加上真实提交的 $a$ 个草稿与 1 个目标采样 token），再叠加修正后的 $q\_i$ 即得精确 KV 长度。

**设备端元数据组装与 Token Gather（`prepare_decode_v4_zos`）**：C++ `prepare_decode_zos_inputs` 仅打包紧凑 1D `block_tables_in`/`block_tables_offsets`、新序列的 `fresh_input_ids` 及 Engram 压缩窗口 `win_compressed`/`curr_fresh` 并批量 H2D；随后 GPU 侧依次发射三个核：

- `prepare_v4_decode_metadata`（配合 `copy_block_tables_tl`）一次算出 `positions`、`context_lens`、SWA 槽位、`block_tables`，以及多压缩倍率（`ca_ratios` / `dense_ratios` / `sparse_ratios`）对应的 `klen`、`positions_c`、`slot_mapping_store_ca`；`get_or_create_stacked` 直接重建图捕获预分配缓冲的等间距跨步视图，做到零拷贝写入。
- `gather_input_ids_zos` 对续跑序列（`remap[i] >= 0`）直接拼接设备端 `prev_sampled_token_ids` 与 `prev_predict_token_ids`，对新入批序列读取 `fresh_input_ids`。
- `gather_engram_tokens_zos` 基于 `window_size = nextn + max_ngram_size - 1` 与拒绝数 `nr = nextn - prev_num_accepted_tokens[pidx]`，通过设备端 `CompressedTokenizer.lookup_table_gpu` 即时压缩并拼出 Engram `[total_q, max_ngram_size]`（遇 `IMAGE_SENTINEL` 截断为 `engram_compressed_pad_token`）。

**采样前轻量对齐（`update_metadata_for_sampling_zos`）**：待 `Post-Process(N-1)` 完成后、`Sample(N)` 发射前，同步 `correction.ready_evt` 并调用 `csrc/engine/zos.cpp` 中的 `update_metadata_for_sampling_zos`，用 GPU 写回的 `seqlens_q_cpu` 与已更新的 `seq.cache.num_tokens` 校准 CPU 侧 `seqlen_q`/`seqlen_k`，并对命中序列执行 `SequenceMetadata::refresh_for_sampling` 刷新 `last_output_token`、`mtp_info_read_slot`、`so_status`、`so_matcher` 与 `golden_token`。

### 2.3 Prefill ZOS：Chunked Prefill 衔接与零修正首步 Decode

DeepInfer 在 `csrc/engine/scheduler.hpp` 中把 ZOS 统一覆盖到 Prefill 与 Chunked Prefill：

- **`_prefill_inflight` 与 `_schedule_zos_prologue()`**：非 `COMPLETION` 引擎调度出非空 Prefill 步后，将序列记入 `_prefill_inflight` 并标记 `prefill_inflight_step_id`。下一步进入 `schedule()` 时先跑 `_schedule_zos_prologue()`，用 `effective_num_tokens = seq.cache.num_tokens + seq.schedule.last_inflight_tokens` 预判进度：中间 chunk 立即插回 `waiting` 队头以连续发射下一块；最终 chunk（`effective_num_tokens == len`）在 `NORMAL` 引擎且 `nextn > 0` 时预填 `seq.mtp.draft_tokens` 为 `_nextn_pad_token_id = vocab_size - 1` 并直接迁入 `running`。随后 `process_outputs()` 比对 `prefill_inflight_step_id` 置 `prologue_done = true`，避免重复入队。
- **跳过 GPU $q/k$ 修正的首步 Decode 交接**：从最终 Prefill chunk 转入首步 Decode 时，`Worker._correct_seqlens_qk` 中 `need_gpu_qk_correction = not prev.is_prompt` 为 `False`。因 Prefill 无真实草稿，CPU 侧 `seqlens_q`/`seqlens_k` 天生精确，直接跳过 `compute_seqlens_q_by_confidence_rates` 与 `compute_seqlens_k_zos`；同时仍以 `nextn = 0` 构建 `remap`，使 `gather_input_ids_zos` 直接读取 `TargetSampling._prefill` 留在显存的 `sampled_token_ids_gpu` 与填满 `vocab_size - 1` 的 `predict_token_ids_gpu`。
- **取消安全护栏**：当 `LLMEngine.abort_request` 命中 `_prefill_inflight` 中的请求时，强制先执行 `flush_inflight_reqs()` 等待在途 KV/State 写入完成，再释放显存块与多模态共享池句柄。

### 2.4 低开销主机基础设施

支撑 ZOS 跑在微秒级主机预算内的五项基础设施同样高度克制：

- **无锁 SPMC `/dev/shm` `ShmBroadcast`**（`csrc/shm_broadcast.cpp`、`deepinfer/distributed/shm_broadcast.py`）：在同机 CP 组内替代慢速网络广播（`PG.mq` 默认 8 MiB 2 的幂次环），尾部紧接 `world_size` 个 `std::atomic<size_t>` 游标；writer 以 `release` 发布 `head_[0]`，reader 以 `acquire` 消费，反向背压通过 `acquire_buffer()` 内 `relaxed` 自旋加尾部 `atomic_thread_fence(memory_order_acquire)` 保证不覆写未读数据；单次步长上限 `buf_size / 2` 避免超长消息死锁，全组 `barrier` 挂载完成后 rank 0 立即 `shm_unlink` 防泄漏，跨机 CP 自动回退 `broadcast_object_list`。
- **批量小张量 DMA `copy_streams`**（`csrc/copy_streams.cpp`、`deepinfer/copy_streams.py`、`csrc/cuda_utils.cpp`）：`h2d_batch()` 将作用域内 $\le 64\text{ KiB}$（`kMaxStagedTensorBytes = 64 << 10`）的小张量按 256 字节对齐（`kAlignment = 256`）合入单块 pinned staging buffer，用一次 `cuMemcpyAsync` 送到专用 `copy_stream` 分配的连续显存再切出视图；$> 64\text{ KiB}$ 的大张量保持零拷贝直传，流间经 `ready.block(caller)` 衔接。对 `clone_and_zero_states_and_blocks` 等纯 D2D 批量复制，`MemcpyBatch::submit` 则调用 CUDA 13.0+ 的 `cuMemcpyBatchAsync`。
- **`DeferredRelease`、对象池与受控 GC**：`SequenceMetadataPool` / `RequestOutputPool` 基于 `ObjectPoolPyObject`（`csrc/utils/object_pool.hpp`）以 placement `new` / `std::destroy_at` 复用 C++ 对象；`LLMEngine`（`deepinfer/engine/llm_engine.py`）将元数据归还、`RequestOutput` 释放、`clone_done_evt` unpin 与多模态句柄回收全部延后到 `pre_sampler_sync()` 与 GPU 重叠；`WorkerBase` 禁用自动 GC，改为每 `DEEPINFER_GC_INTERVAL_STEP`（默认 1000 步，`COMPLETION` 引擎为 10000 步）在采样发射后定时 `gc.collect()`。
- **DP 步型两级投票（ALL 70 / ANY 100）**：`NORMAL` 引擎下各 DP rank 必须步型一致，ZOS 开启时投票走 CPU Gloo 组 `PG.cpu_data_parallel_group()` 避免同步 GPU。`Scheduler::_schedule()` 设置两类周期：**ALL 点**每 `DEEPINFER_PREFILL_ATTEMPT_INTERVAL = 70` 步（及 Prefill 后 `decode_step == 0`）检查，全员满足 `gpu_cache_usage <= 0.9` 且 `waiting` 队头可调度才集体转 Prefill；**ANY 点**每 `DEEPINFER_PREFILL_ANY_ATTEMPT_INTERVAL = 100` 步兜底，任一 rank 有活即触发以防饥饿；随后追加确认归约 `any_scheduled`，全组均未排出任务时回退 Decode，杜绝 `decode_step` 反复清零的活锁。
- **解析式 `FlopsEstimator`**（`csrc/engine/flops_estimator.hpp`）：利用整除前缀和闭式公式 `floor_prefix` / `capped_prefix`，统一刻画压缩 KV、稀疏 top-k / 候选块、SWA、YOCO `mask`/`compact` 截断、mHC、Engram 与 MoE Router 的精确计算量，在 `prepare_sampler_inputs` 中按 ZOS 修正后的真实 $q/k$ 实时统计主模型 FLOPs（排除 padding 与 DFlash），为线上 MFU 提供精确分母。

## 3. 三层共享池图捕获与 `MappedHostMemoryTensor`

### 3.1 主模型、目标采样与 DFlash 三层共享池图捕获

Decode 阶段若只捕获主干 Transformer，后续的 RMSNorm、LM Head、词表位掩码、拒绝采样、Top-K 与 3 层 DFlash 草稿仍会带来密集的内核发射开销。`ModelRunner`（`deepinfer/worker/model_runner.py`）按依赖顺序捕获三层图，并让三者**共享同一 `graph_memory_pool` 与 `graph_stream`**：

| 图层级 | Runner 类 | 分桶规模与步长 | 图内核心链路 | 捕获角色 |
| --- | --- | --- | --- | --- |
| Tier 1：主模型 | `CudaGraphRunner`（`deepinfer/worker/cuda_graph_runner.py`） | `max_num_seqs * (1 + nextn)`，2 的幂次起跳后按 `DEEPINFER_CUDAGRAPH_BATCH_SIZE_INTERVAL`（默认 8）分桶 | 输入同步/CP 广播（ZOS 跳过 H2D）、40 层主干前向、输出拷贝 | 全部 Worker |
| Tier 2：目标采样与验证 | `TargetSamplingCudaGraphRunner`（`deepinfer/worker/target_sampling_cuda_graph_runner.py`） | 同主模型分桶 | `output_norm`、LM Head GEMM、黑名单、`apply_token_bitmask`、`fused_sample`、`get_accept_result`、`prepare_top_info`、`finalize_sampling` | 仅 Driver |
| Tier 3：DFlash 草稿 | `DFlashCudaGraphRunner`（`deepinfer/worker/dflash_cuda_graph_runner.py`） | `max_num_seqs`，按 `DEEPINFER_DFLASH_CUDAGRAPH_BATCH_SIZE_INTERVAL`（默认 8）分桶 | `cp_broadcast`、3 层 DFlash 前向、置信度头、`fused_sample`（`tag="mtp"`）、`MTPInfoPool.store` | 全部 Worker（采样仅 Driver） |

三层捕获共享四条关键工程约定：

- **最大桶优先倒序捕获（`reversed(self.batch_sizes)`）**：先捕获最大 `batch_size` 将峰值中间激活（如 `[max_batch_size, vocab_size]` logits）一次性沉淀进 `graph_memory_pool`，随后所有小桶以及同一流顺序执行的 Target Sampling / DFlash 图直接复用这些物理页，将图池增量压到最低。
- **固定 I/O 外置与前缀切片**：主模型的 `input_metadata_device_full`/`output_full`、目标采样（`deepinfer/model_executor/layers/target_sampling.py`）的固定 `hidden_states`（`TargetSampling.decode_forward` 在 replay 前就地 `gather` 写入同一 `data_ptr()`）与 `TargetSamplingInputs`、以及 DFlash 的 `MTPDecodeInput` 与 `MTPInfoPool`（槽位 `0` 留作 padding，真实请求占 `1..max_num_seqs`），均按最大容量在图外一次分配，各桶仅持 `_cut`/`narrow` 视图。ZOS 模式下 `CudaGraphRunner` 置 `input_on_device=True`，省去主模型图内 H2D 拷贝。
- **图前单核展开参数**：`TargetSamplingCudaGraphRunner.replay` 在 `data.graph.replay()` 之前先运行 `prepare_verification_input`，将变长每请求的温度、top-p/top-k、种子、位置、`mtp_info_read_rows`、`golden_output`、`stop_token_ids` 以及 pinned `so_mask` 一次展开并填满 neutral padding。
- **Ascend ACL Graph 统一抽象**：在昇腾平台上，`PlatformNPU`（`deepinfer/platform.py`）导入 `torch_npu.contrib.transfer_to_npu`，使 `torch.cuda.CUDAGraph` / `torch.cuda.graph` 直接映射到底层 ACL Graph；仅 `keep_graph=timer_enabled` 由 `PLATFORM.is_gpu` 门控，三层共享池代码完全复用。

### 3.2 `MappedHostMemoryTensor`：穿透图边界的零拷贝 Host 读写与冒险防护

把采样验证放进固定拓扑的图内存在天然矛盾：图内既要读取 CPU 动态生成的 XGrammar 位掩码，又要将最终 token、logprobs、top-k、统计计数和草稿写回主机；但图内无法动态变更拷贝地址，图外追加多路 D2H 又会重新制造发射气泡。

`MappedHostMemoryTensor`（`deepinfer/model_executor/layers/tilelang_ops/mapped_host_memory.py`）用极简机制穿透了图边界：它通过 `tensor.as_subclass(cls)` 包装 pinned CPU 张量，仅覆写 Python `device` 属性向 TileLang Cython launcher 报告目标设备（`cuda:<id>` 或 `npu:<id>`），而底层 storage 与 `data_ptr()` 仍原封不动留在 pinned 主机内存。其硬件可行性依赖同地址统一映射：NVIDIA 侧由默认 CUDA pinned allocator 与 UVA（Unified Virtual Addressing）保证；昇腾侧则由 `PlatformNPU` 强制注入 `PYTORCH_NPU_ALLOC_CONF=...pinned_mem_register:True`（并断言禁止冲突的 `pin_memory_expandable_segments:True`）保证。

藉此，所有跨越 Host/Device 边界的采样读写均融进了 TileLang 核函数本身：

- **Host-Read**：图内 `apply_token_bitmask` 直读 pinned `SoMaskBuffer.bitmask`；图前 `prepare_verification_input` 直读 pinned `SoMaskBuffer.row_mask`。
- **Host-Write**：图内 `finalize_sampling` 直写全部 `TargetSamplingOutput` 主机张量（`sampled`/`verified` token、logprobs、top-k、`first_token_positions`、`num_generated_tokens`、`num_verified_tokens` 等）；`get_accept_result` 直写 `predicted_accept_rates`；`MTPInfoPool.store`（`store_mtp_info`）直写 `DFlash.output_cpu`；ZOS 的 `compute_seqlens_q_by_confidence_rates` 直写 `seqlens_q_cpu`。

```mermaid
flowchart LR
    subgraph HOST["Pinned Host Memory（UVA / pinned_mem_register:True）"]
        H1["SoMaskBuffer.bitmask 与 row_mask"]
        H2["TargetSamplingOutput 固定 CPU 缓冲"]
        H3["DFlash.output_cpu 固定 CPU 缓冲"]
    end

    subgraph POOL["共享 graph_memory_pool + 共享 graph_stream（顺序回放）"]
        direction TB
        G1["Tier 1: Main Model Graph"] --> G2["prepare_verification_input + Tier 2: TargetSampling Graph"]
        G2 --> G3["Tier 3: DFlash Draft Graph"]
        MTP["MTPInfoPool 固定设备缓冲（跨步读写槽位 1..max_num_seqs）"]
        G3 -->|"写入本轮草稿与 logprobs"| MTP
        MTP -->|"下一轮验证读取"| G2
    end

    H1 -->|"MappedHostMemoryTensor 零拷贝直读"| G2
    G2 -->|"finalize_sampling 零拷贝直写"| H2
    G3 -->|"store_mtp_info 零拷贝直写"| H3
    G2 -.->|"replay_done 置 pending_read 防覆写"| H1
    G3 -.->|"sample_end_evt 防提前读与下步覆写"| H2
```

固定 pinned 缓冲跨步复用必须由事件护栏杜绝读写竞争：

- **Host-Read 防覆写（`pending_read`）**：`TargetSamplingCudaGraphRunner.replay` 在图外将 `self.replay_done` 录到当前流并挂到 `so_mask_buffer.pending_read`（eager 走 `record_read()`）；下一轮 CPU 改写位掩码前先调 `wait_for_read()` 检查 `pending_read.query()` / `synchronize()`。
- **Host-Write 防读脏与过早覆写（`sample_end_evt`）**：`Worker.execute_model_step` 在 `execute_sample` 末尾记录 `sample_end_evt`。下轮 `Post-Process(N-1)` 位于 `Sample(N)` 之前，必先同步 `sample_end_evt` 并读完 `TargetSamplingOutput` 与 `DFlash.output_cpu`，之后新图回放才会覆写同一缓冲。
- **ZOS 元数据就绪（`ready_evt`）**：`compute_seqlens_q_by_confidence_rates` 写回 `seqlens_q_cpu` 后立即记录 `ready_evt`，`update_metadata_for_sampling_zos` 同步后再读。

## 4. 全栈批不变推理与定点数二叉树耦合拒绝采样

### 4.1 `DEEPINFER_BATCH_INVARIANT` 全栈确定性开关

在强化学习在线采样与回归验证中（见 `tests/models/test_batch_invariant.py`），开启 `DEEPINFER_BATCH_INVARIANT=1` 要求同一请求在 64 并发混批（含 `DEEPINFER_USE_NEXTN_DECODE=5` 投机解码）与单条推理下产出逐比特一致的 `token_ids`、`token_logprobs`、`top_token_ids` 与 `top_logprobs`。这一承诺由全栈五处开关协同落地：

| 源码路径 | 开启 `DEEPINFER_BATCH_INVARIANT=1` 时的行为 | 消除的非确定性来源 |
| --- | --- | --- |
| `deepinfer/worker/runtime_config.py` | 启用 `deep_gemm.use_deterministic_algorithms(True)` 与 `tile_kernels.use_deterministic_algorithms(True)` | GEMM split-K / Tile 调度导致的浮点累加顺序漂移 |
| `deepinfer/model_executor/models/v4_modules/attn.py` & `deepinfer/model_executor/layers/attention_backend.py` | 主干与 DFlash 解码均向 `flash_mla_with_kvcache` 传入 `enable_batch_invariant=True` | FlashMLA 动态分片归约顺序随 batch 变化 |
| `deepinfer/model_executor/models/v4_modules/attn.py` | 在 `PROMPT` 引擎的稠密 packed-KV 路径禁用 `use_fused_norm_rope_attn_rope_cast` | 特定融合前向路径的数值细微偏差 |
| `deepinfer/model_executor/models/v4_modules/v41f_projections.py` | 禁用实验性融合核 `v41f_wv_o_proj` 与 `v41f_qkv_lora` | 持久化 SM 划分引入的非批不变归约 |
| `deepinfer/model_executor/parallel_utils/userbuffer.py` | 同时开启在线 EPLB（`DEEPINFER_EXPERT_REARRANGEMENT_STEP_INTERVAL > 0`）时，置 `EPBuffer(..., allow_multiple_reduction=False)` | 专家重排后跨副本多路归约的结合律差异 |

### 4.2 无状态 Philox4_32_10 随机流与 `uint32` 定点数两级采样

即便 `logits` 已经批不变，采样端若依赖全局 RNG 状态或浮点 CDF 累加，仍会随 batch 排列分叉。DeepInfer 在 `deepinfer/model_executor/layers/sampler.py` 以及 `deepinfer/model_executor/layers/tilelang_ops/` 下的 `fused_sample.py`、`random_sampling.py` 与 `cuda/random_sampling.py` 中实现了逐行无状态定点数采样。

**正交 Philox4_32_10 子流与无偏整数抽样**：每行通过 `T.rng_init(seed, seq)`（底层 cuRAND Philox4_32_10）仅以自身 `(seq_seed, sample_position)` 派生随机流，按 `3 * pos + 0`（普通采样）、`3 * pos + 1`（独立 `random_sampling_tl` 的 NextN 草稿采样）和 `3 * pos + 2`（拒绝采样）三条子流严格隔离；`fused_sample` 被 DFlash 以 `tag="mtp"` 调用时，还会叠加 `_MTP_SEED_OFFSET = 1000000007` 并以 `sample_position + sample_position_delta * DRAFT_POS_HASH_MUL`（`10000019`）编码草稿步偏移，防止重生成同一绝对位置时复用随机数。`randint(limit)` 则使用截断边界 $\text{cutoff} = \lfloor (2^w - 1) / \text{limit} \rfloor \cdot \text{limit}$ 的尾部拒绝取模（支持 `uint32` 与两字拼接 `uint64`），彻底消除模偏差。

**`uint32` 定点数概率量化**：经温度缩放、Top-P/Top-K 与 log-softmax 得到的概率 $p\_i$，由 `float_to_fixed` 量化为无符号 32 位定点数：

$$
w_i = \min\bigl(\lfloor p_i \cdot 2^{31} \rfloor,\; 2^{31} - 1\bigr)
$$

CUDA 侧利用 `T.cast(T.cast(x * 2^31, T.int32), T.uint32)` 借有符号转换自动在 $p\_i \ge 1.0$ 处饱和到 `INT32_MAX`（$2^{31}-1$），使行总质量 $Z\_p = \sum\_i w\_i$ 既不溢出 `uint32` 又受限于 `REJECTION_MAX_MASS` $= 3 \times 10^9$，从而保证交叉乘积 $Z\_p \cdot Z\_q \le 9 \times 10^{18} < 2^{63} - 1$ 在 `int64` 内严格无溢出。

**两级折叠搜索（`random_sampling_tl`）**：面对大词表（`vocab_size >= 8192` 取 `THREADS=256, BD=2048`），第一级按步长 $B\_D$ 折叠累加得到 $B\_D$ 个通道和 $\text{acc}[k] = \sum\_m w\_{k + m B\_D}$，经 `block_cumsum` 构造整数 CDF 后抽 $r \in [0, Z\_p)$ 并并行二分出通道 $k\_0$ 与余数 $r\_2$；第二级 `sample_select` 仅稀疏回读该通道的 $N\_{\text{slots} } = \lceil V / B\_D \rceil$ 个元素（129,280 词表仅 64 项），再做一次局部前缀和即可精确落位 $k\_0 + m \cdot B\_D$。

### 4.3 定点数二叉树耦合拒绝采样

传统投机验证在拒绝草稿 $x$ 后需从 $\operatorname{norm}(\max(0, p - q))$ 重采样，浮点实现既受 $p\_i \approx q\_i$ 相消误差困扰，又因残差归约顺序破坏批不变性，还往往需要二次全词表扫描。DeepInfer 在 `deepinfer/model_executor/layers/tilelang_ops/cuda/random_sampling.py` 的 `rejection_offset` 与 `rejection_select` 中用**纯整数二叉树高度配对**给出了一个优雅解。

设目标与草稿定点权重为 $p\_i, q\_i$，总质量 $Z\_p = \sum\_i p\_i$、$Z\_q = \sum\_i q\_i + q\_{\text{out} }$。其中 $q\_{\text{out} }$ 即 `draft_outside_mass`：开启 `DEEPINFER_SAMPLER_FORCE_TOPK` 时，若草稿与目标 top-k 集合不重合，`remap_draft_topk` 将所有落在目标 top-k 之外的草稿定点质量打包到词表末尾的虚拟叶子 $x = -1$（$p\_{\text{out} } = 0, q\_{\text{out} } > 0$）。在补齐为 2 的幂次 $T$ 的虚拟叶序上，定义精确 `int64` 高度曲线：

$$
H(k) = Z_q P(k) - Z_p Q(k), \qquad P(k) = \sum_{j < k} p_j, \quad Q(k) = \sum_{j < k} q_j
$$

曲线天然首尾闭合 $H(0) = H(T) = 0$；单叶高度变化 $\Delta H(i) = Z\_q p\_i - Z\_p q\_i$ 将词表分为**上升叶**（$\Delta H > 0$）与**下降叶**（$\Delta H < 0$，含虚拟叶 $x=-1$）。验证草稿 $x$ 时，记 $p^\* = Z\_q p\_x$、$q^\* = Z\_p q\_x > 0$，在子流 `3 * pos + 2` 抽取均匀整数 $s \in \lbrace 0, \dots, q^\* - 1 \rbrace$：

- 若 $s < p^\*$，直接**接受** $x$，精确接受率为 $\min(p^\*, q^\*) / q^\* = \min(1, (p\_x / Z\_p)/(q\_x / Z\_q))$；
- 若 $s \ge p^\*$，触发**拒绝**（此时 $x$ 必为下降叶），核函数按防溢出拆分计算目标配对高度 $h \in [H(\text{leaf}+1), H(\text{leaf}))$：

$$
\begin{aligned}
q_{\text{height} } &= Z_p Q(\text{leaf} + 1) - s \\
h &= Z_q P(\text{leaf}) - q_{\text{height} } = H(\text{leaf} + 1) + (s - p^*)
\end{aligned}
$$

随后核函数在隐式二叉树上执行两步精确查找：

1. **兄弟子树攀升**：从 `leaf` 出发逐层检查兄弟子树外端点（先在候选组的共享内存前缀 `candidate_p_prefix`/`candidate_q_prefix` 攀升 $\log\_2 M$ 层，未命中再跨组边界 `p_cdf`/`q_cdf` 攀升 $\log\_2 B\_D$ 层）。当兄弟子树 $[lo, hi)$ 满足严格上穿条件 $H(lo) \le h < H(hi)$ 时立即停止；由 $H(0) = H(T) = 0$ 保证，攀升在到达根节点前必定终止。
2. **32 路 Warp-Ballot 二分下探（`_rejection_warp_child`）**：单个 Warp 的 32 条线程并行探测区间内 31 个等分点，通过 `T.ballot(above or lane >= parts)` 生成位图并以 5 层展开位运算每步将区间收缩 $32\times$。对 129,280 词表（$B\_D=2048, M=64$），至多 $\lceil \log\_{32} 2048 \rceil = 3$ 轮即可定位命中组 `selected_group`；`rejection_select` 再仅稀疏回读该组 64 个槽位计算局部 `local_cdf`，至多 2 轮定位唯一满足 $H(y) \le h < H(y+1)$ 的上升叶 $y = \text{offset} + lo \cdot B\_D$。

每个联合状态 $(x, s)$ 等概率为 $(q\_x / Z\_q) \cdot (1 / (Z\_p q\_x)) = 1 / (Z\_p Z\_q)$，而二叉树高度配对在下降段单位高度与上升段单位高度之间建立严格 1-to-1 双射：任意上升叶 $y$ 除被直接接受的 $q\_y / Z\_q$ 外，恰好承接 $(Z\_q p\_y - Z\_p q\_y) / (Z\_p Z\_q)$ 的拒绝质量，最终输出分布严格等于 $p\_y / Z\_p$。整个过程共享内存仅约 17 KiB、零全局临时显存，并已在 `test_rejection_sampling_exhaustive` 中通过穷举全离散状态空间验证。

## 5. 异步编译与投机感知的结构化输出（Structured Outputs）

### 5.1 NUMA 绑核后台编译与超时隔离

结构化输出（JSON Schema / Regex / EBNF）的文法编译耗时可达数秒，绝不能阻塞主调度循环。`LLMEngine` 懒初始化 `SOMatcherBuilder`（`deepinfer/structure_output/so_matcher_builder.py`），从 `get_idle_cpus(self.driver_gpu_id)` 分配专用核（默认 `DEEPINFER_SO_BUILDER_CPUS = 4`），为线程池内每个工作线程单独执行 `os.sched_setaffinity(0, bind_cpus)`（PID `0` 仅绑当前线程，不动主线程）与 `bind_memory_numa`。`XGrammarCompiler`（`deepinfer/structure_output/compiler.py`）默认启用 10 GiB 上限的缓存（`DEEPINFER_XGRAMMAR_CACHE_LIMIT_BYTES`，显式规避 CVE-2025-32381 无界缓存 OOM 风险，并配 `DEEPINFER_XGRAMMAR_DISABLE_CACHE` 开关）。

请求经 `LLMEngine.add_request` 走 `so_matcher_builder.submit(seq, so_args, _enqueue)` 异步提交，不阻塞入队；后续在每步的 `pre_sampler_sync()` 中由 `so_matcher_builder.pump()` 调 `XGrammarMatcherFuture.try_result()` 非阻塞收割。编译超时（`DEEPINFER_XGRAMMAR_TIMEOUT = 20s`）或运行期异常统一降级为 `aborted_matcher` 并将 `so_status` 置 `-1`（`SequenceStatus.FINISHED_SO_FAILED`），将故障严格隔离在单请求内，避免在 CP rank 0 采样热路径抛异常拖死整个 NCCL 组。`so_status` 严格遵循 `0`（未激活）$\to$ `1`（`is_last_prompt_chunk` 边界激活）$\to$ `2`（Decode 活跃）$\to$ `-1`（中止），且 `Scheduler::_preempt` 禁止重算已激活 SO 的被抢占请求。

### 5.2 KMP 触发器、投机前瞻回滚与图内条件 Bitmask

面向思维链后接结构化片段的场景，`XGrammarMatcher`（`deepinfer/structure_output/matcher.py`）使用 KMP 失配数组 `_kmp_failure` 跟踪 `trigger_token_ids`：触发前保持无约束；若期间先出现了 `bound_token_id`，则由 `fill_vocab_mask` 输出单比特掩码强制补齐剩余 trigger 前缀，再移交 XGrammar 自动机；接受 EOS 后切换为全 1 `mask_after_eos`。

为适配 DFlash 投机解码，`InnerMatcher` 初始化时配置 `MAX_ROLLBACK_TOKENS = DEEPINFER_USE_NEXTN_DECODE + 2`，`XGrammarMatcher` 同步记录 `_progress_history` 与 `tokens_after_bound`。每步解码在 `SoMaskBuffer.prepare_so_masks`（`deepinfer/structure_output/mask.py`）中按三步完成前瞻填充：

1. 先用 C++ 快路径 `prepare_so_rows`（`csrc/engine/prepare_sample.cpp`）扫描 `seq_metadata_list`，若批内无 `so_status > 0` 的请求直接返回 `None`，对普通流量零开销；
2. 对活跃请求先喂入上步已提交的 `last_accepted_token + [last_output_token]`，填充 `bitmask[row_base]` 并置 `row_mask[row_base] = True`；
3. 顺次试探喂入草稿 `last_next_n_token`，在 `k + 1 < seqlen_q` 且合法时继续填写 `bitmask[row_base + k + 1]` 与 `row_mask`，遇非法草稿立刻 `break`，随后立即调用 `matcher.rollback(num_accepted_steps)` 还原自动机与 KMP 状态，等待 GPU 验证结果落地。

最终在 Target Sampling 捕获图内，TileLang 核 `apply_token_bitmask_tl`（`deepinfer/model_executor/layers/tilelang_ops/structure_output.py` 与 `cuda/structure_output.py`，128 线程、`block_size = 8192`）在入口先判断 `if row_mask[pid_n]:`——非活跃行直接早退，不触发任何 PCIe host 读取与 logits 写入；活跃行则通过 `MappedHostMemoryTensor` 直读 pinned `SoMaskBuffer.bitmask` 到共享内存，并仅对禁用词写回 `-inf`。

## 6. 小结与下篇预告

DeepInfer 的极致运行时把四套看似独立的技术拧成了一根绳：**统一 ZOS** 以四阶段异步流水和 GPU 就地元数据修正消除了主机气泡；**三层共享池图捕获与 `MappedHostMemoryTensor`** 让主模型、目标验证与 DFlash 草稿在同一显存池上无拷贝连续回放；**`DEEPINFER_BATCH_INVARIANT` 与定点数二叉树耦合拒绝采样** 在不牺牲吞吐的前提下守住了比特级确定性；**NUMA 隔离、可回滚的条件 Bitmask** 则让结构化输出平滑嵌入了投机与图执行体系。

至此，单引擎实例的内部架构已全部展开。下一篇[DeepInfer 源码解析 05：Wide-EP、Mega-MoE、在线 EPLB 与 Mirror-CP](/blog/2026/12/08/deepinfer-05-wide-ep-mega-moe-eplb/)将把视角放大到多机多卡，拆解 DeepInfer 如何在大规模专家并行与长上下文并行下压榨集群互联带宽。
