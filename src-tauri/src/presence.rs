//! Asking for this phone's fingerprint or face again, where the silo being
//! open is not enough: the secrets of an entry marked to ask first, and
//! anything that lets someone in later (a new recovery code, a key added or
//! removed, another place for the silo's backup). The silo being open proves
//! who opened it, not who holds the phone now.
//!
//! What is asked is core's rule (`silentsilo_app::confirmation_for`), as on
//! desktop: this phone's own key when it has one that still works, else the
//! unlock password typed again, and nothing in a session the recovery code
//! opened. Every answer is kept here, not in the page, and every lock
//! forgets them.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use silentsilo_app::{Action, AppState, Confirmation, DeviceMeans, Unlocked, flows};
use silentsilo_vault::SiloEntry;
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use crate::background::since_boot;

/// How long one confirmation shows a protected entry, as on desktop.
pub const ENTRY_GRACE: Duration = Duration::from_secs(3 * 60);

/// How long an unlock or a confirmation counts as the owner being here for
/// a change that lets someone in later. Long enough for the steps of making
/// a silo, short enough that a phone handed over later asks again. Kept on
/// the clock that counts sleep, which core's `Instant` does not.
const FRESH: Duration = Duration::from_secs(2 * 60);

const NO_PHONE_KEY: &str = silentsilo_core::coded!(
    "err.confirm_needs_phone_key",
    "This phone has no key for this silo, so it cannot confirm it is you. Add one under Keys."
);

pub(crate) const CONFIRM_BY_UNLOCKING: &str = silentsilo_core::coded!(
    "err.confirm_by_unlocking",
    "Confirm it is you first: lock the silo, unlock it again, then try again."
);

#[derive(Default)]
struct Answers {
    /// Each silo and when its owner last proved being here.
    silos: HashMap<Uuid, Duration>,
    /// Protected entries confirmed, by silo and entry, with when.
    entries: HashMap<(Uuid, Uuid), Duration>,
}

#[derive(Default)]
pub struct Presence(Mutex<Answers>);

impl Presence {
    /// The owner proved being here just now: a prompt passed.
    pub fn note(&self, silo: Uuid) {
        if let Ok(mut answers) = self.0.lock() {
            answers.silos.insert(silo, since_boot());
        }
    }

    /// The silo was just unlocked. Entries confirmed while it was open
    /// before count no more, whatever closed it.
    pub fn opened(&self, silo: Uuid) {
        if let Ok(mut answers) = self.0.lock() {
            answers.entries.retain(|(s, _), _| *s != silo);
            answers.silos.insert(silo, since_boot());
        }
    }

    fn note_entry(&self, silo: Uuid, entry: Uuid) {
        if let Ok(mut answers) = self.0.lock() {
            let now = since_boot();
            answers.silos.insert(silo, now);
            answers.entries.insert((silo, entry), now);
        }
    }

    /// For a lock: nothing confirmed before it counts after it.
    pub fn forget(&self, silo: Uuid) {
        if let Ok(mut answers) = self.0.lock() {
            answers.silos.remove(&silo);
            answers.entries.retain(|(s, _), _| *s != silo);
        }
    }

    pub fn forget_all(&self) {
        if let Ok(mut answers) = self.0.lock() {
            *answers = Answers::default();
        }
    }

    fn fresh(&self, silo: Uuid) -> bool {
        self.0.lock().ok().is_some_and(|answers| {
            answers
                .silos
                .get(&silo)
                .is_some_and(|at| since_boot().saturating_sub(*at) < FRESH)
        })
    }

    fn entry_shown(&self, silo: Uuid, entry: Uuid) -> bool {
        self.0.lock().ok().is_some_and(|answers| {
            answers
                .entries
                .get(&(silo, entry))
                .is_some_and(|at| since_boot().saturating_sub(*at) < ENTRY_GRACE)
        })
    }
}

fn silo_is_open(state: &AppState, silo: Uuid) -> Result<(), String> {
    if state
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(&silo)
    {
        Ok(())
    } else {
        Err("Unlock the silo first.".into())
    }
}

/// Whether a key in the state the phone reports still answers. One retired
/// by a fingerprint change, or gone, confirms nothing; one the phone could
/// not be asked about is tried, and its prompt says what is wrong.
fn phone_key_works(state: Option<&str>) -> bool {
    !matches!(state, Some("invalidated" | "missing"))
}

/// This phone's own key for the silo, when the phone can still use it.
/// Another device's key of the same kind, taken in from storage, is not it.
pub(crate) async fn usable_phone_key(app: &AppHandle, silo: &SiloEntry) -> Option<String> {
    let id = crate::commands::this_phone_key(app, silo)?;
    let state = app
        .state::<crate::device_key::DeviceKey<tauri::Wry>>()
        .key_state(&id)
        .await;
    phone_key_works(state.as_deref().ok()).then_some(id)
}

/// A security key that unlocked the silo on this phone, with its envelope.
pub(crate) fn proven_security_key(root: &std::path::Path) -> bool {
    silentsilo_vault::load_fido_keys(root).is_ok_and(|keys| {
        keys.usable().any(|k| {
            k.kind == silentsilo_vault::KIND_FIDO2
                && !k.platform
                && !k.unconfirmed
                && !k.wrapped_dek.is_empty()
        })
    })
}

/// Whether a key opens the silo on this phone: its own key, still working,
/// or a security key proven here. The answer core's password removal takes.
pub(crate) async fn key_usable_here(app: &AppHandle, silo: &SiloEntry) -> bool {
    usable_phone_key(app, silo).await.is_some() || proven_security_key(&silo.path)
}

/// How this phone confirms an action.
#[derive(Debug, PartialEq, Eq)]
enum Asking {
    /// Nothing: everyday work, or a session the recovery code opened.
    Nothing,
    /// This phone's own key, by credential id.
    PhoneKey(String),
    /// The unlock password typed again.
    Password,
    /// Nothing on this phone can confirm it.
    Refused,
}

/// Core's rule in this phone's terms. The phone confirms with its own key
/// only, so a silo with neither that key nor a password is refused, where
/// core asks nothing: `require` lets a silo still being made through first.
fn asking(
    action: Action,
    unlocked: &Unlocked,
    phone_key: Option<String>,
    password: bool,
) -> Asking {
    let means = DeviceMeans {
        usable_key: phone_key.is_some(),
        password,
    };
    match silentsilo_app::confirmation_for(action, unlocked, means) {
        Confirmation::KeyTouch => phone_key.map_or(Asking::Refused, Asking::PhoneKey),
        Confirmation::PasswordTyped => Asking::Password,
        Confirmation::None if action == Action::Everyday || *unlocked == Unlocked::RecoveryCode => {
            Asking::Nothing
        }
        Confirmation::None => Asking::Refused,
    }
}

/// The fingerprint or face prompt on this phone's key. Counts only if the
/// key it releases opens this silo's key, as on desktop, so any unlocked
/// phone prompt is not enough.
async fn ask_phone_key(app: &AppHandle, silo: &SiloEntry, id: &str) -> Result<(), String> {
    app.state::<crate::background::BackgroundLock>()
        .on_screen()
        .await;
    let unlocked = app
        .state::<crate::device_key::DeviceKey<tauri::Wry>>()
        .unlock(&silo.id.to_string(), &[id.to_string()])
        .await?;
    let wrap_key: [u8; 32] = hex::decode(&unlocked.wrap_key)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| "The phone returned an unreadable key.".to_string())?;
    let keys = silentsilo_vault::load_fido_keys(&silo.path).map_err(|e| e.to_string())?;
    let stored = keys
        .active()
        .find(|k| k.credential_id == unlocked.credential_id)
        .ok_or_else(|| "That key is not enrolled on this silo.".to_string())?;
    silentsilo_vault::unwrap_dek_hex(&stored.wrapped_dek, &wrap_key)
        .map(|_| ())
        .map_err(|_| "That key could not confirm it is you.".to_string())
}

/// Asks what `action` needs, `refused` when nothing here can answer. True
/// when something was asked and passed. A lock while it was up ends what it
/// was for, so the silo must still be open after.
async fn ask(
    app: &AppHandle,
    state: &AppState,
    silo: &SiloEntry,
    action: Action,
    refused: &str,
) -> Result<bool, String> {
    let phone_key = usable_phone_key(app, silo).await;
    let password = flows::has_password(&silo.path);
    match asking(action, &state.unlocked(silo.id), phone_key, password) {
        Asking::Nothing => return Ok(false),
        Asking::PhoneKey(id) => ask_phone_key(app, silo, &id).await?,
        Asking::Password => crate::password::ask_password(app, silo, action).await?,
        Asking::Refused => return Err(refused.into()),
    }
    silo_is_open(state, silo.id)?;
    Ok(true)
}

/// Asks now, whatever was confirmed before.
pub async fn confirm(
    app: &AppHandle,
    state: &AppState,
    silo: &SiloEntry,
    action: Action,
) -> Result<(), String> {
    silo_is_open(state, silo.id)?;
    if ask(app, state, silo, action, NO_PHONE_KEY).await? {
        app.state::<Presence>().note(silo.id);
    }
    Ok(())
}

/// Before a change that lets someone in later. A silo opened or confirmed in
/// the last two minutes goes ahead; otherwise this phone's key is asked for.
/// A silo still being made, with no key and no backup storage yet, has
/// nothing to ask with and nothing to give away.
pub async fn require(
    app: &AppHandle,
    state: &AppState,
    silo: &SiloEntry,
    action: Action,
) -> Result<(), String> {
    silo_is_open(state, silo.id)?;
    let presence = app.state::<Presence>();
    if presence.fresh(silo.id) || crate::create::keyless(silo) {
        return Ok(());
    }
    if ask(app, state, silo, action, CONFIRM_BY_UNLOCKING).await? {
        presence.note(silo.id);
    }
    Ok(())
}

/// Before a protected entry's secrets leave Rust. One confirmation covers
/// the entry for a few minutes, and a prompt just passed covers a change
/// made to several entries at once.
pub async fn require_entry(
    app: &AppHandle,
    state: &AppState,
    silo: &SiloEntry,
    entry: Uuid,
) -> Result<(), String> {
    silo_is_open(state, silo.id)?;
    let presence = app.state::<Presence>();
    if presence.entry_shown(silo.id, entry) {
        return Ok(());
    }
    if ask(app, state, silo, Action::ProtectedEntry, NO_PHONE_KEY).await? {
        presence.note_entry(silo.id, entry);
    }
    Ok(())
}

/// Before a protected entry is deleted: confirmed in the last few minutes,
/// or the silo opened or confirmed just before, as for a delete of several
/// entries at once after one prompt.
pub async fn require_change(
    app: &AppHandle,
    state: &AppState,
    silo: &SiloEntry,
    entry: Uuid,
) -> Result<(), String> {
    silo_is_open(state, silo.id)?;
    let presence = app.state::<Presence>();
    if presence.entry_shown(silo.id, entry) || presence.fresh(silo.id) {
        return Ok(());
    }
    if ask(app, state, silo, Action::ProtectedEntry, NO_PHONE_KEY).await? {
        presence.note_entry(silo.id, entry);
    }
    Ok(())
}

/// The fingerprint again, for a change to several protected entries at once,
/// as `vault_reverify`.
#[tauri::command]
pub async fn vault_reverify(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let silo = crate::commands::active_silo(&state)?;
    confirm(&app, &state, &silo, Action::ProtectedEntry).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const LASTING: [Action; 7] = [
        Action::ProtectedEntry,
        Action::Export,
        Action::KeyChange,
        Action::RecoveryChange,
        Action::PasswordChange,
        Action::BackupOrLog,
        Action::Rotation,
    ];

    fn key() -> Option<String> {
        Some("ab".into())
    }

    #[test]
    fn this_phones_key_is_asked_when_it_works() {
        for action in LASTING {
            for unlocked in [
                Unlocked::Key("ab".into()),
                Unlocked::Password,
                Unlocked::Fresh,
            ] {
                for password in [true, false] {
                    assert_eq!(
                        asking(action, &unlocked, key(), password),
                        Asking::PhoneKey("ab".into())
                    );
                }
            }
        }
    }

    #[test]
    fn without_a_working_key_of_its_own_the_phone_asks_for_the_password() {
        // Another phone's key, or this one's retired by a fingerprint
        // change, reaches here as no key at all.
        for action in LASTING {
            for unlocked in [
                Unlocked::Key("cd".into()),
                Unlocked::Password,
                Unlocked::Fresh,
            ] {
                assert_eq!(asking(action, &unlocked, None, true), Asking::Password);
            }
        }
    }

    #[test]
    fn a_recovery_code_session_asks_for_nothing_not_even_the_password() {
        for action in LASTING {
            for (phone_key, password) in [(key(), true), (None, true), (None, false)] {
                assert_eq!(
                    asking(action, &Unlocked::RecoveryCode, phone_key, password),
                    Asking::Nothing
                );
            }
        }
    }

    #[test]
    fn a_password_session_asks_for_it_even_with_the_file_gone() {
        assert_eq!(
            asking(Action::KeyChange, &Unlocked::Password, None, false),
            Asking::Password
        );
    }

    #[test]
    fn nothing_to_ask_with_is_refused_not_waved_through() {
        for action in LASTING {
            for unlocked in [Unlocked::Key("cd".into()), Unlocked::Fresh] {
                assert_eq!(asking(action, &unlocked, None, false), Asking::Refused);
            }
        }
        assert_eq!(
            asking(Action::Everyday, &Unlocked::Fresh, None, false),
            Asking::Nothing
        );
    }

    #[test]
    fn a_retired_or_missing_phone_key_does_not_count() {
        assert!(phone_key_works(Some("ok")));
        assert!(!phone_key_works(Some("invalidated")));
        assert!(!phone_key_works(Some("missing")));
        assert!(phone_key_works(None));
    }

    fn security_key(unconfirmed: bool, platform: bool) -> silentsilo_vault::StoredFidoCredential {
        silentsilo_vault::StoredFidoCredential {
            kind: silentsilo_vault::KIND_FIDO2.into(),
            derivation: silentsilo_vault::DERIVATION_HMAC_V1.into(),
            policy: String::new(),
            credential_id: "0a0b".into(),
            public_key: String::new(),
            key_slot: 0,
            rp_id: "silentsilo.com".into(),
            label: "YubiKey".into(),
            wrapped_dek: "00".into(),
            platform,
            revoked: false,
            unconfirmed,
            followed: false,
        }
    }

    #[test]
    fn only_a_security_key_that_unlocked_here_opens_the_silo_here() {
        let check = |key| {
            let dir = tempfile::tempdir().unwrap();
            let keys = silentsilo_vault::StoredFidoKeys { keys: vec![key] };
            silentsilo_vault::save_fido_keys(
                dir.path(),
                &keys,
                silentsilo_vault::Authority::Machine,
            )
            .unwrap();
            proven_security_key(dir.path())
        };
        assert!(check(security_key(false, false)));
        // Came down from storage: anyone who can write there could plant it.
        assert!(!check(security_key(true, false)));
        // A computer's Windows Hello key does not travel to a phone.
        assert!(!check(security_key(false, true)));
        assert!(!proven_security_key(tempfile::tempdir().unwrap().path()));
    }
}
