//! Photo and contacts backup while the silo is locked.
//!
//! Set up while the silo is open: this phone gets a signing key, registers
//! it as a sender (sealed under the content KEK, so only a device holding
//! the silo can), and learns the inbox key. From then on the job in
//! `Backup.kt` (`Backup.swift` on the iPhone) seals each new photo to that
//! key and signs it, with no key that opens anything. Any unlocked device,
//! this phone included, imports what arrives. Formats: core FORMATS.md,
//! "The inbox".

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use silentsilo_app::AppState;
use silentsilo_sync::inbox::{self, INBOX_VERSION, SenderRecord};
use silentsilo_vault::{BackupTarget, TargetRole};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime, State};
use uuid::Uuid;

use crate::background::BackgroundLock;

/// What this phone needs to send to one silo, none of it secret.
#[derive(Serialize, Deserialize)]
struct SenderFile {
    vault_id: Uuid,
    sender_id: Uuid,
    key_id: Uuid,
    /// The inbox public key, uncompressed P-256, hex.
    inbox_public: String,
    /// This phone's name in the silo, for the folders items go to.
    #[serde(default = "this_phone")]
    label: String,
    /// The destination the phone sends to, where its sender was registered.
    /// Absent on a phone set up before 1.7, which keeps the rule it had.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target: Option<Uuid>,
}

fn this_phone() -> String {
    "This phone".into()
}

fn sender_path(data_dir: &Path) -> PathBuf {
    data_dir.join("backup-sender.json")
}

/// This phone's name in a silo: the label of its key there. Every folder
/// the phone sends to is named by it, so photos, contacts and shared files
/// land side by side.
pub fn phone_label(app: &AppHandle, silo: &silentsilo_vault::SiloEntry) -> String {
    crate::commands::this_phone_key(app, silo)
        .and_then(|credential_id| {
            silentsilo_vault::load_fido_keys(&silo.path)
                .ok()
                .and_then(|keys| {
                    keys.active()
                        .find(|k| k.credential_id == credential_id)
                        .map(|k| k.label.clone())
                })
        })
        .filter(|l| !l.trim().is_empty())
        .unwrap_or_else(this_phone)
}

/// The silo this phone sends backups to, if any.
pub fn sender_vault(data_dir: &Path) -> Option<Uuid> {
    read_sender(data_dir).map(|s| s.vault_id)
}

/// Written whole or not at all: a file cut short by the app being killed
/// read as no sender, which stopped phone backup and sharing for good.
fn write_sender(data_dir: &Path, file: &SenderFile) -> Result<(), String> {
    let path = sender_path(data_dir);
    let temp = path.with_extension("json.part");
    std::fs::write(&temp, serde_json::to_vec(file).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    std::fs::rename(&temp, &path).map_err(|e| e.to_string())
}

fn read_sender(data_dir: &Path) -> Option<SenderFile> {
    serde_json::from_slice(&std::fs::read(sender_path(data_dir)).ok()?).ok()
}

/// Where the phone sends: the destination its sender was registered on.
/// Gone from the list, nothing: phone backup stops and asks again, rather
/// than sending somewhere the sender is unknown. Before a destination was
/// recorded, the first ordinary one: a never-delete one never sees a
/// delete, so imported items would stay there for good.
fn send_target(data_dir: &Path, vault_id: Uuid) -> Option<BackupTarget> {
    send_target_among(data_dir, vault_id, silentsilo_vault::load_targets(vault_id))
}

/// [`send_target`] over a list already read: the rule itself, which the
/// tests reach without a keyring.
fn send_target_among(
    data_dir: &Path,
    vault_id: Uuid,
    targets: Vec<BackupTarget>,
) -> Option<BackupTarget> {
    let sender = read_sender(data_dir).filter(|s| s.vault_id == vault_id);
    match sender.as_ref().and_then(|s| s.target) {
        Some(id) => targets.into_iter().find(|t| t.config.target_id() == id),
        None => {
            let target = pick_ordinary(targets)?;
            // Set up before 1.7: pinned now, while the rule still names the
            // destination it was registered on, so removing that one later
            // stops phone backup instead of moving it.
            if let Some(mut sender) = sender {
                sender.target = Some(target.config.target_id());
                let _ = write_sender(data_dir, &sender);
            }
            Some(target)
        }
    }
}

/// Whether phone backup for `vault_id` sends to the destination `target`.
pub fn sends_to(data_dir: &Path, vault_id: Uuid, target: Uuid) -> bool {
    send_target(data_dir, vault_id).is_some_and(|t| t.config.target_id() == target)
}

/// Phone backup set up again with what it does now, after the destination
/// it sent to was removed: registered on another one, so it goes on.
pub async fn move_after_removal(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let now = backup_status(app.clone()).await?;
    let settings = BackupSettings {
        photos: now.photos,
        contacts: now.contacts,
        wifi_only: now.wifi_only,
        charging_only: now.charging_only,
        include_existing: false,
        videos: now.videos,
        folders: now.folders,
        remind: now.remind,
    };
    backup_configure(app, state, settings).await.map(|_| ())
}

/// Where a new sender is registered: the first ordinary destination, else
/// the first. A never-delete one never sees a delete, so imported items
/// would stay there for good. With the silo open, never-delete is also what
/// another device set on the destination (`with_roles`): one this phone
/// joined from is recorded here as ordinary.
fn first_ordinary(
    vault_id: Uuid,
    state: Option<&silentsilo_app::AppState>,
) -> Option<BackupTarget> {
    let targets = silentsilo_vault::load_targets(vault_id);
    let targets = match state {
        Some(state) => silentsilo_app::destination::with_roles(state, vault_id, targets),
        None => targets,
    };
    pick_ordinary(targets)
}

fn pick_ordinary(targets: Vec<BackupTarget>) -> Option<BackupTarget> {
    let at = targets
        .iter()
        .position(|t| t.role == TargetRole::Working)
        .unwrap_or(0);
    targets.into_iter().nth(at)
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    #[serde(default)]
    pub vault_id: String,
    #[serde(default)]
    pub photos: bool,
    #[serde(default)]
    pub contacts: bool,
    #[serde(default = "yes")]
    pub wifi_only: bool,
    #[serde(default)]
    pub charging_only: bool,
    #[serde(default)]
    pub sent: i64,
    #[serde(default)]
    pub last_run: i64,
    #[serde(default)]
    pub last_error: String,
    #[serde(default)]
    pub photos_allowed: bool,
    #[serde(default)]
    pub contacts_allowed: bool,
    #[serde(default)]
    pub videos: bool,
    #[serde(default)]
    pub videos_allowed: bool,
    /// Gallery folders backed up; empty means all of them.
    #[serde(default)]
    pub folders: Vec<String>,
    #[serde(default = "yes")]
    pub remind: bool,
    #[serde(default)]
    pub waiting: i64,
    /// iOS: access to the photos the user picked, not the whole library.
    #[serde(default)]
    pub photos_limited: bool,
    /// Photos and videos on the phone not sent yet, -1 when not known.
    #[serde(default = "unknown")]
    pub pending: i64,
    /// Whether the reminder can show at all.
    #[serde(default = "yes")]
    pub notifications_allowed: bool,
}

fn yes() -> bool {
    true
}

fn unknown() -> i64 {
    -1
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSettings {
    pub photos: bool,
    pub contacts: bool,
    pub wifi_only: bool,
    pub charging_only: bool,
    #[serde(default)]
    pub include_existing: bool,
    #[serde(default)]
    pub videos: bool,
    #[serde(default)]
    pub folders: Vec<String>,
    #[serde(default = "yes")]
    pub remind: bool,
}

#[cfg(target_os = "android")]
pub struct Backup<R: Runtime>(tauri::plugin::PluginHandle<R>);

#[cfg(not(target_os = "android"))]
pub struct Backup<R: Runtime>(std::marker::PhantomData<fn() -> R>);

impl<R: Runtime> Backup<R> {
    async fn call<T: serde::de::DeserializeOwned>(
        &self,
        command: &str,
        payload: serde_json::Value,
    ) -> Result<T, String> {
        #[cfg(target_os = "android")]
        {
            self.0
                .run_mobile_plugin_async(command, payload)
                .await
                .map_err(|e| e.to_string())
        }
        #[cfg(target_os = "ios")]
        {
            let command = command.to_string();
            let answer = tauri::async_runtime::spawn_blocking(move || {
                crate::ios::backup_call(&command, &payload)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::from_value(answer).map_err(|e| e.to_string())
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let _ = (command, payload);
            Err("This build has no background backup.".into())
        }
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("backup")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    api.register_android_plugin("com.silentsilo.mobile", "BackupPlugin")?;
                app.manage(Backup(handle));
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = api;
                app.manage(Backup::<R>(std::marker::PhantomData));
            }
            Ok(())
        })
        .build()
}

fn plugin(app: &AppHandle) -> State<'_, Backup<tauri::Wry>> {
    app.state::<Backup<tauri::Wry>>()
}

#[tauri::command]
pub async fn backup_status(app: AppHandle) -> Result<BackupStatus, String> {
    plugin(&app).call("status", serde_json::json!({})).await
}

/// Turns backup on or changes what it does. Needs the silo open: the first
/// time, registering this phone as a sender takes the content KEK.
#[tauri::command]
pub async fn backup_configure(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: BackupSettings,
) -> Result<BackupStatus, String> {
    if !settings.photos && !settings.videos && !settings.contacts {
        return backup_disable(app, state).await;
    }
    let silo = crate::commands::active_silo(&state)?;
    let kek = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .ok_or_else(|| "Unlock the silo first.".to_string())?
            .kek
            .clone()
    };
    let credential_id = crate::commands::this_phone_key(&app, &silo).ok_or_else(|| {
        silentsilo_core::coded!(
            "err.backup_needs_phone_key",
            "Phone backup needs this phone's key. Add it under Keys, then turn backup on."
        )
        .to_string()
    })?;

    // The permission dialog pauses the app; that is not leaving it.
    let allowed: BackupStatus = {
        let lock = app.state::<BackgroundLock>();
        let _prompt = lock.prompt();
        plugin(&app)
            .call(
                "requestAccess",
                serde_json::json!({
                    "photos": settings.photos,
                    "videos": settings.videos,
                    "contacts": settings.contacts,
                    "remind": settings.remind,
                }),
            )
            .await?
    };
    if settings.photos && !allowed.photos_allowed {
        return Err(
            "Photos were not allowed. Allow them in the phone's settings for SilentSilo.".into(),
        );
    }
    if settings.videos && !allowed.videos_allowed {
        return Err(
            "Videos were not allowed. Allow them in the phone's settings for SilentSilo.".into(),
        );
    }
    if settings.contacts && !allowed.contacts_allowed {
        return Err(
            "Contacts were not allowed. Allow them in the phone's settings for SilentSilo.".into(),
        );
    }

    let data_dir = crate::paths::data_dir(&app)?;
    let label = phone_label(&app, &silo);

    // Registered again when the destination it was registered on is gone:
    // a sender is known only where it was registered.
    if read_sender(&data_dir).is_none_or(|s| s.vault_id != silo.id)
        || send_target(&data_dir, silo.id).is_none()
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Key {
            public_key: String,
        }
        let key: Key = plugin(&app)
            .call(
                "senderKey",
                serde_json::json!({ "vaultId": silo.id.to_string() }),
            )
            .await?;
        let target = first_ordinary(silo.id, Some(&state))
            .ok_or_else(|| "This silo has no backup storage set up.".to_string())?;
        let store = target.config.open().map_err(|e| e.to_string())?;
        let (key_id, inbox_public) = inbox::ensure_inbox_key(&*store, &kek)
            .await
            .map_err(|e| e.to_string())?;
        let sender_id = Uuid::new_v4();
        inbox::register_sender(
            &*store,
            &kek,
            &SenderRecord {
                version: INBOX_VERSION,
                sender_id,
                public_key: key.public_key,
                credential_id,
                label: label.clone(),
                created_at: now(),
            },
        )
        .await
        .map_err(|e| e.to_string())?;
        let file = SenderFile {
            vault_id: silo.id,
            sender_id,
            key_id,
            inbox_public: hex::encode(inbox_public),
            label: label.clone(),
            target: Some(target.config.target_id()),
        };
        write_sender(&data_dir, &file)?;
    } else if let Some(mut file) = read_sender(&data_dir)
        && file.label != label
    {
        // One name for every folder this phone sends to: photos and
        // contacts take it from the job's settings, shared files from here.
        file.label = label.clone();
        let _ = write_sender(&data_dir, &file);
    }

    plugin(&app)
        .call(
            "configure",
            serde_json::json!({
                "vaultId": silo.id.to_string(),
                "label": label,
                "photos": settings.photos,
                "contacts": settings.contacts,
                "wifiOnly": settings.wifi_only,
                "chargingOnly": settings.charging_only,
                "includeExisting": settings.include_existing,
                "videos": settings.videos,
                "folders": settings.folders,
                "remind": settings.remind,
            }),
        )
        .await
}

/// Points this phone's sender at `credential_id`, its new key for the silo,
/// when it sends to that silo. The sender is accepted only while the key it
/// names is in storage, so a key replaced without this would stop backup.
/// The new key's envelope is published first, then the sender record is
/// written again under the same id and signing key. Nothing to do when this
/// phone sends to no silo, or to another.
pub async fn move_sender_to_key(
    app: &AppHandle,
    silo: &silentsilo_vault::SiloEntry,
    kek: &silentsilo_crypto::ContentKek,
    credential_id: &str,
) -> Result<(), String> {
    let data_dir = crate::paths::data_dir(app)?;
    let Some(file) = read_sender(&data_dir).filter(|s| s.vault_id == silo.id) else {
        return Ok(());
    };
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Key {
        public_key: String,
    }
    let key: Key = plugin(app)
        .call(
            "senderKey",
            serde_json::json!({ "vaultId": silo.id.to_string() }),
        )
        .await?;
    // The destination it sent to is gone: nothing to move, and turning phone
    // backup on again registers it anew. Not a reason to keep an old key.
    let Some(target) = send_target(&data_dir, silo.id) else {
        return Ok(());
    };
    let store = target.config.open().map_err(|e| e.to_string())?;
    let keys = silentsilo_vault::load_fido_keys(&silo.path).map_err(|e| e.to_string())?;
    silentsilo_sync::publish_key_envelopes(&*store, &keys, false)
        .await
        .map_err(|e| e.to_string())?;
    inbox::register_sender(
        &*store,
        kek,
        &SenderRecord {
            version: INBOX_VERSION,
            sender_id: file.sender_id,
            public_key: key.public_key,
            credential_id: credential_id.to_string(),
            label: file.label,
            created_at: now(),
        },
    )
    .await
    .map_err(|e| e.to_string())
}

/// Stops backup and forgets the signing key. The sender record is removed
/// from storage when storage answers; if it does not, the record stays
/// harmless, because the key that could sign for it is gone.
#[tauri::command]
pub async fn backup_disable(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<BackupStatus, String> {
    let _ = state;
    stop(&app).await
}

pub async fn stop(app: &AppHandle) -> Result<BackupStatus, String> {
    let data_dir = crate::paths::data_dir(app)?;
    if let Some(sender) = read_sender(&data_dir) {
        if let Some(target) = send_target(&data_dir, sender.vault_id)
            && let Ok(store) = target.config.open()
        {
            let _ = inbox::remove_sender(&*store, sender.sender_id).await;
        }
        let _ = std::fs::remove_file(sender_path(&data_dir));
    }
    plugin(app).call("disable", serde_json::json!({})).await
}

// ── Items that went missing ─────────────────────────────────────────
//
// Sending is not arriving: storage can lose an item before any device
// imports it. The phone keeps a ledger of what it sent; once the silo is
// open here, an item the silo knows is done, and one that is neither in the
// silo nor still in the inbox is sent again from the phone. The item id is
// the same, so an item that did arrive after all is skipped, never doubled.

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Sent {
    item_id: Uuid,
    /// `photo` or `contacts`.
    kind: String,
    /// What `Backup.kt` needs to send it again: `<media id>:<date added>`
    /// for a photo, the vCard hash for contacts.
    reference: String,
    sent_at: i64,
    /// Found in neither place by the last check. Lost only when the next
    /// check agrees: an import finishing elsewhere during this device's pass
    /// takes the item from the inbox before its record reaches here.
    #[serde(default)]
    missing: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Ledger {
    /// The silo these items went to. Another one's ledger is not this
    /// one's: checked against it, every item would read as lost and be sent
    /// into the wrong silo.
    #[serde(default)]
    vault_id: Option<Uuid>,
    #[serde(default)]
    sent: Vec<Sent>,
    /// Missing items the job has not sent again yet.
    #[serde(default)]
    resend: Vec<Sent>,
}

/// The job and the app run in one process and both write the ledger.
static LEDGER: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Seconds an item may be absent from both the silo and the inbox before
/// it counts as lost: long enough for an import finishing elsewhere.
const LOST_AFTER: i64 = 600;

fn ledger_path(data_dir: &Path) -> PathBuf {
    data_dir.join("backup-sent.json")
}

fn load_ledger(data_dir: &Path) -> Ledger {
    std::fs::read(ledger_path(data_dir))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// The ledger of the silo phone backup sends to now; empty when the one on
/// disk belongs to another (written before ledgers named theirs, it is
/// taken as this one's, which is what it was then).
fn current_ledger(data_dir: &Path) -> Ledger {
    let sending = sender_vault(data_dir);
    let mut ledger = load_ledger(data_dir);
    match ledger.vault_id {
        Some(id) if Some(id) != sending => Ledger {
            vault_id: sending,
            ..Ledger::default()
        },
        _ => {
            ledger.vault_id = sending;
            ledger
        }
    }
}

fn save_ledger(data_dir: &Path, ledger: &Ledger) {
    let path = ledger_path(data_dir);
    let temp = path.with_extension("json.part");
    if let Ok(bytes) = serde_json::to_vec(ledger)
        && std::fs::write(&temp, bytes).is_ok()
    {
        let _ = std::fs::rename(&temp, &path);
    }
}

#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(dead_code))]
pub fn record_sent(data_dir: &Path, item_id: Uuid, kind: &str, reference: &str) {
    let _held = LEDGER.lock();
    let mut ledger = current_ledger(data_dir);
    ledger.sent.retain(|s| s.item_id != item_id);
    ledger.resend.retain(|s| s.item_id != item_id);
    ledger.sent.push(Sent {
        item_id,
        kind: kind.into(),
        reference: reference.into(),
        sent_at: now(),
        missing: false,
    });
    save_ledger(data_dir, &ledger);
}

/// What the job should send again, as `[{kind, reference}]`.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(dead_code))]
pub fn resends(data_dir: &Path) -> String {
    let _held = LEDGER.lock();
    let ledger = current_ledger(data_dir);
    serde_json::to_string(
        &ledger
            .resend
            .iter()
            .map(|s| serde_json::json!({ "kind": s.kind, "reference": s.reference }))
            .collect::<Vec<_>>(),
    )
    .unwrap_or_else(|_| "[]".into())
}

/// The job sent it again, or it no longer exists on the phone.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(dead_code))]
pub fn resolve_resend(data_dir: &Path, kind: &str, reference: &str) {
    let _held = LEDGER.lock();
    let mut ledger = current_ledger(data_dir);
    ledger
        .resend
        .retain(|s| !(s.kind == kind && s.reference == reference));
    save_ledger(data_dir, &ledger);
}

/// After every pass that ran on this phone: what the ledger says was sent,
/// and the reminder about items waiting once some were added.
pub async fn after_pass(
    app: &AppHandle,
    silo: &silentsilo_vault::SiloEntry,
    report: &silentsilo_app::SyncReport,
) {
    if report.skipped {
        return;
    }
    if report.inbox_imported > 0 {
        // Bounded as a whole: the inbox listing is a network call too.
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), settle_waiting(app, silo))
            .await;
    }
    // Only on a pass that read every record it fetched, the copy this phone
    // sends to among them: an import another device recorded and this one
    // could not see or apply would look like a lost item, and be sent again.
    let Some(data_dir) = crate::background::data_dir() else {
        return;
    };
    let send_copy_read = send_target(data_dir, silo.id).is_some_and(|target| {
        let id = target.config.target_id().to_string();
        report
            .targets
            .iter()
            .any(|t| t.id == id && t.failed.is_none() && !t.waiting)
    });
    if report.error.is_none()
        && send_copy_read
        && !report.needs_update
        && report.held_back == 0
        && report.unreadable.is_empty()
    {
        confirm_sent(app, silo).await;
    }
}

/// Items this phone sent were just added: the reminder goes, and the job's
/// stored count is read again.
async fn settle_waiting(app: &AppHandle, silo: &silentsilo_vault::SiloEntry) {
    let Some(data_dir) = crate::background::data_dir() else {
        return;
    };
    if sender_vault(data_dir) != Some(silo.id) {
        return;
    }
    let waiting = waiting_for(data_dir, silo.id)
        .await
        .map(|n| n as i64)
        .unwrap_or(-1);
    // The caller bounds it: Android runs plugin calls through the activity,
    // which the service may be syncing without.
    let _ = plugin(app)
        .call::<serde_json::Value>("settleWaiting", serde_json::json!({ "waiting": waiting }))
        .await;
}

/// After a sync pass on this phone: settles what the ledger says was sent.
async fn confirm_sent(app: &AppHandle, silo: &silentsilo_vault::SiloEntry) {
    let Some(data_dir) = crate::background::data_dir() else {
        return;
    };
    if sender_vault(data_dir) != Some(silo.id) {
        return;
    }
    let pending = {
        let _held = LEDGER.lock();
        current_ledger(data_dir).sent
    };
    if pending.is_empty() {
        return;
    }
    let state = app.state::<AppState>();
    let known: Vec<Uuid> = pending
        .iter()
        .filter(|s| {
            state
                .with_session_id(silo.id, |_session, vfs| vfs.file_id_known(s.item_id))
                .unwrap_or(false)
        })
        .map(|s| s.item_id)
        .collect();

    let mut absent = Vec::new();
    let old: Vec<&Sent> = pending
        .iter()
        .filter(|s| !known.contains(&s.item_id) && now() - s.sent_at > LOST_AFTER)
        .collect();
    if !old.is_empty()
        && let Some(target) = send_target(data_dir, silo.id)
        && let Ok(store) = target.config.open()
    {
        for sent in old {
            let envelope = format!("{}{}.env", inbox::INBOX_ITEMS_PREFIX, sent.item_id);
            // Unreachable storage says nothing either way: try again later.
            if let Ok(None) = store.head(&envelope).await {
                absent.push(sent.item_id);
            }
        }
    }
    let _held = LEDGER.lock();
    let mut ledger = current_ledger(data_dir);
    if settle_ledger(&mut ledger, &known, &absent) {
        save_ledger(data_dir, &ledger);
    }
}

/// Drops what the silo knows, and moves to the resend list what two checks
/// in a row found nowhere. True when anything changed.
fn settle_ledger(ledger: &mut Ledger, known: &[Uuid], absent: &[Uuid]) -> bool {
    let mut changed = false;
    let mut moved = Vec::new();
    ledger.sent.retain_mut(|s| {
        if known.contains(&s.item_id) {
            changed = true;
            return false;
        }
        let now_absent = absent.contains(&s.item_id);
        if now_absent && s.missing {
            moved.push(s.clone());
            changed = true;
            return false;
        }
        if s.missing != now_absent {
            s.missing = now_absent;
            changed = true;
        }
        true
    });
    ledger.resend.extend(moved);
    changed
}

/// Items sent to the silo's inbox and not imported yet. Needs no key: the
/// envelopes are listed, not opened.
pub(crate) async fn waiting_for(data_dir: &Path, vault_id: Uuid) -> Result<usize, String> {
    let target = send_target(data_dir, vault_id).ok_or_else(|| "no storage".to_string())?;
    let store = target.config.open().map_err(|e| e.to_string())?;
    let items = store
        .list(inbox::INBOX_ITEMS_PREFIX)
        .await
        .map_err(|e| e.to_string())?;
    Ok(items.iter().filter(|o| o.key.ends_with(".env")).count())
}

/// `None` when backup is not set up here or storage did not answer.
#[tauri::command]
pub async fn backup_waiting(app: AppHandle) -> Result<Option<usize>, String> {
    let data_dir = crate::paths::data_dir(&app)?;
    let Some(sender) = read_sender(&data_dir) else {
        return Ok(None);
    };
    Ok(waiting_for(&data_dir, sender.vault_id).await.ok())
}

/// For the job: the count, or -1 when it could not be read.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn waiting_from_job(data_dir: &Path) -> i64 {
    let Some(sender) = read_sender(data_dir) else {
        return -1;
    };
    tauri::async_runtime::block_on(waiting_for(data_dir, sender.vault_id))
        .map(|n| n as i64)
        .unwrap_or(-1)
}

/// One folder of the phone's gallery: Camera, Screenshots, WhatsApp Images.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaFolder {
    pub id: String,
    pub name: String,
    pub photos: i64,
    pub videos: i64,
    pub bytes: i64,
}

/// The gallery's folders, asking for photo and video access first.
#[tauri::command]
pub async fn backup_media_folders(app: AppHandle) -> Result<Vec<MediaFolder>, String> {
    #[derive(Deserialize)]
    struct Folders {
        #[serde(default)]
        folders: Vec<MediaFolder>,
    }
    let lock = app.state::<BackgroundLock>();
    let _prompt = lock.prompt();
    let listed: Folders = plugin(&app)
        .call("mediaFolders", serde_json::json!({}))
        .await?;
    Ok(listed.folders)
}

/// True when a run was already going, so this one did nothing.
#[tauri::command]
pub async fn backup_run_now(app: AppHandle) -> Result<bool, String> {
    plugin(&app)
        .call::<serde_json::Value>("runNow", serde_json::json!({}))
        .await
        .map(|answer| {
            answer
                .get("alreadyRunning")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        })
}

/// One item as the job hands it over.
#[cfg(target_os = "android")]
pub struct JobItem {
    pub data_dir: PathBuf,
    /// Kotlin's descriptor, open until the call returns; read through a copy.
    pub source: std::os::fd::BorrowedFd<'static>,
    pub item_id: String,
    pub name: String,
    pub mime_type: Option<String>,
    pub taken_at: Option<i64>,
    /// Folder names below the root, one per line.
    pub folder: String,
    pub kind: String,
}

/// `ok`, `retry: why` or `skip: why`, for `Backup.kt`.
#[cfg(target_os = "android")]
pub fn send_from_job(item: JobItem) -> String {
    let Ok(item_id) = Uuid::parse_str(&item.item_id) else {
        return "skip: the item has no valid id".into();
    };
    let mut source = match item.source.try_clone_to_owned() {
        Ok(fd) => std::fs::File::from(fd),
        Err(e) => return format!("skip: the item could not be read: {e}"),
    };
    let folder = item
        .folder
        .split('\n')
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .collect();
    match send_one(
        &item.data_dir,
        &mut source,
        item_id,
        item.name,
        item.mime_type,
        item.taken_at,
        folder,
        item.kind,
    ) {
        Ok(()) => "ok".into(),
        Err(e) => format!("retry: {e}"),
    }
}

/// A file another app shared, sent without opening the silo.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn send_shared(
    data_dir: &Path,
    source: &mut std::fs::File,
    item_id: Uuid,
    name: String,
    mime_type: Option<String>,
    label: String,
) -> Result<(), String> {
    if read_sender(data_dir).is_none() {
        return Err("Turn on Phone backup to save without unlocking.".into());
    }
    send_one(
        data_dir,
        source,
        item_id,
        name,
        mime_type,
        Some(now()),
        vec!["Phone backup".into(), label, "Shared".into()],
        "shared".into(),
    )
}

/// Content is read from `source`, never reopened by path: a descriptor
/// another app granted has no path this app may open.
#[cfg(any(target_os = "android", target_os = "ios"))]
#[allow(clippy::too_many_arguments)]
fn send_one(
    data_dir: &Path,
    source: &mut std::fs::File,
    item_id: Uuid,
    name: String,
    mime_type: Option<String>,
    taken_at: Option<i64>,
    folder: Vec<String>,
    kind: String,
) -> Result<(), String> {
    let sender = read_sender(data_dir).ok_or("Phone backup is not set up on this phone.")?;
    let inbox_public = hex::decode(&sender.inbox_public)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or("The key phone backup sends with could not be read. Turn Phone backup off and on again.")?;
    let target = send_target(data_dir, sender.vault_id)
        .ok_or("This silo's backup storage settings could not be read.")?;
    let store = target.config.open().map_err(|e| e.to_string())?;
    let identity = inbox::SenderIdentity {
        vault_id: sender.vault_id,
        sender_id: sender.sender_id,
        key_id: sender.key_id,
        inbox_public,
    };
    let outgoing = inbox::OutgoingItem {
        item_id,
        source: Path::new(""),
        name,
        mime_type,
        taken_at,
        folder,
        source_kind: kind,
    };
    let vault = sender.vault_id.to_string();
    let sign = move |message: &[u8]| {
        #[cfg(target_os = "android")]
        let der = crate::android::sign(&vault, message);
        #[cfg(target_os = "ios")]
        let der = crate::ios::sender_sign(&vault, message);
        let der =
            der.ok_or_else(|| "This phone's signing key did not sign the item.".to_string())?;
        silentsilo_crypto::inbox::signature_from_der(&der).map_err(|e| e.to_string())
    };
    tauri::async_runtime::block_on(async {
        inbox::send_item_from(&*store, &identity, &outgoing, source, &sign)
            .await
            .map_err(|e| e.to_string())
    })
}

/// What `Backup.swift` calls, through `gen/apple/Sources/silentsilo-mobile/rust.h`.
/// Strings Rust returns are freed with `ss_rust_free`.
#[cfg(target_os = "ios")]
mod ios_job {
    use std::ffi::{CStr, CString, c_char};

    use serde::Deserialize;
    use uuid::Uuid;

    fn text(raw: *const c_char) -> String {
        if raw.is_null() {
            return String::new();
        }
        // SAFETY: a NUL-terminated string Swift keeps alive for the call.
        unsafe { CStr::from_ptr(raw) }
            .to_string_lossy()
            .into_owned()
    }

    fn give(text: String) -> *mut c_char {
        CString::new(text).unwrap_or_default().into_raw()
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn ss_rust_free(raw: *mut c_char) {
        if !raw.is_null() {
            // SAFETY: made by `give`, freed once.
            drop(unsafe { CString::from_raw(raw) });
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn ss_backup_ready() -> bool {
        // Not before the Keychain can seal what the job writes.
        crate::background::data_dir().is_some_and(|data| crate::secrets::ensure_ready(data))
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Item {
        path: String,
        item_id: String,
        name: String,
        #[serde(default)]
        mime_type: String,
        taken_at: Option<i64>,
        /// Folder names below the root, one per line.
        folder: String,
        kind: String,
    }

    /// `ok`, `retry: why` or `skip: why`.
    #[unsafe(no_mangle)]
    pub extern "C" fn ss_backup_send(item: *const c_char) -> *mut c_char {
        give(send(&text(item)))
    }

    fn send(item: &str) -> String {
        let Some(data_dir) = crate::background::data_dir() else {
            return "retry: the app has not started yet".into();
        };
        let Ok(item) = serde_json::from_str::<Item>(item) else {
            return "skip: the item could not be read".into();
        };
        let Ok(item_id) = Uuid::parse_str(&item.item_id) else {
            return "skip: the item has no valid id".into();
        };
        let mut source = match std::fs::File::open(&item.path) {
            Ok(file) => file,
            Err(e) => return format!("skip: the item could not be read: {e}"),
        };
        let folder = item
            .folder
            .split('\n')
            .filter(|s| !s.trim().is_empty())
            .map(String::from)
            .collect();
        match super::send_one(
            data_dir,
            &mut source,
            item_id,
            item.name,
            Some(item.mime_type).filter(|m| !m.is_empty()),
            item.taken_at,
            folder,
            item.kind,
        ) {
            Ok(()) => "ok".into(),
            Err(e) => format!("retry: {e}"),
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn ss_backup_record_sent(
        item_id: *const c_char,
        kind: *const c_char,
        reference: *const c_char,
    ) {
        if let (Some(data_dir), Ok(item_id)) = (
            crate::background::data_dir(),
            Uuid::parse_str(&text(item_id)),
        ) {
            super::record_sent(data_dir, item_id, &text(kind), &text(reference));
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn ss_backup_resends() -> *mut c_char {
        give(
            crate::background::data_dir()
                .map(|d| super::resends(d))
                .unwrap_or_else(|| "[]".into()),
        )
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn ss_backup_resolve(kind: *const c_char, reference: *const c_char) {
        if let Some(data_dir) = crate::background::data_dir() {
            super::resolve_resend(data_dir, &text(kind), &text(reference));
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn ss_backup_waiting() -> i64 {
        crate::background::data_dir()
            .map(|d| super::waiting_from_job(d))
            .unwrap_or(-1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(path: &str) -> BackupTarget {
        BackupTarget {
            config: silentsilo_store::StoreConfig::Folder { path: path.into() },
            label: String::new(),
            role: TargetRole::Working,
        }
    }

    #[test]
    fn another_silos_sent_items_are_never_checked_or_sent_again() {
        let dir = tempfile::tempdir().unwrap();
        let sender = |vault_id: Uuid| {
            serde_json::json!({
                "vault_id": vault_id, "sender_id": Uuid::new_v4(), "key_id": Uuid::new_v4(),
                "inbox_public": "04", "label": "Phone"
            })
            .to_string()
        };
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        std::fs::write(sender_path(dir.path()), sender(a)).unwrap();
        record_sent(dir.path(), Uuid::new_v4(), "photo", "1:2");
        let mut ledger = load_ledger(dir.path());
        ledger.resend = ledger.sent.clone();
        save_ledger(dir.path(), &ledger);
        assert_ne!(resends(dir.path()), "[]");
        // Backup turned off, then on for another silo.
        std::fs::remove_file(sender_path(dir.path())).unwrap();
        std::fs::write(sender_path(dir.path()), sender(b)).unwrap();
        assert_eq!(resends(dir.path()), "[]");
        assert!(current_ledger(dir.path()).sent.is_empty());
    }

    #[test]
    fn a_sender_file_is_replaced_whole() {
        let dir = tempfile::tempdir().unwrap();
        let file: SenderFile = serde_json::from_value(serde_json::json!({
            "vault_id": Uuid::new_v4(), "sender_id": Uuid::new_v4(), "key_id": Uuid::new_v4(),
            "inbox_public": "04", "label": "Phone"
        }))
        .unwrap();
        write_sender(dir.path(), &file).unwrap();
        assert_eq!(read_sender(dir.path()).unwrap().vault_id, file.vault_id);
        assert!(!sender_path(dir.path()).with_extension("json.part").exists());
    }

    #[test]
    fn phone_backup_is_known_to_send_only_to_its_own_destination() {
        let dir = tempfile::tempdir().unwrap();
        let vault_id = Uuid::new_v4();
        let (a, b) = (folder("/sends/a"), folder("/sends/b"));
        let file = serde_json::json!({
            "vault_id": vault_id, "sender_id": Uuid::new_v4(), "key_id": Uuid::new_v4(),
            "inbox_public": "04", "label": "Phone", "target": b.config.target_id()
        });
        std::fs::write(sender_path(dir.path()), file.to_string()).unwrap();
        let both = || vec![a.clone(), b.clone()];
        let sends = |id: Uuid, targets| {
            send_target_among(dir.path(), id, targets).map(|t: BackupTarget| t.config.target_id())
        };
        assert_eq!(sends(vault_id, both()), Some(b.config.target_id()));
        assert_ne!(sends(vault_id, both()), Some(a.config.target_id()));
        assert_eq!(sends(Uuid::new_v4(), both()), Some(a.config.target_id()));
    }

    #[test]
    fn photos_go_to_the_first_destination_no_device_keeps_never_delete() {
        let (a, mut b) = (folder("/pick/a"), folder("/pick/b"));
        let mut kept = a.clone();
        kept.role = TargetRole::Archive;
        let picked = pick_ordinary(vec![kept.clone(), b.clone()]).unwrap();
        assert_eq!(picked.config.target_id(), b.config.target_id());
        // Only never-delete ones: the first, as before.
        b.role = TargetRole::Archive;
        let picked = pick_ordinary(vec![kept.clone(), b]).unwrap();
        assert_eq!(picked.config.target_id(), kept.config.target_id());
        assert!(pick_ordinary(Vec::new()).is_none());
    }

    #[test]
    fn a_sender_set_up_before_1_7_keeps_its_destination_and_stops_when_it_goes() {
        let dir = tempfile::tempdir().unwrap();
        let vault_id = Uuid::new_v4();
        let (a, b) = (folder("/sender-test/a"), folder("/sender-test/b"));
        // As written before 1.7: no destination recorded.
        let old = serde_json::json!({
            "vault_id": vault_id, "sender_id": Uuid::new_v4(), "key_id": Uuid::new_v4(),
            "inbox_public": "04", "label": "Phone"
        });
        std::fs::write(sender_path(dir.path()), old.to_string()).unwrap();

        let chosen = send_target_among(dir.path(), vault_id, vec![a.clone(), b.clone()]).unwrap();
        assert_eq!(chosen.config.target_id(), a.config.target_id());
        assert_eq!(
            read_sender(dir.path()).unwrap().target,
            Some(a.config.target_id()),
            "not pinned"
        );
        // The destination it was registered on goes: nothing, not B.
        assert!(send_target_among(dir.path(), vault_id, vec![b]).is_none());
    }

    #[test]
    fn a_resend_is_listed_until_resolved_and_a_new_send_clears_it() {
        let dir = tempfile::tempdir().unwrap();
        let item = Uuid::new_v4();
        record_sent(dir.path(), item, "photo", "42:1700000000");
        assert_eq!(resends(dir.path()), "[]");

        // What confirm_sent does with a lost item.
        let mut ledger = load_ledger(dir.path());
        let lost = ledger.sent.remove(0);
        ledger.resend.push(lost);
        save_ledger(dir.path(), &ledger);
        assert!(resends(dir.path()).contains("42:1700000000"));

        // Sent again: back in the ledger as sent, gone from the resend list.
        record_sent(dir.path(), item, "photo", "42:1700000000");
        assert_eq!(resends(dir.path()), "[]");
        assert_eq!(load_ledger(dir.path()).sent.len(), 1);

        let mut ledger = load_ledger(dir.path());
        let again = ledger.sent.remove(0);
        ledger.resend.push(again);
        save_ledger(dir.path(), &ledger);
        resolve_resend(dir.path(), "photo", "42:1700000000");
        assert_eq!(resends(dir.path()), "[]");
    }

    #[test]
    fn an_item_is_lost_only_when_two_checks_in_a_row_find_it_nowhere() {
        let dir = tempfile::tempdir().unwrap();
        let (item, other) = (Uuid::new_v4(), Uuid::new_v4());
        record_sent(dir.path(), item, "photo", "1:1");
        record_sent(dir.path(), other, "photo", "2:2");
        let mut ledger = load_ledger(dir.path());

        // Finished elsewhere during this pass: absent, record not here yet.
        assert!(settle_ledger(&mut ledger, &[], &[item]));
        assert!(ledger.resend.is_empty());
        // The next pass brought the record.
        assert!(settle_ledger(&mut ledger, &[item], &[]));
        assert!(ledger.resend.is_empty());
        assert_eq!(ledger.sent.len(), 1);

        // Twice nowhere: sent again.
        settle_ledger(&mut ledger, &[], &[other]);
        settle_ledger(&mut ledger, &[], &[other]);
        assert_eq!(ledger.resend.len(), 1);
        assert!(ledger.sent.is_empty());
    }
}
