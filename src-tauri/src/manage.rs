//! Changing what is in a silo and which silos are on the phone: renaming,
//! the trash, and switching between or removing silos. Named like the
//! desktop's commands they mirror.

use silentsilo_app::AppState;
use silentsilo_core::{FileEntry, FolderEntry, SearchHit, TrashItem};
use silentsilo_vault::{load_registry, save_registry};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::commands::{active_silo, host};

fn id(raw: &str) -> Result<Uuid, String> {
    Uuid::parse_str(raw).map_err(|e| e.to_string())
}

// Renames are logged before, like a trash; moves, restores and new folders
// after, since they are done by then.

#[tauri::command(async)]
pub fn vault_rename_file(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: String,
    new_name: String,
) -> Result<FileEntry, String> {
    let file_id = id(&file_id)?;
    let new_name = new_name.trim();
    let old = state.with_vfs(|_session, vfs| vfs.get_file(file_id).map(|f| f.name))?;
    if old != new_name {
        crate::audit::record(
            &app,
            crate::audit::event(crate::audit::codes::FILE_RENAMED)
                .on(file_id.to_string(), new_name.to_string())
                .with("from", old),
        )?;
    }
    state.with_vfs(|_session, vfs| vfs.rename_file(file_id, new_name))
}

#[tauri::command(async)]
pub fn vault_rename_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    new_name: String,
) -> Result<FolderEntry, String> {
    let folder_id = id(&folder_id)?;
    let new_name = new_name.trim();
    let old = state.with_vfs(|_session, vfs| vfs.get_folder(folder_id).map(|f| f.name))?;
    if old != new_name {
        crate::audit::record(
            &app,
            crate::audit::event(crate::audit::codes::FILE_RENAMED)
                .on(folder_id.to_string(), new_name.to_string())
                .with("from", old)
                .with("folder", true),
        )?;
    }
    state.with_vfs(|_session, vfs| vfs.rename_folder(folder_id, new_name))
}

#[tauri::command(async)]
pub fn vault_move_file(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: String,
    folder_id: String,
) -> Result<FileEntry, String> {
    let (file_id, folder_id) = (id(&file_id)?, id(&folder_id)?);
    let (file, to) = state.with_vfs(|_session, vfs| {
        let file = vfs.move_file(file_id, folder_id)?;
        Ok((file, vfs.get_folder(folder_id)?.path))
    })?;
    log_moved(&app, &file.name, &to);
    Ok(file)
}

#[tauri::command(async)]
pub fn vault_move_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    parent_id: String,
) -> Result<FolderEntry, String> {
    let (folder_id, parent_id) = (id(&folder_id)?, id(&parent_id)?);
    let (folder, to) = state.with_vfs(|_session, vfs| {
        let folder = vfs.move_folder(folder_id, parent_id)?;
        Ok((folder, vfs.get_folder(parent_id)?.path))
    })?;
    log_moved(&app, &folder.name, &to);
    Ok(folder)
}

fn log_moved(app: &AppHandle, name: &str, to: &str) {
    let _ = crate::audit::record(
        app,
        crate::audit::event(crate::audit::codes::FILE_MOVED)
            .with("to", to)
            .with("name", name),
    );
}

/// Every live folder, for choosing where to move something.
#[tauri::command(async)]
pub fn vault_list_all_folders(state: State<'_, AppState>) -> Result<Vec<FolderEntry>, String> {
    state.with_vfs(|_session, vfs| vfs.list_all_folders())
}

/// Names across the whole silo, capped as on the desktop.
#[tauri::command(async)]
pub fn vault_search(state: State<'_, AppState>, query: String) -> Result<Vec<SearchHit>, String> {
    state
        .with_vfs(|_session, vfs| vfs.search_entries(&query, 50))
        .map(|hits| {
            hits.into_iter()
                .map(|mut hit| {
                    hit.entry = crate::commands::for_screen(hit.entry);
                    hit
                })
                .collect()
        })
}

#[tauri::command(async)]
pub fn vault_trash_file(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: String,
) -> Result<(), String> {
    let file_id = id(&file_id)?;
    let name = state.with_vfs(|_session, vfs| vfs.get_file(file_id).map(|f| f.name))?;
    crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FILE_TRASHED).on(file_id.to_string(), name),
    )?;
    state.with_vfs(|_session, vfs| vfs.trash_file(file_id))
}

#[tauri::command(async)]
pub fn vault_trash_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
) -> Result<(), String> {
    let folder_id = id(&folder_id)?;
    let path = state.with_vfs(|_session, vfs| vfs.get_folder(folder_id).map(|f| f.path))?;
    crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FILE_TRASHED).on(folder_id.to_string(), path),
    )?;
    state.with_vfs(|_session, vfs| vfs.trash_folder(folder_id))
}

#[tauri::command(async)]
pub fn vault_list_trash(state: State<'_, AppState>) -> Result<Vec<TrashItem>, String> {
    state
        .with_vfs(|_session, vfs| vfs.list_trash())
        .map(|items| {
            items
                .into_iter()
                .map(|mut item| {
                    item.entry = crate::commands::for_screen(item.entry);
                    item
                })
                .collect()
        })
}

#[tauri::command(async)]
pub fn vault_restore_file(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: String,
) -> Result<FileEntry, String> {
    let file_id = id(&file_id)?;
    let file = state.with_vfs(|_session, vfs| vfs.restore_file(file_id))?;
    let _ = crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FILE_RESTORED)
            .on(file.id.to_string(), file.name.clone()),
    );
    Ok(file)
}

#[tauri::command(async)]
pub fn vault_restore_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
) -> Result<FolderEntry, String> {
    let folder_id = id(&folder_id)?;
    let folder = state.with_vfs(|_session, vfs| vfs.restore_folder(folder_id))?;
    let _ = crate::audit::record(
        &app,
        crate::audit::event(crate::audit::codes::FILE_RESTORED)
            .on(folder.id.to_string(), folder.path.clone()),
    );
    Ok(folder)
}

/// Deletes trashed entries for good: every one when `ids` is empty. The
/// local copies of their content go once a copy holds them; storage copies are left to the
/// orphan sweep, which removes only what stays unreferenced across passes,
/// so a restore made meanwhile on another device loses nothing.
#[tauri::command(async)]
pub fn vault_purge_trash(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    shown: Option<Vec<String>>,
) -> Result<u64, String> {
    let ids: Vec<Uuid> = ids.iter().map(|raw| id(raw)).collect::<Result<_, _>>()?;
    // Emptying: the items the screen listed. What another device trashed
    // since stays for the user to see.
    let shown: Option<Vec<Uuid>> = shown
        .map(|all| all.iter().map(|raw| id(raw)).collect::<Result<_, _>>())
        .transpose()?;
    let silo = active_silo(&state)?;
    let purge = crate::audit::event(crate::audit::codes::FILE_PURGED);
    crate::audit::record(
        &app,
        if ids.is_empty() {
            purge.with("what", "trash")
        } else {
            purge.with("count", ids.len())
        },
    )?;
    let (removed, blobs) = state.with_vfs(|_session, vfs| {
        if ids.is_empty() {
            match &shown {
                Some(shown) => vfs.empty_trash_shown(shown),
                None => vfs.empty_trash(),
            }
        } else {
            vfs.purge_items(&ids)
        }
    })?;
    silentsilo_app::files::release_purged_blobs(
        &crate::commands::host(&app),
        silo.id,
        &silo.path,
        &blobs,
    );
    Ok(removed)
}

#[derive(serde::Serialize)]
pub struct SiloChoice {
    id: String,
    name: String,
    active: bool,
    unlocked: bool,
}

#[tauri::command(async)]
pub fn silo_list(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<SiloChoice>, String> {
    let data = crate::paths::data_dir(&app)?;
    let active = active_silo(&state).ok().map(|s| s.id);
    Ok(load_registry(&data)
        .silos
        .into_iter()
        .map(|s| SiloChoice {
            id: s.id.to_string(),
            name: s.name.clone(),
            active: Some(s.id) == active,
            unlocked: state.session_is_open(s.id),
        })
        .collect())
}

#[tauri::command(async)]
pub fn silo_switch(
    app: AppHandle,
    state: State<'_, AppState>,
    silo_id: String,
) -> Result<(), String> {
    let silo_id = id(&silo_id)?;
    let data = crate::paths::data_dir(&app)?;
    let mut registry = load_registry(&data);
    let entry = registry
        .get(silo_id)
        .cloned()
        .ok_or_else(|| "That silo is not on this phone.".to_string())?;
    registry.active = Some(silo_id);
    save_registry(&data, &registry).map_err(|e| e.to_string())?;
    *state.active_silo.lock().map_err(|e| e.to_string())? = Some(entry);
    Ok(())
}

/// Removes a silo from this phone only: its local copy, this phone's key for
/// it, its storage settings and backup. Storage and the other devices keep
/// the silo; joining again takes the recovery code.
#[tauri::command]
pub async fn silo_remove(
    app: AppHandle,
    state: State<'_, AppState>,
    silo_id: String,
) -> Result<(), String> {
    let silo_id = id(&silo_id)?;
    let data = crate::paths::data_dir(&app)?;
    let mut registry = load_registry(&data);
    let silo = registry
        .get(silo_id)
        .cloned()
        .ok_or_else(|| "That silo is not on this phone.".to_string())?;
    // Only a folder this app made: never follow a registry entry elsewhere.
    let silos_dir = data.join("silos");
    if silo.path.parent() != Some(silos_dir.as_path()) {
        return Err("This silo's folder is not where the app keeps silos.".into());
    }

    state.close_session(&host(&app), silo_id)?;
    if crate::backup::sender_vault(&data) == Some(silo_id) {
        let _ = crate::backup::stop(&app).await;
    }
    if let Some(credential_id) = crate::commands::forget_device_key(&app, silo_id) {
        let _ = app
            .state::<crate::device_key::DeviceKey<tauri::Wry>>()
            .remove(&credential_id)
            .await;
    }
    silentsilo_vault::clear_credentials(silo_id);
    silentsilo_vault::clear_s3_config(silo_id);
    silentsilo_vault::wipe_machine_state(&silo.path);
    let _ = std::fs::remove_dir_all(silentsilo_vault::workdir::secrets_dir_for(silo_id));
    std::fs::remove_dir_all(&silo.path).map_err(|e| e.to_string())?;

    registry.remove(silo_id);
    registry.active = registry.silos.first().map(|s| s.id);
    save_registry(&data, &registry).map_err(|e| e.to_string())?;
    *state.active_silo.lock().map_err(|e| e.to_string())? = registry.silos.first().cloned();
    let _ = app.emit("vault-changed", ());
    Ok(())
}

/// Stars or unstars a file or a folder, as desktop's Favourites does.
#[tauri::command(async)]
pub fn vault_set_favorite(
    state: State<'_, AppState>,
    id: String,
    kind: String,
    favorite: bool,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    state.with_vfs(|_session, vfs| match kind.as_str() {
        "folder" => vfs.set_folder_favorite(id, favorite).map(|_| ()),
        "file" => vfs.set_file_favorite(id, favorite).map(|_| ()),
        _ => Err(silentsilo_core::CoreError::InvalidPath(kind.clone())),
    })
}

/// Every starred file and folder, wherever it is.
#[tauri::command(async)]
pub fn vault_list_favorites(
    state: State<'_, AppState>,
) -> Result<Vec<silentsilo_core::SearchHit>, String> {
    state
        .with_vfs(|_session, vfs| vfs.list_favorites())
        .map(|hits| {
            hits.into_iter()
                .map(|mut hit| {
                    hit.entry = crate::commands::for_screen(hit.entry);
                    hit
                })
                .collect()
        })
}

/// Every device that has changed this silo, this phone among them.
#[tauri::command(async)]
pub fn vault_list_devices(
    state: State<'_, AppState>,
) -> Result<Vec<silentsilo_core::DeviceInfo>, String> {
    state.with_vfs(|_session, vfs| vfs.list_devices())
}

/// Names a device in the list, for every device that syncs.
#[tauri::command(async)]
pub fn vault_set_device_label(
    state: State<'_, AppState>,
    device_id: String,
    label: String,
) -> Result<(), String> {
    let device_id = Uuid::parse_str(&device_id).map_err(|e| e.to_string())?;
    state.with_vfs(|_session, vfs| vfs.set_device_label(device_id, label.trim()))
}
