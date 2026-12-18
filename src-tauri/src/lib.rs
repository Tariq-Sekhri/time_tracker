mod app_prefs;
mod afk;
mod commands;
mod core;
mod data_transfer;
mod db;
mod diagnostics;
mod google_oauth;
mod instance;
mod logger;
mod manual_sync;
mod managed_server;
mod perf;
mod sync;
mod notes_sync;
mod rules_sync;
mod tray;

use commands::{apply_update_cmd, check_update_cmd};
use core::{get_tracking_status, set_tracking_status, supervisor};
use db::queries::{
    get_day_statistics, get_total_statistics, get_week, get_week_for_app_filter,
    get_week_statistics, get_statistics_bounds, get_trend_statistics,
};
use db::tables::app_group::{delete_app_group, get_app_groups, insert_app_group, update_app_group};
use db::tables::app_metadata_kv::{
    get_notes_state, get_server_ip, set_notes_enabled, set_notes_text, set_server_ip,
};
use db::tables::cat_regex::{
    apply_manual_rules, delete_cat_regex_by_id, get_cat_regex, get_cat_regex_by_id, get_category_rules, insert_cat_regex,
    insert_category_rule, get_matching_category_rule, match_manual_rule, update_category_rule,
    update_cat_regex_by_id,
};
use db::tables::category::{
    delete_category_by_id, get_categories, get_category_by_id, insert_category,
    update_category_by_id,
};
use db::tables::device::{get_local_device_name, insert_devices, set_is_tracking, update_device};
use db::tables::google_calendar::{
    delete_google_calendar, get_google_calendar_by_id, get_google_calendars,
    insert_google_calendar, update_google_calendar,
};
use db::tables::log::{
    count_logs_for_time_block, delete_log_by_id, delete_logs_by_ids, delete_logs_for_time_block,
    get_log_by_id, get_logs, get_logs_by_category, get_logs_for_app_in_time_range,
    get_logs_for_time_block,
};
use db::tables::manual_time_block::{
    cancel_manual_timer, delete_manual_time_block, finish_manual_timer, get_manual_time_blocks,
    get_running_manual_timer, insert_manual_time_block, start_manual_timer, stop_manual_timer,
    update_manual_time_block, update_manual_timer_title, update_manual_timer_details,
};
use db::tables::manual_project::{get_manual_projects, create_manual_project, update_manual_project, delete_manual_project, get_manual_categories, update_manual_category, update_manual_project_priority};
use db::tables::settings::{flip_lock_by_key, get_settings, reset_val_by_key, update_val_by_key};
use db::tables::skipped_app::{
    count_matching_logs, delete_skipped_app_by_id, get_skipped_apps,
    insert_skipped_app_and_delete_logs, restore_default_skipped_apps, update_skipped_app_by_id,
};
use std::sync::atomic::Ordering;
use std::sync::{atomic::AtomicBool, Mutex};

use app_prefs::{
    delete_app_metadata, get_app_metadata, get_calendar_view_prefs, set_app_metadata,
    set_calendar_view_prefs,
};
use db::get_db_schema_version;
use db::tables::google_calendar_sync::{
    create_google_calendar_event, delete_google_calendar_event, get_all_google_calendar_events,
    get_google_calendar_events, list_available_google_calendars, update_google_calendar_event,
};
use db::{
    create_manual_backup, create_safety_backup, get_backup_dir, get_database_location,
    get_db_path_cmd, list_backups, probe_database_location,
    reset_database_location, restore_backup, set_database_location,
};
use google_oauth::{
    get_google_auth_status, get_google_oauth_app_credentials, google_oauth_login,
    google_oauth_logout, set_google_oauth_app_credentials,
};
use logger::Log;
use sync::{
    check, check_device_activation, device_logs, get_devices, get_sync_countdown, register,
    reupload_all_logs, run_auto_sync_cycle, set_sync_countdown_remaining,
    sync_countdown_reset_notify, sync_now, unsubscribe_device, upload_all_logs, SYNC_INTERVAL_SECS,
};
use tauri::{Emitter, Manager};
use tray::refresh_tray_menu;

pub struct UpdateState {
    pub update: Mutex<Option<tauri_plugin_updater::Update>>,
    pub window_visible: AtomicBool,
    pub notified: AtomicBool,
}

#[cfg(debug_assertions)]
fn copy_dir_recursive(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let entry_path = entry.path();
        let target_path = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&entry_path, &target_path)?;
        } else {
            if let Some(parent) = target_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(&entry_path, &target_path)?;
        }
    }
    Ok(())
}

#[cfg(debug_assertions)]
fn webview_default_profile_dir(app_data_root: &std::path::Path) -> std::path::PathBuf {
    app_data_root.join("EBWebView").join("Default")
}

#[cfg(debug_assertions)]
fn local_storage_leveldb_has_data(default_dir: &std::path::Path) -> bool {
    let leveldb = default_dir.join("Local Storage").join("leveldb");
    if !leveldb.is_dir() {
        return false;
    }
    if leveldb.join("CURRENT").exists() {
        return true;
    }
    let Ok(read) = Log::result(
        "Read legacy WebView storage directory",
        std::fs::read_dir(&leveldb),
    ) else {
        return false;
    };
    for entry in read.flatten() {
        if entry.path().extension().and_then(|e| e.to_str()) == Some("ldb") {
            return true;
        }
    }
    false
}

#[tauri::command]
fn get_app_version(app: tauri::AppHandle) -> String {
    let version = app.package_info().version.to_string();
    #[cfg(debug_assertions)]
    {
        format!("{version}-dev")
    }
    #[cfg(not(debug_assertions))]
    {
        version
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    logger::init();
    instance::init_env();

    #[cfg(debug_assertions)]
    {
        let _ = dotenv::dotenv();
    }

    let builder = tauri::Builder::default()
        .append_invoke_initialization_script(include_str!("logger-bootstrap.js"))
        .on_page_load(|webview, payload| {
            #[cfg(debug_assertions)]
            if let Some(window) = webview.app_handle().get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            Log::debug(format!(
                "Webview page load window={} event={:?}",
                webview.label(),
                payload.event()
            ));
        })
        .plugin(tauri_plugin_updater::Builder::new().build());
    // Dev runs alongside the installed app; it neither tracks nor syncs.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            Log::info("Second launch received; focusing existing window");
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));
    builder
        .setup(|app| {
            Log::info("Tauri setup started");
            tauri::async_runtime::block_on(db::pool::refresh_dev_database())?;
            app.manage(UpdateState {
                update: Mutex::new(None),
                window_visible: AtomicBool::new(false),
                notified: AtomicBool::new(false),
            });

            if let Some(window) = app.get_webview_window("main") {
                let _ = crate::logger::Log::result(
                    "Native set_title",
                    window.set_title(instance::display_name()),
                );

                #[cfg(debug_assertions)]
                let _ = window.show();

                #[cfg(not(debug_assertions))]
                let _ = window.hide();
            }

            tauri::async_runtime::block_on(sync::load_device_role()).map_err(|error| error.0)?;
            tray::setup_tray(app.handle())?;
            tauri::async_runtime::spawn(managed_server::restore(app.handle().clone()));
            Log::info("System tray ready");
            let app_handle = app.handle().clone();

            tauri::async_runtime::spawn(async move {
                if !instance::SYNC_ENABLED {
                    Log::info("Automatic sync disabled in development builds");
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                let reset_notify = sync_countdown_reset_notify();
                let sync_interval_secs = SYNC_INTERVAL_SECS;
                // Short server outages are reported quietly; only one that
                // lasts this long shows a sync failure.
                const OUTAGE_ALERT_AFTER: std::time::Duration = std::time::Duration::from_secs(10 * 60);
                let mut unavailable_since: Option<std::time::Instant> = None;

                'outer: loop {
                    while !matches!(sync::is_sync_ready().await, Ok(true)) {
                        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    }

                    'countdown: loop {
                        for remaining in (1..=sync_interval_secs).rev() {
                            set_sync_countdown_remaining(remaining as i64);
                            let _ = crate::logger::Log::result(
                                "Native emit",
                                app_handle.emit("count_down_to_sync", remaining as i64),
                            );
                            tokio::select! {
                                _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
                                _ = reset_notify.notified() => {
                                    continue 'countdown;
                                }
                            }
                        }
                        break;
                    }

                    let _ = crate::logger::Log::result(
                        "Native emit",
                        app_handle.emit("sync_started", ()),
                    );
                    match run_auto_sync_cycle(&app_handle).await {
                        sync::AutoSyncResult::Skipped => {
                            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                            continue 'outer;
                        }
                        sync::AutoSyncResult::Completed { errors, server_unavailable } => {
                            if errors.is_empty() {
                                unavailable_since = None;
                                let _ = crate::logger::Log::result(
                                    "Native emit",
                                    app_handle.emit("sync-successful", ()),
                                );
                                Log::info("Automatic sync completed");
                            } else if server_unavailable
                                && unavailable_since
                                    .get_or_insert_with(std::time::Instant::now)
                                    .elapsed()
                                    < OUTAGE_ALERT_AFTER
                            {
                                let _ = crate::logger::Log::result(
                                    "Native emit",
                                    app_handle.emit("sync-waiting", ()),
                                );
                                Log::info(format!(
                                    "Automatic sync is waiting for the server: {}",
                                    errors.join("; ")
                                ));
                            } else {
                                if !server_unavailable {
                                    unavailable_since = None;
                                }
                                let msg = errors.join("; ");
                                let _ = crate::logger::Log::result(
                                    "Native emit",
                                    app_handle.emit("sync-error", &msg),
                                );
                                Log::error(format!("Automatic sync failed: {msg}"));
                            }
                        }
                    }
                }
            });

            tauri::async_runtime::spawn(supervisor(app.handle().clone()));
            tauri::async_runtime::spawn(afk::recorder());
            tauri::async_runtime::spawn(manual_sync::run(app.handle().clone()));

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use tauri_plugin_updater::UpdaterExt;
                if cfg!(debug_assertions) {
                    Log::info("Startup update check disabled in dev mode");
                    return;
                }
                Log::info("Startup update check started");

                let update = match handle.updater_builder().build() {
                    Ok(builder) => match builder.check().await {
                        Ok(update) => update,
                        Err(e) => {
                            Log::error(format!("Startup update check failed: {e}"));
                            if let Some(w) = handle.get_webview_window("main") {
                                let _ = crate::logger::Log::result(
                                    "Native emit",
                                    w.emit("update-error", e.to_string()),
                                );
                            }
                            return;
                        }
                    },
                    Err(e) => {
                        Log::error(format!("Startup updater initialization failed: {e}"));
                        if let Some(w) = handle.get_webview_window("main") {
                            let _ = crate::logger::Log::result(
                                "Native emit",
                                w.emit("update-error", e.to_string()),
                            );
                        }
                        return;
                    }
                };

                let state = handle.state::<UpdateState>();
                if let Some(update) = &update {
                    Log::info(format!("Update available version={}", update.version));
                } else {
                    Log::info("Startup update check completed; no update available");
                }
                if let Ok(mut lock) = Log::result("Store startup update", state.update.lock()) {
                    if update.is_some() {
                        *lock = update;
                    }
                }

                let has_update = Log::result("Read pending startup update", state.update.lock())
                    .ok()
                    .and_then(|g| g.as_ref().map(|_| ()))
                    .is_some();

                if !has_update {
                    return;
                }

                if state.notified.load(Ordering::Relaxed) {
                    return;
                }

                let _window_visible = state.window_visible.load(Ordering::Relaxed)
                    || handle
                        .get_webview_window("main")
                        .and_then(|w| Log::result("Read window visibility", w.is_visible()).ok())
                        .unwrap_or(false);

                if state
                    .notified
                    .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
                    .is_ok()
                {
                    if let Some(w) = handle.get_webview_window("main") {
                        let _ = crate::logger::Log::result(
                            "Native emit",
                            w.emit("update-available", ()),
                        );
                    }
                }
            });
            Log::info("Tauri setup completed");
            Ok(())
        })
        .on_window_event(|_window, event| {
            tray::handle_window_event(_window, event);
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler({
            let handler: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
                Box::new(tauri::generate_handler![
                    logger::log_frontend,
                    afk::get_afk_settings,
                    afk::set_afk_settings,
                    afk::get_afk_status,
                    afk::storage::get_afk_intervals,
                    afk::storage::get_afk_time_blocks,
                    afk::details::get_afk_block_details,
                    afk::storage::get_afk_storage,
                    afk::storage::query_afk,
                    logger::get_support_log_info,
                    logger::open_support_log_folder,
                    get_categories,
                    get_week,
                    get_week_for_app_filter,
                    get_week_statistics,
                    get_total_statistics,
                    get_statistics_bounds,
                    get_trend_statistics,
                    get_day_statistics,
                    delete_category_by_id,
                    get_category_by_id,
                    insert_category,
                    update_category_by_id,
                    get_cat_regex,
                    get_matching_category_rule,
                    get_cat_regex_by_id,
                    delete_cat_regex_by_id,
                    insert_cat_regex,
                    update_cat_regex_by_id,
                    get_category_rules,
                    insert_category_rule,
                    update_category_rule,
                    match_manual_rule,
                    apply_manual_rules,
                    get_app_groups,
                    insert_app_group,
                    update_app_group,
                    delete_app_group,
                    get_logs,
                    get_log_by_id,
                    delete_log_by_id,
                    delete_logs_by_ids,
                    delete_logs_for_time_block,
                    count_logs_for_time_block,
                    get_logs_for_time_block,
                    get_logs_by_category,
                    get_logs_for_app_in_time_range,
                    get_manual_time_blocks,
                    insert_manual_time_block,
                    update_manual_time_block,
                    delete_manual_time_block,
                    get_running_manual_timer,
                    start_manual_timer,
                    update_manual_timer_title,
                    update_manual_timer_details,
                    get_manual_projects,
                    get_manual_categories,
                    update_manual_category,
                    create_manual_project,
                    update_manual_project,
                    update_manual_project_priority,
                    delete_manual_project,
                    stop_manual_timer,
                    finish_manual_timer,
                    cancel_manual_timer,
                    get_skipped_apps,
                    insert_skipped_app_and_delete_logs,
                    update_skipped_app_by_id,
                    delete_skipped_app_by_id,
                    count_matching_logs,
                    restore_default_skipped_apps,
                    get_db_path_cmd,
                    get_database_location,
                    probe_database_location,
                    set_database_location,
                    reset_database_location,
                    get_tracking_status,
                    set_tracking_status,
                    refresh_tray_menu,
                    get_google_calendars,
                    get_google_calendar_by_id,
                    insert_google_calendar,
                    update_google_calendar,
                    delete_google_calendar,
                    get_google_calendar_events,
                    get_all_google_calendar_events,
                    create_google_calendar_event,
                    update_google_calendar_event,
                    delete_google_calendar_event,
                    list_available_google_calendars,
                    google_oauth_login,
                    google_oauth_logout,
                    get_google_auth_status,
                    get_google_oauth_app_credentials,
                    set_google_oauth_app_credentials,
                    get_calendar_view_prefs,
                    set_calendar_view_prefs,
                    get_app_metadata,
                    set_app_metadata,
                    delete_app_metadata,
                    get_notes_state,
                    set_notes_enabled,
                    set_notes_text,
                    get_settings,
                    flip_lock_by_key,
                    reset_val_by_key,
                    update_val_by_key,
                    list_backups,
                    create_manual_backup,
                    restore_backup,
                    get_backup_dir,
                    create_safety_backup,
                    get_db_schema_version,
                    apply_update_cmd,
                    check_update_cmd,
                    get_app_version,
                    instance::get_instance_info,
                    set_is_tracking,
                    unsubscribe_device,
                    update_device,
                    insert_devices,
                    check,
                    register,
                    check_device_activation,
                    get_local_device_name,
                    upload_all_logs,
                    reupload_all_logs,
                    sync::sync,
                    sync_now,
                    get_sync_countdown,
                    get_devices,
                    device_logs,
                    sync::sync_device_role,
                    rules_sync::get_sync_level,
                    rules_sync::set_sync_level,
                    get_server_ip,
                    set_server_ip,
                    managed_server::managed_server_status,
                    managed_server::managed_server_setup,
                    managed_server::managed_server_running,
                    managed_server::managed_server_devices,
                    managed_server::managed_server_approve,
                    managed_server::managed_server_update_device,
                    managed_server::managed_server_delete_device,
                    managed_server::managed_server_logs,
                    managed_server::managed_server_update_log,
                    managed_server::managed_server_delete_log,
                    managed_server::managed_server_perf,
                    managed_server::managed_server_backup,
                    managed_server::managed_server_allow_lan,
                    managed_server::managed_server_check_update,
                    managed_server::managed_server_update,
                    data_transfer::get_export_filter_options,
                    data_transfer::export_dataset,
                    data_transfer::import_dataset,
                    data_transfer::save_export_file,
                    data_transfer::read_import_file,
                ]);
            move |invoke: tauri::ipc::Invoke| {
                let command = invoke.message.command().to_string();
                if command != "log_frontend" {
                    Log::debug(format!("Command received: {command}"));
                }
                let handled = handler(invoke);
                if !handled {
                    Log::error(format!("Unknown app command: {command}"));
                }
                handled
            }
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|error| {
            Log::error(format!("Tauri startup failed: {error}"));
            panic!("error while building tauri application: {error}");
        })
        .run(|_app, event| match event {
            tauri::RunEvent::Ready => Log::info("Application ready"),
            tauri::RunEvent::ExitRequested { code, .. } => {
                Log::info(format!("Application exit requested code={code:?}"))
            }
            tauri::RunEvent::Exit => Log::info("Application exited normally"),
            _ => {}
        });
}
