//! The delivery stream's rules (#929; the table in `docs/sdk-rust.md` §2), one test per row, against a stateful scripted bus on the fake endpoint.

use crate::tests::{Fake, Reply, Req, event, fast, hint};
use crate::transport::Timeouts;
use crate::{
    AuthError, Client, ClientInfo, Credential, Delivery, DeliveryMode, DeliveryStream, Error,
    Session, StaticBearer,
};
use futures_util::StreamExt;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

const EMAIL: &str = "u@example.com";
const INBOX: &str = "grayboard://inbox";
/// How often the fake bus sends a keepalive on each open listen stream.
const KEEPALIVE: Duration = Duration::from_millis(250);

fn addr(name: &str) -> String {
    format!("{EMAIL}/{name}")
}

type Script = Box<dyn FnOnce(&Req, &mut Bus) -> Reply + Send>;

/// One request as the bus saw it: `op` is `sub:<tool>`, `native:<tool>`, `read` or `listen`.
#[derive(Debug, Clone)]
struct Call {
    op: String,
    lease: Option<String>,
    /// The bearer token the request carried.
    auth: Option<String>,
    args: Value,
    at: std::time::Instant,
}

/// A small model of the server's lease protocol: holds, ownership, bind generation, one lease, pending items.
#[derive(Default)]
struct Bus {
    held: Vec<String>,
    ownership: u64,
    bind_gen: u64,
    lease: Option<String>,
    opens: u32,
    pending: Vec<Value>,
    alias_lost: Vec<String>,
    /// The next N renews are refused `not_found` (a lost lease).
    renew_refusals: u32,
    /// Handles whose session ended (#1690 §2): a call naming one is refused `session_ended`.
    ended: Vec<String>,
    /// A held-open native response: its request ID and the stream to answer it on.
    parked: Option<(Value, mpsc::UnboundedSender<Vec<u8>>)>,
    script: HashMap<String, VecDeque<Script>>,
    streams: Vec<mpsc::UnboundedSender<Vec<u8>>>,
    log: Vec<Call>,
}

/// The handle a bind mints for an ownership, shaped as the server's.
fn handle_of(ownership: u64) -> String {
    format!("gbs_{ownership:043}")
}

fn refusal(req: &Req, code: &str) -> Reply {
    Reply::result(
        req,
        json!({"content": [{"type": "text", "text": format!("error: {code}")}], "structuredContent": {"code": code}, "isError": true}),
    )
}

fn value(req: &Req, v: Value) -> Reply {
    Reply::result(
        req,
        json!({"content": [{"type": "text", "text": v.to_string()}]}),
    )
}

impl Bus {
    fn new(held: &[&str]) -> Self {
        Self {
            held: held.iter().map(|n| addr(n)).collect(),
            ownership: 1,
            bind_gen: 1,
            ..Self::default()
        }
    }

    fn on(&mut self, op: &str, script: impl FnOnce(&Req, &mut Bus) -> Reply + Send + 'static) {
        self.script
            .entry(op.into())
            .or_default()
            .push_back(Box::new(script));
    }

    fn direct(&mut self, n: u64) {
        self.pending.push(json!({"id": format!("direct:{n}"), "actionable": true, "event": {"kind": "direct", "message": {"id": n, "body": format!("m{n}")}}}));
    }

    fn hint(&mut self) {
        self.streams.retain(|s| s.send(hint().into_bytes()).is_ok());
    }

    /// A comment on every open listen stream, as the server's keepalive: it resets the client's idle timeout and is not a hint.
    fn keepalive(&mut self) {
        self.streams
            .retain(|s| s.send(b": keepalive\n\n".to_vec()).is_ok());
    }

    /// Ends every open listen stream, as a server restart or a dropped connection does.
    fn close_streams(&mut self) {
        self.streams.clear();
    }

    fn bind(&mut self, name: &str) -> bool {
        let address = if name.contains('/') {
            name.to_owned()
        } else {
            addr(name)
        };
        if self.held.contains(&address) {
            return false;
        }
        self.held.push(address);
        self.bind_gen += 1;
        self.lease = None;
        true
    }

    fn whoami(&self) -> Value {
        let mut v = json!({"id": "s-1", "principal": EMAIL, "held": self.held, "primary": self.held.first(), "ownership": self.ownership});
        if !self.alias_lost.is_empty() {
            v["alias_lost"] = json!(
                self.alias_lost
                    .iter()
                    .map(|a| json!({"alias": a, "reason": "revoked"}))
                    .collect::<Vec<_>>()
            );
        }
        if self.held.is_empty() {
            v["unbound"] = json!(true);
        }
        v
    }

    /// An acknowledged listen stream on the inbox, kept for `hint`.
    fn listen(&mut self) -> Reply {
        let (tx, rx) = mpsc::unbounded_channel();
        self.streams.push(tx);
        let ack = event(
            json!({"jsonrpc": "2.0", "method": "notifications/subscriptions/acknowledged", "params": {"notifications": {"resourceSubscriptions": [INBOX]}}}),
        );
        Reply::live(vec![ack], rx)
    }

    fn leased(&self, req: &Req) -> bool {
        self.lease.is_some() && req.headers.get("x-grayboard-lease") == self.lease.as_ref()
    }

    fn handle(&mut self, req: &Req) -> Reply {
        let subscriber =
            req.headers.get("x-grayboard-client").map(String::as_str) == Some("subscriber");
        let op = match req.method() {
            "tools/call" => format!(
                "{}:{}",
                if subscriber { "sub" } else { "native" },
                req.body["params"]["name"].as_str().unwrap_or("")
            ),
            "resources/read" => "read".into(),
            "subscriptions/listen" => "listen".into(),
            "notifications/cancelled" => {
                self.log.push(Call {
                    op: "cancel".into(),
                    lease: req.headers.get("x-grayboard-lease").cloned(),
                    auth: req.headers.get("authorization").cloned(),
                    args: Value::Null,
                    at: std::time::Instant::now(),
                });
                return Reply::status(202, "");
            }
            other => panic!("unexpected {other}"),
        };
        self.log.push(Call {
            op: op.clone(),
            lease: req.headers.get("x-grayboard-lease").cloned(),
            auth: req.headers.get("authorization").cloned(),
            args: req.body["params"]["arguments"].clone(),
            at: std::time::Instant::now(),
        });
        if let Some(script) = self.script.get_mut(&op).and_then(VecDeque::pop_front) {
            return script(req, self);
        }
        let args = &req.body["params"]["arguments"];
        if args["session"]
            .as_str()
            .is_some_and(|h| self.ended.iter().any(|e| e == h))
        {
            return refusal(req, "session_ended");
        }
        match op.as_str() {
            "sub:whoami" => value(req, self.whoami()),
            "native:whoami" => value(req, self.whoami()),
            "sub:bind" | "native:bind" => {
                let name = args["name"].as_str().unwrap().to_owned();
                self.bind(&name);
                Reply::result(
                    req,
                    json!({"content": [{"type": "text", "text": "bound"}], "structuredContent": {"name": name, "instructions": ["line"], "ownership": self.ownership, "session": handle_of(self.ownership)}}),
                )
            }
            "native:unbind" => {
                let address = addr(args["name"].as_str().unwrap());
                self.held.retain(|h| *h != address);
                self.bind_gen += 1;
                self.lease = None;
                Reply::result(
                    req,
                    json!({"content": [{"type": "text", "text": "released"}], "structuredContent": {"name": self.held.first().map(|h| h.trim_start_matches(&format!("{EMAIL}/")).to_owned()), "instructions": [], "ownership": self.ownership}}),
                )
            }
            "sub:delivery_open" => {
                if self.held.is_empty() {
                    return refusal(req, "unbound");
                }
                self.opens += 1;
                let cap = format!("c{:042}", self.opens);
                self.lease = Some(cap.clone());
                self.alias_lost.clear();
                value(
                    req,
                    json!({"capability": cap, "identity": {"user_email": EMAIL, "identity_full": self.held[0], "teams": []}, "ownership": self.ownership, "bind_gen": self.bind_gen, "expiresAt": 1.0e13}),
                )
            }
            "sub:delivery_renew" => {
                if self.renew_refusals > 0 {
                    self.renew_refusals -= 1;
                    return refusal(req, "not_found");
                }
                if !self.leased(req) {
                    return refusal(req, "not_found");
                }
                value(req, json!({"ok": true}))
            }
            "sub:delivery_receipt" => {
                if !self.leased(req) {
                    return refusal(req, "not_found");
                }
                let ids: Vec<String> = args["ids"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|i| i.as_str().unwrap().to_owned())
                    .collect();
                if !ids
                    .iter()
                    .all(|id| self.pending.iter().any(|p| p["id"] == json!(id)))
                {
                    return refusal(req, "not_found");
                }
                self.pending
                    .retain(|p| !ids.iter().any(|id| p["id"] == json!(id)));
                value(req, json!({"ok": true}))
            }
            "sub:delivery_release" => {
                if !self.leased(req) {
                    return refusal(req, "not_found");
                }
                // Release ends the session; the next bind mints a new one, a new ownership.
                self.ended.push(handle_of(self.ownership));
                self.lease = None;
                self.held.clear();
                self.ownership += 1;
                self.bind_gen = 0;
                self.close_streams();
                value(req, json!({"ok": true}))
            }
            "sub:session_end" => value(req, json!({"ended": true})),
            "sub:session_update" => value(req, json!({"updated": ["delivery"]})),
            "read" => {
                if !self.leased(req) {
                    return Reply::json(
                        json!({"jsonrpc": "2.0", "id": req.id(), "error": {"code": -32602, "message": "no lease", "data": {"code": "not_found"}}}),
                    );
                }
                let items: Vec<Value> = self
                    .pending
                    .iter()
                    .take(100)
                    .map(|p| {
                        let mut p = p.clone();
                        p["ownership"] = json!(self.ownership);
                        p["bind_gen"] = json!(self.bind_gen);
                        p
                    })
                    .collect();
                let text = json!({"items": items}).to_string();
                Reply::result(
                    req,
                    json!({"contents": [{"uri": INBOX, "mimeType": "application/json", "text": text}]}),
                )
            }
            "listen" => self.listen(),
            _ => Reply::result(req, json!({"content": [{"type": "text", "text": "ok"}]})),
        }
    }
}

struct World {
    _fake: Fake,
    url: String,
    bus: Arc<Mutex<Bus>>,
    session: Option<Session>,
}

impl World {
    async fn start(bus: Bus) -> Self {
        Self::with(bus, |_| {}).await
    }

    async fn with(bus: Bus, tune: impl FnOnce(&mut Timeouts)) -> Self {
        Self::with_credential(bus, tune, StaticBearer::new("tok-1")).await
    }

    async fn with_credential(
        bus: Bus,
        tune: impl FnOnce(&mut Timeouts),
        credential: impl Credential,
    ) -> Self {
        let bus = Arc::new(Mutex::new(bus));
        let shared = Arc::clone(&bus);
        let fake = Fake::start(false, move |req, _| shared.lock().unwrap().handle(req)).await;
        // The server's keepalive, well inside `fast()`'s 1.5 s listen idle (#1380): without it a listen stream outliving that idle, as a long test's does under load, dies and reopens, adding reads and opens no test expects.
        let weak = Arc::downgrade(&bus);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(KEEPALIVE);
            loop {
                tick.tick().await;
                let Some(bus) = weak.upgrade() else { return };
                bus.lock().unwrap().keepalive();
            }
        });
        let mut t = fast();
        tune(&mut t);
        let session = Client::new(
            &fake.url,
            credential,
            ClientInfo::new("rust-sdk-test", "0.0.1"),
        )
        .unwrap()
        .with_timeouts(t)
        .session("s-1", DeliveryMode::push("rust-sdk-test").unwrap());
        Self {
            url: fake.url.clone(),
            _fake: fake,
            bus,
            session: Some(session),
        }
    }

    fn s(&self) -> &Session {
        self.session.as_ref().expect("the session is open")
    }

    fn bus(&self) -> std::sync::MutexGuard<'_, Bus> {
        self.bus.lock().unwrap()
    }

    fn ops(&self) -> Vec<String> {
        self.bus().log.iter().map(|c| c.op.clone()).collect()
    }

    fn calls(&self, op: &str) -> Vec<Call> {
        self.bus()
            .log
            .iter()
            .filter(|c| c.op == op)
            .cloned()
            .collect()
    }

    fn count(&self, op: &str) -> usize {
        self.calls(op).len()
    }

    /// Polls `cond` until it holds; panics naming `what` after 5 s.
    async fn until(&self, what: &str, cond: impl Fn(&Bus) -> bool) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if cond(&self.bus()) {
                return;
            }
            if tokio::time::Instant::now() > deadline {
                panic!("timed out waiting until {what}; ops: {:?}", self.ops());
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }
}

fn ops_count(bus: &Bus, op: &str) -> usize {
    bus.log.iter().filter(|c| c.op == op).count()
}

async fn next(stream: &mut DeliveryStream) -> Result<Delivery, Error> {
    tokio::time::timeout(Duration::from_secs(5), stream.next())
        .await
        .expect("the stream yields within 5 s")
        .expect("the stream has not ended")
}

async fn ended(stream: &mut DeliveryStream) {
    let end = tokio::time::timeout(Duration::from_secs(5), stream.next())
        .await
        .expect("the stream ends within 5 s");
    assert!(end.is_none(), "the stream ended, not {end:?}");
}

fn stopped(r: Result<Delivery, Error>) -> (&'static str, Option<String>) {
    match r {
        Err(Error::DeliveryStopped { code, item, .. }) => (code, item),
        other => panic!("expected DeliveryStopped, got {other:?}"),
    }
}

/// The ops after the `n`-th `op`.
fn after(ops: &[String], op: &str, n: usize) -> Vec<String> {
    let at = ops
        .iter()
        .enumerate()
        .filter(|(_, o)| *o == op)
        .nth(n - 1)
        .map(|(i, _)| i)
        .unwrap_or_else(|| panic!("no {n}th {op} in {ops:?}"));
    ops[at + 1..].to_vec()
}

// Row: Open: whoami; if nothing is held, bind the remembered holds with create: false.
#[tokio::test]
async fn open_binds_the_remembered_holds_with_create_false_when_nothing_is_held() {
    let w = World::start(Bus::new(&["a", "b"])).await;
    let stream = w.s().deliveries();
    w.until("the first lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    {
        let mut b = w.bus();
        // The server ended the session under the stream (an expired lease): a new ownership, nothing held.
        b.held.clear();
        b.lease = None;
        b.ownership = 2;
        b.close_streams();
    }
    w.until("the second lease listens", |b| ops_count(b, "listen") == 2)
        .await;
    let binds = w.calls("sub:bind");
    assert_eq!(
        binds.iter().map(|c| c.args.clone()).collect::<Vec<_>>(),
        vec![
            json!({"name": addr("a"), "create": false}),
            // The first bind minted the session (#1690 §2); the second binds into it.
            json!({"name": addr("b"), "create": false, "session": handle_of(2)})
        ]
    );
    // The first lease's one read, then the reopen: the minted session declares its delivery before the lease opens.
    let tail = after(&w.ops(), "read", 1);
    assert_eq!(
        &tail[..5],
        [
            "sub:whoami",
            "sub:bind",
            "sub:bind",
            "sub:session_update",
            "sub:delivery_open"
        ]
    );
    drop(stream);
}

// Row (#1690 §9): the session ended under the stream (a lapsed lease, an idle end): the refused renew drops the handle, the reopen's whoami finds nothing held, the remembered holds rebind with create: false (minting a new session), which declares its delivery before the lease opens on the new handle.
#[tokio::test]
async fn a_session_ended_under_the_stream_rebinds_and_reopens_on_a_new_handle() {
    let w = World::start(Bus::new(&[])).await;
    w.s()
        .call_raw("bind", json!({"name": addr("a"), "create": true}))
        .await
        .unwrap();
    let stream = w.s().deliveries();
    w.until("the first lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    let first = handle_of(w.bus().ownership);
    {
        let mut b = w.bus();
        b.ended.push(first.clone());
        b.held.clear();
        b.lease = None;
        b.ownership += 1;
        b.close_streams();
    }
    w.until("the second lease listens", |b| ops_count(b, "listen") == 2)
        .await;
    let second = handle_of(w.bus().ownership);
    let binds = w.calls("sub:bind");
    assert_eq!(
        binds.last().unwrap().args,
        json!({"name": addr("a"), "create": false})
    );
    let tail = after(&w.ops(), "listen", 1);
    let rebind = tail.iter().position(|o| o == "sub:bind").expect("rebound");
    assert_eq!(
        &tail[rebind..rebind + 3],
        ["sub:bind", "sub:session_update", "sub:delivery_open"],
        "{tail:?}"
    );
    let update = w.calls("sub:session_update");
    assert_eq!(
        update.last().unwrap().args,
        json!({"session": second, "delivery": {"mode": "push", "source": "rust-sdk-test"}})
    );
    let opens = w.calls("sub:delivery_open");
    assert_eq!(opens.first().unwrap().args["session"], first);
    assert_eq!(opens.last().unwrap().args["session"], second);
    drop(stream);
}

// Row: Open: … if holds differ from expected, stop.
#[tokio::test]
async fn open_stops_when_the_holds_changed_without_a_bind_through_the_session() {
    let w = World::start(Bus::new(&["a"])).await;
    let mut stream = w.s().deliveries();
    w.until("the first lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    {
        let mut b = w.bus();
        b.held.push(addr("other"));
        b.close_streams();
    }
    assert_eq!(stopped(next(&mut stream).await).0, "holds_changed");
    ended(&mut stream).await;
    assert_eq!(w.count("sub:delivery_open"), 1);
}

// Row: whoami reports alias_lost: drop those holds; if none remain, stop (alias_lost).
#[tokio::test]
async fn alias_lost_drops_the_lost_holds_and_stops_when_none_remain() {
    let w = World::start(Bus::new(&["a", "b"])).await;
    let mut stream = w.s().deliveries();
    w.until("the first lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    {
        let mut b = w.bus();
        b.held = vec![addr("b")];
        b.alias_lost = vec![addr("a")];
        b.close_streams();
    }
    // Reopens holding b alone, without binding a again: the lease names b.
    w.until("the second lease listens", |b| ops_count(b, "listen") == 2)
        .await;
    assert_eq!(w.count("sub:bind"), 0);
    {
        let mut b = w.bus();
        b.held.clear();
        b.alias_lost = vec![addr("b")];
        b.close_streams();
    }
    assert_eq!(stopped(next(&mut stream).await).0, "alias_lost");
    ended(&mut stream).await;
    assert_eq!(w.count("sub:bind"), 0);
}

// Row: a native result with unbound: true or the alias_lost marker: stop delivery, rebind the remembered holds, reopen.
#[tokio::test]
async fn a_native_unbound_or_alias_lost_result_restarts_delivery_and_nothing_else_does() {
    let mut w = World::start(Bus::new(&["a"])).await;
    let _stream = w.s().deliveries();
    w.until("the first lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    // A plain result restarts nothing.
    w.s().call_raw("board_read", json!({})).await.unwrap();
    {
        let mut b = w.bus();
        b.held.clear();
        b.lease = None;
    }
    // The native whoami says unbound: the stream rebinds a with create: false and reopens, with its listen stream still open.
    let r = w.s().call_raw("whoami", json!({})).await.unwrap();
    assert!(r.texts().next().unwrap().contains("\"unbound\":true"));
    w.until("the rebound lease listens", |b| ops_count(b, "listen") == 2)
        .await;
    assert_eq!(
        w.calls("sub:bind")[0].args,
        json!({"name": addr("a"), "create": false})
    );
    w.bus().on("native:board_read", |req, _| {
        Reply::result(
            req,
            json!({"content": [{"type": "text", "text": "ok"}], "_meta": {"io.github.nolnoch.grayboard/alias_lost": true}}),
        )
    });
    w.s().call_raw("board_read", json!({})).await.unwrap();
    w.until("the marked result's reopen listens", |b| {
        ops_count(b, "listen") == 3
    })
    .await;
    w.session.take().unwrap().end().await.unwrap();
    // Two restarts, so three whoamis (the first open's included): the plain result added none.
    assert_eq!(w.calls("sub:whoami").len(), 3, "ops: {:?}", w.ops());
}

// Row: delivery_open's lease is validated (a lease naming another identity reopens once, then stops).
#[tokio::test]
async fn an_invalid_lease_reopens_once_then_stops() {
    let bus = Bus::new(&["a"]);
    let w = World::start(bus).await;
    for _ in 0..2 {
        w.bus().on("sub:delivery_open", |req, b| {
            value(
                req,
                json!({"capability": "short", "identity": {"user_email": EMAIL, "identity_full": b.held[0]}, "ownership": 1, "bind_gen": 1, "expiresAt": 1.0e13}),
            )
        });
    }
    let mut stream = w.s().deliveries();
    assert_eq!(stopped(next(&mut stream).await).0, "identity");
    assert_eq!(w.count("sub:delivery_open"), 2);
    assert_eq!(w.count("listen"), 0);
}

// Row: … send the capability as X-Grayboard-Lease (and only on lease operations: this connection outlives leases).
#[tokio::test]
async fn the_lease_header_rides_lease_operations_only() {
    let w = World::with(Bus::new(&["a"]), |t| t.renew = Duration::from_millis(30)).await;
    let _stream = w.s().deliveries();
    w.until("a renew lands", |b| ops_count(b, "sub:delivery_renew") >= 1)
        .await;
    w.bus().renew_refusals = 1;
    w.until("the second lease renews", |b| {
        b.opens == 2 && b.log.last().is_some_and(|c| c.op == "sub:delivery_renew")
    })
    .await;
    let log = w.bus().log.clone();
    for c in &log {
        match c.op.as_str() {
            "sub:whoami" | "sub:delivery_open" | "sub:bind" => {
                assert_eq!(c.lease, None, "{} carried a lease", c.op)
            }
            "read" | "listen" | "sub:delivery_renew" => assert!(
                c.lease
                    .as_deref()
                    .is_some_and(|l| l.starts_with('c') && l.len() == 43),
                "{} carried {:?}",
                c.op,
                c.lease
            ),
            _ => {}
        }
    }
    // After the loss, the second capability.
    assert_eq!(
        log.last().unwrap().lease.as_deref(),
        Some(format!("c{:042}", 2).as_str())
    );
}

// Rows: a hint only marks the inbox dirty; the first read is unconditional; 100 items means read again. No client cursor.
#[tokio::test]
async fn hints_mark_the_inbox_dirty_and_a_full_page_reads_again() {
    let mut bus = Bus::new(&["a"]);
    for n in 1..=101 {
        bus.direct(n);
    }
    // A request timeout well past a loaded renew, so only a real reopen adds a read.
    let w = World::with(bus, |t| t.request = Duration::from_secs(5)).await;
    let mut stream = w.s().deliveries();
    let mut got = Vec::new();
    for _ in 0..101 {
        let d = next(&mut stream).await.unwrap();
        got.push(d.id.clone());
        d.receipt().await.unwrap();
    }
    assert_eq!(got.last().unwrap(), "direct:101");
    // One read for the first page, one because it was full; no hint, no renew.
    assert_eq!(w.count("read"), 2, "ops: {:?}", w.ops());
    let reads: Vec<Value> = w
        ._fake
        .requests()
        .into_iter()
        .filter(|r| r.method() == "resources/read")
        .map(|r| r.body["params"].clone())
        .collect();
    for params in &reads {
        let mut keys: Vec<&String> = params.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, ["_meta", "uri"], "the read names no cursor");
    }
    // Now idle: a hint reads again; nothing else does.
    w.bus().hint();
    w.until("the hint's read", |b| ops_count(b, "read") == 3)
        .await;
    w.bus().direct(200);
    w.bus().hint();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:200");
}

// Row: per item, in order: check ownership/bind_gen/address, delivery_renew, hand over, renew in the background until receipt(), then delivery_receipt({ ids: [id] }).
#[tokio::test]
async fn each_item_is_renewed_before_hand_over_and_receipted_by_id() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    // A renew interval far beyond the test, so the only renew is the one before the hand-over.
    let w = World::with(bus, |t| t.renew = Duration::from_secs(60)).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    let ops = w.ops();
    let read = ops.iter().position(|o| o == "read").unwrap();
    assert_eq!(
        ops[read + 1..],
        ["sub:delivery_renew"],
        "renewed, then handed over"
    );
    assert_eq!(d.id, "direct:1");
    d.receipt().await.unwrap();
    let receipts = w.calls("sub:delivery_receipt");
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].args, json!({"ids": ["direct:1"]}));
}

#[tokio::test]
async fn an_item_out_is_renewed_in_the_background_without_reading_the_inbox() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::with(bus, |t| t.renew = Duration::from_millis(25)).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    w.until("three renews while out", |b| {
        ops_count(b, "sub:delivery_renew") >= 4
    })
    .await;
    assert_eq!(w.count("read"), 1);
    d.receipt().await.unwrap();
}

#[tokio::test]
async fn an_item_under_another_ownership_or_an_unheld_address_stops_the_stream() {
    for wrong in ["ownership", "address"] {
        let mut bus = Bus::new(&["a"]);
        bus.direct(1);
        let w = World::start(bus).await;
        w.bus().on("read", move |req, b| {
            let mut item = b.pending[0].clone();
            item["ownership"] = json!(if wrong == "ownership" { 9 } else { b.ownership });
            item["bind_gen"] = json!(b.bind_gen);
            if wrong == "address" {
                item["address"] = json!(addr("not-mine"));
            }
            let text = json!({"items": [item]}).to_string();
            Reply::result(req, json!({"contents": [{"uri": INBOX, "text": text}]}))
        });
        let mut stream = w.s().deliveries();
        assert_eq!(
            stopped(next(&mut stream).await),
            ("identity", Some("direct:1".into())),
            "{wrong}"
        );
        assert_eq!(
            w.count("sub:delivery_renew"),
            0,
            "{wrong}: checked before the renew"
        );
    }
}

// Row: dedup: an item accepted but not receipted survives a reconnect in-process; the retry goes straight to the receipt.
#[tokio::test]
async fn an_accepted_item_whose_receipt_was_lost_goes_straight_to_the_receipt() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    bus.on("sub:delivery_receipt", |_, b| {
        b.close_streams();
        Reply::status(503, "gateway")
    });
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    // Resolves only once the retried receipt lands: a second hand-over would wait for a receipt nobody sends.
    tokio::time::timeout(Duration::from_secs(5), d.receipt())
        .await
        .expect("the receipt resolves")
        .unwrap();
    assert_eq!(w.count("sub:delivery_receipt"), 2);
    assert_eq!(w.count("sub:delivery_open"), 2);
    let receipts = w.calls("sub:delivery_receipt");
    assert_eq!(
        receipts[1].lease.as_deref(),
        Some(format!("c{:042}", 2).as_str())
    );
    assert!(w.bus().pending.is_empty());
}

// Row: durable dedup is the consumer's: stable_id hashes principal, resource, address, item ID and session ID (no issuer).
#[tokio::test]
async fn stable_id_hashes_principal_resource_address_item_and_session() {
    let mut bus = Bus::new(&["a"]);
    bus.pending.push(json!({"id": "direct:7", "actionable": true, "address": addr("a"), "event": {"kind": "direct", "message": {"id": 7}}}));
    bus.direct(8);
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let sha = |s: String| {
        let digest = Sha256::digest(s.as_bytes());
        format!(
            "msg_{}",
            digest
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        )
    };
    let d = next(&mut stream).await.unwrap();
    assert_eq!(
        d.stable_id,
        sha(format!(
            r#"[1,"{EMAIL}","{}","{}","direct:7","s-1"]"#,
            w.url,
            addr("a")
        ))
    );
    d.receipt().await.unwrap();
    let d = next(&mut stream).await.unwrap();
    assert_eq!(
        d.stable_id,
        sha(format!(
            r#"[1,"{EMAIL}","{}",null,"direct:8","s-1"]"#,
            w.url
        ))
    );
}

// Row: renew every interval while idle (and holding: above); a renew re-reads the inbox.
#[tokio::test]
async fn the_lease_renews_on_its_interval_and_each_idle_renew_reads_the_inbox() {
    let w = World::with(Bus::new(&["a"]), |t| t.renew = Duration::from_millis(20)).await;
    let _stream = w.s().deliveries();
    w.until("three idle renews", |b| {
        ops_count(b, "sub:delivery_renew") >= 3
    })
    .await;
    let ops = w.ops();
    let tail = after(&ops, "listen", 1);
    // Each renew is followed by its read.
    for (i, op) in tail.iter().enumerate() {
        if op == "sub:delivery_renew" && i + 1 < tail.len() {
            assert_eq!(tail[i + 1], "read", "{tail:?}");
        }
    }
}

// Row: stream closed or unreachable: reopen from whoami, backoff, no limit.
#[tokio::test]
async fn closed_streams_reopen_without_limit() {
    let w = World::start(Bus::new(&["a"])).await;
    let mut stream = w.s().deliveries();
    for n in 1..=12 {
        w.until("the lease listens", |b| ops_count(b, "listen") == n)
            .await;
        w.bus().close_streams();
    }
    // Twelve outages, more than the failure limit, and the stream still delivers.
    w.until("the 13th lease listens", |b| ops_count(b, "listen") == 13)
        .await;
    assert_eq!(w.count("sub:whoami"), 13);
    w.bus().direct(1);
    w.bus().hint();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
}

// Row: lease lost (not_found/unbound on a delivery_* call): reopen; more than 3 losses outside an item stops.
#[tokio::test]
async fn a_fourth_lease_loss_outside_an_item_stops() {
    let w = World::with(Bus::new(&["a"]), |t| t.renew = Duration::from_millis(10)).await;
    w.bus().renew_refusals = 100;
    let mut stream = w.s().deliveries();
    assert_eq!(stopped(next(&mut stream).await).0, "lease_lost");
    assert_eq!(w.count("sub:delivery_open"), 4);
    assert_eq!(w.count("sub:delivery_renew"), 4);
}

// Decision: a lease lost while the caller holds an item reopens; the same ownership:bind_gen:id key keeps the handle, which receipts under the new capability, and spends no recovery.
#[tokio::test]
async fn a_lease_lost_while_an_item_is_out_keeps_its_handle_under_the_same_key() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::with(bus, |t| t.renew = Duration::from_millis(10)).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    // Three losses while out, the most a reopen tolerates without a healthy renew.
    w.bus().renew_refusals = 3;
    w.until("three losses and a healthy lease", |b| {
        b.renew_refusals == 0
            && b.opens >= 4
            && b.log.last().is_some_and(|c| c.op == "sub:delivery_renew")
    })
    .await;
    d.receipt().await.unwrap();
    let opens = w.bus().opens;
    let receipt = w.calls("sub:delivery_receipt");
    assert_eq!(receipt.len(), 1);
    assert_eq!(
        receipt[0].lease.as_deref(),
        Some(format!("c{opens:042}").as_str())
    );
}

#[tokio::test]
async fn a_reopen_under_another_bind_generation_loses_the_handle_and_shows_the_item_again() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let first = next(&mut stream).await.unwrap();
    {
        let mut b = w.bus();
        b.bind_gen += 1;
        b.close_streams();
    }
    let again = next(&mut stream).await.unwrap();
    assert_eq!(again.id, "direct:1");
    assert_eq!(again.stable_id, first.stable_id);
    match first.receipt().await {
        Err(Error::DeliveryLost(why)) => assert!(
            why.contains("another ownership or bind generation"),
            "{why}"
        ),
        other => panic!("{other:?}"),
    }
    again.receipt().await.unwrap();
    assert_eq!(w.count("sub:delivery_receipt"), 1);
}

// Row: an item attempted more than 8 times stops the stream and names the item.
#[tokio::test]
async fn an_item_dropped_eight_times_stops_the_stream_naming_it() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    for _ in 0..8 {
        drop(next(&mut stream).await.unwrap());
    }
    assert_eq!(
        stopped(next(&mut stream).await),
        ("retry_exhausted", Some("direct:1".into()))
    );
    ended(&mut stream).await;
    assert_eq!(w.count("sub:delivery_receipt"), 0);
}

// Row: the attempt count is per item, not per failure: an item out across nine reopens (outages, which spend no failure) stops on its ninth showing.
#[tokio::test]
async fn an_item_shown_a_ninth_time_stops_the_stream_even_without_failures() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let held = next(&mut stream).await.unwrap();
    for n in 1..=8 {
        w.until("the item is shown again", |b| {
            ops_count(b, "sub:delivery_renew") == n
        })
        .await;
        w.bus().close_streams();
    }
    assert_eq!(
        stopped(next(&mut stream).await),
        ("retry_exhausted", Some("direct:1".into()))
    );
    assert!(matches!(held.receipt().await, Err(Error::DeliveryLost(_))));
    assert_eq!(w.count("sub:delivery_open"), 9);
}

// Row: … or 8 other failures in a row.
#[tokio::test]
async fn eight_failures_in_a_row_stop_the_stream() {
    let w = World::start(Bus::new(&["a"])).await;
    for _ in 0..20 {
        w.bus().on("read", |req, _| {
            Reply::result(
                req,
                json!({"contents": [{"uri": INBOX, "text": "{\"items\": 7}"}]}),
            )
        });
    }
    let mut stream = w.s().deliveries();
    assert_eq!(stopped(next(&mut stream).await).0, "retry_exhausted");
    assert_eq!(w.count("read"), 8);
}

// Row: alias_held, identity_unknown: stop at once.
#[tokio::test]
async fn alias_held_or_identity_unknown_stops_at_once() {
    for code in ["alias_held", "identity_unknown"] {
        let w = World::start(Bus::new(&["a"])).await;
        let mut stream = w.s().deliveries();
        w.until("the first lease listens", |b| ops_count(b, "listen") == 1)
            .await;
        {
            let mut b = w.bus();
            b.on("sub:bind", move |req, _| refusal(req, code));
            b.held.clear();
            b.lease = None;
            b.close_streams();
        }
        match next(&mut stream).await {
            Err(Error::Refusal { code: c, .. }) => assert_eq!(c, code),
            other => panic!("{code}: {other:?}"),
        }
        ended(&mut stream).await;
        assert_eq!(w.count("sub:bind"), 1, "{code}: not retried");
    }
}

// Row: receipt_capacity: delivery_release, then reopen. Release ends the session, so the reopen rebinds with create: false.
#[tokio::test]
async fn receipt_capacity_releases_then_rebinds_and_reopens() {
    let w = World::start(Bus::new(&["a"])).await;
    w.bus().on("read", |req, _| {
        Reply::json(
            json!({"jsonrpc": "2.0", "id": req.id(), "error": {"code": -32602, "message": "capacity", "data": {"code": "receipt_capacity"}}}),
        )
    });
    let _stream = w.s().deliveries();
    w.until("the second lease listens", |b| ops_count(b, "listen") == 2)
        .await;
    let tail = after(&w.ops(), "read", 1);
    assert_eq!(
        &tail[..6],
        [
            "cancel",
            "sub:delivery_release",
            "sub:whoami",
            "sub:bind",
            "sub:session_update",
            "sub:delivery_open"
        ]
    );
    let release = &w.calls("sub:delivery_release")[0];
    assert_eq!(
        release.lease.as_deref(),
        Some(format!("c{:042}", 1).as_str())
    );
    assert_eq!(
        w.calls("sub:bind")[0].args,
        json!({"name": addr("a"), "create": false})
    );
}

// Row: admission-throttled reopen: wait, 8 tries (each the transport's 8 attempts), then stop with the transport's RateLimited.
#[tokio::test]
async fn admission_throttling_stops_after_eight_reopens() {
    let w = World::start(Bus::new(&["a"])).await;
    for _ in 0..100 {
        w.bus().on("sub:delivery_open", |req, _| throttled(req));
    }
    let mut stream = w.s().deliveries();
    assert!(matches!(
        next(&mut stream).await,
        Err(Error::RateLimited { .. })
    ));
    ended(&mut stream).await;
    assert_eq!(w.count("sub:delivery_open"), 64);
}

fn throttled(req: &Req) -> Reply {
    Reply::json(
        json!({"jsonrpc": "2.0", "id": req.id(), "error": {"code": -32000, "message": "slow down", "data": {"code": "rate_limited", "retry_after_ms": 1}}}),
    )
    .with_status(429)
}

// Row: close or cancel: delivery_release, which ends the session on the server (#1690), so no session_end follows.
#[tokio::test]
async fn end_releases_the_lease_which_ends_the_session() {
    let mut w = World::start(Bus::new(&["a"])).await;
    let mut stream = w.s().deliveries();
    w.until("the first read (the listen acknowledged)", |b| {
        ops_count(b, "read") == 1
    })
    .await;
    w.session.take().unwrap().end().await.unwrap();
    let tail = after(&w.ops(), "listen", 1);
    let release = tail
        .iter()
        .position(|o| o == "sub:delivery_release")
        .expect("released");
    // The listen stream's cancel went out before the release: nothing follows the release, whose end a later call would only be refused for.
    let cancel = tail
        .iter()
        .position(|o| o == "cancel")
        .expect("the listen stream was cancelled");
    assert!(cancel < release, "{tail:?}");
    assert_eq!(release, tail.len() - 1, "{tail:?}");
    assert_eq!(
        w.calls("sub:delivery_release")[0].lease.as_deref(),
        Some(format!("c{:042}", 1).as_str())
    );
    ended(&mut stream).await;
}

#[tokio::test]
async fn dropping_the_stream_releases_the_lease() {
    let w = World::start(Bus::new(&["a"])).await;
    let stream = w.s().deliveries();
    w.until("the lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    drop(stream);
    w.until("the lease is released", |b| {
        ops_count(b, "sub:delivery_release") == 1
    })
    .await;
    // A second stream on the same session opens again (the release ended the session; the holds come back with create: false).
    let _again = w.s().deliveries();
    w.until("the new stream listens", |b| ops_count(b, "listen") == 2)
        .await;
    assert_eq!(
        w.calls("sub:bind")[0].args,
        json!({"name": addr("a"), "create": false})
    );
}

#[tokio::test]
async fn a_second_stream_while_one_is_open_fails() {
    let w = World::start(Bus::new(&["a"])).await;
    let _first = w.s().deliveries();
    let mut second = w.s().deliveries();
    assert_eq!(stopped(next(&mut second).await).0, "already_open");
    ended(&mut second).await;
}

// Decision: bind or unbind while an item is out: delivery pauses, the handle is lost (a new bind generation), and the item is shown again under the new lease.
#[tokio::test]
async fn bind_while_an_item_is_out_loses_its_handle_and_shows_it_again() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let first = next(&mut stream).await.unwrap();
    let bound = w
        .s()
        .bind(crate::tools::BindArgs {
            create: Some(true),
            ..crate::tools::BindArgs::new("b")
        })
        .await
        .unwrap();
    assert_eq!(bound.name, "b");
    let again = next(&mut stream).await.unwrap();
    assert_eq!(again.id, "direct:1");
    assert!(matches!(first.receipt().await, Err(Error::DeliveryLost(_))));
    again.receipt().await.unwrap();
    // The stream's remembered holds took b from the subscriber whoami: the next reopen expects both.
    let opens = w.calls("sub:delivery_open");
    assert_eq!(opens.len(), 2);
    assert!(w.ops().contains(&"native:bind".to_string()));
}

// Row: trust marks are typed fields, read from a direct item's message and a board push's post.
#[tokio::test]
async fn trust_marks_come_from_the_message_or_the_post() {
    let mut bus = Bus::new(&["a"]);
    bus.pending.push(json!({"id": "direct:1", "actionable": true, "event": {"kind": "direct", "message": {"id": 1, "other_user": true, "delegated": true}}}));
    bus.pending.push(json!({"id": "push:2", "actionable": false, "event": {"kind": "board", "item": {"kind": "push", "post": {"id": 2, "other_user": true, "ungranted": true}}}}));
    bus.pending.push(json!({"id": "push:3", "actionable": true, "event": {"kind": "board", "item": {"kind": "push", "post": {"id": 3}}}}));
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let marks = |d: &Delivery| (d.other_user, d.ungranted, d.delegated, d.actionable);
    let d = next(&mut stream).await.unwrap();
    assert_eq!(marks(&d), (true, false, true, true));
    d.receipt().await.unwrap();
    let d = next(&mut stream).await.unwrap();
    assert_eq!(marks(&d), (true, true, false, false));
    d.receipt().await.unwrap();
    let d = next(&mut stream).await.unwrap();
    assert_eq!(marks(&d), (false, false, false, true));
}

fn lost_reason(r: Result<(), Error>) -> String {
    match r {
        Err(Error::DeliveryLost(why)) => why,
        other => panic!("expected DeliveryLost, got {other:?}"),
    }
}

fn unbound_result(req: &Req) -> Reply {
    Reply::result(
        req,
        json!({"content": [{"type": "text", "text": "{\"unbound\":true}"}]}),
    )
}

fn bad_leases(w: &World, n: usize) {
    for _ in 0..n {
        w.bus().on("sub:delivery_open", |req, b| {
            value(
                req,
                json!({"capability": "short", "identity": {"user_email": EMAIL, "identity_full": b.held[0]}, "ownership": 1, "bind_gen": 1, "expiresAt": 1.0e13}),
            )
        });
    }
}

// Audit A: a bind with no stream running (this one stopped, and the server since ended the session) is what the next stream holds.
#[tokio::test]
async fn a_bind_between_streams_is_what_the_next_stream_holds() {
    let w = World::start(Bus::new(&["a"])).await;
    bad_leases(&w, 2);
    let mut stream = w.s().deliveries();
    assert_eq!(stopped(next(&mut stream).await).0, "identity");
    // The task is gone once the stream ends: nothing pauses, so only the bind rule itself can refresh the holds.
    ended(&mut stream).await;
    {
        let mut b = w.bus();
        b.held.clear();
        b.ownership += 1;
    }
    w.s()
        .bind(crate::tools::BindArgs {
            create: Some(true),
            ..crate::tools::BindArgs::new("b")
        })
        .await
        .unwrap();
    let _again = w.s().deliveries();
    w.until("the second stream listens", |b| ops_count(b, "listen") == 1)
        .await;
    // Opened holding b alone, with nothing rebound.
    assert_eq!(w.count("sub:bind"), 0);
    assert_eq!(w.bus().held, vec![addr("b")]);
}

// Audit A: an unbind after a terminal stop isn't undone by the next stream, which idles with nothing held until a bind.
#[tokio::test]
async fn an_unbind_between_streams_is_not_undone_and_the_next_stream_idles_until_a_bind() {
    let w = World::start(Bus::new(&["a"])).await;
    for _ in 0..2 {
        w.bus().on("sub:delivery_open", |req, b| {
            value(
                req,
                json!({"capability": "short", "identity": {"user_email": EMAIL, "identity_full": b.held[0]}, "ownership": 1, "bind_gen": 1, "expiresAt": 1.0e13}),
            )
        });
    }
    let mut stream = w.s().deliveries();
    assert_eq!(stopped(next(&mut stream).await).0, "identity");
    w.s()
        .call_raw("unbind", json!({"name": "a"}))
        .await
        .unwrap();
    let whoamis = w.count("sub:whoami");
    let _idle = w.s().deliveries();
    w.until("the idle stream's whoami", |b| {
        ops_count(b, "sub:whoami") == whoamis + 1
    })
    .await;
    // Room for a wrong rebind of a to show up before the bind of c pauses the stream; nothing observable marks the task idle.
    tokio::time::sleep(Duration::from_millis(100)).await;
    w.s()
        .bind(crate::tools::BindArgs {
            create: Some(true),
            ..crate::tools::BindArgs::new("c")
        })
        .await
        .unwrap();
    w.until("the stream opens after the bind", |b| {
        ops_count(b, "listen") == 1
    })
    .await;
    // Never rebinds the released a; the bind of c came through the session.
    assert_eq!(w.count("sub:bind"), 0);
    assert_eq!(w.bus().held, vec![addr("c")]);
}

// Audit B(1): unbinding the last hold with an item out gives the handle up with that reason; a bind shows the item again.
#[tokio::test]
async fn unbinding_the_last_hold_with_an_item_out_loses_its_handle() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    w.s()
        .call_raw("unbind", json!({"name": "a"}))
        .await
        .unwrap();
    let why = tokio::time::timeout(Duration::from_secs(5), d.receipt())
        .await
        .expect("receipt() resolves while idle");
    assert!(lost_reason(why).contains("unbound"));
    w.s()
        .bind(crate::tools::BindArgs {
            create: Some(false),
            ..crate::tools::BindArgs::new("a")
        })
        .await
        .unwrap();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
}

// Audit B(2): a dropped Session ends a stream idling with nothing held.
#[tokio::test]
async fn dropping_the_session_ends_an_idle_stream() {
    let mut w = World::start(Bus::new(&[])).await;
    let mut stream = w.s().deliveries();
    w.until("the idle stream's whoami", |b| {
        ops_count(b, "sub:whoami") == 1
    })
    .await;
    drop(w.session.take());
    ended(&mut stream).await;
}

// Audit C: an unbound result on a concurrent native call during a bind waits for the bind's resume, instead of reopening on holds the session hasn't refreshed yet.
#[tokio::test]
async fn a_restart_during_a_bind_waits_for_the_resume() {
    let w = World::start(Bus::new(&["a"])).await;
    let _stream = w.s().deliveries();
    w.until("the first read", |b| ops_count(b, "read") == 1)
        .await;
    w.bus().on("native:bind", |req, b| {
        let name = req.body["params"]["arguments"]["name"]
            .as_str()
            .unwrap()
            .to_owned();
        b.bind(&name);
        let (tx, rx) = mpsc::unbounded_channel();
        b.parked = Some((req.id(), tx));
        Reply::live(vec![], rx)
    });
    w.bus()
        .on("native:board_read", |req, _| unbound_result(req));
    let poke = async {
        w.until("the bind is held open", |b| b.parked.is_some())
            .await;
        w.s().call_raw("board_read", json!({})).await.unwrap();
        let (id, tx) = w.bus().parked.take().unwrap();
        tx.send(
            event(json!({"jsonrpc": "2.0", "id": id, "result": {"content": [{"type": "text", "text": "bound"}], "structuredContent": {"name": "b", "instructions": [], "ownership": 1}}}))
                .into_bytes(),
        )
        .unwrap();
    };
    let (bound, ()) = tokio::join!(
        w.s().bind(crate::tools::BindArgs {
            create: Some(true),
            ..crate::tools::BindArgs::new("b")
        }),
        poke
    );
    bound.unwrap();
    w.until("the stream reopens under a and b", |b| {
        ops_count(b, "listen") == 2
    })
    .await;
    assert_eq!(w.bus().held, vec![addr("a"), addr("b")]);
}

// Audit D: lease losses with an item out are bounded too; the stream stops naming the item and the handle is lost.
#[tokio::test]
async fn lease_losses_with_an_item_out_stop_the_stream() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::with(bus, |t| t.renew = Duration::from_millis(10)).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    w.bus().renew_refusals = 1000;
    assert_eq!(
        stopped(next(&mut stream).await),
        ("lease_lost", Some("direct:1".into()))
    );
    assert!(lost_reason(d.receipt().await).contains("stopped"));
}

// Audit E: not_found on delivery_open is a lost lease (recoveries, 3), not a failure (8).
#[tokio::test]
async fn a_lease_refusal_on_delivery_open_spends_recoveries() {
    let w = World::start(Bus::new(&["a"])).await;
    for _ in 0..20 {
        w.bus()
            .on("sub:delivery_open", |req, _| refusal(req, "not_found"));
    }
    let mut stream = w.s().deliveries();
    assert_eq!(stopped(next(&mut stream).await).0, "lease_lost");
    assert_eq!(w.count("sub:delivery_open"), 4);
}

// Audit F: an invalid whoami (a child session) stops at once.
#[tokio::test]
async fn a_child_session_whoami_stops_at_once() {
    let w = World::start(Bus::new(&["a"])).await;
    for _ in 0..20 {
        w.bus().on("sub:whoami", |req, b| {
            let mut v = b.whoami();
            v["child"] = json!(true);
            value(req, v)
        });
    }
    let mut stream = w.s().deliveries();
    assert!(matches!(
        next(&mut stream).await,
        Err(Error::InvalidResponse(_))
    ));
    ended(&mut stream).await;
    assert_eq!(w.count("sub:whoami"), 1);
}

// Audit G: a re-read whose full page doesn't show the accepted item can't conclude its receipt landed: the handle goes, no receipt is claimed, and the page's items are kept.
#[tokio::test]
async fn a_full_page_without_the_item_does_not_claim_its_receipt() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    bus.on("sub:delivery_receipt", |_, b| {
        b.close_streams();
        Reply::status(503, "gateway")
    });
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    w.bus().on("read", |req, b| {
        let items: Vec<Value> = (1000..1100)
            .map(|n| json!({"id": format!("push:{n}"), "actionable": true, "event": {"kind": "board", "item": {"kind": "push", "post": {"id": n}}}, "ownership": b.ownership, "bind_gen": b.bind_gen}))
            .collect();
        let text = json!({"items": items}).to_string();
        Reply::result(req, json!({"contents": [{"uri": INBOX, "text": text}]}))
    });
    let why = tokio::time::timeout(Duration::from_secs(5), d.receipt())
        .await
        .expect("receipt() resolves");
    assert!(lost_reason(why).contains("could not confirm"));
    assert_eq!(w.count("sub:delivery_receipt"), 1);
    assert_eq!(next(&mut stream).await.unwrap().id, "push:1000");
}

// Audit H: the terminal error survives control messages that arrive while the one-slot channel is full.
#[tokio::test]
async fn the_terminal_error_survives_restarts_while_the_channel_is_full() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    // Handed over into the slot, not taken.
    w.until("the hand-over renew", |b| {
        ops_count(b, "sub:delivery_renew") == 1
    })
    .await;
    {
        let mut b = w.bus();
        b.held.push(addr("other"));
        b.close_streams();
        for _ in 0..40 {
            b.on("native:board_read", |req, _| unbound_result(req));
        }
    }
    w.until("the reopen's whoami", |b| ops_count(b, "sub:whoami") == 2)
        .await;
    for _ in 0..40 {
        w.s().call_raw("board_read", json!({})).await.unwrap();
    }
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
    assert_eq!(stopped(next(&mut stream).await).0, "holds_changed");
    ended(&mut stream).await;
}

// A healthy renew resets the lease-loss count: two runs of three losses each, a healthy renew between, don't stop.
#[tokio::test]
async fn a_healthy_renew_resets_the_lease_loss_count() {
    let w = World::with(Bus::new(&["a"]), |t| t.renew = Duration::from_millis(10)).await;
    let mut stream = w.s().deliveries();
    for opens in [4, 7] {
        w.bus().renew_refusals = 3;
        w.until("three losses, then a healthy renew", |b| {
            b.renew_refusals == 0
                && b.opens == opens
                && b.log.last().is_some_and(|c| c.op == "sub:delivery_renew")
        })
        .await;
    }
    w.bus().direct(1);
    w.bus().hint();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
}

// Row: the throttled wait is max(retry_after, min(8 s, unit * 2^n)): a retry_after above the floor holds the reopen back.
#[tokio::test]
async fn a_throttled_reopen_waits_at_least_retry_after() {
    let w = World::start(Bus::new(&["a"])).await;
    for _ in 0..8 {
        w.bus().on("sub:delivery_open", |req, _| {
            Reply::json(
                json!({"jsonrpc": "2.0", "id": req.id(), "error": {"code": -32000, "message": "slow down", "data": {"code": "rate_limited", "retry_after_ms": 60}}}),
            )
            .with_status(429)
        });
    }
    let _stream = w.s().deliveries();
    w.until("the ninth open listens", |b| ops_count(b, "listen") == 1)
        .await;
    let opens = w.calls("sub:delivery_open");
    assert_eq!(opens.len(), 9);
    // The transport's own 8 attempts, then the stream's wait: 60 ms, not the 10 ms floor.
    let gap = opens[8].at - opens[7].at;
    assert!(gap >= Duration::from_millis(60), "{gap:?}");
}

// Row: a lease naming another identity reopens once, and the second lease serves.
#[tokio::test]
async fn a_lease_naming_another_identity_once_reopens_and_serves() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    bus.on("sub:delivery_open", |req, _| {
        value(
            req,
            json!({"capability": format!("c{:042}", 99), "identity": {"user_email": EMAIL, "identity_full": addr("someone-else")}, "ownership": 1, "bind_gen": 1, "expiresAt": 1.0e13}),
        )
    });
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
    assert_eq!(w.count("sub:delivery_open"), 2);
    assert_eq!(w.count("sub:whoami"), 2);
}

// Re-read after a reopen: an item out and never accepted that a short page no longer shows was withdrawn; its handle says so.
#[tokio::test]
async fn an_item_withdrawn_while_out_loses_its_handle_with_that_reason() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::start(bus).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    {
        let mut b = w.bus();
        b.pending.clear();
        b.close_streams();
    }
    w.until("the reopen's read", |b| ops_count(b, "read") == 2)
        .await;
    let why = tokio::time::timeout(Duration::from_secs(5), d.receipt())
        .await
        .expect("receipt() resolves");
    assert!(lost_reason(why).contains("no longer has the item"));
    assert_eq!(w.count("sub:delivery_receipt"), 0);
}

// Audit G: the re-read that confirms an accepted item keeps the items ahead of it, handed over after its receipt without another read.
#[tokio::test]
async fn a_re_read_keeps_the_items_ahead_of_the_accepted_item() {
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    bus.on("sub:delivery_receipt", |_, b| {
        b.close_streams();
        Reply::status(503, "gateway")
    });
    // No idle renew in the test: only the kept batch can hand the item ahead over.
    let w = World::with(bus, |t| t.renew = Duration::from_secs(60)).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    w.bus().on("read", |req, b| {
        let ahead = json!({"id": "push:5", "actionable": true, "event": {"kind": "board", "item": {"kind": "push", "post": {"id": 5}}}, "ownership": b.ownership, "bind_gen": b.bind_gen});
        let mut items = vec![ahead];
        items.extend(b.pending.iter().cloned().map(|mut i| {
            i["ownership"] = json!(b.ownership);
            i["bind_gen"] = json!(b.bind_gen);
            i
        }));
        let text = json!({"items": items}).to_string();
        Reply::result(req, json!({"contents": [{"uri": INBOX, "text": text}]}))
    });
    d.receipt().await.unwrap();
    let reads = w.count("read");
    assert_eq!(next(&mut stream).await.unwrap().id, "push:5");
    assert_eq!(w.count("read"), reads, "handed over from the kept batch");
    assert_eq!(w.count("sub:delivery_receipt"), 2);
}

/// A credential that fails `failures` times once `failing` is set, transiently or terminally, then serves `tok-1` again.
struct Flaky {
    failing: Arc<std::sync::atomic::AtomicBool>,
    failures: Mutex<usize>,
    retryable: bool,
}

impl Credential for Flaky {
    fn token(&self) -> BoxFuture<'_, Result<String, AuthError>> {
        use std::sync::atomic::Ordering;
        let fail = self.failing.load(Ordering::SeqCst) && {
            let mut left = self.failures.lock().unwrap();
            let fail = *left > 0;
            *left = left.saturating_sub(1);
            fail
        };
        let retryable = self.retryable;
        Box::pin(async move {
            match (fail, retryable) {
                (false, _) => Ok("tok-1".into()),
                (true, true) => Err(AuthError::transient(
                    "the authorization server answered 503",
                )),
                (true, false) => Err(AuthError::terminal("invalid_client")),
            }
        })
    }
    fn unauthorized<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), AuthError>> {
        Box::pin(async { Err(AuthError::terminal("no")) })
    }
}

fn flaky(failures: usize, retryable: bool) -> (Flaky, Arc<std::sync::atomic::AtomicBool>) {
    let failing = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let c = Flaky {
        failing: Arc::clone(&failing),
        failures: Mutex::new(failures),
        retryable,
    };
    (c, failing)
}

// Decision (#929 F1): a transient credential failure at a reopen (the authorization server down around the token's expiry) is an outage like the server's own: the stream backs off and reopens without limit, then delivers.
#[tokio::test]
async fn a_transient_credential_failure_at_a_reopen_backs_off_then_delivers() {
    // More failures than the failure limit: an outage is not counted against it.
    let (credential, failing) = flaky(12, true);
    let w = World::with_credential(Bus::new(&["a"]), |_| {}, credential).await;
    let mut stream = w.s().deliveries();
    w.until("the lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    failing.store(true, std::sync::atomic::Ordering::SeqCst);
    w.bus().close_streams();
    w.until("the lease listens again", |b| ops_count(b, "listen") == 2)
        .await;
    w.bus().direct(1);
    w.bus().hint();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
}

// A terminal credential failure at a reopen stops the stream with `Error::Auth`.
#[tokio::test]
async fn a_terminal_credential_failure_at_a_reopen_stops_the_stream() {
    let (credential, failing) = flaky(1, false);
    let w = World::with_credential(Bus::new(&["a"]), |_| {}, credential).await;
    let mut stream = w.s().deliveries();
    w.until("the lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    failing.store(true, std::sync::atomic::Ordering::SeqCst);
    w.bus().close_streams();
    match next(&mut stream).await {
        Err(Error::Auth(e)) => assert!(!e.retryable, "{e}"),
        other => panic!("expected Auth, got {other:?}"),
    }
    ended(&mut stream).await;
    assert_eq!(w.count("listen"), 1);
}

/// A credential whose token the test replaces, reporting each replacement through `changes` as `ClientCredentials` does on a renewal.
#[derive(Clone)]
struct Renewing {
    token: Arc<Mutex<String>>,
    generation: Arc<tokio::sync::watch::Sender<u64>>,
}

impl Renewing {
    fn new() -> Self {
        Self {
            token: Arc::new(Mutex::new("tok-1".into())),
            generation: Arc::new(tokio::sync::watch::Sender::new(0)),
        }
    }

    fn rotate(&self, token: &str) {
        *self.token.lock().unwrap() = token.into();
        self.generation.send_modify(|g| *g += 1);
    }
}

impl Credential for Renewing {
    fn token(&self) -> BoxFuture<'_, Result<String, AuthError>> {
        let token = self.token.lock().unwrap().clone();
        Box::pin(async move { Ok(token) })
    }
    fn unauthorized<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), AuthError>> {
        Box::pin(async { Err(AuthError::terminal("no")) })
    }
    fn changes(&self) -> Option<tokio::sync::watch::Receiver<u64>> {
        Some(self.generation.subscribe())
    }
}

/// Backoffs far longer than any wait here: a reopen that lands at all within `until`'s deadline took none.
fn slow_backoff(t: &mut Timeouts) {
    t.backoff_unit = Duration::from_secs(30);
    t.backoff_max = Duration::from_secs(60);
}

// Decision (#1265): a renewed token reopens the listen stream at once on the new token, under the same lease: no whoami, delivery_open or backoff, and the inbox is re-read. Exactly one reopen per renewal.
#[tokio::test]
async fn a_renewed_token_reopens_the_listen_stream_at_once_under_the_same_lease() {
    let credential = Renewing::new();
    let w = World::with_credential(Bus::new(&["a"]), slow_backoff, credential.clone()).await;
    let mut stream = w.s().deliveries();
    w.until("the first read", |b| ops_count(b, "read") == 1)
        .await;
    // An item that arrives while the stream is replaced, its hint lost in the gap: only the re-read after the reopen finds it, well inside the renew interval (10 s).
    w.bus().on("listen", |_, b| {
        b.direct(1);
        b.listen()
    });
    credential.rotate("tok-2");
    let d = next(&mut stream).await.unwrap();
    assert_eq!(d.id, "direct:1", "found by the re-read");
    d.receipt().await.unwrap();
    let listens = w.calls("listen");
    assert_eq!(listens[0].auth.as_deref(), Some("Bearer tok-1"));
    assert_eq!(listens[1].auth.as_deref(), Some("Bearer tok-2"));
    assert_eq!(w.count("sub:whoami"), 1, "the lease is kept: {:?}", w.ops());
    assert_eq!(w.count("sub:delivery_open"), 1);
    // The old listen is cancelled before the new one opens.
    let ops = w.ops();
    let tail = after(&ops, "listen", 1);
    assert_eq!(
        tail.iter().position(|o| o == "cancel"),
        Some(tail.iter().position(|o| o == "listen").unwrap() - 1),
        "{ops:?}"
    );
    // The new stream carries hints; the reopen happened once.
    w.bus().direct(2);
    w.bus().hint();
    let d = next(&mut stream).await.unwrap();
    assert_eq!(d.id, "direct:2");
    d.receipt().await.unwrap();
    assert_eq!(w.count("listen"), 2, "{:?}", w.ops());
    assert_eq!(w.count("sub:delivery_open"), 1);
}

// Decision (#1265): with an item out, a renewal reopens the listen stream too, and the handle still receipts under the same lease.
#[tokio::test]
async fn a_renewal_with_an_item_out_reopens_the_listen_stream_and_keeps_the_handle() {
    let credential = Renewing::new();
    let mut bus = Bus::new(&["a"]);
    bus.direct(1);
    let w = World::with_credential(bus, slow_backoff, credential.clone()).await;
    let mut stream = w.s().deliveries();
    let d = next(&mut stream).await.unwrap();
    // An item that arrives in the gap with no hint: the re-read after the receipt finds it.
    w.bus().on("listen", |_, b| {
        b.direct(2);
        b.listen()
    });
    credential.rotate("tok-2");
    w.until("the stream listens again", |b| ops_count(b, "listen") == 2)
        .await;
    assert_eq!(w.calls("listen")[1].auth.as_deref(), Some("Bearer tok-2"));
    d.receipt().await.unwrap();
    assert_eq!(w.count("sub:delivery_open"), 1);
    let receipts = w.calls("sub:delivery_receipt");
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].auth.as_deref(), Some("Bearer tok-2"));
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:2");
}

// Decision (#1265): a credential that reports no changes (a static token) never reopens on its own: idle renews pass on the one listen stream.
#[tokio::test]
async fn a_static_token_never_reopens_the_listen_stream() {
    assert!(StaticBearer::new("tok-1").changes().is_none());
    let w = World::with(Bus::new(&["a"]), |t| t.renew = Duration::from_millis(10)).await;
    let _stream = w.s().deliveries();
    w.until("five idle renews", |b| {
        ops_count(b, "sub:delivery_renew") >= 5
    })
    .await;
    assert_eq!(w.count("listen"), 1, "{:?}", w.ops());
    assert_eq!(w.count("sub:whoami"), 1);
}

// Decision (#1265): a reopen after a renewal that fails is an ordinary outage: the lease is dropped, the stream backs off, and the next round starts from whoami.
#[tokio::test]
async fn a_failed_reopen_after_a_renewal_backs_off_like_any_outage() {
    let credential = Renewing::new();
    let unit = Duration::from_millis(100);
    let w = World::with_credential(
        Bus::new(&["a"]),
        |t| {
            t.backoff_unit = unit;
            t.backoff_max = Duration::from_secs(1);
        },
        credential.clone(),
    )
    .await;
    let mut stream = w.s().deliveries();
    w.until("the lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    w.bus().on("listen", |_, _| Reply::status(503, "down"));
    credential.rotate("tok-2");
    w.until("a new round listens", |b| ops_count(b, "listen") == 3)
        .await;
    assert_eq!(w.count("sub:whoami"), 2, "{:?}", w.ops());
    assert_eq!(w.count("sub:delivery_open"), 2);
    let failed = &w.calls("listen")[1];
    let whoami = &w.calls("sub:whoami")[1];
    // The first outage's backoff: twice the unit.
    assert!(
        whoami.at.duration_since(failed.at) >= 2 * unit,
        "backed off {:?}",
        whoami.at.duration_since(failed.at)
    );
    w.bus().direct(1);
    w.bus().hint();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
}

/// The next `n` listens are refused with `body` as a plain-text 429, as the server refuses a listen past a cap.
fn refuse_listens(w: &World, n: usize, body: &'static str) {
    for _ in 0..n {
        w.bus().on("listen", move |_, _| Reply::status(429, body));
    }
}

// Decision (#1394): the server frees a replaced listen's slot only when it notices the dropped request, so at the per-user listen cap the reopen after a renewal can be refused (`MCP listen capacity reached`). That refusal is retried under the same lease, `backoff_unit` doubling: no whoami, no delivery_open, and no failure spent.
#[tokio::test]
async fn a_reopen_the_listen_cap_refuses_is_retried_under_the_same_lease() {
    for n in [1, 5] {
        let credential = Renewing::new();
        let w = World::with_credential(Bus::new(&["a"]), |_| {}, credential.clone()).await;
        let mut stream = w.s().deliveries();
        w.until("the lease listens", |b| ops_count(b, "listen") == 1)
            .await;
        refuse_listens(&w, n, "MCP listen capacity reached");
        credential.rotate("tok-2");
        w.until("the reopen is acknowledged", |b| {
            ops_count(b, "listen") == n + 2
        })
        .await;
        w.bus().direct(1);
        w.bus().hint();
        assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
        assert_eq!(w.count("sub:whoami"), 1, "{:?}", w.ops());
        assert_eq!(w.count("sub:delivery_open"), 1);
        // Each retry waited its backoff: 5 ms doubling from the first refusal.
        let listens = w.calls("listen");
        for i in 1..=n {
            let gap = listens[i + 1].at.duration_since(listens[i].at);
            let want = Duration::from_millis(5) * (1u32 << (i - 1)).min(8);
            assert!(gap >= want, "retry {i} waited {gap:?}, not {want:?}");
        }
    }
}

// Decision (#1394): the issue's case, an idle stream at the cap with a refused reopen every token lifetime and no receipt between them. Were each refusal a failure, the eighth would stop the stream (`retry_exhausted`); twelve keep the one lease delivering.
#[tokio::test]
async fn repeated_reopens_the_listen_cap_refuses_spend_no_failures() {
    let credential = Renewing::new();
    let w = World::with_credential(Bus::new(&["a"]), |_| {}, credential.clone()).await;
    let mut stream = w.s().deliveries();
    w.until("the lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    for i in 1..=12 {
        refuse_listens(&w, 5, "MCP listen capacity reached");
        credential.rotate(&format!("tok-{}", i + 1));
        w.until("the reopen is acknowledged", |b| {
            ops_count(b, "listen") == 1 + 6 * i
        })
        .await;
    }
    assert_eq!(w.count("sub:delivery_receipt"), 0);
    w.bus().direct(1);
    w.bus().hint();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
    assert_eq!(w.count("sub:whoami"), 1, "{:?}", w.ops());
    assert_eq!(w.count("sub:delivery_open"), 1);
}

// Decision (#1394): a user persistently at the cap: past `SWAP_CAPACITY_RETRIES`, the refusal is an ordinary round failure (the lease dropped, a backoff, a reopen from whoami), as the cap refusing a round's first listen is.
#[tokio::test]
async fn a_reopen_the_listen_cap_refuses_past_its_retries_is_an_ordinary_round_failure() {
    let credential = Renewing::new();
    let w = World::with_credential(Bus::new(&["a"]), |_| {}, credential.clone()).await;
    let mut stream = w.s().deliveries();
    w.until("the lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    refuse_listens(&w, 6, "MCP listen capacity reached");
    credential.rotate("tok-2");
    w.until("a new round listens", |b| ops_count(b, "listen") == 8)
        .await;
    assert_eq!(w.count("sub:whoami"), 2, "{:?}", w.ops());
    assert_eq!(w.count("sub:delivery_open"), 2);
    w.bus().direct(1);
    w.bus().hint();
    assert_eq!(next(&mut stream).await.unwrap().id, "direct:1");
}

// Decision (#1394): only the listen cap's body is the reopen's slot race; another plain-text 429 (request capacity) is an ordinary round failure at once, with no capacity retry.
#[tokio::test]
async fn a_reopen_refused_with_another_capacity_is_an_ordinary_round_failure() {
    let credential = Renewing::new();
    let w = World::with_credential(Bus::new(&["a"]), |_| {}, credential.clone()).await;
    let _stream = w.s().deliveries();
    w.until("the lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    refuse_listens(&w, 1, "MCP request capacity reached");
    credential.rotate("tok-2");
    w.until("a new round listens", |b| ops_count(b, "listen") == 3)
        .await;
    let ops = w.ops();
    let tail = after(&ops, "listen", 2);
    assert_eq!(
        tail.iter().position(|o| o == "sub:whoami"),
        Some(0),
        "the refused listen went straight to a new round: {ops:?}"
    );
    assert_eq!(w.count("sub:delivery_open"), 2);
}

// Decision (#1394, #1397): the listen-cap retry's backoff waits under `watch`, so a Stop (here `Session::end`) during it ends the stream at once: no further listen, the lease released, then session_end. A bare sleep there would hold the end for the whole backoff, 30 s here.
#[tokio::test]
async fn a_stop_during_the_listen_cap_backoff_ends_the_stream_at_once() {
    let credential = Renewing::new();
    let mut w = World::with_credential(Bus::new(&["a"]), slow_backoff, credential.clone()).await;
    let mut stream = w.s().deliveries();
    w.until("the lease listens", |b| ops_count(b, "listen") == 1)
        .await;
    // A port an earlier swap-backoff test in this binary used may have left its endpoint recorded: drop it, or the wait below ends at once.
    let endpoint = reqwest::Url::parse(&w.url).unwrap().to_string();
    crate::delivery::SWAP_BACKOFFS
        .lock()
        .unwrap()
        .retain(|e| e != &endpoint);
    refuse_listens(&w, 1, "MCP listen capacity reached");
    credential.rotate("tok-2");
    w.until("the reopen is refused", |b| ops_count(b, "listen") == 2)
        .await;
    // The Stop goes out once the backoff has begun: one sent while the refused listen is in flight ends the stream through that listen's `watch` instead.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !crate::delivery::SWAP_BACKOFFS
        .lock()
        .unwrap()
        .contains(&endpoint)
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the swap retry never began its backoff; ops: {:?}",
            w.ops()
        );
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let session = w.session.take().unwrap();
    tokio::time::timeout(Duration::from_secs(2), session.end())
        .await
        .expect("the stop ends the backoff within 2 s")
        .unwrap();
    assert_eq!(w.count("listen"), 2, "{:?}", w.ops());
    let tail = after(&w.ops(), "listen", 2);
    assert_eq!(tail, ["sub:delivery_release"], "{:?}", w.ops());
    assert_eq!(
        w.calls("sub:delivery_release")[0].lease.as_deref(),
        Some(format!("c{:042}", 1).as_str())
    );
    ended(&mut stream).await;
}
