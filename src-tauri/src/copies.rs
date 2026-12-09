//! Every place the open silo backs up to, from the phone: the list, and a
//! destination added, changed, filled or removed. All are equal; the sync
//! pass writes to every one of them.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use silentsilo_app::{AppState, StoreConfigInput, StoreConfigView};
use silentsilo_vault::{BackupTarget, TargetRole};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::{SyncHold, active_silo};

/// One destination as the screen lists it: never a secret.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyView {
    id: String,
    label: String,
    config: StoreConfigView,
    /// Unix seconds of the last pass it took everything, 0 for never or
    /// not known while locked.
    last_success: i64,
    archive: bool,
}

#[tauri::command(async)]
pub fn backup_targets_list(state: State<'_, AppState>) -> Result<Vec<CopyView>, String> {
    let silo = active_silo(&state)?;
    // As every device of the silo follows it: never-delete where this phone
    // or the destination itself says so.
    let targets = silentsilo_app::destination::with_roles(
        &state,
        silo.id,
        silentsilo_vault::load_targets(silo.id),
    );
    let written: Vec<i64> = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        match sessions.get(&silo.id) {
            Some(session) => targets
                .iter()
                .map(|t| {
                    silentsilo_vfs::target_last_success(&session.conn, t.config.target_id())
                        .unwrap_or(0)
                })
                .collect(),
            None => vec![0; targets.len()],
        }
    };
    Ok(targets
        .into_iter()
        .zip(written)
        .map(|(target, last_success)| CopyView {
            id: target.config.target_id().to_string(),
            label: target.label,
            config: StoreConfigView::from(&target.config),
            last_success,
            archive: !target.role.allows_delete(),
        })
        .collect())
}

/// Adds another place to back up to, checked before it is saved, as on
/// desktop: storage that cannot be written to is not a copy.
#[tauri::command]
pub async fn backup_target_add(
    app: AppHandle,
    state: State<'_, AppState>,
    config: StoreConfigInput,
    archive: Option<bool>,
) -> Result<(), String> {
    let archive = archive.unwrap_or(false);
    let silo = active_silo(&state)?;
    if !state.open_silo_ids().contains(&silo.id) {
        return Err("Unlock the silo first.".into());
    }
    // Whoever reads the new place gets every change from now on.
    crate::presence::require(&app, &state, &silo, silentsilo_app::Action::BackupOrLog).await?;
    let described = crate::cloud::describe(config, None)?;
    // The test write first: it makes a folder typed for a new copy (an
    // iCloud Drive silo folder), which reads as unreachable until then.
    described
        .store
        .check()
        .await
        .map_err(|e| format!("The backup storage did not accept a test write: {e}"))?;
    silentsilo_sync::refuse_foreign_vault(&*described.store, silo.id)
        .await
        .map_err(|e| e.to_string())?;
    let mut targets = silentsilo_vault::load_targets(silo.id);
    if targets
        .iter()
        .any(|t| t.config.target_id() == described.config.target_id())
    {
        return Err("This silo already backs up there.".into());
    }
    let id = described.config.target_id();
    targets.push(BackupTarget {
        config: described.config.clone(),
        label: String::new(),
        role: role_of(archive),
    });
    silentsilo_vault::save_targets(silo.id, &targets).map_err(|e| e.to_string())?;
    described.adopt().await?;
    if archive {
        // Every device of this release follows it.
        let host = crate::host::MobileHost(app.clone());
        silentsilo_app::destination::set_role(&state, &host, &silo, id, true)
            .await
            .map_err(|_| ROLE_NOT_WRITTEN.to_string())?;
    }
    Ok(())
}

fn role_of(archive: bool) -> TargetRole {
    if archive {
        TargetRole::Archive
    } else {
        TargetRole::Working
    }
}

/// Changes one destination: its connection details, its place, or whether
/// it is never-delete. A blank secret keeps the stored one for the same
/// server and account. Turning never-delete off is written to the
/// destination first: if that fails, nothing changes here.
#[tauri::command]
pub async fn backup_target_update(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    config: StoreConfigInput,
    archive: bool,
) -> Result<(), String> {
    let silo = active_silo(&state)?;
    if !state.open_silo_ids().contains(&silo.id) {
        return Err("Unlock the silo first.".into());
    }
    let mut targets = silentsilo_vault::load_targets(silo.id);
    let at = targets
        .iter()
        .position(|t| t.config.target_id().to_string() == id)
        .ok_or(NOT_FOUND)?;
    let existing = targets[at].clone();
    let described = crate::cloud::describe(config, Some(existing.config.clone()))?;
    let new_id = described.config.target_id();
    let moved = new_id != existing.config.target_id();
    // Another account on the same server and path (an SFTP folder relative
    // to the user's home) reaches another place too.
    let changed = moved
        || serde_json::to_value(&described.config).ok()
            != serde_json::to_value(&existing.config).ok();
    // As the list shows it: never-delete where this phone or the
    // destination itself says so.
    let was_archive =
        !silentsilo_app::destination::with_roles(&state, silo.id, vec![existing.clone()])[0]
            .role
            .allows_delete();
    if moved && targets.iter().any(|t| t.config.target_id() == new_id) {
        return Err("This silo already backs up there.".into());
    }
    if changed || (was_archive && !archive) {
        crate::presence::require(&app, &state, &silo, silentsilo_app::Action::BackupOrLog).await?;
    }
    if changed {
        described
            .store
            .check()
            .await
            .map_err(|e| format!("The backup storage did not accept a test write: {e}"))?;
        // It has to hold this silo already: pointed at an empty place, the
        // old one reads as replaced while only this phone's content went
        // across.
        let found = silentsilo_sync::read_manifest(&*described.store)
            .await
            .map_err(|e| e.to_string())?
            .map(|m| m.vault_id);
        place_for_this_silo(found, silo.id)?;
    }
    let host = crate::host::MobileHost(app.clone());
    if was_archive && !archive && !moved {
        silentsilo_app::destination::set_role(&state, &host, &silo, new_id, false).await?;
    }
    targets[at] = BackupTarget {
        config: described.config.clone(),
        label: existing.label,
        role: role_of(archive),
    };
    silentsilo_vault::save_targets(silo.id, &targets).map_err(|e| e.to_string())?;
    described.adopt().await?;
    if archive && (moved || !was_archive) {
        silentsilo_app::destination::set_role(&state, &host, &silo, new_id, true)
            .await
            .map_err(|_| ROLE_NOT_WRITTEN.to_string())?;
    }
    Ok(())
}

const NOT_FOUND: &str = silentsilo_core::coded!(
    "err.copy_not_found",
    "That backup destination is not set up for this silo."
);
const ROLE_NOT_WRITTEN: &str = silentsilo_core::coded!(
    "err.destination_role_not_written",
    "Saved here, but the destination could not be told it is never-delete, so other devices may still delete there. Sync, then save it again."
);

/// A device of the silo and the destinations it writes to, by id.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandDevice {
    name: String,
    this_device: bool,
    copies: Vec<String>,
}

/// Devices that share no destination with all the others, as far as this
/// phone can tell, or would once `without` is removed.
#[tauri::command]
pub fn backup_islands(
    app: AppHandle,
    state: State<'_, AppState>,
    without: Option<String>,
) -> Result<Option<Vec<IslandDevice>>, String> {
    let silo = active_silo(&state)?;
    let without = without.and_then(|id| uuid::Uuid::parse_str(&id).ok());
    let host = crate::host::MobileHost(app.clone());
    let Some(found) = silentsilo_app::destination::islands(&state, &host, silo.id, without) else {
        return Ok(None);
    };
    let devices = state
        .with_vfs(|_session, vfs| vfs.list_devices())
        .unwrap_or_default();
    Ok(Some(
        found
            .devices
            .into_iter()
            .map(|(id, copies)| {
                let known = devices.iter().find(|d| d.id == id);
                IslandDevice {
                    name: known
                        .and_then(|d| d.label.clone().or_else(|| d.system_name.clone()))
                        .unwrap_or_default(),
                    this_device: known.is_some_and(|d| d.is_this_device),
                    copies: copies.iter().map(|c| c.to_string()).collect(),
                }
            })
            .collect(),
    ))
}

static FILL_STOP: AtomicBool = AtomicBool::new(false);

/// Fills a destination from the most recently written other one, an
/// ordinary one when there is any (a never-delete one keeps what was
/// deleted). Without it a new destination gets the records at once but the
/// files only through the daily check, a hundred a day. Ciphertext throughout; stopping is safe and the next fill skips
/// what already landed. The phone carries every byte, so the screen asks
/// first.
#[tauri::command]
pub async fn backup_target_fill(app: AppHandle, id: String) -> Result<usize, String> {
    FILL_STOP.store(false, Ordering::SeqCst);
    let state = app.state::<AppState>();
    let silo = active_silo(&state)?;
    let targets = silentsilo_app::destination::with_roles(
        &state,
        silo.id,
        silentsilo_vault::load_targets(silo.id),
    );
    let into = targets
        .iter()
        .find(|t| t.config.target_id().to_string() == id)
        .ok_or(NOT_FOUND)?;
    let written = |t: &BackupTarget| {
        state
            .with_vfs(|session, _| {
                Ok(
                    silentsilo_vfs::target_last_success(&session.conn, t.config.target_id())
                        .unwrap_or(0),
                )
            })
            .unwrap_or(0)
    };
    let others: Vec<&BackupTarget> = targets
        .iter()
        .filter(|t| t.config.target_id() != into.config.target_id())
        .collect();
    let source = others
        .iter()
        .filter(|t| t.role.allows_delete())
        .max_by_key(|t| written(t))
        .or_else(|| others.iter().max_by_key(|t| written(t)))
        .ok_or(silentsilo_core::coded!(
            "err.destination_no_source",
            "This silo has no other backup destination to fill from."
        ))?;
    let from = source.config.open().map_err(|e| e.to_string())?;
    let to = into.config.open().map_err(|e| e.to_string())?;
    // The key decides what may be written over: a copy that missed a
    // rotation must not put the old key back on the other one.
    let dek = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .ok_or("Unlock the silo first.")?
            .dek
            .clone()
    };
    let keys = match silentsilo_vault::load_fido_keys(&silo.path) {
        Ok(keys) => keys,
        Err(silentsilo_vault::VaultError::InvalidCredentials) => {
            silentsilo_vault::StoredFidoKeys { keys: Vec::new() }
        }
        Err(silentsilo_vault::VaultError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            silentsilo_vault::StoredFidoKeys { keys: Vec::new() }
        }
        Err(e) => return Err(format!("This silo's list of keys could not be read: {e}")),
    };
    // No pass alongside: one pushing into the copy would interleave with it.
    let held = SyncHold::take(&state).await;
    let emitter = app.clone();
    let outcome = silentsilo_sync::seed_target_checked(
        &*from,
        &*to,
        &dek,
        &keys,
        &mut move |progress: silentsilo_sync::SeedProgress| {
            let _ = emitter.emit("fill-progress", progress);
        },
        &|| FILL_STOP.load(Ordering::SeqCst),
    )
    .await
    .map_err(|e| match e {
        silentsilo_sync::SyncError::Cancelled => "Stopped.".to_string(),
        other => other.to_string(),
    })?;
    drop(held);
    if !outcome.failed.is_empty() {
        return Err(format!(
            "Copied {} of {}, and {} would not copy. The first was {}: {}",
            outcome.copied,
            outcome.copied + outcome.failed.len(),
            outcome.failed.len(),
            outcome.failed[0].0,
            outcome.failed[0].1
        ));
    }
    // The pass after it settles what this device still thinks it owes there.
    let pass = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::background::run_pass(
            &pass,
            crate::background::PassKind::Foreground,
            &silo,
            false,
        )
        .await;
    });
    Ok(outcome.copied)
}

#[tauri::command(async)]
pub fn backup_target_fill_stop() {
    FILL_STOP.store(true, Ordering::SeqCst);
}

/// Stops backing up to a destination. Nothing there is deleted. The last one
/// stays: a phone silo with none reads as one still being created.
#[tauri::command]
pub async fn backup_target_remove(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let silo = active_silo(&state)?;
    if !state.open_silo_ids().contains(&silo.id) {
        return Err("Unlock the silo first.".into());
    }
    if !silentsilo_vault::load_targets(silo.id)
        .iter()
        .any(|t| t.config.target_id().to_string() == id)
    {
        return Err(NOT_FOUND.into());
    }
    // As for adding or changing one.
    crate::presence::require(&app, &state, &silo, silentsilo_app::Action::BackupOrLog).await?;
    let data_dir = crate::paths::data_dir(&app)?;
    let sending_here = uuid::Uuid::parse_str(&id)
        .is_ok_and(|target| crate::backup::sends_to(&data_dir, silo.id, target));
    // What phone backup sent there and no device imported yet would stay
    // there unread: a sync takes it in first. A place that does not answer
    // is removed all the same; nothing can be read from it either way.
    if sending_here
        && let Ok(waiting) = crate::backup::waiting_for(&data_dir, silo.id).await
        && waiting > 0
    {
        return Err(silentsilo_core::coded::coded_with(
            "err.destination_items_waiting",
            format!(
                "Items phone backup sent are still waiting on this destination ({waiting}). Sync first, then remove it."
            ),
            &[("count", &waiting)],
        ));
    }
    // Read after the check: a change made meanwhile stays.
    let targets = silentsilo_vault::load_targets(silo.id);
    if targets.len() <= 1 {
        return Err(silentsilo_core::coded!(
            "err.destination_only_one",
            "This is the silo's only backup destination. Add another before removing it."
        )
        .into());
    }
    let (removed, kept): (Vec<_>, Vec<_>) = targets
        .into_iter()
        .partition(|t| t.config.target_id().to_string() == id);
    // A cloud sign-in ends with the copy, at the provider where that touches
    // nothing else.
    if removed.is_empty() {
        return Err(NOT_FOUND.into());
    }
    silentsilo_vault::save_targets(silo.id, &kept).map_err(|e| e.to_string())?;
    for target in removed.iter().filter(|t| t.config.cloud().is_some()) {
        silentsilo_vault::end_cloud_sign_in(&target.config).await;
    }
    // Phone backup sent there: it moves to another destination now rather
    // than stopping unseen.
    if sending_here {
        crate::backup::move_after_removal(app, state)
            .await
            .map_err(|e| {
                silentsilo_core::coded::coded_with(
                    "err.phone_backup_not_moved",
                    format!("The destination was removed, but phone backup could not move to another one ({e}). Turn phone backup off and on again."),
                    &[("error", &e)],
                )
            })?;
    }
    Ok(())
}

/// What a destination's new connection may point at: the place this silo
/// is already in (a server that moved, a new password). An empty place is
/// a new destination, filled before the old one goes.
fn place_for_this_silo(found: Option<uuid::Uuid>, vault_id: uuid::Uuid) -> Result<(), String> {
    match found {
        Some(id) if id == vault_id => Ok(()),
        Some(_) => Err(silentsilo_core::coded!(
            "err.destination_other_silo",
            "That place holds a different silo."
        )
        .into()),
        None => Err(silentsilo_core::coded!(
            "err.destination_move_empty",
            "That place does not hold this silo yet. Add it as a new destination, let it fill, then remove the old one."
        )
        .into()),
    }
}

#[cfg(test)]
mod place_tests {
    use super::place_for_this_silo;

    #[test]
    fn a_connection_changed_only_to_where_this_silo_already_is() {
        let (this, other) = (uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        assert!(place_for_this_silo(Some(this), this).is_ok());
        let empty = place_for_this_silo(None, this).unwrap_err();
        assert!(empty.contains("err.destination_move_empty"), "{empty}");
        let foreign = place_for_this_silo(Some(other), this).unwrap_err();
        assert!(foreign.contains("err.destination_other_silo"), "{foreign}");
    }
}
