//! Brings up the backend for this app run, and stops it for updates.
//!
//! The backend must run the same version as the app. After an update, an older backend can
//! still be alive (a background service keeps the previous bundle loaded), so it is replaced
//! and never attached to. The `backgroundServer` setting decides between the background service
//! and the embedded backend. If the service cannot be used, the embedded backend runs instead and
//! the setting stays on, so the next launch tries the service again.

use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

use log::{error, info, warn};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::{
    sync::Mutex,
    time::{sleep, Instant},
};

use crate::{
    background,
    commands::{wait_and_attach, SupervisorState},
    settings::{SettingsPatch, SettingsStore},
    supervisor::{self, is_port_bound, RecordStatus, ServerRecord},
};

const RECORD_FILE: &str = "server.json";
const PENDING_UPDATE_FILE: &str = "pending-update.json";
const STOP_TIMEOUT: Duration = Duration::from_secs(10);

/// Serialises launch, update and background-service steps so they never interleave. Taken by the
/// launch task, `prepare_app_update`, `resume_app_after_update` and the background commands.
#[derive(Default)]
pub struct Lifecycle(pub Mutex<()>);

/// Which backend this app run should use, decided from the setting and what is already running.
#[derive(Debug, PartialEq, Eq)]
pub enum LaunchPlan {
    /// Run the embedded backend. A background service that is still running is stopped first.
    Embedded { stop_background: bool },
    /// The setting is on but its service file is gone. Turn the setting off, then run embedded.
    DisableSettingThenEmbedded { stop_background: bool },
    /// A background backend already runs this build: attach to it.
    AttachBackground,
    /// Make the background service run this build: restart it when loaded, start it otherwise.
    ServeBackground,
}

pub fn plan_launch(
    setting_on: bool,
    service_installed: bool,
    service_running: bool,
    record: Option<&RecordStatus>,
) -> LaunchPlan {
    let background_present = service_running || record.is_some();
    if !setting_on {
        return LaunchPlan::Embedded {
            stop_background: background_present,
        };
    }
    if !service_installed {
        return LaunchPlan::DisableSettingThenEmbedded {
            stop_background: background_present,
        };
    }
    match record {
        Some(RecordStatus::Current) => LaunchPlan::AttachBackground,
        _ => LaunchPlan::ServeBackground,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum UpdateOutcome {
    Completed,
    NotCompleted { running: String },
}

/// Compares the version an install was asked to reach with the version that is running now.
pub fn update_outcome(target: &str, running: &str) -> UpdateOutcome {
    if target == running {
        UpdateOutcome::Completed
    } else {
        UpdateOutcome::NotCompleted {
            running: running.to_owned(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingUpdate {
    from_version: String,
    target_version: String,
}

/// Starts the backend for this app run. Holds the lifecycle lock, so an update cannot stop the
/// backend while it is still starting.
pub async fn start_backend(app: AppHandle, state: SupervisorState) {
    let lifecycle = app.state::<Lifecycle>();
    let _turn = lifecycle.0.lock().await;
    let background_setting = app.state::<SettingsStore>().get().background_server;
    info!(
        "DB MCP {} starting; background server {}",
        env!("CARGO_PKG_VERSION"),
        if background_setting {
            "enabled"
        } else {
            "disabled"
        }
    );
    let update_notice = report_pending_update(&app);
    let fallback_notice = restore(&app, &state).await;
    let notices: Vec<String> = [update_notice, fallback_notice]
        .into_iter()
        .flatten()
        .collect();
    if !notices.is_empty() {
        notify(&state, notices.join(" ")).await;
    }
}

/// Brings the backend up as the settings and the running processes say. Returns a message when
/// the background server could not be used and the embedded backend took over.
pub async fn restore(app: &AppHandle, state: &SupervisorState) -> Option<String> {
    let settings = app.state::<SettingsStore>().get();
    let port = settings.port;
    let record_path = match record_path(app) {
        Ok(path) => path,
        Err(error) => {
            error!("{error}");
            start_embedded(state, port).await;
            return None;
        }
    };
    let record = load_record(&record_path);
    let status = match &record {
        Some(record) => Some(supervisor::record_status(record).await),
        None => None,
    };
    let plan = plan_launch(
        settings.background_server,
        background::installed(),
        background::running(),
        status.as_ref(),
    );
    info!("Backend plan: {plan:?}");

    match plan {
        LaunchPlan::Embedded { stop_background } => {
            if stop_background {
                stop_background_quietly(app, port).await;
            }
            start_embedded(state, port).await;
            None
        }
        LaunchPlan::DisableSettingThenEmbedded { stop_background } => {
            warn!("Background server is enabled but its service is not installed; turning it off");
            let _ = app.state::<SettingsStore>().update(SettingsPatch {
                background_server: Some(false),
                ..SettingsPatch::default()
            });
            if stop_background {
                stop_background_quietly(app, port).await;
            }
            start_embedded(state, port).await;
            Some(
                "The background server was turned off because its service is not installed. Turn it on again in Settings to reinstall it.".to_owned(),
            )
        }
        LaunchPlan::AttachBackground => {
            let attached = match record {
                Some(record) => attach(state, record).await,
                None => Err("the background server record is missing".to_owned()),
            };
            match attached {
                Ok(()) => None,
                Err(error) => fall_back(app, state, port, error).await,
            }
        }
        LaunchPlan::ServeBackground => {
            let action: fn() -> Result<(), String> = if background::running() {
                background::restart
            } else {
                background::start
            };
            let result = match action() {
                Ok(()) => wait_and_attach(app, state, port).await,
                Err(error) => Err(error),
            };
            match result {
                Ok(()) => None,
                Err(error) => fall_back(app, state, port, error).await,
            }
        }
    }
}

/// The background server could not be used. Stops it and starts the embedded backend. The
/// setting stays on, so the next launch tries the service again.
async fn fall_back(
    app: &AppHandle,
    state: &SupervisorState,
    port: u16,
    reason: String,
) -> Option<String> {
    error!("Background server did not start: {reason}. Starting the embedded backend instead.");
    stop_background_quietly(app, port).await;
    start_embedded(state, port).await;
    Some(format!(
        "The background server did not start ({reason}). DB MCP is running its local backend instead. It will try the background server again on the next launch."
    ))
}

/// Stops the background service and any background process still answering on the port, then
/// waits until the port is free. It never starts anything, so it is safe in any state.
pub async fn stop_background_service(app: &AppHandle, port: u16) -> Result<(), String> {
    if background::running() {
        background::stop()?;
    }
    let path = record_path(app)?;
    if let Ok(Some(record)) = supervisor::read_server_record(&path) {
        // Signal only a process that still answers as the recorded pid, so a reused pid is never
        // signalled.
        let answering = supervisor::probe_db_mcp(port)
            .await
            .is_some_and(|(pid, _)| pid == record.pid);
        if answering {
            background::terminate(record.pid)?;
        }
    }
    wait_for_port_free(port).await?;
    if let Ok(Some(record)) = supervisor::read_server_record(&path) {
        if !background::process_is_running(record.pid) {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}

/// Stops the background service, for callers that continue whatever the outcome.
pub async fn stop_background_quietly(app: &AppHandle, port: u16) {
    if let Err(error) = stop_background_service(app, port).await {
        warn!("Could not stop the background server: {error}");
    }
}

async fn wait_for_port_free(port: u16) -> Result<(), String> {
    let deadline = Instant::now() + STOP_TIMEOUT;
    while Instant::now() < deadline {
        if !is_port_bound(port) {
            return Ok(());
        }
        sleep(Duration::from_millis(100)).await;
    }
    Err(format!(
        "Something is still listening on port {port} after {} seconds. Quit it and try again.",
        STOP_TIMEOUT.as_secs()
    ))
}

/// Records that an update is being installed, so the next launch can report whether it finished.
pub fn write_pending_update(app: &AppHandle, target_version: &str) -> Result<(), String> {
    let path = pending_update_path(app)?;
    let record = PendingUpdate {
        from_version: env!("CARGO_PKG_VERSION").to_owned(),
        target_version: target_version.to_owned(),
    };
    let bytes = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
    fs::write(&path, bytes).map_err(|error| format!("Could not record the pending update: {error}"))
}

pub fn clear_pending_update(app: &AppHandle) {
    if let Ok(path) = pending_update_path(app) {
        let _ = fs::remove_file(path);
    }
}

/// Reads and removes the pending-update record. Returns a message when the update did not finish.
fn report_pending_update(app: &AppHandle) -> Option<String> {
    let path = pending_update_path(app).ok()?;
    let raw = fs::read(&path).ok()?;
    let _ = fs::remove_file(&path);
    let pending: PendingUpdate = serde_json::from_slice(&raw).ok()?;
    match update_outcome(&pending.target_version, env!("CARGO_PKG_VERSION")) {
        UpdateOutcome::Completed => {
            info!(
                "Update from {} to {} completed",
                pending.from_version, pending.target_version
            );
            None
        }
        UpdateOutcome::NotCompleted { running } => {
            error!(
                "Update to {} did not complete; running {running}",
                pending.target_version
            );
            Some(format!(
                "The update to {} did not finish. DB MCP is running {running}. Install the update again from Settings.",
                pending.target_version
            ))
        }
    }
}

/// Shows a message on the running backend's status (see `Supervisor::set_notice`).
pub async fn notify(state: &SupervisorState, message: String) {
    if let Some(supervisor) = state.lock().await.as_ref() {
        supervisor.set_notice(message).await;
    }
}

fn pending_update_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(PENDING_UPDATE_FILE))
        .map_err(|error| error.to_string())
}

fn record_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(RECORD_FILE))
        .map_err(|error| format!("Could not locate the app data directory: {error}"))
}

/// Reads server.json and removes it when the process it names is gone or the file is unreadable.
fn load_record(path: &Path) -> Option<ServerRecord> {
    match supervisor::read_server_record(path) {
        Ok(Some(record)) if background::process_is_running(record.pid) => Some(record),
        Ok(Some(record)) => {
            info!("Removing stale background record for pid {}", record.pid);
            let _ = fs::remove_file(path);
            None
        }
        Ok(None) => None,
        Err(error) => {
            warn!("Removing unreadable background record: {error}");
            let _ = fs::remove_file(path);
            None
        }
    }
}

async fn attach(state: &SupervisorState, record: ServerRecord) -> Result<(), String> {
    let mut guard = state.lock().await;
    guard
        .as_mut()
        .ok_or_else(|| "Backend supervisor is not initialized".to_owned())?
        .attach(record)
        .await
        .map(|_| ())
}

async fn start_embedded(state: &SupervisorState, port: u16) {
    let mut guard = state.lock().await;
    match guard.as_mut() {
        Some(supervisor) => {
            if let Err(error) = supervisor.start(port).await {
                error!("Could not start backend: {error}");
            }
        }
        None => error!("Backend supervisor state was unexpectedly empty"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_setting_with_nothing_running_runs_embedded_only() {
        assert_eq!(
            plan_launch(false, true, false, None),
            LaunchPlan::Embedded {
                stop_background: false
            }
        );
    }

    #[test]
    fn disabled_setting_stops_a_service_that_is_still_loaded() {
        assert_eq!(
            plan_launch(false, true, true, None),
            LaunchPlan::Embedded {
                stop_background: true
            }
        );
    }

    #[test]
    fn disabled_setting_stops_a_recorded_background_process() {
        assert_eq!(
            plan_launch(false, true, false, Some(&RecordStatus::Current)),
            LaunchPlan::Embedded {
                stop_background: true
            }
        );
    }

    #[test]
    fn enabled_setting_without_service_file_turns_the_setting_off() {
        assert_eq!(
            plan_launch(true, false, false, None),
            LaunchPlan::DisableSettingThenEmbedded {
                stop_background: false
            }
        );
    }

    #[test]
    fn missing_service_file_still_stops_anything_running() {
        assert_eq!(
            plan_launch(true, false, true, None),
            LaunchPlan::DisableSettingThenEmbedded {
                stop_background: true
            }
        );
    }

    #[test]
    fn current_background_backend_is_attached_not_restarted() {
        assert_eq!(
            plan_launch(true, true, true, Some(&RecordStatus::Current)),
            LaunchPlan::AttachBackground
        );
    }

    #[test]
    fn outdated_background_backend_is_replaced() {
        assert_eq!(
            plan_launch(
                true,
                true,
                true,
                Some(&RecordStatus::Outdated("0.1.3".to_owned()))
            ),
            LaunchPlan::ServeBackground
        );
    }

    #[test]
    fn unresponsive_background_backend_is_replaced() {
        assert_eq!(
            plan_launch(true, true, true, Some(&RecordStatus::Gone)),
            LaunchPlan::ServeBackground
        );
    }

    #[test]
    fn loaded_service_without_a_record_is_served_not_left_running() {
        assert_eq!(
            plan_launch(true, true, true, None),
            LaunchPlan::ServeBackground
        );
    }

    #[test]
    fn nothing_running_starts_the_service() {
        assert_eq!(
            plan_launch(true, true, false, None),
            LaunchPlan::ServeBackground
        );
    }

    #[test]
    fn pending_update_that_installed_is_completed() {
        assert_eq!(update_outcome("0.1.4", "0.1.4"), UpdateOutcome::Completed);
    }

    #[test]
    fn pending_update_that_did_not_install_is_reported() {
        assert_eq!(
            update_outcome("0.1.4", "0.1.3"),
            UpdateOutcome::NotCompleted {
                running: "0.1.3".to_owned()
            }
        );
    }
}
