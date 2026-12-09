mod a2a_api;
mod conversation;
mod data;
mod friends;
mod http;
mod store;

use anyhow::{Context, Result, ensure};
use axum_server::tls_rustls::RustlsConfig;
use rusqlite::params;
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, BufRead, Read},
    net::{IpAddr, SocketAddr, TcpListener},
    path::PathBuf,
    time::Duration,
};
use store::{db, home, init, secret};

fn main() {
    if let Err(e) = run() {
        eprintln!("{e:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let op = args
        .next()
        .context("pigeon serve ADDRESS [--keep] | stop | snapshot | <owner-action>")?;
    let mut conn = db()?;
    init(&mut conn)?;
    if op == "control" {
        for line in io::stdin().lock().lines() {
            let req: Value = serde_json::from_str(&line?)?;
            let response = match store::admin(&mut conn, store::field(&req, "op")?, &req["data"]) {
                Ok(result) => json!({"result":result}),
                Err(e) => json!({"error":e.to_string()}),
            };
            println!("{}", response);
        }
        return Ok(());
    }
    if op == "serve" || op == "share" {
        crate::a2a_api::public_origin()?;
        let addr = args.next().context("missing IP:port")?.parse()?;
        let options: Vec<_> = args.collect();
        return tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()?
            .block_on(async {
                if op == "share" {
                    share(
                        addr,
                        options.first().context("missing service instance")?,
                        options.iter().any(|s| s == "--http"),
                        options.iter().any(|s| s == "--restore"),
                    )
                    .await
                } else {
                    let resume = options
                        .iter()
                        .position(|s| s == "--resume")
                        .map(|i| options.get(i + 1).context("missing receiving session"))
                        .transpose()?;
                    serve(
                        addr,
                        options.iter().any(|s| s == "--keep"),
                        resume.map(String::as_str),
                    )
                    .await
                }
            });
    }
    if op == "answer" {
        let id = args.next().context("missing request id")?;
        let attempt = args.next().context("missing attempt")?;
        let answer = args.next().context("missing answer")?;
        ensure!(!answer.trim().is_empty(), "empty answer");
        println!(
            "{}",
            store::admin(
                &mut conn,
                "finish",
                &json!({ "id":id,"attempt":attempt,"answer":answer })
            )?
        );
        return Ok(());
    }
    let mut payload = String::new();
    if op != "stop" && op != "snapshot" {
        io::stdin().read_to_string(&mut payload)?;
    }
    let input = if payload.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&payload)?
    };
    println!("{}", store::admin(&mut conn, &op, &input)?);
    Ok(())
}

fn bind_local(addr: SocketAddr) -> Result<TcpListener> {
    let local = match addr.ip() {
        IpAddr::V4(ip) => {
            ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || (ip.octets()[0] == 100 && ip.octets()[1] & 192 == 64)
        }
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
    };
    ensure!(local, "请选择本机的内网或回环 IP");
    let listener = TcpListener::bind(addr).with_context(|| format!("无法监听 {addr}"))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

async fn endpoint(addr: SocketAddr) -> Result<(TcpListener, RustlsConfig, PathBuf, String)> {
    let listener = bind_local(addr)?;
    let _ = rustls::crypto::ring::default_provider().install_default();
    let tls_dir = home().join(addr.ip().to_string());
    fs::create_dir_all(&tls_dir)?;
    let (cert, key) = match (
        std::env::var_os("PIGEON_CERT"),
        std::env::var_os("PIGEON_KEY"),
    ) {
        (Some(c), Some(k)) => (c.into(), k.into()),
        (None, None) => {
            let cert = tls_dir.join("cert.pem");
            let key = tls_dir.join("key.pem");
            if !cert.exists() {
                let pair = rcgen::generate_simple_self_signed(vec![
                    addr.ip().to_string(),
                    "localhost".into(),
                ])?;
                fs::write(&key, pair.signing_key.serialize_pem())?;
                fs::write(&cert, pair.cert.pem())?;
            }
            (cert, key)
        }
        _ => anyhow::bail!("PIGEON_CERT 与 PIGEON_KEY 应配对设置"),
    };
    let tls = RustlsConfig::from_pem_file(&cert, &key).await?;
    let origin = format!("https://{}", listener.local_addr()?);
    Ok((listener, tls, cert, origin))
}

// An additional interface serves the same inbox while this particular primary listener is alive.
async fn share(addr: SocketAddr, instance: &str, plain: bool, restore: bool) -> Result<()> {
    let primary: String = db()?.query_row(
        "SELECT value FROM runtime WHERE key='origin'
         AND EXISTS(SELECT 1 FROM runtime WHERE key='instance' AND value=?)
         AND EXISTS(SELECT 1 FROM runtime WHERE key='alive' AND CAST(value AS INTEGER)>unixepoch()-6)",
        [instance], |r| r.get(0)
    ).context("收件服务已停止或已重新启动")?;
    let main: SocketAddr = primary.trim_start_matches("https://").parse()?;
    let port = if plain {
        main.port().checked_add(1).unwrap_or(u16::MAX - 1)
    } else {
        main.port()
    };
    ensure!(addr.port() == port && addr != main, "共享端口应使用 {port}");
    let (listener, tls, cert, origin) = if plain {
        (bind_local(addr)?, None, None, format!("http://{addr}"))
    } else {
        let (socket, tls, cert, origin) = endpoint(addr).await?;
        (socket, Some(tls), Some(cert), origin)
    };
    let address_key = store::share_key(addr.ip(), plain);
    let key = format!("bind:{address_key}");
    let lease = secret();
    {
        let mut conn = db()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if restore {
            ensure!(
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM runtime WHERE key=?)",
                    [format!("want:{address_key}")],
                    |r| r.get::<_, bool>(0)
                )?,
                "Sharing was stopped"
            );
        }
        ensure!(tx.execute(
            "INSERT OR REPLACE INTO runtime SELECT ?1,json_object('instance',?2,'lease',?3,'origin',?4,'cert',?5,'alive',unixepoch(),'pid',?6)
             WHERE EXISTS(SELECT 1 FROM runtime WHERE key='instance' AND value=?2)",
            params![key, instance, lease, origin, cert.as_ref().map(|path| path.to_string_lossy()), std::process::id()]
        )? == 1, "收件服务已重新启动");
        tx.execute(
            "INSERT OR REPLACE INTO runtime VALUES(?,?)",
            params![format!("want:{address_key}"), address_key],
        )?;
        tx.commit()?;
    }
    println!("{}", json!({"origin":origin,"cert":cert}));
    let app = http::router(origin).into_make_service_with_connect_info::<SocketAddr>();
    let server = async move {
        match tls {
            Some(config) => {
                axum_server::from_tcp_rustls(listener, config)?
                    .serve(app)
                    .await
            }
            None => axum_server::from_tcp(listener)?.serve(app).await,
        }
    };
    let result: Result<()> = tokio::select! {
        res=server=>res.map_err(Into::into),
        _=tokio::signal::ctrl_c()=>Ok(()),
        res=async {
            let mut primary_heartbeat = Heartbeat::default();
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let conn = db()?;
                let beat = conn.query_row("SELECT CAST(value AS INTEGER) FROM runtime WHERE key='alive'", [], |r| r.get(0))?;
                if primary_heartbeat.expired(beat, 6) { break; }
                let active = conn.execute("UPDATE runtime SET value=json_set(value,'$.alive',unixepoch())
                    WHERE key=? AND json_extract(value,'$.lease')=?
                    AND EXISTS(SELECT 1 FROM runtime WHERE key='instance' AND value=?)",
                    params![key, lease, instance])?;
                if active == 0 { break; }
            }
            Ok(())
        }=>res,
    };
    db()?.execute(
        "DELETE FROM runtime WHERE key=? AND json_extract(value,'$.lease')=?",
        params![key, lease],
    )?;
    result
}

// Count one missed observation per awake timer tick. Wall time can jump by hours on wake.
#[derive(Default)]
struct Heartbeat {
    last: Option<i64>,
    missed: u32,
}

impl Heartbeat {
    fn expired(&mut self, beat: i64, limit: u32) -> bool {
        if self.last.replace(beat) == Some(beat) {
            self.missed += 1;
        } else {
            self.missed = 0;
        }
        self.missed >= limit
    }
}

async fn serve(addr: SocketAddr, keep: bool, resume: Option<&str>) -> Result<()> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(home().join("listener.lock"))?;
    lock.try_lock().context("信箱服务已经运行")?;
    let (listener, tls, cert, origin) = endpoint(addr).await?;
    let instance = secret();
    {
        let mut conn = db()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if let Some(session) = resume {
            ensure!(
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM runtime WHERE key='receiveSession' AND value=?)",
                    [session],
                    |r| r.get::<_, bool>(0)
                )?,
                "Receiving was stopped or replaced"
            );
        }
        for (k, v) in [
            ("instance", instance.clone()),
            ("receiverPid", std::process::id().to_string()),
            ("receiveSession", resume.unwrap_or(&instance).to_owned()),
            ("origin", origin.clone()),
            ("keep", keep.to_string()),
            ("cert", cert.display().to_string()),
        ] {
            tx.execute("INSERT OR REPLACE INTO runtime VALUES(?,?)", params![k, v])?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO runtime VALUES('alive',unixepoch()),('worker',unixepoch())",
            [],
        )?;
        tx.commit()?;
    }
    println!("{}", json!({"origin":origin,"cert":cert}));
    let server = axum_server::from_tcp_rustls(listener, tls)?
        .serve(http::router(origin).into_make_service_with_connect_info::<SocketAddr>());
    let result: Result<&str> = tokio::select! {
        res=server=>res.map(|_| "listener closed").map_err(Into::into),
        _=tokio::signal::ctrl_c()=>Ok("interrupt"),
        res=async {
            let mut worker_heartbeat = Heartbeat::default();
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let conn=db()?;
                if conn.execute("UPDATE runtime SET value=unixepoch() WHERE key='alive'
                    AND EXISTS(SELECT 1 FROM runtime WHERE key='instance' AND value=?)", [&instance])? == 0 {
                    return Ok("receiving stopped");
                }
                if !keep {
                    let beat = conn.query_row("SELECT CAST(value AS INTEGER) FROM runtime WHERE key='worker'", [], |r| r.get(0))?;
                    if worker_heartbeat.expired(beat, 20) {
                        return Ok("worker heartbeat lost");
                    }
                }
            }
        }=>res,
    };
    let mut conn = db()?;
    let tx = conn.transaction()?;
    let reason = result
        .as_ref()
        .map_or_else(|e| e.to_string(), |reason| reason.to_string());
    tx.execute("INSERT OR REPLACE INTO runtime VALUES('lastReceiverExit',json_object('at',unixepoch(),'reason',?))", [reason])?;
    tx.execute(
        "DELETE FROM runtime WHERE key='instance' AND value=?",
        [instance],
    )?;
    tx.commit()?;
    result.map(|_| ())
}
