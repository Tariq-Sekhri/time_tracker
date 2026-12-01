#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod media;
#[cfg(target_os = "windows")]
mod segments;
#[cfg(target_os = "windows")]
pub(crate) mod windows;
#[cfg(target_os = "windows")]
mod windows_media;

use crate::db::tables::log::PENDING_LOCAL_DEVICE_UUID;
#[cfg(not(target_os = "windows"))]
use crate::db::tables::log::{self, increase_duration, NewLog};
use crate::db::tables::skipped_app;
use crate::db::Error;

#[cfg(target_os = "linux")]
use crate::core::linux::get_foreground_app;
#[cfg(target_os = "macos")]
use crate::core::macos::get_foreground_app;
use crate::db::tables::device::get_local_device_uuid;
use crate::logger::Log;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

#[cfg(debug_assertions)]
pub static IS_SUSPENDED: AtomicBool = AtomicBool::new(true);

#[cfg(not(debug_assertions))]
pub static IS_SUSPENDED: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn get_tracking_status() -> bool {
    !cfg!(debug_assertions) && !crate::sync::is_consumer() && !IS_SUSPENDED.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn set_tracking_status(is_tracking: bool) {
    Log::info(format!("Tracking status requested enabled={is_tracking}"));
    #[cfg(debug_assertions)]
    {
        let _ = is_tracking;
    }
    #[cfg(not(debug_assertions))]
    IS_SUSPENDED.store(!is_tracking, Ordering::Relaxed);
}
fn sanitize_app_name(name: &str) -> String {
    name.chars()
        .filter(|c| {
            !matches!(
                *c,
                // Zero-width and invisible formatting characters
                '\u{FEFF}' | // Zero Width No-Break Space (BOM)
                    '\u{200B}' | // Zero Width Space
                    '\u{200C}' | // Zero Width Non-Joiner
                    '\u{200D}' | // Zero Width Joiner
                    '\u{200E}' | // Left-to-Right Mark
                    '\u{200F}' | // Right-to-Left Mark
                    '\u{2005}' | // Four-Per-Em Space
                    '\u{2000}' | // En Quad
                    '\u{2001}' | // Em Quad
                    '\u{2002}' | // En Space
                    '\u{2003}' | // Em Space
                    '\u{2004}' | // Three-Per-Em Space
                    '\u{2006}' | // Six-Per-Em Space
                    '\u{2007}' | // Figure Space
                    '\u{2008}' | // Punctuation Space
                    '\u{2009}' | // Thin Space
                    '\u{200A}' | // Hair Space
                    '\u{2028}' | // Line Separator
                    '\u{2029}' | // Paragraph Separator
                    '\u{202A}' | // Left-to-Right Embedding
                    '\u{202B}' | // Right-to-Left Embedding
                    '\u{202C}' | // Pop Directional Formatting
                    '\u{202D}' | // Left-to-Right Override
                    '\u{202E}' | // Right-to-Left Override
                    '\u{2060}' | // Word Joiner
                    '\u{2061}' | // Function Application
                    '\u{2062}' | // Invisible Times
                    '\u{2063}' | // Invisible Separator
                    '\u{2064}' | // Invisible Plus
                    '\u{180E}' // Mongolian Vowel Separator
            ) && !matches!(*c, '\u{FE00}'..='\u{FE0F}') // Variation Selectors
        })
        .collect::<String>()
        .trim()
        .to_string()
}

#[cfg(not(target_os = "windows"))]
async fn generate_log() -> Result<NewLog, Error> {
    let sanitized_app = sanitize_app_name(&get_foreground_app()?);
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() as i64;
    let device_uuid = Some(log_device_uuid(get_local_device_uuid().await?));
    Ok(NewLog {
        app: sanitized_app,
        device_uuid,
        timestamp: now,
    })
}

fn log_device_uuid(local_device_uuid: Option<String>) -> String {
    local_device_uuid.unwrap_or_else(|| PENDING_LOCAL_DEVICE_UUID.to_string())
}

fn database_busy(error: &sqlx::Error) -> bool {
    match error {
        sqlx::Error::Database(error) => error
            .code()
            .and_then(|code| code.parse::<i32>().ok())
            // SQLite extended result codes retain the primary code in the low byte.
            .is_some_and(|code| code & 0xff == 5),
        _ => false,
    }
}

#[derive(Default)]
struct DatabaseContention {
    started: Option<Instant>,
    reported: Option<Instant>,
}

impl DatabaseContention {
    fn waiting(&mut self) {
        self.started.get_or_insert_with(Instant::now);
        if self
            .reported
            .is_none_or(|at| at.elapsed() >= Duration::from_secs(30))
        {
            Log::warn("Tracking database is busy; retrying automatically. Samples during the interruption may be missing.");
            self.reported = Some(Instant::now());
        }
    }

    fn recovered(&mut self) {
        if let Some(started) = self.started.take() {
            Log::info(format!(
                "Tracking database available again after {:.1}s",
                started.elapsed().as_secs_f64()
            ));
        }
        self.reported = None;
    }
}

pub async fn supervisor(app: AppHandle) {
    if cfg!(debug_assertions) {
        Log::info("Activity tracking disabled in dev mode");
        return;
    }
    Log::info(format!(
        "Tracking supervisor started on {}",
        std::env::consts::OS
    ));
    tokio::time::sleep(Duration::from_secs(10)).await;
    let mut last_error: Option<(String, Instant)> = None;
    let mut contention = DatabaseContention::default();
    loop {
        if let Err(e) = background_process(&mut contention).await {
            if e.0.downcast_ref::<sqlx::Error>().is_some_and(database_busy) {
                contention.waiting();
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
            let message = e.to_string();
            // Persist every failure; only the GUI notification is throttled.
            Log::error(format!("Tracking failed: {message}"));
            let should_report = last_error
                .as_ref()
                .map(|(previous, reported_at)| {
                    previous != &message || reported_at.elapsed() >= Duration::from_secs(30)
                })
                .unwrap_or(true);

            if !should_report {
                continue;
            }

            let user_message = format!(
                "{message}\n\nDiagnostic log: {}",
                crate::logger::current_path().display()
            );
            let _ = crate::logger::Log::result(
                "Native emit",
                app.emit("tracking-error", &user_message),
            );
            let _ =
                crate::logger::Log::result("Native emit", app.emit("BackgroundProcessError", &e));
            last_error = Some((message, Instant::now()));
        }
    }
}

#[cfg(not(target_os = "windows"))]
async fn background_process(contention: &mut DatabaseContention) -> Result<(), Error> {
    let mut last_log_id: i64 = -1;
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;

        if !get_tracking_status() {
            continue;
        }
        let new_log = generate_log().await?;

        if skipped_app::is_skipped_app(&new_log.app).await? {
            // Skip this app, it matches a skipped regex pattern
            continue;
        }

        if last_log_id == -1 {
            let is_pending_device =
                new_log.device_uuid.as_deref() == Some(PENDING_LOCAL_DEVICE_UUID);
            last_log_id = log::insert_log(new_log).await?;
            Log::debug(format!(
                "Tracking segment created id={last_log_id}{}",
                if is_pending_device {
                    " using pending local device identity"
                } else {
                    ""
                }
            ));
        } else {
            let last_log = log::get_log_by_id(last_log_id).await?;
            if last_log.app == new_log.app {
                increase_duration(last_log.id).await?;
            } else {
                last_log_id = log::insert_log(new_log).await?;
                Log::debug(format!("Tracking segment created id={last_log_id}"));
            }
        }
        contention.recovered();
    }
}

#[cfg(target_os = "windows")]
async fn background_process(contention: &mut DatabaseContention) -> Result<(), Error> {
    let mut collector = windows_media::Collector::default();
    let mut selector = media::Selector::default();
    let mut segments = segments::Segments::default();
    // Clear markers left by a previous process before sync can treat them as unfinished forever.
    segments.clear(&crate::db::get_pool().await?).await?;
    let mut last_media_error: Option<(String, Instant)> = None;
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if !get_tracking_status() {
            segments.clear(&crate::db::get_pool().await?).await?;
            selector.clear();
            continue;
        }
        let mut foreground = windows::get_foreground_snapshot()?;
        let (returned_collector, snapshot) = tokio::task::spawn_blocking(move || {
            let snapshot = collector.collect();
            (collector, snapshot)
        })
        .await
        .map_err(|error| anyhow::anyhow!("Windows media worker failed: {error}"))?;
        collector = returned_collector;
        // A pause requested while Windows was answering must prevent every subsequent write.
        if !get_tracking_status() {
            segments.clear(&crate::db::get_pool().await?).await?;
            selector.clear();
            continue;
        }
        let (mut sessions, errors) = match snapshot {
            Ok(snapshot) => (snapshot.sessions, snapshot.errors),
            Err(error) => (Vec::new(), vec![error.to_string()]),
        };
        if errors.is_empty() {
            last_media_error = None;
        } else {
            let message = errors.join("; ");
            if last_media_error
                .as_ref()
                .map(|(previous, at)| {
                    previous != &message || at.elapsed() >= Duration::from_secs(30)
                })
                .unwrap_or(true)
            {
                Log::error(format!(
                    "Windows media sampling failed; foreground tracking continues: {message}"
                ));
                last_media_error = Some((message, Instant::now()));
            }
        }
        foreground.name = sanitize_app_name(&foreground.name);
        foreground.title = sanitize_app_name(&foreground.title);
        for session in &mut sessions {
            session.title = sanitize_app_name(&session.title);
            session.artist = sanitize_app_name(&session.artist);
            session.app_name = sanitize_app_name(&session.app_name);
        }
        let mut activities = Vec::new();
        for activity in selector.select(&foreground, &sessions) {
            if !skipped_app::is_skipped_app(&activity.name).await? {
                activities.push(activity);
            }
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() as i64;
        let device = log_device_uuid(get_local_device_uuid().await?);
        match segments
            .record(&crate::db::get_pool().await?, &device, now, &activities)
            .await
        {
            Ok(()) => contention.recovered(),
            Err(error) if database_busy(&error) => {
                // record rolls back without changing its in-memory segment state.
                // Keep that state and take a fresh sample on the next tick. Do not
                // attribute a long unobserved gap to the previous application.
                contention.waiting();
            }
            Err(error) => return Err(error.into()),
        }
    }
}

#[cfg(test)]
mod core_tests {
    use super::{log_device_uuid, sanitize_app_name};
    use crate::db::tables::log::PENDING_LOCAL_DEVICE_UUID;

    #[test]
    fn test_sanitize_app_name() {
        let input = "  Visual\u{200B} Studio\u{FEFF} Code  ";
        let expected = "Visual Studio Code";

        assert_eq!(sanitize_app_name(input), expected);
    }

    #[test]
    fn uses_pending_identity_before_sync_registration() {
        assert_eq!(log_device_uuid(None), PENDING_LOCAL_DEVICE_UUID);
        assert_eq!(
            log_device_uuid(Some("device-uuid".to_string())),
            "device-uuid"
        );
    }
}
