#[cfg(target_os = "android")]
mod android;
mod audit;
#[cfg(target_os = "android")]
mod autofill;
mod background;
mod backup;
mod cloud;
mod commands;
mod copies;
mod create;
mod device_key;
#[cfg(feature = "e2e")]
mod e2e;
mod history;
mod host;
mod incoming;
#[cfg(target_os = "ios")]
mod ios;
#[cfg(target_os = "ios")]
mod keychain;
mod manage;
#[cfg(target_os = "android")]
mod passkeys;
mod password;
mod paths;
mod presence;
mod pwned;
mod qr;
#[cfg(mobile)]
mod secrets;
mod security_key;
mod versions;
mod viewer;
mod withheld;

use tauri::Manager;

/// End-to-end builds log every command answered (`e2e::recording`); every
/// other build passes the handler through untouched.
#[cfg(feature = "e2e")]
use e2e::recording as record_calls;

#[cfg(not(feature = "e2e"))]
fn record_calls<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    handler
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // No core dumps of a process that holds unlocked keys.
    silentsilo_vault::harden_process();
    tauri::Builder::default()
        .plugin(device_key::init())
        .plugin(backup::init())
        .plugin(incoming::init())
        .plugin(security_key::init())
        .manage(silentsilo_app::AppState::default())
        .manage(background::BackgroundLock::default())
        .manage(background::PassCancel::default())
        .manage(commands::SyncWake::default())
        .manage(presence::Presence::default())
        .manage(password::PasswordAsk::default())
        .manage(cloud::SignInSlot::default())
        .register_asynchronous_uri_scheme_protocol("silo", |ctx, request, responder| {
            commands::serve_file(ctx.app_handle().clone(), request, responder)
        })
        .setup(|app| {
            // A phone has no per-user local directory for working copies and
            // fallback secrets: they live in the app's own private storage.
            #[cfg(all(target_os = "android", debug_assertions))]
            android::stderr_to_logcat();
            // The app group's container, from the release with AutoFill: what
            // an earlier build kept in the app's own moves there first.
            #[cfg(target_os = "ios")]
            if let (Ok(old), Ok(new)) = (app.path().app_data_dir(), paths::data_dir(app.handle())) {
                paths::move_into(&old, &new);
                paths::take_work_back(&new, &old);
            }
            background::remember(app.handle());
            #[cfg(target_os = "ios")]
            ios::install_privacy_cover();
            #[cfg(target_os = "ios")]
            ios::install_back_gesture();
            let data = paths::data_dir(app.handle())?;
            #[cfg(all(target_os = "ios", debug_assertions))]
            {
                let _ = std::fs::create_dir_all(&data);
                ios::stderr_to_file(&data.join("stderr.log"));
            }
            silentsilo_vault::set_work_base(paths::work_dir(app.handle())?);
            // Out of iCloud and computer backups: the keys stay on this phone.
            #[cfg(target_os = "ios")]
            for dir in [Some(data.clone()), app.path().app_data_dir().ok()]
                .into_iter()
                .flatten()
            {
                ios::exclude_from_backup(&dir);
            }
            // OneDrive, Dropbox and Google Drive open through the tokens the
            // vault keeps.
            silentsilo_vault::install_cloud();
            // iCloud Drive: only Swift can ask iOS where the container is.
            #[cfg(target_os = "ios")]
            silentsilo_store::set_icloud_locator(ios::icloud_documents);
            // Nothing is unlocked yet: any scratch left is from a process
            // Android killed while a silo was open.
            let _ = app.state::<silentsilo_app::AppState>().sweep_scratch();
            // Before the first secret file is read or written: the protector,
            // the old files sealed, and what needs the sealed registry.
            #[cfg(mobile)]
            secrets::ensure_ready(&data);
            #[cfg(not(mobile))]
            commands::rehome_silos(&data);
            let handle = app.handle().clone();
            #[cfg(feature = "e2e")]
            e2e::note_panics(&handle);
            commands::restore_focus(&handle, &app.state::<silentsilo_app::AppState>());
            commands::spawn_auto_sync(handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(mobile)]
            match event {
                tauri::WindowEvent::Suspended => background::suspended(window.app_handle()),
                tauri::WindowEvent::Resumed => background::resumed(window.app_handle()),
                // iOS: tao sends Suspended when the scene resigns active, which
                // a Face ID sheet does, but Resumed only after a trip to the
                // background. Becoming active again is the matching event.
                #[cfg(target_os = "ios")]
                tauri::WindowEvent::Focused(true) => background::resumed(window.app_handle()),
                _ => {}
            }
            #[cfg(not(mobile))]
            let _ = (window, event);
        })
        .invoke_handler(record_calls(tauri::generate_handler![
            device_key::device_check,
            device_key::autofill_status,
            device_key::device_name,
            device_key::autofill_enable,
            device_key::passkeys_status,
            device_key::passkeys_enable,
            device_key::app_theme_set,
            device_key::haptic,
            commands::app_bootstrap,
            commands::sftp_probe_host_key,
            commands::vault_preview_join,
            commands::vault_join_with_recovery,
            commands::vault_rejoin_here,
            commands::device_key_enroll,
            commands::device_key_renew,
            commands::phone_key_state,
            commands::vault_unlock,
            presence::vault_reverify,
            commands::vault_reveal_password,
            commands::vault_unlock_with_recovery,
            password::password_confirm_answer,
            password::password_status,
            password::password_assess,
            password::password_set,
            password::password_remove,
            password::vault_unlock_with_password,
            password::vault_join_with_password,
            commands::vault_lock,
            commands::vault_read_passwords,
            commands::vault_upsert_password,
            commands::vault_delete_password,
            commands::vault_password_trash,
            qr::qr_from_pixels,
            commands::vault_restore_password,
            commands::copy_secret_to_clipboard,
            audit::audit_note,
            audit::audit_status,
            audit::audit_set_enabled,
            audit::audit_read,
            pwned::pwned_range,
            commands::vault_root_folder,
            commands::vault_list_folder,
            commands::sync_status,
            commands::sync_now,
            commands::vault_rebuild,
            commands::fido_list_keys,
            commands::fido_remove_key,
            commands::recovery_status,
            background::lock_after_get,
            background::lock_after_set,
            history::history_policy_get,
            history::history_policy_set,
            background::lock_on_screen_off_get,
            background::lock_on_screen_off_set,
            background::app_busy,
            backup::backup_status,
            backup::backup_configure,
            backup::backup_run_now,
            backup::backup_media_folders,
            backup::backup_waiting,
            incoming::app_open_link,
            incoming::files_pick,
            incoming::files_take_shared,
            incoming::files_take_photo,
            incoming::vault_import_offered,
            incoming::vault_import_photo,
            incoming::files_left_photos,
            incoming::files_discard_shared,
            incoming::password_attach_offered,
            incoming::password_delete_attachment,
            incoming::files_discard_left_photos,
            incoming::vault_create_folder,
            incoming::share_to_inbox,
            viewer::file_open_with,
            viewer::file_version_open_with,
            versions::file_versions,
            versions::file_version_restore,
            versions::versions_settings,
            versions::versions_set_max_age,
            versions::versions_set_kept,
            viewer::file_on_phone,
            viewer::password_open_attachment,
            manage::vault_rename_file,
            manage::vault_rename_folder,
            manage::vault_move_file,
            manage::vault_move_folder,
            manage::vault_list_all_folders,
            manage::vault_search,
            manage::vault_trash_file,
            manage::vault_trash_folder,
            manage::vault_list_trash,
            manage::vault_restore_file,
            manage::vault_restore_folder,
            manage::vault_purge_trash,
            manage::silo_list,
            manage::vault_set_favorite,
            manage::vault_list_favorites,
            manage::vault_list_devices,
            manage::vault_set_device_label,
            manage::silo_switch,
            manage::silo_remove,
            create::silo_create,
            create::silo_resume_new,
            create::recovery_create,
            create::storage_view,
            create::storage_save,
            cloud::cloud_providers,
            cloud::icloud_status,
            cloud::cloud_sign_in,
            cloud::cloud_cancel_sign_in,
            cloud::cloud_discard_sign_in,
            cloud::cloud_list_silos,
            copies::backup_targets_list,
            copies::backup_target_add,
            copies::backup_target_update,
            copies::backup_islands,
            copies::backup_target_remove,
            copies::backup_target_fill,
            copies::backup_target_fill_stop,
            security_key::security_key_status,
            security_key::security_key_cancel,
            security_key::security_key_count,
            security_key::vault_unlock_with_security_key,
            security_key::security_key_enroll,
            security_key::vault_join_with_security_key,
        ]))
        .run(tauri::generate_context!())
        .expect("error while running SilentSilo");
}
