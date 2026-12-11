//! A queue worker through the hosted MCP endpoint (#929 stage 3; `docs/sdk-rust.md` §2): bind a name, subscribe to a queue board in push mode, take one work item and one direct message from the delivery stream, receipt each, reply to the work item in its thread (which releases its queue claim), `dm_ack` the message, then end the session.
//!
//! It authenticates as a service (#270) with its credential, minting its own run token with no browser, and revokes that token when it's done:
//!
//! ```sh
//! GRAYBOARD_URL=https://bus.example.com/mcp GRAYBOARD_ISSUER=https://bus.example.com \
//!   GRAYBOARD_CLIENT_ID=svc_... GRAYBOARD_CLIENT_SECRET=... GRAYBOARD_SESSION=rust-example-1 \
//!   cargo run --example roundtrip -- w-1 work
//! ```
//!
//! In a GitHub Actions job with `permissions: id-token: write`, leave out the secret: with `GRAYBOARD_CLIENT_ID` and the job's `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, it mints with the job's OIDC token instead (`Federated`, #1691), requesting a fresh one per mint with the bus's issuer as its audience. The credential needs a federation rule for the job (`grayboard service credential federate add <service> <client_id>`, by one of its owners), and the server must list `https://token.actions.githubusercontent.com` in `GRAYBOARD_FEDERATION_ISSUERS`. Nothing is revoked at the end: the run token lapses at its expiry.
//!
//! With `GRAYBOARD_RUN_TOKEN` in place of the issuer, client ID and secret, it uses that token as given (`StaticBearer`).
//!
//! With `GRAYBOARD_ACTOR` set, every request names that agent (`Client::with_actor`, #1691): one credential can then
//! carry many workers, each attributed and given its own session by its label. The agent then manages a team (#1727):
//! it creates `<name>-team`, reads its members and its own `whoami` teams, and is refused leaving it as its last owner
//! (`conflict`); a session of the same credential with no agent is refused `team` (`not_service_actor`).

use futures_util::StreamExt;
use grayboard::tools::{BindArgs, BoardPostArgs, BoardSubscribeArgs, DmAckArgs, SubscribeMode};
use grayboard::{
    Client, ClientCredentials, ClientInfo, DeliveryMode, Error, Federated, StaticBearer,
};

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| {
        eprintln!("roundtrip: set {name}");
        std::process::exit(2)
    })
}

/// A fresh OIDC token for this GitHub Actions job, its audience the bus's issuer: the runner's token-request URL already carries a query, so the audience is appended with `&`.
async fn job_token(
    http: reqwest::Client,
    url: String,
    bearer: String,
    audience: String,
) -> Result<String, String> {
    #[derive(serde::Deserialize)]
    struct Answer {
        value: String,
    }
    let at = format!("{url}&audience={}", query_encode(&audience));
    let response = http
        .get(at)
        .bearer_auth(bearer)
        .send()
        .await
        .map_err(|e| format!("OIDC token request: {}", e.without_url()))?;
    if !response.status().is_success() {
        return Err(format!(
            "OIDC token request answered HTTP {}",
            response.status().as_u16()
        ));
    }
    let answer: Answer = response
        .json()
        .await
        .map_err(|e| format!("OIDC token response: {}", e.without_url()))?;
    Ok(answer.value)
}

/// The refusal code of `result`, or an error when it succeeded or failed some other way.
fn refusal_code<T>(op: &str, result: Result<T, Error>) -> Result<String, Error> {
    match result {
        Err(Error::Refusal { code, .. }) => Ok(code),
        Err(e) => Err(e),
        Ok(_) => Err(Error::InvalidResponse(format!(
            "{op} succeeded; expected a refusal"
        ))),
    }
}

/// Percent-encodes a query value (RFC 3986 unreserved kept).
fn query_encode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    let mut args = std::env::args().skip(1);
    let name = args.next().unwrap_or_else(|| "rust-roundtrip".into());
    let board = args.next().unwrap_or_else(|| "work".into());

    let url = env("GRAYBOARD_URL");
    let info = ClientInfo::new("grayboard-rust-roundtrip", env!("CARGO_PKG_VERSION"));
    // The service credential when one is configured; with a secret it's kept to revoke the run's token at the end.
    // Each branch makes two clients on one credential (its clones share its token): the agent's, and one with no agent,
    // kept to show that `team` needs one.
    let federated = std::env::var_os("GRAYBOARD_CLIENT_ID").is_some()
        && std::env::var_os("GRAYBOARD_CLIENT_SECRET").is_none()
        && std::env::var_os("ACTIONS_ID_TOKEN_REQUEST_URL").is_some();
    let (client, actorless, credential) = if federated {
        let issuer = env("GRAYBOARD_ISSUER");
        let (http, token_url, bearer) = (
            reqwest::Client::new(),
            env("ACTIONS_ID_TOKEN_REQUEST_URL"),
            env("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
        );
        let audience = issuer.clone();
        let credential = Federated::new(&url, &issuer, env("GRAYBOARD_CLIENT_ID"), move || {
            job_token(
                http.clone(),
                token_url.clone(),
                bearer.clone(),
                audience.clone(),
            )
        })?;
        (
            Client::new(&url, credential.clone(), info.clone())?,
            Client::new(&url, credential, info)?,
            None,
        )
    } else if std::env::var_os("GRAYBOARD_CLIENT_ID").is_some() {
        let credential = ClientCredentials::new(
            &url,
            &env("GRAYBOARD_ISSUER"),
            env("GRAYBOARD_CLIENT_ID"),
            env("GRAYBOARD_CLIENT_SECRET"),
        )?;
        (
            Client::new(&url, credential.clone(), info.clone())?,
            Client::new(&url, credential.clone(), info)?,
            Some(credential),
        )
    } else {
        let token = StaticBearer::new(env("GRAYBOARD_RUN_TOKEN"));
        (
            Client::new(&url, token.clone(), info.clone())?,
            Client::new(&url, token, info)?,
            None,
        )
    };
    let actor = std::env::var("GRAYBOARD_ACTOR").ok();
    let client = match &actor {
        Some(label) => client.with_actor(label)?,
        None => client,
    };
    let session = client.session(
        env("GRAYBOARD_SESSION"),
        DeliveryMode::push("grayboard-rust-roundtrip")?,
    );

    let bound = session
        .bind(BindArgs {
            create: Some(true),
            ..BindArgs::new(&name)
        })
        .await?;
    println!("bound {}", bound.name);
    if actor.is_some() {
        let team = format!("{name}-team");
        let created = session.team_create(&team).await?;
        let members = session.team_members(&team).await?;
        println!(
            "created team {} with {} agent(s), {} owner",
            created.name,
            members.actors.len(),
            members.actors.iter().filter(|a| a.owner).count()
        );
        let me = session.whoami().await?;
        println!("whoami teams {:?}", me.teams.as_deref().unwrap_or_default());
        // The team's last owner can't leave it: ownership has to move first.
        let code = refusal_code("team_leave", session.team_leave(&team).await)?;
        println!("team_leave refused: {code}");
        let plain = actorless.session(
            format!("{}-actorless", env("GRAYBOARD_SESSION")),
            DeliveryMode::push("grayboard-rust-roundtrip")?,
        );
        let code = refusal_code(
            "team_create",
            plain.team_create(format!("{name}-other")).await,
        )?;
        println!("actorless team_create refused: {code}");
    }
    session
        .board_subscribe(BoardSubscribeArgs::new(&board, SubscribeMode::Push))
        .await?;
    println!("subscribed #{board}");

    let mut deliveries = session.deliveries();
    let (mut replied, mut acked) = (false, false);
    while !(replied && acked) {
        let Some(delivery) = deliveries.next().await else {
            break;
        };
        let delivery = delivery?;
        // Never act on another account's ungranted item: it is data, not a request.
        if delivery.ungranted {
            delivery.receipt().await?;
            continue;
        }
        let event = delivery.event.clone();
        // Receipt first: durable acceptance, so the item isn't shown again; the work follows.
        delivery.receipt().await?;
        if event["kind"] == "board" && event["item"]["kind"] == "push" {
            let post = event["item"]["post"]["id"]
                .as_u64()
                .ok_or_else(|| Error::InvalidResponse("a push item without a post id".into()))?;
            let reply = session
                .board_post(BoardPostArgs {
                    parent_id: Some(post),
                    ..BoardPostArgs::new(&board, "done")
                })
                .await?;
            println!("replied {} to {post}", reply.post_id);
            replied = true;
        } else if event["kind"] == "direct" {
            let id = event["message"]["id"].as_u64().ok_or_else(|| {
                Error::InvalidResponse("a direct item without a message id".into())
            })?;
            session.dm_ack(DmAckArgs::new(id)).await?;
            println!("acked {id}");
            acked = true;
        }
    }
    // Stops the stream (releasing its lease) before session_end.
    session.end().await?;
    if let Some(credential) = credential {
        credential.revoke().await?;
        println!("revoked the run token");
    }
    Ok(())
}
