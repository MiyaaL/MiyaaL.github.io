---
title: "DeepInfer 源码解析 05：Wide-EP、Mega-MoE、在线 EPLB 与 Mirror-CP"
date: 2026-12-08 12:04:00 +0800
description: "拆解 DeepInfer 面向超节点的去 TP 并行拓扑、Mega-MoE 与 DeepEP-V2 双后端、全设备在线 EPLB 与 UDMA 换权，以及 Zigzag Mirror-CP 与 C2/YOCO 的协同设计。"
tags: [LLM, Inference, DeepInfer]
math: true
mermaid: true
---

[上一篇](/blog/2026/12/08/deepinfer-04-zos-graphs-determinism/)讨论了 DeepInfer 在单引擎层面如何用零开销调度（ZOS）、CUDA Graph 与批不变算子消除主机空泡和数值抖动。当 DeepSeek-V4.1-Flash 部署到 64 至 128 卡超节点集群后，端到端性能的决定因素迅速转向跨卡并行拓扑、MoE 通信融合、专家负载偏斜以及超长序列切分。

本文以 `deepseek-ai/deepinfer`（`main` 分支，commit `68f0edb`）为基线，沿着**并行拓扑 → MoE 双执行后端 → 全设备在线 EPLB → Zigzag Mirror-CP 协同**四条主线，解析 DeepInfer 面向超节点的分布式工程实现。

<!--more-->

## 1. 去 TP 的四维并行拓扑与生产权衡

### 1.1 四类进程组与无张量并行抽象

DeepInfer 在 `deepinfer/config.py` 的 `ParallelConfig` 中彻底移除了 Tensor Parallelism（TP），仅保留四维并行：`data_parallel_size`（DP）、`context_parallel_size`（CP）、`expert_parallel_size`（EP）和 `engram_parallel_size`（ENP），并将 `model_parallel_size` 直接定义为 `context_parallel_size`。这一约束贯穿模型执行层：`deepinfer/model_executor/layers/linear.py` 仅提供整权重复制的 `ReplicatedLinear`，`vocab_parallel_embedding.py` 中的 `VocabParallelEmbedding` 与 `ParallelLMHead` 同样校验整表维度，不做权重切分。

并行规模满足简洁的整除约束：缺省时 `dp = max(1, ep // cp)`、`enp = cp * dp`，总卡数 `world_size = max(cp * dp, enp)`，要求 `(cp * dp) % ep == 0` 且 `world_size` 同时整除 `cp * dp` 与 `enp`。在 `deepinfer/model_executor/parallel_utils/parallel_state.py` 中，`ParallelProcessGroup.create_process_groups` 用 `rearrange` 编排设备组（NCCL/HCCL）及对应 Gloo 控制组（`cpu_dp_group`、`cpu_cp_group`、`cpu_ep_in_dp`），让通信最密集的 `cp`、`ep`、`enp` 均优先占据连续 rank，将高频流量锁在机内或同一超节点 Scale-Up 域：

| 进程组 | 切分对象 | rank 编排规则 | 生产 Prefill | 生产 Decode |
| --- | --- | --- | --- | --- |
| Attention DP（`dp`） | 请求批次与注意力副本 | `(replica dp cp) -> (replica cp) dp` | DP2–8（最小可行值） | DP64–128（与 EP 对齐） |
| Context Parallel（`cp`） | Prefill 序列维度 | `(dp cp) -> dp cp`（连续 rank） | 线上暂未启用（CP1） | 恒为 CP1（启用时复制注意力） |
| Expert Parallel（`ep` / `ep_in_dp`） | MoE 物理路由专家 | 连续 `ep_size` 个 rank（满员复用 `world`） | EP2–8（最小可行值） | Wide-EP 64–128 |
| Engram Parallel（`enp`） | Engram N-gram 词表 | `(replica enp) -> replica enp` | ENP8 | 与 DP/EP 同规模 |

当 `cp_size > 1` 时，`create_process_groups` 还在 `cpu_cp_group` 上创建 8 MiB（`8 << 20`）共享内存环形队列 `MessageQueue`（`PG.mq`），供 `cp_broadcast_object` 低延迟广播控制面指令与非张量元数据。

### 1.2 异步通信组预热、`_DeviceFence` 与零拷贝元数据广播

在 64–128 卡规模下，同步预热全部 NCCL/HCCL 通信器会拉长启动时间。`WorkerBase.init_dist`（`deepinfer/worker/base.py`，调用 `_init_distributed_environment`）先用 Gloo 建组，再以 `async_start=True` 调用 `init_parallel_groups`，通过 `PG.start_device_groups(async_start=True)` 拉起守护线程 `device-groups`。该线程按模型加载的实际消费顺序 `(enp, ep, cp, ...)` 依次发射单元素 `dist.all_reduce` 预热惰性通信器，与权重加载重叠。即便 `enp` 或 `ep` 大小为 1，代码也强制预热（`value.size() > 1 or value is self.enp or value is self.ep`），因为 DeepEP 会直接读取底层通信器指针。

为防止后台预热与主线程构造跨卡缓冲（`EPBuffer`、`CPManager`、`EngramBuffer`、`SymmBuffer`）并发踩踏，`parallel_state.py` 引入两层协调机制：

- **按组就绪 `Future`**：`device_group_ready` 为 `enp`、`ep`、`cp`、`ep_in_dp` 维护独立 `Future`，消费者调用 `PG.wait_device_groups(group)` 只等待目标组就绪。
- **跨 rank 五状态栅栏 `_DeviceFence`**：状态机流转于 `IDLE`、`REQUESTED`、`PAUSED`、`COMPLETED`、`RESUMED`，并经默认 Gloo 组执行 `dist.all_reduce(..., MIN)` 达成全局一致。主线程进入 `with PG.device_fence():` 构造设备缓冲时，后台线程会在 `_background_device_job` 检查点齐步挂起，待缓冲创建完毕再统一恢复。

控制面元数据分发由 `deepinfer/model_executor/parallel_utils/communication_op.py` 的 `broadcast_tensor_dict` 承担。`_try_pack_shared_storage` 检测待广播的 CUDA 张量是否连续且共享同一块 `untyped_storage()`（如 `copy_streams.h2d_batch` 按 256 B 对齐打包的元数据）。命中即走 `"packed"` 零拷贝快路径：将共享存储暴露为单一 `uint8` 视图，经共享内存发送偏移规格后用**一次** `dist.broadcast` 发完，接收端按偏移直接 `.set_` 还原；未命中则回退 `"multi"` 路径，经 `cp_broadcast_multi_tensor`（底层 `dist._broadcast_coalesced`，临时缓冲上限 32 MiB）合并广播，消除逐张量集合通信发射开销。

### 1.3 第一性原理权衡：Prefill 极小 EP、Decode 超节点 Wide-EP 与暂弃 TP/CP

`doc/inference_deployment_qa.md` 总结了线上大集群（单集群日处理 155 万亿 token；离峰收入 SM100 为 47.5 美元/卡时，Ascend 950DT-PC16 UBL128 为 17.6 美元/卡时）的并行决策逻辑：

- **Prefill 选最小可行 EP/DP（EP2–8，SM100 基准 4 卡、Ascend 950 基准 8 卡）**：Prefill 每步输入数万 token，单个专家已处于计算受限区。缩小 DP/EP 组同时改善 DP 与 EP 均衡并减少 NVLink 流量。
- **Decode 选超节点满配 Wide-EP（EP64–128）**：Decode 阶段的 MoE 高度受限于 HBM 访存带宽。扩大 EP 后，每卡仅存约 $1 / \text{EP}$ 的专家权重，同时跨卡汇聚 $\text{EP}$ 倍批次，大幅降低单步权重搬运量并抬升算术强度，配合在线 EPLB 显著拉高吞吐（TPS）。
- **EP32 后收益趋缓与整超节点独占**：当算术强度跨过访存墙进入计算受限区，继续增大 EP 引入的同步与通信开销开始抵消带宽收益；同时，超节点内多作业共享 NVLink 会产生严重干扰，将整台 64–128 卡超节点划给单一 EP 组可彻底消除作业间争用。
- **放弃 TP**：在单卡 HBM 装得下模型且满足延迟 SLA 时，TP 的高频层内 All-Reduce 纯属额外损耗。
- **CP 完备实现却暂未线上开启**：CP 切分长序列可压低长尾 TTFT 并替代原 DP 负载均衡，实测端到端最多比纯 DP 慢 5%。但 V4.1 即使全量 Cache Miss 下长尾 TTFT 依然可接受；更重要的是，**CP 改善了 DP 均衡，实践中却倾向于恶化 EP 均衡**，且引入额外的核函数、通信与 CPU 开销。
- **Engram（ENP）的异构存储**：沿词表维跨 ENP 切分。GPU 侧每卡把 `1/ENP` 词表驻留本地主机内存并注册 RDMA，前向伊始由核函数发起单边 RDMA 读在后台拉入显存，缩放因子留显存走 NVLink；Ascend NPU 侧通过 `DEEPINFER_ENGRAM_FORCE_GPU_STORAGE` 将 Engram 全量驻留设备显存。

## 2. 双 MoE 后端：Scale-Up 域内 Mega-MoE 与跨机 DeepEP-V2

### 2.1 `TopKGate`、MXFP4 路由专家与复制共享专家

`deepinfer/model_executor/models/v4_modules/moe.py` 定义了四层专家计数语义：逻辑专家 `logical`（门控输出维）、冗余副本 `extra`（由 `model_loader._configure_moe_redundancy` 向上补齐）、物理槽位 `physical = logical + extra`，以及本卡持有数 `local = physical // ep_size`。每个 MoE 层包含三部分：

1. **多模态双偏置路由 `TopKGate`**：路由矩阵 `Wgate` 始终为 BF16 `ReplicatedLinear`（不量化），并持有文本偏置 `e_score_correction_bias` 与图像偏置 `e_score_correction_bias_vl`（均为 FP32，经 `images_seq_mask` 切换）。`v4_modules/mlp.py` 的 `DeepseekMoE.gate_forward` 调用单个融合核函数 `deep_gemm.bf16_mega_gate`，一步完成 BF16 路由 GEMM、文本/VL 偏置选择、`sqrtsoftplus` 打分、`noaux_tc` Top-K 归一化、`valid_token_mask` / `gate_force_random` 掩码，以及查表 EPLB 的 `logical_to_physical_map` / `logical_count` 输出物理槽位号。
2. **MXFP4 路由专家**：`ParallelRoutedLinear` 按 `local` 槽位切分；以 V4.1-Flash（`config.json`）为例，主模型每层含 384 个逻辑路由专家（Top-6，`routed_scaling_factor = 1.5`，`hidden_size = 5120`，`moe_intermediate_size = 2304`，`swiglu_limit = 10.0`），生产精度采用 FP8（E4M3，per-32 UE8M0）激活配 MXFP4（E2M1，per-32 UE8M0）权重，即 `mma_type = "fp8xfp4"`（亦支持 `fp8xfp8` 与 `bf16xbf16`）。
3. **复制共享专家**：`ReplicatedSharedExpert` 将 `n_shared_experts`（V4.1-Flash 为 1）个共享专家沿中间维直接拼接，并在每个 EP rank 全量复制。

### 2.2 域内融合路径：Mega-MoE 与零拷贝 `SymmBuffer` 契约

`DeepseekMoE.__init__` 依据互联拓扑自动选择后端：

```python
self.use_mega_moe = (
    (PLATFORM.is_gpu or self.mma_type == "fp8xfp4")
    and self.mma_type in ("fp8xfp4", "fp8xfp8", "bf16xbf16")
    and PG.is_within_nvl_domain(PG.expert_parallel_group())
)
```

`PG.is_within_nvl_domain` 在 NPU 上恒为 `True`，在 CUDA 上通过 `deep_ep.get_physical_domain_size(group)[1]` 判断 EP 组是否完全处于同一 NVLink Scale-Up 域内。域内场景下，无论 EP 大小或 batch 大小，Mega-MoE 均显著快于非融合实现，其核心来自三处紧耦合优化：

- **`SymmBuffer` 去重与跨模型别名（`parallel_utils/userbuffer.py`、`models/deepseek.py`）**：`userbuffer.allocate_sym_buffer` 按 `_SymBufferSpec` 缓存对称显存。主模型 40 个同构层复用同一 `deep_gemm.SymmBuffer` 实例；而 3 层投机解码草稿层（`models/mtp/dflash.py` 与 `models/decoder_layer.py` 中的 `DFlashDecoderLayer`）采用更轻量的异构 MoE（128 路由专家、Top-3）。为此，`DeepseekForCausalLM.allocate_userbuffer` 先遍历 `self.model.layers` 再遍历 `self.MTP_module.moe_layer_list()`，确保主模型先分配最大基础缓冲，DFlash 调用时自动将其作为 `base` 传入并仅创建轻量视图共享底层存储，零额外对称 HBM 开销（退出时 `userbuffer.close()` 按逆序先销毁视图再释放基础缓冲）。首次分配时还在 GPU 上预调用 `get_balanced_sm_locality_domains()`，避免 CUDA Graph 捕获期触发隐式同步。
- **来自 `mega_mhc` 与 `bf16_mega_gate` 的零拷贝输入（`v4_modules/hc.py`、`v4_modules/mlp.py`）**：`HCLayerMixin.ffn_norm_forward` 向 `mlp.fused_norm_cast_kwargs(num_tokens)` 查询目标地址。启用 FP8 激活的 Mega-MoE 时，该函数直接交出 `sym_buffer.x[:num_tokens]`、`sym_buffer.x_sf[:num_tokens]` 以及共享专家缩放因子 `sym_buffer.shared_l1_acts_sf[:num_tokens]`（配 `get_block_m_for_mega_moe` 块大小）。`deep_gemm.mega_mhc` 在单核内完成上层 HC post、本层 HC pre、RMSNorm 与 MXFP8 量化，原地落盘对称缓冲（`mega_moe_forward` 以 `data_ptr()` 断言零拷贝）；`bf16_mega_gate` 同样通过 `out=(sym_buffer.topk_idx[:num_tokens], sym_buffer.topk_weights[:num_tokens])` 原地写路由结果。
- **单核融合执行**：加载后经 `_convert_mega_moe_weight`（`deep_gemm.transform_weights_for_mega_moe`）重排权重布局；前向时单个 `deep_gemm.fp8_fp4_mega_moe` 核函数融合跨卡对称内存 Dispatch、路由专家 L1/SwiGLU（带 `activation_clamp`）/L2、共享专家计算、EPLB `cumulative_local_expert_recv_stats` 累加与跨卡 Combine（Ascend Decode 额外传 `low_latency=True`）。

### 2.3 跨机回退路径：DeepEP-V2 与 `limit_num_sms` 重叠

跨出 Scale-Up 域后，`DeepseekMoE` 回退至 `deep_ep.EPBuffer`（`allow_hybrid_mode=True`；若同时启用 `DEEPINFER_BATCH_INVARIANT` 与在线 EPLB 重排，则关闭 `allow_multiple_reduction` 保确定性），并自动将通信 SM 限额 `DEEPINFER_USERBUFFER_COMM_SMS` 封顶在 `device_num_sms - min(32, device_num_sms // 4)` 以留足计算资源。

核心流水线落在 `DeepseekMoE.forward` 中：

```python
combine_pre_evt = self.ep_buffer.capture()
with limit_num_sms(envs.DEEPINFER_USERBUFFER_COMM_SMS, enabled=PLATFORM.is_gpu):
    shared_out = self.shared_forward(hidden_states)
event_overlap = self.combine(
    moe_out_hidden,
    shared_out,
    handle,
    combine_pre_evt,
)
moe_combined_hidden, _combined_topk_weights = event_overlap.current_stream_wait()
```

这段调用链把通信与共享专家计算严密叠合：

1. `ep_buffer.dispatch(..., defer_epilogue=True, do_expand=True, use_tma_aligned_col_major_sf=True, async_with_compute_stream=True)` 分发 token 并累加 `expert_count`（GPU 紧凑 Prefill 与全部 Decode 均关闭 `do_cpu_sync`）。
2. `routed_experts_forward` 以两段 `deep_gemm.m_grouped_fp8_fp4_gemm_nt_contiguous(..., use_psum_layout=True)` 夹着融合 `swiglu_forward_and_per_token_cast` 算完路由专家输出 `moe_out_hidden`。
3. 随即捕获 `combine_pre_evt`，并在 `with limit_num_sms(DEEPINFER_USERBUFFER_COMM_SMS):` 内临时下调 `deep_gemm` / `tile_kernels` 的 SM 配额运行 `shared_forward`。紧接着 `self.combine` 在通信流异步启动 Combine，它**仅等待 `combine_pre_evt`** 而不等待 `shared_forward`，从而与共享专家计算在硬件 SM 空间真正并发。
4. 由于 `combine` 传入 `defer_epilogue=True` 与 `bias=shared_out`，读取 `shared_out` 并做残差加和的尾声被推迟到 `event_overlap.current_stream_wait()`，在计算流上无缝接在 `shared_forward` 之后。

| 维度 | Mega-MoE（Scale-Up 域内） | DeepEP-V2（跨机 / 回退） |
| --- | --- | --- |
| 通信缓冲 | `deep_gemm.SymmBuffer`（主模型与 DFlash 别名复用） | `deep_ep.EPBuffer`（`allow_hybrid_mode=True`） |
| 输入契约 | `mega_mhc` / `bf16_mega_gate` 原地直写（零拷贝） | 经 `dispatch(..., defer_epilogue=True)` 搬运展开 |
| 路由专家算子 | 融合于单核 `fp8_fp4_mega_moe` / `bf16_mega_moe` | 两段 `m_grouped_fp8_fp4_gemm_nt_contiguous` + 融合 SwiGLU |
| 共享专家重叠 | 单持久核内融合调度 | `limit_num_sms` 限额计算流与 `combine` 并发，`bias` 延迟尾声加和 |
| EPLB 统计 | `fp8_fp4_mega_moe` 累加 `expert_count` | `ep_buffer.dispatch` 累加 `expert_count` |

## 3. 全设备驻留的在线 EPLB：图内统计、分布式求解与多硬件原地换权

Wide-EP 把单卡专家权重切薄的同时也成倍放大了热点偏斜的木桶效应。DeepInfer 在 `deepinfer/model_executor/eplb/` 中实现了完全驻留设备端、零主机同步且对 CUDA Graph 透明的在线专家负载均衡（EPLB）。

### 3.1 生产参数、实测均衡度与图内零同步环形统计

`doc/inference_deployment_qa.md` 给出了线上配置及实测 `moe_lb`（最慢 rank 负载与均值之比）：

- **Prefill**：每卡起步 4 个冗余专家（经 `resolve_num_extra_experts` 向上补齐至 `ep_size` 整倍），统计窗口 100 步、重排周期 1,000 步，实测 `moe_lb` 为 **1.045（EP2DP2）至 1.074（EP4DP4）**。
- **Decode**：每卡起步 1 个冗余专家（如 EP64 配 384 个逻辑专家补齐至 448 物理槽位，即每卡 7 个路由专家，不含共享专家），统计窗口 1,000 步、重排周期 10,000 步，实测 `moe_lb` 为 **1.090**。

在 `eplb/__init__.py` 中，首次重排被提前至重排周期的 $1/4$（`max(1, interval // 4)`）以尽早纠正冷启动偏斜；`DeepseekForCausalLM._init_eplb` 将同构 MoE 层按 `(专家计数, 权重形状与 dtype, ep_group)` 归组，由 `ExpertLoadBalancerManager` 分别驱动，从而原生支持主模型与异构 DFlash 层共存。

Decode 阶段最后一层 MoE 末尾通过 `_finish_decode_step` 调用 `expert_lb.update_step(False)`，把单 CTA 的 TileLang 核函数 `update_eplb_step`（`tilelang_ops/update_eplb_step.py`、`tilelang_ops/cuda/update_eplb_step.py`）直接捕获进 Decode CUDA Graph。每次重放时，单核内完成四步操作：把 `expert_count` 拷贝入环形窗口 `_expert_count_window[window_index]`、在 warp 内按层归约写入 `_local_tokens_per_step[stat_index]`、原地清零 `expert_count`，并模加推进两个环形索引，全程零主机同步。预热、Graph 捕获与显存 Profiling 均包裹于 `@eplb.preserve_statistics()`，进出时原地快照并还原这 5 个设备张量，避免虚拟流量污染窗口。

### 3.2 分布式 GPU TileLang 求解器与图指针保持

周期到达触发 `_rearrange_experts()` 后，整个统计聚合、布局求解与路由切换全部留在 GPU/NPU 上执行，历史表永不回传 CPU。

**按层分摊归约**：`_aggregate_local_history()` 按 `owner = layer % ep_size` 逐层归属，复用单层 `[H, E]` 的 `scratch` 缓冲做 `scatter_add_` 与 `dist.reduce`，避免显存中物化 `[H, L, E]` 全层张量，并把求解算力均摊至所有 EP rank。

**阶段一：`eplb_replicate`（热点贪心复制）**：记历史窗口 $H$ 步内逻辑专家负载为矩阵 $c$、当前副本数为向量 $n$。逐轮增配 $P - E$ 个冗余副本时，核心观察在于：对任意一步 $t$，只有给该步峰值专家增配副本才能压低该步峰值，其边际收益由第一大值 $m_1$ 与次大值 $m_2$ 决定：

$$
\begin{aligned}
\min_{\lbrace n_e \rbrace} \sum_{t=1}^{H} \max_{e \in \lbrace 0, \ldots, E-1 \rbrace} \frac{c_{t, e} }{n_e},
\qquad
\sum_{e=0}^{E-1} n_e = P,
\\
e_1 = \arg\max_{e} \frac{c_{t, e} }{n_e},
\qquad
\Delta g_{t, e_1} = m_1 - \max\left(m_2,\ \frac{c_{t, e_1} }{n_{e_1} + 1}\right).
\end{aligned}
$$

在 `tilelang_ops/cuda/eplb_schedule.py` 中，`eplb_replicate_gain_tl` 将 $H$ 步分为最多 128 个 chunk，每步仅更新共享内存单槽 `gain_s[e1]`（配 `arange(E) * 1e-4` 确定性破平）；`eplb_replicate_apply_tl` 归约各 chunk 选出胜者并原地更新映射与计数。

**阶段二：`eplb_batch_greedy`（逐 step 峰值最小化排布）**：当每卡容纳多个物理专家时，`eplb/policy.py` 先按每副本历史总负载降序排列，再逐个指派到未满 rank，最小化各步最慢 rank 负载之和：

$$
\min_{\pi} \sum_{t=1}^{H} \max_{r \in \lbrace 0, \ldots, R-1 \rbrace} \sum_{p \in \pi^{-1}(r)} \frac{c_{t, e(p)} }{n_{e(p)} },
\qquad
\lvert \pi^{-1}(r) \rvert = \frac{P}{R}.
$$

`eplb_batch_greedy_score_tl` 按 `(layer, rank)` 并行计算候选得分（满员 rank 置 $+\infty$），`eplb_batch_greedy_place_tl` 选出最优 rank 并按 512 步分块并行更新 `loads` 与 `peaks`。CUDA 侧借助 `T.pdl_sync()` / `T.pdl_trigger()`（Programmatic Dependent Launch）流水化相邻 kernel；构造逆映射时，`policy.py` 特意采用 `indices.to(torch.float32).argsort(-1)` 以规避 Ascend 上 `int64 argsort` 回落到 AI CPU。

**单次聚合与图指针保持**：`schedule_experts_distributed()` 将三张表拼接成一块连续张量，单次 `dist.all_gather_into_tensor` 还原全局层序。换权完成后，`_rearrange_experts()` 对 `physical_to_logical_map`、`logical_to_physical_map`、`logical_count` 执行**原地 `.copy_()`**，使已捕获 CUDA Graph 中 `bf16_mega_gate` 绑定的设备指针无缝指向新路由表，无需重建任何计算图。

### 3.3 单层镜像原地换权：NVLink `symm_mem`、Ascend 950DT 多链路 UDMA 与跨机 P2P

拿到新布局后，`eplb/shuffle.py` 需原地重排各层的 `gate_up_proj_weight`、`down_proj_weight` 及其缩放因子 `sf`（通信前将 `.mT` 存储转回连续行布局）。为避免双倍显存占用，系统只分配**单层权重大小**的镜像缓冲并逐层复用。

对于 Scale-Up 域内换权，`_IntranodePlan.prepare` 单次扫描路由表，将本卡目标槽位拆为三类无冗余操作：

- `intra_copies`：本卡旧权重即可满足的槽位，直接从本地镜像拷贝至目标槽位（原位不变则跳过）；
- `routes`：本卡缺失的每个逻辑专家仅选一个远端 `(src_rank, src_slot)` 代表拉取，多发送端时用确定性函数 `_paired_sender` 均匀分摊带宽；
- `local_fills`：若本卡需要同一缺失专家的多个副本，待代表槽位拉回后在本地再复制，杜绝重复跨卡传输。

针对不同硬件与拓扑，`eplb/shuffle_ops.py` 与 `csrc/eplb/asc/udma_copy.{cpp,asc}` 实现了三套后端：

- **CUDA 域内 `IpcShuffleOps`**：通过 `torch.distributed._symmetric_memory`（`symm_mem.empty` + `rendezvous`）为单层权重建立 NVLink 对称镜像；每层拷贝本卡权重入镜像并 `dist.barrier` 后，直接以 `weight[dst].copy_(peer_mirror[src])` 完成远端读取。
- **Ascend 950DT 域内 `NpuUdmaShuffleOps`**：基于 `aclshmem` 的 **UDMA** 单边读取。初始化阶段，`configure_mirrors` 汇总所有同构布局组的 2 MiB 对齐容量，rank 0 广播 bootstrap `uid` 共建进程级对称堆，`_mirror_layout` 将单层多张量紧凑打包为连续字节缓冲。`configure_udma` 按规模自适应配置 QP：**单机（`peer_count <= 8`）使用 4 个直连 MESH QP**（`qp_idx == 0` 绑定 `ACLSHMEM_NET_LAYER_0`，其余 3 个绑定 `ACLSHMEM_NET_LAYER_1`），**跨机（`peer_count > 8`）切为 1 个 CLOS QP** 转按 peer 并行。运行时，`prepare_dynamic_table` 将 `routes` 按 peer 分组并按字节数降序排序（每片基准 `DESCRIPTORS_PER_SLICE = 14`，让大权重均匀分摊至多个 QP），打包成紧凑 SoA 描述符表经 pinned memory 异步传卡，在专用 `_remote_stream` 上发射 `eplb_udma_fused_peer_dynamic_get_kernel`：每个 AI Vector core block 独占一个 `(peer, qp_idx)`，通过 `remote_heap + (src - local_heap)` 换算对端注册地址，跨步调用 `aclshmemi_udma_read` 并 `aclshmemx_udma_qp_quiet`。`_shuffle_layer_intranode` 趁 `_remote_stream` 执行远端 UDMA GET 时，在主计算流并行完成 `intra_copies`；而 `remote_read` 返回的 `wait()` 闭包会显式捕获 `table` 引用直至 `current.wait_stream(remote)` 汇合，防止内存分配器在 UDMA 核函数尚未读完前提前回收描述符表，汇合后再执行 `local_fills` 与 `aclshmemx_barrier_all_on_stream`。
- **跨机回退 `expert_model_parallel_shuffle_inplace`**：当 EP 跨越 Scale-Up 域时，使用单层 `recv_buffers` 配合按 `(rank_diff % DEEPINFER_REARRANGE_P2P_GROUPS)` 分桶的 `dist.batch_isend_irecv` 分批点对点换权。

```mermaid
flowchart TD
    A["mega_mhc (HC post+pre+RMSNorm+MXFP8)"] -->|"原地写 x / x_sf / shared_l1_acts_sf"| B["deep_gemm.SymmBuffer (主模型与 DFlash 别名复用)"]
    C["bf16_mega_gate (BF16 路由+双偏置+EPLB 映射)"] -->|"原地写 topk_idx / topk_weights"| B
    B --> D["fp8_fp4_mega_moe (单核融合 Dispatch+Routed+Shared+Combine)"]
    D -->|"累加 expert_count"| E["update_eplb_step (CUDA Graph 内环形统计, 零主机同步)"]
    E -->|"满重排周期"| F["分布式 TileLang 求解 (eplb_replicate + eplb_batch_greedy)"]
    F --> G["单层镜像原地换权 (_IntranodePlan: intra_copies / routes / local_fills)"]
    G --> H1["CUDA 域内: symm_mem NVLink IPC"]
    G --> H2["Ascend 950DT: aclshmem 多链路 UDMA (4 MESH QP / 1 CLOS QP)"]
    G --> H3["跨机回退: 分桶 batch_isend_irecv"]
    H1 --> I["三张映射表原地 .copy_() (保持 CUDA Graph 设备指针有效)"]
    H2 --> I
    H3 --> I
    I -->|"下步路由生效"| C
```

## 4. Zigzag Mirror-CP 与 C2 压缩、YOCO 截断的深度协同

虽然线上暂未启用 CP，但 DeepInfer 代码库已经完整打通了面向超长上下文的 **Zigzag Mirror-CP**，并针对 V4.1 特有的 C2 KV 压缩与 YOCO 截断设计了深度协同机制。

### 4.1 因果负载均衡与设备端元数据展开

因果注意力下，顺序切分序列会让高编号 rank 承受数倍于低编号 rank 的计算量。`tilelang_ops/prepare_cp_mirror.py` 将每条序列切为 $2 \cdot \text{cp}$ 个块，令 rank $r$ 同时持有对称首尾两块 $(r,\ 2 \cdot \text{cp} - 1 - r)$，使所有 rank 的因果上下文长度之和严格相等。

为了避免 `cp_size > 1` 时在主机端展开全 token 级元数据并放大 H2D/广播流量，C++ 侧 `prepare_prompt_v4`（`csrc/engine/input_metadata/prepare_tensor_input_v4.cpp`）仅传输序列粒度的 `cp_prefill_seq_info`（`[num_reqs, 3]`）与紧凑页表切片 `cp_prefill_store_blocks`。前向开始前，`InputMetadataV4._prepare_for_mirror_cp` 在每个 CP rank 设备端运行 `prepare_cp_prefill_metadata` 与 `prepare_cp_compressed_metadata`（`tilelang_ops/prepare_cp_prefill_metadata.py`），原地展开全序列布局的 `positions`、`slot_mapping_store_swa`、`kv_swa_full_index_pivots`、`positions_c` 和 `slot_mapping_store_ca`（保持缓存写入逻辑与单卡路径同构），随后由 `prepare_cp_mirror` 一次生成 `mirror_cp_index`、`mirror_cp_reverse_index` 及各压缩比下的 rank-local `ks` / `ke`。

### 4.2 `layout_compress_ratio=2`、本地 C2 压缩与紧凑 FP32 状态尾包

V4.1 编码器侧的压缩层（L2–L19，其中 L2/L8/L14 为 KV 源层）采用 C2 压缩（每 2 个连续绝对位置合成 1 个压缩 token；消费者侧 L20–L39 则采用 C1 不压缩）。若 Mirror-CP 按单 token 切块，跨越块边界的 C2 相邻对会被撕裂到不同 rank，迫使系统在 All-Gather 前先通信完整的 FP32 `(score, latent)` 投影。

DeepInfer 在 `prepare_prompt_v4` 中取全模型最大压缩比 `layout_compress_ratio = 2`（2 的幂次压缩比天然兼容 C1 与 C2）从数据排布上根除跨卡依赖：`prepare_cp_mirror` 先按绝对位置划分完整的 C2 压缩组（当历史缓存长度 `cached = seqlen_k - seqlen_q` 为奇数时，为跨 chunk 的首残组预留相邻两行并以 `-1` 标记历史位），再把完整压缩组按 Zigzag 块分派给各 rank，保证所有 C2 成员严格 rank-local。

在此布局上，`v4_modules/cp_compress.py`（`prepare_cp_kv_pre_norm`）与单核 TileLang 规划器 `cp_compress_plan` 协同 `CPManager`（`parallel_utils/cp.py`，封装 `deep_ep.BucketBuffer` 的 session 临时内存池与侧流拷贝 `copy_all_gather_result`），将压缩切为无数据竞争的两阶段。值得注意的是，`CPManager.session()` 在退出作用域时通过 `owner.wait_event(done)` 将侧流 SWA 拷贝汇合回分配流，而非使用 `record_stream(out)`——这样 PyTorch 缓存分配器可立刻在该流上复用 `out` 显存，不必等到 GPU 侧拷贝完全落地。

**阶段一：本地压缩并异步发射通信（`stage="compute"`）**。各 rank 先只读尚未修改的旧 `ca_state`（复原首残组），本地把 `[L, 2D]` 的 FP32 `(score, latent)` 压缩成 `[L / 2, D]` 的 BF16 KV，并立刻在 `userbuffer.cp_session()` 内发起 `cp.all_gather(local)` 与后续 Q 投影（`_project_q_b`）及 SWA 侧流拷贝重叠。记单卡 `cp_mirror_len` 为 $L$、latent 维度为 $D$，主 KV 通信量相对原始 FP32 投影缩减为：

$$
\frac{(L / 2) \cdot D \cdot 2\ \text{B} }{L \cdot 2D \cdot 4\ \text{B} } = \frac{1}{8}.
$$

即便相对未压缩的 BF16 latent，本地 C2 压缩也直接将通信量减半。

**阶段二：紧凑 FP32 状态尾包（`stage="store"`）**。为保证续跑与回退（backtracking）时各 rank 的 `ca_state` 一致，`cp_compress_plan` 仅抽取每条序列末尾至多 `tail_size = DEEPINFER_MAX_BACKTRACKING_TOKENS + compress_ratio - 1` 行的 FP32 投影，由实际持有者按 `plan["tail_index"]` 打包（非持有者置 `-1`），经第二次小型 `cp.all_gather` 汇聚。`finish()` 回调先按 `plan["reverse"]` 还原全局顺序的压缩 KV，再按 `plan["tail_gather"]` 还原尾包并以 `stage="store"` 原地刷新 `ca_state`。尾包体量仅与序列数成正比，与上下文长度无关。

### 4.3 YOCO 边界压缩（单 Owner 广播快路径）与 Decode 注意力复制

当开启 `DEEPINFER_YOCO_PREFILL_TRUNCATION_MODE=compact`（如 `KEEP_TOKENS=140`）时，进入首个 consumer 层（`layer_idx == n_prefill_layer`）后，完整上下文的主/索引 KV 由 `V4Attention._store_yoco_full_kv` 基于 full-mirror 的 `consumer_full_hidden` 写出，而 consumer 层的 query 仅保留每条序列末尾的 `keep_tokens` 行。

在 CP 下，截断后的保留区间会产生极端偏斜——长序列末尾 140 个 token 往往**全部落在最后一个 Zigzag 块 $2 \cdot \text{cp} - 1$ 中，即完全由 CP rank 0 持有**。`YocoMetadataMixin.get_consumer_view()`（`input_metadata/yoco.py`）与 `v4_modules/yoco.py` 采用“先 compact 再 CP”的边界重整策略：

- **重新 Zigzag 切分**：以 `yoco_consumer_cu_seqlens_q` 与原始 `cu_seqlens_k` 重新调用 `prepare_cp_mirror(..., layout_compress_ratio=1)`（不仅 L20 完整 KV 已由 full 分支写完，consumer 侧本身为 C1 且不再基于 compact query 生成 C2 压缩 KV），把紧凑 query 重新均分给全部 CP rank。
- **单 Owner 广播快路径 vs All-Gather**：融合核函数 `yoco_cp_boundary_fused` 一次性生成本卡贡献索引 `yoco_cp_contrib_index` 与目标回取索引 `yoco_cp_boundary_index`。C++ 侧 `fill_yoco_consumer_cp_scalars` 预先统计持有保留行的 rank 数 `n_owners` 并写入 `yoco_consumer_cp_contrib_owner`：当 `n_owners == 1` 时，`yoco_boundary_compact` 直接走 **`cp.broadcast(contrib, src=owner)` 快路径**（免开 `BucketBuffer` session，只传单份贡献并在索引中扣除 `owner * contrib_pad_len`）；仅多 rank 共持保留行时才回退 `cp.all_gather(contrib)`。`compact_yoco_boundary` 将这一机制统一施加于 `hidden_states`、4 路 mHC 残差 `HCLazyPostData`（经 `gather_hc_lazy`）以及 `topk_indices` / `block_candidate_idxs`。

```mermaid
flowchart TD
    S0["C++ 紧凑描述符 (cp_prefill_seq_info + store_blocks)"] --> S1["设备端展开全序缓存写索引 (prepare_cp_prefill_metadata)"]
    S1 --> S2["Zigzag Mirror 切分 (prepare_cp_mirror, layout_compress_ratio=2)"]
    S2 --> S3["本地 C2 压缩 stage=compute (读旧 ca_state, FP32 2D 压为 BF16 D)"]
    S2 --> S4["提取每序列末尾 FP32 状态尾包 (cp_compress_plan)"]
    S3 -->|"BucketBuffer 异步 All-Gather (数据量降至 1/8)"| S5["与 Q 投影及索引器计算重叠, 还原全局顺序写主 KV"]
    S4 -->|"紧凑尾包 All-Gather"| S6["stage=store 原地同步各 rank ca_state"]
    S5 --> S7["YOCO 边界 (layer == n_prefill_layer, yoco_cp_boundary_fused)"]
    S7 -->|"n_owners == 1 (如长序列全落 rank 0)"| S8["单 Owner 快路径: cp.broadcast(contrib, src=owner)"]
    S7 -->|"n_owners > 1"| S9["多 Owner 路径: BucketBuffer cp.all_gather(contrib)"]
    S8 --> S10["Consumer 层 compact-mirror (layout_compress_ratio=1) + 全量 KV 已由 consumer_full_hidden 写入"]
    S9 --> S10
```

最后，在启用 `cp_size > 1` 的混合引擎中，Decode 阶段为何选择**复制注意力而保持 EP/ENP 切分**？Prefill 期间每个 CP rank 在每层 All-Gather 后均已将完整新 KV 写入本地缓存，天然持有全量上下文；而 Decode 每步仅推进 $1 + \text{nextn}$ 个 query token，若再沿 CP 切分不仅引入延迟敏感的逐层集合通信，还会进一步削弱小 batch 注意力与 CUDA Graph 效率。因此，`V4Attention.forward` 在 Decode 恒置 `use_cp = False`，`cuda_graph_runner.py` 的 `_run_model` 在图内经 `input_metadata_device.broadcast()` 将完整 Decode 元数据复制到所有 CP rank（DFlash 亦经 `cp_broadcast_multi_tensor` 广播 `last_valid_offset` 与 `golden_tokens`），全员运行相同注意力前向（仅 driver rank 采样），同时照常以各自的本地分片参与 EP 与 ENP 通信。

## 5. 小结与下篇预告

DeepInfer 的超节点并行与均衡体系贯穿一条一致的工程主线：**紧贴物理互联域划定计算/通信边界，把所有高频状态与控制面下沉到设备端**——域内以对称显存承载零拷贝融合的 Mega-MoE 与单层镜像 IPC/UDMA 换权，图内以单 CTA 环形统计、分布式 TileLang 求解与原地 `.copy_()` 维持不重建 Graph 的在线 EPLB，序列并行侧则以 `layout_compress_ratio=2` 对齐 C2 压缩并用单 Owner 广播化解 YOCO 边界偏斜。

文中已多处触及 SM100 GPU 与 Ascend 950DT NPU 在对称显存、UDMA 链路与算子实现上的差异。系列终章将系统拆解 DeepInfer 的多硬件后端抽象、TileLang 算子生态与性能剖析体系：

- 上一篇：[DeepInfer 源码解析 04：零开销调度、三层图捕获与确定性采样](/blog/2026/12/08/deepinfer-04-zos-graphs-determinism/)
- 下一篇：[DeepInfer 源码解析 06：多硬件抽象、TileLang 算子生态与 Profiling 体系](/blog/2026/12/08/deepinfer-06-multi-hardware-tilelang-profiling/)
