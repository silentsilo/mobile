//! Earlier versions of a file on the phone: the list on a file's page,
//! restoring one, and the silo's age limit. Core does the work
//! (`silentsilo_app::versions`); opening or saving one goes through the same
//! hand-over as a file (`viewer::file_version_open_with`).

use silentsilo_app::AppState;
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

use crate::commands::{active_silo, host};

/// One version as the file's page shows it.
#[derive(Debug, Clone, serde::Serialize)]
pub struct FileVersionView {
    pub blob_id: String,
    /// When it was written, by the writing device's clock, in seconds.
    pub at: i64,
    pub device: Option<String>,
    pub is_this_device: bool,
    pub size_bytes: i64,
    pub current: bool,
    /// Its bytes are on this phone or on a copy it can reach.
    pub available: bool,
}

fn parse(id: &str) -> Result<Uuid, String> {
    Uuid::parse_str(id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn file_versions(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: String,
) -> Result<Vec<FileVersionView>, String> {
    let file_id = parse(&file_id)?;
    let silo = active_silo(&state)?;
    let versions = silentsilo_app::versions::list_versions(&state, &silo, file_id)?;
    let devices = state
        .with_vfs(|_session, vfs| vfs.list_devices())
        .unwrap_or_default();
    let host = host(&app);
    let available = silentsilo_app::versions::available_versions(&host, &silo, &versions).await;
    let mut out = Vec::with_capacity(versions.len());
    for version in versions {
        let device = devices.iter().find(|d| d.id == version.device_id);
        out.push(FileVersionView {
            blob_id: version.blob_id.to_string(),
            at: version.at,
            device: device.and_then(|d| d.label.clone().or_else(|| d.system_name.clone())),
            is_this_device: device.is_some_and(|d| d.is_this_device),
            size_bytes: version.size_bytes,
            current: version.current,
            available: available.contains(&version.blob_id),
        });
    }
    Ok(out)
}

/// Makes an earlier version the file's content again. Logged first, like
/// every change inside the silo.
#[tauri::command]
pub async fn file_version_restore(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: String,
    blob_id: String,
) -> Result<(), String> {
    let (file_id, blob_id) = (parse(&file_id)?, parse(&blob_id)?);
    let silo = active_silo(&state)?;
    let name = state
        .with_vfs(|_session, vfs| vfs.get_file(file_id))
        .map(|f| f.name)
        .unwrap_or_default();
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::FILE_VERSION_RESTORED)
            .on(file_id.to_string(), name),
    )
    .await?;
    silentsilo_app::versions::restore_version(&state, &host(&app), &silo, file_id, blob_id).await?;
    let _ = app.emit("vault-changed", ());
    Ok(())
}

/// The silo's count and age limit for earlier versions, and what they take
/// per copy.
#[derive(Debug, Clone, serde::Serialize)]
pub struct VersionsSettings {
    pub max_age_days: Option<u32>,
    pub kept: usize,
    /// The copy's label and what earlier versions take there, in bytes.
    pub bytes_per_copy: Vec<(String, u64)>,
}

#[tauri::command(async)]
pub fn versions_settings(state: State<'_, AppState>) -> Result<VersionsSettings, String> {
    let silo = active_silo(&state)?;
    let max_age_days = silentsilo_app::versions::policy_max_age_days(&state, &silo)?;
    let kept = silentsilo_app::versions::policy_keep(&state, &silo)?;
    let held = silentsilo_app::versions::bytes_held(&state, &silo)?;
    let targets = silentsilo_vault::load_targets(silo.id);
    let bytes_per_copy = held
        .into_iter()
        .filter_map(|(id, bytes)| {
            targets
                .iter()
                .find(|t| t.config.target_id() == id)
                // A destination named by nobody is called what it points at.
                .map(|t| {
                    let name = if t.label.is_empty() {
                        t.config
                            .open()
                            .map(|store| store.describe())
                            .unwrap_or_default()
                    } else {
                        t.label.clone()
                    };
                    (name, bytes)
                })
        })
        .collect();
    Ok(VersionsSettings {
        max_age_days,
        kept,
        bytes_per_copy,
    })
}

#[tauri::command]
pub async fn versions_set_max_age(
    app: AppHandle,
    state: State<'_, AppState>,
    max_age_days: Option<u32>,
) -> Result<(), String> {
    let silo = active_silo(&state)?;
    if max_age_days == Some(0) {
        return Err("an age limit is at least one day".into());
    }
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::VERSIONS_POLICY_CHANGED)
            .with("days", max_age_days.unwrap_or(0)),
    )
    .await?;
    silentsilo_app::versions::set_policy_max_age_days(&state, &silo, max_age_days)
}

#[tauri::command]
pub async fn versions_set_kept(
    app: AppHandle,
    state: State<'_, AppState>,
    kept: usize,
) -> Result<(), String> {
    let silo = active_silo(&state)?;
    if !silentsilo_vfs::versions::VERSIONS_KEPT_CHOICES.contains(&kept) {
        return Err(format!(
            "keep one of {:?} versions",
            silentsilo_vfs::versions::VERSIONS_KEPT_CHOICES
        ));
    }
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::VERSIONS_POLICY_CHANGED).with("kept", kept),
    )
    .await?;
    silentsilo_app::versions::set_policy_keep(&state, &silo, kept)
}
