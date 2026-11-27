//! The unlock password on the phone: set, changed and removed, unlocked and
//! joined with, and typed again where this phone's key would be asked for
//! on a phone that has none.
//!
//! The rules are core's (`silentsilo_app::flows`), as on desktop. The
//! password arrives as a `String` and goes into `Zeroizing` at once; it is
//! never logged or kept past the call.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use silentsilo_app::{Action, AppState, StoreConfigInput, flows};
use silentsilo_core::VaultMeta;
use silentsilo_store::ObjectStore;
use silentsilo_vault::SiloEntry;
use silentsilo_vault::password::{PasswordStrength, assess_password, load_password_envelope};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::commands::{active_silo, host, wake_sync};

/// A question for the password, open until the app answers.
struct Ask {
    id: u64,
    answer: tokio::sync::oneshot::Sender<Option<Zeroizing<String>>>,
}

/// Where the app's answer to the open question goes.
#[derive(Default)]
pub struct PasswordAsk(Mutex<Option<Ask>>);

static NEXT_ASK: AtomicU64 = AtomicU64::new(1);
const ASK_FOR: Duration = Duration::from_secs(180);
const ASK_TRIES: u32 = 3;

const LAST_WAY_IN: &str = silentsilo_core::coded!(
    "err.password_last_way_in",
    "The password is this silo's only way in besides the recovery code. Add a key first."
);

const ASK_CANCELLED: &str = silentsilo_core::coded!(
    "err.password_ask_cancelled",
    "The password was not given, so nothing changed."
);

fn keys_of(
    state: &AppState,
    silo: Uuid,
) -> Result<(silentsilo_crypto::MasterDek, silentsilo_crypto::ContentKek), String> {
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions
        .get(&silo)
        .ok_or_else(|| "Unlock the silo first.".to_string())?;
    Ok((session.dek.clone(), session.kek.clone()))
}

/// Drops the open question, for a lock: the sheet closes and the command
/// waiting on it gives up instead of going on against a locked silo.
pub fn cancel_ask(app: &AppHandle) {
    let open = app
        .state::<PasswordAsk>()
        .0
        .lock()
        .ok()
        .and_then(|mut open| open.take());
    if let Some(ask) = open {
        let _ = ask.answer.send(None);
        let _ = app.emit("password-confirm-done", ask.id);
    }
}

/// The wait the wrong tries impose, as a refusal, if one is on.
fn tries_wait(silo: Uuid) -> Result<(), String> {
    let left = load_tries(silo).left(now());
    if left > 0 {
        return Err(format!(
            "Too many wrong passwords. Try again in {left} seconds.\u{1f}err.password_wait\u{1f}{{\"seconds\":\"{left}\"}}"
        ));
    }
    Ok(())
}

/// One more wrong password for `silo`, typed to unlock or to confirm.
fn note_wrong(silo: Uuid) {
    save_tries(silo, &load_tries(silo).after_wrong(now()));
}

/// Asks the app for the unlock password and checks it against the open
/// silo: the counterpart of the fingerprint on a phone with no key. Wrong
/// answers count with the unlock screen's, so confirming is no faster way
/// to guess it.
pub async fn ask_password(app: &AppHandle, silo: &SiloEntry) -> Result<(), String> {
    let state = app.state::<AppState>();
    let (dek, kek) = keys_of(&state, silo.id)?;
    tries_wait(silo.id)?;
    let slot = app.state::<PasswordAsk>();
    let lock = app.state::<crate::background::BackgroundLock>();
    lock.on_screen().await;
    // Copying it from a password manager leaves the app for a moment.
    let _prompt = lock.prompt_for(ASK_FOR.as_secs());
    for attempt in 0..ASK_TRIES {
        let id = NEXT_ASK.fetch_add(1, Ordering::Relaxed);
        let (answer, waiting) = tokio::sync::oneshot::channel();
        if let Ok(mut open) = slot.0.lock() {
            *open = Some(Ask { id, answer });
        }
        let _ = app.emit(
            "password-confirm",
            serde_json::json!({ "id": id, "retry": attempt > 0 }),
        );
        let password = match tokio::time::timeout(ASK_FOR, waiting).await {
            Ok(Ok(Some(password))) => password,
            _ => {
                if let Ok(mut open) = slot.0.lock()
                    && open.as_ref().is_some_and(|ask| ask.id == id)
                {
                    *open = None;
                }
                let _ = app.emit("password-confirm-done", id);
                return Err(ASK_CANCELLED.into());
            }
        };
        let (root, kek, dek) = (silo.path.clone(), kek.clone(), dek.clone());
        let checked = tauri::async_runtime::spawn_blocking(move || {
            flows::check_password(&root, &password, &kek, &dek)
        })
        .await
        .map_err(|e| e.to_string())?;
        match checked {
            Ok(()) => {
                save_tries(silo.id, &Tries::default());
                let _ = app.emit("password-confirm-done", id);
                return Ok(());
            }
            Err(e) if flows::is_wrong_password(&e) => {
                note_wrong(silo.id);
                let waiting = tries_wait(silo.id);
                if attempt + 1 < ASK_TRIES && waiting.is_ok() {
                    continue;
                }
                let _ = app.emit("password-confirm-done", id);
                return Err(waiting.err().unwrap_or(e));
            }
            Err(e) => {
                let _ = app.emit("password-confirm-done", id);
                return Err(e);
            }
        }
    }
    Err(ASK_CANCELLED.into())
}

/// The app's answer to a `password-confirm`: the password, or `None` for
/// cancel. An answer to a question no longer open is ignored.
#[tauri::command]
pub fn password_confirm_answer(slot: State<'_, PasswordAsk>, id: u64, password: Option<String>) {
    let password = password.map(Zeroizing::new);
    if let Ok(mut open) = slot.0.lock()
        && open.as_ref().is_some_and(|ask| ask.id == id)
        && let Some(ask) = open.take()
    {
        let _ = ask.answer.send(password);
    }
}

#[derive(serde::Serialize)]
pub struct PasswordStatus {
    set: bool,
    created_at: Option<i64>,
    /// Removing it is allowed: a key opens the silo on this phone.
    removable: bool,
    /// This phone has a key of its own for the silo that still works.
    phone_key: bool,
}

#[tauri::command]
pub async fn password_status(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<PasswordStatus, String> {
    let silo = active_silo(&state)?;
    let envelope = load_password_envelope(&silo.path).ok();
    let phone_key = crate::presence::usable_phone_key(&app, &silo)
        .await
        .is_some();
    let usable = phone_key || crate::presence::proven_security_key(&silo.path);
    Ok(PasswordStatus {
        set: envelope.is_some(),
        created_at: envelope.map(|e| e.created_at),
        removable: usable && flows::key_opens_here(&silo.path),
        phone_key,
    })
}

fn context_for(silo: &SiloEntry) -> Vec<String> {
    flows::password_context(&silo.path, &silo.name, &[])
}

#[derive(serde::Serialize)]
pub struct Assessment {
    strength: &'static str,
    malformed: bool,
}

/// The live meter: the same check `password_set` enforces.
#[tauri::command(async)]
pub fn password_assess(state: State<'_, AppState>, password: String) -> Result<Assessment, String> {
    let password = Zeroizing::new(password);
    let silo = active_silo(&state)?;
    let context = context_for(&silo);
    let inputs: Vec<&str> = context.iter().map(String::as_str).collect();
    Ok(Assessment {
        strength: match assess_password(&password, &inputs).strength {
            PasswordStrength::Refused => "refused",
            PasswordStrength::Weak => "weak",
            PasswordStrength::Strong => "strong",
        },
        malformed: silentsilo_vault::password::check_password_shape(&password).is_err(),
    })
}

/// Sets the unlock password, or changes it. A change asks for the current
/// one typed again (or this phone's key), whatever was confirmed before; the
/// first password of a silo still being made asks for nothing.
#[tauri::command]
pub async fn password_set(
    app: AppHandle,
    state: State<'_, AppState>,
    password: String,
    confirmed_weak: bool,
) -> Result<(), String> {
    let password = Zeroizing::new(password);
    let silo = active_silo(&state)?;
    let was_set = flows::has_password(&silo.path);
    if was_set {
        crate::presence::confirm(&app, &state, &silo, Action::PasswordChange).await?;
    } else {
        crate::presence::require(&app, &state, &silo, Action::PasswordChange).await?;
    }
    let (dek, kek) = keys_of(&state, silo.id)?;
    let store = silentsilo_vault::load_s3_config(silo.id).and_then(|c| c.open().ok());
    let stores: Vec<&dyn ObjectStore> = store.iter().map(|s| &**s).collect();
    flows::set_unlock_password(
        flows::OpenSilo {
            root: &silo.path,
            vault_id: silo.id,
            dek: &dek,
            kek: &kek,
        },
        &stores,
        &password,
        &context_for(&silo),
        confirmed_weak,
        silentsilo_vault::Authority::Machine,
    )
    .await?;
    app.state::<crate::presence::Presence>().note(silo.id);
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::PASSWORD_SET)
            .with("now", if was_set { "changed" } else { "set" }),
    )
    .await?;
    wake_sync(&app, [silo.id]);
    Ok(())
}

/// Removes the unlock password from storage and from the phone. Refused,
/// before anything is asked, while no key opens the silo on this phone.
#[tauri::command]
pub async fn password_remove(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let silo = active_silo(&state)?;
    if !flows::has_password(&silo.path) {
        return Ok(());
    }
    let usable = crate::presence::key_usable_here(&app, &silo).await;
    if !usable || !flows::key_opens_here(&silo.path) {
        return Err(LAST_WAY_IN.into());
    }
    crate::presence::confirm(&app, &state, &silo, Action::PasswordChange).await?;
    let (_, kek) = keys_of(&state, silo.id)?;
    let targets: Vec<(Box<dyn ObjectStore>, bool)> = silentsilo_vault::load_targets(silo.id)
        .into_iter()
        .filter_map(|t| Some((t.config.open().ok()?, t.role.allows_delete())))
        .collect();
    let pairs: Vec<(&dyn ObjectStore, bool)> = targets.iter().map(|(s, d)| (&**s, *d)).collect();
    flows::remove_unlock_password(&silo.path, &kek, &pairs, usable).await?;
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::PASSWORD_REMOVED),
    )
    .await?;
    Ok(())
}

const FREE_TRIES: u32 = 5;
const WAITS: [i64; 3] = [30, 60, 300];

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Tries {
    wrong: u32,
    until: i64,
}

impl Tries {
    /// The record after one more wrong password at `now`.
    fn after_wrong(&self, now: i64) -> Tries {
        let wrong = self.wrong + 1;
        Tries {
            wrong,
            until: now + wait_after(wrong),
        }
    }

    /// Seconds still to wait at `now`.
    fn left(&self, now: i64) -> i64 {
        self.until - now
    }
}

fn tries_path(silo: Uuid) -> Option<std::path::PathBuf> {
    Some(
        crate::background::data_dir()?
            .join("unlock-tries")
            .join(format!("{silo}.json")),
    )
}

fn load_tries(silo: Uuid) -> Tries {
    tries_path(silo)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_tries(silo: Uuid, tries: &Tries) {
    if let Some(path) = tries_path(silo) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(bytes) = serde_json::to_vec(tries) {
            let _ = std::fs::write(path, bytes);
        }
    }
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn wait_after(wrong: u32) -> i64 {
    if wrong < FREE_TRIES {
        return 0;
    }
    WAITS[((wrong - FREE_TRIES) as usize).min(WAITS.len() - 1)]
}

/// Unlocks the open silo with the unlock password: this phone's copy of
/// the envelope, then storage's for a password changed elsewhere. After
/// five wrong ones each try waits longer, across restarts.
#[tauri::command]
pub async fn vault_unlock_with_password(
    app: AppHandle,
    state: State<'_, AppState>,
    password: String,
) -> Result<VaultMeta, String> {
    let password = Zeroizing::new(password);
    let silo = active_silo(&state)?;
    tries_wait(silo.id)?;
    let opened = {
        let (root, password) = (silo.path.clone(), password.clone());
        tauri::async_runtime::spawn_blocking(move || {
            flows::open_with_password(root, &password, silo.id)
        })
        .await
        .map_err(|e| e.to_string())?
    };
    let opened = match opened {
        Err(e) if flows::is_wrong_password(&e) => {
            let store = silentsilo_vault::load_s3_config(silo.id).and_then(|c| c.open().ok());
            let stored = match store {
                Some(store) => {
                    match silentsilo_sync::unlock_password::fetch_password_envelope(&*store).await {
                        Ok(silentsilo_sync::unlock_password::StoredPassword::Envelope(
                            envelope,
                        )) => Some(envelope),
                        _ => None,
                    }
                }
                None => None,
            };
            match stored {
                Some(envelope) => {
                    let (root, password) = (silo.path.clone(), password.clone());
                    tauri::async_runtime::spawn_blocking(move || {
                        flows::open_with_stored_password(root, &envelope, &password, silo.id)
                    })
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|_| e)
                }
                None => Err(e),
            }
        }
        other => other,
    };
    let (session, meta) = match opened {
        Ok(opened) => opened,
        Err(e) => {
            if flows::is_wrong_password(&e) {
                note_wrong(silo.id);
            }
            return Err(e);
        }
    };
    save_tries(silo.id, &Tries::default());
    state.open_session(&host(&app), silo.id, session)?;
    wake_sync(&app, [silo.id]);
    app.state::<crate::presence::Presence>().opened(silo.id);
    crate::audit::set_unlocked_with_password(&state, silo.id);
    crate::audit::start_by_default_off_thread(&app, silo.id).await;
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::UNLOCKED).with("by", crate::audit::VIA_PASSWORD),
    )
    .await?;
    Ok(meta)
}

/// Sets this phone up with a silo from its storage, opened with the unlock
/// password. The envelope's tags are checked before anything is made.
#[tauri::command]
pub async fn vault_join_with_password(
    app: AppHandle,
    state: State<'_, AppState>,
    config: StoreConfigInput,
    password: String,
    name: String,
) -> Result<VaultMeta, String> {
    let password = Zeroizing::new(password);
    let described = crate::cloud::describe(config, None)?;
    let join = flows::password_join_begin(&*described.store, &password).await?;
    let id = join.vault_id;
    let meta = crate::commands::finish_join(
        &app,
        &state,
        &described.config,
        &*described.store,
        join,
        &name,
    )
    .await?;
    described.adopt().await?;
    crate::audit::set_unlocked_with_password(&state, id);
    Ok(meta)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn five_wrong_passwords_are_free_and_then_each_waits_longer() {
        for wrong in 0..5 {
            assert_eq!(wait_after(wrong), 0);
        }
        assert_eq!(wait_after(5), 30);
        assert_eq!(wait_after(6), 60);
        assert_eq!(wait_after(9), 300);
    }

    #[test]
    fn wrong_confirmations_run_into_the_same_wait_as_unlocking() {
        let mut tries = Tries::default();
        for _ in 0..4 {
            tries = tries.after_wrong(1_000);
            assert!(tries.left(1_000) <= 0);
        }
        tries = tries.after_wrong(1_000);
        assert_eq!(tries.left(1_000), 30);
        assert!(tries.left(1_030) <= 0);
        assert_eq!(tries.after_wrong(1_030).left(1_030), 60);
    }
}
