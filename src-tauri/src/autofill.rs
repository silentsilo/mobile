//! What the autofill prompt reads: which silo, which keys may open it, and
//! its logins once open. The Kotlin side is `Autofill.kt`; it matches the
//! logins to the app or site and hands the chosen one to Android.
//!
//! The silo opens into the running app's session map when the app is
//! running, so it then counts as unlocked there and locks by the same rules.
//! When autofill started the process on its own, the silo is opened, read
//! and closed again at once.

use std::path::Path;

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use silentsilo_app::{AppEvent, AppState, Host, flows};
use silentsilo_vault::{BackupTarget, SiloEntry, load_registry};
use tauri::Manager;
use uuid::Uuid;

/// No window to tell: autofill started the process without the app.
struct Quiet;

impl Host for Quiet {
    fn emit(&self, _event: AppEvent) {}
    fn warn(&self, _area: &str, _detail: &str) {}
    fn targets(&self, silo_id: Uuid) -> Vec<BackupTarget> {
        silentsilo_vault::load_targets(silo_id)
    }
}

pub(crate) fn front_silo(data_dir: &Path) -> Option<SiloEntry> {
    let registry = load_registry(data_dir);
    registry
        .active
        .and_then(|id| registry.get(id).cloned())
        .or_else(|| registry.silos.first().cloned())
}

pub(crate) fn text(env: &mut JNIEnv, value: &JString) -> String {
    env.get_string(value).map(String::from).unwrap_or_default()
}

pub(crate) fn answer(env: &mut JNIEnv, json: serde_json::Value) -> jstring {
    env.new_string(json.to_string())
        .map(|s| s.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

/// `Native.autofillSilo`: `{vaultId, name, credentialIds, phoneKey, open}`,
/// or `{}` when there is no silo on the phone. Only this phone's own key is
/// offered; `phoneKey` false says it has none, and the password does not
/// work here, so nothing is offered that cannot fill.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_silentsilo_mobile_Native_autofillSilo(
    mut env: JNIEnv,
    _class: JClass,
    data_dir: JString,
) -> jstring {
    let data_dir = text(&mut env, &data_dir);
    let Some(silo) = front_silo(Path::new(&data_dir)) else {
        return answer(&mut env, serde_json::json!({}));
    };
    let open = crate::background::app().is_some_and(|app| {
        !crate::background::past_deadline(app) && app.state::<AppState>().session_is_open(silo.id)
    });
    let ids = phone_key_ids(Path::new(&data_dir), &silo);
    answer(
        &mut env,
        serde_json::json!({
            "vaultId": silo.id.to_string(),
            "name": silo.name,
            "phoneKey": !ids.is_empty(),
            "credentialIds": ids,
            "open": open,
        }),
    )
}

/// This phone's own key for `silo`, as the one id to offer, or none:
/// another phone's key of the same kind comes down from storage too.
pub(crate) fn phone_key_ids(data_dir: &Path, silo: &SiloEntry) -> Vec<String> {
    crate::commands::this_phone_key_in(data_dir, silo)
        .into_iter()
        .collect()
}

/// `Native.autofillLogins`: `{logins: [...]}` or `{error}`. The key is
/// empty when the silo is already open in the app.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_silentsilo_mobile_Native_autofillLogins(
    mut env: JNIEnv,
    _class: JClass,
    data_dir: JString,
    credential_id: JString,
    wrap_key: JString,
) -> jstring {
    let data_dir = text(&mut env, &data_dir);
    let credential_id = text(&mut env, &credential_id);
    let mut wrap_hex = text(&mut env, &wrap_key);
    let result = logins(Path::new(&data_dir), &credential_id, &wrap_hex);
    // The only copy of the key this side holds.
    zeroize::Zeroize::zeroize(&mut wrap_hex);
    match result {
        Ok(logins) => answer(&mut env, serde_json::json!({ "logins": logins })),
        Err(error) => answer(&mut env, serde_json::json!({ "error": error })),
    }
}

/// Runs `f` against the front silo, opening it with the unwrapped key when
/// it is not open yet. Into the app's session map when the app is running;
/// otherwise opened, used and closed again, which saves what `f` wrote.
pub(crate) fn with_front_silo<T>(
    data_dir: &Path,
    credential_id: &str,
    wrap_hex: &str,
    f: impl FnOnce(&silentsilo_vfs::Vfs<'_>) -> silentsilo_core::CoreResult<T>,
) -> Result<T, String> {
    with_front_silo_logged(data_dir, credential_id, wrap_hex, f, |_| None)
}

/// [`with_front_silo`], then `log` names what changed for the silo's
/// activity log, as an edit in the app would record it. An unlock it makes
/// is recorded too. On an organisation's silo a write that fails refuses,
/// as everywhere else.
pub(crate) fn with_front_silo_logged<T>(
    data_dir: &Path,
    credential_id: &str,
    wrap_hex: &str,
    f: impl FnOnce(&silentsilo_vfs::Vfs<'_>) -> silentsilo_core::CoreResult<T>,
    log: impl FnOnce(&T) -> Option<silentsilo_audit::Event>,
) -> Result<T, String> {
    let silo = front_silo(data_dir).ok_or("There is no silo on this phone.")?;
    let open = |silo: &SiloEntry| {
        let wrap: [u8; 32] = hex::decode(wrap_hex)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or("The silo is locked.")?;
        flows::open_with_device_key(silo.path.clone(), credential_id, &wrap, silo.id)
            .map(|(session, _)| session)
    };

    // A session past its lock deadline is not used: the fill opens the silo
    // on its own, with the key it was given, as when the app is not running.
    match crate::background::app()
        .filter(|app| !crate::background::past_deadline(app) && !crate::background::locking(app))
    {
        Some(app) => {
            let state = app.state::<AppState>();
            if !state.session_is_open(silo.id) {
                let session = open(&silo)?;
                state.open_session(&crate::host::MobileHost(app.clone()), silo.id, session)?;
                crate::audit::set_unlocked_with(silo.id, Some(crate::audit::VIA_PHONE_KEY.into()));
                crate::audit::start_by_default(app, silo.id);
                crate::audit::record_in(
                    app,
                    silo.id,
                    crate::audit::event(crate::audit::codes::UNLOCKED).with("by", "autofill"),
                )?;
                let _ = tauri::Emitter::emit(app, "vault-changed", ());
                crate::background::opened_while_away(app);
            }
            state.touch(silo.id);
            let out = state.with_session_id(silo.id, |_session, vfs| f(vfs))?;
            if let Some(event) = log(&out) {
                crate::audit::record_in(app, silo.id, event)?;
            }
            Ok(out)
        }
        None => {
            let state = AppState::default();
            state.open_session(&Quiet, silo.id, open(&silo)?)?;
            let result = state.with_session_id(silo.id, |_session, vfs| f(vfs));
            if let Ok(out) = &result
                && let Some(event) = log(out)
            {
                let _ = state.audit_record(silo.id, event);
            }
            let _ = state.close_session(&Quiet, silo.id);
            result
        }
    }
}

fn is_login(entry: &serde_json::Value) -> bool {
    entry
        .get("type")
        .and_then(|t| t.as_str())
        .unwrap_or("login")
        == "login"
}

/// Whether the entry is marked to ask for the fingerprint before its secrets
/// are used.
fn asks_again(entry: &serde_json::Value) -> bool {
    entry
        .get("require_reauth")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

fn field<'a>(entry: &'a serde_json::Value, name: &str) -> &'a str {
    entry.get(name).and_then(|v| v.as_str()).unwrap_or("")
}

fn logins(
    data_dir: &Path,
    credential_id: &str,
    wrap_hex: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let rows = with_front_silo(data_dir, credential_id, wrap_hex, |vfs| {
        vfs.list_passwords()
    })?;
    // No key means the silo was already open and the prompt asked for no
    // fingerprint, so a login marked to ask again is left out, as the app
    // itself would ask before showing it.
    let confirmed = !wrap_hex.is_empty();
    Ok(rows
        .iter()
        .filter_map(|row| serde_json::from_str::<serde_json::Value>(row).ok())
        .filter(|entry| is_login(entry) && !field(entry, "password").is_empty())
        .filter(|entry| confirmed || !asks_again(entry))
        .map(|entry| {
            serde_json::json!({
                "service": field(&entry, "service"),
                "username": field(&entry, "username"),
                "password": field(&entry, "password"),
                "url": field(&entry, "url"),
            })
        })
        .collect())
}

/// The host of a URL as entries store it, without `www.`. An entry saved
/// from an app holds `android://<certificate>@<package>`, so whatever sits
/// before the `@` is dropped and the package is the host.
pub(crate) fn host_of(url: &str) -> Option<String> {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host)
        .split(':')
        .next()?
        .trim()
        .to_lowercase();
    (!host.is_empty()).then(|| host.trim_start_matches("www.").to_string())
}

/// Scheme, host (as [`host_of`]) and port, with the scheme's default port
/// when none is written. Autofill fills only where all three match, so a
/// save that updated an `http://` login from an `https://` page left it
/// unable to fill there.
pub(crate) fn origin_of(url: &str) -> Option<(String, String, u16)> {
    let host = host_of(url)?;
    let scheme = url
        .split_once("://")
        .map_or("https".to_string(), |(s, _)| s.trim().to_lowercase());
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let authority = authority.rsplit_once('@').map_or(authority, |(_, a)| a);
    let written = authority
        .rsplit_once(':')
        .and_then(|(_, p)| p.parse::<u16>().ok());
    let port = written.unwrap_or(match scheme.as_str() {
        "https" => 443,
        "http" => 80,
        _ => 0,
    });
    Some((scheme, host, port))
}

/// `Native.autofillSave`: stores a login typed into another app. Updates
/// the password of a login for the same account when there is one, so a
/// changed password does not leave a stale twin behind.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_silentsilo_mobile_Native_autofillSave(
    mut env: JNIEnv,
    _class: JClass,
    data_dir: JString,
    credential_id: JString,
    wrap_key: JString,
    login: JString,
) -> jstring {
    let data_dir = text(&mut env, &data_dir);
    let credential_id = text(&mut env, &credential_id);
    let mut wrap_hex = text(&mut env, &wrap_key);
    let login = text(&mut env, &login);
    let result = save(Path::new(&data_dir), &credential_id, &wrap_hex, &login);
    zeroize::Zeroize::zeroize(&mut wrap_hex);
    match result {
        Ok(outcome) => answer(&mut env, serde_json::json!({ "saved": outcome })),
        Err(error) => answer(&mut env, serde_json::json!({ "error": error })),
    }
}

fn save(
    data_dir: &Path,
    credential_id: &str,
    wrap_hex: &str,
    login: &str,
) -> Result<&'static str, String> {
    let login: serde_json::Value = serde_json::from_str(login).map_err(|e| e.to_string())?;
    let (service, username, password, url) = (
        field(&login, "service").trim().to_string(),
        field(&login, "username").to_string(),
        field(&login, "password").to_string(),
        field(&login, "url").trim().to_string(),
    );
    // Only a trusted browser's site may replace a kept password; an app's
    // name is whatever the app says it is.
    let may_update = login
        .get("fromBrowser")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if password.is_empty() {
        return Err("There is no password to save.".into());
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let saved = with_front_silo_logged(
        data_dir,
        credential_id,
        wrap_hex,
        |vfs| {
            let same_account = |entry: &serde_json::Value| {
                // The same scheme, port and host or its www. twin, never a
                // subdomain, as autofill matches it.
                let same_place = match (origin_of(&url), origin_of(field(entry, "url"))) {
                    (Some(asked), Some(stored)) => asked == stored,
                    _ => {
                        !service.is_empty()
                            && field(entry, "service").eq_ignore_ascii_case(&service)
                    }
                };
                is_login(entry) && same_place && field(entry, "username") == username
            };
            let existing = vfs
                .list_passwords()?
                .iter()
                .filter_map(|row| serde_json::from_str::<serde_json::Value>(row).ok())
                .find(same_account);

            let (entry, outcome) = match existing {
                Some(entry) if field(&entry, "password") == password => {
                    return Ok(("unchanged", None));
                }
                Some(mut entry) if may_update => {
                    // The password it replaces stays in the entry's history,
                    // as an edit in the app would keep it.
                    crate::history::keep_version(&mut entry, crate::history::policy(data_dir));
                    entry["password"] = password.clone().into();
                    entry["updated_at"] = now.into();
                    (entry, "updated")
                }
                _ => (
                    serde_json::json!({
                        "id": Uuid::new_v4().to_string(),
                        "service": if service.is_empty() { host_of(&url).unwrap_or_default() } else { service.clone() },
                        "username": username,
                        "password": password,
                        "url": url,
                        "notes": "",
                        "category": "General",
                        "created_at": now,
                        "updated_at": now,
                        "type": "login",
                    }),
                    "new",
                ),
            };
            let id = entry
                .get("id")
                .and_then(|v| v.as_str())
                .and_then(|v| Uuid::parse_str(v).ok())
                .ok_or_else(|| {
                    silentsilo_core::CoreError::Database("the entry has no id".into())
                })?;
            vfs.upsert_password(id, &entry.to_string())?;
            Ok((outcome, Some((id, field(&entry, "service").to_string()))))
        },
        |(outcome, changed)| {
            let (id, label) = changed.as_ref()?;
            let code = if *outcome == "new" {
                crate::audit::codes::ENTRY_CREATED
            } else {
                crate::audit::codes::ENTRY_EDITED
            };
            Some(crate::audit::event(code).on(id.to_string(), label.clone()))
        },
    )?;
    Ok(saved.0)
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_save_updates_only_a_login_for_the_same_scheme_and_port() {
        assert_eq!(
            origin_of("https://www.bank.example/login"),
            origin_of("https://bank.example")
        );
        assert_eq!(
            origin_of("https://bank.example:443/"),
            origin_of("https://bank.example")
        );
        assert_ne!(
            origin_of("https://bank.example"),
            origin_of("http://bank.example")
        );
        assert_ne!(
            origin_of("https://bank.example"),
            origin_of("https://bank.example:8443")
        );
        assert_eq!(origin_of("bank.example"), origin_of("https://bank.example"));
    }
    use super::{host_of, origin_of};

    #[test]
    fn hosts() {
        assert_eq!(
            host_of("https://www.example.com/in"),
            Some("example.com".into())
        );
        assert_eq!(
            host_of("https://example.com:8443"),
            Some("example.com".into())
        );
        assert_eq!(
            host_of("android://com.example.app"),
            Some("com.example.app".into())
        );
        assert_eq!(
            host_of("android://KZ0h6Q@com.example.app"),
            Some("com.example.app".into())
        );
        assert_eq!(host_of(""), None);
        // A subdomain is another place; only the www. twin is the same one.
        assert_ne!(host_of("https://login.example.com"), host_of("example.com"));
        assert_eq!(host_of("http://www.example.com"), host_of("example.com"));
    }
}
