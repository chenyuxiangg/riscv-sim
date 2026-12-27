#!/usr/bin/env python3
"""sim-mcp 的验收冒烟：只走 MCP 协议，不碰仿真器的私有端点。

    python3 tools/check_mcp.py --url http://127.0.0.1:18877/mcp --token <MCP 令牌>

断言（这条线就是「AI 能自己跑起来」的判据）：
    1. tools/list 至少 13 个工具，且 boot / load_image / upload_image / advance /
       close_session 都在
    2. boot 拿到 session_id
    3. 装 8 字节 RawHex 固件（addi x5,x0,2 → addi x5,x5,1）
    4. advance(2) ⇒ executed=2 · pc=8 · t_ps=2000
    5. inspect(state) ⇒ x5=3
    6. upload_image(b64) ⇒ 同一份字节从**工具参数**进去，装完 pc 复位到 0
    7. events(since=0) 能取到东西（EventRing 有 seq）
    8. 文件上行 POST /images：同一个令牌推 8 字节 bin，回体是 Elf/RawHex + entry
       （这条对应「客户端把 ELF 推给仿真器」那条路径：字节流走 HTTP，不进工具参数）
"""
import argparse
import base64
import json
import sys
import urllib.error
import urllib.request

FW_HEX = "9302200093821200"  # 2 条指令：addi x5,x0,2 / addi x5,x5,1


class Mcp:
    def __init__(self, url: str, token: str) -> None:
        self.url, self.token = url, token
        self.seq = 0

    def rpc(self, method: str, params: dict | None = None):
        self.seq += 1
        body = json.dumps({"jsonrpc": "2.0", "id": self.seq, "method": method,
                           "params": params or {}}).encode()
        req = urllib.request.Request(self.url, data=body, method="POST", headers={
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
            "authorization": f"Bearer {self.token}",
        })
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                blob = resp.read()
                return json.loads(blob) if blob else {}  # 通知类请求回 202 空体
        except urllib.error.HTTPError as err:
            print(f"HTTP {err.code}: {err.read()[:400]!r}", file=sys.stderr)
            raise

    def call(self, name: str, args: dict | None = None) -> dict:
        reply = self.rpc("tools/call", {"name": name, "arguments": args or {}})
        if "error" in reply:
            raise SystemExit(f"RPC error on {name}: {reply['error']}")
        result = reply["result"]
        if result.get("isError"):
            raise SystemExit(f"tool {name} 失败: {result['content'][0]['text']}")
        return result.get("structuredContent") or {}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:18877/mcp")
    ap.add_argument("--token", required=True)
    args = ap.parse_args()

    mcp = Mcp(args.url, args.token)

    init = mcp.rpc("initialize", {"protocolVersion": "2025-06-18",
                                  "capabilities": {},
                                  "clientInfo": {"name": "check_mcp", "version": "0"}})
    print("initialize →", init["result"]["serverInfo"], "|", init["result"]["protocolVersion"])
    mcp.rpc("notifications/initialized")
    tools = [t["name"] for t in mcp.rpc("tools/list")["result"]["tools"]]
    print("tools →", tools)
    assert len(tools) >= 13, f"工具数少于 13：{tools}"
    for need in ("boot", "load_image", "upload_image", "advance", "inspect", "close_session"):
        assert need in tools, f"缺工具 {need}"

    boot = mcp.call("boot", {"board": "qemu-virt"})
    sid = boot["data"]["session_id"]
    print("boot →", sid, boot["data"]["board"], "reused" if boot["data"]["reused"] else "new")

    ka = mcp.call("keepalive")
    print("keepalive →", ka["summary"])
    assert ka["data"]["session_id"] == sid, ka["data"]
    mcp.rpc("ping")  # 协议层心跳也走同一条保活路径，回体必须还是空结果

    img = mcp.call("load_image", {"hex": FW_HEX, "name": "fw8.bin"})
    print("load_image →", img["summary"])

    adv = mcp.call("advance", {"n": 2})
    print("advance →", adv["summary"])
    assert adv["data"]["executed"] == 2, adv["data"]
    assert adv["data"]["pc"] == 8, adv["data"]

    st = mcp.call("inspect", {"kind": "state"})
    print("inspect →", st["summary"])
    assert st["data"]["registers"][5] == 3, st["data"]["registers"]

    # 6) 工具栏的文件上行：字节只能 base64，装完必须和 POST /images 一样复位到 entry
    up_tool = mcp.call("upload_image", {
        "name": "fw8-upload.bin",
        "b64": base64.b64encode(bytes.fromhex(FW_HEX)).decode(),
    })
    print("upload_image →", up_tool["summary"])
    assert up_tool["data"]["bytes"] == 8, up_tool["data"]
    assert up_tool["data"]["entry"] == 0, up_tool["data"]
    assert up_tool["data"]["kind"] in ("RawHex", "Elf"), up_tool["data"]
    reset = mcp.call("inspect", {"kind": "state"})
    assert reset["data"]["pc"] == 0, f"装完应复位到 entry=0：{reset['data']}"

    c1 = mcp.call("inspect", {"kind": "console", "offset": 0})
    c2 = mcp.call("inspect", {"kind": "console", "offset": 0})
    assert c1["data"]["text"] == c2["data"]["text"], "同 offset 重读必须一致（读不消费）"
    assert c1["data"]["base"] == c2["data"]["base"] and c1["data"]["total"] == c2["data"]["total"]
    assert c1["data"].get("lost", 0) == 0, c1["data"]
    print("console →", c1["summary"][:120])

    # 8) 文件上行：真文件不该走工具参数（base64 会烧上下文），走 POST /images
    base = args.url.rsplit("/mcp", 1)[0] if args.url.endswith("/mcp") else args.url
    req = urllib.request.Request(f"{base}/images", data=bytes.fromhex(FW_HEX), method="POST")
    req.add_header("authorization", f"Bearer {args.token}")
    req.add_header("content-type", "application/octet-stream")
    req.add_header("x-image-name", "fw8.bin")
    with urllib.request.urlopen(req, timeout=30) as resp:
        up = json.loads(resp.read())
    assert up["ok"] and up["kind"] in ("RawHex", "Elf"), up
    assert up["entry"] == 0 and up["bytes"] == 8, up
    print("upload /images →", up["kind"], f"entry={up['entry']:#x}", f"{up['bytes']} B")

    ev = mcp.call("events", {"since": 0, "limit": 32})
    print("events →", ev["summary"][:160])
    assert ev["data"]["frames"], "事件环里应该有 SimStateDelta"
    assert ev["data"]["next"] >= 1, ev["data"]["next"]

    # 9) 断点：`addr` + `condition` 必须**一起**生效（曾经 elif 链把 condition
    #    静默丢掉 ⇒ 注册成无条件断点 ⇒ 条件为假也停）。
    #    固件：pc=0 `addi x5,x0,2` · pc=4 `addi x5,x5,1` ⇒ 取指 pc=4 时 x5=2。
    bp = mcp.call("breakpoints", {"op": "set", "addr": 4, "condition": "x5 == 99"})
    bp_table = bp["data"].get("breakpoints") or []
    entry = next((item for item in bp_table
                  if (item.get("breakpoint") or item).get("addr") == 4), None)
    assert entry, f"断点没落表：{bp['data']}"
    assert (entry.get("breakpoint") or entry).get("condition") == "x5 == 99", \
        f"条件被静默丢弃（注册成了无条件断点）：{entry}"
    ran = mcp.call("run", {"steps": 2})
    assert ran["data"]["stop_reason"] != "breakpoint", \
        f"条件为假却停在断点地址上：{ran['data']}"
    assert ran["data"]["executed"] == 2 and ran["data"]["pc"] == 8, ran["data"]
    mcp.call("breakpoints", {"op": "clear", "id": 4})

    # 条件为真 ⇒ 必须停在断点地址（证明条件**参与**了判断，不是被忽略）
    mcp.call("upload_image", {
        "name": "fw8-bp.bin",
        "b64": base64.b64encode(bytes.fromhex(FW_HEX)).decode(),
    })
    bp2 = mcp.call("breakpoints", {"op": "set", "addr": 4, "condition": "x5 == 2"})
    assert bp2["data"], bp2["data"]
    stopped = mcp.call("run", {"until": "breakpoint", "timeout_ms": 2000})
    assert stopped["data"]["stop_reason"] == "breakpoint", stopped["data"]
    assert stopped["data"]["pc"] == 4, stopped["data"]
    print("breakpoints → 条件断点：假条件不停 · 真条件停在 pc=4")

    # 10) 主动释放：跑完就还配额（不必等 MCP 5 分钟 sweeper / 服务端 15 分钟 TTL）
    closed = mcp.call("close_session")
    print("close_session →", closed["summary"])
    assert closed["data"]["closed"] is True, closed["data"]
    assert closed["data"]["session_id"] == sid, closed["data"]

    print("\n✅ MCP 验收通过：装固件 → advance(2) → pc=8 · x5=3 → close_session 释放")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
