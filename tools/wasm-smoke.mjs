#!/usr/bin/env node
// WASM 桥冒烟测试（第 1 阶段）。
//
// 在 **Node** 里直接驱动 `front/assets/pkg/riscv_sim_kernel.js`——也就是
// 浏览器 Worker 加载的那**同一个**产物——把 `process_message` 这条桥从头
// 走一遍：
//
//   Nop → LoadProject → Subscribe → StepN → ReadMemory → SetBreakpoint
//       → Continue → 畸形输入
//
// 它验的是**桥的形状**（契约消息进 / 契约事件数组出）与**真实执行**
// （demo 固件真的跑起来了、寄存器值对、断点真的命中）。
//
// ## 前置
//
// 先编 WASM：
//
//     tools/build-wasm.sh            # 或 --release
//
// 产物不在（`front/assets/pkg/` 被 gitignore）时脚本**跳过**并退出 127
// （与 `tools/browser-verify.mjs` 同一口径：127 = 前置条件缺失，不是
// 「验证通过」——CI 只看退出码时，「没跑」绝不能被当成「过了」）。
//
// ## 用法
//
//     node tools/wasm-smoke.mjs

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DEMO_FIRMWARE_BYTES } from "../front/dev/demo-firmware.js";
import { PLATFORM_SCHEMA_VERSION, SCHEMA_VERSION } from "../front/lib/message.js";
// ⚠️ **命名空间导入**：`PLATFORM_RULES_VERSION` 住在**同一个**镜像模块里，
//   但它**这一条 lane 上还不存在**（契约层与前端镜像各由别的 lane 落）
//   ⇒ ⇒ 具名导入在它还不存在时**把整个脚本打成链接期错误** ⇒ ⇒ 这里用
//   命名空间导入读它（不存在时是 `undefined` ⇒ ⇒ 那正是「跳过」的情形）。
import * as messageMirror from "../front/lib/message.js";
// ⚠️ **真前端算法**（D-148 缺的那半）：`diffMemoryMapOps` 是前端自己的
//   **纯函数** ⇒ ⇒ 直接 import 它 ⇒ ⇒ **不复制**一份到工具层
//   （复制的那份**永远不会跑** ⇒ 又是 D-147 那种「接不进判定」的缺口）。
import { diffMemoryMapOps } from "../front/views/components/memory-map.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const pkgDir = resolve(repoRoot, "front/assets/pkg");
const glue = resolve(pkgDir, "riscv_sim_kernel.js");
const wasm = resolve(pkgDir, "riscv_sim_kernel_bg.wasm");

if (!existsSync(glue) || !existsSync(wasm)) {
    console.error([
        "SKIP: WASM 产物不存在（先跑 tools/build-wasm.sh）",
        `  期望：${glue}`,
        `  期望：${wasm}`,
    ].join("\n"));
    process.exit(127);
}

/**
 * demo 固件（40 字节，RV32I 手写编码，小端）。
 *
 * ⚠️ **直接 import 前端那份**，不复制常量：两份字节一旦漂移，这个脚本
 * 就会绿着测一个前端根本没发的程序，而浏览器复验走的是前端那份——
 * 两个「真机证据」指向不同的固件。（V-B 检视发现 · 中危 2）
 */
const DEMO_BYTES = DEMO_FIRMWARE_BYTES;

/** demo 固件的断点靶点。 */
const DEMO_BREAKPOINT_ADDR = 0x20;

/** demo 固件写进内存的目标地址。 */
const DEMO_STORE_ADDR = 0x100;

const mod = await import(pathToFileURL(glue).href);
// Node 的 `fetch` 不支持 `file://`，所以把 wasm 字节直接交给 init
// （浏览器里 `init()` 无参即可——它按 `import.meta.url` 解析）。
// 新版 wasm-bindgen 的 init 收一个对象参数，位置参数已废弃。
await mod.default({ module_or_path: readFileSync(wasm) });

/** 内核自己报的协议版本 —— 发命令时用它（见 `send()` 的注释）。 */
const kernelSchemaVersion = mod.protocol_schema_version();

/**
 * 契约层（Rust）的 `SCHEMA_VERSION` —— **直接读源码**。
 *
 * ⚠️ **为什么不能在本脚本里再抄一份**：v0.20 之前，这里硬编码着 `2`。
 * 契约升到 v3 时，那条断言**静默失配**（门禁红着，却没人发现它早该改）⇒
 * 门禁脚本里的「协议版本」必须是**推导出来的**，不是**抄下来的**。
 *
 * ⚠️ 解析失败 ⇒ 直接抛错：读不到版本号时**不能**当成「跳过」——
 * 那会让这条门禁**悄悄消失**。
 */
function rustSchemaVersion() {
    const src = readFileSync(resolve(repoRoot, "crates/contract/src/lib.rs"), "utf8");
    const m = src.match(/pub const SCHEMA_VERSION:\s*u32\s*=\s*(\d+)/);
    if (!m) {
        throw new Error("读不到契约层的 SCHEMA_VERSION（crates/contract/src/lib.rs）");
    }
    return Number(m[1]);
}

/** 契约层（Rust）的协议版本。 */
const contractSchemaVersion = rustSchemaVersion();

/**
 * 契约层（Rust）的**合法性规则集版本** —— **直接读源码**。
 *
 * ⚠️ **与 `rustSchemaVersion()` 同一个手法**：读源码 + 正则推导 ⇒ ⇒
 *   **不抄常量**（抄的那份会与契约层**静默漂移**）。
 *
 * ⚠️ **读不到 ⇒ 返回 `null`**（不是抛错）：这个常量**比本脚本新**
 *   ⇒ ⇒ 契约层那一侧还没施工时它** legitimately 不存在** ⇒ ⇒ 那是
 *   「**环境不完整**」，不是「版本对不上」⇒ ⇒ 抛错会把「还没施工」
 *   说成「坏了」。
 *
 * @returns {number|null}
 */
function rustPlatformRulesVersion() {
    const src = readFileSync(resolve(repoRoot, "crates/contract/src/platform.rs"), "utf8");
    const m = src.match(/pub const PLATFORM_RULES_VERSION:\s*u32\s*=\s*(\d+)/);
    return m ? Number(m[1]) : null;
}

/**
 * M-11 的执行轨迹 **CSV 表头** —— 从 Rust 源码推导。
 *
 * ⚠️ **不写死**（v0.20 检视 B · D-7）：门禁脚本里抄一份表头 ⇒ 改表头时
 * 门禁**误红**（而错不在被测代码）⇒ 一个会自己坏的断言比没有还糟。
 */
function rustTraceCsvHeader() {
    const src = readFileSync(
        resolve(repoRoot, "crates/kernel/src/m11_symbol/trace.rs"),
        "utf8",
    );
    const m = /pub const CSV_HEADER:\s*&str\s*=\s*"([^"]+)"/.exec(src);
    if (!m) {
        throw new Error("读不到 M-11 的 CSV_HEADER（crates/kernel/src/m11_symbol/trace.rs）");
    }
    return m[1];
}

let failures = 0;

/**
 * 断言。
 *
 * @param {string} what
 * @param {boolean} ok
 * @param {string} [detail]
 */
function check(what, ok, detail = "") {
    if (ok) {
        console.log(`  ok   ${what}`);
    } else {
        failures += 1;
        console.error(`  FAIL ${what}${detail ? ` — ${detail}` : ""}`);
    }
}

/**
 * 发一条契约命令，返回内核给的事件数组。
 *
 * @param {object|string} payload
 * @returns {object[]}
 */
function send(payload) {
    const message = {
        // 用**内核自己报的**版本发命令：契约规定「低于支持版本 → 拒」，
        // 所以发一个内核不认的版本会让每个断言都变成「命令被拒」，
        // 掩盖真正的被测行为。版本**对不对**由下面那条显式断言管。
        schema_version: kernelSchemaVersion,
        direction: "Command",
        seq: 1,
        payload: { Command: payload },
    };
    const out = mod.process_message(JSON.stringify(message));
    const events = JSON.parse(out);
    if (!Array.isArray(events) || events.length === 0) {
        throw new Error(`内核没有回事件：${out}`);
    }
    for (const e of events) {
        if (e.direction !== "Event") throw new Error("出参方向不是 Event");
        if (typeof e.seq !== "number") throw new Error("出参缺少 seq");
    }
    return events;
}

/**
 * 在事件数组里找第一个变体。
 *
 * @param {object[]} events
 * @param {string} variant
 * @returns {object|undefined}
 */
function find(events, variant) {
    return events.map((e) => e.payload.Event).find((p) => variant in p);
}

/**
 * 在事件数组里找一条**探针**波形流。
 *
 * ⚠️ 不能直接用 `find(events, "WaveformHistory")`：一次运行会推**两条**
 * 波形事件——寄存器增量 + 探针边沿——`find` 只会拿到第一条（寄存器那条）。
 * 所以这里按流 id 找。
 *
 * @param {object[]} events
 * @param {string} id — e.g. `"GPIO0.OUT"`
 * @returns {{id: string, label: string, edges: Array<{t_ps: string, value: number}>}|undefined}
 */
function findProbeStream(events, id) {
    for (const e of events) {
        const payload = e.payload.Event;
        if (!payload || !("WaveformHistory" in payload)) continue;
        const streams = payload.WaveformHistory.streams ?? [];
        const hit = streams.find((s) => s.id === id);
        if (hit) return hit;
    }
    return undefined;
}

/** 探针通道 id —— M-18 的 `"{外设 id}.{信号名}"`。 */
const GPIO_STREAM_ID = "GPIO0.OUT";

console.log("WASM 桥冒烟测试");
console.log(`  kernel_version          = ${mod.kernel_version()}`);
console.log(`  protocol_schema_version = ${mod.protocol_schema_version()}`);
console.log(`  ping                    = ${mod.ping("hello")}`);

check("ping 回声正确", mod.ping("hello") === "pong:hello");
check(
    "契约层（Rust）的 SCHEMA_VERSION 与前端 JS 镜像一致",
    contractSchemaVersion === SCHEMA_VERSION,
    `Rust ${contractSchemaVersion} vs JS ${SCHEMA_VERSION}`,
);
check(
    "内核的协议版本与契约层一致",
    kernelSchemaVersion === contractSchemaVersion,
    `内核 ${kernelSchemaVersion} vs 契约 ${contractSchemaVersion}`,
);

// -- 合法性规则集版本的一致性（裁决 O 的配套 · D-143）----------------------
//
// ⚠️ **口径**：这条断言钉的是「前端镜像 ↔ 契约层」的**漂移** ⇒ ⇒
//   **契约层还没有这个常量**时 ⇒ ⇒ **跳过并打印一句说明**（**不是**判红）
//   ⇒ ⇒ 那是「**环境不完整**」（两侧不同批就位），不是缺陷 ⇒ ⇒
//   判红等于把「还没施工」说成「坏了」。
// ⚠️ **一旦读到了该常量而值不一致** ⇒ ⇒ **必须红**（镜像漂了）。
{
    const rustRulesVersion = rustPlatformRulesVersion();
    if (rustRulesVersion === null) {
        console.log(
            "  skip  契约层暂无 PLATFORM_RULES_VERSION ⇒ 本条待整合批验证"
            + "（两侧同时就位后它会变成一条真断言）",
        );
    } else {
        const jsRulesVersion = messageMirror.PLATFORM_RULES_VERSION;
        check(
            "前端镜像的 PLATFORM_RULES_VERSION 与契约层一致",
            jsRulesVersion === rustRulesVersion,
            `Rust ${rustRulesVersion} vs JS ${jsRulesVersion ?? "（前端镜像没有这个常量）"}`,
        );
    }
}

// -- Nop ------------------------------------------------------------------
{
    const events = send("Nop");
    check("Nop 回一个 Tick", find(events, "Tick") !== undefined);
}

// -- 模板导入（配板 · v0.76 · STAGE-52 · B1 不兜底）------------------------
//
// ⚠️ **为什么必须先配板**：v0.76 起**无板装载被拒**（E_PLT-22 · 引导用户
// 从模板导入）⇒ ⇒ 冒烟流程在 LoadProject 之前**走一遍模板库链路**
// （`ListPlatformTemplates` → `GetPlatformTemplate` → `SetMemoryMap`）⇒ ⇒
// 这条门禁同时覆盖 **B-168 同源**的「模板导入 ⇒ 配板 ⇒ 装载」路径。
{
    const listed = send("ListPlatformTemplates");
    const listEvent = find(listed, "PlatformTemplates");
    check(
        "ListPlatformTemplates 回 3 块内置模板",
        listEvent?.PlatformTemplates?.templates?.length === 3,
        `实际 ${listEvent?.PlatformTemplates?.templates?.length}`,
    );

    const got = send({ GetPlatformTemplate: { id: "default" } });
    const templateEvent = find(got, "PlatformTemplate");
    const description = templateEvent?.PlatformTemplate?.description;
    check(
        "GetPlatformTemplate(default) 回完整描述",
        description?.id === "default",
        `实际 ${description?.id}`,
    );

    const mapped = send({
        SetMemoryMap: { description, expected_revision: null },
    });
    const mapEvent = find(mapped, "MemoryMap");
    check(
        "导入模板后 SetMemoryMap 立即生效（pending = false）",
        mapEvent?.MemoryMap?.pending === false,
        `实际 pending=${mapEvent?.MemoryMap?.pending}`,
    );
}

// -- LoadProject ----------------------------------------------------------
{
    const project = {
        id: "proj-smoke",
        name: "wasm smoke",
        tree: { root: { name: "MainBoard", component_id: null, children: [] } },
        images: [
            { name: "demo.bin", kind: "RawHex", source: { Bytes: DEMO_BYTES } },
        ],
        version: { schema: 1, isa: "RV32IMC", toolchain: "wasm-smoke" },
    };
    const events = send({ LoadProject: project });
    check("LoadProject 回一个 Tick", find(events, "Tick") !== undefined);
}

// -- Subscribe ------------------------------------------------------------
{
    const events = send({ Subscribe: { topic: "sim.registers" } });
    const wave = find(events, "WaveformHistory");
    check("Subscribe 推全量寄存器快照", wave !== undefined);
    const streams = wave?.WaveformHistory?.streams ?? [];
    check("全量快照 = 32 条 GPR + pc", streams.length === 33, `实际 ${streams.length}`);
}

// -- StepN ----------------------------------------------------------------
{
    const events = send({ StepN: { n: 4 } });
    const wave = find(events, "WaveformHistory");
    const streams = wave?.WaveformHistory?.streams ?? [];
    const value = (id) => {
        const s = streams.find((x) => x.id === id);
        return s ? s.edges[s.edges.length - 1].value : undefined;
    };
    check("StepN 后 x1 = 42", value("cpu.gpr.x1") === 42, `实际 ${value("cpu.gpr.x1")}`);
    check("StepN 后 x2 = 7", value("cpu.gpr.x2") === 7, `实际 ${value("cpu.gpr.x2")}`);
    check("StepN 后 x3 = 49", value("cpu.gpr.x3") === 49, `实际 ${value("cpu.gpr.x3")}`);
}

// -- 契约 v2 的新命令（真 wasm 产物）-------------------------------------
//
// 这一段验的是**契约 v2 新增的三条命令**在**真内核**上的行为：
// 协商、读寄存器、写寄存器。规格 §5 的语义逐条落地：
//
//   - `Negotiate`：宿主要求的**最低**版本高于内核支持的 → 拒（E_PROTO-01）；
//   - `ReadRegisters`：读是**钳位**，回复带**实际起点**；
//   - `WriteRegister`：写 x0 被**丢弃**但**仍回复**；写越界是**拒绝**
//     （E_DBG-01）而不是钳位——写钳位会静默写到别的寄存器。
{
    // 协商：正常路径
    // ⚠️ 宿主要求的**最低**版本 = 当前契约版本 ⇒ 内核的回包应当正好是它
    //    （版本是**推导出来的**，不是抄在这个脚本里的常量）。
    const neg = find(
        send({ Negotiate: { min_schema_version: SCHEMA_VERSION, cap_bits: 0 } }),
        "Negotiated",
    );
    check("Negotiate 回一个 Negotiated 事件", neg !== undefined);
    check(
        "协商的协议版本 = 当前契约版本",
        neg?.Negotiated?.schema_version === SCHEMA_VERSION,
        `实际 ${neg?.Negotiated?.schema_version}`,
    );
    check(
        "协商回了内核描述串（版本 + ISA）",
        typeof neg?.Negotiated?.kernel === "string" && /RV32IMC/.test(neg.Negotiated.kernel),
        `实际 ${JSON.stringify(neg?.Negotiated?.kernel)}`,
    );

    // 协商：宿主要求的版本高于内核 → 拒
    const negBad = send({ Negotiate: { min_schema_version: 99, cap_bits: 0 } });
    const negErr = find(negBad, "Error");
    check(
        "Negotiate 版本太高被拒（E_PROTO-01）",
        negErr?.Error?.code === "E_PROTO-01",
        `实际 ${negErr?.Error?.code}`,
    );

    // 读寄存器：钳位 + 回报实际起点
    const read = find(send({ ReadRegisters: { index: 1, count: 3 } }), "Registers");
    check("ReadRegisters 回一个 Registers 事件", read !== undefined);
    check(
        "读到的 x1/x2/x3 是固件真的算出来的值",
        JSON.stringify(read?.Registers?.values) === JSON.stringify([42, 7, 49]),
        `实际 ${JSON.stringify(read?.Registers?.values)}`,
    );

    // 读寄存器：区间越过寄存器表末尾 → 钳到末尾
    const clamped = find(send({ ReadRegisters: { index: 30, count: 10 } }), "Registers");
    check(
        "读的区间越界时钳到寄存器表末尾",
        clamped?.Registers?.index === 30 && clamped?.Registers?.values?.length === 2,
        `实际 index=${clamped?.Registers?.index} len=${clamped?.Registers?.values?.length}`,
    );

    // 读寄存器：count = 0 → **回复空区间**（不是不回复——不回复与消息
    // 丢失不可区分，M-05 会超时拒绝）
    const empty = find(send({ ReadRegisters: { index: 0, count: 0 } }), "Registers");
    check(
        "count = 0 回复空区间（而不是不回复）",
        empty !== undefined && Array.isArray(empty?.Registers?.values) &&
            empty.Registers.values.length === 0,
        `实际 ${JSON.stringify(empty?.Registers)}`,
    );

    // 写寄存器：写 x0 被丢弃但仍回复
    const w0 = find(send({ WriteRegister: { index: 0, value: 0xDEAD } }), "Registers");
    check(
        "写 x0 被丢弃但仍回复（值恒为 0）",
        JSON.stringify(w0?.Registers?.values) === JSON.stringify([0]),
        `实际 ${JSON.stringify(w0?.Registers?.values)}`,
    );

    // 写寄存器：越界是**拒绝**（E_DBG-01），不是钳位
    const wBad = find(send({ WriteRegister: { index: 99, value: 1 } }), "Error");
    check(
        "写越界被拒（E_DBG-01），不是钳位",
        wBad?.Error?.code === "E_DBG-01",
        `实际 ${wBad?.Error?.code}`,
    );

    // 写寄存器：正常写要真的写进去（能被读回来）
    //
    // ⚠️ 写的是 x5，而 demo 固件在 0x1c 用 x5 作 GPIO 基址
    // （`sw x6, 4(x5)`）。**这不影响后面的探针断言**：固件在 0x14
    // 有 `lui x5, 0x40000`，探针段的 `StepN(4)` 正好执行 0x10→0x14→
    // 0x18→0x1c，x5 在那之前就被**重新设回** 0x4000_0000 了。
    send({ WriteRegister: { index: 5, value: 0x1234 } });
    const back = find(send({ ReadRegisters: { index: 5, count: 1 } }), "Registers");
    check(
        "写进 x5 的值能被读回来",
        back?.Registers?.values?.[0] === 0x1234,
        `实际 ${JSON.stringify(back?.Registers?.values)}`,
    );
}

// -- 探针流（D-46）--------------------------------------------------------
//
// 波形管道是**真的**接上的：demo 固件写 GPIO0.OUT → M-15 报边沿 →
// M-18 判沿 → 宿主推成契约的 `WaveformHistory`。
//
// 这里特意**不用** mock：跑的是 `front/assets/pkg/` 里那个真 wasm 产物。
{
    // 订阅探针流：内核会**强制**推一次通道列表（哪怕还没有边沿）。
    const subEvents = send({ Subscribe: { topic: "sim.waveform" } });
    const stream = findProbeStream(subEvents, GPIO_STREAM_ID);
    check("订阅探针流后列出了 GPIO0.OUT 通道", stream !== undefined);
    check(
        "刚订阅时通道还没有边沿",
        (stream?.edges ?? []).length === 0,
        `实际 ${JSON.stringify(stream?.edges)}`,
    );

    // demo 固件的第 8 条指令写 GPIO0.OUT —— 跑到那里就该有边沿了。
    // （前 4 条指令上面已经跑过，这里再跑 4 条。）
    const runEvents = send({ StepN: { n: 4 } });
    const runStream = findProbeStream(runEvents, GPIO_STREAM_ID);
    check(
        "固件写 GPIO 后探针流带来一条边沿",
        (runStream?.edges ?? []).length === 1,
        `实际 ${JSON.stringify(runStream?.edges)}`,
    );
    check(
        "边沿的值是固件写进去的引脚位图（1）",
        runStream?.edges?.[0]?.value === 1,
        `实际 ${runStream?.edges?.[0]?.value}`,
    );
    check(
        "边沿带的是**真实**的虚拟时间戳（不是 0）",
        // 契约 v2：虚拟时间在线上是**十进制字符串**（§2.2）——u64 走
        // JSON 数字会落到 JS double，只精确到 2^53。所以这里既要看它
        // 是字符串形态，也要看它折算出来确实大于 0。
        typeof runStream?.edges?.[0]?.t_ps === "string" &&
            /^\d+$/.test(runStream.edges[0].t_ps) &&
            Number(runStream.edges[0].t_ps) > 0,
        `实际 ${JSON.stringify(runStream?.edges?.[0]?.t_ps)}`,
    );
}

// -- ReadMemory -----------------------------------------------------------
{
    const events = send({ ReadMemory: { addr: DEMO_STORE_ADDR, size: "Word" } });
    const read = find(events, "MemoryRead");
    check(
        "ReadMemory 读回 sw 写的值 49",
        read?.MemoryRead?.value === 49,
        `实际 ${JSON.stringify(read?.MemoryRead)}`,
    );
}

// -- 契约 v3 的调试面（M-11 · STAGE-5）-------------------------------------
//
// ⚠️ 这四条命令在**真 wasm 产物**上跑 ⇒ 证明「接缝被接上」，而不只是
//    「Rust 侧的单元能过」。
//    （浏览器里的生产路径就是这条：前端 → Worker → wasm → 内核。）
{
    // ① `Disasm` ⇒ 一条 `Disasm` 事件，条目带**真实**的助记符。
    const disasm = find(send({ Disasm: { addr: 0, count: 3 } }), "Disasm");
    const entries = disasm?.Disasm?.entries ?? [];
    check("Disasm 回一个 Disasm 事件", disasm !== undefined);
    check("Disasm 给出三条指令", entries.length === 3, `实际 ${entries.length}`);
    check(
        "Disasm 的第一条是 demo 固件的第一条指令（addi ra,zero,42）",
        entries[0]?.mnemonic === "addi ra,zero,42",
        `实际 ${JSON.stringify(entries[0])}`,
    );
    check(
        "Disasm 的机器码是固件里的真机器码",
        entries[0]?.code === 0x02a00093,
        `实际 ${JSON.stringify(entries[0]?.code)}`,
    );

    // ② `ResolveLine` ⇒ 一条 `SourceLocation` 事件（Wave 1 = 降级态）。
    const loc = find(send({ ResolveLine: { addr: 0 } }), "SourceLocation");
    check("ResolveLine 回一个 SourceLocation 事件", loc !== undefined);
    check(
        "ResolveLine 在无 DWARF 时给降级态（行号 0）",
        loc?.SourceLocation?.line === 0 && loc?.SourceLocation?.file === "",
        `实际 ${JSON.stringify(loc?.SourceLocation)}`,
    );

    // ③ `SetTraceEnabled` ⇒ 一条 `TraceState` 事件。
    const state = find(send({ SetTraceEnabled: { enabled: true } }), "TraceState");
    check("SetTraceEnabled 回一个 TraceState 事件", state !== undefined);
    check(
        "SetTraceEnabled 回显开关状态",
        state?.TraceState?.enabled === true,
        `实际 ${JSON.stringify(state?.TraceState)}`,
    );

    // ④ `ExportTrace`（执行轨迹 / CSV）⇒ 一条 `TraceExport` 事件。
    const exported = find(
        send({ ExportTrace: { source: "Execution", format: "Csv", offset: 0, limit: 0 } }),
        "TraceExport",
    );
    const chunk = exported?.TraceExport?.chunk ?? "";
    check("ExportTrace 回一个 TraceExport 事件", exported !== undefined);
    check(
        "执行轨迹导出带 CSV 表头",
        chunk.startsWith(rustTraceCsvHeader()),
        `实际 ${JSON.stringify(chunk.slice(0, 80))}`,
    );
    check(
        "执行轨迹里能看到指令条目（kind = instruction）",
        chunk.includes(",instruction,"),
        `实际 ${JSON.stringify(chunk.slice(0, 200))}`,
    );

    // ⚠️ **时间轴必须真的动**：时间列**全是 0** ⇒ 导出看着有数据，却读不出
    //    「什么时候发生的」（M-14 的 `Bus::set_now_ps` 没接线的症状）。
    const stamps = chunk
        .split("\n")
        .slice(1)
        .filter((l) => l.trim().length > 0)
        .map((l) => Number(l.split(",")[0].replace(/"/g, "")));
    check("执行轨迹导出行数不为 0", stamps.length > 0, `实际 ${stamps.length}`);
    check(
        "时间戳不是恒 0（时间轴是活的）",
        stamps.some((t) => t > 0),
        `实际 ${JSON.stringify(stamps)}`,
    );

    // ⑤ 非法组合被**拒绝**（不「换一个格式凑合」）。
    const bad = send({ ExportTrace: { source: "Execution", format: "Vcd", offset: 0, limit: 0 } });
    const err = find(bad, "Error");
    check(
        "执行轨迹 + VCD 被拒（E_CTX-03）",
        err?.Error?.code === "E_CTX-03",
        `实际 ${JSON.stringify(err?.Error)}`,
    );
}

// -- 断点 -----------------------------------------------------------------
{
    send({ SetBreakpoint: { id: 1, addr: DEMO_BREAKPOINT_ADDR, source_hint: null, enabled: true } });
    const events = send("Continue");
    const halted = find(events, "Halted");
    check("Continue 命中断点", halted !== undefined);
    check(
        "断点原因 = Breakpoint",
        halted?.Halted?.reason === "Breakpoint",
        `实际 ${halted?.Halted?.reason}`,
    );
    check(
        "断点命中时 PC 停在断点地址",
        halted?.Halted?.pc === DEMO_BREAKPOINT_ADDR,
        `实际 ${halted?.Halted?.pc}`,
    );
}


// -- 畸形输入 -------------------------------------------------------------
{
    const out = JSON.parse(mod.process_message("{not json"));
    check("畸形输入回一个 Error 事件", out.length === 1);
    // 不只看数组长度：内核若回一个 `direction:"Command"` 的消息，长度
    // 仍然是 1，这条断言会绿。方向与 seq 都要断言。（V-B 检视 · 低危 2）
    check(
        "畸形输入回的是 Event 方向",
        out[0]?.direction === "Event",
        `实际 ${out[0]?.direction}`,
    );
    check(
        "畸形输入回的事件带合法 seq",
        typeof out[0]?.seq === "number" && Number.isFinite(out[0].seq),
        `实际 ${out[0]?.seq}`,
    );
    const err = out[0]?.payload?.Event?.Error;
    check("错误码是 E_PROTO-08", err?.code === "E_PROTO-08", `实际 ${err?.code}`);
}

// -- 板级差量等价性（D-148 · STAGE-18 §4.1 · 裁决 K / L）------------------
//
// 这一段钉的是台账 **D-148**：等价性**只覆盖了手写的 ops** ⇒ 「前端算出来
// 的 ops」那半边只有**真机层**（T-4）覆盖，而真机门禁**不进默认门禁**
// ⇒ ⇒ 默认门禁里**没有**那条覆盖。
//
// 这里补上的正是那半：ops 由**真前端算法**（`diffMemoryMapOps`，前端自己
// 的纯函数）算出来 ⇒ ⇒ 验的是「**前端算 ops + 内核合成**」**合起来**那条
// 链 ⇒ ⇒ **真 WASM 产物**（不是 mock）+ **真前端算法**（不是手抄）。
//
// ⚠️ **流程顺序固定**（规格 §4.1）：
//   ① `UnloadProject` ⇒ `image_loaded` 变假 ⇒ 之后的 `SetMemoryMap`
//      **立即生效**（已装载工程时它是「挂起待生效」⇒ 生效图**不变**⇒
//      ⇒ 等价性会**假红 / 假绿**）。
//   ② 基座描述 `base` + 草稿描述 `draft`（**元数据逐字段相同** ⇒ 差量路径
//      才成立 —— 差量**不覆盖元数据**）。
//   ③ `SetMemoryMap { base }` ⇒ 生效图 **A**。
//   ④ **真前端算法**算 ops ⇒ `PatchMemoryMap { ops }` ⇒ 生效图 **B**。
//   ⑤ **独立**地再走一遍整份路径 ⇒ 生效图 **C**。
//   ⑥ 断言 `canonical(B) ≡ canonical(C)`（**逐字段相同**）。
//   ⑦ **必要对照**：断言 `canonical(B) ≢ canonical(A)`（**确实改了**）。
//
// ⚠️ **规范形式的口径与宿主层同一个**（`crates/kernel/src/kernel_host/
//   tests_board_delta_equivalence.rs` 的 `canonical_value`）⇒ ⇒ 工具层与
//   宿主层**各一份**、**同口径**（规格 §4.1）⇒ ⇒ **不**把宿主层那份
//   搬过来抄成第二份真相。
{
    /**
     * 一张描述的**规范形式**（键序无关 —— 裁决 L）。
     *
     * ⚠️ **对象键递归排序** ⇒ 键的顺序**不进判据**。
     * ⚠️ **`regions` 按基址排序** ⇒ 两条路径各自的段列表顺序（整份路径 =
     *   调用方给的顺序、差量路径 = 基座的顺序）**不会**让等价性判红 ⇒ ⇒
     *   而段的**集合**与每一段的**每一个字段**仍然被**逐条**比。
     *
     * @param {unknown} value
     * @returns {unknown}
     */
    function canonicalValue(value) {
        if (Array.isArray(value)) return value.map(canonicalValue);
        if (value !== null && typeof value === "object") {
            const out = {};
            for (const key of Object.keys(value).sort()) {
                let item = canonicalValue(value[key]);
                if (key === "regions" && Array.isArray(item)) {
                    item = [...item].sort(
                        (a, b) =>
                            (Number(a?.base ?? 0) >>> 0) - (Number(b?.base ?? 0) >>> 0),
                    );
                }
                out[key] = item;
            }
            return out;
        }
        return value;
    }

    /**
     * 规范形式的**字符串**（比较用）。
     *
     * ⚠️ **缺图时给一个显式的哨兵**（不是 `undefined`）⇒ ⇒ 两个都缺图
     *   时**不会**因为「`undefined === undefined`」而判成**相等** ⇒ ⇒
     *   「内核根本没回 MemoryMap 事件」不会变成**假绿**。
     *
     * @param {unknown} description
     * @returns {string}
     */
    function canonicalDescription(description) {
        if (description === undefined || description === null) return "<没有生效图>";
        return JSON.stringify(canonicalValue(description));
    }

    /** 截断详情（断言的 detail 不该刷屏）。 */
    function brief(text, max = 220) {
        const value = String(text);
        return value.length > max ? `${value.slice(0, max)}…` : value;
    }

    /**
     * 一张「用户配的板」的**元数据** —— 两条路径**共用**同一份定义。
     *
     * ⚠️ **每次调用都新建** ⇒ ⇒ 两条路径的基座**互不影响**（裁决 L：
     *   「别在同一份描述上先跑整份再跑差量」——第一次运行**可能改了**基座）。
     *
     * @returns {object}
     */
    function boardMetadata() {
        // ⚠️ **v0.77（STAGE-53）**：`region_budget_bytes` / `max_region_bytes`
        //   两个键**已从描述里删掉**（预算概念整体退役 ⇒ 段的 `size` 就是
        //   它的容量）⇒ ⇒ 夹具**不能再带**它们：内核照收但**不回写**
        //   （`PlatformDescription` 没有这两个字段）⇒ ⇒ 规范化比对照样判
        //   「A ≠ 基座 / B ≠ 草稿」⇒ ⇒ 断言全红（那正是本夹具此前 3 项失败
        //   的唯一原因）。老描述**带**这两个键仍能解析（serde 忽略未知键）
        //   ⇒ ⇒ 所以少了它们只是**去掉噪音**，不是改判据。
        return {
            schema_version: PLATFORM_SCHEMA_VERSION,
            id: "smoke-board",
            name: "Smoke board",
            priority: 100,
        };
    }

    /**
     * **基座** —— 一段 RAM + 一个 UART 外设窗口。
     *
     * ⚠️ 器件参数**合法**（V-13 / V-14 会查区间 ⇒ `baud_rate ≥ 1`；
     *   图里**没有 PLIC** ⇒ V-15 不适用）。
     *
     * @returns {object}
     */
    function boardBaseDescription() {
        return {
            ...boardMetadata(),
            regions: [
                { kind: "ram", base: 0x0000_0000, size: 0x0001_0000 },
                {
                    kind: "peripheral",
                    base: 0x6000_0000,
                    device: {
                        device: "uart16550",
                        id: "UART0",
                        irq_line: 10,
                        baud_rate: 115200,
                    },
                },
            ],
        };
    }

    /**
     * **草稿** —— 改 RAM 的 `size` + 加一段 ROM + 删掉那个外设窗口。
     *
     * ⚠️ **元数据与基座逐字段相同** ⇒ ⇒ 差量路径才成立（差量**不覆盖**
     *   元数据 ⇒ 改身份属于「换一块板」⇒ 走整份替换）。
     *
     * ⚠️ **段的顺序刻意与基座不同**（ROM 在前）⇒ ⇒ 整份路径保留**调用方
     *   给的顺序**、差量路径保留**基座的顺序** ⇒ ⇒ 两条路径的**段列表顺序
     *   天然不同** ⇒ ⇒ 「规范形式里按基址排序」这一步**真的被走到**
     *   （去掉它 ⇒ 等价性立刻**假红** ⇒ ⇒ 那正是规格 §10.1 的变异 C-1）。
     *
     * @returns {object}
     */
    function boardDraftDescription() {
        return {
            ...boardMetadata(),
            regions: [
                { kind: "rom", base: 0x5000_0000, size: 0x0000_1000 },
                { kind: "ram", base: 0x0000_0000, size: 0x0002_0000 },
            ],
        };
    }

    // ---- ① 卸载工程 ⇒ `image_loaded` 变假 ⇒ 之后改板**立即生效** --------
    {
        const unloaded = send("UnloadProject");
        const unloadMap = find(unloaded, "MemoryMap");
        check("UnloadProject 回一个 MemoryMap 事件", unloadMap !== undefined);
        check(
            "卸载之后没有镜像（loaded = false）⇒ 之后的改板立即生效",
            unloadMap?.MemoryMap?.loaded === false,
            `实际 loaded=${unloadMap?.MemoryMap?.loaded}`,
        );
    }

    // ---- ② + ③ 差量路径的基座 ⇒ 生效图 **A** -----------------------------
    const baseForDelta = boardBaseDescription();
    const draftForDelta = boardDraftDescription();
    let effectiveA;
    {
        const events = send({
            SetMemoryMap: { description: baseForDelta, expected_revision: null },
        });
        const map = find(events, "MemoryMap");
        check("SetMemoryMap 回一个 MemoryMap 事件", map !== undefined);
        check(
            "基座**立即生效**（pending = false ⇒ 不是「挂起待生效」）",
            map?.MemoryMap?.pending === false,
            `实际 pending=${map?.MemoryMap?.pending}`,
        );
        effectiveA = map?.MemoryMap?.description;
        check(
            "生效图 A 就是基座（内核逐字段照收）",
            canonicalDescription(effectiveA) === canonicalDescription(baseForDelta),
            `A=${brief(canonicalDescription(effectiveA))}`,
        );
    }

    // ---- ④ **真前端算法**算 ops（**不是手写 ops** —— D-148 缺的那半）------
    const ops = diffMemoryMapOps(effectiveA, draftForDelta);
    {
        const kinds = ops.map((op) => Object.keys(op)[0]).sort();
        check(
            "真前端差量算法算出三种操作中的两种（2 × UpsertRegion + 1 × RemoveRegion）",
            kinds.join(",") === "RemoveRegion,UpsertRegion,UpsertRegion",
            `实际 ${JSON.stringify(kinds)}`,
        );
    }

    // ---- ⑤ 差量路径 ⇒ 生效图 **B** ---------------------------------------
    let effectiveB;
    {
        const events = send({ PatchMemoryMap: { ops, expected_revision: null } });
        const map = find(events, "MemoryMap");
        check("PatchMemoryMap 回一个 MemoryMap 事件", map !== undefined);
        effectiveB = map?.MemoryMap?.description;
    }

    // ---- ⑥ **独立**地再走一遍整份路径 ⇒ 生效图 **C** ---------------------
    //
    // ⚠️ **两条路径各自一份独立的基座**（裁决 L）⇒ ⇒ 这里重新**造**一份，
    //   不是复用上面那个对象。
    const baseForWhole = boardBaseDescription();
    const draftForWhole = boardDraftDescription();
    let effectiveC;
    {
        send("UnloadProject");
        const baseEvents = send({
            SetMemoryMap: { description: baseForWhole, expected_revision: null },
        });
        const baseMap = find(baseEvents, "MemoryMap");
        check(
            "整份路径的基座也**立即生效**（pending = false）",
            baseMap?.MemoryMap?.pending === false,
            `实际 pending=${baseMap?.MemoryMap?.pending}`,
        );
        const events = send({
            SetMemoryMap: { description: draftForWhole, expected_revision: null },
        });
        const map = find(events, "MemoryMap");
        check("整份路径回一个 MemoryMap 事件", map !== undefined);
        effectiveC = map?.MemoryMap?.description;
    }

    // ---- ⑦ 断言：等价性 + 必要对照 ---------------------------------------
    {
        const haveA = effectiveA !== undefined && effectiveA !== null;
        const haveB = effectiveB !== undefined && effectiveB !== null;
        const haveC = effectiveC !== undefined && effectiveC !== null;

        // ⚠️ **图缺失 ⇒ 不许判成「相等」**（`undefined === undefined` 是假绿）。
        const equivalent = haveB && haveC
            && canonicalDescription(effectiveB) === canonicalDescription(effectiveC);
        // ⚠️ **必要对照**：两条路径**确实改了** ⇒ ⇒ 否则「两条路径都没改」
        //   也会相等 ⇒ ⇒ 那是**假绿**。
        const changed = haveA && haveB
            && canonicalDescription(effectiveB) !== canonicalDescription(effectiveA);

        check(
            "T-1 两条路径的生效图**逐字段相同**"
            + "（规范形式：对象键递归排序 + `regions` 按基址排序）",
            // ⚠️ **必要对照是 T-1 的前提**：两条路径**都没改**时它们本来就
            //   相等 ⇒ ⇒ 那样这条断言什么也证明不了 ⇒ ⇒ 判据里带着它。
            equivalent && changed,
            `逐字段相同=${equivalent} 确实改了=${changed}`
            + ` | B=${brief(canonicalDescription(effectiveB))}`
            + ` | C=${brief(canonicalDescription(effectiveC))}`,
        );
        check(
            "T-2 必要对照：生效图与**改动前**不同"
            + "（否则「两条路径都没改」也会相等 ⇒ 假绿）",
            changed,
            `A=${brief(canonicalDescription(effectiveA))}`
            + ` | B=${brief(canonicalDescription(effectiveB))}`,
        );
        check(
            "差量路径的生效图 = 草稿",
            canonicalDescription(effectiveB) === canonicalDescription(draftForDelta),
            `B=${brief(canonicalDescription(effectiveB))}`,
        );
        check(
            "整份路径的生效图 = 草稿",
            canonicalDescription(effectiveC) === canonicalDescription(draftForWhole),
            `C=${brief(canonicalDescription(effectiveC))}`,
        );
    }
}

if (failures > 0) {
    console.error(`\nFAIL: ${failures} 项不通过`);
    process.exit(1);
}
console.log("\nPASS: WASM 桥冒烟测试全过");
