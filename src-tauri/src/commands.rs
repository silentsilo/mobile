//! The commands `src/api.ts` calls, with the desktop's names and shapes.
//! Flows live in `silentsilo_app`; this file is the phone's glue: where the
//! silo folder goes, the silo list, and the device key through the plugin.

use std::path::PathBuf;

use silentsilo_app::flows::{self, DeviceKey};
use silentsilo_app::{Action, AppState, StoreConfigInput, SyncReport};
use silentsilo_core::{FolderEntry, VaultEntry, VaultMeta};
use silentsilo_vault::{
    LocalVaultAuth, SiloEntry, StoredFidoCredential, VaultSession, load_registry, save_registry,
};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::host::MobileHost;

fn app_data(app: &AppHandle) -> Result<PathBuf, String> {
    crate::paths::data_dir(app)
}

pub(crate) fn active_silo(state: &AppState) -> Result<SiloEntry, String> {
    state
        .active_silo
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "No silo is open.".to_string())
}

pub(crate) fn host(app: &AppHandle) -> MobileHost {
    MobileHost(app.clone())
}

/// Which key on each silo is this phone's own, since a desktop's Windows
/// Hello key is also "built in" and would otherwise read as this device's.
fn device_keys_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data(app)?.join("device-keys.json"))
}

fn load_device_keys(app: &AppHandle) -> std::collections::HashMap<Uuid, String> {
    device_keys_path(app)
        .ok()
        .map(|p| read_device_keys(&p))
        .unwrap_or_default()
}

fn read_device_keys(path: &std::path::Path) -> std::collections::HashMap<Uuid, String> {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_device_key(app: &AppHandle, silo: Uuid, credential_id: &str) -> Result<(), String> {
    let mut map = load_device_keys(app);
    map.insert(silo, credential_id.to_string());
    let path = device_keys_path(app)?;
    std::fs::write(path, serde_json::to_vec(&map).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

/// Drops this phone's key record for a silo and returns the credential id
/// it named, for removing the key itself.
pub(crate) fn forget_device_key(app: &AppHandle, silo: Uuid) -> Option<String> {
    let mut map = load_device_keys(app);
    let removed = map.remove(&silo)?;
    let path = device_keys_path(app).ok()?;
    let _ = std::fs::write(path, serde_json::to_vec(&map).ok()?);
    Some(removed)
}

pub(crate) fn this_phone_key(app: &AppHandle, silo: &SiloEntry) -> Option<String> {
    this_phone_key_in(&app_data(app).ok()?, silo)
}

/// [`this_phone_key`] from the app's data folder, for autofill and passkeys,
/// which may run without the app. Only the key this phone enrolled counts:
/// another phone's of the same kind comes down from storage too.
pub(crate) fn this_phone_key_in(data_dir: &std::path::Path, silo: &SiloEntry) -> Option<String> {
    let id = read_device_keys(&data_dir.join("device-keys.json"))
        .get(&silo.id)?
        .clone();
    let keys = silentsilo_vault::load_fido_keys(&silo.path).ok()?;
    keys.active().any(|k| k.credential_id == id).then_some(id)
}

#[derive(serde::Serialize)]
pub struct SiloView {
    id: String,
    name: String,
    path: String,
    last_opened: i64,
    present: bool,
    unlocked: bool,
}

#[derive(serde::Serialize)]
pub struct Bootstrap {
    provisioned: bool,
    locked: bool,
    fido_available: bool,
    fido_key_present: bool,
    fido_enrolled: bool,
    fido_backup_enrolled: bool,
    platform_authenticator: bool,
    portable_enrolled: bool,
    platform_enrolled: bool,
    /// Made on this phone and left before its first key: nothing but the
    /// device secret opens it (`silo_resume_new`).
    keyless: bool,
    /// The silo has an unlock password on this phone.
    password_set: bool,
    /// Phone backup is set up, so a shared file can go without unlocking.
    backup_sender: bool,
    silo: Option<SiloView>,
}

#[tauri::command(async)]
pub fn app_bootstrap(app: AppHandle, state: State<AppState>) -> Result<Bootstrap, String> {
    // No silo is touched while its secrets could only be written in the
    // clear. The page offers to try again.
    #[cfg(mobile)]
    {
        if !crate::secrets::ensure_ready(&app_data(&app)?) {
            return Err(silentsilo_core::coded!(
                "err.secure_storage_unavailable",
                "This phone's secure key storage cannot be reached yet. Unlock the phone, then try again."
            )
            .into());
        }
        if active_silo(&state).is_err() {
            restore_focus(&app, &state);
        }
    }
    let silo = active_silo(&state).ok();
    let locked = crate::background::past_deadline(&app) || state.focused_session()?.is_none();
    let platform_enrolled = silo
        .as_ref()
        .is_some_and(|s| this_phone_key(&app, s).is_some());
    let fido_enrolled = silo
        .as_ref()
        .is_some_and(|s| silentsilo_vault::is_fido_enrolled(&s.path));
    Ok(Bootstrap {
        provisioned: silo
            .as_ref()
            .is_some_and(|s| silentsilo_vault::is_provisioned(s.id)),
        locked,
        fido_available: false,
        fido_key_present: false,
        fido_enrolled,
        fido_backup_enrolled: false,
        platform_authenticator: true,
        portable_enrolled: false,
        platform_enrolled,
        keyless: silo.as_ref().is_some_and(crate::create::keyless),
        password_set: silo.as_ref().is_some_and(|s| flows::has_password(&s.path)),
        backup_sender: app_data(&app)
            .ok()
            .and_then(|dir| crate::backup::sender_vault(&dir))
            .is_some(),
        silo: silo.map(|s| SiloView {
            id: s.id.to_string(),
            name: s.name.clone(),
            path: s.path.to_string_lossy().to_string(),
            last_opened: s.last_opened,
            present: s.is_present(),
            unlocked: !locked,
        }),
    })
}

#[tauri::command]
pub async fn sftp_probe_host_key(host: String, port: u16) -> Result<String, String> {
    silentsilo_store::probe_host_key(host.trim(), port)
        .await
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize, Default)]
pub struct JoinPreview {
    vault_id: Option<String>,
    key_labels: Vec<String>,
    /// The silo has an unlock password in storage.
    has_password: bool,
}

#[tauri::command]
pub async fn vault_preview_join(config: StoreConfigInput) -> Result<JoinPreview, String> {
    let store = crate::cloud::describe(config, None)?.store;
    let Some(manifest) = silentsilo_sync::read_manifest(&*store)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(JoinPreview::default());
    };
    let key_labels = silentsilo_sync::fetch_key_envelopes(&*store)
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|k| k.label)
        .collect();
    let has_password = matches!(
        silentsilo_sync::unlock_password::fetch_password_envelope(&*store).await,
        Ok(silentsilo_sync::unlock_password::StoredPassword::Envelope(
            _
        ))
    );
    Ok(JoinPreview {
        vault_id: Some(manifest.vault_id.to_string()),
        key_labels,
        has_password,
    })
}

#[derive(serde::Serialize, Clone)]
struct JoinProgress {
    fetched: usize,
    total: usize,
    /// Downloaded; the silo is being built from it on this phone.
    building: bool,
}

#[tauri::command]
pub async fn vault_join_with_recovery(
    app: AppHandle,
    state: State<'_, AppState>,
    config: StoreConfigInput,
    code: String,
    name: String,
    location: Option<String>,
) -> Result<VaultMeta, String> {
    let _ = location;
    let code = zeroize::Zeroizing::new(code);
    let described = crate::cloud::describe(config, None)?;
    let join = flows::recovery_join_begin(&*described.store, &code).await?;
    let id = join.vault_id;
    let meta = finish_join(
        &app,
        &state,
        &described.config,
        &*described.store,
        join,
        &name,
    )
    .await?;
    described.adopt().await?;
    // Opened with the code, so the forgotten password is not asked for.
    crate::audit::set_unlocked_with_code(&state, id);
    Ok(meta)
}

/// Sets the open silo up again where it is, after its key was replaced on
/// another device, keeping what this phone had not sent (core's
/// `flows::rejoin_in_place`). The phone's own key cannot have been kept by
/// a desktop that replaced the key, so the recovery code opens it. Returns
/// how many unsent changes were kept. Before this the phone said to remove
/// the silo and set it up again, which threw that work away.
#[tauri::command]
pub async fn vault_rejoin_here(
    app: AppHandle,
    state: State<'_, AppState>,
    silo_id: String,
    code: String,
) -> Result<usize, String> {
    let id = Uuid::parse_str(&silo_id).map_err(|e| e.to_string())?;
    let entry = load_registry(&app_data(&app)?)
        .silos
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| "That silo is not on this phone.".to_string())?;
    let targets = silentsilo_app::Host::targets(&host(&app), id);
    let target = targets
        .iter()
        .find(|t| t.role.allows_delete())
        .or_else(|| targets.first())
        .ok_or_else(|| "This silo has no backup storage configured.".to_string())?;
    let store = target.config.open().map_err(|e| e.to_string())?;

    let code = zeroize::Zeroizing::new(code);
    let join = flows::recovery_join_begin(&*store, &code).await?;
    if join.vault_id != id {
        return Err("That backup storage holds another silo.".into());
    }
    let device_secret = zeroize::Zeroizing::new(
        silentsilo_vault::load_credentials(id)
            .map_err(|e| e.to_string())?
            .device_secret
            .clone(),
    );

    // No pass while the silo is replaced under it.
    let mut held = false;
    for _ in 0..50 {
        if state.try_hold_silo(id) {
            held = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    if !held {
        return Err("A sync of this silo is still running. Try again in a moment.".into());
    }
    let outcome = async {
        let unsent = {
            let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
            let session = sessions
                .get(&id)
                .ok_or_else(|| "Unlock the silo first.".to_string())?;
            flows::unsent_before_rejoin(session)?
        };
        state.close_session(&host(&app), id)?;
        let (session, kept) =
            flows::rejoin_in_place(unsent, &*store, &join, entry.path.clone(), &device_secret)
                .await?;
        silentsilo_vault::write_marker(&entry.path, id).map_err(|e| e.to_string())?;
        state.open_session(&host(&app), id, session)?;
        Ok::<usize, String>(kept)
    }
    .await;
    state.release_silo_hold(id);
    let kept = outcome?;
    wake_sync(&app, [id]);
    crate::audit::set_unlocked_with_code(&state, id);
    Ok(kept)
}

/// Everything after the recovery code or a security key opened the silo:
/// this phone's folder, credentials and storage settings, the silo created
/// and filled from storage, and opened. A join that fails part way leaves
/// nothing behind, so trying again is not refused as a silo already here.
pub(crate) async fn finish_join(
    app: &AppHandle,
    state: &AppState,
    store_config: &silentsilo_store::StoreConfig,
    store: &dyn silentsilo_store::ObjectStore,
    join: flows::RecoveryJoin,
    name: &str,
) -> Result<VaultMeta, String> {
    // The silo list and this phone's folder for it.
    let name = name.trim();
    if name.is_empty() {
        return Err("Give the silo a name.".into());
    }
    let app_data = app_data(app)?;
    let mut registry = load_registry(&app_data);
    if registry.silos.iter().any(|s| s.id == join.vault_id) {
        return Err("That silo is already on this phone.".into());
    }
    let root = app_data.join("silos").join(join.vault_id.to_string());
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    silentsilo_vault::write_marker(&root, join.vault_id).map_err(|e| e.to_string())?;
    // Until the silo is in the list: a join the phone stops part way (the
    // app killed during a long download) is cleared at the next start
    // instead of coming back as a silo that does not open.
    std::fs::write(crate::paths::joining_marker(&root), b"").map_err(|e| e.to_string())?;
    let entry = SiloEntry {
        id: join.vault_id,
        name: name.to_string(),
        path: root.clone(),
        last_opened: 0,
        auto_lock_minutes: None,
    };

    let (session, meta) = match provision_joined(app, store_config, store, &join, &root).await {
        Ok(made) => made,
        Err(e) => {
            silentsilo_vault::clear_credentials(join.vault_id);
            silentsilo_vault::clear_s3_config(join.vault_id);
            silentsilo_vault::wipe_machine_state(&root);
            let _ =
                std::fs::remove_dir_all(silentsilo_vault::workdir::secrets_dir_for(join.vault_id));
            let _ = std::fs::remove_dir_all(&root);
            return Err(e);
        }
    };

    registry.upsert(entry.clone());
    registry.active = Some(entry.id);
    save_registry(&app_data, &registry).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(crate::paths::joining_marker(&root));
    *state.active_silo.lock().map_err(|e| e.to_string())? = Some(entry.clone());
    state.open_session(&host(app), entry.id, session)?;
    wake_sync(app, [entry.id]);
    app.state::<crate::presence::Presence>().opened(entry.id);
    crate::audit::set_unlocked_with(entry.id, None);
    Ok(meta)
}

async fn provision_joined(
    app: &AppHandle,
    store_config: &silentsilo_store::StoreConfig,
    store: &dyn silentsilo_store::ObjectStore,
    join: &flows::RecoveryJoin,
    root: &std::path::Path,
) -> Result<(VaultSession, VaultMeta), String> {
    let device_secret = hex::encode(silentsilo_crypto::generate_dek().as_bytes());
    silentsilo_vault::save_credentials(&LocalVaultAuth {
        vault_id: join.vault_id,
        device_secret: device_secret.clone(),
    })
    .map_err(|e| e.to_string())?;
    silentsilo_vault::save_s3_config(join.vault_id, store_config).map_err(|e| e.to_string())?;

    let session =
        flows::recovery_join_provision(store, join, root.to_path_buf(), &device_secret).await?;

    let emitter = app.clone();
    let plan = silentsilo_sync::fetch_join_plan_reporting(
        store,
        join.dek(),
        &mut move |fetched, total| {
            let _ = emitter.emit(
                "join-progress",
                JoinProgress {
                    fetched,
                    total,
                    building: false,
                },
            );
        },
    )
    .await
    .map_err(|e| e.to_string())?;

    let _ = app.emit(
        "join-progress",
        JoinProgress {
            fetched: 0,
            total: 0,
            building: true,
        },
    );
    tauri::async_runtime::spawn_blocking(move || flows::join_finish(session, plan))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn device_key_enroll(
    app: AppHandle,
    state: State<'_, AppState>,
    label: String,
) -> Result<(), String> {
    let silo = active_silo(&state)?;
    // The new key opens the silo from now on: whoever holds the phone proves
    // it first, as for a security key. A session a security key opened, on a
    // phone with neither its own key nor a password, has nothing here to
    // ask: the key was touched to open it, and making the phone's key asks
    // for the fingerprint itself, as in 1.4.4.
    let opened_by_key = matches!(state.unlocked(silo.id), silentsilo_app::Unlocked::Key(_));
    let nothing_to_ask = opened_by_key
        && !flows::has_password(&silo.path)
        && crate::presence::usable_phone_key(&app, &silo)
            .await
            .is_none();
    if !nothing_to_ask {
        crate::presence::require(&app, &state, &silo, Action::KeyChange).await?;
    }
    enrol_this_phone(&app, &state, &silo, &label)
        .await
        .map(|_| ())
}

/// Makes this phone's key for `silo` and adds it, once whoever holds the
/// phone has been asked. Returns the new key's credential id.
async fn enrol_this_phone(
    app: &AppHandle,
    state: &State<'_, AppState>,
    silo: &SiloEntry,
    label: &str,
) -> Result<String, String> {
    let lock = app.state::<crate::background::BackgroundLock>();
    let _prompt = lock.prompt();
    let enrolled = app
        .state::<crate::device_key::DeviceKey<tauri::Wry>>()
        .enrol(&silo.id.to_string())
        .await?;
    let wrap_key: [u8; 32] = hex::decode(&enrolled.wrap_key)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| "The phone returned an unreadable key.".to_string())?;
    let key = DeviceKey {
        kind: crate::device_key::KIND.into(),
        derivation: crate::device_key::DERIVATION.into(),
        credential_id: enrolled.credential_id.clone(),
        public_key: enrolled.public_key.clone(),
        wrap_key,
        label: label.trim().to_string(),
    };
    {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions
            .get(&silo.id)
            .ok_or_else(|| "Unlock the silo first.".to_string())?;
        flows::enrol_device_key(session, &key)?;
    }
    save_device_key(app, silo.id, &enrolled.credential_id)?;
    crate::audit::record_off_thread(
        app,
        crate::audit::event(crate::audit::codes::KEY_ADDED)
            .on(enrolled.credential_id.clone(), key.label.clone())
            .with("kind", "this phone"),
    )
    .await?;
    Ok(enrolled.credential_id.clone())
}

/// Replaces this phone's Face ID key from before core 1.13, whose wrap key a
/// copy of storage would give a future quantum computer, with a new one. In
/// this order, so stopping anywhere leaves the silo opening and a second try
/// finishing the job: the new key is added (skipped when this phone already
/// has one that is not superseded), the phone's backup sender is moved to it,
/// then every superseded key whose enclave key this phone holds is retired.
/// The old keys are found by the keychain, not by the record of this phone's
/// key, which the new key has already replaced.
#[tauri::command]
pub async fn device_key_renew(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let silo = active_silo(&state)?;
    let device = app.state::<crate::device_key::DeviceKey<tauri::Wry>>();
    let keys = silentsilo_vault::load_fido_keys(&silo.path).map_err(|e| e.to_string())?;
    let mut old = Vec::new();
    for key in keys.active().filter(|k| k.derivation_superseded()) {
        if device.holds(&key.credential_id).await {
            old.push((key.credential_id.clone(), key.label.clone()));
        }
    }
    if old.is_empty() {
        return Ok(());
    }
    crate::presence::require(&app, &state, &silo, Action::KeyChange).await?;

    let current = this_phone_key(&app, &silo).filter(|id| {
        keys.active()
            .any(|k| &k.credential_id == id && !k.derivation_superseded())
    });
    let new_id = match current {
        Some(id) => id,
        None => {
            let label = old.first().map(|(_, l)| l.clone()).unwrap_or_default();
            enrol_this_phone(&app, &state, &silo, &label).await?
        }
    };

    let kek = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .ok_or_else(|| "Unlock the silo first.".to_string())?
            .kek
            .clone()
    };
    crate::backup::move_sender_to_key(&app, &silo, &kek, &new_id).await?;

    for (credential_id, _) in old {
        retire_key(&app, &silo, &credential_id, false).await?;
        let _ = device.remove(&credential_id).await;
    }
    Ok(())
}

/// What this phone's own key can still do. Changing the fingerprints on the
/// phone retires the key without telling anyone, and the only sign used to
/// be that every unlock failed, so the app asks outright.
#[derive(serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PhoneKeyState {
    /// The silo lists a key this phone published.
    enrolled: bool,
    /// And this phone can still use it.
    usable: bool,
    /// It was retired by a change to the fingerprints or faces.
    invalidated: bool,
}

#[tauri::command]
pub async fn phone_key_state(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<PhoneKeyState, String> {
    let silo = active_silo(&state)?;
    let Some(credential_id) = this_phone_key(&app, &silo) else {
        return Ok(PhoneKeyState::default());
    };
    let state = app
        .state::<crate::device_key::DeviceKey<tauri::Wry>>()
        .key_state(&credential_id)
        .await?;
    Ok(PhoneKeyState {
        enrolled: true,
        usable: state == "ok",
        invalidated: state == "invalidated",
    })
}

#[tauri::command]
pub async fn vault_unlock(app: AppHandle, state: State<'_, AppState>) -> Result<VaultMeta, String> {
    let silo = active_silo(&state)?;
    let ids = flows::device_key_ids(&silo.path, crate::device_key::KIND);
    if ids.is_empty() {
        return Err("This phone has no key for this silo. Use the recovery code.".into());
    }
    app.state::<crate::background::BackgroundLock>()
        .on_screen()
        .await;
    let unlocked = app
        .state::<crate::device_key::DeviceKey<tauri::Wry>>()
        .unlock(&silo.id.to_string(), &ids)
        .await?;
    let wrap_key: [u8; 32] = hex::decode(&unlocked.wrap_key)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| "The phone returned an unreadable key.".to_string())?;
    let root = silo.path.clone();
    let unlocked_credential = unlocked.credential_id.clone();
    let (session, meta) = tauri::async_runtime::spawn_blocking(move || {
        flows::open_with_device_key(root, &unlocked.credential_id, &wrap_key, silo.id)
    })
    .await
    .map_err(|e| e.to_string())??;
    state.open_session(&host(&app), silo.id, session)?;
    wake_sync(&app, [silo.id]);
    app.state::<crate::presence::Presence>().opened(silo.id);
    crate::audit::set_unlocked_with(silo.id, Some(crate::audit::VIA_PHONE_KEY.into()));
    state.set_unlocked(
        silo.id,
        silentsilo_app::Unlocked::Key(unlocked_credential.clone()),
    );
    crate::audit::start_by_default_off_thread(&app, silo.id).await;
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::UNLOCKED).with("by", "this phone"),
    )
    .await?;
    Ok(meta)
}

/// Opens the silo with the recovery code: this phone's envelope first, and
/// when it is missing or does not take the code (made on a device that
/// writes elsewhere), every destination's, newest first. An envelope a
/// marker on any destination turned off is refused even where it opens: a
/// never-delete destination keeps the envelope of a code turned off.
async fn open_with_code_anywhere(
    silo: &silentsilo_vault::SiloEntry,
    code: &zeroize::Zeroizing<String>,
) -> Result<(silentsilo_vault::VaultSession, VaultMeta), String> {
    let wrong = |e: &str| e.ends_with("err.code_wrong");
    let open = |envelope: silentsilo_vault::RecoveryEnvelope| {
        let (root, code, id) = (silo.path.clone(), code.clone(), silo.id);
        tauri::async_runtime::spawn_blocking(move || {
            flows::open_with_recovery(root, &envelope, &code, id)
        })
    };
    let mut local_refused = false;
    if silentsilo_vault::has_recovery_code(&silo.path) {
        let envelope =
            silentsilo_vault::load_recovery_envelope(&silo.path).map_err(|e| e.to_string())?;
        match open(envelope).await.map_err(|e| e.to_string())? {
            Ok(opened) => return Ok(opened),
            Err(e) if wrong(&e) => local_refused = true,
            Err(e) => return Err(e),
        }
    }
    let opened = crate::password::opened_destinations(silo.id);
    let stores: Vec<&dyn silentsilo_store::ObjectStore> = opened.iter().map(|s| &**s).collect();
    let stored = silentsilo_sync::stored_recovery_envelopes(&stores).await;
    if stored.is_empty() {
        return Err(if local_refused {
            silentsilo_core::coded!(
                "err.code_wrong",
                "That recovery code does not match this silo."
            )
            .into()
        } else {
            silentsilo_core::coded!(
                "err.no_recovery_code",
                "No recovery code is set up for this silo."
            )
            .into()
        });
    }
    // Unwrapped first and checked, opened only after: nothing of the silo
    // is touched for a code turned off, and an envelope under an earlier key
    // (kept on a never-delete destination) is passed over, not the end.
    for envelope in stored {
        let made = envelope.created_at;
        let unwrapped = {
            let code = code.clone();
            tauri::async_runtime::spawn_blocking(move || flows::unwrap_recovery(&envelope, &code))
                .await
                .map_err(|e| e.to_string())?
        };
        let dek = match unwrapped {
            Ok(dek) => dek,
            Err(e) if wrong(&e) => continue,
            Err(e) => return Err(e),
        };
        let Ok(kek) = silentsilo_vault::load_kek(&silo.path, &dek) else {
            continue;
        };
        if silentsilo_sync::recovery_turned_off_since(&stores, &kek, &dek, made).await {
            return Err(silentsilo_core::coded!(
                "err.code_turned_off",
                "That recovery code was turned off. Use a key, or the code made after it."
            )
            .into());
        }
        let (root, id) = (silo.path.clone(), silo.id);
        return tauri::async_runtime::spawn_blocking(move || {
            flows::open_with_recovered_dek(root, dek, id)
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    Err(silentsilo_core::coded!(
        "err.code_wrong",
        "That recovery code does not match this silo."
    )
    .into())
}

#[tauri::command]
pub async fn vault_unlock_with_recovery(
    app: AppHandle,
    state: State<'_, AppState>,
    code: String,
) -> Result<VaultMeta, String> {
    let code = zeroize::Zeroizing::new(code);
    let silo = active_silo(&state)?;
    let (session, meta) = open_with_code_anywhere(&silo, &code).await?;
    silentsilo_app::wipe_open_scratch(&silo.path);
    state.open_session(&host(&app), silo.id, session)?;
    wake_sync(&app, [silo.id]);
    app.state::<crate::presence::Presence>().opened(silo.id);
    crate::audit::set_unlocked_with_code(&state, silo.id);
    crate::audit::start_by_default_off_thread(&app, silo.id).await;
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::RECOVERY_CODE_USED),
    )
    .await?;
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::UNLOCKED).with("by", "recovery code"),
    )
    .await?;
    Ok(meta)
}

#[tauri::command]
pub async fn vault_lock(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Option<String>,
) -> Result<(), String> {
    let ids = match id {
        Some(id) => vec![Uuid::parse_str(&id).map_err(|e| e.to_string())?],
        None => state.open_silo_ids(),
    };
    // What was saved and not sent yet goes before the key does. Someone is
    // there and asked: a copy resting after a failure gets a try too.
    for id in &ids {
        silentsilo_app::clear_backoff(&state, &host(&app), *id);
    }
    let unsent: Vec<Uuid> = crate::background::with_unsent(&app)
        .into_iter()
        .filter(|id| ids.contains(id))
        .collect();
    if !unsent.is_empty() {
        crate::background::push_unsent(&app, unsent, std::time::Duration::from_secs(10)).await;
    }
    let presence = app.state::<crate::presence::Presence>();
    crate::password::cancel_ask(&app);
    for id in ids {
        presence.forget(id);
        state.close_session(&host(&app), id)?;
    }
    state.sweep_scratch();
    if state.open_silo_ids().is_empty() {
        tauri::async_runtime::spawn(silentsilo_vault::forget_cloud_sign_ins());
    }
    crate::viewer::wipe_opened(&app);
    crate::background::clear_clipboard(&app);
    Ok(())
}

/// Every entry, with a protected entry's secrets held back
/// (`crate::withheld`).
#[tauri::command(async)]
pub fn vault_read_passwords(state: State<AppState>) -> Result<String, String> {
    let entries = state.with_vfs(|_session, vfs| vfs.list_passwords())?;
    let entries: Vec<String> = entries
        .iter()
        .map(|raw| crate::withheld::for_page(raw))
        .collect();
    Ok(format!("[{}]", entries.join(",")))
}

/// One entry, as it is stored. One marked to ask first asks for the
/// fingerprint, unless it was confirmed in the last few minutes.
#[tauri::command]
pub async fn vault_reveal_password(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<String, String> {
    let id = Uuid::parse_str(&id).map_err(|e| format!("This entry's id is not valid ({e})."))?;
    let silo = active_silo(&state)?;
    let raw = stored_entry(&state, id)?.ok_or(silentsilo_core::coded!(
        "err.entry_gone",
        "This entry is no longer in the silo."
    ))?;
    let parsed: serde_json::Value =
        serde_json::from_str(&raw).map_err(|e| format!("This entry could not be read ({e})."))?;
    if crate::withheld::is_protected(&parsed) {
        crate::presence::require_entry(&app, &state, &silo, id).await?;
    }
    Ok(crate::withheld::revealed(&raw))
}

/// The stored JSON of one entry, if the open silo has it.
pub(crate) fn stored_entry(state: &AppState, id: Uuid) -> Result<Option<String>, String> {
    let entries = state.with_vfs(|_session, vfs| vfs.list_passwords())?;
    Ok(entries.into_iter().find(|raw| {
        serde_json::from_str::<serde_json::Value>(raw)
            .ok()
            .as_ref()
            .and_then(crate::withheld::id_of)
            == Some(id)
    }))
}

#[tauri::command(async)]
pub fn vault_upsert_password(
    app: AppHandle,
    id: String,
    json: String,
    change: Option<crate::audit::EntryChange>,
    state: State<AppState>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| format!("This entry's id is not valid ({e})."))?;
    let parsed: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| format!("This entry could not be read ({e})."))?;
    match parsed.get("id").and_then(|v| v.as_str()) {
        Some(inner) if inner == id.to_string() => {}
        Some(_) => return Err("This entry's id does not match the one being saved.".into()),
        None => return Err("This entry has no id.".into()),
    }
    // The category list is a row of its own, not an entry anyone edited.
    let is_entry = !parsed
        .get("type")
        .and_then(|v| v.as_str())
        .is_some_and(|t| t.starts_with("meta:"));
    if is_entry {
        let label = parsed
            .get("service")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        if let Some(code) = change.unwrap_or(crate::audit::EntryChange::Edited).code() {
            crate::audit::record(&app, crate::audit::event(code).on(id.to_string(), label))?;
        }
    }
    // The page may hold a protected entry without its secrets: what it did
    // not have is kept from the stored one.
    let stored = stored_entry(&state, id)?;
    let json = crate::withheld::merge(&json, stored.as_deref())?;
    state.with_vfs(|_session, vfs| vfs.upsert_password(id, &json))
}

/// A protected entry is deleted only right after a confirmation.
#[tauri::command]
pub async fn vault_delete_password(
    app: AppHandle,
    id: String,
    label: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| format!("This entry's id is not valid ({e})."))?;
    let protected = stored_entry(&state, id)?
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .is_some_and(|entry| crate::withheld::is_protected(&entry));
    if protected {
        let silo = active_silo(&state)?;
        crate::presence::require_change(&app, &state, &silo, id).await?;
    }
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::ENTRY_DELETED)
            .on(id.to_string(), label.unwrap_or_default()),
    )
    .await?;
    state.with_vfs(|_session, vfs| vfs.delete_password(id))
}

/// The password trash, newest delete first: for each entry only what the
/// list shows (name, username, kind) and when it was deleted. The secrets
/// stay in the silo; a restore puts the entry back whole.
#[tauri::command]
pub async fn vault_password_trash(
    state: State<'_, AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    let trash = state.with_vfs(|_session, vfs| vfs.list_password_trash())?;
    Ok(trash
        .into_iter()
        .filter_map(|mut item| {
            let parsed: Option<serde_json::Value> = serde_json::from_str(&item.data).ok();
            zeroize::Zeroize::zeroize(&mut item.data);
            let parsed = parsed?;
            let field = |name: &str| {
                parsed
                    .get(name)
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string()
            };
            let kind = field("type");
            // The category list is stored as a row; it is no one's entry.
            if kind.starts_with("meta:") {
                return None;
            }
            Some(serde_json::json!({
                "id": item.id.to_string(),
                "deleted_at": item.deleted_at,
                "service": field("service"),
                "username": field("username"),
                "kind": kind,
            }))
        })
        .collect())
}

/// Puts an entry from the password trash back, as it was when deleted.
#[tauri::command]
pub async fn vault_restore_password(
    app: AppHandle,
    id: String,
    label: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| format!("This entry's id is not valid ({e})."))?;
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::ENTRY_UNDELETED)
            .on(id.to_string(), label.unwrap_or_default()),
    )
    .await?;
    state
        .with_vfs(|_session, vfs| vfs.restore_password(id))
        .map_err(|e| {
            if e.contains("no longer in the trash") {
                silentsilo_core::coded!(
                    "err.entry_not_in_trash",
                    "This entry is no longer in Recently deleted."
                )
                .to_string()
            } else {
                e
            }
        })
}

/// `audit` says what the secret was, for the silo's activity log; it is
/// written before the clipboard holds anything.
#[tauri::command]
pub async fn copy_secret_to_clipboard(
    app: AppHandle,
    text: String,
    audit: Option<crate::audit::CopiedSecret>,
) -> Result<(), String> {
    if let Some(audit) = audit {
        crate::audit::record_off_thread(&app, audit.event()).await?;
    }
    app.state::<crate::device_key::DeviceKey<tauri::Wry>>()
        .copy_secret(&text)
        .await
}

#[tauri::command(async)]
pub fn vault_root_folder(state: State<AppState>) -> Result<FolderEntry, String> {
    state.with_vfs(|_session, vfs| {
        let id = vfs.root_folder_id()?;
        vfs.get_folder(id)
    })
}

#[tauri::command(async)]
pub fn vault_list_folder(
    folder_id: String,
    state: State<AppState>,
) -> Result<Vec<VaultEntry>, String> {
    let folder_id = Uuid::parse_str(&folder_id).map_err(|e| e.to_string())?;
    state
        .with_vfs(|_session, vfs| vfs.list_folder(folder_id))
        .map(|entries| entries.into_iter().map(for_screen).collect())
}

/// An entry as the screen shows it: its name without direction overrides,
/// which made `invoice<U+202E>fdp.exe` read as `invoiceexe.pdf`. Replay
/// keeps them, as every release did, so this is done where names are shown.
pub(crate) fn for_screen(mut entry: VaultEntry) -> VaultEntry {
    match &mut entry {
        VaultEntry::Folder(folder) => {
            folder.name = silentsilo_vfs::without_reordering(&folder.name)
        }
        VaultEntry::File(file) => file.name = silentsilo_vfs::without_reordering(&file.name),
    }
    entry
}

/// The most a preview holds in memory. Past this the file is described,
/// not shown.
const MAX_PREVIEW_BYTES: i64 = 64 * 1024 * 1024;

/// `silo://…/<file id>`: one file's plaintext, for an `<img>` or a fetch.
///
/// A URL rather than a command, because Android has no binary IPC: a
/// command's bytes come back as a JavaScript array literal evaluated in the
/// page, which for a photo is tens of megabytes of text that never arrives.
pub fn serve_file(
    app: AppHandle,
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    tauri::async_runtime::spawn(async move {
        // A file's type is whatever its name says. The webview never guesses
        // past it, and a file opened as a page of its own runs nothing.
        let respond = |status: u16, mime: &str, body: Vec<u8>| {
            tauri::http::Response::builder()
                .status(status)
                .header(tauri::http::header::CONTENT_TYPE, mime)
                .header(tauri::http::header::CACHE_CONTROL, "no-store")
                .header(tauri::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                .header(
                    tauri::http::header::CONTENT_SECURITY_POLICY,
                    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
                )
                .body(body)
                .unwrap_or_default()
        };
        let path = request.uri().path().trim_matches('/').to_string();
        // `pdf/<file id>/pages` or `pdf/<file id>/<page>?w=<width>`.
        if let Some(rest) = path.strip_prefix("pdf/") {
            let mut parts = rest.split('/');
            let id = parts.next().and_then(|s| Uuid::parse_str(s).ok());
            let what = parts.next().unwrap_or("pages").to_string();
            let width = request
                .uri()
                .query()
                .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("w=")))
                .and_then(|w| w.parse::<u32>().ok())
                .unwrap_or(1080)
                .clamp(200, 2400);
            // Opening a PDF asks for its page count first, once.
            if let (Some(id), "pages") = (id, what.as_str())
                && let Err(e) = crate::audit::file_opened(&app, id, "this app").await
            {
                responder.respond(respond(403, "text/plain", e.into_bytes()));
                return;
            }
            let response = match id {
                Some(id) => match crate::viewer::serve_pdf(&app, id, &what, width).await {
                    Ok((mime, body)) => respond(200, mime, body),
                    Err(e) => respond(500, "text/plain", e.into_bytes()),
                },
                None => respond(404, "text/plain", b"not found".to_vec()),
            };
            responder.respond(response);
            return;
        }
        let id = path
            .rsplit('/')
            .next()
            .and_then(|last| Uuid::parse_str(last).ok());
        if let Some(file_id) = id
            && let Err(e) = crate::audit::file_opened(&app, file_id, "this app").await
        {
            responder.respond(respond(403, "text/plain", e.into_bytes()));
            return;
        }
        let state = app.state::<AppState>();
        let response = match (id, active_silo(&state)) {
            (Some(file_id), Ok(silo)) => {
                let _watch = crate::viewer::watch_download(&app, file_id);
                match silentsilo_app::files::read_file(
                    &state,
                    &host(&app),
                    &silo,
                    file_id,
                    MAX_PREVIEW_BYTES,
                )
                .await
                {
                    Ok(content) => respond(
                        200,
                        content
                            .mime_type
                            .as_deref()
                            .unwrap_or("application/octet-stream"),
                        content.bytes,
                    ),
                    Err(e) => respond(500, "text/plain", e.into_bytes()),
                }
            }
            _ => respond(404, "text/plain", b"not found".to_vec()),
        };
        responder.respond(response);
    });
}

#[derive(serde::Serialize)]
pub struct SyncStatus {
    configured: bool,
    pending_ops: usize,
    archive_targets: usize,
}

#[tauri::command(async)]
pub fn sync_status(state: State<AppState>) -> Result<SyncStatus, String> {
    let silo = active_silo(&state).ok();
    let targets = silo
        .as_ref()
        .map(|s| silentsilo_vault::load_targets(s.id))
        .unwrap_or_default();
    let guard = state.focused_session()?;
    let pending_ops = match guard.as_ref() {
        Some(session) => silentsilo_vfs::pending_count(&session.conn).map_err(|e| e.to_string())?,
        None => 0,
    };
    Ok(SyncStatus {
        configured: !targets.is_empty(),
        pending_ops,
        archive_targets: targets.iter().filter(|t| !t.role.allows_delete()).count(),
    })
}

#[tauri::command]
pub async fn sync_now(app: AppHandle, state: State<'_, AppState>) -> Result<SyncReport, String> {
    let silo = active_silo(&state)?;
    crate::background::run_pass(&app, crate::background::PassKind::Foreground, &silo, true)
        .await
        .unwrap_or_else(|| {
            Err(silentsilo_core::coded!(
                "err.sync_stopped_away",
                "Sync stopped when the app left the screen. It starts again by itself."
            )
            .into())
        })
}

#[derive(serde::Serialize)]
pub struct ListedKey {
    #[serde(flatten)]
    key: StoredFidoCredential,
    usable: bool,
    /// This phone's own key, the one removing which leaves the phone without
    /// its fingerprint unlock.
    this_phone: bool,
    /// A Face ID or Touch ID key from before core 1.13, to be replaced.
    superseded: bool,
}

#[tauri::command(async)]
pub fn fido_list_keys(app: AppHandle, state: State<AppState>) -> Result<Vec<ListedKey>, String> {
    let silo = active_silo(&state)?;
    let own = this_phone_key(&app, &silo);
    if !silentsilo_vault::is_fido_enrolled(&silo.path) {
        return Ok(Vec::new());
    }
    let keys = silentsilo_vault::load_fido_keys(&silo.path).map_err(|e| e.to_string())?;
    let usable: std::collections::HashSet<&str> =
        keys.usable().map(|k| k.credential_id.as_str()).collect();
    Ok(keys
        .active()
        .map(|k| ListedKey {
            usable: usable.contains(k.credential_id.as_str()),
            this_phone: own.as_deref() == Some(k.credential_id.as_str()),
            superseded: k.derivation_superseded(),
            key: k.clone(),
        })
        .collect())
}

#[derive(serde::Serialize)]
pub struct RemoveKeyOutcome {
    withheld: Vec<String>,
}

/// Retires a key: a tombstone here, and the next sync pass deletes its
/// envelope from storage. Refuses an organisation's, and the last key of a
/// silo without an unlock password.
#[tauri::command]
pub async fn fido_remove_key(
    app: AppHandle,
    state: State<'_, AppState>,
    credential_id: String,
) -> Result<RemoveKeyOutcome, String> {
    let silo = active_silo(&state)?;
    crate::presence::require(&app, &state, &silo, Action::KeyChange).await?;
    let is_this_phone = load_device_keys(&app).get(&silo.id) == Some(&credential_id);
    retire_key(&app, &silo, &credential_id, is_this_phone).await?;
    Ok(RemoveKeyOutcome {
        withheld: Vec::new(),
    })
}

/// Retires a key once whoever holds the phone has been asked: a tombstone
/// here, and the next sync pass deletes its envelope from storage.
/// `this_phone` also deletes the phone's own key and stops its backup, whose
/// sender is valid only while that key is in storage; a renewal that moved
/// the sender first passes false and deletes the old key itself.
async fn retire_key(
    app: &AppHandle,
    silo: &SiloEntry,
    credential_id: &str,
    this_phone: bool,
) -> Result<(), String> {
    let credential_id = credential_id.to_string();
    let mut keys = silentsilo_vault::load_fido_keys(&silo.path).map_err(|e| e.to_string())?;
    let Some(key) = keys
        .keys
        .iter_mut()
        .find(|k| k.credential_id == credential_id && !k.revoked)
    else {
        return Err("That key is no longer on this silo.".into());
    };
    if key.managed() {
        return Err("An organisation administers this key, so it cannot be removed here.".into());
    }
    key.revoked = true;
    // With a password the last key may go: the silo then opens with the
    // password and the recovery code, as on desktop.
    if keys.active().next().is_none() && !flows::has_password(&silo.path) {
        return Err("This is the silo's last key. Add another before removing it.".into());
    }
    let label = keys
        .keys
        .iter()
        .find(|k| k.credential_id == credential_id)
        .map(|k| k.label.clone())
        .unwrap_or_default();
    crate::audit::record_off_thread(
        app,
        crate::audit::event(crate::audit::codes::KEY_REMOVED).on(credential_id.clone(), label),
    )
    .await?;
    silentsilo_vault::save_fido_keys(&silo.path, &keys, silentsilo_vault::Authority::Machine)
        .map_err(|e| e.to_string())?;
    // The key is gone either way; a guard that failed is done again by the
    // next sync pass.
    if let Err(e) = guard_after_removal(silo) {
        eprintln!("[keys] the local key envelope is still under the removed key: {e}");
    }
    if this_phone {
        let _ = app
            .state::<crate::device_key::DeviceKey<tauri::Wry>>()
            .remove(&credential_id)
            .await;
        // Its items would be refused from now on anyway: the sender is
        // valid only while this key is in storage.
        let _ = crate::backup::stop(app).await;
    }
    Ok(())
}

/// With no key left that opens the silo here, the local key envelope goes
/// under the password: left under the removed key, that key would still
/// open it. Nothing to do without a password, or with a key that opens it.
fn guard_after_removal(silo: &SiloEntry) -> Result<(), String> {
    if flows::key_opens_here(&silo.path) || !flows::has_password(&silo.path) {
        return Ok(());
    }
    let envelope = silentsilo_vault::password::load_password_envelope(&silo.path)
        .map_err(|e| e.to_string())?;
    flows::guard_with_password(&silo.path, silo.id, &envelope)
}

#[derive(serde::Serialize, Default)]
pub struct RecoveryStatus {
    enabled: bool,
    created_at: Option<i64>,
}

#[tauri::command(async)]
pub fn recovery_status(state: State<AppState>) -> Result<RecoveryStatus, String> {
    let silo = active_silo(&state)?;
    if !silentsilo_vault::has_recovery_code(&silo.path) {
        return Ok(RecoveryStatus::default());
    }
    Ok(RecoveryStatus {
        enabled: true,
        created_at: silentsilo_vault::load_recovery_envelope(&silo.path)
            .ok()
            .map(|e| e.created_at),
    })
}

/// Wakes the auto-sync loop before its next tick, for a silo someone just
/// unlocked or came back to.
#[derive(Default)]
pub struct SyncWake {
    notify: tokio::sync::Notify,
    silos: std::sync::Mutex<std::collections::HashSet<Uuid>>,
    /// Every open silo: set from the main thread, which must not wait on the
    /// session lock to list them.
    all: std::sync::atomic::AtomicBool,
}

/// A pass for `silos` now, with their copies' waits cleared and their last
/// pull forgotten: someone is there to see it.
pub(crate) fn wake_sync(app: &AppHandle, silos: impl IntoIterator<Item = Uuid>) {
    let wake = app.state::<SyncWake>();
    if let Ok(mut woken) = wake.silos.lock() {
        woken.extend(silos);
    }
    wake.notify.notify_one();
}

/// The same for every open silo, when the app comes back to the screen.
pub(crate) fn wake_sync_all(app: &AppHandle) {
    let wake = app.state::<SyncWake>();
    wake.all.store(true, std::sync::atomic::Ordering::SeqCst);
    wake.notify.notify_one();
}

/// Syncs every open silo that owes a copy something due now, has more left
/// from its last pass, or has not pulled for two minutes, for as long as the
/// app runs. Quiet on failure: a phone is often offline.
pub fn spawn_auto_sync(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        // On the clock that only goes forward: the wall clock set back an
        // hour stopped these passes for that hour.
        let mut last_pull: std::collections::HashMap<Uuid, std::time::Duration> =
            Default::default();
        // Silos whose last pass left work for the next one.
        let mut more: std::collections::HashSet<Uuid> = Default::default();
        // Silos someone unlocked or came back to, and when: they get a pass
        // that ran, not one that stood down for another, within two minutes.
        let mut wanted: std::collections::HashMap<Uuid, std::time::Duration> = Default::default();
        // Silos that stopped before reaching a copy (rebuild, rejoin, a
        // replaced key), held until their next pull: they still owe records,
        // and nothing else would stop a pass every tick.
        let mut held: std::collections::HashMap<Uuid, std::time::Duration> = Default::default();
        // Silos told this phone's name since the app started.
        let mut announced: std::collections::HashSet<Uuid> = Default::default();
        let mut first = true;
        let mut soon = false;
        loop {
            // The first tick straight away: what changed elsewhere while the
            // app was closed should show up now, not a quarter minute later.
            if !first {
                let tick = std::time::Duration::from_secs(if soon { 2 } else { 15 });
                let wake = app.state::<SyncWake>();
                tokio::select! {
                    _ = tokio::time::sleep(tick) => {}
                    _ = wake.notify.notified() => {}
                }
            }
            first = false;
            soon = false;
            let state = app.state::<AppState>();
            let host = host(&app);
            let mut woken: std::collections::HashSet<Uuid> = {
                let wake = app.state::<SyncWake>();
                let mut woken = wake
                    .silos
                    .lock()
                    .map(|mut s| std::mem::take(&mut *s))
                    .unwrap_or_default();
                if wake.all.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    woken.extend(state.open_silo_ids());
                }
                woken
            };
            woken.retain(|id| state.session_is_open(*id));
            let now = crate::background::since_boot();
            for id in woken {
                last_pull.remove(&id);
                held.remove(&id);
                wanted.insert(id, now);
            }
            wanted.retain(|id, at| {
                state.session_is_open(*id)
                    && now.saturating_sub(*at) < std::time::Duration::from_secs(120)
            });
            let Ok(app_data) = app_data(&app) else {
                continue;
            };
            let registry = load_registry(&app_data);
            for id in state.open_silo_ids() {
                let Some(silo) = registry.get(id).cloned() else {
                    continue;
                };
                if announced.insert(id) {
                    announce_this_phone(&app, &silo).await;
                }
                let asked = wanted.contains_key(&id);
                if !asked && held.get(&id).is_some_and(|until| now < *until) {
                    continue;
                }
                // Cleared right before the pass, as Sync does: a pass waited
                // out in between could have set it again.
                if asked {
                    silentsilo_app::clear_backoff(&state, &host, id);
                }
                // Owed to a copy that is due now, not merely "not on every
                // copy": a disk in a drawer kept this at a pass every tick.
                let work =
                    asked || silentsilo_app::owed_now(&state, &host, id) > 0 || more.contains(&id);
                if !work
                    && last_pull.get(&id).is_some_and(|at| {
                        now.saturating_sub(*at) < std::time::Duration::from_secs(120)
                    })
                {
                    continue;
                }
                // Away from the screen Android keeps the app off the network,
                // and a pass only to look for news would fail at every
                // provider. Changes still waiting are tried all the same.
                if !work
                    && !app
                        .state::<crate::background::BackgroundLock>()
                        .is_visible()
                {
                    continue;
                }
                let outcome = crate::background::run_pass(
                    &app,
                    crate::background::PassKind::Foreground,
                    &silo,
                    false,
                )
                .await;
                match outcome {
                    // Stopped with the app, or another pass runs there: tried
                    // again soon if someone is waiting for it.
                    None | Some(Ok(SyncReport { skipped: true, .. })) => {
                        soon |= asked;
                    }
                    Some(Ok(report)) if report.error.is_none() => {
                        wanted.remove(&id);
                        last_pull.insert(id, now);
                        if report.more_to_do {
                            more.insert(id);
                        } else {
                            more.remove(&id);
                        }
                        if report.needs_rebuild
                            || report.needs_rejoin
                            || report.key_material_replaced
                        {
                            held.insert(id, now + std::time::Duration::from_secs(120));
                        }
                    }
                    // A failure holds the silo until its next pull is due.
                    _ => {
                        wanted.remove(&id);
                        last_pull.insert(id, now);
                        more.remove(&id);
                    }
                }
            }
        }
    });
}

/// Rebuilds this phone's copy of the silo from the latest snapshot in storage,
/// for a phone that fell behind a compaction: without it nothing syncs in
/// either direction. This phone's changes not sent yet are kept and sent
/// after. Progress as a join's.
#[tauri::command]
pub async fn vault_rebuild(app: AppHandle, state: State<'_, AppState>) -> Result<usize, String> {
    let silo = active_silo(&state)?;
    let targets = silentsilo_vault::load_targets(silo.id);
    if targets.is_empty() {
        return Err("This silo has no backup storage set up.".into());
    }
    let dek = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .ok_or("Unlock the silo first.")?
            .dek
            .clone()
    };
    // No pass alongside: it would replay what it fetched against the old
    // horizon onto the rebuilt tree.
    let _held = SyncHold::take(&state).await;
    let mut best: Option<(
        silentsilo_vfs::snapshot::Snapshot,
        Vec<silentsilo_vfs::OpRecord>,
    )> = None;
    for target in &targets {
        let Ok(store) = target.config.open() else {
            continue;
        };
        let emitter = app.clone();
        let mut report = move |fetched: usize, total: usize| {
            let _ = emitter.emit(
                "join-progress",
                JoinProgress {
                    fetched,
                    total,
                    building: false,
                },
            );
        };
        if let Ok(Some(found)) =
            silentsilo_sync::fetch_rebuild_reporting(&*store, &dek, &mut report).await
        {
            let better = best.as_ref().is_none_or(|(snapshot, ops)| {
                (found.0.horizon, found.1.len()) > (snapshot.horizon, ops.len())
            });
            if better {
                best = Some(found);
            }
        }
    }
    let (snapshot, incoming) =
        best.ok_or("Backup storage holds nothing to rebuild this silo from.")?;
    let _ = app.emit(
        "join-progress",
        JoinProgress {
            fetched: 0,
            total: 0,
            building: true,
        },
    );
    let handle = app.clone();
    let applied = tauri::async_runtime::spawn_blocking(move || {
        let state = handle.state::<AppState>();
        let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = sessions
            .get_mut(&silo.id)
            .ok_or("The silo was locked during the rebuild.")?;
        let applied = silentsilo_sync::apply_rebuild(&mut session.conn, &snapshot, incoming)
            .map_err(|e| e.to_string())?
            .replay
            .applied;
        Ok::<_, String>(applied)
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = app.emit("vault-changed", ());
    Ok(applied)
}

/// Holds off every sync pass while it lives: waits for the running ones to
/// finish, then takes core's hold.
pub(crate) struct SyncHold<'a>(&'a AppState);

impl<'a> SyncHold<'a> {
    pub(crate) async fn take(state: &'a AppState) -> SyncHold<'a> {
        while !state.try_hold_sync() {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
        SyncHold(state)
    }
}

impl Drop for SyncHold<'_> {
    fn drop(&mut self) {
        self.0.release_sync_hold();
    }
}

/// Tells the silo what this phone is called, as the desktop does, so its
/// Devices list names the phone instead of "Unnamed device": the name of
/// this phone's key in the silo, else the name the phone gives itself.
/// Recorded only when it changed, so it costs nothing on later opens.
async fn announce_this_phone(app: &AppHandle, silo: &SiloEntry) {
    let label = crate::backup::phone_label(app, silo);
    let name = if this_phone_key(app, silo).is_some() {
        label
    } else {
        app.state::<crate::device_key::DeviceKey<tauri::Wry>>()
            .device_name()
            .await
            .unwrap_or(label)
    };
    let platform = if cfg!(target_os = "ios") {
        "iOS"
    } else {
        "Android"
    };
    let _ = app
        .state::<AppState>()
        .with_session_id(silo.id, |_session, vfs| {
            vfs.announce_device(Some(&name), platform)
        });
}

/// iOS can move an app's data container when the app is reinstalled or
/// updated, so the absolute path a silo was saved under goes stale while
/// the silo itself sits in this app's `silos/` folder as before. Such
/// entries are pointed back at it before anything opens a silo.
pub fn rehome_silos(app_data: &std::path::Path) {
    let mut registry = load_registry(app_data);
    let mut moved = false;
    for silo in &mut registry.silos {
        let here = app_data.join("silos").join(silo.id.to_string());
        if !silo.path.exists() && here.is_dir() {
            silo.path = here;
            moved = true;
        }
    }
    if moved {
        let _ = save_registry(app_data, &registry);
    }
}

/// The silo opened last time, so a restart lands on its unlock screen.
pub fn restore_focus(app: &AppHandle, state: &AppState) {
    let Ok(app_data) = app_data(app) else {
        return;
    };
    let registry = load_registry(&app_data);
    let focused = registry
        .active
        .and_then(|id| registry.get(id).cloned())
        .or_else(|| registry.silos.first().cloned());
    if let Ok(mut active) = state.active_silo.lock() {
        *active = focused;
    }
}

#[cfg(test)]
mod rehome_tests {
    use super::*;

    #[test]
    fn a_silo_left_under_an_old_container_path_is_found_again() {
        let data = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4();
        std::fs::create_dir_all(data.path().join("silos").join(id.to_string())).unwrap();
        let gone =
            std::path::PathBuf::from("/private/var/mobile/Containers/Data/Application/OLD/silos")
                .join(id.to_string());
        let kept = data.path().join("elsewhere");
        std::fs::create_dir_all(&kept).unwrap();
        let other = Uuid::new_v4();
        save_registry(
            data.path(),
            &silentsilo_vault::SiloRegistry {
                silos: vec![
                    SiloEntry {
                        id,
                        name: "Personal".into(),
                        path: gone,
                        last_opened: 0,
                        auto_lock_minutes: None,
                    },
                    SiloEntry {
                        id: other,
                        name: "Work".into(),
                        path: kept.clone(),
                        last_opened: 0,
                        auto_lock_minutes: None,
                    },
                ],
                active: Some(id),
            },
        )
        .unwrap();

        rehome_silos(data.path());

        let registry = load_registry(data.path());
        assert_eq!(
            registry.silos[0].path,
            data.path().join("silos").join(id.to_string())
        );
        assert_eq!(
            registry.silos[1].path, kept,
            "a silo where it was saved stays put"
        );
    }
}

#[cfg(test)]
mod key_tests {
    use super::*;

    const PASSWORD: &str = "lantern-gravel-oxidize-tuba";

    /// Stands in for the phone's Keystore or Keychain on a test host with no
    /// keyring (Linux CI, a Mac over SSH). Windows keeps DPAPI.
    fn host_protector() {
        struct Flip;
        impl silentsilo_vault::LocalProtector for Flip {
            fn protect(&self, data: &[u8]) -> Option<Vec<u8>> {
                Some(data.iter().map(|b| b ^ 0x5a).collect())
            }
            fn unprotect(&self, data: &[u8]) -> Option<Vec<u8>> {
                self.protect(data)
            }
        }
        let _ = silentsilo_vault::set_local_protector(Box::new(Flip));
    }

    fn silo_at(root: &std::path::Path, id: Uuid) -> SiloEntry {
        SiloEntry {
            id,
            name: "Personal".into(),
            path: root.to_path_buf(),
            last_opened: 0,
            auto_lock_minutes: None,
        }
    }

    fn key(credential_id: &str, kind: &str) -> StoredFidoCredential {
        StoredFidoCredential {
            kind: kind.into(),
            derivation: String::new(),
            policy: String::new(),
            credential_id: credential_id.into(),
            public_key: String::new(),
            key_slot: 0,
            rp_id: "silentsilo.com".into(),
            label: String::new(),
            wrapped_dek: "00".into(),
            platform: true,
            revoked: false,
            unconfirmed: false,
            followed: false,
        }
    }

    #[test]
    fn only_the_key_this_phone_enrolled_is_its_own() {
        let data = tempfile::tempdir().unwrap();
        let root = data.path().join("silo");
        std::fs::create_dir_all(&root).unwrap();
        let silo = silo_at(&root, Uuid::new_v4());
        let kind = silentsilo_vault::KIND_ANDROID_KEYSTORE;
        // Another phone's key of the same kind, taken in from storage.
        let mut other = key("aa", kind);
        other.unconfirmed = true;
        let keys = silentsilo_vault::StoredFidoKeys {
            keys: vec![other, key("bb", kind)],
        };
        silentsilo_vault::save_fido_keys(&root, &keys, silentsilo_vault::Authority::Machine)
            .unwrap();
        assert_eq!(this_phone_key_in(data.path(), &silo), None);

        let mut map = std::collections::HashMap::new();
        map.insert(silo.id, "bb".to_string());
        std::fs::write(
            data.path().join("device-keys.json"),
            serde_json::to_vec(&map).unwrap(),
        )
        .unwrap();
        assert_eq!(this_phone_key_in(data.path(), &silo).as_deref(), Some("bb"));

        // Removed from the silo, it is no longer this phone's key.
        let mut keys = silentsilo_vault::load_fido_keys(&root).unwrap();
        keys.keys[1].revoked = true;
        silentsilo_vault::save_fido_keys(&root, &keys, silentsilo_vault::Authority::Machine)
            .unwrap();
        assert_eq!(this_phone_key_in(data.path(), &silo), None);
    }

    #[test]
    fn the_last_key_removed_leaves_the_silo_under_the_password() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("silo");
        let id = Uuid::new_v4();
        host_protector();
        silentsilo_vault::save_credentials(&LocalVaultAuth {
            vault_id: id,
            device_secret: "secret-a".into(),
        })
        .unwrap();
        let session = VaultSession::provision(root.clone(), id, "secret-a").unwrap();
        silentsilo_vfs::Vfs::new(&session)
            .ensure_initialized()
            .unwrap();
        // A security key works on any build, so it opens the silo here.
        let security_key = DeviceKey {
            kind: silentsilo_vault::KIND_FIDO2.into(),
            derivation: silentsilo_vault::DERIVATION_HMAC_V1.into(),
            credential_id: "0a0b0c".into(),
            public_key: String::new(),
            wrap_key: [7; 32],
            label: "YubiKey".into(),
        };
        flows::enrol_device_key(&session, &security_key).unwrap();
        let envelope = tauri::async_runtime::block_on(flows::set_unlock_password(
            flows::OpenSilo::of(&session),
            &[],
            PASSWORD,
            &[],
            true,
            silentsilo_vault::Authority::Machine,
        ))
        .unwrap();
        assert!(flows::key_opens_here(&root));
        let silo = silo_at(&root, id);
        // A key still opens it: nothing to do.
        guard_after_removal(&silo).unwrap();
        assert!(flows::password_guard_missing(&root, &envelope));

        let mut keys = silentsilo_vault::load_fido_keys(&root).unwrap();
        keys.keys[0].revoked = true;
        silentsilo_vault::save_fido_keys(&root, &keys, silentsilo_vault::Authority::Machine)
            .unwrap();
        guard_after_removal(&silo).unwrap();
        assert!(!flows::password_guard_missing(&root, &envelope));
        drop(session);
        flows::open_with_password(root.clone(), PASSWORD, id).expect("the password opens it");
        silentsilo_vault::clear_credentials(id);
    }
}
