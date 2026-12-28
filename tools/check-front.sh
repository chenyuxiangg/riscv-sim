#!/usr/bin/env bash
# Front-end gate — ESM link check + DOM-stub smoke test.
#
# The front end had **no** automated check of any kind: 203 Rust tests
# were green while `front/index.html` was 100% blank, because a missing
# export in front/views/*.js fails at ESM *link* time — before any code
# runs (FRONTEND_Review.md #16, REVIEWS.md D-23).
#
# This gate boots the real front end against a minimal DOM double and
# asserts the behaviour the review found broken. It needs Node >= 22
# (node:test) and has no third-party dependency.
#
# Usage: tools/check-front.sh

set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v node >/dev/null 2>&1; then
    echo "error: node not found — the front-end gate needs Node >= 22" >&2
    exit 1
fi

# `node --test` with a quoted glob needs Node >= 21; the gate also uses the
# node:test API surface of 18+. Check explicitly so an old Node fails with
# a clear message instead of a cryptic one (FRONTEND_Review.md R-10).
node -e 'const major = +process.versions.node.split(".")[0];
if (major < 22) {
  console.error(`error: Node >= 22 required, found ${process.versions.node}`);
  process.exit(1);
}'

# ---------------------------------------------------------------------------
# 按**影响面**选测（`tools/impact.mjs`）—— 改完立刻验，不必等收口
# ---------------------------------------------------------------------------
#
# ⚠️ **规矩**：只许**缩小**本次必跑的用例集合，**不许**把可能被影响的排除。
#   选不出 / 映射不出来 ⇒ ⇒ 退回全量（`--impact` 只在定位期用；收口仍是全量）。
#
# ⚠️ **用例集合是算出来的**：按 `front/tests/*.test.mjs` 的静态 import 闭包
#   推导 —— 改 `front/lib/x.js` ⇒ 只有（直接或间接）依赖它的用例被选中 ⇒
#   手写清单不会和真实依赖脱节。
IMPACT_MODE=0
for arg in "$@"; do
    case "$arg" in
        --impact) IMPACT_MODE=1 ;;
        --help|-h)
            echo "usage: tools/check-front.sh [--impact]"
            echo "  --impact  只跑受本次改动影响的前端用例（默认全量）"
            exit 0 ;;
        *) echo "error: unknown argument: $arg" >&2; exit 2 ;;
    esac
done

if [ "$IMPACT_MODE" = "1" ]; then
    if ! command -v git >/dev/null 2>&1; then
        echo "==> --impact 需要 git（算改动文件）；本机没有 ⇒ ⇒ 退回全量"
        IMPACT_MODE=0
    fi
fi

if [ "$IMPACT_MODE" = "1" ]; then
    echo
    echo "==> impact plan (tools/impact.mjs)"
    node tools/impact.mjs --base "${IMPACT_BASE:-origin/main}"
    SELECTED="$(node tools/impact.mjs --front-tests --base "${IMPACT_BASE:-origin/main}" || true)"
    if [ -z "$SELECTED" ]; then
        echo
        echo "==> 本次改动不影响前端用例（0 个文件）⇒ ⇒ 跳过 node --test"
    else
        # shellcheck disable=SC2086
        node --test $SELECTED
    fi
else
    node --test "front/tests/*.test.mjs"
fi

# ---------------------------------------------------------------------------
# The ledger's front-end attribution (v0.34 · `tools/front_test_attrib.py`)
# ---------------------------------------------------------------------------
#
# ⚠️ **Why this is here**: the ledger's §0.1 front-end rows used to be
#   accumulated **by hand** per batch ⇒ ⇒ the same tree could not reproduce
#   the number that was recorded ⇒ ⇒ "recompute from the current tree" was
#   **not true** for those two rows.  The attribution now has **one**
#   algorithm ⇒ ⇒ it is worth **watching in the default gate**.
#
# ⚠️ **Two steps, on purpose**:
#   1. the **attribution** itself (the number the ledger now prints) — it
#      must have **no TIE** (a TIE means "nobody decided" ⇒ ⇒ **red**);
#   2. the **historical regression** (`--selftest`) — the algorithm must
#      reproduce the ledger's recorded values on the v0.31 / v0.32 / v0.33
#      trees ⇒ ⇒ that is what proves the algorithm is not a new invention.
#
# ⚠️ Step 2 builds three git worktrees **outside the repo** and removes
#   them again ⇒ ⇒ it leaves nothing behind.
#
# ⚠️ `python3` may be absent ⇒ ⇒ the check is **skipped with a notice**
#   (not a silent pass) ⇒ ⇒ a machine without python3 still runs the
#   front-end gate.
if [ "$IMPACT_MODE" = "0" ] && command -v python3 >/dev/null 2>&1; then
    echo
    echo "==> ledger front-end attribution (tools/front_test_attrib.py)"
    python3 tools/front_test_attrib.py || exit 1
    python3 tools/front_test_attrib.py --selftest || exit 1
elif [ "$IMPACT_MODE" = "1" ]; then
    echo
    echo "==> SKIP: ledger attribution（--impact 只跑受影响的用例）"
else
    echo
    echo "==> SKIP: ledger front-end attribution (python3 not found)"
fi

# ---------------------------------------------------------------------------
# The dev server's cache headers (v0.61 · `tools/serve-front.py`)
# ---------------------------------------------------------------------------
#
# ⚠️ **Why this is in the default gate**: `python3 -m http.server` sends
#   `Last-Modified` but **no `Cache-Control`** ⇒ ⇒ the browser applies
#   *heuristic freshness* to the ES modules ⇒ ⇒ "I changed the code but the
#   page looks the same" ⇒ ⇒ that reads like "the code is wrong" ⇒ ⇒ it
#   cost a real debugging cycle (2026-10-31 · v0.60 batch).
#
# ⇒ ⇒ `tools/serve-front.py` is the repo's **one** way to serve the front end
#   ⇒ ⇒ it must send `Cache-Control: no-store` ⇒ ⇒ **that header is the
#   invariant**, ⇒ ⇒ and an invariant nobody checks rots.
#
# ⚠️ `python3` may be absent ⇒ ⇒ **skipped with a notice** (not a silent pass).
if [ "$IMPACT_MODE" = "0" ] && command -v python3 >/dev/null 2>&1; then
    echo
    echo "==> dev server cache headers (tools/serve-front.py --self-check)"
    python3 tools/serve-front.py --self-check || exit 1
elif [ "$IMPACT_MODE" = "1" ]; then
    echo
    echo "==> SKIP: dev server self-check（--impact 只跑受影响的用例）"
else
    echo
    echo "==> SKIP: dev server cache headers (python3 not found)"
fi

# ---------------------------------------------------------------------------
# 门禁夹具与契约的**同形**（v0.144 · `tools/fixture-contract-check.mjs`）
# ---------------------------------------------------------------------------
#
# ⚠️ **Why this is in the default gate**：门禁脚本里的板描述夹具是**手写**
#   字面量，契约层的 `PlatformDescription` 是**另一个**落点 ⇒ ⇒ 契约删键
#   时夹具不会自己跟着变 ⇒ ⇒ 而内核由 serde **静默忽略未知键** ⇒ ⇒ 夹具
#   **照样能装**、只是那些键**再也不回写** ⇒ ⇒ 「规范化 JSON 逐字段相同」
#   这类判据**恒假** ⇒ ⇒ 门禁红在**离病因很远的地方**。
#
#   实测两次：v0.77 退役两个预算键（3 项断言全红 + 十张板带死键）、
#   v0.142 退役 `bridge` / `auto_selectable` / `pins`（五张死板活到今天，
#   其中一张用的器件类型已从契约**彻底删除** ⇒ ⇒ 交内核直接被拒）。
#
# ⇒ ⇒ 这个检查让下一次改契约**立刻红在夹具上**。它只读文件，秒级。
if [ "$IMPACT_MODE" = "0" ] && command -v node >/dev/null 2>&1; then
    echo
    echo "==> fixture ⇄ contract shape (tools/fixture-contract-check.mjs)"
    node tools/fixture-contract-check.mjs || exit 1
elif [ "$IMPACT_MODE" = "1" ]; then
    echo
    echo "==> SKIP: fixture ⇄ contract shape（--impact 只跑受影响的用例）"
else
    echo
    echo "==> SKIP: fixture ⇄ contract shape (node not found)"
fi
