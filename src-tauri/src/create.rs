//! A silo made on the phone, and its storage set or changed from the phone.
//! The same steps the desktop takes, in its order: the silo, then its first
//! key, then a recovery code, then storage and a first sync. Nothing reaches
//! storage until it is saved here.

use serde::Serialize;
use silentsilo_app::{AppState, StoreConfigInput};
use silentsilo_core::VaultMeta;
use silentsilo_store::StoreConfig;
use silentsilo_vault::{
    BackupTarget, LocalVaultAuth, SiloEntry, TargetRole, VaultSession, load_registry, save_registry,
};
use silentsilo_vfs::Vfs;
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::commands::{active_silo, host};

/// Makes a new silo on the phone and opens it. Only a device secret opens
/// it until the phone key is added, which is the next step.
#[tauri::command]
pub async fn silo_create(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
) -> Result<VaultMeta, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Give the silo a name.".into());
    }
    let app_data = crate::background::data_dir()
        .cloned()
        .ok_or("The app's folder is not known yet.")?;
    let mut registry = load_registry(&app_data);
    if registry
        .silos
        .iter()
        .any(|s| s.name.eq_ignore_ascii_case(&name))
    {
        return Err("A silo with that name is already on this phone.".into());
    }

    let vault_id = Uuid::new_v4();
    let root = app_data.join("silos").join(vault_id.to_string());
    let device_secret = hex::encode(silentsilo_crypto::generate_dek().as_bytes());
    let (session, meta) = tauri::async_runtime::spawn_blocking({
        let root = root.clone();
        let device_secret = device_secret.clone();
        move || -> Result<(VaultSession, VaultMeta), String> {
            std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
            silentsilo_vault::write_marker(&root, vault_id).map_err(|e| e.to_string())?;
            silentsilo_vault::save_credentials(&LocalVaultAuth {
                vault_id,
                device_secret: device_secret.clone(),
            })
            .map_err(|e| e.to_string())?;
            let session = VaultSession::provision(root, vault_id, &device_secret)
                .map_err(|e| e.to_string())?;
            let vfs = Vfs::new(&session);
            vfs.ensure_initialized().map_err(|e| e.to_string())?;
            let meta = vfs.meta().map_err(|e| e.to_string())?;
            session.backup_locally().map_err(|e| e.to_string())?;
            Ok((session, meta))
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    let entry = SiloEntry {
        id: vault_id,
        name,
        path: root,
        last_opened: 0,
        auto_lock_minutes: None,
    };
    registry.upsert(entry.clone());
    registry.active = Some(vault_id);
    save_registry(&app_data, &registry).map_err(|e| e.to_string())?;
    *state.active_silo.lock().map_err(|e| e.to_string())? = Some(entry);
    state.open_session(&host(&app), vault_id, session)?;
    app.state::<crate::presence::Presence>().opened(vault_id);
    crate::audit::set_unlocked_with(vault_id, None);
    crate::audit::start_by_default_off_thread(&app, vault_id).await;
    Ok(meta)
}

/// A silo made here whose making stopped before its first key, the app
/// closed or the phone locked in between. No key and no recovery code, so
/// only the device secret it was made with opens it. Backup storage comes
/// after the key, so a silo that has some is not one being made: its keys
/// and code went missing, and the device secret alone must not open it.
pub(crate) fn keyless(silo: &SiloEntry) -> bool {
    !silentsilo_vault::is_fido_enrolled(&silo.path)
        && !silentsilo_app::flows::has_password(&silo.path)
        && silentsilo_vault::load_recovery_envelope(&silo.path).is_err()
        && silentsilo_vault::load_credentials(silo.id).is_ok()
        && silentsilo_vault::load_targets(silo.id).is_empty()
}

/// Opens a [`keyless`] silo again, so its making can go on from the key.
#[tauri::command]
pub async fn silo_resume_new(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<VaultMeta, String> {
    let silo = active_silo(&state)?;
    if !keyless(&silo) {
        return Err("This silo already has a key. Unlock it with that.".into());
    }
    let secret = silentsilo_vault::load_credentials(silo.id).map_err(|e| e.to_string())?;
    let root = silo.path.clone();
    let (session, meta) = tauri::async_runtime::spawn_blocking(move || {
        let session = VaultSession::open_with_device_secret(root, &secret.device_secret)
            .map_err(|e| e.to_string())?;
        let meta = Vfs::new(&session).meta().map_err(|e| e.to_string())?;
        Ok::<_, String>((session, meta))
    })
    .await
    .map_err(|e| e.to_string())??;
    state.open_session(&host(&app), silo.id, session)?;
    crate::audit::set_unlocked_with(silo.id, None);
    crate::audit::start_by_default_off_thread(&app, silo.id).await;
    Ok(meta)
}

/// The date a new code has to come after, from an envelope already made:
/// none when that envelope's date is not one this silo can vouch for.
/// Storage can strip the tags and write any date, and a phone before 1.13
/// kept such an envelope too: dated after it, every later code sat at the
/// end of time.
fn code_dated_after(
    envelope: &silentsilo_vault::RecoveryEnvelope,
    kek: &silentsilo_crypto::ContentKek,
    dek: &silentsilo_crypto::MasterDek,
) -> Option<i64> {
    envelope
        .date_is_believable(kek, dek)
        .then(|| envelope.created_at.saturating_add(1))
}

/// Makes the open silo's recovery code and returns it, the only time it is
/// shown. A code made again replaces the old one once it syncs. The code
/// opens the silo for good, so the owner is asked first.
#[tauri::command]
pub async fn recovery_create(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let silo = active_silo(&state)?;
    // On a silo an organisation administers, a new code cuts off the one in
    // the organisation's safe. Desktop asks for the organisation's key; the
    // phone has no way to, so it refuses.
    if silentsilo_vault::load_fido_keys(&silo.path).is_ok_and(|keys| keys.is_org_controlled()) {
        return Err(silentsilo_core::coded!(
            "err.org_code_on_computer",
            "An organisation manages this silo. Make a new recovery code on a computer, with the organisation's key."
        )
        .into());
    }
    crate::presence::require(&app, &state, &silo, silentsilo_app::Action::RecoveryChange).await?;
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::RECOVERY_CODE_CHANGED).with("now", "new code"),
    )
    .await?;
    let (dek, kek) = state.with_session_id(silo.id, |session, _vfs| {
        Ok((session.dek.clone(), session.kek.clone()))
    })?;
    // Dated after the code before it and after any "turned off", even on a
    // phone whose clock is behind the device that made them: the passes keep
    // the newer code and drop any made before a "turned off".
    let mut earliest = silentsilo_vault::load_recovery_envelope(&silo.path)
        .ok()
        .and_then(|e| code_dated_after(&e, &kek, &dek))
        .unwrap_or(0);
    for target in silentsilo_vault::load_targets(silo.id) {
        let Ok(store) = target.config.open() else {
            continue;
        };
        if let Ok(Some(off)) =
            silentsilo_sync::revoked_at(&*store, &kek, silentsilo_sync::RECOVERY_MARKER_ID).await
        {
            earliest = earliest.max(off.saturating_add(1));
        }
        // Not one this silo cannot vouch for: a date storage made up would
        // push every code after it into the future.
        if let Ok(Some(stored)) = silentsilo_sync::fetch_recovery_envelope(&*store).await
            && let Some(after) = code_dated_after(&stored, &kek, &dek)
        {
            earliest = earliest.max(after);
        }
    }
    state.with_session_id(silo.id, |session, _vfs| {
        let (code, mut envelope) =
            silentsilo_vault::create_recovery_envelope(&session.dek, &session.kek)
                .map_err(|e| silentsilo_core::CoreError::Invalid(e.to_string()))?;
        envelope.date_after(earliest, &session.kek, &session.dek);
        silentsilo_vault::save_recovery_envelope(&session.paths.root, &envelope)
            .map_err(|e| silentsilo_core::CoreError::Invalid(e.to_string()))?;
        Ok(code)
    })
}

/// Where the silo's backup is, without its secrets, for the screen that
/// changes it.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StorageView {
    configured: bool,
    kind: String,
    endpoint: String,
    region: String,
    bucket: String,
    prefix: String,
    path_style: bool,
    access_key_id: String,
    url: String,
    host: String,
    port: u16,
    username: String,
    path: String,
    /// `password` or `key`, so an edit keeps signing in the same way.
    auth_method: String,
    /// The SFTP server key confirmed before, to notice when it changes.
    host_fingerprint: String,
    /// How many destinations the silo has.
    copies: usize,
}

/// One destination as the form shows it, `id` or else the first, to edit.
#[tauri::command(async)]
pub fn storage_view(state: State<'_, AppState>, id: Option<String>) -> Result<StorageView, String> {
    let silo = active_silo(&state)?;
    let targets = silentsilo_vault::load_targets(silo.id);
    let chosen = match id {
        Some(id) => Some(
            targets
                .iter()
                .find(|t| t.config.target_id().to_string() == id)
                .ok_or(silentsilo_core::coded!(
                    "err.copy_not_found",
                    "That backup destination is not set up for this silo."
                ))?,
        ),
        None => targets.first(),
    };
    let Some(first) = chosen else {
        return Ok(StorageView::default());
    };
    let mut view = StorageView {
        configured: true,
        copies: targets.len(),
        ..StorageView::default()
    };
    match &first.config {
        StoreConfig::S3(c) => {
            view.kind = "s3".into();
            view.endpoint = c.endpoint.clone();
            view.region = c.region.clone();
            view.bucket = c.bucket.clone();
            view.prefix = c.prefix.clone();
            view.path_style = c.path_style;
            view.access_key_id = c.access_key_id.clone();
        }
        StoreConfig::WebDav(c) => {
            view.kind = "web-dav".into();
            view.url = c.url.clone();
            view.username = c.username.clone();
        }
        StoreConfig::Sftp(c) => {
            view.kind = "sftp".into();
            view.host = c.host.clone();
            view.port = c.port;
            view.username = c.username.clone();
            view.path = c.path.clone();
            view.host_fingerprint = c.host_fingerprint.clone().unwrap_or_default();
            view.auth_method = match c.auth {
                silentsilo_store::SftpAuth::Password { .. } => "password".into(),
                silentsilo_store::SftpAuth::Key { .. } => "key".into(),
            };
        }
        StoreConfig::Folder { .. } => view.kind = "folder".into(),
        StoreConfig::ICloud(c) => {
            view.kind = "icloud".into();
            view.path = c.folder.clone();
        }
        StoreConfig::OneDrive(c) | StoreConfig::Dropbox(c) | StoreConfig::GoogleDrive(c) => {
            view.kind = match &first.config {
                StoreConfig::OneDrive(_) => "onedrive",
                StoreConfig::Dropbox(_) => "dropbox",
                _ => "google-drive",
            }
            .into();
            view.username = c.account_label.clone();
            view.path = c.folder.clone();
        }
    }
    Ok(view)
}

/// Saves the open silo's first backup destination, while it is being set up.
/// Later ones are added, changed and removed on the destinations list.
/// Refused when the place cannot be written to or already holds another
/// silo.
#[tauri::command]
pub async fn storage_save(
    app: AppHandle,
    state: State<'_, AppState>,
    config: StoreConfigInput,
) -> Result<(), String> {
    let silo = active_silo(&state)?;
    if !state.open_silo_ids().contains(&silo.id) {
        return Err("Unlock the silo first.".into());
    }
    // Whoever reads the new place gets every change from now on.
    crate::presence::require(&app, &state, &silo, silentsilo_app::Action::BackupOrLog).await?;
    let mut targets = silentsilo_vault::load_targets(silo.id);
    let described = crate::cloud::describe(config, None)?;
    // The same place again is a retry after a save that stopped part way
    // (a sign-in not yet stored): it carries on rather than refusing.
    let retry = targets.len() == 1 && targets[0].config.target_id() == described.config.target_id();
    if !targets.is_empty() && !retry {
        return Err(silentsilo_core::coded!(
            "err.destination_already_set",
            "This silo already has a backup destination. Add another on the list."
        )
        .into());
    }
    let config = described.config.clone();
    let store = &described.store;
    // The test write first: it makes a folder typed for a new copy (an
    // iCloud Drive silo folder), which reads as unreachable until then. It
    // leaves nothing behind, so another silo's place loses nothing to it.
    store
        .check()
        .await
        .map_err(|e| format!("The backup storage did not accept a test write: {e}"))?;
    silentsilo_sync::refuse_foreign_vault(&**store, silo.id)
        .await
        .map_err(|e| e.to_string())?;

    if retry {
        targets[0].config = config;
    } else {
        targets.push(BackupTarget {
            config,
            label: String::new(),
            role: TargetRole::Working,
        });
    }
    silentsilo_vault::save_targets(silo.id, &targets).map_err(|e| e.to_string())?;
    described.adopt().await
}

#[cfg(test)]
mod recovery_date_tests {
    use super::code_dated_after;
    use silentsilo_crypto::{ContentKek, MasterDek, generate_content_kek, generate_dek};

    fn now() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    }

    fn envelope(kek: &ContentKek, dek: &MasterDek, at: i64) -> silentsilo_vault::RecoveryEnvelope {
        let (_, mut envelope) = silentsilo_vault::create_recovery_envelope(dek, kek).unwrap();
        envelope.created_at = at;
        envelope.authenticate(kek, dek);
        envelope
    }

    #[test]
    fn a_code_of_this_silo_dates_the_next_one() {
        let (kek, dek) = (generate_content_kek(), generate_dek());
        let at = now();
        assert_eq!(
            code_dated_after(&envelope(&kek, &dek, at), &kek, &dek),
            Some(at + 1)
        );
    }

    #[test]
    fn an_untagged_envelope_dated_at_the_end_of_time_does_not_date_the_next_code() {
        let (kek, dek) = (generate_content_kek(), generate_dek());
        let mut planted = envelope(&kek, &dek, i64::MAX);
        planted.auth = None;
        planted.auth_dek = None;
        assert_eq!(code_dated_after(&planted, &kek, &dek), None);
    }

    #[test]
    fn a_tagged_envelope_dated_months_ahead_does_not_date_the_next_code() {
        let (kek, dek) = (generate_content_kek(), generate_dek());
        let ahead = envelope(&kek, &dek, now() + 90 * 86_400);
        assert_eq!(code_dated_after(&ahead, &kek, &dek), None);
    }
}
