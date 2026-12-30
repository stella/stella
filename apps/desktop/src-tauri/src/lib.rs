mod accessibility_guide;
mod account;
mod account_avatar;
mod account_switch;
mod activity;
mod activity_calls;
mod activity_capture;
mod activity_commands;
#[cfg(test)]
mod activity_data_map;
mod activity_details;
mod activity_matter_learning;
mod activity_matter_rules;
mod activity_pause;
mod activity_sampler_health;
mod activity_schedule;
mod activity_scoped_exclusions;
mod activity_scrub;
mod activity_settings;
mod activity_setup;
mod activity_store;
mod activity_titles;
mod activity_window;
mod app_data;
mod app_exit;
mod app_lifecycle;
mod app_window;
mod appearance;
mod autostart;
mod billing_draft_commands;
mod billing_draft_settings;
mod billing_draft_submit;
mod bridge;
mod browser_host;
mod calendar_commands;
mod calendar_read;
mod chatgpt_auth;
mod chatgpt_auth_commands;
mod claude_code_auth;
mod claude_code_auth_commands;
mod clipboard;
mod clipboard_commands;
#[cfg(target_os = "macos")]
mod clipboard_image_export;
mod clipboard_pin_commands;
mod clipboard_screen_capture;
mod clipboard_settings;
mod clipboard_shortcut;
mod clipboard_store;
mod clipboard_welcome;
mod clipboard_window;
mod codex_managed_token_broker;
mod commands;
mod config;
mod deep_link;
mod desktop_crash;
mod desktop_crash_native;
mod desktop_features;
mod desktop_runner;
mod desktop_telemetry;
mod detail_scrub;
mod device_preference;
mod device_proof;
mod diagnostics;
mod dictation;
mod dictation_ai;
mod dictation_app_settings;
mod dictation_audio;
mod dictation_cancel_confirm;
mod dictation_citations;
mod dictation_cleanup;
mod dictation_cleanup_skip;
mod dictation_cloud;
mod dictation_context;
mod dictation_continuation;
mod dictation_corrections;
mod dictation_edits;
#[cfg(dictation)]
mod dictation_engine;
mod dictation_fix;
mod dictation_focus;
mod dictation_format;
mod dictation_gesture;
mod dictation_gpu;
mod dictation_hold_key;
#[cfg(dictation)]
mod dictation_input;
mod dictation_join;
mod dictation_language;
mod dictation_learned;
mod dictation_live;
#[cfg(dictation)]
mod dictation_live_input;
mod dictation_local_cleanup;
mod dictation_media;
mod dictation_microphone;
mod dictation_model_download;
mod dictation_models;
mod dictation_notice;
mod dictation_pacing;
#[cfg(any(dictation, test))]
mod dictation_paste;
mod dictation_pauses;
mod dictation_preview;
#[cfg(feature = "proof-windows-dictation")]
mod dictation_proof;
mod dictation_retype;
#[cfg(dictation)]
mod dictation_sounds;
mod dictation_spelling;
#[cfg(dictation)]
mod dictation_stall;
#[cfg(dictation)]
mod dictation_stream_format;
#[cfg(test)]
mod dictation_test_sounds;
mod dictation_trace;
mod dictation_voice_commands;
mod dictation_words;
mod dictation_words_file;
mod dictation_worker;
#[cfg(any(dictation, test))]
mod dictation_worker_slot;
mod document_sessions;
#[cfg(test)]
mod e2e;
mod feature_access;
mod feature_gate;
mod foreground_app;
mod foreground_app_visual;
mod handoff;
mod harness_archive;
mod harness_auto_install;
mod harness_commands;
mod harness_installation;
mod harness_release;
mod harness_sidecar;
mod http_client;
mod i18n;
mod idle_time;
mod keep_awake;
mod keychain;
mod local_linked_folder_commands;
mod local_linked_folders;
mod local_mcp;
mod local_mcp_settings;
mod local_skill_folder_commands;
mod local_skill_folders;
mod local_store;
mod local_window;
mod logging;
#[cfg(target_os = "macos")]
mod macos_quit;
mod managed_policy;
mod marker_file;
mod menu_bar_icons;
mod onboarding;
mod outcome_page;
mod pdf_signing;
mod permission_icons;
mod permissions;
mod pin_transport;
mod pkcs11_module_setting;
mod pkcs11_signing;
mod presence;
mod proxy_notice;
mod recording_cleanup;
mod registry;
mod remote_refusal;
mod runner_protocol;
mod server_answer;
mod session_manager;
mod session_store;
mod sse;
#[cfg(test)]
mod test_child_processes;
mod time_entry_commands;
mod time_entry_settings_commands;
mod time_entry_submit;
mod transcribe_history;
mod transcribe_recording;
mod transcribe_save;
mod transcribe_window;
mod tray;
mod tray_menu;
mod types;
mod unanswered_upload;
mod updater;
#[cfg(test)]
mod window_permissions;
mod window_placement;

include!("command_manifest.rs");

macro_rules! generate_stella_handler {
  ($($path:path => $name:literal),* $(,)?) => {
    tauri::generate_handler![$($path),*]
  };
}

use crate::logging::best_effort;
use clipboard::{ClipboardAppState, ClipboardManager};
use commands::AppState;
use session_manager::SessionManager;
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_notification::NotificationExt;
use tokio::sync::Mutex;

/// Runs the managed Codex token helper when the process was started as one,
/// and returns its exit code; `None` for an ordinary launch.
pub fn run_codex_token_helper() -> Option<i32> {
  let args = std::env::args_os().collect::<Vec<_>>();
  codex_managed_token_broker::run_token_helper(&args)
}

/// Runs the development stand-in computer (`examples/runner_stand_in.rs`)
/// until it is stopped, and returns its exit code; 2 off Unix, where it
/// does not run.
#[cfg(feature = "dev-runner-stand-in")]
pub fn run_runner_stand_in() -> i32 {
  #[cfg(unix)]
  {
    desktop_runner::stand_in::main()
  }
  #[cfg(not(unix))]
  {
    2
  }
}

/// Runs the speech worker when the process was started as one, and returns
/// its exit code; `None` for an ordinary launch.
pub fn run_dictation_worker() -> Option<i32> {
  #[cfg(dictation)]
  {
    let args = std::env::args_os().collect::<Vec<_>>();
    dictation_worker::run_if_requested(&args)
  }
  #[cfg(not(dictation))]
  None
}

/// Runs the headless stdio local MCP server when invoked as `stella-desktop mcp`
/// (or `--mcp`), and returns its exit code; `None` for an ordinary launch.
pub fn run_local_mcp() -> Option<i32> {
  let args = std::env::args_os().collect::<Vec<_>>();
  local_mcp::run_if_requested(&args)
}

pub fn run() {
  logging::init();
  http_client::install_tls_provider();

  let desktop_telemetry = desktop_telemetry::DesktopTelemetry::start();
  let crash_monitor = desktop_crash::DesktopCrashMonitor::start(&desktop_telemetry);

  i18n::init();

  let bridge_port = config::resolve_bridge_port();
  let allowed_origins = config::resolve_allowed_origins();

  let manager = match SessionManager::new() {
    Ok(manager) => Arc::new(Mutex::new(manager)),
    Err(error) => {
      tracing::error!(error = %error, "document session initialization failed");
      return;
    }
  };
  let account = Arc::new(Mutex::new(account::AccountStore::default()));
  let clipboard_manager = Arc::new(std::sync::Mutex::new(ClipboardManager::new()));
  let activity = activity::ActivityManager::new();
  let sampler_health = activity.sampler_health();
  let activity_manager: activity::ActivityAppState =
    Arc::new(std::sync::Mutex::new(activity));
  let launch_args = std::env::args().collect::<Vec<_>>();
  #[cfg(target_os = "macos")]
  let manager_for_single_instance = Arc::clone(&manager);

  tauri::Builder::default()
    .plugin(tauri_plugin_single_instance::init(
      move |app, args, _cwd| {
        let launch =
          app_lifecycle::Launch::of(args.iter().map(String::as_str), false);
        #[cfg(target_os = "macos")]
        {
          for arg in &args {
            if arg.starts_with("stella://") {
              deep_link::handle_url(
                arg,
                Arc::clone(&manager_for_single_instance),
                app.clone(),
              );
            }
          }
        }
        #[cfg(not(target_os = "macos"))]
        {
          let _ = (app, args);
        }
        // Started again by hand while setup is open: back to setup.
        if launch == app_lifecycle::Launch::Person
          && onboarding::raise_if_open(app) == onboarding::Raised::NotOpen
        {
          clipboard_window::show(app);
        }
      },
    ))
    .plugin(tauri_plugin_autostart::init(
      MacosLauncher::LaunchAgent,
      Some(vec![app_lifecycle::BACKGROUND_LAUNCH_ARGUMENT]),
    ))
    .plugin(tauri_plugin_deep_link::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_global_shortcut::Builder::new().build())
    .plugin(tauri_plugin_notification::init())
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .manage::<AppState>(Arc::clone(&manager))
    .manage::<account::AccountState>(Arc::clone(&account))
    .manage::<ClipboardAppState>(Arc::clone(&clipboard_manager))
    .manage(clipboard_window::ClipboardEditorSessions::default())
    .manage(clipboard_window::ClipboardStartupTrace::default())
    .manage(clipboard_window::ClipboardWindowStage::default())
    .manage(clipboard_window::ClipboardWindowSession::default())
    .manage(dictation::DictationState::load())
    .manage(app_window::AppWindows::default())
    .manage(tray::HeldRefresh::default())
    .manage(tray_menu::TrayMenu::default())
    .manage(transcribe_recording::TranscribeState::default())
    .manage(transcribe_history::TranscribeHistoryState::default())
    .manage(dictation_notice::DictationNotice::default())
    .manage(dictation_fix::FixPanel::default())
    .manage(dictation_microphone::MicrophoneTest::default())
    .manage(dictation_preview::PreviewState::new())
    .manage::<clipboard_shortcut::ClipboardShortcutState>(std::sync::Mutex::new(
      clipboard_shortcut::ClipboardShortcut::load(),
    ))
    .manage::<onboarding::OnboardingState>(std::sync::Mutex::new(
      onboarding::Onboarding::load(),
    ))
    .manage(feature_gate::FeatureGates::blocking(
      managed_policy::current().blocked_features(),
    ))
    .manage::<activity::ActivityAppState>(Arc::clone(&activity_manager))
    .manage(desktop_runner::DesktopRunnerControl::default())
    .manage(crash_monitor)
    .manage(desktop_telemetry.clone())
    .setup(move |app| {
      let handle = app.handle().clone();
      // Before any request, so a destination the proxy settings block says
      // what to change from the first one.
      proxy_notice::install(&handle);
      // Before any window exists, so none opens in the wrong scheme first.
      appearance::apply(&handle, appearance::saved());
      // Sound a dictation lowered or paused before a crash comes back.
      dictation_media::restore();
      #[cfg(target_os = "macos")]
      if let Ok(mut clipboard) = clipboard_manager.lock()
        && let Err(error) = clipboard.reconcile_image_exports()
      {
        tracing::warn!(error = %error, "clipboard image export cleanup will be retried");
      }
      let initial_deep_links = app.deep_link().get_current()?;
      let launch = app_lifecycle::Launch::of(
        launch_args.iter().map(String::as_str),
        initial_deep_links
          .as_ref()
          .is_some_and(|urls| !urls.is_empty()),
      );
      let launch_window =
        app_lifecycle::launch_window(launch, onboarding::first_run(&handle));
      // Clipboard history initializes on a dedicated thread because the OS
      // keychain can block on authorization and the watcher runs continuously.
      // Managed policy can turn it off: then nothing is read or recorded.
      if !managed_policy::current().clipboard_disabled {
        let clipboard_manager = Arc::clone(&clipboard_manager);
        let clipboard_handle = handle.clone();
        let watcher_telemetry = desktop_telemetry.clone();
        let spawn_telemetry = desktop_telemetry.clone();
        if let Err(error) = std::thread::Builder::new()
          .name("stella-clipboard-watcher".to_string())
          .spawn(move || {
            clipboard::initialize_and_watch(
              clipboard_manager,
              clipboard_handle,
              watcher_telemetry,
            );
          })
        {
          tracing::error!(error = %error, "clipboard watcher thread could not start");
          spawn_telemetry.capture(desktop_telemetry::DesktopErrorReport {
            window: desktop_telemetry::DesktopTelemetryWindow::Clipboard,
            operation:
              desktop_telemetry::DesktopTelemetryOperation::ClipboardWatcherStart,
            code: desktop_telemetry::DesktopTelemetryErrorCode::WatcherUnavailable,
          });
        }
      }

      // Registration is intentionally non-fatal: the shortcut may already be
      // taken, and the clipboard stays reachable from the tray.
      if clipboard_shortcut::register_at_launch(&handle)
        == clipboard_shortcut::ShortcutRegistration::Unavailable
      {
        desktop_telemetry.capture(desktop_telemetry::DesktopErrorReport {
          window: desktop_telemetry::DesktopTelemetryWindow::Clipboard,
          operation:
            desktop_telemetry::DesktopTelemetryOperation::ClipboardShortcutRegister,
          code: desktop_telemetry::DesktopTelemetryErrorCode::ShortcutUnavailable,
        });
      }

      if launch_window == Some(app_lifecycle::LaunchWindow::Clipboard) {
        clipboard_window::show_on_launch(&handle);
      }
      clipboard_window::prepare_after_launch(&handle);

      if let Some(installation) = harness_installation::HarnessInstallation::open_default() {
        app.manage(installation);
      }
      harness_commands::manage(&handle);
      dictation_notice::listen_for_clicks(&handle);
      chatgpt_auth_commands::manage(&handle);
      claude_code_auth_commands::manage(&handle);
      activity::start(handle.clone(), Arc::clone(&activity_manager), Arc::clone(&sampler_health));
      transcribe_history::start_retention_sweep(handle.clone());
      {
        desktop_runner::follow_decisions(
          &handle,
          Box::new(|app, on| {
            harness_commands::apply_feature_gate(app, on);
            chatgpt_auth_commands::apply_feature_gate(app, on);
            claude_code_auth_commands::apply_feature_gate(app, on);
            if !on {
              dictation_local_cleanup::cool(app);
            }
            dictation::publish(app);
          }),
        );
        let manager = Arc::clone(&manager);
        feature_access::start(
          handle.clone(),
          Arc::new(|app, gates| {
            activity_capture::decision_installed(app, gates);
            desktop_runner::decision_installed(app);
          }),
          Arc::new(dictation_local_cleanup::ai_use_changed),
          Arc::new(move |app, feature, enabled| match feature {
            feature_gate::DesktopFeature::ActivityTimeline => {
              activity::apply_feature_gate(app, enabled);
              if enabled {
                onboarding::feature_enabled(app, feature);
              }
              let manager = Arc::clone(&manager);
              let app = app.clone();
              tauri::async_runtime::spawn(async move {
                let snapshot = manager.lock().await.get_snapshot();
                tray::refresh(&app, &snapshot);
              });
            }
            feature_gate::DesktopFeature::Dictation => {
              dictation::apply_feature_gate(app, enabled);
              if enabled {
                onboarding::feature_enabled(app, feature);
                dictation_words::seed_account_names(app);
              }
            }
            // Either decision changes which models the server lists.
            feature_gate::DesktopFeature::DictationCloud
            | feature_gate::DesktopFeature::DictationRetainingModels => {
              dictation::apply_cloud_gate(app);
            }
            // Their owner follows the decision itself (`follow_decisions`).
            feature_gate::DesktopFeature::LocalAgents => {}
          }),
        );
      }

      // Restore sessions and build the initial tray menu off the main thread.
      // Session restore reads the OS keychain, which can block on user
      // authorization; the event loop is not running yet, so blocking setup
      // makes macOS report the app as not responding. Read the account before
      // locking the session manager, following account request lock order.
      // set_account_owner serializes restoration with other manager consumers.
      {
        let manager = Arc::clone(&manager);
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move {
          manager.lock().await.set_app_handle(handle.clone());
          let _lease = account::lock_requests().await;
          let account = handle.state::<account::AccountState>();
          let owner = match account::current(&account).await {
            Ok(account) => account.as_ref().map(document_sessions::AccountOwner::for_account),
            Err(error) => {
              tracing::warn!(error = %error, "document account is unavailable during restore");
              return;
            }
          };
          let mut mgr = manager.lock().await;
          if let Err(error) = mgr.set_account_owner(owner).await {
            tracing::warn!(error = %error, "document session restore remains pending");
            return;
          }
          drop(mgr);
          SessionManager::attach_pending_listeners(&manager).await;
          let mgr = manager.lock().await;

          tray::refresh(&handle, &mgr.get_snapshot());
        });
      }

      #[cfg(target_os = "macos")]
      {
        tray::name_status_icon(&handle);
        macos_quit::install(&handle);
      }

      // Verify the linked account's picture once per start.
      account_avatar::refresh(&handle);

      #[cfg(feature = "proof-windows-dictation")]
      dictation_proof::enable_for_proof(&handle);

      // Handle tray menu events
      {
        let manager_for_tray = Arc::clone(&manager);
        let handle_for_tray = handle.clone();
        app.on_menu_event(move |_app_handle, event| {
          let action = event.id().as_ref().to_string();
          let menu_action = tray::handle_menu_action(&action);
          let manager = Arc::clone(&manager_for_tray);
          let handle = handle_for_tray.clone();

          tauri::async_runtime::spawn(async move {
            match menu_action {
              tray::MenuAction::Quit => app_exit::quit(&handle),
              tray::MenuAction::OpenPreferences(tab) => {
                ensure_main_window(&handle, tab);
              }
              tray::MenuAction::OpenClipboard => {
                clipboard_window::show(&handle);
              }
              tray::MenuAction::OpenActivity => {
                activity_window::show(&handle);
              }
              tray::MenuAction::OpenTranscribe => {
                transcribe_window::show(&handle);
              }
              tray::MenuAction::OpenTranscribeLive => {
                transcribe_window::show_live(&handle);
              }
              tray::MenuAction::Dictate(command) => {
                // Settings says why nothing listens.
                if dictation::from_tray(&handle, command)
                  == dictation::FromTray::NotListening
                {
                  ensure_main_window(&handle, PreferencesTab::Dictation);
                }
              }
              tray::MenuAction::RetypeDictation => {
                dictation::retype_from_tray(&handle);
              }
              tray::MenuAction::FixDictation => {
                dictation::fix_from_tray(&handle);
              }
              tray::MenuAction::RestartActivity => {
                activity_sampler_health::restart(&handle);
              }
              tray::MenuAction::SetActivityRecording(status, duration) => {
                if activity::set_recording_from_tray(&handle, status, duration).is_err() {
                  best_effort(
                    handle.notification().builder()
                      .title(i18n::t("tray.activity"))
                      .body(i18n::t("activity.errorUpdate"))
                      .show(),
                    "activity recording failure was not notified",
                  );
                  activity_window::show(&handle);
                }
              }
              tray::MenuAction::SetDictationLanguage(language) => {
                if let Err(error) = dictation::store_language(&handle, &language) {
                  tracing::warn!(%error, "dictation language from the tray was not stored");
                }
              }
              tray::MenuAction::OpenSessionFile(id) => {
                let mut mgr = manager.lock().await;
                mgr.open_session_file(&id);
              }
              tray::MenuAction::RevealSession(id) => {
                let mgr = manager.lock().await;
                mgr.reveal_session(&id);
              }
              tray::MenuAction::FinishSession(id) => {
                let mut mgr = manager.lock().await;
                if mgr.finish_session(&id) {
                  mgr.persist_sessions_public().await;
                  drop(mgr);
                  crate::session_manager::retry_session(Arc::clone(&manager), &id).await;
                }
              }
              tray::MenuAction::RetrySession(id) => {
                let mut mgr = manager.lock().await;
                if mgr.retry_session_now(&id) {
                  mgr.persist_sessions_public().await;
                  drop(mgr);
                  crate::session_manager::retry_session(Arc::clone(&manager), &id).await;
                }
              }
            }
          });
        });
      }

      // Spawn HTTP bridge server
      {
        let manager_for_bridge = Arc::clone(&manager);
        tauri::async_runtime::spawn(async move {
          bridge::start_bridge(
            bridge_port,
            allowed_origins,
            manager_for_bridge,
            account,
          )
          .await;
        });
      }

      // Spawn retry loop
      {
        let manager_for_retry = Arc::clone(&manager);
        tauri::async_runtime::spawn(async move {
          session_manager::run_retry_loop(manager_for_retry).await;
        });
      }

      // Keep an enabled native registration synchronized with the plugin's
      // configured background-launch argument. Enabling overwrites the
      // existing registration without changing one the user disabled.
      {
        match handle.autolaunch().is_enabled() {
          Ok(true) => {
            if let Err(error) = autostart::enable(&handle) {
              tracing::warn!(error = %error, "auto-start registration could not be refreshed");
            }
          }
          Ok(false) => {}
          Err(error) => {
            tracing::warn!(error = %error, "auto-start registration could not be checked");
          }
        }
      }

      presence::start(handle.clone());
      desktop_runner::watch_state(&handle);
      dictation_local_cleanup::watch_wakes(&handle);
      keep_awake::watch_power_source();

      // Check for updates in the background after launch settles.
      updater::schedule_startup_check(handle.clone());

      // A menu bar app on macOS; app windows put it in the Dock while open.
      #[cfg(target_os = "macos")]
      app_window::start_in_menu_bar(app);

      // Windows people type into regain activation on the person's next click
      // or keystroke in them; setup runs on the main thread, where the monitor must be.
      #[cfg(target_os = "macos")]
      match stella_desktop_macos::install_input_activation() {
        stella_desktop_macos::InputActivationMonitor::Installed => {}
        monitor @ (stella_desktop_macos::InputActivationMonitor::AlreadyInstalled
        | stella_desktop_macos::InputActivationMonitor::Refused
        | stella_desktop_macos::InputActivationMonitor::NotOnMainThread) => {
          tracing::warn!(?monitor, "input activation for editing windows was not installed");
        }
      }

      if launch_window == Some(app_lifecycle::LaunchWindow::Setup) {
        onboarding::show(&handle);
      } else if launch != app_lifecycle::Launch::Background {
        onboarding::show_if_permission_lost(&handle);
      }

      // Register deep link handler
      {
        let manager_for_deep_link = Arc::clone(&manager);
        let handle_for_deep_link = handle.clone();
        let handle_deep_link_urls = move |urls: Vec<reqwest::Url>| {
          for url in urls {
            tracing::info!(
                scheme = %url.scheme(),
                "deep link received"
            );
            deep_link::handle_url(
              url.as_str(),
              Arc::clone(&manager_for_deep_link),
              handle_for_deep_link.clone(),
            );
          }
        };

        if let Some(urls) = initial_deep_links {
          handle_deep_link_urls(urls);
        }

        let manager_for_deep_link = Arc::clone(&manager);
        let handle_for_deep_link = handle.clone();
        let _ = app.deep_link().on_open_url(move |event| {
          for url in event.urls() {
            tracing::info!(
                scheme = %url.scheme(),
                "deep link received"
            );
            deep_link::handle_url(
              url.as_str(),
              Arc::clone(&manager_for_deep_link),
              handle_for_deep_link.clone(),
            );
          }
        });
      }

      tracing::info!("stella desktop started");
      dictation::started(&handle);
      Ok(())
    })
    .on_page_load(app_window::page_loading)
    .on_window_event(app_window::window_event)
    .invoke_handler(with_stella_commands!(generate_stella_handler))
    .build(app_context())
    .expect("error while building stella desktop")
    .run(|app, event| match event {
      #[cfg(target_os = "macos")]
      tauri::RunEvent::Reopen { .. } => app_window::reopen(app),
      tauri::RunEvent::ExitRequested { api, code, .. } => {
        if app_exit::exit_requested(app, code) {
          api.prevent_exit();
        }
      }
      tauri::RunEvent::Exit => {
        #[cfg(dictation)]
        {
          dictation::drop_temporary_last(app);
          dictation_paste::delivery::quit();
        }
        app_exit::exiting(app);
        keep_awake::global().release_for_exit();
        // Sound a dictation lowered or paused comes back.
        dictation_media::restore();
        dictation_worker::quit();
        activity::flush_on_exit(app);
        desktop_crash::clean_exit(app);
        #[cfg(target_os = "macos")]
        if let Some(clipboard) = app.try_state::<ClipboardAppState>()
          && let Ok(mut clipboard) = clipboard.lock()
          && let Err(error) = clipboard.reconcile_image_exports()
        {
          tracing::warn!(error = %error, "clipboard image export cleanup will be retried");
        }
        tracing::info!("desktop event loop exited");
      }
      _ => {}
    });
}

/// The app's configuration, bundled pages and window permissions. A function
/// because the macro embeds the property list and so expands only once.
fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
  tauri::generate_context!()
}

/// The settings window's size. The browser harness reads these lines and
/// renders the window at this size (`tests/desktop-window-sizes.ts`).
const SETTINGS_WINDOW_WIDTH: f64 = 760.0;
const SETTINGS_WINDOW_HEIGHT: f64 = 620.0;
/// The smallest the settings window can be resized to.
const SETTINGS_WINDOW_MIN_WIDTH: f64 = 640.0;
const SETTINGS_WINDOW_MIN_HEIGHT: f64 = 460.0;
pub(crate) const SETTINGS_WINDOW_LABEL: &str = "main";

/// A Settings window page native code opens; the ids are `SETTINGS_PAGES`
/// in `src/mainview/settings-pages.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PreferencesTab {
  General,
  Dictation,
  Agents,
  Activity,
}

impl PreferencesTab {
  #[cfg(test)]
  const ALL: [Self; 4] = [Self::General, Self::Dictation, Self::Agents, Self::Activity];

  const fn id(self) -> &'static str {
    match self {
      Self::General => "general",
      Self::Dictation => "dictation",
      Self::Agents => "agents",
      Self::Activity => "activity",
    }
  }
}

/// Where on the AI and agents page the Settings window scrolls to for the
/// coding agents: their whole group, or one agent's card. The ids are
/// `AGENT_SETTINGS_FOCUS` in `src/mainview/settings-pages.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentSettingsFocus {
  All,
  Harness(harness_release::ManagedHarness),
}

impl AgentSettingsFocus {
  #[cfg(test)]
  const ALL: [Self; 3] = [
    Self::All,
    Self::Harness(harness_release::ManagedHarness::Codex),
    Self::Harness(harness_release::ManagedHarness::ClaudeCode),
  ];

  const fn id(self) -> &'static str {
    match self {
      Self::All => "agents",
      Self::Harness(harness) => harness.id(),
    }
  }
}

/// What the Settings window shows when native code opens it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SettingsView {
  Tab(PreferencesTab),
  /// AI and agents, scrolled to the coding agents' sign-ins and installs.
  Agents(AgentSettingsFocus),
  /// Dictation, focused on the microphone it records from.
  Microphone,
}

impl SettingsView {
  const fn tab(self) -> PreferencesTab {
    match self {
      Self::Tab(tab) => tab,
      Self::Agents(_) => PreferencesTab::Agents,
      Self::Microphone => PreferencesTab::Dictation,
    }
  }

  const fn focus(self) -> Option<&'static str> {
    match self {
      Self::Tab(_) => None,
      Self::Agents(focus) => Some(focus.id()),
      Self::Microphone => Some("microphone"),
    }
  }

  /// The `activate-tab` event an open window reads.
  fn event_payload(self) -> serde_json::Value {
    let tab = self.tab().id();
    match self.focus() {
      Some(focus) => serde_json::json!({ "tab": tab, "focus": focus }),
      None => serde_json::json!({ "tab": tab }),
    }
  }

  /// The page a new window loads. The fragment names the view, so it is there
  /// however long the window takes to start listening for events.
  fn page(self) -> String {
    let tab = self.tab().id();
    match self.focus() {
      Some(focus) => format!("index.html#{tab}/{focus}"),
      None => format!("index.html#{tab}"),
    }
  }
}

pub(crate) fn ensure_main_window(handle: &tauri::AppHandle, tab: PreferencesTab) {
  show_settings(handle, SettingsView::Tab(tab));
}

pub(crate) fn show_settings(handle: &tauri::AppHandle, view: SettingsView) {
  // Accessory apps must explicitly activate to bring windows to front.
  #[cfg(target_os = "macos")]
  best_effort(handle.show(), "app could not be shown");

  if let Some(window) = handle.get_webview_window(SETTINGS_WINDOW_LABEL) {
    best_effort(window.show(), "settings window could not be shown");
    best_effort(window.set_focus(), "settings window could not be focused");
    best_effort(
      handle.emit_to(SETTINGS_WINDOW_LABEL, "activate-tab", view.event_payload()),
      "settings tab change was not announced",
    );
    return;
  }

  let builder = crate::app_window::builder(
    handle,
    SETTINGS_WINDOW_LABEL,
    view.page(),
    crate::app_window::WindowKind::App,
  )
  .title("stella desktop")
  // Tauri's native drag-drop handler consumes HTML5 drops on macOS and
  // Windows, preventing in-page drag-and-drop (such as reordering clipboard
  // groups). Settings accepts no OS file drops.
  .disable_drag_drop_handler()
  .inner_size(SETTINGS_WINDOW_WIDTH, SETTINGS_WINDOW_HEIGHT)
  .min_inner_size(SETTINGS_WINDOW_MIN_WIDTH, SETTINGS_WINDOW_MIN_HEIGHT)
  .resizable(true);
  let builder = window_placement::centered_on_target_screen(
    handle,
    builder,
    tauri::LogicalSize::new(SETTINGS_WINDOW_WIDTH, SETTINGS_WINDOW_HEIGHT),
  );

  #[cfg(target_os = "macos")]
  let builder = builder
    .title_bar_style(tauri::TitleBarStyle::Overlay)
    .hidden_title(true);

  match builder.build() {
    Ok(window) => {
      // A shortcut paused for recording must not stay released after the
      // window that recorded it is gone.
      let resume_handle = handle.clone();
      window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
          clipboard_shortcut::resume_after_window_closed(&resume_handle);
        }
        if matches!(event, tauri::WindowEvent::Focused(true)) {
          feature_access::refresh_now(feature_access::RefreshCause::SettingsFocused);
        }
      });
    }
    Err(e) => {
      tracing::error!(error = %e, "failed to create settings window");
    }
  }
}

#[cfg(test)]
mod preferences_tab_tests {
  use super::{AgentSettingsFocus, PreferencesTab, SettingsView};

  /// The ids in one `const NAME = [...]` array literal of `settings-pages.ts`.
  fn declared(name: &str) -> &'static str {
    let source = include_str!("../../src/mainview/settings-pages.ts");
    let (_, declaration) = source
      .split_once(&format!("const {name} = ["))
      .expect("settings-pages.ts declares the array");
    declaration
      .split_once(']')
      .expect("the array is one array literal")
      .0
  }

  #[test]
  fn a_new_window_loads_the_view_it_was_opened_for() {
    assert_eq!(
      SettingsView::Tab(PreferencesTab::General).page(),
      "index.html#general"
    );
    assert_eq!(
      SettingsView::Microphone.page(),
      "index.html#dictation/microphone"
    );
  }

  #[test]
  fn agent_focuses_are_ones_the_settings_window_scrolls_to() {
    let declaration = declared("AGENT_SETTINGS_FOCUS");
    for focus in AgentSettingsFocus::ALL {
      assert!(
        declaration.contains(&format!("\"{}\"", focus.id())),
        "{} is not a Settings window agent focus",
        focus.id()
      );
    }
  }

  #[test]
  fn native_pages_are_pages_the_settings_window_declares() {
    let declaration = declared("SETTINGS_PAGES");
    for tab in PreferencesTab::ALL {
      assert!(
        declaration.contains(&format!("\"{}\"", tab.id())),
        "{} is not a Settings window page",
        tab.id()
      );
    }
  }
}

#[cfg(test)]
mod main_capability_tests {
  use std::{collections::BTreeSet, fs, path::Path};

  macro_rules! collect_stella_command_names {
    ($($path:path => $name:literal),* $(,)?) => {
      &[$($name),*]
    };
  }

  const STELLA_COMMAND_NAMES: &[&str] =
    with_stella_commands!(collect_stella_command_names);

  /// Pre-existing mainview commands missing from `capabilities/default.json`
  /// when this guard was added. Never add new entries here; remove entries
  /// as their grants are added.
  const KNOWN_MISSING_MAIN_GRANTS: &[&str] = &[
    "allow-dictation-get-cleanup-models",
    "allow-dictation-open-keyboard-settings",
    "allow-dictation-set-citation-form",
    "allow-dictation-set-cleanup-instructions",
    "allow-dictation-set-cleanup-model",
    "allow-dictation-set-cleanup-place",
    "allow-dictation-set-instruction-phrases",
    "allow-dictation-set-key-mode",
    "allow-dictation-set-stop-phrases",
    "allow-local-linked-folders-get",
    "allow-local-linked-folders-pick",
    "allow-local-linked-folders-remove",
  ];

  fn extract_quoted_command_literals(
    source: &str,
    known_commands: &BTreeSet<&str>,
    out: &mut BTreeSet<String>,
  ) {
    let bytes = source.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
      let quote = bytes[i];
      if quote == b'"' || quote == b'\'' {
        let start = i + 1;
        let mut j = start;
        while j < bytes.len()
          && (bytes[j].is_ascii_lowercase()
            || bytes[j].is_ascii_digit()
            || bytes[j] == b'_')
        {
          j += 1;
        }
        if j > start && j < bytes.len() && bytes[j] == quote {
          let candidate = &source[start..j];
          if known_commands.contains(candidate) {
            out.insert(candidate.to_owned());
          }
          i = j + 1;
          continue;
        }
      }
      i += 1;
    }
  }

  fn collect_mainview_commands(
    dir: &Path,
    known_commands: &BTreeSet<&str>,
    out: &mut BTreeSet<String>,
  ) {
    for entry in fs::read_dir(dir).unwrap() {
      let path = entry.unwrap().path();
      if path.is_dir() {
        collect_mainview_commands(&path, known_commands, out);
        continue;
      }
      let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
      let is_source = (name.ends_with(".ts") || name.ends_with(".tsx"))
        && !name.ends_with(".test.ts")
        && !name.ends_with(".test.tsx");
      if !is_source {
        continue;
      }
      let source = fs::read_to_string(&path).unwrap();
      extract_quoted_command_literals(&source, known_commands, out);
    }
  }

  #[test]
  fn every_mainview_stella_command_is_granted_in_main_capability() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let granted: BTreeSet<String> = fs::read_dir(manifest_dir.join("capabilities"))
      .unwrap()
      .filter_map(|entry| {
        let value: serde_json::Value =
          serde_json::from_slice(&fs::read(entry.unwrap().path()).unwrap()).unwrap();
        let windows = value["windows"].as_array()?;
        windows
          .iter()
          .any(|window| window == super::SETTINGS_WINDOW_LABEL)
          .then(|| {
            value["permissions"]
              .as_array()
              .unwrap()
              .iter()
              .filter_map(|perm| perm.as_str().map(str::to_owned))
              .collect::<Vec<_>>()
          })
      })
      .flatten()
      .collect();

    let known_commands: BTreeSet<&str> = STELLA_COMMAND_NAMES.iter().copied().collect();
    let mut invoked = BTreeSet::new();
    collect_mainview_commands(
      &manifest_dir.join("../src/mainview"),
      &known_commands,
      &mut invoked,
    );

    assert!(
      invoked.contains("dictation_set_insert_text"),
      "mainview should invoke dictation_set_insert_text"
    );

    let missing: BTreeSet<String> = invoked
      .iter()
      .map(|cmd| format!("allow-{}", cmd.replace('_', "-")))
      .filter(|perm| !granted.contains(perm))
      .collect();
    let expected: BTreeSet<String> = KNOWN_MISSING_MAIN_GRANTS
      .iter()
      .map(|perm| (*perm).to_owned())
      .collect();

    assert_eq!(
      missing, expected,
      "main window capability mismatch for src/mainview commands"
    );
  }
}

#[cfg(feature = "allocation-tests")]
pub use clipboard::allocation_harness as clipboard_allocation_harness;
#[cfg(feature = "allocation-tests")]
pub use session_manager::allocation_harness as session_allocation_harness;
