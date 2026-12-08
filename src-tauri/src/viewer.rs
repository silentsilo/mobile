//! Opening files beyond the image and text preview: PDF pages drawn by
//! Android's renderer inside the app, and any file handed to another app.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use silentsilo_app::AppState;
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

use crate::commands::{active_silo, host};

#[derive(Clone, serde::Serialize)]
struct FileDownload {
    file_id: String,
    done: u64,
    total: u64,
}

/// Reports a file coming down from storage until dropped, by the size of
/// the `.part` it streams into. A file that is on the phone gets none.
pub struct DownloadWatch(Arc<AtomicBool>);

impl Drop for DownloadWatch {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// The screen waiting on a file that is only in storage says how far the
/// download is: on a phone it is the long part, the decrypt is quick.
pub fn watch_download(app: &AppHandle, file_id: Uuid) -> Option<DownloadWatch> {
    let state = app.state::<AppState>();
    let silo = active_silo(&state).ok()?;
    let entry = state.with_vfs(|_s, vfs| vfs.get_file(file_id)).ok()?;
    let blob = silentsilo_vault::VaultPaths::new(silo.path.clone()).blob_path(entry.blob_id);
    if blob.is_file() {
        return None;
    }
    let mut part = blob.into_os_string();
    part.push(".part");
    let part = PathBuf::from(part);
    let total = entry.size_bytes.max(0) as u64;
    let stop = Arc::new(AtomicBool::new(false));
    let watching = stop.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        while !watching.load(Ordering::Relaxed) {
            let done = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            let _ = app.emit(
                "file-download",
                FileDownload {
                    file_id: file_id.to_string(),
                    done: done.min(total),
                    total,
                },
            );
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
    });
    Some(DownloadWatch(stop))
}

/// A decrypted copy of a PDF for the renderer, in the silo's scratch
/// directory: every lock wipes it, and reopening the same file reuses it.
async fn pdf_copy(app: &AppHandle, file_id: Uuid) -> Result<PathBuf, String> {
    let state = app.state::<AppState>();
    let silo = active_silo(&state)?;
    let dir = silentsilo_app::open_scratch_dir(&silo.path);
    silentsilo_vault::create_private_dir(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(format!("pdf-{file_id}.pdf"));
    if !dest.is_file() {
        let _watch = watch_download(app, file_id);
        silentsilo_app::files::decrypt_to_file(&state, &host(app), &silo, file_id, &dest).await?;
    }
    Ok(dest)
}

/// `silo://localhost/pdf/<file id>/pages` and `.../<page>?w=<width>`.
pub async fn serve_pdf(
    app: &AppHandle,
    file_id: Uuid,
    what: &str,
    width: u32,
) -> Result<(&'static str, Vec<u8>), String> {
    let path = pdf_copy(app, file_id).await?;
    let path = path.to_string_lossy().into_owned();
    #[cfg(target_os = "android")]
    {
        if what == "pages" {
            let pages =
                tauri::async_runtime::spawn_blocking(move || crate::android::pdf_pages(&path))
                    .await
                    .map_err(|e| e.to_string())?
                    .ok_or("This PDF could not be read.")?;
            return Ok((
                "application/json",
                format!("{{\"pages\":{pages}}}").into_bytes(),
            ));
        }
        let index: u32 = what.parse().map_err(|_| "No such page.".to_string())?;
        let png = tauri::async_runtime::spawn_blocking(move || {
            crate::android::pdf_page(&path, index, width)
        })
        .await
        .map_err(|e| e.to_string())?
        .ok_or("This page could not be drawn.")?;
        Ok(("image/png", png))
    }
    #[cfg(target_os = "ios")]
    {
        if what == "pages" {
            let pages = tauri::async_runtime::spawn_blocking(move || crate::ios::pdf_pages(&path))
                .await
                .map_err(|e| e.to_string())?
                .ok_or("This PDF could not be read.")?;
            return Ok((
                "application/json",
                format!("{{\"pages\":{pages}}}").into_bytes(),
            ));
        }
        let index: u32 = what.parse().map_err(|_| "No such page.".to_string())?;
        let png =
            tauri::async_runtime::spawn_blocking(move || crate::ios::pdf_page(&path, index, width))
                .await
                .map_err(|e| e.to_string())?
                .ok_or("This page could not be drawn.")?;
        Ok(("image/png", png))
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (path, what, width);
        Err("This build cannot draw PDF pages.".into())
    }
}

fn opened_dir(_app: &AppHandle) -> Result<PathBuf, String> {
    crate::background::cache_dir()
        .map(|d| d.join("open"))
        .ok_or_else(|| "The app has not finished starting.".to_string())
}

/// Files handed to other apps are removed when the user comes back to this
/// app, at every lock, the automatic ones too, and when it starts again. On
/// Android the other apps' permission to read them goes as well. The other
/// app may keep its own copy; the screen that offers this says so.
pub fn wipe_opened(app: &AppHandle) {
    if let Ok(dir) = opened_dir(app) {
        let _ = std::fs::remove_dir_all(dir);
    }
    // Off this thread: it may be the main one, which Kotlin needs to answer.
    #[cfg(target_os = "android")]
    {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = app
                .state::<crate::incoming::Files<tauri::Wry>>()
                .call::<serde_json::Value>("revokeOpened", serde_json::json!({}))
                .await;
        });
    }
}

/// How long a file just handed over outlives a lock: the other app opens
/// it a moment after this one leaves the screen, which with the lock set to
/// "At once" is the moment the silo locks.
const HAND_OVER_GRACE: std::time::Duration = std::time::Duration::from_secs(30);

/// For a lock: [`wipe_opened`] now, or, when a file was handed over in the
/// last few seconds, once [`HAND_OVER_GRACE`] has passed. A phone that
/// freezes the app before then wipes it when the app comes back or starts.
pub fn wipe_opened_after_lock(app: &AppHandle) {
    let Ok(dir) = opened_dir(app) else {
        return;
    };
    let just_handed = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| {
            e.metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|at| at.elapsed().ok())
                .is_some_and(|age| age < HAND_OVER_GRACE)
        });
    if !just_handed {
        wipe_opened(app);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(HAND_OVER_GRACE).await;
        wipe_opened(&app);
    });
}

/// Whether a file's content is on this phone, or comes down from storage
/// before it can be shown or handed over: the details page says which.
#[tauri::command(async)]
pub fn file_on_phone(state: State<'_, AppState>, file_id: String) -> Result<bool, String> {
    let file_id = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    let silo = active_silo(&state)?;
    let entry = state.with_vfs(|_session, vfs| vfs.get_file(file_id))?;
    Ok(silentsilo_vault::VaultPaths::new(silo.path.clone())
        .blob_path(entry.blob_id)
        .is_file())
}

#[tauri::command]
pub async fn file_open_with(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: String,
    how: Option<String>,
) -> Result<bool, String> {
    let file_id = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    let silo = active_silo(&state)?;
    let entry = state.with_vfs(|_session, vfs| vfs.get_file(file_id))?;
    let dir = opened_dir(&app)?.join(Uuid::new_v4().to_string());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // The other app shows this name, so it keeps its own, made safe.
    let name: String = entry
        .name
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let dest = dir.join(if name.trim().is_empty() {
        "file".into()
    } else {
        name
    });
    crate::audit::file_opened(&app, file_id, "another app").await?;
    {
        let _watch = watch_download(&app, file_id);
        silentsilo_app::files::decrypt_to_file(&state, &host(&app), &silo, file_id, &dest).await?;
    }
    hand_over(
        &app,
        dest,
        entry.mime_type.unwrap_or_default(),
        how.as_deref(),
    )
    .await
}

/// Hands an earlier version of a file to another app, or saves it to the
/// phone, as the file itself would be. `name` is what the other app shows,
/// chosen by the page (the file's name with the version's date).
#[tauri::command]
pub async fn file_version_open_with(
    app: AppHandle,
    state: State<'_, AppState>,
    file_id: String,
    blob_id: String,
    name: String,
    how: Option<String>,
) -> Result<bool, String> {
    let file_id = Uuid::parse_str(&file_id).map_err(|e| e.to_string())?;
    let blob_id = Uuid::parse_str(&blob_id).map_err(|e| e.to_string())?;
    let silo = active_silo(&state)?;
    // The version's own type: an edit may have changed it.
    let version_mime = silentsilo_app::versions::list_versions(&state, &silo, file_id)?
        .into_iter()
        .find(|v| v.blob_id == blob_id)
        .and_then(|v| v.mime_type);
    let mime = match version_mime {
        Some(mime) => mime,
        None => state
            .with_vfs(|_session, vfs| vfs.get_file(file_id))?
            .mime_type
            .unwrap_or_default(),
    };
    let dir = opened_dir(&app)?.join(Uuid::new_v4().to_string());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(safe_name(&name));
    crate::audit::file_opened(&app, file_id, "another app").await?;
    silentsilo_app::versions::save_version_to(&state, &host(&app), &silo, file_id, blob_id, &dest)
        .await?;
    hand_over(&app, dest, mime, how.as_deref()).await
}

/// Opens a password entry's attached file in another app, as a file of the
/// silo opens: fetched from backup storage when this phone does not hold
/// it, decrypted with its own key, then handed over. The key and the entry
/// come from the silo, not the page: an entry marked to ask first asks
/// before its file opens.
#[tauri::command]
pub async fn password_open_attachment(
    app: AppHandle,
    state: State<'_, AppState>,
    blob_id: String,
    name: String,
    blob_key: String,
    entry_label: Option<String>,
    how: Option<String>,
) -> Result<bool, String> {
    let _ = blob_key;
    let blob_id = Uuid::parse_str(&blob_id).map_err(|e| e.to_string())?;
    let silo = active_silo(&state)?;
    let Owner {
        entry_id,
        protected,
        blob_key,
        size_bytes,
    } = attachment_owner(&state, blob_id)?.ok_or(silentsilo_core::coded!(
        "err.attachment_gone",
        "This file is no longer attached to an entry."
    ))?;
    if protected {
        crate::presence::require_entry(&app, &state, &silo, entry_id).await?;
    }
    let kek = {
        let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&silo.id)
            .ok_or("Unlock the silo first.")?
            .kek
            .clone()
    };
    let blob_path = silentsilo_vault::VaultPaths::new(silo.path.clone()).blob_path(blob_id);
    if !blob_path.is_file() {
        let configured = silentsilo_vault::load_targets(silo.id);
        let every_target: Vec<Uuid> = configured.iter().map(|t| t.config.target_id()).collect();
        let opened: Vec<(Uuid, Box<dyn silentsilo_store::ObjectStore>)> = configured
            .into_iter()
            .filter_map(|t| {
                t.config
                    .open()
                    .ok()
                    .map(|store| (t.config.target_id(), store))
            })
            .collect();
        if opened.is_empty() {
            return Err(
                "This file isn't on this phone, and no backup storage is connected.".into(),
            );
        }
        let stores: Vec<(Uuid, &dyn silentsilo_store::ObjectStore)> =
            opened.iter().map(|(id, s)| (*id, &**s)).collect();
        let every_copy = stores.len() == every_target.len();
        silentsilo_sync::fetch_blob_from_targets(&stores, &silo.path, blob_id, every_copy)
            .await
            .map_err(|e| format!("The file could not be downloaded: {e}"))?;
        let _ = silentsilo_vault::settle_blob_delivery(&silo.path, &every_target);
    }
    crate::audit::record_off_thread(
        &app,
        crate::audit::event(crate::audit::codes::FILE_OPENED)
            .on(blob_id.to_string(), &name)
            .with("in", "another app")
            .with("entry", entry_label.unwrap_or_default()),
    )
    .await?;

    let dir = opened_dir(&app)?.join(Uuid::new_v4().to_string());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = dir.join(safe_name(&name));
    let key = silentsilo_crypto::unwrap_content_key(&blob_key, &kek)
        .map_err(|_| "This file's key could not be read, so it cannot be opened.".to_string())?;
    let target = dest.clone();
    tauri::async_runtime::spawn_blocking(move || {
        silentsilo_crypto::decrypt_blob(&blob_path, &target, &key, blob_id)
            .map_err(|e| e.to_string())
            .and_then(|_| {
                let decrypted = std::fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
                attachment_whole(decrypted, size_bytes)
            })
            .inspect_err(|_| {
                let _ = std::fs::remove_file(&target);
            })
    })
    .await
    .map_err(|e| e.to_string())??;
    let mime = silentsilo_vfs::guess_mime(&dest).unwrap_or_default();
    hand_over(&app, dest, mime, how.as_deref()).await
}

/// Whether an attachment decrypted to the length its entry recorded. A blob
/// cut down to its header has no chunk tag to fail, so it decrypts to
/// nothing: the entry, sealed under the silo's key, says how much there
/// was. Every release has recorded it; an entry without it is not checked.
fn attachment_whole(decrypted: u64, recorded: Option<i64>) -> Result<(), String> {
    match recorded {
        Some(size) if u64::try_from(size).ok() != Some(decrypted) => Err(silentsilo_core::coded!(
            "err.attachment_incomplete",
            "An attached file is not what was attached: it may have been damaged in storage."
        )
        .into()),
        _ => Ok(()),
    }
}

/// An attachment of `entry` by blob id: its wrapped key and recorded size.
fn attachment_in(entry: &serde_json::Value, blob_id: &str) -> Option<(String, Option<i64>)> {
    let attachment = entry
        .get("attachments")
        .and_then(|a| a.as_array())
        .into_iter()
        .flatten()
        .find(|a| a.get("blob_id").and_then(|b| b.as_str()) == Some(blob_id))?;
    let key = attachment.get("blob_key").and_then(|k| k.as_str())?;
    Some((
        key.to_string(),
        attachment.get("size_bytes").and_then(|s| s.as_i64()),
    ))
}

/// The entry an attached file belongs to, and what it says of the file.
struct Owner {
    entry_id: Uuid,
    /// The entry asks for the key first.
    protected: bool,
    /// The file's key, wrapped, as the entry stores it.
    blob_key: String,
    /// The size the entry recorded, when it did.
    size_bytes: Option<i64>,
}

fn attachment_owner(state: &AppState, blob_id: Uuid) -> Result<Option<Owner>, String> {
    let entries = state.with_vfs(|_session, vfs| vfs.list_passwords())?;
    let wanted = blob_id.to_string();
    for raw in entries {
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(id) = crate::withheld::id_of(&entry) else {
            continue;
        };
        if let Some((blob_key, size_bytes)) = attachment_in(&entry, &wanted) {
            return Ok(Some(Owner {
                entry_id: id,
                protected: crate::withheld::is_protected(&entry),
                blob_key,
                size_bytes,
            }));
        }
    }
    Ok(None)
}

/// A name for the copy another app sees: no separators, no control
/// characters, and no direction overrides, which would make the chooser show
/// `invoice<U+202E>fdp.exe` as `invoiceexe.pdf`.
fn safe_name(name: &str) -> String {
    let name: String = silentsilo_vfs::without_reordering(name)
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    if name.trim().is_empty() {
        "file".into()
    } else {
        name
    }
}

/// Hands a decrypted copy out of the silo. `how` is `save` (a copy kept on
/// the phone, where the user chooses), `share` (to another app as a file) or
/// `open` (the default, viewed in another app). On iOS the share sheet does
/// all three. True unless the user backed out of a save.
async fn hand_over(
    app: &AppHandle,
    dest: PathBuf,
    mime: String,
    how: Option<&str>,
) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let command = match how {
            Some("save") => "saveAs",
            Some("share") => "share",
            _ => "openWith",
        };
        let lock = app.state::<crate::background::BackgroundLock>();
        let _prompt = lock.prompt();
        app.state::<crate::incoming::Files<tauri::Wry>>()
            .call::<serde_json::Value>(
                command,
                serde_json::json!({
                    "path": dest.to_string_lossy(),
                    "mimeType": mime,
                }),
            )
            .await
            .map(|answer| answer.get("done").and_then(|d| d.as_bool()).unwrap_or(true))
    }
    #[cfg(target_os = "ios")]
    {
        let lock = app.state::<crate::background::BackgroundLock>();
        let _prompt = lock.prompt();
        let _ = (mime, how);
        let shown = tauri::async_runtime::spawn_blocking(move || crate::ios::open_with(&dest))
            .await
            .map_err(|e| e.to_string())?;
        if shown {
            Ok(true)
        } else {
            Err("The file could not be handed to another app.".into())
        }
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = (app, mime, how);
        let _ = std::fs::remove_file(dest);
        Err("This build cannot open files in other apps.".into())
    }
}

#[cfg(test)]
mod attachment_tests {
    use super::{attachment_in, attachment_whole};

    #[test]
    fn the_size_comes_from_the_entry_that_holds_the_file() {
        let entry = serde_json::json!({ "attachments": [
            { "blob_id": "a", "name": "x.pdf", "size_bytes": 6, "blob_key": "ka" },
            { "blob_id": "b", "name": "y.pdf", "blob_key": "kb" },
        ]});
        assert_eq!(attachment_in(&entry, "a"), Some(("ka".into(), Some(6))));
        assert_eq!(attachment_in(&entry, "b"), Some(("kb".into(), None)));
        assert_eq!(attachment_in(&entry, "c"), None);
    }

    /// Storage can cut a blob down to its header, which decrypts to nothing.
    #[test]
    fn only_the_recorded_length_is_whole() {
        assert!(attachment_whole(6, Some(6)).is_ok());
        assert!(attachment_whole(0, Some(0)).is_ok());
        assert!(attachment_whole(0, Some(6)).is_err());
        assert!(attachment_whole(7, Some(6)).is_err());
        assert!(attachment_whole(0, None).is_ok());
    }
}
