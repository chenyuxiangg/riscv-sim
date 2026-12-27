//! 断点 HTTP 面的**端到端**用例（缺陷回归：`addr` + `condition` 被静默丢弃）。
//!
//! 走真路由（`tower::ServiceExt::oneshot`）而不是只调 `plan_breakpoint` 纯函数：
//! 这个缺陷的形态是「**字段在传输途中消失**」—— 只测纯函数的话，
//! `set_breakpoint` 忘记把 `condition` 放进 `Breakpoint` 仍然能全绿。
//!
//! | 用例 | 断言 |
//! | --- | --- |
//! | `an_address_breakpoint_with_a_false_condition_does_not_stop` | 条件为假 ⇒ 不停（缺陷形态） |
//! | `an_address_breakpoint_with_a_true_condition_stops` | 条件为真 ⇒ 停在断点地址 |
//! | `a_blank_condition_is_rejected_instead_of_silently_dropped` | 空白条件 ⇒ 400，不是无条件断点 |

use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::api::{router, AppState};
use crate::config::Config;

/// 8 字节 RawHex 固件：`addi x5,x0,2`（pc=0）· `addi x5,x5,1`（pc=4）。
///
/// ⚠️ 取指 pc=4 时 `x5 == 2`：条件为假 / 为真的两个用例都只需要这一份固件。
const FW_HEX: [u8; 8] = [0x93, 0x02, 0x20, 0x00, 0x93, 0x82, 0x12, 0x00];

fn state() -> AppState {
    AppState::new(&Config::default(), "127.0.0.1:9876".parse().unwrap())
}

fn request(method: &str, path: &str, body: Option<Value>) -> Request<Body> {
    let builder = Request::builder().method(method).uri(path);
    match body {
        Some(body) => builder
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    }
}

async fn call(state: &AppState, req: Request<Body>) -> (StatusCode, Value) {
    let response = router(state.clone()).oneshot(req).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

/// 建一条带板的会话并装好 8 字节固件（装完 pc 复位到 entry=0）。
async fn session_with_firmware(state: &AppState) -> String {
    let (status, body) = call(
        state,
        request("POST", "/api/sessions", Some(json!({"board": "qemu-virt"}))),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "建会话失败：{body}");
    let sid = body["session_id"].as_str().unwrap().to_string();

    let response = router(state.clone())
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/sessions/{sid}/image"))
                .header("content-type", "application/octet-stream")
                .header("x-image-name", "bp.bin")
                .body(Body::from(FW_HEX.to_vec()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    assert_eq!(status, StatusCode::OK, "装载失败：{body}");
    assert_eq!(body["entry"], 0, "装完必须从 entry=0 开始：{body}");
    sid
}

/// 断点表里 addr=4 的那一条（找不到 ⇒ `None`）。
fn entry_at_4(table: &Value) -> Option<&Value> {
    table["breakpoints"]
        .as_array()?
        .iter()
        .find(|item| item["breakpoint"]["addr"].as_u64() == Some(4))
        .map(|item| &item["breakpoint"])
}

/// **缺陷回归**：`addr` + **必然为假**的条件 ⇒ 不能停。
///
/// 修复前：`condition` 被静默丢掉 ⇒ 注册成**无条件**断点 ⇒ 程序照样停在 4
/// 号地址上（用 `x5 == 99` 而 `x5` 到这里是 2 就能复现）。
#[tokio::test]
async fn an_address_breakpoint_with_a_false_condition_does_not_stop() {
    let state = state();
    let sid = session_with_firmware(&state).await;

    let (status, table) = call(
        &state,
        request(
            "POST",
            &format!("/api/sessions/{sid}/breakpoints"),
            Some(json!({"addr": 4, "condition": "x5 == 99"})),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "下断点失败：{table}");
    let entry = entry_at_4(&table).expect("断点必须落表");
    assert_eq!(
        entry["condition"], "x5 == 99",
        "条件被静默丢弃（注册成了无条件断点）：{table}"
    );
    assert_eq!(entry["kind"], "Address", "地址类来源标记不变：{table}");

    let (status, report) = call(
        &state,
        request(
            "POST",
            &format!("/api/sessions/{sid}/run"),
            Some(json!({"steps": 2})),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_ne!(
        report["stop_reason"], "breakpoint",
        "条件为假却停在了断点地址上（说明条件根本没参与判断）：{report}"
    );
    assert_eq!(report["executed"], 2, "{report}");
    assert_eq!(report["pc"], 8, "{report}");
}

/// 同一个地址，条件为**真** ⇒ 必须停在 4（证明条件确实参与了判断）。
#[tokio::test]
async fn an_address_breakpoint_with_a_true_condition_stops() {
    let state = state();
    let sid = session_with_firmware(&state).await;

    let (status, table) = call(
        &state,
        request(
            "POST",
            &format!("/api/sessions/{sid}/breakpoints"),
            Some(json!({"addr": 4, "condition": "x5 == 2"})),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "下断点失败：{table}");
    assert_eq!(
        entry_at_4(&table).map(|entry| entry["condition"].clone()),
        Some(json!("x5 == 2")),
        "{table}"
    );

    let (status, report) = call(
        &state,
        request(
            "POST",
            &format!("/api/sessions/{sid}/run"),
            Some(json!({"until": "breakpoint", "timeout_ms": 2000})),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(report["stop_reason"], "breakpoint", "{report}");
    assert_eq!(report["pc"], 4, "必须停在断点地址：{report}");
}

/// 空白条件 ⇒ 400：**不能**当成「没给条件」静默注册成无条件断点。
#[tokio::test]
async fn a_blank_condition_is_rejected_instead_of_silently_dropped() {
    let state = state();
    let sid = session_with_firmware(&state).await;

    let (status, body) = call(
        &state,
        request(
            "POST",
            &format!("/api/sessions/{sid}/breakpoints"),
            Some(json!({"addr": 4, "condition": "  "})),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "E_PROTO-08", "{body}");

    let (_, table) = call(
        &state,
        request("GET", &format!("/api/sessions/{sid}/breakpoints"), None),
    )
    .await;
    assert!(
        table["breakpoints"].as_array().is_some_and(Vec::is_empty),
        "被拒的请求不该留下半条表项：{table}"
    );
}

/// 符号 + 条件：符号解不出来 ⇒ 如实 400 `E_DBG-02`（不编地址），
/// **不**退回「只按条件」的观察式条目。
///
/// ⚠️ 符号**解析成功**那条路（`Symbol` + `condition` 一起落表）需要带符号表
/// 的 ELF；内核侧已有 `s10_an_address_breakpoint_binds_a_local_from_real_dwarf`
/// 等用例覆盖条件入表，这里只钉 HTTP 面的失败口径。
#[tokio::test]
async fn an_unknown_symbol_with_a_condition_is_rejected() {
    let state = state();
    let sid = session_with_firmware(&state).await;

    let (status, body) = call(
        &state,
        request(
            "POST",
            &format!("/api/sessions/{sid}/breakpoints"),
            Some(json!({"symbol": "no_such_symbol", "condition": "x5 == 2"})),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "E_DBG-02", "{body}");
}

/// `addr` 与 `symbol` 同时给 ⇒ 400（互斥），**不**静默挑一个。
#[tokio::test]
async fn address_and_symbol_together_are_rejected() {
    let state = state();
    let sid = session_with_firmware(&state).await;

    let (status, body) = call(
        &state,
        request(
            "POST",
            &format!("/api/sessions/{sid}/breakpoints"),
            Some(json!({"addr": 4, "symbol": "main", "condition": "x5 == 2"})),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], "E_PROTO-08", "{body}");
}
