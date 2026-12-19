mod agent;
mod ai;
mod chats;
mod fonts;
mod commands;
mod fs_vault;
mod llm;
mod reorganize;

use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, SubmenuBuilder};
use tauri::{Emitter, Manager};

/// The version as shown to people (About page, README badge). Stable releases
/// show the version as is; for a pre-release, append the channel here (e.g.
/// `concat!(env!("CARGO_PKG_VERSION"), ".beta")`) — the manifests must stay
/// plain semver.
pub const DISPLAY_VERSION: &str = env!("CARGO_PKG_VERSION");

/// A folder the user has registered as a vault (an Obsidian-style document root).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct VaultRef {
    pub path: String,
    pub name: String,
}

pub struct AppState {
    pub vaults: Mutex<Vec<VaultRef>>,
    pub vaults_path: std::path::PathBuf,
    /// The AI provider Fuchs uses, and each provider's model and address.
    pub ai: Mutex<ai::AiSettings>,
    pub settings_path: std::path::PathBuf,
}

fn load_vaults(path: &std::path::Path) -> Vec<VaultRef> {
    let Ok(contents) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str(&contents).unwrap_or_default()
}

/// How much of the window's native blur shows, 0 (none: the desktop shows
/// through) … 1 (fully frosted). Settings ▸ Appearance ▸ Opacity.
#[tauri::command]
fn set_window_blur(window: tauri::WebviewWindow, alpha: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // window-vibrancy tags its NSVisualEffectView with this number.
        const NS_VIEW_TAG_BLUR_VIEW: isize = 91376254;
        let alpha = alpha.clamp(0.0, 1.0);
        let w = window.clone();
        window
            .run_on_main_thread(move || {
                use objc2_app_kit::NSView;
                if let Ok(ptr) = w.ns_view() {
                    // SAFETY: Tauri's ns_view is the window's live NSView, and
                    // AppKit is only touched here, on the main thread.
                    let view: &NSView = unsafe { &*(ptr as *const NSView) };
                    if let Some(blur) = view.viewWithTag(NS_VIEW_TAG_BLUR_VIEW) {
                        blur.setAlphaValue(alpha);
                    }
                }
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, alpha);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Native menu bar: the app menu ("Fuchs") holds Preferences…, plus a
        // "Vault" menu whose "Open Vault…" item returns to the vault chooser.
        .menu(|handle| {
            let preferences =
                MenuItem::with_id(handle, "vault.settings", "Preferences…", true, Some("CmdOrCtrl+,"))?;
            // An in-app About page rather than the native panel, which has no
            // room for the licence and the list of open-source components.
            let about = MenuItem::with_id(handle, "app.about", "About Fuchs", true, None::<&str>)?;
            let app_menu = SubmenuBuilder::new(handle, "Fuchs")
                .item(&about)
                .separator()
                .item(&preferences)
                .separator()
                .services()
                .separator()
                .hide()
                .hide_others()
                .show_all()
                .separator()
                .quit()
                .build()?;

            // Menu item ids are the command-palette ids, so the frontend can run a
            // menu pick and a palette pick through exactly the same action.
            let new_note =
                MenuItem::with_id(handle, "file.new-note", "New Note", true, Some("CmdOrCtrl+N"))?;
            let new_folder = MenuItem::with_id(
                handle,
                "file.new-folder",
                "New Folder",
                true,
                Some("CmdOrCtrl+Shift+N"),
            )?;
            // ⌘W closes the tab and ⌘⇧W the window, as in Safari — so the Window menu
            // below uses a custom item instead of the predefined ⌘W "Close Window".
            let close_tab =
                MenuItem::with_id(handle, "file.close-tab", "Close Tab", true, Some("CmdOrCtrl+W"))?;
            let export_pdf = MenuItem::with_id(
                handle,
                "file.export-pdf",
                "Export as PDF…",
                true,
                Some("CmdOrCtrl+P"),
            )?;
            let add_to_vault = MenuItem::with_id(
                handle,
                "file.add-to-vault",
                "Add to Vault…",
                true,
                Some("CmdOrCtrl+Shift+I"),
            )?;
            // Labels for the open note (its frontmatter `tags:`).
            let labels = MenuItem::with_id(handle, "file.labels", "Labels…", true, None::<&str>)?;
            let file_menu = SubmenuBuilder::new(handle, "File")
                .item(&new_note)
                .item(&new_folder)
                .separator()
                .item(&labels)
                .separator()
                .item(&add_to_vault)
                .separator()
                .item(&close_tab)
                .separator()
                .item(&export_pdf)
                .build()?;

            let edit_menu = SubmenuBuilder::new(handle, "Edit")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?;

            let palette = MenuItem::with_id(
                handle,
                "view.palette",
                "Command Palette…",
                true,
                Some("CmdOrCtrl+K"),
            )?;
            let view_source = MenuItem::with_id(
                handle,
                "view.mode",
                "Toggle Markdown Source",
                true,
                Some("CmdOrCtrl+/"),
            )?;
            let view_sidebar = MenuItem::with_id(
                handle,
                "view.left",
                "Toggle Sidebar",
                true,
                Some("CmdOrCtrl+Alt+1"),
            )?;
            let view_ai = MenuItem::with_id(
                handle,
                "view.right",
                "Toggle AI Panel",
                true,
                Some("CmdOrCtrl+Alt+2"),
            )?;
            let toolbar_item = CheckMenuItem::with_id(
                handle,
                "view.toolbar",
                "Toolbar",
                true,
                true,
                Some("CmdOrCtrl+Alt+3"),
            )?;
            let view_menu = SubmenuBuilder::new(handle, "View")
                .item(&palette)
                .separator()
                .item(&view_source)
                .separator()
                .item(&view_sidebar)
                .item(&view_ai)
                .item(&toolbar_item)
                .build()?;

            let ai_chat = MenuItem::with_id(
                handle,
                "ai.chat",
                "Editorial",
                true,
                Some("CmdOrCtrl+Shift+E"),
            )?;
            let ai_suggest = MenuItem::with_id(
                handle,
                "ai.suggest",
                "Analyze Document",
                true,
                Some("CmdOrCtrl+Shift+A"),
            )?;
            let ai_rephrase = MenuItem::with_id(
                handle,
                "ai.rephrase",
                "Rephrase Selection",
                true,
                Some("CmdOrCtrl+Shift+R"),
            )?;
            let ai_diacritics = MenuItem::with_id(
                handle,
                "ai.diacritics",
                "Restore Diacritics",
                true,
                Some("CmdOrCtrl+Shift+D"),
            )?;
            let ai_translate = MenuItem::with_id(
                handle,
                "ai.translate",
                "Translate…",
                true,
                Some("CmdOrCtrl+Shift+T"),
            )?;
            let ai_references = MenuItem::with_id(
                handle,
                "ai.references",
                "Find References",
                true,
                Some("CmdOrCtrl+Shift+F"),
            )?;
            let ai_note = MenuItem::with_id(
                handle,
                "ai.note",
                "Add Note to Selection",
                true,
                Some("CmdOrCtrl+Alt+M"),
            )?;
            let ai_menu = SubmenuBuilder::new(handle, "AI")
                .item(&ai_chat)
                .item(&ai_note)
                .separator()
                .item(&ai_suggest)
                .item(&ai_rephrase)
                .item(&ai_diacritics)
                .item(&ai_translate)
                .separator()
                .item(&ai_references)
                .build()?;

            let open_vault = MenuItem::with_id(
                handle,
                "vault.open",
                "Open Vault…",
                true,
                Some("CmdOrCtrl+Shift+O"),
            )?;
            // Vault-wide AI actions, matching the sidebar's broom and grid buttons.
            let tame = MenuItem::with_id(handle, "vault.tame", "Clean Up Vault…", true, None::<&str>)?;
            let reorganize =
                MenuItem::with_id(handle, "vault.reorganize", "Reorganize Vault…", true, None::<&str>)?;
            let vault_menu = SubmenuBuilder::new(handle, "Vault")
                .item(&open_vault)
                .separator()
                .item(&tame)
                .item(&reorganize)
                .build()?;

            let close_window = MenuItem::with_id(
                handle,
                "window.close",
                "Close Window",
                true,
                Some("CmdOrCtrl+Shift+W"),
            )?;
            let window_menu = SubmenuBuilder::new(handle, "Window")
                .minimize()
                .separator()
                .item(&close_window)
                .build()?;

            Menu::with_items(
                handle,
                &[
                    &app_menu,
                    &file_menu,
                    &edit_menu,
                    &view_menu,
                    &ai_menu,
                    &vault_menu,
                    &window_menu,
                ],
            )
        })
        .on_menu_event(|app, event| {
            let id = event.id().0.clone();
            if id == "window.close" {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.close();
                }
                return;
            }
            // Everything else is a palette command id the frontend knows how to run.
            let _ = app.emit("menu:command", id);
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};
                let window = app.get_webview_window("main").expect("main window exists");
                // Light or Dark is the frontend's call (Settings ▸ Appearance): it
                // sets the window theme, which the vibrancy material follows.
                apply_vibrancy(
                    &window,
                    NSVisualEffectMaterial::Sidebar,
                    Some(NSVisualEffectState::Active),
                    None,
                )
                .expect("failed to apply macOS window vibrancy");
            }

            let config_dir = app
                .path()
                .app_config_dir()
                .expect("failed to resolve app config dir");
            let vaults_path = config_dir.join("vaults.json");
            let vaults = load_vaults(&vaults_path);
            let settings_path = config_dir.join("settings.json");
            let ai = ai::AiSettings::load(&settings_path);
            ai.apply();
            agent::store::set_dir(config_dir.clone());
            agent::mcp::set_config_dir(config_dir.clone());
            app.manage(chats::ChatStore::new(config_dir.join("chats")));

            app.manage(AppState {
                vaults: Mutex::new(vaults),
                vaults_path,
                ai: Mutex::new(ai),
                settings_path,
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_window_blur,
            commands::list_vaults,
            commands::add_vault,
            commands::create_vault,
            commands::remove_vault,
            commands::read_vault_tree,
            commands::read_content_index,
            commands::read_note,
            commands::file_stat,
            commands::write_note,
            commands::create_note,
            commands::create_folder,
            commands::rename_path,
            commands::move_path,
            commands::copy_path,
            commands::import_files,
            commands::delete_path,
            commands::set_toolbar_checked,
            commands::print_page,
            commands::reveal_in_finder,
            commands::open_external,
            commands::read_image_data_url,
            commands::save_attachment,
            commands::ai_status,
            commands::set_ai_provider,
            commands::ai_configure,
            agent::ai_providers,
            agent::ai_set_key,
            agent::ai_delete_key,
            agent::ai_models,
            agent::ai_sign_in,
            agent::ai_cancel_sign_in,
            agent::ai_sign_out,
            agent::mcp::mcp_list,
            agent::mcp::mcp_add,
            agent::mcp::mcp_update,
            agent::mcp::mcp_remove,
            agent::mcp::mcp_set_enabled,
            agent::mcp::mcp_connect,
            agent::mcp::mcp_config_file,
            agent::mcp::mcp_sign_in,
            agent::mcp::mcp_sign_out,
            agent::mcp::mcp_needs_sign_in,
            commands::open_mcp_config,
            fonts::system_fonts,
            commands::suggest_improvements,
            commands::find_references,
            commands::rephrase,
            commands::chat,
            commands::chat_thread,
            commands::save_chat_thread,
            commands::clear_chat,
            commands::note_comments,
            commands::save_note_comments,
            commands::comment_reply,
            commands::app_version,
            commands::note_signatures,
            commands::rate_notes,
            commands::propose_reorganization,
            commands::apply_reorganization,
            commands::read_frontmatters,
            commands::read_label_colors,
            commands::write_label_colors,
            commands::restore_diacritics,
            commands::translate,
            commands::read_hidden,
            commands::write_hidden,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
