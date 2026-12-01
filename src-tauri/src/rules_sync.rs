use crate::db;
use crate::db::tables::app_metadata_kv::{metadata_get, metadata_set};
use crate::db::tables::cat_regex::{is_default_seed_rule, reconcile_default_seed_markers};
use crate::db::tables::manual_project::PATH_SEPARATOR;
use crate::db::tables::skipped_app::is_default_skipped_app;
use crate::db::Error;
use crate::sync::{require_authenticated_success, sync_http_client, sync_server_url};
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};
use std::collections::{HashMap, HashSet};

pub const META_SYNC_LEVEL: &str = "sync_level";
const STATE_KEY: &str = "rules_sync_v1";
const EDIT_ID_KEY: &str = "rules_edit_id";
const FALLBACK_CATEGORY: &str = "Miscellaneous";

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncLevel {
    #[default]
    Standard,
    Full,
}

impl SyncLevel {
    fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Full => "full",
        }
    }

    fn from_str(raw: Option<&str>) -> Self {
        match raw {
            Some("full") => Self::Full,
            _ => Self::Standard,
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SyncedCategory {
    pub name: String,
    #[serde(default)]
    pub parent_name: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub priority: i32,
    #[serde(default = "default_true")]
    pub regex_enabled: bool,
    #[serde(default = "default_true")]
    pub is_visible: bool,
    #[serde(default = "default_true")]
    pub in_stats: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SyncedCategoryRule {
    pub category_name: String,
    #[serde(default)]
    pub parent_name: Option<String>,
    pub regex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SyncedManualRule {
    pub category_path: String,
    pub regex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SyncedAppGroup {
    pub name: String,
    pub regex: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SyncedSettings {
    pub day_start_hour: i32,
    pub min_log_duration: i32,
    pub max_attach_distance: i32,
    pub lookahead_window: i32,
    pub min_timeblock_duration: i32,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct RulesPayload {
    #[serde(default)]
    pub categories: Vec<SyncedCategory>,
    #[serde(default)]
    pub category_rules: Vec<SyncedCategoryRule>,
    #[serde(default)]
    pub manual_rules: Vec<SyncedManualRule>,
    #[serde(default)]
    pub app_groups: Vec<SyncedAppGroup>,
    #[serde(default)]
    pub skipped_apps: Vec<String>,
    #[serde(default)]
    pub settings: Option<SyncedSettings>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct SyncState {
    server: String,
    revision: i64,
    payload_json: String,
    operation_id: String,
    #[serde(default)]
    pending_json: String,
    #[serde(default)]
    pending_local_json: String,
    #[serde(default)]
    server_payload: Option<RulesPayload>,
}

fn apply_local_rows<T: Clone + PartialEq, K: Eq + std::hash::Hash>(
    base: &[T],
    local: &[T],
    remote: &[T],
    key: impl Fn(&T) -> K,
) -> Vec<T> {
    if local == base {
        return remote.to_vec();
    }
    let base_by_key: HashMap<_, _> = base.iter().map(|row| (key(row), row)).collect();
    let local_by_key: HashMap<_, _> = local.iter().map(|row| (key(row), row)).collect();
    let remote_by_key: HashMap<_, _> = remote.iter().map(|row| (key(row), row)).collect();
    let mut result = Vec::new();
    for row in local {
        let id = key(row);
        if base_by_key.get(&id).copied() != Some(row) {
            result.push(row.clone());
        } else if let Some(remote_row) = remote_by_key.get(&id) {
            result.push((**remote_row).clone());
        }
    }
    result.extend(
        remote
            .iter()
            .filter(|row| {
                let id = key(row);
                !base_by_key.contains_key(&id) && !local_by_key.contains_key(&id)
            })
            .cloned(),
    );
    result
}

fn apply_local_delta(
    base: &RulesPayload,
    local: &RulesPayload,
    remote: &RulesPayload,
) -> RulesPayload {
    let settings = match (&base.settings, &local.settings, &remote.settings) {
        (Some(base), Some(local), Some(remote)) => {
            let pick = |base, local, remote| if local == base { remote } else { local };
            Some(SyncedSettings {
                day_start_hour: pick(
                    base.day_start_hour,
                    local.day_start_hour,
                    remote.day_start_hour,
                ),
                min_log_duration: pick(
                    base.min_log_duration,
                    local.min_log_duration,
                    remote.min_log_duration,
                ),
                max_attach_distance: pick(
                    base.max_attach_distance,
                    local.max_attach_distance,
                    remote.max_attach_distance,
                ),
                lookahead_window: pick(
                    base.lookahead_window,
                    local.lookahead_window,
                    remote.lookahead_window,
                ),
                min_timeblock_duration: pick(
                    base.min_timeblock_duration,
                    local.min_timeblock_duration,
                    remote.min_timeblock_duration,
                ),
            })
        }
        _ if local.settings == base.settings => remote.settings.clone(),
        _ => local.settings.clone(),
    };
    RulesPayload {
        categories: apply_local_rows(
            &base.categories,
            &local.categories,
            &remote.categories,
            |row| (row.parent_name.clone(), row.name.clone()),
        ),
        category_rules: apply_local_rows(
            &base.category_rules,
            &local.category_rules,
            &remote.category_rules,
            |row| {
                (
                    row.parent_name.clone(),
                    row.category_name.clone(),
                    row.regex.clone(),
                )
            },
        ),
        manual_rules: apply_local_rows(
            &base.manual_rules,
            &local.manual_rules,
            &remote.manual_rules,
            |row| (row.category_path.clone(), row.regex.clone()),
        ),
        app_groups: apply_local_rows(
            &base.app_groups,
            &local.app_groups,
            &remote.app_groups,
            |row| row.regex.clone(),
        ),
        skipped_apps: apply_local_rows(
            &base.skipped_apps,
            &local.skipped_apps,
            &remote.skipped_apps,
            String::clone,
        ),
        settings,
    }
}

#[derive(Deserialize)]
struct Snapshot {
    revision: i64,
    payload: RulesPayload,
}

fn normalize_opt_trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

impl RulesPayload {
    pub fn normalize(&mut self) {
        let mut seen_cats = HashSet::new();
        let mut cleaned_cats = Vec::with_capacity(self.categories.len());
        for mut cat in std::mem::take(&mut self.categories) {
            cat.name = cat.name.trim().to_owned();
            cat.parent_name = normalize_opt_trimmed(cat.parent_name.as_deref());
            cat.color = normalize_opt_trimmed(cat.color.as_deref()).map(|c| c.to_ascii_lowercase());
            if cat.name.is_empty() || (cat.name == FALLBACK_CATEGORY && cat.parent_name.is_some()) {
                continue;
            }
            if cat.name == FALLBACK_CATEGORY && cat.parent_name.is_none() {
                cat.priority = 0;
            }
            if seen_cats.insert((cat.parent_name.clone(), cat.name.clone())) {
                cleaned_cats.push(cat);
            }
        }
        if !cleaned_cats.is_empty()
            && !cleaned_cats
                .iter()
                .any(|c| c.parent_name.is_none() && c.name == FALLBACK_CATEGORY)
        {
            cleaned_cats.push(SyncedCategory {
                name: FALLBACK_CATEGORY.to_owned(),
                parent_name: None,
                color: Some("#9c9c9c".to_owned()),
                priority: 0,
                regex_enabled: true,
                is_visible: true,
                in_stats: true,
            });
        }
        let top_level: HashSet<String> = cleaned_cats
            .iter()
            .filter(|c| c.parent_name.is_none())
            .map(|c| c.name.clone())
            .collect();
        cleaned_cats.retain(|c| {
            c.parent_name
                .as_ref()
                .is_none_or(|parent| top_level.contains(parent))
        });
        cleaned_cats.sort_by(|a, b| {
            (
                a.parent_name.is_some(),
                a.parent_name.as_deref().unwrap_or(""),
                a.name.as_str(),
            )
                .cmp(&(
                    b.parent_name.is_some(),
                    b.parent_name.as_deref().unwrap_or(""),
                    b.name.as_str(),
                ))
        });
        let valid_cats: HashSet<(Option<String>, String)> = cleaned_cats
            .iter()
            .map(|c| (c.parent_name.clone(), c.name.clone()))
            .collect();
        self.categories = cleaned_cats;

        let mut seen_rules = HashSet::new();
        let mut cleaned_rules = Vec::with_capacity(self.category_rules.len());
        for mut rule in std::mem::take(&mut self.category_rules) {
            rule.category_name = rule.category_name.trim().to_owned();
            rule.parent_name = normalize_opt_trimmed(rule.parent_name.as_deref());
            // Intentionally preserve regex whitespace (e.g. " - PDF").
            if rule.regex.trim().is_empty() {
                continue;
            }
            let key = (
                rule.parent_name.clone(),
                rule.category_name.clone(),
                rule.regex.clone(),
            );
            if valid_cats.contains(&(rule.parent_name.clone(), rule.category_name.clone()))
                && seen_rules.insert(key)
            {
                cleaned_rules.push(rule);
            }
        }
        if !self.categories.is_empty()
            && !cleaned_rules.iter().any(|r| {
                r.parent_name.is_none() && r.category_name == FALLBACK_CATEGORY && r.regex == ".*"
            })
        {
            cleaned_rules.push(SyncedCategoryRule {
                category_name: FALLBACK_CATEGORY.to_owned(),
                parent_name: None,
                regex: ".*".to_owned(),
            });
        }
        self.category_rules = cleaned_rules;

        let mut seen_manual = HashSet::new();
        let mut cleaned_manual = Vec::with_capacity(self.manual_rules.len());
        for mut rule in std::mem::take(&mut self.manual_rules) {
            rule.category_path = rule.category_path.trim().to_owned();
            if rule.category_path.is_empty() || rule.regex.trim().is_empty() {
                continue;
            }
            if seen_manual.insert((rule.category_path.clone(), rule.regex.clone())) {
                cleaned_manual.push(rule);
            }
        }
        self.manual_rules = cleaned_manual;

        let mut seen_groups = HashSet::new();
        let mut cleaned_groups = Vec::with_capacity(self.app_groups.len());
        for mut group in std::mem::take(&mut self.app_groups) {
            group.name = group.name.trim().to_owned();
            if group.name.is_empty() || group.regex.trim().is_empty() {
                continue;
            }
            if seen_groups.insert(group.regex.clone()) {
                cleaned_groups.push(group);
            }
        }
        self.app_groups = cleaned_groups;

        let mut seen_skipped = HashSet::new();
        let mut cleaned_skipped = Vec::with_capacity(self.skipped_apps.len());
        for pattern in std::mem::take(&mut self.skipped_apps) {
            if pattern.trim().is_empty() {
                continue;
            }
            if seen_skipped.insert(pattern.clone()) {
                cleaned_skipped.push(pattern);
            }
        }
        cleaned_skipped.sort();
        self.skipped_apps = cleaned_skipped;

        if let Some(settings) = &mut self.settings {
            settings.day_start_hour = settings.day_start_hour.clamp(0, 23);
            settings.min_log_duration = settings.min_log_duration.clamp(1, 86_400);
            settings.max_attach_distance = settings.max_attach_distance.clamp(0, 86_400);
            settings.lookahead_window = settings.lookahead_window.clamp(0, 86_400);
            settings.min_timeblock_duration = settings.min_timeblock_duration.clamp(1, 86_400);
        }
    }
}

#[tauri::command]
pub async fn get_sync_level() -> Result<SyncLevel, Error> {
    let pool = db::get_pool().await?;
    let raw = metadata_get(&pool, META_SYNC_LEVEL).await?;
    Ok(SyncLevel::from_str(raw.as_deref()))
}

#[tauri::command]
pub async fn set_sync_level(level: SyncLevel) -> Result<SyncLevel, Error> {
    let pool = db::get_pool().await?;
    metadata_set(&pool, META_SYNC_LEVEL, level.as_str()).await?;
    if level == SyncLevel::Full {
        crate::sync::request_sync_countdown_reset();
    }
    Ok(level)
}

pub(crate) async fn mark_local_rules_edited(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT OR REPLACE INTO app_metadata (key, value) VALUES (?1, ?2)")
        .bind(EDIT_ID_KEY)
        .bind(uuid::Uuid::new_v4().to_string())
        .execute(pool)
        .await?;
    Ok(())
}

pub(crate) async fn mark_local_rules_edited_tx(
    tx: &mut SqliteConnection,
) -> Result<(), sqlx::Error> {
    meta_set_tx(tx, EDIT_ID_KEY, &uuid::Uuid::new_v4().to_string()).await
}

pub(crate) async fn clear_sync_state(tx: &mut SqliteConnection) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM app_metadata WHERE key = ?1")
        .bind(STATE_KEY)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

async fn meta_get_tx(tx: &mut SqliteConnection, key: &str) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar::<_, String>("SELECT value FROM app_metadata WHERE key = ?1")
        .bind(key)
        .fetch_optional(&mut *tx)
        .await
}

async fn meta_set_tx(tx: &mut SqliteConnection, key: &str, value: &str) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT OR REPLACE INTO app_metadata (key, value) VALUES (?1, ?2)")
        .bind(key)
        .bind(value)
        .execute(&mut *tx)
        .await?;
    Ok(())
}

fn is_factory_default_category_name(name: &str) -> bool {
    matches!(
        name,
        "Miscellaneous"
            | "Hidden"
            | "Browsing"
            | "Music"
            | "Reading"
            | "Learning"
            | "Coding"
            | "Gaming"
            | "Watching"
            | "Social"
    )
}

fn is_factory_default_payload(payload: &RulesPayload) -> bool {
    payload.app_groups.is_empty()
        && payload.manual_rules.is_empty()
        && payload
            .skipped_apps
            .iter()
            .all(|s| is_default_skipped_app(s))
        && payload
            .categories
            .iter()
            .all(|cat| cat.parent_name.is_none() && is_factory_default_category_name(&cat.name))
        && payload.category_rules.iter().all(|rule| {
            rule.parent_name.is_none()
                && ((rule.category_name == FALLBACK_CATEGORY && rule.regex == ".*")
                    || is_default_seed_rule(&rule.category_name, &rule.regex))
        })
}

async fn read_local_payload(tx: &mut SqliteConnection) -> Result<RulesPayload, Error> {
    let cat_rows: Vec<(i32, String, i32, Option<String>, bool, bool, bool, Option<i32>)> =
        sqlx::query_as(
            "SELECT id, name, COALESCE(priority, 0), color, regex_enabled, is_visible, in_stats, parent_id
             FROM category",
        )
        .fetch_all(&mut *tx)
        .await?;

    let mut cat_meta_by_id: HashMap<i32, (String, Option<String>)> = HashMap::new();
    let mut cat_name_by_id: HashMap<i32, String> = HashMap::new();
    for (id, name, _, _, _, _, _, parent_id) in &cat_rows {
        if parent_id.is_none() {
            cat_name_by_id.insert(*id, name.clone());
        }
    }
    let mut categories = Vec::with_capacity(cat_rows.len());
    for (id, name, priority, color, regex_enabled, is_visible, in_stats, parent_id) in cat_rows {
        let parent_name = parent_id.and_then(|pid| cat_name_by_id.get(&pid).cloned());
        if parent_id.is_some() && parent_name.is_none() {
            continue;
        }
        cat_meta_by_id.insert(id, (name.clone(), parent_name.clone()));
        categories.push(SyncedCategory {
            name,
            parent_name,
            color,
            priority,
            regex_enabled,
            is_visible,
            in_stats,
        });
    }

    let raw_rules: Vec<(Option<i32>, Option<i64>, String)> =
        sqlx::query_as("SELECT cat_id, manual_project_id, regex FROM category_regex ORDER BY id")
            .fetch_all(&mut *tx)
            .await?;

    let manual_rows: Vec<(i64, String, Option<i64>)> =
        sqlx::query_as("SELECT id, name, parent_id FROM manual_projects")
            .fetch_all(&mut *tx)
            .await?;
    let mut manual_name_by_id: HashMap<i64, (String, Option<i64>)> = HashMap::new();
    for (id, name, parent_id) in &manual_rows {
        manual_name_by_id.insert(*id, (name.clone(), *parent_id));
    }
    let mut manual_path_by_id: HashMap<i64, String> = HashMap::new();
    for (id, name, parent_id) in manual_rows {
        let path = match parent_id.and_then(|pid| manual_name_by_id.get(&pid)) {
            Some((parent_name, _)) => format!("{parent_name}{PATH_SEPARATOR}{name}"),
            None => name,
        };
        manual_path_by_id.insert(id, path);
    }

    let mut category_rules = Vec::new();
    let mut manual_rules = Vec::new();
    for (cat_id, manual_project_id, regex) in raw_rules {
        if let Some(cid) = cat_id {
            if let Some((cat_name, parent_name)) = cat_meta_by_id.get(&cid) {
                category_rules.push(SyncedCategoryRule {
                    category_name: cat_name.clone(),
                    parent_name: parent_name.clone(),
                    regex,
                });
            }
        } else if let Some(pid) = manual_project_id {
            if let Some(path) = manual_path_by_id.get(&pid) {
                manual_rules.push(SyncedManualRule {
                    category_path: path.clone(),
                    regex,
                });
            }
        }
    }

    let group_rows: Vec<(String, String)> =
        sqlx::query_as("SELECT name, regex FROM app_groups ORDER BY id")
            .fetch_all(&mut *tx)
            .await?;
    let app_groups = group_rows
        .into_iter()
        .map(|(name, regex)| SyncedAppGroup { name, regex })
        .collect();

    let skipped_apps: Vec<String> = sqlx::query_scalar("SELECT regex FROM skipped_apps")
        .fetch_all(&mut *tx)
        .await?;

    let setting_rows: Vec<(String, i32)> = sqlx::query_as(
        "SELECT key, val FROM settings
         WHERE key IN ('calendarStartHour', 'minLogDuration', 'maxAttachDistance', 'lookaheadWindow', 'minDuration')",
    )
    .fetch_all(&mut *tx)
    .await?;
    let settings = if setting_rows.is_empty() {
        None
    } else {
        let map: HashMap<String, i32> = setting_rows.into_iter().collect();
        Some(SyncedSettings {
            day_start_hour: *map.get("calendarStartHour").unwrap_or(&5),
            min_log_duration: *map.get("minLogDuration").unwrap_or(&1),
            max_attach_distance: *map.get("maxAttachDistance").unwrap_or(&400),
            lookahead_window: *map.get("lookaheadWindow").unwrap_or(&500),
            min_timeblock_duration: *map.get("minDuration").unwrap_or(&300),
        })
    };

    let mut payload = RulesPayload {
        categories,
        category_rules,
        manual_rules,
        app_groups,
        skipped_apps,
        settings,
    };
    payload.normalize();
    Ok(payload)
}

async fn apply_remote_payload(
    tx: &mut SqliteConnection,
    raw_payload: &RulesPayload,
) -> Result<(), Error> {
    let mut payload = raw_payload.clone();
    payload.normalize();
    let patterns = payload
        .category_rules
        .iter()
        .map(|rule| rule.regex.as_str())
        .chain(payload.manual_rules.iter().map(|rule| rule.regex.as_str()))
        .chain(payload.app_groups.iter().map(|group| group.regex.as_str()))
        .chain(payload.skipped_apps.iter().map(String::as_str));
    if patterns
        .into_iter()
        .any(|pattern| regex::Regex::new(pattern).is_err())
    {
        return Err(anyhow::anyhow!(
            "The server sent an app rule that this desktop version cannot use"
        )
        .into());
    }

    if !payload.categories.is_empty() {
        let existing_cats: Vec<(i32, String, Option<i32>)> =
            sqlx::query_as("SELECT id, name, parent_id FROM category")
                .fetch_all(&mut *tx)
                .await?;
        let top_name_by_id: HashMap<i32, String> = existing_cats
            .iter()
            .filter(|(_, _, parent_id)| parent_id.is_none())
            .map(|(id, name, _)| (*id, name.clone()))
            .collect();

        let target_keys: HashSet<(Option<String>, String)> = payload
            .categories
            .iter()
            .map(|c| (c.parent_name.clone(), c.name.clone()))
            .collect();

        for (id, name, parent_id) in &existing_cats {
            let parent_name = parent_id.and_then(|pid| top_name_by_id.get(&pid).cloned());
            let keep = !(parent_id.is_some() && parent_name.is_none())
                && target_keys.contains(&(parent_name.clone(), name.clone()));
            let is_misc = parent_id.is_none() && name == FALLBACK_CATEGORY;
            if !keep && !is_misc {
                sqlx::query("DELETE FROM category WHERE id = ?1")
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
            }
        }

        let mut remaining_existing: HashMap<(Option<i32>, String), i32> =
            sqlx::query_as::<_, (i32, String, Option<i32>)>(
                "SELECT id, name, parent_id FROM category",
            )
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(|(id, name, parent_id)| ((parent_id, name), id))
            .collect();

        let mut resolved_ids: HashMap<(Option<String>, String), i32> = HashMap::new();

        for cat in payload
            .categories
            .iter()
            .filter(|c| c.parent_name.is_none())
        {
            let priority = if cat.name == FALLBACK_CATEGORY {
                0
            } else {
                cat.priority
            };
            let id = if let Some(&existing_id) = remaining_existing.get(&(None, cat.name.clone())) {
                sqlx::query(
                    "UPDATE category
                     SET priority = ?1, color = ?2, regex_enabled = ?3, is_visible = ?4, in_stats = ?5, parent_id = NULL
                     WHERE id = ?6",
                )
                .bind(priority)
                .bind(&cat.color)
                .bind(cat.regex_enabled)
                .bind(cat.is_visible)
                .bind(cat.in_stats)
                .bind(existing_id)
                .execute(&mut *tx)
                .await?;
                existing_id
            } else {
                let inserted = sqlx::query(
                    "INSERT INTO category (name, priority, color, regex_enabled, is_visible, in_stats, is_collapsed, parent_id)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, NULL)",
                )
                .bind(&cat.name)
                .bind(priority)
                .bind(&cat.color)
                .bind(cat.regex_enabled)
                .bind(cat.is_visible)
                .bind(cat.in_stats)
                .execute(&mut *tx)
                .await?
                .last_insert_rowid() as i32;
                remaining_existing.insert((None, cat.name.clone()), inserted);
                inserted
            };
            resolved_ids.insert((None, cat.name.clone()), id);
        }

        for cat in payload
            .categories
            .iter()
            .filter(|c| c.parent_name.is_some())
        {
            let Some(parent_name) = &cat.parent_name else {
                continue;
            };
            let Some(&parent_id) = resolved_ids.get(&(None, parent_name.clone())) else {
                continue;
            };
            let id = if let Some(&existing_id) =
                remaining_existing.get(&(Some(parent_id), cat.name.clone()))
            {
                sqlx::query(
                    "UPDATE category
                     SET priority = ?1, color = ?2, regex_enabled = ?3, is_visible = ?4, in_stats = ?5, parent_id = ?6
                     WHERE id = ?7",
                )
                .bind(cat.priority)
                .bind(&cat.color)
                .bind(cat.regex_enabled)
                .bind(cat.is_visible)
                .bind(cat.in_stats)
                .bind(parent_id)
                .bind(existing_id)
                .execute(&mut *tx)
                .await?;
                existing_id
            } else {
                sqlx::query(
                    "INSERT INTO category (name, priority, color, regex_enabled, is_visible, in_stats, is_collapsed, parent_id)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
                )
                .bind(&cat.name)
                .bind(cat.priority)
                .bind(&cat.color)
                .bind(cat.regex_enabled)
                .bind(cat.is_visible)
                .bind(cat.in_stats)
                .bind(parent_id)
                .execute(&mut *tx)
                .await?
                .last_insert_rowid() as i32
            };
            resolved_ids.insert((Some(parent_name.clone()), cat.name.clone()), id);
        }

        sqlx::query("DELETE FROM category_regex WHERE cat_id IS NOT NULL")
            .execute(&mut *tx)
            .await?;

        let mut applied_top_rules = Vec::new();
        for rule in &payload.category_rules {
            let Some(&cat_id) =
                resolved_ids.get(&(rule.parent_name.clone(), rule.category_name.clone()))
            else {
                continue;
            };
            sqlx::query(
                "INSERT INTO category_regex (cat_id, manual_project_id, regex) VALUES (?1, NULL, ?2)",
            )
            .bind(cat_id)
            .bind(&rule.regex)
            .execute(&mut *tx)
            .await?;
            if rule.parent_name.is_none() {
                applied_top_rules.push((rule.category_name.clone(), rule.regex.clone()));
            }
        }

        reconcile_default_seed_markers(&mut *tx, &applied_top_rules).await?;
    }

    // Reconcile manual rules matching local manual_projects paths (case-insensitively).
    let manual_rows: Vec<(i64, String, Option<i64>)> =
        sqlx::query_as("SELECT id, name, parent_id FROM manual_projects")
            .fetch_all(&mut *tx)
            .await?;
    let manual_by_id: HashMap<i64, (String, Option<i64>)> = manual_rows
        .iter()
        .map(|(id, name, parent_id)| (*id, (name.clone(), *parent_id)))
        .collect();
    let mut manual_id_by_path: HashMap<String, i64> = HashMap::new();
    for (id, name, parent_id) in manual_rows {
        let path = match parent_id.and_then(|pid| manual_by_id.get(&pid)) {
            Some((parent_name, _)) => format!("{parent_name}{PATH_SEPARATOR}{name}"),
            None => name,
        };
        manual_id_by_path.insert(path.trim().to_ascii_lowercase(), id);
    }
    sqlx::query("DELETE FROM category_regex WHERE manual_project_id IS NOT NULL")
        .execute(&mut *tx)
        .await?;
    for rule in &payload.manual_rules {
        if let Some(&project_id) =
            manual_id_by_path.get(&rule.category_path.trim().to_ascii_lowercase())
        {
            sqlx::query(
                "INSERT INTO category_regex (cat_id, manual_project_id, regex) VALUES (NULL, ?1, ?2)",
            )
            .bind(project_id)
            .bind(&rule.regex)
            .execute(&mut *tx)
            .await?;
        }
    }

    sqlx::query("DELETE FROM app_groups")
        .execute(&mut *tx)
        .await?;
    for group in &payload.app_groups {
        sqlx::query("INSERT OR IGNORE INTO app_groups (name, regex) VALUES (?1, ?2)")
            .bind(&group.name)
            .bind(&group.regex)
            .execute(&mut *tx)
            .await?;
    }

    sqlx::query("DELETE FROM skipped_apps")
        .execute(&mut *tx)
        .await?;
    for pattern in &payload.skipped_apps {
        sqlx::query("INSERT OR IGNORE INTO skipped_apps (regex) VALUES (?1)")
            .bind(pattern)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(settings) = &payload.settings {
        let entries = [
            ("calendarStartHour", settings.day_start_hour),
            ("minLogDuration", settings.min_log_duration),
            ("maxAttachDistance", settings.max_attach_distance),
            ("lookaheadWindow", settings.lookahead_window),
            ("minDuration", settings.min_timeblock_duration),
        ];
        for (key, raw_val) in entries {
            let bounds: Option<(Option<i32>, Option<i32>, bool)> =
                sqlx::query_as("SELECT min_val, max_val, is_locked FROM settings WHERE key = ?1")
                    .bind(key)
                    .fetch_optional(&mut *tx)
                    .await?;
            if let Some((min_val, max_val, false)) = bounds {
                let mut val = raw_val;
                if let Some(min) = min_val {
                    val = val.max(min);
                }
                if let Some(max) = max_val {
                    val = val.min(max);
                }
                sqlx::query("UPDATE settings SET val = ?2 WHERE key = ?1 AND is_locked = 0")
                    .bind(key)
                    .bind(val)
                    .execute(&mut *tx)
                    .await?;
            }
        }
    }

    Ok(())
}

pub async fn sync(device: &str, token: &str, server: &str) -> Result<bool, Error> {
    let pool = db::get_pool().await?;
    sync_with_pool(&pool, sync_http_client()?, Some(device), token, server).await
}

async fn rules_response(
    response: reqwest::Response,
    device: Option<&str>,
) -> Result<reqwest::Response, Error> {
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(anyhow::anyhow!("Full sync requires an updated Time Tracker server").into());
    }
    match device {
        Some(uuid) => require_authenticated_success(response, uuid).await,
        None => Ok(response.error_for_status()?),
    }
}

async fn upload_rules(
    pool: &SqlitePool,
    request: reqwest::RequestBuilder,
    device: Option<&str>,
    state: &SyncState,
) -> Result<Snapshot, Error> {
    let response = request.send().await?;
    if response.status() == reqwest::StatusCode::BAD_REQUEST {
        let reason = response.text().await?;
        if reason == "rules revision belongs to a different server" {
            let mut tx = pool.begin().await?;
            clear_sync_state(&mut tx).await?;
            tx.commit().await?;
        } else {
            let mut state = state.clone();
            state.pending_json.clear();
            state.pending_local_json.clear();
            state.operation_id.clear();
            metadata_set(pool, STATE_KEY, &serde_json::to_string(&state)?).await?;
        }
        return Err(anyhow::anyhow!("Server rejected app rules: {reason}").into());
    }
    Ok(rules_response(response, device).await?.json().await?)
}

async fn sync_with_pool(
    pool: &SqlitePool,
    client: &reqwest::Client,
    device: Option<&str>,
    token: &str,
    server: &str,
) -> Result<bool, Error> {
    let level_raw = metadata_get(pool, META_SYNC_LEVEL).await?;
    if SyncLevel::from_str(level_raw.as_deref()) != SyncLevel::Full {
        return Ok(false);
    }

    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let raw: Option<String> = meta_get_tx(&mut tx, STATE_KEY).await?;
    let mut state = raw
        .as_deref()
        .map(serde_json::from_str::<SyncState>)
        .transpose()?
        .unwrap_or_default();
    if state.server != server {
        state = SyncState {
            server: server.into(),
            ..Default::default()
        };
    }

    let local_payload = read_local_payload(&mut tx).await?;
    let local_json = serde_json::to_string(&local_payload)?;
    let edit_id = meta_get_tx(&mut tx, EDIT_ID_KEY).await?;
    let first_sync = state.revision == 0 && state.payload_json.is_empty();
    let locked: HashSet<String> =
        sqlx::query_scalar("SELECT key FROM settings WHERE is_locked = 1")
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .collect();
    tx.commit().await?;

    let url = sync_server_url(server, "rules")?;
    let mut applied_local_json = local_json.clone();
    let mut posted = false;
    let snapshot: Snapshot = if !state.pending_json.is_empty()
        && !state.pending_local_json.is_empty()
    {
        let pending: RulesPayload = serde_json::from_str(&state.pending_json)?;
        applied_local_json = state.pending_local_json.clone();
        posted = true;
        let request = client
            .post(&url)
            .bearer_auth(token)
            .json(&serde_json::json!({
                "base_revision": state.revision,
                "operation_id": state.operation_id,
                "payload": pending,
            }));
        upload_rules(pool, request, device, &state).await?
    } else if first_sync {
        let response = client.get(&url).bearer_auth(token).send().await?;
        let mut remote = rules_response(response, device)
            .await?
            .json::<Snapshot>()
            .await?;
        remote.payload.normalize();
        let remote_json = serde_json::to_string(&remote.payload)?;

        let factory_default = edit_id.is_none() && is_factory_default_payload(&local_payload);
        let should_adopt = remote.revision > 0 && (factory_default || remote_json == local_json);
        if should_adopt {
            remote
        } else {
            state.operation_id = uuid::Uuid::new_v4().to_string();
            state.pending_json = local_json.clone();
            state.pending_local_json = local_json.clone();
            metadata_set(pool, STATE_KEY, &serde_json::to_string(&state)?).await?;
            posted = true;
            let request = client
                .post(&url)
                .bearer_auth(token)
                .json(&serde_json::json!({
                    "base_revision": 0,
                    "operation_id": state.operation_id,
                    "payload": local_payload,
                }));
            upload_rules(pool, request, device, &state).await?
        }
    } else {
        let dirty = local_json != state.payload_json;
        if dirty && state.server_payload.is_none() {
            let response = client.get(&url).bearer_auth(token).send().await?;
            let mut current: Snapshot = rules_response(response, device).await?.json().await?;
            if current.revision < state.revision {
                let mut tx = pool.begin().await?;
                clear_sync_state(&mut tx).await?;
                tx.commit().await?;
                return Ok(false);
            }
            current.payload.normalize();
            state.revision = current.revision;
            state.server_payload = Some(current.payload);
        }
        let mut upload = if let Some(remote) = &state.server_payload {
            let base = serde_json::from_str(&state.payload_json)?;
            apply_local_delta(&base, &local_payload, remote)
        } else {
            local_payload
        };
        if let (Some(local), Some(remote)) = (
            upload.settings.as_mut(),
            state
                .server_payload
                .as_ref()
                .and_then(|payload| payload.settings.as_ref()),
        ) {
            if locked.contains("calendarStartHour") {
                local.day_start_hour = remote.day_start_hour;
            }
            if locked.contains("minLogDuration") {
                local.min_log_duration = remote.min_log_duration;
            }
            if locked.contains("maxAttachDistance") {
                local.max_attach_distance = remote.max_attach_distance;
            }
            if locked.contains("lookaheadWindow") {
                local.lookahead_window = remote.lookahead_window;
            }
            if locked.contains("minDuration") {
                local.min_timeblock_duration = remote.min_timeblock_duration;
            }
        }
        if dirty && state.server_payload.as_ref() != Some(&upload) {
            state.operation_id = uuid::Uuid::new_v4().to_string();
            state.pending_json = serde_json::to_string(&upload)?;
            state.pending_local_json = local_json.clone();
            metadata_set(pool, STATE_KEY, &serde_json::to_string(&state)?).await?;
            posted = true;
            let request = client
                .post(&url)
                .bearer_auth(token)
                .json(&serde_json::json!({
                    "base_revision": state.revision,
                    "operation_id": state.operation_id,
                    "payload": upload,
                }));
            upload_rules(pool, request, device, &state).await?
        } else {
            let response = client.get(&url).bearer_auth(token).send().await?;
            rules_response(response, device).await?.json().await?
        }
    };

    apply(
        pool,
        server,
        &applied_local_json,
        edit_id.as_deref(),
        snapshot,
        posted,
    )
    .await
}

async fn apply(
    pool: &SqlitePool,
    server: &str,
    sent_json: &str,
    expected_edit: Option<&str>,
    mut snapshot: Snapshot,
    posted: bool,
) -> Result<bool, Error> {
    snapshot.payload.normalize();
    let remote_json = serde_json::to_string(&snapshot.payload)?;

    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let level_raw = meta_get_tx(&mut tx, META_SYNC_LEVEL).await?;
    if SyncLevel::from_str(level_raw.as_deref()) != SyncLevel::Full {
        tx.commit().await?;
        return Ok(false);
    }
    if !posted {
        if let Some(raw) = meta_get_tx(&mut tx, STATE_KEY).await? {
            let state: SyncState = serde_json::from_str(&raw)?;
            if state.server == server && state.revision > snapshot.revision {
                clear_sync_state(&mut tx).await?;
                tx.commit().await?;
                return Ok(false);
            }
        }
    }
    let current_local = read_local_payload(&mut tx).await?;
    let current_json = serde_json::to_string(&current_local)?;
    let current_edit = meta_get_tx(&mut tx, EDIT_ID_KEY).await?;

    let unchanged = current_json == sent_json && current_edit.as_deref() == expected_edit;
    let mut changed = false;
    if unchanged || posted {
        let state_json = if !unchanged {
            // A later edit stays on disk and is sent as a delta against this acknowledgement.
            sent_json.to_owned()
        } else if remote_json != current_json {
            apply_remote_payload(&mut tx, &snapshot.payload).await?;
            let applied = read_local_payload(&mut tx).await?;
            let applied_json = serde_json::to_string(&applied)?;
            changed = applied_json != current_json;
            applied_json
        } else {
            remote_json
        };
        let state = SyncState {
            server: server.into(),
            revision: snapshot.revision,
            payload_json: state_json,
            server_payload: Some(snapshot.payload),
            ..Default::default()
        };
        meta_set_tx(&mut tx, STATE_KEY, &serde_json::to_string(&state)?).await?;
        if unchanged {
            sqlx::query("DELETE FROM app_metadata WHERE key = ?")
                .bind(EDIT_ID_KEY)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tables::{
        app_group, cat_regex, category, manual_project, settings, skipped_app,
    };

    #[test]
    fn unrelated_edit_preserves_remote_rules_and_locked_values_absent_from_the_local_projection() {
        let local = RulesPayload {
            settings: Some(SyncedSettings {
                day_start_hour: 4,
                min_log_duration: 1,
                max_attach_distance: 400,
                lookahead_window: 500,
                min_timeblock_duration: 300,
            }),
            ..Default::default()
        };
        let mut remote = local.clone();
        remote.settings.as_mut().unwrap().day_start_hour = 7;
        remote.manual_rules.push(SyncedManualRule {
            category_path: "Work › Client".into(),
            regex: "Editor".into(),
        });
        let mut edited = local.clone();
        edited.skipped_apps.push("Search".into());
        let merged = apply_local_delta(&local, &edited, &remote);
        assert_eq!(merged.settings, remote.settings);
        assert_eq!(merged.manual_rules, remote.manual_rules);
        assert_eq!(merged.skipped_apps, edited.skipped_apps);
    }

    #[test]
    fn following_edit_replaces_the_pattern_acknowledged_while_it_was_in_flight() {
        let sent = RulesPayload {
            category_rules: vec![SyncedCategoryRule {
                category_name: "Coding".into(),
                parent_name: None,
                regex: "First save".into(),
            }],
            ..Default::default()
        };
        let mut current = sent.clone();
        current.category_rules[0].regex = "Second save".into();
        let mut remote = sent.clone();
        remote.skipped_apps.push("Other device".into());
        let merged = apply_local_delta(&sent, &current, &remote);
        assert_eq!(merged.category_rules, current.category_rules);
        assert_eq!(merged.skipped_apps, remote.skipped_apps);
    }

    async fn init_test_schema(pool: &SqlitePool) {
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        )
        .execute(pool)
        .await
        .unwrap();
        category::create_table(pool).await.unwrap();
        manual_project::create_table(pool).await.unwrap();
        cat_regex::create_table(pool).await.unwrap();
        app_group::create_table(pool).await.unwrap();
        skipped_app::create_table(pool).await.unwrap();
        settings::create_table(pool).await.unwrap();
        cat_regex::ensure_default_regexes(pool).await.unwrap();
    }

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        init_test_schema(&pool).await;
        pool
    }

    #[tokio::test]
    #[ignore = "started by the regression runner with a disposable backend and database"]
    async fn regression_desktop_rules_over_http() {
        let server = std::env::var("TT_QA_SERVER").unwrap();
        let url = url::Url::parse(&server).unwrap();
        assert_eq!(url.scheme(), "http");
        assert_eq!(url.host_str(), Some("127.0.0.1"));
        assert!(
            url.port().is_some()
                && url.path() == "/"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        );
        let token = std::env::var("TT_QA_DESKTOP_TOKEN").unwrap();
        let dir = std::path::PathBuf::from(std::env::var_os("TT_QA_RUN_DIR").unwrap());
        assert!(dir
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("tt-regression-"));
        assert_eq!(
            std::fs::read_to_string(dir.join(".time-tracker-regression")).unwrap(),
            "disposable database"
        );
        let phase = std::env::var("TT_QA_DESKTOP_PHASE").unwrap();
        let db_path = dir.join("desktop-regression.db");
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(db_path)
                    .create_if_missing(phase == "publish"),
            )
            .await
            .unwrap();
        if phase == "publish" {
            init_test_schema(&pool).await;
            metadata_set(&pool, META_SYNC_LEVEL, "full").await.unwrap();
            sqlx::query("INSERT INTO skipped_apps (regex) VALUES (?)")
                .bind("^Regression desktop skip$")
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO category_regex (cat_id, regex)
                SELECT id, ? FROM category WHERE name = 'Coding' AND parent_id IS NULL",
            )
            .bind("^Regression editor$")
            .execute(&pool)
            .await
            .unwrap();
            mark_local_rules_edited(&pool).await.unwrap();
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap();
        sync_with_pool(&pool, &client, None, &token, &server)
            .await
            .unwrap();
        let mut conn = pool.acquire().await.unwrap();
        let rules = read_local_payload(&mut conn).await.unwrap();
        assert!(rules
            .skipped_apps
            .iter()
            .any(|s| s == "^Regression desktop skip$"));
        let expected = match phase.as_str() {
            "publish" => "^Regression editor$",
            "verify" => "^Regression editor for Android$",
            _ => panic!("unknown regression phase"),
        };
        assert!(rules
            .category_rules
            .iter()
            .any(|r| r.category_name == "Coding" && r.regex == expected));
        if phase == "verify" {
            assert!(!rules
                .category_rules
                .iter()
                .any(|r| r.regex == "^Regression editor$"));
        }
    }

    #[tokio::test]
    async fn snapshot_roundtrip_respects_locked_settings_subcategories_and_in_flight_edit_guard() {
        let pool = test_pool().await;
        metadata_set(&pool, META_SYNC_LEVEL, "full").await.unwrap();

        // Lock calendarStartHour so remote apply does not overwrite it.
        sqlx::query("UPDATE settings SET is_locked = 1, val = 4 WHERE key = 'calendarStartHour'")
            .execute(&pool)
            .await
            .unwrap();

        let initial = {
            let mut conn = pool.acquire().await.unwrap();
            read_local_payload(&mut conn).await.unwrap()
        };
        assert!(is_factory_default_payload(&initial));

        let sent_json = serde_json::to_string(&initial).unwrap();
        let remote = Snapshot {
            revision: 3,
            payload: RulesPayload {
                categories: vec![
                    SyncedCategory {
                        name: "Miscellaneous".into(),
                        parent_name: None,
                        color: Some("#9c9c9c".into()),
                        priority: 0,
                        regex_enabled: true,
                        is_visible: true,
                        in_stats: true,
                    },
                    SyncedCategory {
                        name: "Coding".into(),
                        parent_name: None,
                        color: Some("#1100ff".into()),
                        priority: 400,
                        regex_enabled: true,
                        is_visible: true,
                        in_stats: true,
                    },
                    SyncedCategory {
                        name: "Rust".into(),
                        parent_name: Some("Coding".into()),
                        color: Some("#1100ff".into()),
                        priority: 10,
                        regex_enabled: true,
                        is_visible: false,
                        in_stats: true,
                    },
                ],
                category_rules: vec![
                    SyncedCategoryRule {
                        category_name: "Rust".into(),
                        parent_name: Some("Coding".into()),
                        regex: "cargo".into(),
                    },
                    SyncedCategoryRule {
                        category_name: "Coding".into(),
                        parent_name: None,
                        regex: " - PDF".into(),
                    },
                ],
                manual_rules: vec![],
                app_groups: vec![SyncedAppGroup {
                    name: "YouTube".into(),
                    regex: "(?i)youtube".into(),
                }],
                skipped_apps: vec!["^Search$".into()],
                settings: Some(SyncedSettings {
                    day_start_hour: 7,
                    min_log_duration: 3,
                    max_attach_distance: 250,
                    lookahead_window: 600,
                    min_timeblock_duration: 120,
                }),
            },
        };

        // Simulate concurrent local edit before apply finishes: apply must NOT clobber it.
        mark_local_rules_edited(&pool).await.unwrap();
        apply(
            &pool,
            "https://sync.test/",
            &sent_json,
            None,
            Snapshot {
                revision: remote.revision,
                payload: remote.payload.clone(),
            },
            false,
        )
        .await
        .unwrap();
        assert!(metadata_get(&pool, STATE_KEY).await.unwrap().is_none());

        // Now apply with matching edit_id.
        let edit_id = metadata_get(&pool, EDIT_ID_KEY).await.unwrap();
        apply(
            &pool,
            "https://sync.test/",
            &sent_json,
            edit_id.as_deref(),
            remote,
            false,
        )
        .await
        .unwrap();

        let after = {
            let mut conn = pool.acquire().await.unwrap();
            read_local_payload(&mut conn).await.unwrap()
        };
        assert!(after.categories.iter().any(|c| c.name == "Rust"
            && c.parent_name.as_deref() == Some("Coding")
            && !c.is_visible));
        assert!(after.category_rules.iter().any(|r| r.regex == " - PDF"));
        assert_eq!(after.app_groups.len(), 1);
        assert_eq!(after.skipped_apps, vec!["^Search$"]);

        // Locked calendarStartHour stayed 4; unlocked minDuration updated to 120.
        let cal_hour: i32 =
            sqlx::query_scalar("SELECT val FROM settings WHERE key = 'calendarStartHour'")
                .fetch_one(&pool)
                .await
                .unwrap();
        let min_dur: i32 = sqlx::query_scalar("SELECT val FROM settings WHERE key = 'minDuration'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!((cal_hour, min_dur), (4, 120));

        // Re-running default seed helper must NOT resurrect deleted default rules.
        cat_regex::ensure_default_regexes(&pool).await.unwrap();
        let discord_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM category_regex WHERE regex = 'Discord'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(discord_count, 0);

        // SyncState records post-apply local payload so a locked setting is not flagged dirty forever.
        let saved_state: SyncState =
            serde_json::from_str(&metadata_get(&pool, STATE_KEY).await.unwrap().unwrap()).unwrap();
        assert_eq!(
            saved_state.payload_json,
            serde_json::to_string(&after).unwrap()
        );
    }
}
