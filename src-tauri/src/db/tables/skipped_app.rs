use crate::db;
use crate::db::tables::log::get_logs;
use crate::db::Error;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};

#[derive(Debug, Serialize, FromRow, Deserialize, Clone)]
pub struct SkippedApp {
    pub id: i32,
    pub regex: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct NewSkippedApp {
    pub regex: String,
}

const DEFAULT_SKIPPED_APPS: [&str; 7] = [
    "^$",
    "^Windows Default Lock Screen$",
    "^Task View$",
    "^Search$",
    "^Task Switching$",
    "^System tray overflow window\\.$",
    "^Program Manager$",
];

pub(crate) fn is_default_skipped_app(pattern: &str) -> bool {
    DEFAULT_SKIPPED_APPS.contains(&pattern)
}

pub async fn create_table(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS skipped_apps (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            regex TEXT NOT NULL UNIQUE
        );",
    )
    .execute(pool)
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn get_skipped_apps() -> Result<Vec<SkippedApp>, Error> {
    let pool = db::get_pool().await?;
    let apps = sqlx::query_as!(
        SkippedApp,
        r#"SELECT id as "id!: i32", regex FROM skipped_apps ORDER BY regex"#
    )
    .fetch_all(&pool)
    .await?;
    Ok(apps)
}

#[tauri::command]
pub async fn count_matching_logs(regex_pattern: String) -> Result<i64, Error> {
    let mut perf = crate::perf::Perf::new("count_matching_logs");
    let compiled_regex = Regex::new(&regex_pattern)?;
    let logs = get_logs().await?;
    perf.stage("get_logs");
    perf.note("all_logs", logs.len());
    let count = logs
        .iter()
        .filter(|log| compiled_regex.is_match(&log.app))
        .count();
    perf.stage("regex_scan");
    perf.note("matched", count);
    perf.done();
    Ok(count as i64)
}

#[tauri::command]
pub async fn insert_skipped_app_and_delete_logs(new_app: NewSkippedApp) -> Result<i64, Error> {
    let mut perf = crate::perf::Perf::new("insert_skipped_app_and_delete_logs");
    let compiled_regex = Regex::new(&new_app.regex)?;
    let pool = db::get_pool().await?;
    let logs = get_logs().await?;
    perf.stage("get_logs");
    perf.note("all_logs", logs.len());
    let matching: Vec<(i64, String)> = logs
        .iter()
        .filter(|log| compiled_regex.is_match(&log.app))
        .filter_map(|log| {
            log.device_uuid
                .as_ref()
                .map(|uuid| (log.id, uuid.clone()))
        })
        .collect();
    perf.stage("regex_scan");
    perf.note("matched", matching.len());

    let mut tx = (&pool).begin().await?;
    for (log_id, uuid) in matching {
        sqlx::query!(
            "UPDATE logs SET is_deleted = 1 WHERE id = ?1 AND device_uuid = ?2 AND is_deleted = 0",
            log_id,
            uuid
        )
        .execute(&mut *tx)
        .await?;
    }
    perf.stage("updates");
    let result = sqlx::query!("INSERT INTO skipped_apps (regex) VALUES (?1)", new_app.regex)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    perf.stage("insert_commit");
    crate::rules_sync::mark_local_rules_edited(&pool).await?;
    perf.done();
    let id = result.last_insert_rowid();

    Ok(id)
}

#[tauri::command]
pub async fn update_skipped_app_by_id(skipped_app: SkippedApp) -> Result<(), Error> {
    Regex::new(&skipped_app.regex)?;
    let pool = db::get_pool().await?;
    sqlx::query!(
        "UPDATE skipped_apps SET regex = ?1 WHERE id = ?2",
        skipped_app.regex,
        skipped_app.id
    )
    .execute(&pool)
    .await?;
    crate::rules_sync::mark_local_rules_edited(&pool).await?;
    Ok(())
}

#[tauri::command]
pub async fn delete_skipped_app_by_id(id: i32) -> Result<(), Error> {
    let pool = db::get_pool().await?;
    sqlx::query!("DELETE FROM skipped_apps WHERE id = ?1", id)
        .execute(&pool)
        .await?;
    crate::rules_sync::mark_local_rules_edited(&pool).await?;
    Ok(())
}

pub async fn is_skipped_app(app_name: &str) -> Result<bool, Error> {
    let pool = db::get_pool().await?;
    let skipped_apps = sqlx::query_as!(
        SkippedApp,
        r#"SELECT id as "id!: i32", regex FROM skipped_apps"#
    )
        .fetch_all(&pool)
        .await?;

    for skipped in skipped_apps {
        if let Ok(regex) = Regex::new(&skipped.regex) {
            if regex.is_match(app_name) {
                return Ok(true);
            }
        }
    }

    Ok(false)
}

#[tauri::command]
pub async fn restore_default_skipped_apps() -> Result<(), Error> {
    let pool = db::get_pool().await?;
    let mut tx = pool.begin().await?;
    for regex_pattern in DEFAULT_SKIPPED_APPS.iter() {
        sqlx::query!("INSERT OR IGNORE INTO skipped_apps (regex) VALUES (?1)", *regex_pattern)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    crate::rules_sync::mark_local_rules_edited(&pool).await?;

    Ok(())
}
