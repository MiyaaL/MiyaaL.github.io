---
title: "DeepInfer 源码解析 06：多硬件抽象、TileLang 算子生态与 Profiling 体系"
date: 2026-12-08 12:05:00 +0800
description: "剖析 DeepInfer 五层多硬件抽象、TileLang 与底层算子库分工、Ascend 950DT 系统优化、无失真 Profiling 闭环及 SM120 演进。"
tags: [GPU, Inference, DeepInfer]
math: true
mermaid: true
---

本篇是 DeepInfer（`deepseek-ai/deepinfer`，主线基线 `main` commit `68f0edb`，前瞻章节基于 `origin/nv-dev` commit `78f57c1`）六篇架构剖析系列的终章。在前五篇中，我们从[DeepInfer 源码解析 01：架构全景与 DeepSeek-V4.1-Flash 算法-系统协同](/blog/2026/12/08/deepinfer-01-overview-codesign/)出发，依次拆解了 Sparse MLA 与 YOCO 双层缓存、DSpark / DFlash 并行投机解码、零开销异步调度，以及上一篇[DeepInfer 源码解析 05：Wide-EP、Mega-MoE、在线 EPLB 与 Mirror-CP](/blog/2026/12/08/deepinfer-05-wide-ep-mega-moe-eplb/)。

当同一套推理框架需要同时跑满 NVIDIA SM100 GPU 与 Huawei Ascend 950DT NPU，并支撑单集群日均 155 万亿 token 的线上吞吐时，真正的工程分水岭在于：**如何在不退化成满屏 `if is_npu:` 分支的前提下，依然把两类异构芯片的微架构特性榨干？** 在整个 `deepinfer/` Python 包中，`is_npu` 仅有 22 处调用点（分布在 13 个文件内）。本文将系统拆解支撑这一结果的五层多硬件抽象、TileLang 与底层算子库的分工边界、Ascend 950DT 的全栈优化、工业级无失真 Profiling 与四级回归体系，以及 `origin/nv-dev` 分支上围绕 SM120 Blackwell 的最新演进。

<!--more-->

## 1. 五层多硬件抽象：避免 `if is_npu:` 蔓延

多芯片支持最常见的反模式，是在模型执行、调度与算子调用处散落平台判断。DeepInfer 将硬件差异收敛在五个自底向上的清晰分层中，使上层模型与引擎逻辑几乎只面向统一契约编程：

```mermaid
flowchart TB
    L5["Layer 5: 底层重计算与通信库 (同包名替换: deep_gemm / deep_ep / flash_mla / deep_select / tile_kernels)"]
    L4["Layer 4: 双后端算子与搬运分发 (tilelang_ops/ops.py + lazy.py, ShuffleOps IPC vs UDMA)"]
    L3["Layer 3: 运行时语义桥接 (PlatformGPU / PlatformNPU, transfer_to_npu, libascendcl ctypes, patch_imports)"]
    L2["Layer 2: 共存原生构建与惰性初始化 (deepinfer/_so/accel-arch/, lazy PLATFORM, BuildExtensionWithAsc)"]
    L1["Layer 1: 零 Torch 硬件发现与拓扑绑定 (deep_cluster: procfs/sysfs/NVML vs davinci_manager/ubcore, CPU/SMT 切分)"]

    L1 --> L2 --> L3 --> L4 --> L5
```

### 1.1 零 Torch 依赖的硬件发现与 CPU/SMT 切分

`deepinfer/__init__.py` 第一行即以强约束注释声明：**严禁在包导入阶段进行任何 `import torch` 或设备初始化**。原因很直接：一旦在多进程拉起前触发 CUDA 或 ACL 上下文创建，`CUDA_VISIBLE_DEVICES` 与 `ASCEND_RT_VISIBLE_DEVICES` 隔离就会失效，子进程派生随之故障。因此 `deepinfer/__init__.py` 只做三件零上下文副作用的事：设置 `PYTORCH_NVML_BASED_CUDA_CHECK=1`、`TORCH_SYMM_MEM_ALLOW_OVERLAPPING_DEVICES=1` 与 `CUDA_SCALE_LAUNCH_QUEUES=4x`；在任何亲和性修改前通过 `os.sched_getaffinity(0)` 捕获 `ALLOWED_CPUS`（同时保留容器 cgroup cpuset 与启动器继承约束）；以及根据轻量平台标签拼接扩展搜索路径。

底层探测完全收口在独立的 `deep_cluster` 包中：

- **NVIDIA 探测（`deep_cluster/hardware/nvidia.py`）**：通过 `/proc/driver/nvidia/gpus`、`/dev/nvidia*` 及 `/sys/bus/pci/devices/<bus_id>/numa_node` 获取物理/逻辑卡数与 PCIe NUMA 亲和性，并直接 `ctypes` 加载 `libnvidia-ml.so` 调用 `nvmlDeviceGetCudaComputeCapability`，全程不创建 CUDA context。
- **Ascend 探测（`deep_cluster/hardware/ascend.py`）**：以 `/dev/davinci_manager` 与 `/dev/davinci*` 判断在位与逻辑设备数，扫描 `/sys/class/ubcore` 下的 `udma*` 端点，并通过对 `/dev/davinci_manager` 的只读 `ioctl`（依次打开 `DEVMNG`、`uda`、`URD` 模块）读取板卡布局与主机端点编号，最终定位 `/sys/class/ubcore/<endpoint>/device/numa` 中的 NUMA 节点。
- **确定性 CPU/SMT 切分（`deep_cluster/topology/cpu.py` 与 `bind.py`）**：`online_cpu_topology()` 解析 Linux sysfs 的 `(cpu, node, socket, core)` 四元组。`device_cpu_partition()` 校验整机物理核数可被物理卡数整除、且每个物理核具有统一 SMT1/SMT2 宽度后，优先切分加速卡本 NUMA 节点核心，不足时顺延至同 Socket 伴生 NUMA 节点，并将分配结果拆分为 `primary_cpus` 与超线程 `sibling_cpus`。在 `deepinfer/utils.py` 中，worker 主进程与模型加载绑定完整 `primary_cpus`（`bind_cpu`），结构化输出语法编译器从中划出前 `DEEPINFER_SO_BUILDER_CPUS`（默认 4）个主核（`get_idle_cpus`），而多模态预处理子进程优先使用 `sibling_cpus`（`get_multimodal_cpu_partition`）；内存策略则由 `libnuma.so.1` 的 `set_mempolicy(MPOL_BIND, ...)` 绑定到本地节点，从源头隔绝主调度线程抖动与跨 Socket 访问。

### 1.2 共存原生构建、`PlatformNPU` 语义桥接与非侵入 Import Hook

在构建与加载层（Layer 2–3），DeepInfer 实现了同目录树共存、惰性单例初始化与非侵入式兼容的组合拳：

1. **平台分目录共存与惰性 `PLATFORM`**：`scripts/build.sh` 将编译产出的 `deepinfer._C` 动态库链接至 `deepinfer/_so/<accelerator>-<arch>/`（如 `nvidia-x86_64`、`ascend-aarch64`）。`deepinfer/__init__.py` 按 `DEEPINFER_ACCELERATOR`（或 `deep_cluster.hardware.accelerator_kind()`）将对应子目录追加到包的 `__path__`，使同一份源码树可同时承载 NVIDIA 与 Ascend 的原生扩展。模块级 `__getattr__` 拦截 `deepinfer.PLATFORM` 的首次访问，确保仅在业务进程配置好可见设备环境变量后才触发 `get_platform()` 单例初始化。
2. **`PlatformNPU` 运行时桥接（`deepinfer/platform.py`）**：初始化时强制校验 `CUDA_VISIBLE_DEVICES` 与 `ASCEND_RT_VISIBLE_DEVICES` 一致；写入 `TASK_QUEUE_ENABLE=0` 关闭 Ascend 异步任务队列（commit `68f0edb` 显式固化于初始化阶段）；在导入 `torch_npu` 前强制为 `PYTORCH_NPU_ALLOC_CONF` 注入 `expandable_segments:True` 与 `pinned_mem_register:True`（并断言与 `pin_memory_expandable_segments:True` 不冲突）；在导入 `torch_npu.contrib.transfer_to_npu` 时临时屏蔽 `importlib.metadata.version` 对 `transformers`/`trl`/`peft`/`accelerate` 的查询以跳过训练库 monkey-patch；由于 `transfer_to_npu` 会让 `torch.cuda.is_available()` 在纯 NPU 主机上返回 `True`，随即通过 `os.environ.setdefault("TILELANG_DEFAULT_TARGET", "ascend")` 防止 TileLang 误判为 CUDA 目标；同时为 `torch.npu.Stream` 补齐 `cuda_stream` 属性，并直接通过 `ctypes.CDLL("libascendcl.so")` 解析 `aclrtHostRegisterV2`（标志位 `0x10000000`）、`aclrtHostUnregister`、`aclrtGetMemInfo`（1 GiB HBM 池枚举 `10`）与 `aclGetRecentErrMsg`，每次调用前以 `_bind_current_device()` 建立线程本地 ACL 上下文。
3. **非侵入式 Import Hook（`deepinfer/npu_ops/patch_imports.py`）**：为了在 NPU 上替换视觉编码器中直接 `from flash_attn.cute.interface import _flash_attn_fwd` 的调用，而不污染 `sys.modules` 或在 ViT 代码中写平台分支，`patch_imports` 仅拦截 `builtins.__import__` 的非通配符 `from`-import，返回一个 `Lazy` 代理对象，首次调用时才按需加载 `deepinfer.npu_ops.vit_attn._flash_attn_fwd`（底层转发至 `torch_npu.npu_fusion_attention`，`"TND"` 布局、`sparse_mode=0`）；且如果调用方本身位于补丁源模块内，则自动回退取原始对象，杜绝循环引用。
4. **并行增量 `.asc` 构建与同包名 Vendor 替换（`setup.py`、`scripts/build_vendor.sh`、`scripts/build_shmem.sh`）**：在 Ascend 构建 `NpuExtension` 时，`setup.py` 中的 `BuildExtensionWithAsc` 会将 `csrc/eplb/asc/udma_copy.asc` 等设备源文件从常规源列表摘出，调用 `bisheng --npu-arch=${ASCEND_NPU_ARCH:-dav-3510} -MMD -MF` 在后台子进程中与宿主机 C++ 编译并行推进。每个 `.asc.o` 的增量缓存基于源文件、`bisheng` 二进制本体、编译器生成的传递头文件依赖（`.d`）以及完整编译命令计算 SHA-256 指纹，且用 `os.replace` 最后原子落盘 `.fp`，避免中断构建留下半成品缓存；最终 `-shared` 链接阶段由生成的 `wait_asc_link.py` 包装脚本等待所有 `.asc` 编译收尾、剔除 `cce-ld` 不支持的 `-Wl,--exclude-libs,ALL` 后交由 `bisheng` 完成设备 fatbin 链接。在外部算子库层，`scripts/build_vendor.sh` 在 NVIDIA 端编译 `DeepSelect`、`FlashMLA`、`DeepEP`、`DeepGEMM`，在 Ascend 端则额外先经 `scripts/build_shmem.sh` 构建多链路 `cann-shmem`（`SOC_TYPE=Ascend950`、`ACLSHMEM_UDMA_SUPPORT=ON`、`-DACLSHMEM_MULTI_LINK_SUPPORT=ON`），再编译 `DeepSelect`（`DEEP_SELECT_BUILD_TARGET_PLATFORM=ASCEND`）、`FlashMLA`（`FLASH_MLA_BUILD_TARGET_PLATFORM=ASCEND`）、`DeepEP-Ascend` 与 `DeepGEMM-Ascend`——两套构建最终安装出的 Python 导入名完全一致（`deep_select`、`flash_mla`、`deep_ep`、`deep_gemm`）。

## 2. TileLang 与底层算子库的分工及 CUDA/Ascend 范式对比

### 2.1 分工矩阵：重计算进底层库，访存胶水进 TileLang

DeepInfer 并没有试图用单一 DSL 重写所有算子，而是沿着**计算受限（compute-bound）与访存/控制受限（memory/control-bound）**的边界做了清晰切割：

| 算子库 / 层 | 导入模块 | 核心职责 | 跨平台形态 |
| --- | --- | --- | --- |
| FlashMLA | `flash_mla` | 稀疏/稠密 MLA 与 SWA 融合注意力前向（含 `fused_norm_rope_attn_rope_cast`） | 单仓双目标构建（`CUDA` / `ASCEND`） |
| DeepGEMM | `deep_gemm` | FP8/MXFP4 分组与稠密 GEMM、`fp8_einsum`、`bf16_mega_gate`、`mega_mhc`、`fp8_fp4_mega_moe`、Index MQA logits、V4.1F 融合投影 | `DeepGEMM` vs `DeepGEMM-Ascend` 同 API 替换 |
| DeepEP | `deep_ep` | EP 通信缓冲分配、物理 scale-up 域大小与 RDMA 对齐查询 | `DeepEP` vs `DeepEP-Ascend` 同 API 替换 |
| DeepSelect | `deep_select` | Index Attention 候选块与 token 级稀疏 Top-K 选择 | 单仓双目标构建（`CUDA` / `ASCEND`） |
| TileKernels | `tile_kernels` | 跨端基础原语（`per_token_cast`、`norm_forward_and_per_token_cast`、mHC 展开与混合）、核心数与 UB 预算查询、pytest 基准插件 | 统一 Python 包，内部分发双端 |
| `tilelang_ops` | `tilelang_ops.ops` | 54 个双端 `*_tl` 导出符号（`cuda/` 55 个、`asc/` 54 个，仅 `detect_outlier_and_abort_tl` 为 CUDA 专属），覆盖量化、Paged KV 读写、元数据准备、采样/拒绝采样、EPLB 调度、DFlash/YoCo/CP 辅助与图像下采样 | `ops.py` 按 `PLATFORM.tilelang_ops_backend` 动态分发 |

这种划分背后的工程逻辑非常务实：Tensor Core / Cube Unit 上的稠密 GEMM、稀疏注意力与持久化跨卡 MoE 需要指令级流水编排、WGMMA/UMMA 或 Cube 专用数据布局以及特定通信原语，适合沉淀在底层库中精雕细琢；而围绕 YoCo、DSpark、ZOS、EPLB、结构化输出快速演进的 50 余个访存受限胶水算子，若全部手写 CUDA C++ 与 Ascend C，开发与维护成本会成倍膨胀。TileLang 让这类算子保留 Python 级迭代速度，同时仍允许针对两类芯片各自发挥最贴近硬件的编程范式。

### 2.2 `ops.py` 动态分发与 `lazy.py` 帧作用域惰性编译

`deepinfer/model_executor/layers/tilelang_ops/ops.py` 只有 35 行，却承担了整个算子层的后端解耦：它根据 `PLATFORM.tilelang_ops_backend`（`"cuda"` 或 `"asc"`）导入对应子包，遍历其中所有子模块并重新导出所有公开的 `*_tl` 工厂函数，同时断言不存在跨文件符号冲突。当调用方访问某后端尚未实现的算子时，`__getattr__` 抛出继承自 `AttributeError` 的 `KernelUnavailableError`——既维持 Python `hasattr` 协议，又允许 `conftest.py` 在 Ascend 单元测试中自动将其转换为 `pytest.skip`，而在完整实现的 CUDA 端保持致命报错以防拼写失误。

为了让导入全部 30 余个子模块不至于引发数分钟的编译风暴，`ops.py` 在扫描前先导入 `lazy.py`。`lazy.py` 接管了 `tilelang.jit`，但采用极其克制的**调用帧作用域过滤**：

```python
if isinstance(func, PrimFunc) or not sys._getframe(1).f_code.co_filename.startswith(_OPS_DIR):
    return _NATIVE_JIT(func, **kwargs)
```

只有定义在 `tilelang_ops/` 目录树下的算子工厂才被包装成 `JITImpl(..., mode="lazy")`，将实际编译推迟到运行时拿到具体特化参数的那一刻；目录外的调用（例如 `TileKernels` 或外部脚本）原样走 `_NATIVE_JIT`，互不干扰。

### 2.3 同题对照：`cuda/` 与 `asc/` 的硬件范式差异

同样一个 `store_kv_cache_tl`（`cuda/store_kv_cache.py` 239 行 vs `asc/store_kv_cache.py` 526 行 + `asc/kv_quant.py` 272 行），直接映射出 SM100 与 Ascend 950DT 截然不同的底层执行模型：

**网格调度与片上缓冲显式管线**。CUDA 版按动态数据规模启动轻量 CTA 网格（如 `T.Kernel(T.ceildiv(n, blk), threads=64)`），利用 `T.pdl_sync()` / `T.pdl_trigger()` 启用 SM90+/SM100 的 Programmatic Dependent Launch 隐藏核间启动间隙，配合 `pass_configs={"tl.disable_tma_lower": True, "tl.disable_data_race_check": True}`（在 `cuda/fused_transform.py` 中还显式围绕 32-thread warp 约束与 `TL_DISABLE_THREAD_STORAGE_SYNC` 优化归约）。而 Ascend 950DT 面向固定数量的 AI Vector Core（`num_cores = tile_kernels.get_num_vec_cores()`），`asc/store_kv_cache.py` 采用全持久核循环 `for tile in T.Persistent([T.ceildiv(n, tokens_per_tile)], num_cores, core_id, group_size=1, num_stages=3)`，显式通过 `T.annotate_buffer_versions(versions)` 声明 3 级 Unified Buffer（UB）多缓冲，并在编译期硬校验 UB 容量预算：

$$
N_{\text{stages} } \cdot B_{\text{version} } \le B_{\text{UB,max} }(\text{use\_simt})
$$

代码对应 `assert num_stages * version_bytes <= tile_kernels.get_max_ub_per_vector_core(use_simt=simt_store)`；流式加载 KV 时还标注 `l2_cache_ctrl="NOTALLOC_KEEP"` 防止冲刷片上 L2 缓存。

**寄存器级 SIMD 量化技巧（`asc/kv_quant.py`）**。在 `with T.SimdVF():` 块内，Ascend 算子直接操控 256 字节宽向量寄存器（`float32x64`、`bfloat16x128`、`uint32x64`），避免了逐元素标量回退。其中两处数值工程尤其精妙：

- **E4M3 精确倒数查找表（`build_reciprocal_table`）**：任意有限正 FP8 E4M3 缩放因子（含次正规数）在 FP32 中均可正规化为 $(1 + m/8)\cdot 2^e$，其中尾数 $m \in \lbrace 0,\dots,7 \rbrace$，FP32 偏移指数字段为 $E = e + 127$。内核启动前将 8 个 $\operatorname{RNE}(8 / (8+m))$ 的 FP32 位模式装入单个向量寄存器；每次计算 `scale_reciprocal` 时，只需右移取出 3 位尾数并执行一次动态 lane gather（`S.vselr`），再将指数偏移 $(127 - E) \ll 23$（即把 $-e$ 叠加到指数位）加回即可得到精确的 $\operatorname{RNE}(1/\text{sf})$，在整个 VF 生命周期中均摊表构造开销，彻底绕开昂贵的向量浮点除法 `S.vdiv`。
- **Sticky-bit FP4 量化避免二次舍入（`quantize_value` 的 `fp4_e4m3_scale` 分支）**：Ascend 向量指令从 BF16 窄化至 `float4_e2m1fn`；若先把 FP32 缩放结果常规舍入到 BF16 再转 FP4，会在 FP4 半位点附近触发 double-rounding 偏差。`asc/kv_quant.py` 先用 `S.vdintlv` 拆出 FP32 的高/低 16 位，将高 16 位幅值钳位到 `0x40C0`（即 FP4 最大值 6.0，同时保留对 NaN 的有符号饱和语义），再用 `S.vor(high, S.vmins(low, 1))` 把低 16 位非零信息压缩成 1 bit sticky 位塞入 BF16 最低有效位，最后执行 `S.vcvt(sticky, T.float4_e2m1fn)`，完整保留了原 FP32 的 round-to-nearest-even 精确平局语义。

**混合 DMA 与 SIMT Scatter 写回（`asc/store_kv_cache.py`）**。Paged KV cache 在 prefill 阶段通常是连续页内切片，但在 decode 阶段是高度离散的随机 slot。Ascend 核内置 `classify_slots`（在 `fuse_index` 模式下进一步融合进 SIMD 向量块的 `classify_slots_simd`），为每个 tile 生成 2-bit 掩码：bit 0 判定全 `-1` padding 直接跳过；bit 1 判定是否构成连续段（`specialized_main` 允许跨最多两个物理页），成立时走整块 `T.copy` DMA 路径（`write_run`）；不连续且宿主机证明地址与步长满足 4B/8B 对齐时（`simt_store`），自动切入 `with T.SimtVF(threads=simt_threads):`（`fp8_main` 用 1024 线程，其余用 512 线程），分别以 `uint64`/`uint32` 与 `uint32` 粒度并发 scatter 写入数值与 scale，并严格避开 UB 行对齐填充字节（如 FP8 主缓存 528B 有效载荷 vs 544B UB 行步长），防止越界污染相邻 token。

## 3. Ascend 950DT 系统级优化拆解（2026.11.28 更新）

2026 年 11 月 28 日的性能更新（commit `7008148` 与后续 `68f0edb`）补齐了 Ascend 950DT 上 DeepSeek-V4.1-Flash 的全链路优化。根据 `doc/inference_deployment_qa.md` 披露，在闲时定价口径下，950DT-PC16 UBL128 单卡小时营收达到 17.6 美元（对比 SM100 的 47.5 美元），并给出 8 NPU Prefill / 64 NPU Decode 的完整 Pareto 基线。拆解源码可以看到，这一结果并非单个算子提速，而是覆盖数据布局、核融合、集合通信与页表管理的六项系统优化协同生效：

- **Scale Factor 打包差异参数化（`int16` vs `int32` UE8M0）**：SM100 侧 `PlatformGPU.fp8_sf_type = torch.int32`，每字打包 4 个 UE8M0 缩放因子（覆盖 128 元素）；Ascend 950DT 侧 `PlatformNPU.fp8_sf_type = torch.int16`，每字打包 2 个 UE8M0（覆盖 64 元素）。`v4_modules/containers.py`、`hc.py` 与 `attn.py` 全部以 `32 * PLATFORM.fp8_sf_type.itemsize` 推导打包粒度与列主序缓冲维度；并且 `attn.py` 在 GPU 上调用 `deep_gemm.get_tma_aligned_size` 对齐 `wv_sf` 步长，而在 NPU 上直接按 `wv_shape[0]` 紧凑分配，避免了无谓的 TMA 对齐浪费。
- **32 AI-Core 预算与 V4.1F 解码投影融合（`v4_modules/v41f_projections.py`）**：`_get_v41f_num_sms()` 在 GPU 端校验 SM100 且 SM 数为偶数，在 NPU 端则直接锚定 **32 AI-Cores**。在非 `DEEPINFER_BATCH_INVARIANT` 的 decode 路径下，只要运行时 `deep_gemm.get_num_sms()` 与该核心预算匹配且权重尺寸命中 V4.1-Flash 规格（如 `qkv_proj` $5120 \to 1792$、`q_b_proj` 输出 $32768 / 36864$、$W_V$ 8 组 × $4096 \to 1024$ 与 `out_proj` 输出 5120），便自动切换到 `deep_gemm.experimental.v41f_qkv_lora`（融合 QKV LoRA 投影、RMSNorm、RoPE 与 SWA 写入）及 `v41f_wv_o_proj`（融合 $W_V$ 与 $O$ 投影），大幅压缩小 batch decode 的算子发射次数与中间访存。
- **Mega Gate、Mega-MHC 与 FP8 Einsum 直出融合**：
  - `v4_modules/mlp.py` 的 `gate_forward` 统一调用 `deep_gemm.bf16_mega_gate`，单核完成门控投影、文本/视觉双偏置（`e_score_correction_bias` 与 `e_score_correction_bias_vl`）、Top-K、EPLB 逻辑到物理映射（`to_physical_map`）与负载计数累加（`logical_count`）；
  - `v4_modules/hc.py` 的 `_mega_mhc` 在 `hc_mult == 4` 且无干预钩子时，用单次 `deep_gemm.mega_mhc` 合并上一子层的 Hyper-Connection post、本子层 pre（含 Sinkhorn 迭代）、RMSNorm 与 MXFP8 量化，直接输出到 Mega MoE 的 `sym_buffer` 或 `y_gemm_sf`；
  - `v4_modules/attn.py` 在 `gran == 32` 且无 `einsum_out_clamp_value` 时启用 `use_fp8_einsum_output`，让 `deep_gemm.fp8_einsum("bhr,hdr->bhd", ...)` 直接产出 `(wv_fp8, wv_sf)` 喂给 `out_proj`，省去一次 BF16 落盘与二次量化。
- **原生 Ascend `DeepSelect`**：通过 `scripts/build_vendor.sh` 编译 Ascend 原生 `deep_select` 后，`v4_modules/index_attn.py` 在 GPU 与 NPU 上统一调用 `deep_select.interface.topk` 完成稀疏注意力候选块与 token 级 Top-K 筛选；全文件仅在调用 `get_sparse_mqa_logits_metadata` 与 `fp8_fp4_sparse_mqa_logits` 时按 `PLATFORM.is_npu` 去掉了 CUDA 专属的 `use_unaligned_ks=True` 关键字参数。
- **多链路 UDMA 驱动的 EPLB 权重热迁移（`shuffle_ops.py`、`csrc/eplb/asc/udma_copy.{cpp,asc}`）**：GPU 侧 `IpcShuffleOps` 通过 PyTorch `symm_mem`（NVLink IPC）逐槽位 `.copy_()` 拉取专家权重；而 NPU 侧 `NpuUdmaShuffleOps` 构建了一套异步多链路 UDMA 引擎。初始化阶段 `configure_udma()` 根据 `peer_count` 自动选路：单机 8 卡内（`peer_count <= 8`）启用 4 个直连 MESH QP（QP 0 绑定 `ACLSHMEM_NET_LAYER_0`，QP 1–3 绑定 `ACLSHMEM_NET_LAYER_1`），跨机（`peer_count > 8`）则切换为 1 个 CLOS QP 按 peer 并行。每次专家重排时，宿主机将同源 peer 的拷贝任务按字节数降序整理为紧凑 SoA 描述符表（`dst`、`src`、`bytes` 与 peer 切片偏移），经 pinned 内存异步拷贝到设备并在专用 `torch.npu.Stream` 上启动 `eplb_udma_fused_peer_dynamic_get_kernel`——每个 vector block 独占一个 `(peer, qp)` 对，利用 `remote_heap + (src - local_heap)` 换算对端注册虚址，循环提交 `aclshmemi_udma_read` 后调用 `aclshmemx_udma_qp_quiet`，实现远端拉取与本地计算、路由规划的重叠。
- **设备 1 GiB HBM 大页 + 宿主机 2 MiB 透明大页共享内存池**：
  - 设备端（`csrc/asc_utils.cpp`、`deepinfer/worker/base.py`）：`alloc_tensor(size, is_kvcache=True)` 绕过 PyTorch caching allocator，将 KV cache 请求向上对齐至 1 GiB 并调用 `aclrtMalloc(..., ACL_MEM_MALLOC_HUGE1G_ONLY)`（非 KV 张量走 `ACL_MEM_MALLOC_HUGE_FIRST`）；规划全局 KV 块数前，`worker/base.py` 先将全局预算按 1 GiB 向下取整，再通过 `PLATFORM.get_free_1g_bytes()` 查询各卡 1 GiB 大页池余量并做全卡 `all_reduce(MIN)` 钳制，大幅降低超长上下文 Paged KV 随机访问的 HBM TLB miss。此外，NPU IPC 导出（`export_ipc_tensor`）显式校验 2 MiB 地址对齐并使用 `ACL_RT_IPC_MEM_EXPORT_FLAG_DISABLE_PID_VALIDATION`，导入端开启 `ENABLE_PEER_ACCESS` 以支持 `CP > 1` 跨卡直访。
  - 宿主机端（`deepinfer/shared_memory.py`）：多模态共享内存池 `SharedTorchMemoryPool` 底层由 `mmap_aligned()` 映射——先以 `PROT_NONE` 多预留 2 MiB 匿名地址空间、裁剪非对齐头尾以获得严格 2 MiB 对齐虚拟地址，随后调用 `madvise(..., MADV_HUGEPAGE)`，由创建者进程逐 2 MiB 块执行只读缺页触碰并触发 `MADV_COLLAPSE` 强制折叠为 order-9 物理连续大页，最后调用 `PLATFORM.pin_host_memory` 注册为 DMA pinned 内存，且通过 `prepare_multi_modal_pool` 在绑定设备本地 NUMA 的独立线程中与模型权重加载并行预热。

## 4. 工业级 Profiling、Pareto 扫描与四级精度验证闭环

高性能推理框架最隐蔽的陷阱是“测不准”与“静默精度回退”。DeepInfer 在 `examples/`、`csrc/graph_timer/`、`deepinfer/engine/profile_server.py`、`tests/models/` 与 `eval/` 中搭建了一套从微秒级核内计时到端到端大模型评测的闭环体系。

### 4.1 消除 Benchmark 失真的工程设计

`examples/benchmark.py` 与 `examples/sweep/` 针对线上压测中常见的四类失真做了系统级隔离：

1. **Prefill 与 Decode 彻底解耦（`fork_seq`）**：压测按 `--prefill_batch_size` 与 `--non_cached_tokens` 反推 prefill 所需请求数 $N$（上限 512），与解码并发度 $K$（`--decode_num_requests`）解耦。先用单条源请求搭配 `chunk_checkpoints` 精确预热 `context_length - non_cached_tokens` 长度的公共前缀缓存，再调用 `scheduler.fork_seq()` 克隆为 $\max(N, K)$ 条请求（多模态模式下整图对齐切分，避免单张图像横跨缓存边界）。超出 $K$ 的请求赋予 `max_tokens=1`，在最后一个 prefill chunk 产首 token 后即刻退场，绝不污染 decode batch。
2. **MoE LB Flush 剔除与相位对齐**：基准脚本将 `DEEPINFER_MOE_LB_STAT_INTERVAL` 加密至 10 步以确保日志段能观测到真实 `moe_lb`，但这会周期性引入十余毫秒的 EP `all_gather` 毛刺。稳态测量窗口在每步前后检查 `lb_flush_countdown()`，自动丢弃发生 `flushed` 跳变的步间间隔；而在进入 `torch.profiler` 采集窗口前，则调用 `align_lb_stat_flush_phase()` 主动空跑若干非测量步，确保整个 profile 窗严丝合缝地落在两次 flush 之间的干净相位内。
3. **日志隔离与尾部 Profiler 隔离**：周期性状态日志（`DEEPINFER_LOGGING_INTERVAL_STEP`）只在稳态段前半段开启，真正计时的后半段置 `0` 静默运行。更关键的是，实测表明在 `bsz=1` 下 profiler 激活期单步膨胀可达近 50%，且即便 profiler 退出后仍残留约 **7%–11% 的持续减速**。因此 decode 阶段的 `torch.profiler` 被严格隔离到整个测量流程的最末端，其后不再安排任何性能读数。
4. **固定 `nextn` 扫描与后置接受率换算（`examples/sweep/`）**：`run_sweep.sh` 强制关闭 `PROFILE=0` 与 `DEEPINFER_ENABLE_MTP_VARLEN=0`（消除动态接受率波动），并为每个扫描点递增 `MASTER_PORT` 规避 TCPStore `TIME_WAIT` 端口卡死。`results.jsonl` 只落盘原始 `decode_avg_sps`、`prefill_window_tokens/seconds` 等基础量；绘图阶段由 `plot_pareto.py` 按期望每步产出 token 数 $\tau = 1 + n_{\text{nextn} } \cdot a$（例如官方基准中 $n_{\text{nextn} }=3, a=0.75 \implies \tau=3.25$）统一换算两轴：

$$
\text{Per-User Speed} = \text{SPS} \cdot \tau, \qquad \text{Output Throughput} = \frac{\text{SPS} \cdot B_{\text{decode} } \cdot \tau}{\text{CP} }
$$

一次集群扫点即可在任意投机接受率假设下无损重算整条 Pareto 曲线。

### 4.2 图内零同步计时、双端 Trace 拼接与在线 HTTP Profiler

为了在 CUDA Graph 重放与多端部署下看清微秒级热点，DeepInfer 配套了三层观测工具：

- **双缓冲图内计时（`CUDAGraphTimer`）**：常规 `torch.cuda.Event` 会破坏 CUDA Graph 捕获或被迫在每步同步等待。`deepinfer/timer.py` 与 `csrc/graph_timer/graph_timer_cuda.cpp` 利用 CUDA Graph 外部事件机制破局：捕获阶段以 `cudaEventRecordExternal` 标志将 buffer 0 起止事件烘焙进图中；`register_graph()` 通过 `cudaGraphGetNodes` 扫描全部 `cudaGraphNodeTypeEventRecord` 节点，按事件句柄身份配对所有探针并分配 buffer 1 乒乓事件；每次重放前 `flip_event_buffer()` 翻转缓冲区索引，通过 `cudaGraphExecEventRecordNodeSetEvent` 原地切换图执行实例的事件目标（若 `installed_buffer == buffer` 则跳过重绑），从而在不中断图流水的前提下，让第 $t+1$ 步重放与第 $t$ 步的 `flush_out()` 耗时读取安全重叠。（目前 `csrc/graph_timer/graph_timer_asc.cpp` 为接口占位，`CUDAGraphTimer.supported()` 仅在 `PLATFORM.is_gpu and envs.DEEPINFER_ENABLE_CUDAGRAPH_TIMER` 时生效。）
- **统一 CUDA/NPU Chrome Trace 拼接（`examples/_trace.py`）**：`benchmark.py` 对 prefill 与 decode 分别独立采集（避免中间 100+ 步空耗撑爆内存），随后由 `_trace.py` 首尾拼接为单份 Chrome trace。`dump_trace()` 必须在下一段 profiler 启动前立即落盘（防止 CUPTI 清空前段时间戳导致 `ts=0`），并将 NPU 导出的裸事件数组封装为标准 `{"traceEvents": ...}`，统一把字符串/浮点 `ts`、`dur` 转成 `Decimal` 做无损算术，把 NPU 的字符串关联 ID（`correlation`、`External id`、`ac2g` 箭头）转为 `int`。拼接时精确裁剪 prefill 满 chunk 段与 decode 末尾 `decode_steps` 步（舍弃前 2 步以消化 NPU 较长的 profiler 冷启动开销），通过 `_rebase()` 将 decode 时间轴左移衔接至 prefill 末尾并整体抬高关联 ID 防止撞号，最后用 `_expand_sample_gpu_annotations()` 根据 CPU 嵌套区间为每条 GPU stream 补全外层 `deepinfer:launch_sample` 标注。
- **生产级在线 HTTP Profiler（`deepinfer/engine/profile_server.py`）**：默认关闭（`DEEPINFER_PROFILE_HTTP_ENABLE=1` 开启），在 daemon 线程中懒加载 FastAPI/uvicorn（避免默认关闭时每个 engine 进程白付约 0.94s 的导入开销）并监听 `DEEPINFER_PROFILE_HTTP_PORT_BASE + gpu_id`（基址默认 6070）。HTTP 协程与 engine 主循环通过单槽 `_pending_req` + `threading.Event` 交接（并发请求立即返回 `409 Conflict`），借助 `Future.set_running_or_notify_cancel()` 实现与 30s 拾取超时的原子取消协议，杜绝已返回 `503` 的请求事后复活；由于 Kineto 回调绑定采集线程，`profiler.start()` / `stop()` 严格留在 engine 线程内执行，而单次高达数百 MB（实测约 4.9 MB/step，上限 50 步）的 `export_chrome_trace` 落盘则卸载至单 worker 线程池 `_io_pool`，不阻塞事件循环与推理主循环。

### 4.3 四级精度与性能回归体系

任何底层算子优化或跨硬件移植，都必须通过四级渐进式验证门禁：

| 层级 | 入口与产物 | 验证范围与判据 |
| --- | --- | --- |
| L0 算子微基准 | `tilelang_ops/conftest.py` + `tile_kernels.testing.pytest.*` | xdist worker 启动前以零 torch 方式绑卡；逐算子数值单测、显存画像与耗时回归阈值检测（默认 15% / 3.0 $\mu\text{s}$），Ascend 未实现算子通过 `KernelUnavailableError` 自动跳过 |
| L1/L2 架构特性等价性 | `examples/yoco/yoco_equiv.py`、`tests/models/test_batch_invariant.py`、`test_kl.py` | L1 (`mask-compact`) 零权重秒级验证 10 类 YoCo 分块/边界可见域元数据；L2 (`logp`+`compare`) 在 8 卡上逐元素比对 `mask` 与 `compact` 的 logprob/top-K（`--mtp` 额外按位比对 DFlash confidence）；`test_batch_invariant.py` 校验 `DEEPINFER_BATCH_INVARIANT=1` 下 64 请求合批与单请求输出完全一致；`test_kl.py` 比对多模态逐 token 解码与整段 prefill 的 logprob KL |
| L3 端到端确定性指纹 | `tests/models/test_offline_inference.py` + `offline_decode_ppl.json` | 固化分平台（NVIDIA `EP4/CP2`、Ascend `EP16/CP8`，均为 `DP2`、`nextn=5`、`BATCH_INVARIANT=1`、`MTP_VARLEN=0`、`ZOS=1`）短/长文本与 1/3/5 图多模态的精确浮点 `decode_ppl` 指纹（`actual == expected`）及 regex/JSON/EBNF 结构化输出检查 |
| L4 离线大模型评测 | `eval/run_eval.py` + `eval/score.py` | 生成与评分彻底解耦（`raw_rank*.jsonl` + `meta.json` $\to$ `scored.jsonl` + `summary.json`），支持不重跑推理直接切换 `rule`/`llm` 评判并校验 `coverage_complete` 与 `rule_vs_llm_agreement`；覆盖 AIME 2026（30 题 × 32 采样，参考 Pass@1 99.9%）、GPQA Diamond（198 × 8，93.4%）与多模态 HLE（2500 题含 342 图，42.6%，强制 LLM Judge） |

## 5. 持续跟踪观察点：`origin/nv-dev` 演进与未来方向

在主线 `main`（`68f0edb`）之外，仓内的 `origin/nv-dev` 分支（HEAD `78f57c1`，分叉自 `5537415`）已经给出了 DeepInfer 面向下一类硬件形态的清晰演进路线——**把对“多厂商”的抽象延展到“同厂商跨微架构家族”**，首批落地的正是无 NVLink 的工作站/PCIe 级 Blackwell **NVIDIA SM120**（RTX PRO 6000 Blackwell 类显卡）：

1. **SM120 离线推理与 FlashInfer 替换（`efecbb5`、`README.sm120.md`）**：`build.sh` 自动检测首张可见卡架构（支持 `DEEPINFER_NVIDIA_ARCH=sm100` / `sm120` 覆盖），在 SM120 上改为构建 `vendor/DeepGEMM-sm120` 并引入 **FlashInfer** 替代 `FlashMLA` 与 `DeepSelect`（承担稀疏 MLA、融合 DSA Indexer 与 Top-K）。由于工作站内核可能限制单次长期 pin 大小，宿主机共享内存以 64 MiB 分块 pin（`PlatformGPU._pinned_chunks`），Engram 词表常驻宿主机 `/dev/shm`；同时在引擎启动期显式拒绝尚不支持的 `cp > 1`、`MTP_VARLEN=1`、`BATCH_INVARIANT=1` 与 GPU Engram 选项。此外 `eval/` 新增了 GSM8K 与多模态 CV-Bench 评测套件。
2. **FlashInfer Cake MegaMoE 取代 DeepEP（`2155f3e`、`4bc0ced`、`a2d45e4`、`cake_moe.py`）**：新增 `DEEPINFER_SM120_EP_BACKEND`（`auto` / `cake` / `nccl`）。在 `cake` 模式下，每层仅以单个持久化核 `sm120_mxfp4_mxfp8_bf16_cake` 融合 token dispatch、MXFP8×MXFP4 路由专家双 GEMM、FP8 共享专家与 combine：具备 PCIe peer 映射的卡对直走 PCIe，其余走网卡 NCCL GIN；prefill 按 `DEEPINFER_SM120_CAKE_CHUNK_TOKENS`（默认 2048，工作区约 3.2 MiB/row）分块控显存，并将溢出等协议错误累积在 GPU 标志位上，每步无同步异步检查。按 `README.sm120.md` 实测，8 卡 SM120（`decode_num_requests=64`、`nextn=5`）下 Cake 解码速度达到 **9.93 steps/s**，相比 DeepEP 的 7.18 steps/s 提升 **38%**，且 prefill 吞吐基本持平（4457 vs 4520 tokens/s/GPU）。
3. **NCCL 2.30.7 单版本收口（`aad1fc6`、`fe13eb0`）**：DeepEP 依赖 NCCL $\ge$ 2.31，而 Cake 严格要求 **NCCL 2.30.7**（新版 NCCL 会触发 Cake 核寄存器溢出并拒绝启动），单个进程又只能加载一份 `libnccl.so.2`。`nv-dev` 干脆在 SM120 构建中彻底移除 DeepEP，全局锁定 NCCL 2.30.7，并在安装后校验 PyTorch 实际加载的 NCCL 版本。
4. **NVIDIA 家族能力表重构（`9da41ad`、`deepinfer/platform.py`）**：为避免 SM120 适配演化出新的 `if is_sm120:` 泛滥，该提交引入不可变数据类 `NvidiaArch` 与按 compute capability 主版本号索引的 `NVIDIA_ARCHS` 能力表（10 $\to$ `sm100`，12 $\to$ `sm120`），将 `sm100_fused_kernels`、`grouped_gemm_zero_padding`、`kv_block_alignment`（128B vs 512B）与 `default_comm_sms`（`None` vs `12`）收敛为能力查询属性（如 `PLATFORM.has_sm100_fused_kernels`），让后续新架构只需追加一行表项。

放眼后续版本，还有三条值得持续跟踪的演进主线：

- **E/P/D 分离编排与全局负载均衡器开源进展**：`README.md` 与 `doc/inference_deployment_qa.md` 指出引擎侧绝大部分分离能力已经就绪，但基于二次耗时模型 `cost(q, c)` 的 Prefill Load Balancer、兼顾并发与 KV 长度的 DualPath Decode Load Balancer 仍与内部基础设施紧耦合，尚未开源。
- **72 小时级 KVStore 与 3FS 接入接口**：线上系统通过 3FS（10+2 EC、约 100 PiB SSD、Agent 72h / Chatbot 7d TTL）配合 GDR 异步 swap-in 与 400G VLAN 跨机 SWA 拉取实现长窗缓存复用；若后续开放标准化 KVStore connector，将补齐开源离线引擎到完整云服务的最后一块拼图。
- **多硬件特性收敛与新模型演进**：包括 `nv-dev` 合并回 `main`、Ascend 端补齐 Engram Host Offload 与 `CUDAGraphTimer` 设备原语，以及借助现有的五层抽象与能力表架构承接下一代 DeepSeek 模型与异构芯片家族。

至此，DeepInfer 六篇系列解析全部完结。从[第一篇的软硬协同全景](/blog/2026/12/08/deepinfer-01-overview-codesign/)到本篇的多硬件生态与工业级验证闭环，DeepInfer 展示了一条极其克制且务实的系统工程主线：**一切复杂性只在边界处消化，核心热路径只保留贴近物理硬件的最小抽象。**
