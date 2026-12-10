pub mod commands;
pub mod crypto;
pub mod ddl;
pub mod drivers;
pub mod models;
pub mod ssh_tunnel;
pub mod storage;
pub mod transfer;

use crate::commands::AppState;
use crate::storage::AppStorage;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WindowEvent,
};
use tokio::sync::RwLock;

fn restore_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[cfg(target_os = "windows")]
fn apply_windows_titlebar_colors(window: &tauri::WebviewWindow, is_dark: bool) {
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut core::ffi::c_void,
            dw_attribute: u32,
            pv_attribute: *const core::ffi::c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let raw_hwnd = hwnd.0 as *mut core::ffi::c_void;
    let dark_flag: i32 = if is_dark { 1 } else { 0 };
    // COLORREF uses 0x00BBGGRR byte order
    let caption_color: u32 = if is_dark { 0x0014_0A06 } else { 0x00F3_EBE5 };
    let text_color: u32 = if is_dark { 0x00FF_F2EC } else { 0x002A_170F };

    unsafe {
        // DWMWA_USE_IMMERSIVE_DARK_MODE (20 on Win10 20H1+/Win11, 19 on older Win10)
        let _ = DwmSetWindowAttribute(
            raw_hwnd,
            20,
            (&dark_flag as *const i32).cast(),
            core::mem::size_of::<i32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            raw_hwnd,
            19,
            (&dark_flag as *const i32).cast(),
            core::mem::size_of::<i32>() as u32,
        );
        // DWMWA_CAPTION_COLOR (35) & DWMWA_TEXT_COLOR (36) on Windows 11 22H2+
        let _ = DwmSetWindowAttribute(
            raw_hwnd,
            35,
            (&caption_color as *const u32).cast(),
            core::mem::size_of::<u32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            raw_hwnd,
            36,
            (&text_color as *const u32).cast(),
            core::mem::size_of::<u32>() as u32,
        );
    }
}

#[tauri::command]
fn set_window_theme(window: tauri::WebviewWindow, polarity: String) -> Result<(), String> {
    let is_dark = polarity.eq_ignore_ascii_case("dark");
    let _ = window.set_theme(Some(if is_dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    }));
    #[cfg(target_os = "windows")]
    apply_windows_titlebar_colors(&window, is_dark);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .expect("failed to resolve app data dir");

            let storage = Arc::new(AppStorage::new(app_data_dir)?);
            storage.cleanup_legacy_sample()?;

            app.manage(AppState {
                storage,
                sessions: Arc::new(RwLock::new(HashMap::new())),
                active_queries: Arc::new(RwLock::new(HashMap::new())),
                active_transfers: Arc::new(RwLock::new(HashMap::new())),
            });

            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 FerroDB Studio", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .tooltip("FerroDB Studio")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => restore_main_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| match event {
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                    | TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } => {
                        restore_main_window(tray.app_handle());
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_connections,
            commands::save_connection,
            commands::delete_connection,
            commands::create_sqlite_database,
            commands::test_connection,
            commands::connect_session,
            commands::disconnect_session,
            commands::list_object_tree,
            commands::list_database_tables,
            commands::fetch_table_page,
            commands::get_table_schema,
            commands::get_object_definition,
            commands::apply_table_mutations,
            commands::execute_sql,
            commands::cancel_query,
            commands::close_query_session,
            commands::get_query_history,
            commands::clear_query_history,
            commands::generate_ddl_preview,
            commands::apply_ddl,
            commands::redis_scan_keys,
            commands::redis_get_key,
            commands::redis_set_key,
            commands::redis_save_key,
            commands::redis_delete_key,
            commands::redis_exec_command,
            commands::mongo_find_documents,
            commands::mongo_insert_document,
            commands::mongo_update_document,
            commands::mongo_delete_document,
            commands::mongo_list_indexes,
            commands::mongo_run_command,
            commands::mongo_create_collection,
            commands::mongo_drop_collection,
            commands::export_data,
            commands::export_result_set,
            commands::preview_csv_import,
            commands::import_data,
            commands::copy_table,
            commands::cancel_transfer,
            commands::read_text_file,
            commands::write_text_file,
            commands::open_external_url,
            set_window_theme,
        ])
        .run(tauri::generate_context!())
        .expect("error while running FerroDB Studio");
}
