//! Resolving target projects, harnesses, models, and delegate account approvals.

use serde_json::{Value, json};

use super::super::local::{clean_path, project_of, reach_of};
use super::links::link_book;
use super::policy::{error, not_allowed, unavailable};

/// The project a thread starts in: the caller's, or one the user has opened
/// before, as the app checks it.
pub(super) fn project_for(
    caller: &str,
    meta: Option<&crate::sessions::SessionMeta>,
    asked: Option<&str>,
) -> Result<String, Value> {
    let Some(asked) = asked.map(str::trim).filter(|asked| !asked.is_empty()) else {
        return match meta {
            Some(meta) => Ok(project_of(caller, meta)),
            None => Err(not_allowed(
                "name the project to start the thread in; whoami lists the ones RustCode knows",
            )),
        };
    };
    let asked = clean_path(asked);
    if let Some(meta) = meta
        && (asked == project_of(caller, meta) || asked == reach_of(caller, meta))
    {
        return Ok(asked);
    }
    let known = crate::sessions::list_sessions().iter().any(|row| {
        let Some(id) = crate::sessions::session_id_from_path(&row.path) else {
            return false;
        };
        asked == project_of(&id, row) || asked == reach_of(&id, row)
    });
    if !known {
        return Err(not_allowed(
            "that folder is not a project the user has opened in RustCode; open it in the app first",
        ));
    }
    if !std::path::Path::new(&asked).is_dir() {
        return Err(not_allowed(format!("{asked} is not a folder")));
    }
    Ok(asked)
}

pub(in super::super) fn harness_for(
    asked: Option<&str>,
) -> Result<crate::harness::ResolvedHarness, Value> {
    let dir = crate::harness::config::config_dir()
        .map_err(|error| unavailable(format!("harness configuration is unavailable: {error}")))?;
    let (defaults, entries) = crate::harness::config::load_in(&dir);
    let all = crate::harness::resolve_all(&entries);
    let id = match asked
        .map(str::trim)
        .filter(|asked| !asked.is_empty())
        .map(str::to_owned)
        .or_else(|| crate::harness::default_harness_id(&defaults, &entries))
    {
        Some(id) => id,
        None => {
            return Err(not_allowed(
                "no default harness is configured; enable a harness and set a default in Settings › Harnesses or with `rc config harness default <id>`",
            ));
        }
    };
    let resolved = all
        .iter()
        .find(|harness| harness.id.eq_ignore_ascii_case(&id))
        .or_else(|| {
            all.iter()
                .find(|harness| harness.name.eq_ignore_ascii_case(&id))
        })
        .or_else(|| {
            let mut loose = all.iter().filter(|harness| {
                crate::harness::config::loosely_names(&id, &harness.id, &harness.name)
            });
            loose.next().filter(|_| loose.next().is_none())
        })
        .cloned();
    let Some(resolved) = resolved else {
        let known: Vec<&str> = all.iter().map(|harness| harness.id.as_str()).collect();
        return Err(error(
            "invalid",
            format!("no harness “{id}”; this engine knows {}", known.join(", ")),
        ));
    };
    if !resolved.enabled {
        let usable: Vec<&str> = all
            .iter()
            .filter(|harness| harness.enabled)
            .map(|harness| harness.id.as_str())
            .collect();
        return Err(not_allowed(format!(
            "{} cannot run a thread: it is turned off in Settings › Harnesses. Turn it on, or name one that can run now: {}",
            resolved.name,
            usable.join(", ")
        )));
    }
    Ok(resolved)
}

pub(super) fn model_for(
    harness: &crate::harness::ResolvedHarness,
    asked: Option<&str>,
) -> Result<Option<String>, Value> {
    let Some(asked) = asked.map(str::trim).filter(|asked| !asked.is_empty()) else {
        return Ok(None);
    };
    let listed = if harness.kind == crate::harness::HarnessKind::Builtin {
        crate::harness::builtin_models()
    } else {
        crate::harness::learned_for(&harness.id)
            .models
            .unwrap_or_default()
    };
    // A harness that has never listed its models takes the id and answers for
    // itself when the thread starts.
    if listed.is_empty() {
        return Ok(Some(asked.to_owned()));
    }
    let wanted = asked.to_lowercase();
    if super::super::model_ids::takes_full_id(&harness.id, &wanted) {
        return Ok(Some(wanted));
    }
    if let Some(exact) = listed
        .iter()
        .find(|model| model.id.to_lowercase() == wanted || model.name.to_lowercase() == wanted)
    {
        return Ok(Some(exact.id.clone()));
    }
    // "deepseek-v4-pro" for "deepseek/deepseek-v4-pro": a provider prefix left
    // off, when only one model fits.
    let suffixed: Vec<&crate::harness::HarnessModel> = listed
        .iter()
        .filter(|model| model.id.to_lowercase().ends_with(&format!("/{wanted}")))
        .collect();
    if let [only] = suffixed.as_slice() {
        return Ok(Some(only.id.clone()));
    }
    let close: Vec<&str> = listed
        .iter()
        .filter(|model| {
            let tail = model
                .id
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .to_lowercase();
            model.id.to_lowercase().contains(&wanted) || wanted.contains(&tail)
        })
        .take(5)
        .map(|model| model.id.as_str())
        .collect();
    let offer = if close.is_empty() {
        listed
            .iter()
            .take(8)
            .map(|model| model.id.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        format!("closest: {}", close.join(", "))
    };
    Err(error(
        "invalid",
        format!("{} has no model “{asked}”; {offer}", harness.name),
    ))
}

/// Full access and rate limits are not permission to spend another login.
/// Read the same account-specific user grants the desktop persists.
pub(super) fn authorize_account(
    book: &Value,
    caller: &str,
    harness: &str,
    account: Option<&str>,
) -> Result<(), Value> {
    if book["grants"][caller].as_array().is_some_and(|keys| {
        keys.iter()
            .any(|value| value.as_str() == Some(&account_key(harness, account)))
    }) {
        return Ok(());
    }
    Err(not_allowed(account_refusal(harness, account, false)))
}

/// Whether a delegate runs on the named login its caller already runs on.
/// The default sign-in is not "own": a caller on it says nothing about which
/// login the user meant to spend.
pub(super) fn is_own_account(own: Option<&str>, account: Option<&str>) -> bool {
    own.is_some() && own == account
}

/// The link-book key an account approval is filed under (`delegateAccountKey`
/// in the app's `state/orchestration.ts`).
fn account_key(harness: &str, account: Option<&str>) -> String {
    json!(["delegate-account", "local", harness, account]).to_string()
}

/// How an account names itself in a card or a refusal.
fn account_label(harness: &str, account: Option<&str>) -> String {
    match account {
        Some(account) => format!("account “{account}” on {harness}"),
        None => format!("the default sign-in on {harness}"),
    }
}

/// Why a delegate's account was not used, and the places that allow it. The
/// trust switch covers the default sign-in of a harness with named accounts
/// only for a thread at Full access, so its refusal does not offer the switch.
fn account_refusal(harness: &str, account: Option<&str>, declined: bool) -> String {
    use crate::permission_places::{NEEDS_YOU, REMEMBERED, TRUST_ACCOUNTS, refusal};
    let what = format!(
        "a delegate on {} was not started{}",
        account_label(harness, account),
        if declined { ": the user declined" } else { "" }
    );
    let layer = "the delegate account check: spending a login's usage needs the user's approval for each thread, and Full access, usage pressure and rate limits do not cover switching accounts";
    let change = if declined {
        "do not retry unless the user asks".to_owned()
    } else {
        let card = format!(
            "retry while this thread is open in the RustCode app, which asks once with a card in {NEEDS_YOU}; approvals are kept in {REMEMBERED}"
        );
        match account {
            Some(_) => format!("{card}, or turn on {TRUST_ACCOUNTS}"),
            None => card,
        }
    };
    format!("{} Nothing was started.", refusal(&what, layer, &change))
}

/// [`authorize_account`], and when the thread has a RustCode window to show a
/// card in, ask there instead of refusing. An approval is filed in the link
/// book, so it is asked once per thread and listed in Remembered approvals,
/// like an approval given to the app's own start card.
pub(super) async fn approve_account(
    caller: &str,
    harness: &str,
    account: Option<&str>,
    project: &str,
    asker: Option<&super::super::ask_user::Asker>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<(), Value> {
    let refused = match authorize_account(&link_book(), caller, harness, account) {
        Ok(()) => return Ok(()),
        Err(refused) => refused,
    };
    if super::super::outside::is_caller(caller) {
        let login = account_label(harness, account);
        return if super::super::outside::approval::approve(caller, &login, project).await {
            Ok(())
        } else {
            Err(not_allowed(
                "This launch cannot request account approval here. Nothing was started.",
            ))
        };
    }
    let Some(asker) = asker else {
        return Err(refused);
    };
    let title = format!(
        "Start a delegate on {}: it spends that login's usage (asked even at Full access, once per thread)",
        account_label(harness, account)
    );
    let args = json!({ "harness": harness, "account": account });
    if !crate::manage::approved(asker, caller, &title, &args, cancel).await {
        return Err(not_allowed(account_refusal(harness, account, true)));
    }
    if let Err(why) = crate::data_store::add_grant(caller, &account_key(harness, account)) {
        crate::dbg_log!("could not remember the account approval for {caller}: {why}");
    }
    Ok(())
}

pub(in super::super) fn account_for(
    harness: &crate::harness::ResolvedHarness,
    asked: Option<&str>,
) -> Result<Option<String>, Value> {
    let Some(asked) = asked.map(str::trim).filter(|asked| !asked.is_empty()) else {
        return Ok(None);
    };
    let dir = crate::harness::config::config_dir()
        .map_err(|error| unavailable(format!("harness configuration is unavailable: {error}")))?;
    let accounts = crate::harness::config::load_accounts_in(&dir);
    let account = crate::harness::config::find_account(&accounts, &harness.id, asked).map_err(
        |message| {
            let known: Vec<String> = crate::harness::config::accounts_of(&accounts, &harness.id)
                .into_iter()
                .map(|account| account.id)
                .collect();
            if known.is_empty() {
                error(
                    "invalid",
                    format!(
                        "{} has no named accounts; it runs on its own sign-in, so leave account out",
                        harness.name
                    ),
                )
            } else {
                error(
                    "invalid",
                    format!("{message}; its named accounts are {}", known.join(", ")),
                )
            }
        },
    )?;
    Ok(Some(account.id))
}
