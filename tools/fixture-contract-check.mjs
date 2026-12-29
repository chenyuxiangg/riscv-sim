#!/usr/bin/env node
// 板描述夹具的**契约同形**自检。
//
// ## 为什么要它（这脚本治的是什么病）
//
// 门禁脚本里的板描述夹具是**手写**的字面量；契约层的
// `PlatformDescription` 是**另一个**落点。两者一旦漂移，夹具就带着
// **契约已经没有的键**继续跑：
//
//   - 内核由 serde **忽略未知键** ⇒ ⇒ 夹具**照样能装**（不报错）；
//   - 但内核**不回写**那些键 ⇒ ⇒ 「规范化 JSON 逐字段相同」这类判据
//     **恒假** ⇒ ⇒ 门禁**红**，而红的地方**离病因很远**。
//
// 实测两次（v0.77 批 + 本批）：`region_budget_bytes` / `max_region_bytes`
// 退役后，`tools/wasm-smoke.mjs` 3 项断言全红、`tools/browser-verify.mjs`
// 的十张板全带着死键；`bridge` / `auto_selectable` / `pins` 退役后，
// 又留下五张**只带死键、从没被引用**的板（其中 `BV_PINMUX_BOARD` 用的
// 器件类型 `pinmux` 已从契约里**彻底删除** ⇒ ⇒ 交给内核直接被
// `E_PROTO-08` 拒）。
//
// ⇒ ⇒ 这个脚本让**下一次**改契约时**立刻**红在夹具上，而不是红在
//   一个看不出所以然的等价性断言上。
//
// ## 判据（三条，全部**从 Rust 源码推导**，不抄常量）
//
// 1. 板描述的**顶层键** ⊆ `PlatformDescription` 的字段集；
// 2. 每个 region 的 `kind` ∈ `RegionSpec` 的变体集；
// 3. 每个 `device: "<x>"` 的 `<x>` ∈ `DeviceSpec` 的变体集（`KINDS` 同源）。
//
// 外加一条**死定义**判据（同一种病的另一半）：
//
// 4. 板夹具被定义但**全文件只出现一次** ⇒ ⇒ 它从没被任何段用上
//    ⇒ ⇒ 它**永远不会**被测到、也永远不会自己坏掉 ⇒ ⇒ 只会攒成噪音
//    （`BV_PINMUX_BOARD` 就是这么活到器件类型被删之后的）。
//
// ## 为什么读源码而不读 `KINDS`
//
// `DeviceSpec::KINDS` 只是一份**数组字面量**——它自己也可能与变体集
// 漂移（那时这脚本就该红）。⇒ ⇒ 直接解析 `pub enum DeviceSpec` 的变体。
//
// ## 退出码
//
// 0 = 无漂移 · 1 = 有漂移 · 127 = **前置缺失**（读不到契约源码 —— 与
// `tools/wasm-smoke.mjs` 同一口径：没跑**绝不**能当成「过了」）。
//
// ## 用法
//
//     node tools/fixture-contract-check.mjs

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

/** 被它检查的夹具文件（相对仓库根）。 */
const FIXTURE_FILES = [
    "tools/browser-verify.mjs",
    "tools/wasm-smoke.mjs",
];

/** 契约层里描述的**唯一定义处**。 */
const CONTRACT_REL = "crates/contract/src/platform.rs";

function die(msg) {
    console.error(`error: ${msg}`);
    process.exit(127);
}

const contractSrc = (() => {
    try {
        return readFileSync(resolve(repoRoot, CONTRACT_REL), "utf8");
    } catch {
        die(`读不到契约层源码 ${CONTRACT_REL}（前置缺失 ⇒ 本检不算过）`);
    }
})();

/**
 * 取出 `pub struct <name> {` / `pub enum <name> {` 的**整个块**。
 *
 * ⚠️ 找不到 ⇒ **抛错**（不返回空集）：空集会让下面每条判据**恒真**
 *   ⇒ ⇒ 这脚本会在契约改名后**静默变成空门**。
 *
 * @param {string} keyword — `struct` 或 `enum`
 * @param {string} name
 * @returns {string}
 */
function rustBlock(keyword, name) {
    const at = contractSrc.indexOf(`pub ${keyword} ${name}`);
    if (at === -1) {
        die(`契约层读不到 \`pub ${keyword} ${name}\`（${CONTRACT_REL}）`);
    }
    const open = contractSrc.indexOf("{", at);
    if (open === -1) die(`\`${name}\` 后面没有 \`{\``);
    let depth = 0;
    for (let k = open; k < contractSrc.length; k += 1) {
        if (contractSrc[k] === "{") depth += 1;
        else if (contractSrc[k] === "}") {
            depth -= 1;
            if (depth === 0) return contractSrc.slice(open, k + 1);
        }
    }
    die(`\`${name}\` 的花括号不配平`);
    return "";
}

/** 蛇形 → 大驼峰（`uart16550` ⇒ `Uart16550`）—— 与 serde 的 `rename_all` 反推同一形状。 */
function pascal(snake) {
    return snake.split("_").map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
}

/** 大驼峰 → 蛇形（`TimerRiscv` ⇒ `timer_riscv`）—— serde 的 `rename_all = "snake_case"`。 */
function snake(pascalName) {
    return pascalName
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
        .toLowerCase();
}

// -- ① `PlatformDescription` 的顶层字段集 ------------------------------------
const descriptionBlock = rustBlock("struct", "PlatformDescription");
const TOP_LEVEL_KEYS = new Set(
    [...descriptionBlock.matchAll(/^\s{4}pub\s+([a-z_][a-z0-9_]*)\s*:/gm)].map((m) => m[1]),
);
if (TOP_LEVEL_KEYS.size === 0) {
    die("`PlatformDescription` 里一个字段都没解析出来（正则与源码形状对不上）");
}

// -- ② `RegionSpec` 的变体集 -------------------------------------------------
const regionBlock = rustBlock("enum", "RegionSpec");
const REGION_KINDS = new Set(
    [...regionBlock.matchAll(/^\s{4}([A-Z][A-Za-z0-9]*)\s*\{/gm)].map((m) => snake(m[1])),
);
if (REGION_KINDS.size === 0) die("`RegionSpec` 里一个变体都没解析出来");

// -- ③ `DeviceSpec` 的变体集 -------------------------------------------------
const deviceBlock = rustBlock("enum", "DeviceSpec");
const DEVICE_KINDS = new Set(
    [...deviceBlock.matchAll(/^\s{4}([A-Z][A-Za-z0-9]*)\s*\{/gm)].map((m) => snake(m[1])),
);
if (DEVICE_KINDS.size === 0) die("`DeviceSpec` 里一个变体都没解析出来");

// ⚠️ **必要对照**：`KINDS` 是契约自己列的「描述能写什么」。它若与变体集
//    本体分叉，那**契约内部**就不自洽 ⇒ ⇒ 而本脚本正是拿变体集当判据
//    ⇒ ⇒ 不表态就是在替它兜底。⇒ ⇒ 两边逐字比，对不上就红。
const kindsAt = contractSrc.indexOf("pub const KINDS");
if (kindsAt === -1) die("契约层读不到 `DeviceSpec::KINDS`");
const kindsEq = contractSrc.indexOf("=", kindsAt);
const kindsOpen = contractSrc.indexOf("[", kindsEq);
const kindsClose = contractSrc.indexOf("]", kindsOpen);
if (kindsOpen === -1 || kindsClose === -1) die("`DeviceSpec::KINDS` 的形状不对");
const KINDS_DECLARED = new Set(
    contractSrc
        .slice(kindsOpen + 1, kindsClose)
        .split(String.fromCharCode(34))
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.includes(",")),
);

/**
 * 取出一个对象字面量的**顶层键**（只认 `identifier:` 形状，`{` / `[` 里的不算）。
 *
 * @param {string} body — 从 `{` 到配对的 `}` 的全文
 * @returns {string[]}
 */
function topLevelKeys(body) {
    const keys = [];
    let depth = 1;
    for (let k = 1; k < body.length; k += 1) {
        const ch = body[k];
        if (ch === "{" || ch === "[") { depth += 1; continue; }
        if (ch === "}" || ch === "]") { depth -= 1; continue; }
        if (depth !== 1) continue;
        const m = /^([a-z_][a-z0-9_]*)\s*:/.exec(body.slice(k, k + 40));
        if (m) {
            // ⚠️ 必须落在「本层元素的起点」上（前一个非空白字符是 `{` 或 `,`）
            //    —— 否则 `a ? b : c` 里的 `b` 也会被当成键。
            let p = k - 1;
            while (p > 0 && /\s/.test(body[p])) p -= 1;
            if (body[p] === "{" || body[p] === ",") keys.push(m[1]);
            k += m[0].length - 1;
        }
    }
    return keys;
}

/**
 * 从源码里找出所有「像板描述」的对象字面量：`const NAME = { ... }`，且
 * 顶层同时有 `schema_version` 与 `regions`。
 *
 * ⚠️ **两种写法都要认**（实测教训）：模块级 `const X = { ... }`（真机门禁
 *   的夹具）与函数里的 `return { ... }`（`tools/wasm-smoke.mjs` 的
 *   `boardMetadata()`）⇒ ⇒ 只认前者时后者**一张都找不到** ⇒ ⇒ 那个文件
 *   的漂移**完全不设防**。
 *
 * @param {string} src
 * @returns {{name: string, body: string}[]}
 */
function boardLiterals(src) {
    const out = [];
    const re = /^(?:const ([A-Za-z_][A-Za-z0-9_]*) =| +(return)) \{/gm;
    let m;
    while ((m = re.exec(src)) !== null) {
        const start = m.index + m[0].length - 1;
        // `const` 用名字；匿名 `return` 用所在行号（报告里也要能指到地方）
        const name = m[1] ?? `return@L${src.slice(0, m.index).split("\n").length}`;
        let depth = 0;
        let end = -1;
        for (let k = start; k < src.length; k += 1) {
            if (src[k] === "{") depth += 1;
            else if (src[k] === "}") {
                depth -= 1;
                if (depth === 0) { end = k + 1; break; }
            }
        }
        if (end === -1) continue;
        out.push({ name, body: src.slice(start, end) });
    }

    // ⚠️ **`...SPREAD` 派生的板也要认**（实测漏洞）：`{ ...BV_BOARD, id, bridge }`
    //   这种**顶层没有** `schema_version`（它是展开进来的）⇒ ⇒ 只按
    //   `schema_version` 认 ⇒ ⇒ 派生板**两条判据都看不见它**（键不查、
    //   死定义也不查）⇒ ⇒ 恰恰是 `BV_ILLEGAL_EVENT_BOARD` /
    //   `BV_NO_BRIDGE_BOARD` 这两张最该被逮住的漏网。
    //
    //   ⇒ ⇒ 传播到不动点：某字面量**展开了一张已知板** ⇒ ⇒ 它也是板。
    const isBoard = new Set(
        out.filter(({ body }) => topLevelKeys(body).includes("schema_version")).map(({ name }) => name),
    );
    let grew = true;
    while (grew) {
        grew = false;
        for (const { name, body } of out) {
            if (isBoard.has(name)) continue;
            const spreads = [...body.matchAll(/\.\.\.\s*([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
            if (spreads.some((s) => isBoard.has(s))) {
                isBoard.add(name);
                grew = true;
            }
        }
    }
    return out.filter(({ name }) => isBoard.has(name));
}

const problems = [];
const report = [];

if (KINDS_DECLARED.size !== DEVICE_KINDS.size
    || [...KINDS_DECLARED].some((k) => !DEVICE_KINDS.has(k))) {
    problems.push(
        `契约层自相矛盾：DeviceSpec::KINDS = [${[...KINDS_DECLARED].sort().join(", ")}]`
        + ` 与 pub enum DeviceSpec 的变体集 [${[...DEVICE_KINDS].sort().join(", ")}] 不一致`,
    );
}

for (const rel of FIXTURE_FILES) {
    let src;
    try {
        src = readFileSync(resolve(repoRoot, rel), "utf8");
    } catch {
        problems.push(`${rel}: 读不到`);
        continue;
    }
    const boards = boardLiterals(src);
    if (boards.length === 0) {
        // ⚠️ 一个都没有 ⇒ ⇒ 判据恒真 ⇒ ⇒ **必须**报出来，否则文件改名后
        //    这脚本会静默变空（本脚本存在的理由就是「不许静默」）。
        problems.push(`${rel}: 一个板描述夹具都没找到（形状变了？）`);
        continue;
    }

    for (const { name, body } of boards) {
        const keys = topLevelKeys(body);
        for (const k of keys) {
            if (!TOP_LEVEL_KEYS.has(k)) {
                problems.push(
                    `${rel}: \`${name}\` 顶层键 \`${k}\` **不在** PlatformDescription 里`
                    + `（现有关键字：${[...TOP_LEVEL_KEYS].sort().join(", ")}）`
                    + " ⇒ ⇒ 内核会静默丢弃它 ⇒ ⇒ 夹具与契约已漂移",
                );
            }
        }
        for (const m of body.matchAll(/\bkind:\s*"([^"]*)"/g)) {
            if (!REGION_KINDS.has(m[1])) {
                problems.push(
                    `${rel}: \`${name}\` 的 region \`kind: "${m[1]}"\` **不在** RegionSpec 的变体里`
                    + `（${[...REGION_KINDS].sort().join(", ")}）`,
                );
            }
        }
        // ⚠️ **器件类型只认「`device: { device: "<kind>" }`」这一种嵌套形状**
        //   （`DeviceSpec` 的内部 tag）⇒ ⇒ **不能**用裸的 `\bdevice:\s*"`
        //   —— 那会撞上两处**别的**东西（实测）：① `DeviceSpec` 变体自己的
        //   `id` 字段相邻的实例名（夹具里 `device: "GPIO0"` 这种简写）；
        //   ② 已退役的 `bridge` 里的 `from.device` / `to.device`。两者都
        //   不是「器件**类型**」⇒ ⇒ 拿它们比变体集只会误报。
        for (const m of body.matchAll(/\bdevice:\s*\{\s*device:\s*"([^"]*)"/g)) {
            if (!DEVICE_KINDS.has(m[1])) {
                problems.push(
                    `${rel}: \`${name}\` 的器件类型 \`device: "${m[1]}"\` **不在** DeviceSpec 的变体里`
                    + `（${[...DEVICE_KINDS].sort().join(", ")}）`,
                );
            }
        }
    }

    // -- ④ 死定义 -------------------------------------------------------------
    //
    // ⚠️ **只对 `const NAME = { ... }` 判**：函数里 `return { ... }` 的那种
    //   没有名字可查引用（它由所在函数的调用点决定），而且它常被
    //   `...spread` 进别的描述里 ⇒ ⇒ 判「从没被引用」只会误报。
    for (const { name } of boards) {
        if (name.startsWith("return@")) continue;
        const uses = src.split(name).length - 1;
        if (uses <= 1) {
            problems.push(
                `${rel}: \`${name}\` 定义了但**从没被引用**`
                + "（板夹具只在定义处出现一次）⇒ ⇒ 它永远不会被测到，只会攒成噪音",
            );
        }
    }

    report.push(`  ${rel}: ${boards.length} 张板 · 顶层键 ${TOP_LEVEL_KEYS.size} 个 · `
        + `region kind ${REGION_KINDS.size} 种 · 器件 ${DEVICE_KINDS.size} 种`);
}

console.log("契约（从 Rust 源码推导）：");
console.log(`  PlatformDescription 顶层键: ${[...TOP_LEVEL_KEYS].sort().join(", ")}`);
console.log(`  RegionSpec 变体: ${[...REGION_KINDS].sort().join(", ")}`);
console.log(`  DeviceSpec 变体: ${[...DEVICE_KINDS].sort().join(", ")}`);
console.log("夹具：");
for (const line of report) console.log(line);

if (problems.length > 0) {
    console.error("");
    console.error(`FAIL: ${problems.length} 处漂移`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
}

console.log("");
console.log("PASS: 夹具与契约同形");
