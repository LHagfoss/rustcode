//! `rc machines`: the other computers this one is paired with.
//!
//! Pairing is either a connect code (`code` there, `connect <code>` here: no
//! accept step), or ask-to-connect: this end asks, the person at the other
//! machine accepts and reads an eight-digit code off it, this end types it.
//! The token that comes back goes in the operating system credential store
//! and the machine goes into `machines.json`; see the `rustcode-client` crate.

use crate::cli::{MachineCommands, RouteCommands};
use anyhow::{Context, Result, bail, ensure};
use rustcode::remote_gateway::address::{
    ConnectionPath, ConnectionRoute, OverlayProvider as GatewayProvider,
};
use rustcode_client::machine::{APPROVAL_TIMEOUT, normalize_code, platform};
use rustcode_client::{
    ClientKind, Connector, DiscoveredMachine, Machine, MachineRegistry, PAIRING_CODE_DIGITS, Route,
    RouteFailure, RouteKind, Session, SshConfigHost, TokenStore, browse_async,
};
use std::io::{BufRead, Read, Write};
use std::time::Duration;

/// Longest code input read from standard input: eight digits plus the
/// separators and stray whitespace a paste carries. Anything longer is not a
/// code, and reading it all would be reading whatever the pipe holds.
const MAX_CODE_INPUT_BYTES: u64 = 64;

/// One saved machine and what asking it right now said.
struct Row {
    machine: Machine,
    route: String,
    /// The network the connection runs over and whether it is encrypted,
    /// classified as the gateway does (#3701). Only a connected machine has one.
    network: Option<ConnectionRoute>,
    state: State,
    /// What to check when one kind of route answers and another does not,
    /// e.g. a NetBird address that is blocked while the LAN works.
    hint: Option<String>,
    threads: Option<Vec<String>>,
}

#[derive(Clone, PartialEq, Eq)]
enum State {
    Connected,
    /// The machine did not answer on any route.
    Offline(String),
    /// It answered but refused the token: pair again.
    NeedsPairing(String),
    NoToken,
}

impl State {
    fn label(&self) -> String {
        match self {
            Self::Connected => "connected".to_owned(),
            Self::Offline(_) => "offline".to_owned(),
            Self::NeedsPairing(_) => "pairing expired".to_owned(),
            Self::NoToken => "not paired".to_owned(),
        }
    }

    fn detail(&self) -> Option<&str> {
        match self {
            Self::Offline(reason) | Self::NeedsPairing(reason) => Some(reason),
            _ => None,
        }
    }
}

pub async fn run(command: &MachineCommands) -> Result<()> {
    let config_dir = rustcode_client::config::config_dir()?;
    match command {
        MachineCommands::List { threads, json } => list(&config_dir, *threads, *json).await,
        MachineCommands::Stats { machine, json } => {
            crate::machine_stats_command::run(&config_dir, machine.as_deref(), *json).await
        }
        MachineCommands::Add {
            address,
            name,
            code,
            discover,
            discover_secs,
        } => {
            add(
                &config_dir,
                address.as_deref(),
                name.clone(),
                code.clone(),
                *discover,
                Duration::from_secs(*discover_secs),
            )
            .await
        }
        MachineCommands::Code { link, json, cancel } => {
            create_code(&config_dir, *link, *json, *cancel).await
        }
        MachineCommands::Connect {
            code,
            address,
            name,
        } => connect_code(&config_dir, code, address.as_deref(), name.clone()).await,
        MachineCommands::AddSsh {
            target,
            port,
            identity,
            name,
            yes,
            no_install,
            mutual,
            one_way,
            json,
        } => {
            let chosen = match target {
                Some(target) => target.clone(),
                None => match pick_ssh_config_host(&config_dir)? {
                    Some(chosen) => chosen,
                    None => bail!(
                        "give a target: `rc machines add-ssh user@host` or an alias from \
                         ~/.ssh/config (`rc machines hosts` lists them)"
                    ),
                },
            };
            let target = rustcode_client::ssh::SshTarget::parse(&chosen, *port, identity.clone())?;
            add_ssh(
                &config_dir,
                &target,
                name.clone(),
                if *yes {
                    InstallChoice::Yes
                } else if *no_install {
                    InstallChoice::No
                } else {
                    InstallChoice::Ask
                },
                access_choice(*mutual, *one_way),
                *json,
            )
            .await
        }
        MachineCommands::RevokeEverywhere { machine } => {
            crate::machines_revoke::revoke_everywhere(&config_dir, machine).await
        }
        MachineCommands::Remove { machine, local } => remove(&config_dir, machine, *local).await,
        MachineCommands::Discover { secs, json } => {
            discover(Duration::from_secs(*secs), *json).await
        }
        MachineCommands::Hosts { json } => hosts(&config_dir, *json),
        MachineCommands::Route { command } => routes(&config_dir, command),
        MachineCommands::Hub { command } => crate::hub_command::run(&config_dir, command).await,
        MachineCommands::Relay { command } => crate::relay_command::run(&config_dir, command),
    }
}

/// Every address the machine answers on, joined: `list` prints one line per
/// machine, and the state says which one the connection came from.
fn route_list(machine: &Machine) -> String {
    machine
        .routes
        .iter()
        .map(|route| route.address.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

async fn list(config_dir: &std::path::Path, threads: bool, json: bool) -> Result<()> {
    let registry = MachineRegistry::load(config_dir)?;
    if registry.is_empty() {
        if json {
            println!("[]");
        } else {
            println!(
                "No machines saved. Add one with `rc machines add <address>`, or \
                 `rc machines discover` to find them on this network."
            );
        }
        return Ok(());
    }
    let tokens = TokenStore::open(config_dir)?;
    let connector = Connector::new(config_dir, ClientKind::Desktop)?
        .with_timeouts(Duration::from_secs(3), Duration::from_secs(5));
    let mut rows = Vec::new();
    let mut learned: Vec<(String, Vec<Route>)> = Vec::new();
    let mut platforms: Vec<(String, String)> = Vec::new();
    let local = rustcode_client::local_addresses();
    for machine in registry.ordered() {
        let mut row = Row {
            machine: machine.clone(),
            route: route_list(machine),
            network: None,
            state: State::NoToken,
            hint: None,
            threads: None,
        };
        if tokens.get(&machine.host_id)?.is_none() {
            rows.push(row);
            continue;
        }
        match connector.connect_raced(machine, &tokens).await {
            Ok(connected) => {
                row.route = connected.route.address.clone();
                row.network = Some(connection_route(
                    &connected.route,
                    connected.session.welcome().tls_fingerprint.is_some(),
                ));
                row.state = State::Connected;
                if !connected.learned.is_empty() {
                    learned.push((machine.host_id.clone(), connected.learned.clone()));
                }
                if let Some(platform) = connected.session.welcome().platform.clone() {
                    row.machine.platform = platform.clone();
                    platforms.push((machine.host_id.clone(), platform));
                }
                let probe = connector
                    .probe_overlay_routes(machine, &connected.route)
                    .await;
                row.hint = hint(machine, &connected.route, connected.failed, probe, &local);
                if threads {
                    row.threads = Some(match read_threads(connected.session).await {
                        Ok(titles) => titles,
                        Err(error) => vec![format!("could not read threads: {error:#}")],
                    });
                }
            }
            Err(error) => {
                let needs_pairing = error
                    .downcast_ref::<rustcode_client::Unreachable>()
                    .is_some_and(rustcode_client::Unreachable::needs_new_pairing);
                let text = format!("{error:#}");
                row.state = if needs_pairing {
                    State::NeedsPairing(text)
                } else {
                    State::Offline(text)
                };
            }
        }
        rows.push(row);
    }
    if (!learned.is_empty() || !platforms.is_empty())
        && let Ok(mut registry) = MachineRegistry::load(config_dir)
    {
        for (host_id, routes) in learned {
            let _ = registry.learn_routes(&host_id, &routes);
        }
        for (host_id, platform) in platforms {
            let _ = registry.set_platform(&host_id, Some(&platform));
        }
    }
    if json {
        print_json(&rows);
    } else {
        print_rows(&rows);
    }
    Ok(())
}

async fn read_threads(session: Session) -> Result<Vec<String>> {
    let mut channel = session.acp().await?;
    rustcode_client::machine::thread_titles(&mut channel).await
}

/// The hint for a connected machine, from both the race's own failures and
/// the overlay probe's: a LAN win has no overlay failure yet, and an overlay
/// win keeps the LAN failure that explains why it is not on the local network.
///
/// `local` is this computer's own addresses: a route on an overlay without an
/// interface here can never answer, and a VPN route that is not needed while
/// another VPN route answers says nothing (#3421).
fn hint(
    machine: &Machine,
    route: &Route,
    in_race: Vec<RouteFailure>,
    probe: Vec<RouteFailure>,
    local: &[std::net::IpAddr],
) -> Option<String> {
    let mut failures = in_race;
    failures.extend(probe);
    rustcode_client::RouteReport {
        routes: &machine.routes,
        in_use: route,
        failures: &failures,
        local,
    }
    .hint()
}

fn print_rows(rows: &[Row]) {
    let mut table = vec![vec![
        "NAME".to_owned(),
        "PLATFORM".to_owned(),
        "ROUTE".to_owned(),
        "NETWORK".to_owned(),
        "STATE".to_owned(),
    ]];
    for row in rows {
        table.push(vec![
            row.machine.name.clone(),
            row.machine.platform.clone(),
            if row.route.is_empty() {
                "—".to_owned()
            } else {
                row.route.clone()
            },
            network_label(row.network.as_ref()),
            row.state.label(),
        ]);
    }
    println!("{}", columns(&table));
    for row in rows {
        for line in machine_lines(row) {
            println!("  {line}");
        }
    }
}

/// A route this computer dialled as the gateway describes a connection it
/// accepted (#3701), so both ends use the same words and the same rule: only
/// a tunnel encrypts (a VPN, or TLS to a public tunnel's edge), or the
/// machine's own TLS when the connection was pinned to its certificate
/// (`pinned`). A client cannot see the interface it used, so the kind of
/// address it dialled stands in; a public or unknown address is `other`.
fn connection_route(route: &Route, pinned: bool) -> ConnectionRoute {
    let loopback = route.address.parse::<std::net::SocketAddr>().map_or_else(
        |_| {
            rustcode_client::transport::host_part(&route.address)
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
        },
        |address| address.ip().is_loopback(),
    );
    let (path, provider) = match route.kind {
        _ if loopback => (ConnectionPath::Loopback, None),
        RouteKind::Lan => (ConnectionPath::Lan, None),
        RouteKind::Vpn | RouteKind::Tailscale => (
            ConnectionPath::Overlay,
            route.provider.map(|provider| match provider {
                rustcode_client::OverlayProvider::Netbird => GatewayProvider::Netbird,
                rustcode_client::OverlayProvider::Tailscale => GatewayProvider::Tailscale,
                rustcode_client::OverlayProvider::Zerotier => GatewayProvider::Zerotier,
            }),
        ),
        RouteKind::Public if route.is_tls() => (ConnectionPath::Tunnel, None),
        RouteKind::Public => (ConnectionPath::Other, None),
        RouteKind::Ssh => (ConnectionPath::Loopback, None),
        RouteKind::Relay => (ConnectionPath::Relay, None),
    };
    let mut connection = ConnectionRoute {
        path,
        provider,
        local_address: route.address.clone(),
        encrypted: matches!(path, ConnectionPath::Overlay | ConnectionPath::Tunnel)
            || route.kind == RouteKind::Ssh,
        tls: false,
    };
    if pinned {
        connection.set_tls();
    }
    connection
}

/// The network a connected machine is on and whether it is encrypted, in the
/// words `rc remote status` uses: `LAN (not encrypted)`,
/// `NetBird (encrypted by the tunnel)`. A machine that is not connected is on
/// no network.
fn network_label(network: Option<&ConnectionRoute>) -> String {
    network.map_or_else(|| "—".to_owned(), ConnectionRoute::label)
}

/// What is printed under the table for one machine: what happened to it, the
/// hint about a route of another kind, then its threads. The hint comes before
/// the threads so that `--threads` never prints it in the middle of a machine's
/// thread list (#3421).
fn machine_lines(row: &Row) -> Vec<String> {
    let mut lines: Vec<String> = row.state.detail().map(str::to_owned).into_iter().collect();
    lines.extend(row.hint.clone());
    lines.extend(row.threads.iter().flatten().cloned());
    lines
}

fn print_json(rows: &[Row]) {
    let machines: Vec<serde_json::Value> = rows
        .iter()
        .map(|row| {
            serde_json::json!({
                "name": row.machine.name,
                "host_id": row.machine.host_id,
                "platform": row.machine.platform,
                "device_id": row.machine.device_id,
                "route": row.route,
                "network": row.network.as_ref().map(|network| serde_json::json!({
                    "path": network.path,
                    "provider": network.provider,
                    "encrypted": network.encrypted,
                    "label": network.label(),
                })),
                "routes": row.machine.routes.iter().map(|route| serde_json::json!({
                    "kind": route.kind.as_str(),
                    "address": route.address,
                })).collect::<Vec<_>>(),
                "state": row.state.label(),
                "detail": row.state.detail(),
                "hint": row.hint,
                "added_at": row.machine.added_at,
                "last_connected_at": row.machine.last_connected_at,
                "threads": row.threads,
            })
        })
        .collect();
    println!(
        "{}",
        serde_json::to_string_pretty(&machines).unwrap_or_default()
    );
}

/// Rows of cells as a plain table: two spaces between columns, the last one
/// unpadded so a terminal line has no trailing spaces.
fn columns(rows: &[Vec<String>]) -> String {
    let width = |index: usize| {
        rows.iter()
            .filter_map(|row| row.get(index))
            .map(|cell| cell.chars().count())
            .max()
            .unwrap_or(0)
    };
    let last = rows.iter().map(Vec::len).max().unwrap_or(1);
    let widths: Vec<usize> = (0..last).map(width).collect();
    rows.iter()
        .map(|row| {
            let mut line = String::new();
            for (index, cell) in row.iter().enumerate() {
                if index + 1 == row.len() {
                    line.push_str(cell);
                } else {
                    line.push_str(&format!("{cell:<width$}  ", width = widths[index]));
                }
            }
            line.trim_end().to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

async fn add(
    config_dir: &std::path::Path,
    address: Option<&str>,
    name: Option<String>,
    code: Option<String>,
    from_discovery: bool,
    discover_for: Duration,
) -> Result<()> {
    if let Some(given) = address
        && code.is_none()
        && rustcode_client::connect_code::looks_like_code(given)
    {
        return connect_code(config_dir, given, None, name).await;
    }
    let address = match (address, from_discovery) {
        (Some(address), false) => address.to_owned(),
        (None, true) => pick_discovered(discover_for).await?,
        (Some(_), true) => unreachable!("clap refuses --discover with an address"),
        (None, false) => {
            bail!("name a machine address (`rc machines add <address>`) or pass --discover")
        }
    };
    let (connector, tokens) = open_store_before_pairing(config_dir).await?;
    let given = code
        .map(|code| parse_code(&code, PAIRING_CODE_DIGITS))
        .transpose()?;
    let label = name.clone().unwrap_or_else(|| address.clone());
    let ask = connector
        .ask(&address)
        .await
        .with_context(|| format!("could not ask {address} to connect"))?;
    println!(
        "Waiting for {label} to accept… (deny it on that machine to stop, or wait two minutes)"
    );
    let Some(approved) = ask.wait(APPROVAL_TIMEOUT).await? else {
        bail!("{label} did not answer the connection request; ask again");
    };
    let digits = approved.code_length();
    let code = match given {
        Some(code) if code.len() == digits as usize => code,
        Some(code) => parse_code(&code, digits)?,
        None => read_code(digits)?,
    };
    let paired = approved
        .pair(&code)
        .await
        .context("the code was not accepted; ask again and read the new code")?;
    let welcome = paired.session.welcome().clone();
    let machine = rustcode_client::machine_from_pairing(&welcome, Route::new(address), name);
    rustcode_client::tokens::set_bounded(
        std::sync::Arc::clone(&tokens),
        machine.host_id.clone(),
        paired.secret.clone(),
        rustcode_client::tokens::STORE_TIMEOUT,
    )
    .await
    .context("the machine is paired but its token could not be stored")?;
    let mut registry = MachineRegistry::load(config_dir)?;
    if let Err(error) = registry.insert(machine.clone()) {
        let _ = tokens.remove(&machine.host_id);
        return Err(error).context("the machine is paired but could not be saved");
    }
    registry.mark_connected(
        &machine.host_id,
        &machine.routes[0].address,
        chrono::Utc::now(),
    )?;
    println!(
        "Paired with {} ({}). Saved as \"{}\"; `rc machines list` shows it.",
        welcome.machine_name(),
        machine.host_id,
        machine.name
    );
    Ok(())
}

/// Create a connect code on this computer, switching remote access on as
/// `rc remote pair` does, and print it.
async fn create_code(
    config_dir: &std::path::Path,
    link_only: bool,
    json: bool,
    cancel: bool,
) -> Result<()> {
    let lifecycle = rustcode::remote_gateway::lifecycle::RemoteLifecycle::new(config_dir);
    if cancel {
        let was_open = lifecycle.cancel_machine_offer().await?;
        println!(
            "{}",
            if was_open {
                "The connect code was withdrawn."
            } else {
                "No connect code was open."
            }
        );
        return Ok(());
    }
    rustcode::remote_gateway::service::enable_for_host()
        .await
        .context("could not start remote access on this computer")?;
    let offer = lifecycle.machine_offer().await?;
    if link_only {
        println!("{}", offer.link.expose());
        return Ok(());
    }
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "code": offer.code.expose(),
                "link": offer.link.expose(),
                "address": offer.address,
                "address_in_code": offer.address_in_code,
                "gateway_id": offer.gateway_id,
                "host_name": offer.host_name,
                "routes": offer.routes,
                "expires_in_secs": offer.expires_in_secs,
                "loopback_only": offer.loopback_only,
            }))?
        );
        return Ok(());
    }
    print!("{}", code_text(&offer));
    Ok(())
}

/// What `rc machines code` prints for a person.
fn code_text(offer: &rustcode::remote_gateway::control::MachineOfferDetails) -> String {
    let minutes = offer.expires_in_secs.div_ceil(60);
    let mut text = format!(
        "Connect code{}: {}\n\n",
        offer
            .host_name
            .as_deref()
            .map(|name| format!(" for {name}"))
            .unwrap_or_default(),
        offer.code.expose()
    );
    text.push_str(&format!(
        "Works once, for {minutes} minutes. Anyone who has it can see and run all threads on this computer.\n"
    ));
    if offer.loopback_only {
        text.push_str(
            "Remote access listens on this computer only, so no other computer can use it; set `remote.bind` and restart the gateway.\n",
        );
    }
    if offer.address_in_code {
        text.push_str(&format!(
            "\nOn the other computer:\n  rc machines connect {}\n",
            offer.code.expose()
        ));
    } else {
        text.push_str(&format!(
            "\nThe code carries no address. On the other computer:\n  rc machines connect {} --address {}\n",
            offer.code.expose(),
            offer.address
        ));
    }
    text.push_str(&format!(
        "\nOr paste the link, which carries every address this computer answers on:\n  {}\n",
        offer.link.expose()
    ));
    text.push_str("\nWithdraw it with `rc machines code --cancel`.\n");
    text
}

/// The credential store, then the connector every pairing path dials with
/// (#3325): a store that cannot answer stops pairing before the other machine
/// is asked, instead of after it has handed out a token nobody can keep.
async fn open_store_before_pairing(
    config_dir: &std::path::Path,
) -> Result<(
    Connector,
    std::sync::Arc<rustcode_client::tokens::TokenStore>,
)> {
    store_before_connector(
        rustcode_client::tokens::open_bounded(config_dir, rustcode_client::tokens::STORE_TIMEOUT),
        || Connector::new(config_dir, ClientKind::Desktop),
    )
    .await
}

/// [`open_store_before_pairing`] with the store and the connector given, so a
/// test can stand in for both.
async fn store_before_connector<S, C>(
    store: impl std::future::Future<Output = Result<S>>,
    connector: impl FnOnce() -> Result<C>,
) -> Result<(C, std::sync::Arc<S>)> {
    let store = std::sync::Arc::new(store.await?);
    Ok((connector()?, store))
}

/// Pair with a connect code created on another computer, and save it.
async fn connect_code(
    config_dir: &std::path::Path,
    code: &str,
    address: Option<&str>,
    name: Option<String>,
) -> Result<()> {
    let code = rustcode_client::connect_code::parse(code)?;
    let (connector, tokens) = open_store_before_pairing(config_dir).await?;
    let (paired, route) = connector.pair_with_code(&code, address).await?;
    let machine = save_code_pairing(config_dir, &tokens, &paired, route, name).await?;
    println!(
        "Paired with {} ({}). Saved as \"{}\"; `rc machines list` shows it.",
        paired.session.welcome().machine_name(),
        machine.host_id,
        machine.name
    );
    Ok(())
}

/// Keep what a connect code handed out: the token, then the machine.
async fn save_code_pairing(
    config_dir: &std::path::Path,
    tokens: &std::sync::Arc<TokenStore>,
    paired: &rustcode_client::Paired,
    route: Route,
    name: Option<String>,
) -> Result<Machine> {
    let welcome = paired.session.welcome().clone();
    let mut machine = rustcode_client::machine_from_pairing(&welcome, route, name);
    machine.describes = true;
    rustcode_client::tokens::set_bounded(
        std::sync::Arc::clone(tokens),
        machine.host_id.clone(),
        paired.secret.clone(),
        rustcode_client::tokens::STORE_TIMEOUT,
    )
    .await
    .context("the machine is paired but its token could not be stored")?;
    let mut registry = MachineRegistry::load(config_dir)?;
    if let Err(error) = registry.insert(machine.clone()) {
        let _ = tokens.remove(&machine.host_id);
        return Err(error).context("the machine is paired but could not be saved");
    }
    registry.mark_connected(
        &machine.host_id,
        &machine.routes[0].address,
        chrono::Utc::now(),
    )?;
    Ok(machine)
}

/// Whether `add-ssh` may install RustCode on the other computer.
#[derive(Clone, Copy, PartialEq, Eq)]
enum InstallChoice {
    Yes,
    No,
    /// Ask at a terminal; refuse without one.
    Ask,
}

/// Which computer may reach which after `add-ssh`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum AccessChoice {
    /// This computer reaches that one, and not the other way round.
    OneWay,
    /// Both: that computer pairs back with a code created here.
    Mutual,
    /// Ask at a terminal; one way without one.
    Ask,
}

fn access_choice(mutual: bool, one_way: bool) -> AccessChoice {
    if mutual {
        AccessChoice::Mutual
    } else if one_way {
        AccessChoice::OneWay
    } else {
        AccessChoice::Ask
    }
}

/// Ask a yes/no question on the terminal; no is the answer without one.
fn confirm(question: &str) -> bool {
    use std::io::IsTerminal;
    if !std::io::stdin().is_terminal() {
        return false;
    }
    eprint!("{question}");
    let _ = std::io::stderr().flush();
    let mut answer = String::new();
    let read = std::io::stdin()
        .lock()
        .take(16)
        .read_line(&mut answer)
        .is_ok();
    read && matches!(answer.trim(), "y" | "Y" | "yes" | "Yes")
}

/// Let the computer just paired reach this one: create a connect code here and
/// have that computer redeem it over SSH. Failing leaves the one-way pairing
/// as it is and withdraws the code; the returned failure says what to do.
async fn pair_back(
    config_dir: &std::path::Path,
    target: &rustcode_client::ssh::SshTarget,
    progress: &mut (dyn FnMut(rustcode_client::ssh::Progress) + Send),
) -> std::result::Result<(), rustcode_client::ssh::SshFailure> {
    use rustcode_client::ssh::{FailureKind, SshFailure, Step};
    let failed = |kind, message: String| SshFailure {
        step: Step::PairBack,
        kind,
        message,
    };
    let lifecycle = rustcode::remote_gateway::lifecycle::RemoteLifecycle::new(config_dir);
    rustcode::remote_gateway::service::enable_for_host()
        .await
        .map_err(|error| {
            failed(
                FailureKind::StartFailed,
                format!("Remote access could not be switched on here, so {} cannot connect back: {error:#}", target.host()),
            )
        })?;
    let offer = lifecycle.machine_offer().await.map_err(|error| {
        failed(
            FailureKind::StartFailed,
            format!("This computer could not create a connect code: {error:#}"),
        )
    })?;
    if offer.loopback_only {
        let _ = lifecycle.cancel_machine_offer().await;
        return Err(failed(
            FailureKind::NoRoute,
            format!(
                "Remote access on this computer listens here only (`remote.bind`), so {} cannot reach it. Set `remote.bind` to `auto` and try again.",
                target.host()
            ),
        ));
    }
    let result = rustcode_client::ssh::pair_back(target, offer.link.expose(), progress).await;
    if let Err(error) = result {
        let _ = lifecycle.cancel_machine_offer().await;
        return Err(error
            .downcast::<SshFailure>()
            .unwrap_or_else(|error| failed(FailureKind::Other, format!("{error:#}"))));
    }
    Ok(())
}

/// Connect over SSH (`rustcode_client::ssh`): sign in, check, install when
/// needed, `rc up` there, then pair and save here. With mutual access
/// that computer pairs back afterwards.
async fn add_ssh(
    config_dir: &std::path::Path,
    target: &rustcode_client::ssh::SshTarget,
    name: Option<String>,
    install: InstallChoice,
    access: AccessChoice,
    json: bool,
) -> Result<()> {
    use rustcode_client::ssh::{self, StepState};
    use std::io::IsTerminal;
    let (connector, tokens) = open_store_before_pairing(config_dir).await?;
    let host = target.host().to_owned();
    let mut approve = |probe: &ssh::Probe| match install {
        InstallChoice::Yes => true,
        InstallChoice::No => false,
        InstallChoice::Ask => {
            if json || !std::io::stdin().is_terminal() {
                return false;
            }
            let question = match &probe.installed {
                Some(installed) => format!(
                    "{host} has RustCode {}. Update it to {} (in ~/.rustcode/bin, with a background service)? [y/N] ",
                    installed.version,
                    ssh::VERSION
                ),
                None => format!(
                    "Install RustCode {} on {host}? It goes to ~/.rustcode/bin and runs in the background. [y/N] ",
                    ssh::VERSION
                ),
            };
            eprint!("{question}");
            let _ = std::io::stderr().flush();
            let mut answer = String::new();
            let read = std::io::stdin()
                .lock()
                .take(16)
                .read_line(&mut answer)
                .is_ok();
            read && matches!(answer.trim(), "y" | "Y" | "yes" | "Yes")
        }
    };
    let mut progress = |progress: ssh::Progress| {
        if json {
            if let Ok(line) = serde_json::to_string(&serde_json::json!({ "progress": progress })) {
                println!("{line}");
            }
            return;
        }
        match progress.state {
            StepState::Running => eprintln!("==> {}...", progress.label),
            StepState::Done => match progress.detail {
                Some(detail) => eprintln!("    done: {detail}"),
                None => eprintln!("    done"),
            },
            StepState::Skipped => {}
            StepState::Failed => eprintln!("    failed"),
        }
    };
    let result = ssh::connect(
        &connector,
        target,
        ssh::Options {
            via: ssh::Via::Auto,
            approve_install: &mut approve,
            progress: &mut progress,
        },
    )
    .await;
    let connected = match result {
        Ok(connected) => connected,
        Err(error) => {
            if json && let Some(failed) = error.downcast_ref::<ssh::SshFailure>() {
                println!("{}", serde_json::json!({ "error": failed }));
                std::process::exit(1);
            }
            return Err(error);
        }
    };
    let machine = save_code_pairing(
        config_dir,
        &tokens,
        &connected.paired,
        connected.route,
        name,
    )
    .await?;
    let mutual = match access {
        AccessChoice::Mutual => true,
        AccessChoice::OneWay => false,
        AccessChoice::Ask => {
            !json
                && confirm(&format!(
                    "Let {host} reach this computer too? It could see and run all threads here; you can revoke it under `rc remote devices`. [y/N] "
                ))
        }
    };
    let back = if mutual {
        Some(pair_back(config_dir, target, &mut progress).await)
    } else {
        None
    };
    if json {
        println!(
            "{}",
            serde_json::json!({
                "connected": {
                    "host_id": machine.host_id,
                    "name": machine.name,
                    "route": machine.routes.first().map(|route| route.address.clone()),
                    "version": connected.report.version,
                    "server": connected.report.server.mode,
                    "problems": connected.report.problems,
                    "access": access_summary(back.as_ref()),
                    "mutual_error": back.as_ref().and_then(|back| back.as_ref().err()),
                }
            })
        );
        return Ok(());
    }
    println!(
        "Paired with {} over {} ({}). Saved as \"{}\"; `rc machines list` shows it.",
        connected.paired.session.welcome().machine_name(),
        machine
            .routes
            .first()
            .map_or("its gateway", |route| route.address.as_str()),
        machine.host_id,
        machine.name
    );
    match &back {
        None => println!(
            "{host} cannot reach this computer: pairing is one way. `rc machines add-ssh {} --mutual` (or `rc machines code` here and `rc machines connect` there) lets it.",
            target.destination
        ),
        Some(Ok(())) => println!(
            "{host} can reach this computer too. Each side revokes its own: `rc machines remove` here, `rc remote revoke` for {host}'s access to this computer."
        ),
        Some(Err(failed)) => println!(
            "{host} could not connect back, so pairing stays one way: {}",
            failed.message
        ),
    }
    if connected.report.server.mode != "service" {
        println!("Its server runs until {host} restarts; `rc up` there makes it start at login.");
    }
    for problem in &connected.report.problems {
        println!("{host}: {}", problem.message);
    }
    println!(
        "To remove RustCode's service there later: ssh {} rc server uninstall",
        target.destination
    );
    Ok(())
}

/// The access direction a connection over SSH ended with, as a script reads
/// it: `mutual`, or `one_way` (also when pairing back failed).
fn access_summary(
    back: Option<&std::result::Result<(), rustcode_client::ssh::SshFailure>>,
) -> &'static str {
    match back {
        Some(Ok(())) => "mutual",
        _ => "one_way",
    }
}

/// Read the eight-digit code the machine shows, for a person at a terminal.
///
/// The read is bounded, and the code must be exactly the digits the machine
/// reported: a pasted line, a shorter code or a stray key is refused here
/// rather than spent as a failed pairing attempt on the machine.
fn read_code(digits: u32) -> Result<String> {
    print!("Enter the {digits}-digit code the machine shows: ");
    let _ = std::io::stdout().flush();
    let mut reader = std::io::stdin().lock().take(MAX_CODE_INPUT_BYTES);
    read_code_from(&mut reader, digits)
}

fn read_code_from(reader: &mut impl BufRead, digits: u32) -> Result<String> {
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .context("could not read the code from standard input")?;
    parse_code(&line, digits)
}

/// The digits of `raw`, if they are exactly the ones the machine shows.
/// Spaces and dashes are separators; anything else is not a code.
fn parse_code(raw: &str, digits: u32) -> Result<String> {
    let code = normalize_code(raw);
    ensure!(
        code.len() == digits as usize,
        "a pairing code is exactly {digits} digits; got {} (spaces and dashes are ignored, \
         letters and other characters are not)",
        code.len()
    );
    Ok(code)
}

/// The one machine Bonjour found, or an error naming what to choose from.
async fn pick_discovered(duration: Duration) -> Result<String> {
    let found = browse_async(duration)
        .await
        .context("could not browse the network")?;
    match found.as_slice() {
        [] => bail!(
            "no machine on this network accepts a desktop client; check that RustCode runs on it \
             and that both are on the same network, or pass an address"
        ),
        [one] => one
            .address()
            .with_context(|| format!("{} announced no usable address", one.name)),
        several => bail!(
            "{} machines answered; pass the address of the one to pair with:\n{}",
            several.len(),
            discovered_table(several)
        ),
    }
}

async fn discover(duration: Duration, json: bool) -> Result<()> {
    let found = browse_async(duration)
        .await
        .context("could not browse the network")?;
    if json {
        let machines: Vec<serde_json::Value> = found
            .iter()
            .map(|machine| {
                serde_json::json!({
                    "name": machine.name,
                    "address": machine.address(),
                    "addresses": machine.addresses.iter().map(ToString::to_string).collect::<Vec<_>>(),
                    "port": machine.port,
                    "gateway_id": machine.gateway_id,
                    "platform": platform(),
                    "caps": machine.caps,
                })
            })
            .collect();
        println!(
            "{}",
            serde_json::to_string_pretty(&machines).unwrap_or_default()
        );
        return Ok(());
    }
    match found.is_empty() {
        true => println!(
            "No machines found. RustCode must be running with remote access on, on the same \
             network; an overlay network (Tailscale, NetBird) is not announced by Bonjour — add \
             that address with `rc machines add <address>`."
        ),
        false => println!("{}", discovered_table(&found)),
    }
    Ok(())
}

/// `rc machines route`: the ways to reach a saved machine, edited by hand.
fn routes(config_dir: &std::path::Path, command: &RouteCommands) -> Result<()> {
    match command {
        RouteCommands::List { machine, json } => {
            let registry = MachineRegistry::load(config_dir)?;
            print_routes(registry.select(machine)?, *json)
        }
        RouteCommands::Add {
            machine,
            ssh,
            address,
            port,
            identity,
            gateway_port,
            json,
        } => {
            let route = match (ssh, address) {
                (Some(destination), _) => {
                    rustcode_client::ssh::SshTarget::parse(destination, *port, identity.clone())?
                        .route(*gateway_port)
                }
                (None, Some(address)) => address_route(address)?,
                _ => bail!("give --ssh <user@host> or --address <address>"),
            };
            let mut registry = MachineRegistry::load(config_dir)?;
            let host_id = registry.select(machine)?.host_id.clone();
            registry.add_manual_route(&host_id, route.clone())?;
            let saved = MachineRegistry::load(config_dir)?;
            println!(
                "Added {} to {}. `rc machines list` tests it.",
                route.address,
                saved
                    .get(&host_id)
                    .map(|found| found.name.as_str())
                    .unwrap_or(&host_id)
            );
            match saved.get(&host_id) {
                Some(found) => print_routes(found, *json),
                None => Ok(()),
            }
        }
        RouteCommands::Off { machine, route } => set_route(config_dir, machine, route, true),
        RouteCommands::On { machine, route } => set_route(config_dir, machine, route, false),
        RouteCommands::Remove {
            machine,
            route,
            json,
        } => {
            let mut registry = MachineRegistry::load(config_dir)?;
            let host_id = registry.select(machine)?.host_id.clone();
            registry.remove_route(&host_id, route)?;
            println!("Removed {route}.");
            match MachineRegistry::load(config_dir)?.get(&host_id) {
                Some(found) => print_routes(found, *json),
                None => Ok(()),
            }
        }
    }
}

fn set_route(config_dir: &std::path::Path, machine: &str, route: &str, off: bool) -> Result<()> {
    let mut registry = MachineRegistry::load(config_dir)?;
    let host_id = registry.select(machine)?.host_id.clone();
    registry.set_route_off(&host_id, route, off)?;
    println!("{route} is {}.", if off { "off" } else { "on" });
    Ok(())
}

/// A route to an address the machine is reached at without SSH, refused when
/// RustCode would have to send a sign-in over it in the clear.
fn address_route(address: &str) -> Result<Route> {
    let address = address.trim().to_owned();
    rustcode_client::transport::dial_target(&address)?;
    ensure!(
        rustcode_client::may_send_secrets(&address),
        "{address} is a public address: RustCode never sends a sign-in over one unencrypted. \
         Use a LAN, VPN (NetBird, Tailscale) or SSH route instead."
    );
    Ok(Route::new(address))
}

fn print_routes(machine: &Machine, json: bool) -> Result<()> {
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&machine.routes).unwrap_or_default()
        );
        return Ok(());
    }
    let name = machine.display_name.as_deref().unwrap_or(&machine.name);
    if machine.routes.is_empty() {
        println!("{name} has no routes saved.");
        return Ok(());
    }
    let mut table = vec![vec![
        "ADDRESS".to_owned(),
        "KIND".to_owned(),
        "STATE".to_owned(),
    ]];
    for route in &machine.routes {
        let state = match (route.off, route.manual) {
            (true, _) => "off",
            (false, true) => "on, added here",
            (false, false) => "on",
        };
        table.push(vec![
            route.address.clone(),
            route.kind.as_str().to_owned(),
            state.to_owned(),
        ]);
    }
    println!("{}", columns(&table));
    Ok(())
}

/// `rc machines hosts`: the `Host` aliases this computer's SSH config offers,
/// each with whether a saved machine already reaches it by that name.
fn hosts(config_dir: &std::path::Path, json: bool) -> Result<()> {
    let saved = saved_ssh_destinations(config_dir)?;
    let offered = ssh_config_hosts(&saved);
    if json {
        let rows: Vec<serde_json::Value> = offered
            .iter()
            .map(|(host, saved)| {
                serde_json::json!({
                    "alias": host.alias,
                    "hostname": host.hostname,
                    "user": host.user,
                    "port": host.port,
                    "sign_in": sign_in(host),
                    "saved": saved,
                })
            })
            .collect();
        println!(
            "{}",
            serde_json::to_string_pretty(&rows).unwrap_or_default()
        );
        return Ok(());
    }
    if offered.is_empty() {
        println!(
            "No hosts in ~/.ssh/config. Add one there, or pair with an address: \
             `rc machines add-ssh user@host`."
        );
        return Ok(());
    }
    let mut table = vec![vec![
        "ALIAS".to_owned(),
        "SIGN IN".to_owned(),
        "STATE".to_owned(),
    ]];
    for (host, saved) in &offered {
        table.push(vec![
            host.alias.clone(),
            sign_in(host),
            if *saved { "paired" } else { "" }.to_owned(),
        ]);
    }
    println!("{}", columns(&table));
    Ok(())
}

/// The SSH config aliases, each with whether a saved machine already reaches
/// it by that name.
fn ssh_config_hosts(saved: &std::collections::HashSet<String>) -> Vec<(SshConfigHost, bool)> {
    rustcode_client::discover_ssh_hosts()
        .into_iter()
        .map(|host| {
            let known = saved.contains(&host.alias.to_lowercase());
            (host, known)
        })
        .collect()
}

/// Where a config alias signs in, as `user@address:port` with the port left
/// out when it is the default.
fn sign_in(host: &SshConfigHost) -> String {
    let address = host.hostname.as_deref().unwrap_or(&host.alias);
    let user = host.user.as_deref().map(|user| format!("{user}@"));
    let port = host
        .port
        .filter(|port| *port != 22)
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    format!("{}{address}{port}", user.unwrap_or_default())
}

/// The `ssh://` destinations of the saved machines' SSH routes.
fn saved_ssh_destinations(
    config_dir: &std::path::Path,
) -> Result<std::collections::HashSet<String>> {
    let registry = MachineRegistry::load(config_dir)?;
    let mut saved = std::collections::HashSet::new();
    for machine in registry.ordered() {
        for route in &machine.routes {
            if let Some(ssh) = &route.ssh {
                saved.insert(ssh.destination.to_lowercase());
            }
        }
    }
    Ok(saved)
}

/// Which computer an `add-ssh` with no target pairs with, asked at the
/// terminal, or `None` when there is no terminal or nothing to offer.
fn pick_ssh_config_host(config_dir: &std::path::Path) -> Result<Option<String>> {
    use std::io::IsTerminal;
    if !std::io::stdin().is_terminal() {
        return Ok(None);
    }
    let saved = saved_ssh_destinations(config_dir)?;
    let offered: Vec<SshConfigHost> = ssh_config_hosts(&saved)
        .into_iter()
        .filter(|(_, paired)| !paired)
        .map(|(host, _)| host)
        .collect();
    if offered.is_empty() {
        return Ok(None);
    }
    eprintln!("Pair with which computer?");
    for (index, host) in offered.iter().enumerate() {
        eprintln!("  {}. {}  {}", index + 1, host.alias, sign_in(host));
    }
    eprint!("Number [1-{}]: ", offered.len());
    let _ = std::io::stderr().flush();
    let mut answer = String::new();
    if std::io::stdin()
        .lock()
        .take(16)
        .read_line(&mut answer)
        .is_err()
    {
        return Ok(None);
    }
    let Ok(number) = answer.trim().parse::<usize>() else {
        return Ok(None);
    };
    Ok(number
        .checked_sub(1)
        .and_then(|index| offered.get(index))
        .map(|host| host.alias.clone()))
}

fn discovered_table(found: &[DiscoveredMachine]) -> String {
    let mut table = vec![vec![
        "NAME".to_owned(),
        "ADDRESS".to_owned(),
        "MACHINE ID".to_owned(),
    ]];
    for machine in found {
        table.push(vec![
            machine.name.clone(),
            machine.address().unwrap_or_else(|| "—".to_owned()),
            machine.gateway_id.clone().unwrap_or_else(|| "—".to_owned()),
        ]);
    }
    columns(&table)
}

pub(crate) async fn remove(
    config_dir: &std::path::Path,
    selector: &str,
    local: bool,
) -> Result<()> {
    let machine = MachineRegistry::load(config_dir)?.select(selector)?.clone();
    let tokens = TokenStore::open(config_dir);
    let unpaired = match (&tokens, local) {
        (Ok(tokens), false) => {
            let connector = Connector::new(config_dir, ClientKind::Desktop)?;
            Some(
                rustcode_client::unpair_machine(
                    &connector,
                    &machine,
                    tokens,
                    rustcode_client::UNPAIR_TIMEOUT,
                )
                .await,
            )
        }
        _ => None,
    };
    MachineRegistry::load(config_dir)?.remove(&machine.host_id)?;
    match tokens.and_then(|tokens| tokens.remove(&machine.host_id)) {
        Ok(()) => {}
        Err(error) => eprintln!(
            "warning: {} was removed but its token could not be deleted: {error:#}",
            machine.name
        ),
    }
    println!(
        "{}",
        rustcode_client::removal_message(&machine.name, unpaired)
    );
    if let Some(line) = end_access_here(config_dir, &machine).await {
        println!("{line}");
    }
    Ok(())
}

/// Removing a machine ends both directions: its own pairings with this computer go too.
async fn end_access_here(
    config_dir: &std::path::Path,
    machine: &rustcode_client::Machine,
) -> Option<String> {
    let name = machine.display_name.as_deref().unwrap_or(&machine.name);
    match rustcode::remote_gateway::lifecycle::RemoteLifecycle::new(config_dir)
        .revoke_host(&machine.host_id)
        .await
    {
        Ok((revoked, errors)) if errors.is_empty() => {
            (!revoked.is_empty()).then(|| format!("{name} can no longer reach this computer."))
        }
        Ok((_, errors)) => Some(format!(
            "warning: {name} may still reach this computer: {}. Run `rc remote revoke` here.",
            errors.join("; ")
        )),
        Err(error) => Some(format!(
            "warning: {name} may still reach this computer: {error:#}. Run `rc remote revoke` here."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #3325: a credential store that cannot answer stops pairing before a
    /// connector exists, so the other machine is never asked.
    #[tokio::test]
    async fn a_store_that_cannot_answer_stops_pairing_before_dialling() {
        let mut dialled = false;
        let result = store_before_connector(
            async { Err::<(), _>(anyhow::anyhow!("the store did not answer")) },
            || {
                dialled = true;
                Ok(())
            },
        )
        .await;
        assert!(result.is_err());
        assert!(!dialled, "the connector was made after the store failed");

        let (connector, store) = store_before_connector(async { Ok(7) }, || Ok("connector"))
            .await
            .unwrap();
        assert_eq!((connector, *store), ("connector", 7));
    }

    #[test]
    fn a_config_host_names_what_it_signs_in_as() {
        let host = |user: Option<&str>, hostname: Option<&str>, port: Option<u16>| SshConfigHost {
            alias: "studio".to_owned(),
            hostname: hostname.map(str::to_owned),
            user: user.map(str::to_owned),
            port,
        };
        assert_eq!(
            sign_in(&host(Some("lars"), Some("10.0.0.2"), None)),
            "lars@10.0.0.2"
        );
        assert_eq!(
            sign_in(&host(Some("root"), Some("box.ts.net"), Some(2222))),
            "root@box.ts.net:2222"
        );
        assert_eq!(sign_in(&host(None, Some("10.0.0.2"), Some(22))), "10.0.0.2");
        assert_eq!(
            sign_in(&host(None, None, None)),
            "studio",
            "an alias without a HostName is its own address"
        );
    }

    #[test]
    fn access_is_one_way_unless_both_ways_is_chosen_or_agreed_to() {
        assert_eq!(access_choice(true, false), AccessChoice::Mutual);
        assert_eq!(access_choice(false, true), AccessChoice::OneWay);
        assert_eq!(access_choice(false, false), AccessChoice::Ask);
        assert_eq!(access_summary(None), "one_way");
        assert_eq!(access_summary(Some(&Ok(()))), "mutual");
        let failed = rustcode_client::ssh::SshFailure {
            step: rustcode_client::ssh::Step::PairBack,
            kind: rustcode_client::ssh::FailureKind::NoRoute,
            message: "box could not reach this computer".into(),
        };
        assert_eq!(
            access_summary(Some(&Err(failed))),
            "one_way",
            "a failed pair back leaves the pairing one way"
        );
    }

    /// `machines list` names the network of a connected machine with the
    /// gateway's own words, and never calls a plain or unknown one encrypted.
    #[test]
    fn the_network_column_says_whether_the_route_is_encrypted() {
        let label = |route: Route| network_label(Some(&connection_route(&route, false)));
        assert_eq!(
            label(Route::new("192.168.1.20:17879")),
            "LAN (not encrypted)"
        );
        assert_eq!(
            label(Route::reported(
                "100.90.16.237:17879",
                "overlay",
                Some("netbird")
            )),
            "NetBird (encrypted by the tunnel)"
        );
        assert_eq!(
            label(Route::new("192.168.1.20:17879")),
            "LAN (not encrypted)"
        );
        assert_eq!(
            label(Route::new("203.0.113.9:17879")),
            "an unrecognised network (not encrypted)"
        );
        assert_eq!(
            label(Route::new("127.0.0.1:17879")),
            "this computer (not encrypted)"
        );
        assert_eq!(
            network_label(Some(&connection_route(
                &Route::new("192.168.1.20:17879"),
                true
            ))),
            "LAN (encrypted by RustCode)"
        );
        assert_eq!(network_label(None), "—");

        for address in [
            "192.168.1.20:17879",
            "127.0.0.1:17879",
            "[::1]:17879",
            "100.90.16.237:17879",
            "host.tail1234.ts.net",
            "203.0.113.9:17879",
            "example.org",
        ] {
            let route = Route::new(address);
            assert_eq!(
                connection_route(&route, false).encrypted,
                route.is_encrypted(),
                "{address}"
            );
        }
    }

    #[test]
    fn a_table_pads_columns_and_leaves_no_trailing_spaces() {
        let table = columns(&[
            vec!["NAME".into(), "STATE".into()],
            vec!["Studio".into(), "connected".into()],
            vec!["Lars's Windows PC".into(), "offline".into()],
        ]);
        assert_eq!(
            table,
            "NAME               STATE\n\
             Studio             connected\n\
             Lars's Windows PC  offline"
        );
        for line in table.lines() {
            assert_eq!(line.trim_end(), line, "{line:?}");
        }
    }

    /// The code is exactly what the machine shows: separators are dropped,
    /// anything else is refused before it can cost a pairing attempt.
    #[test]
    fn a_code_must_be_exactly_the_digits_the_machine_shows() {
        assert_eq!(parse_code("4821-9034", 8).unwrap(), "48219034");
        assert_eq!(parse_code(" 4821 9034 \n", 8).unwrap(), "48219034");
        assert_eq!(parse_code("48219034", 8).unwrap(), "48219034");
        for raw in ["", "4821", "482190341", "4821-903x"] {
            let error = parse_code(raw, 8).unwrap_err().to_string();
            assert!(error.contains("exactly 8 digits"), "{raw:?} gave {error}");
        }
    }

    /// A pasted line longer than the bound is cut at it, so it can never be
    /// read as the right code.
    #[test]
    fn a_long_input_is_bounded_and_refused() {
        let long = "4".repeat(4096);
        let mut reader = std::io::Cursor::new(long).take(MAX_CODE_INPUT_BYTES);
        let error = read_code_from(&mut reader, 8).unwrap_err().to_string();
        assert!(error.contains("exactly 8 digits"), "{error}");
        let padded = format!("{}48219034\n", " ".repeat(200));
        let mut reader = std::io::Cursor::new(padded).take(MAX_CODE_INPUT_BYTES);
        assert!(read_code_from(&mut reader, 8).is_err());
        let mut reader = std::io::Cursor::new("4821 9034\n").take(MAX_CODE_INPUT_BYTES);
        assert_eq!(read_code_from(&mut reader, 8).unwrap(), "48219034");
    }

    #[test]
    fn the_state_labels_are_what_a_person_reads() {
        assert_eq!(State::Connected.label(), "connected");
        assert_eq!(State::Offline("timed out".into()).label(), "offline");
        assert_eq!(
            State::NeedsPairing("unknown device".into()).label(),
            "pairing expired"
        );
        assert_eq!(State::NoToken.label(), "not paired");
        assert_eq!(State::NoToken.detail(), None);
        assert_eq!(
            State::NeedsPairing("unknown device".into()).detail(),
            Some("unknown device")
        );
    }

    /// `machines list` must say why the other kind of route is not used in
    /// both directions: a LAN connection with a blocked NetBird address, and
    /// an away-from-home overlay connection whose LAN route failed.
    #[test]
    fn a_hint_merges_the_races_failures_with_the_overlays_probe() {
        let lan = Route::with_kind(rustcode_client::RouteKind::Lan, "192.168.1.20:17879");
        let mut netbird = Route::with_kind(rustcode_client::RouteKind::Vpn, "100.90.16.237:17879");
        netbird.provider = Some(rustcode_client::OverlayProvider::Netbird);
        let failure = |route: Route, reason: &str| RouteFailure {
            route,
            reason: reason.into(),
            refusal: None,
        };
        let mut machine = Machine::new(
            "gw-a",
            "Studio",
            "macos",
            "device-1",
            lan.clone(),
            chrono::Utc::now(),
        );
        machine.routes.push(netbird.clone());
        let here: Vec<std::net::IpAddr> = ["192.168.1.20", "100.92.13.44"]
            .iter()
            .map(|address| address.parse().unwrap())
            .collect();
        let home = hint(
            &machine,
            &lan,
            Vec::new(),
            vec![failure(netbird.clone(), "connection timed out")],
            &here,
        )
        .expect("the LAN works and NetBird does not");
        assert!(home.contains("NetBird"), "{home}");
        assert!(home.contains("100.90.16.237:17879"), "{home}");
        let away = hint(
            &machine,
            &netbird,
            vec![failure(lan.clone(), "no route to host")],
            Vec::new(),
            &here,
        )
        .expect("the overlay works and the LAN does not");
        assert!(away.contains("not on the LAN"), "{away}");
        assert!(away.contains("192.168.1.20:17879"), "{away}");
    }

    /// Under a machine, the hint about another kind of route is printed before
    /// its threads, never between them (#3421).
    #[test]
    fn a_machines_hint_is_printed_before_its_threads() {
        let row = Row {
            machine: Machine::new(
                "gw-a",
                "Studio",
                "macos",
                "device-1",
                Route::new("192.168.1.20:17879"),
                chrono::Utc::now(),
            ),
            route: "192.168.1.20:17879".into(),
            network: None,
            state: State::Connected,
            hint: Some("Not reachable over NetBird (100.90.16.237:17879).".into()),
            threads: Some(vec!["Fix the login form".into(), "Bump the version".into()]),
        };
        assert_eq!(
            machine_lines(&row),
            [
                "Not reachable over NetBird (100.90.16.237:17879).",
                "Fix the login form",
                "Bump the version",
            ]
        );
        let offline = Row {
            state: State::Offline("connection refused".into()),
            hint: None,
            threads: None,
            ..row
        };
        assert_eq!(machine_lines(&offline), ["connection refused"]);
    }
}
