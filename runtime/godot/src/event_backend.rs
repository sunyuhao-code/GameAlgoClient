use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::error::Error as StdError;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const RESPONSE_BODY_LIMIT: u64 = 64 * 1024;
const MIN_TIMEOUT_MS: u64 = 1;
const MAX_TIMEOUT_MS: u64 = 60_000;
const HTTP_REQUEST_TIMEOUT_CAP_MS: u64 = 10_000;
#[cfg(any(target_os = "android", target_os = "ios", test))]
const LIFECYCLE_FLUSH_TIMEOUT_MS: i64 = 10_000;
const RESULT_HISTORY_LIMIT: usize = 16;
const SESSION_END_REENTRY_WINDOW: Duration = Duration::from_secs(1);

/// Lock ordering: ALWAYS acquire `write_lock` before `inner`.
/// `inner` MUST NEVER be held across any disk I/O or network I/O so main-thread
/// readers and 1-second duration samplers (`sample_duration_at`) never stall on
/// slow storage `sync_all()` or journal compaction.
#[derive(Clone)]
pub(crate) struct EventBackend {
    inner: Arc<Mutex<Inner>>,
    write_lock: Arc<Mutex<()>>,
}

#[derive(Clone)]
struct Config {
    path: PathBuf,
    endpoint: String,
    game_key: String,
    max_batch: usize,
    queue_limit: usize,
    platform: String,
    agent: ureq::Agent,
    journal: Arc<Mutex<EventJournal>>,
}

struct ActiveJob {
    id: u64,
    generation: u64,
    deadline: Instant,
}

struct Inner {
    config: Option<Config>,
    queue: Vec<Value>,
    active: Option<ActiveJob>,
    active_event_ids: HashSet<String>,
    next_job_id: u64,
    generation: u64,
    results: VecDeque<(u64, String)>,
    last_error: String,
    session: Option<Session>,
    last_persisted_session: Option<Session>,
    committed_revision: u64,
    session_tracking: bool,
    foreground: bool,
    foreground_time_ms: u64,
    last_session_end: Option<SessionEndStamp>,
    #[cfg(test)]
    test_clock_origin: Instant,
    #[cfg(test)]
    test_now: Option<Instant>,
}

struct SessionEndStamp {
    user_id: String,
    session_id: String,
    is_debug: bool,
    at: Instant,
}

impl Inner {
    fn end_clock(&self) -> Instant {
        #[cfg(test)]
        if let Some(now) = self.test_now {
            return now;
        }
        Instant::now()
    }

    fn suppress_session_end(&self, event: &Value) -> bool {
        self.last_session_end.as_ref().is_some_and(|previous| {
            event["userId"].as_str().unwrap_or_default() == previous.user_id
                && event["sessionId"].as_str().unwrap_or_default() == previous.session_id
                && event["isDebug"].as_bool().unwrap_or(false) == previous.is_debug
                && self.end_clock().saturating_duration_since(previous.at)
                    < SESSION_END_REENTRY_WINDOW
        })
    }

    fn remember_session_end(&mut self, event: &Value) {
        self.last_session_end = Some(SessionEndStamp {
            user_id: event["userId"].as_str().unwrap_or_default().to_owned(),
            session_id: event["sessionId"].as_str().unwrap_or_default().to_owned(),
            is_debug: event["isDebug"].as_bool().unwrap_or(false),
            at: self.end_clock(),
        });
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Session {
    event: Value,
    started_at_ms: u64,
    last_seen_ms: u64,
    open: bool,
    // `open` is rearmed on foreground for another background/kill report.
    // Remember a committed end separately so an explicit rotation after resume
    // does not extend the old session across the time spent in the background.
    #[serde(default)]
    has_end: bool,
    // None is the pre-sampling journal format; retain its saved estimate only
    // when recovering that old record. All newly started sessions use Some(0).
    #[serde(default)]
    duration_ms: Option<u64>,
    #[serde(default)]
    session_state: Option<serde_json::Map<String, Value>>,
    #[serde(default)]
    page_entered_session_ms: Option<u64>,
    #[serde(default)]
    snapshot_seq: u32,
    #[serde(default)]
    session_seq: Option<u32>,
    #[serde(skip)]
    sample_at_ms: u64,
    #[serde(skip)]
    sample_foreground: bool,
    #[serde(skip)]
    foreground_start_ms: u64,
}

#[derive(Serialize, Deserialize)]
struct StoredState {
    version: u32,
    #[serde(default)]
    sequence: u64,
    events: Vec<Value>,
    session: Option<Session>,
}

impl EventBackend {
    pub(crate) fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                config: None,
                queue: Vec::new(),
                active: None,
                active_event_ids: HashSet::new(),
                next_job_id: 1,
                generation: 0,
                results: VecDeque::new(),
                last_error: String::new(),
                session: None,
                last_persisted_session: None,
                committed_revision: 0,
                session_tracking: false,
                foreground: true,
                foreground_time_ms: 0,
                last_session_end: None,
                #[cfg(test)]
                test_clock_origin: Instant::now(),
                #[cfg(test)]
                test_now: None,
            })),
            write_lock: Arc::new(Mutex::new(())),
        }
    }

    pub(crate) fn configure(
        &self,
        storage_path: &str,
        endpoint: &str,
        game_key: &str,
        max_batch: i64,
        queue_limit: i64,
        platform: &str,
    ) -> bool {
        let result = (|| {
            if storage_path.is_empty()
                || !endpoint.starts_with("https://")
                || game_key.is_empty()
                || !(1..=100).contains(&max_batch)
                || queue_limit < max_batch
                || !matches!(platform, "android" | "ios")
            {
                return Err("invalid_native_event_configuration".to_string());
            }
            let path = PathBuf::from(storage_path);
            if !path.is_absolute() {
                return Err("native_event_path_not_absolute".to_string());
            }
            let _write_guard = self.lock_write()?;
            let (queue, session, sequence, operations) = load_journal_state(&path)?;
            if queue.len() > queue_limit as usize {
                return Err("native_event_queue_exceeds_limit".to_string());
            }
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "native_event_lock_poisoned".to_string())?;
            if inner.active.is_some() {
                return Err("native_event_flush_in_progress".to_string());
            }
            inner.generation = inner.generation.wrapping_add(1);
            inner.config = Some(Config {
                path,
                endpoint: endpoint.to_string(),
                game_key: game_key.to_string(),
                max_batch: max_batch as usize,
                queue_limit: queue_limit as usize,
                platform: platform.to_string(),
                agent: ureq::AgentBuilder::new().redirects(0).build(),
                journal: Arc::new(Mutex::new(EventJournal::new(&queue, sequence, operations))),
            });
            inner.queue = queue;
            inner.last_persisted_session = session.clone();
            inner.session = session;
            inner.committed_revision = sequence;
            // Consent must be confirmed before recovery or lifecycle collection.
            inner.session_tracking = false;
            inner.foreground = true;
            inner.foreground_time_ms = 0;
            inner.last_session_end = None;
            inner.active_event_ids.clear();
            inner.results.clear();
            inner.last_error.clear();
            Ok(())
        })();
        self.record(result)
    }

    pub(crate) fn enqueue(&self, event_json: &str) -> bool {
        self.record(self.enqueue_impl(event_json).map(|_| ()))
    }

    pub(crate) fn enqueue_delta(&self, event_json: &str) -> String {
        match self.enqueue_impl(event_json) {
            Ok(delta) => {
                self.record(Ok(()));
                delta.to_string()
            }
            Err(error) => {
                self.record(Err(error.clone()));
                json!({"ok":false,"error":error}).to_string()
            }
        }
    }

    fn enqueue_impl(&self, event_json: &str) -> Result<Value, String> {
        (|| {
            let mut event: Value = serde_json::from_str(event_json)
                .map_err(|_| "invalid_native_event_json".to_string())?;
            let event_id = valid_event_id(&event)?;
            let _write_guard = self.lock_write()?;

            enum EnqueuePlan {
                Duplicate {
                    previous_revision: u64,
                },
                SuppressedSessionEnd {
                    config: Config,
                    previous_revision: u64,
                    session: Option<Session>,
                    marker_changed: bool,
                },
                AppendFast {
                    config: Config,
                    previous_revision: u64,
                    event: Value,
                    session: Option<Session>,
                    is_session_end: bool,
                },
                ReplaceQueue {
                    config: Config,
                    previous_revision: u64,
                    candidate: Vec<Value>,
                    removed: Vec<String>,
                    session: Option<Session>,
                    event: Value,
                    is_session_end: bool,
                },
            }

            let plan = {
                let inner = self.lock()?;
                let config = inner
                    .config
                    .clone()
                    .ok_or_else(|| "native_event_backend_unconfigured".to_string())?;
                let previous_revision = inner.committed_revision;
                let duplicate = inner
                    .queue
                    .iter()
                    .any(|queued| event_id_of(queued) == Some(event_id.as_str()));
                if duplicate {
                    EnqueuePlan::Duplicate { previous_revision }
                } else if event["eventType"] == "session_end" && inner.suppress_session_end(&event)
                {
                    let mut session = inner.session.clone();
                    let mut marker_changed = false;
                    if let Some(session) = session.as_mut() {
                        if event.get("sessionId") == session.event.get("sessionId") {
                            marker_changed = session.open || !session.has_end;
                            session.open = false;
                            session.has_end = true;
                        }
                    }
                    EnqueuePlan::SuppressedSessionEnd {
                        config,
                        previous_revision,
                        session,
                        marker_changed,
                    }
                } else if inner.queue.len() < config.queue_limit {
                    let is_session_end = event["eventType"] == "session_end";
                    let mut session = inner.session.clone();
                    if is_session_end {
                        if let Some(session) = session.as_mut() {
                            if event.get("sessionId") == session.event.get("sessionId") {
                                session.open = false;
                                session.has_end = true;
                                advance_enqueued_session_end_seq(session, &mut event);
                            }
                        }
                    }
                    EnqueuePlan::AppendFast {
                        config,
                        previous_revision,
                        event,
                        session,
                        is_session_end,
                    }
                } else {
                    let is_session_end =
                        event.get("eventType").and_then(Value::as_str) == Some("session_end");
                    let mut session = inner.session.clone();
                    if is_session_end {
                        if let Some(session) = session.as_mut() {
                            if event.get("sessionId") == session.event.get("sessionId") {
                                session.open = false;
                                session.has_end = true;
                                advance_enqueued_session_end_seq(session, &mut event);
                            }
                        }
                    }
                    let mut candidate = inner.queue.clone();
                    candidate.push(event.clone());
                    while candidate.len() > config.queue_limit {
                        let removable = candidate.iter().position(|queued| {
                            event_id_of(queued)
                                .map(|id| !inner.active_event_ids.contains(id))
                                .unwrap_or(false)
                        });
                        let Some(index) = removable else {
                            return Err("native_event_queue_full".to_string());
                        };
                        if event_id_of(&candidate[index]) == Some(&event_id) {
                            return Err("native_event_queue_full".to_string());
                        }
                        candidate.remove(index);
                    }
                    let removed: Vec<String> = if candidate.len() <= inner.queue.len() {
                        let retained: HashSet<_> =
                            candidate.iter().filter_map(event_id_of).collect();
                        inner
                            .queue
                            .iter()
                            .filter_map(event_id_of)
                            .filter(|id| !retained.contains(id))
                            .map(str::to_owned)
                            .collect()
                    } else {
                        Vec::new()
                    };
                    EnqueuePlan::ReplaceQueue {
                        config,
                        previous_revision,
                        candidate,
                        removed,
                        session,
                        event,
                        is_session_end,
                    }
                }
            };

            match plan {
                EnqueuePlan::Duplicate { previous_revision } => Ok(
                    json!({"ok":true,"duplicate":true,"previous":previous_revision,"revision":previous_revision,"removed":[]}),
                ),
                EnqueuePlan::SuppressedSessionEnd {
                    config,
                    previous_revision,
                    session,
                    marker_changed,
                } => {
                    // Even a suppressed rapid background/terminate must close the
                    // marker durably, including when the first end is already ACKed.
                    let revision = if marker_changed {
                        persist_session_only(&config, session.as_ref(), || {
                            self.inner
                                .lock()
                                .map(|inner| inner.queue.clone())
                                .unwrap_or_default()
                        })?
                    } else {
                        previous_revision
                    };
                    let mut inner = self.lock()?;
                    if marker_changed {
                        if let (Some(live), Some(updated)) =
                            (inner.session.as_mut(), session.as_ref())
                        {
                            live.open = updated.open;
                            live.has_end = updated.has_end;
                        }
                        inner.committed_revision = revision;
                        inner.last_persisted_session = session;
                    }
                    Ok(
                        json!({"ok":true,"duplicate":true,"previous":previous_revision,"revision":revision,"removed":[]}),
                    )
                }
                EnqueuePlan::AppendFast {
                    config,
                    previous_revision,
                    event,
                    session,
                    is_session_end,
                } => {
                    let revision =
                        persist_new_event(&config, &event, session.as_ref(), || {
                            let mut snapshot = self
                                .inner
                                .lock()
                                .map(|inner| inner.queue.clone())
                                .unwrap_or_default();
                            snapshot.push(event.clone());
                            snapshot
                        })?;
                    let mut inner = self.lock()?;
                    if is_session_end {
                        inner.remember_session_end(&event);
                        if let (Some(live), Some(updated)) =
                            (inner.session.as_mut(), session.as_ref())
                        {
                            if event.get("sessionId") == live.event.get("sessionId") {
                                live.open = updated.open;
                                live.has_end = updated.has_end;
                                live.snapshot_seq = live.snapshot_seq.max(updated.snapshot_seq);
                            }
                        }
                    }
                    inner.queue.push(event);
                    inner.committed_revision = revision;
                    inner.last_persisted_session = session;
                    Ok(
                        json!({"ok":true,"duplicate":false,"previous":previous_revision,"revision":revision,"removed":[]}),
                    )
                }
                EnqueuePlan::ReplaceQueue {
                    config,
                    previous_revision,
                    candidate,
                    removed,
                    session,
                    event,
                    is_session_end,
                } => {
                    let revision = persist_incremental(&config, &candidate, session.as_ref())?;
                    let mut inner = self.lock()?;
                    if is_session_end {
                        inner.remember_session_end(&event);
                        if let (Some(live), Some(updated)) =
                            (inner.session.as_mut(), session.as_ref())
                        {
                            if event.get("sessionId") == live.event.get("sessionId") {
                                live.open = updated.open;
                                live.has_end = updated.has_end;
                                live.snapshot_seq = live.snapshot_seq.max(updated.snapshot_seq);
                            }
                        }
                    }
                    inner.queue = candidate;
                    inner.committed_revision = revision;
                    inner.last_persisted_session = session;
                    Ok(
                        json!({"ok":true,"duplicate":false,"previous":previous_revision,"revision":revision,"removed":removed}),
                    )
                }
            }
        })()
    }

    pub(crate) fn import_events(&self, events_json: &str) -> bool {
        let result = (|| {
            let imported: Vec<Value> = serde_json::from_str(events_json)
                .map_err(|_| "invalid_native_event_import".to_string())?;
            for event in &imported {
                valid_event_id(event)?;
            }
            let _write_guard = self.lock_write()?;
            let (config, candidate, session) = {
                let inner = self.lock()?;
                let config = inner
                    .config
                    .clone()
                    .ok_or_else(|| "native_event_backend_unconfigured".to_string())?;
                let mut candidate = inner.queue.clone();
                let mut ids: HashSet<String> = candidate
                    .iter()
                    .filter_map(|event| event_id_of(event).map(str::to_owned))
                    .collect();
                for event in imported {
                    let id = event_id_of(&event).unwrap_or_default().to_string();
                    if ids.insert(id) {
                        candidate.push(event);
                    }
                }
                if candidate.len() > config.queue_limit {
                    candidate.drain(0..candidate.len() - config.queue_limit);
                }
                (config, candidate, inner.session.clone())
            };
            let revision = persist_incremental(&config, &candidate, session.as_ref())?;
            let mut inner = self.lock()?;
            inner.queue = candidate;
            inner.committed_revision = revision;
            inner.last_persisted_session = session;
            Ok(())
        })();
        self.record(result)
    }

    pub(crate) fn bind_context(&self, session_id: &str, context_id: &str) -> bool {
        let result = (|| {
            if session_id.is_empty() || context_id.is_empty() {
                return Err("invalid_native_event_context".to_string());
            }
            let _write_guard = self.lock_write()?;
            let (config, candidate, session, changed) = {
                let inner = self.lock()?;
                let config = inner
                    .config
                    .clone()
                    .ok_or_else(|| "native_event_backend_unconfigured".to_string())?;
                let mut candidate = inner.queue.clone();
                let mut changed = false;
                for event in &mut candidate {
                    let Some(object) = event.as_object_mut() else {
                        continue;
                    };
                    if object.get("sessionId").and_then(Value::as_str) == Some(session_id)
                        && object.get("contextId").and_then(Value::as_str) == Some("")
                    {
                        object.insert(
                            "contextId".to_string(),
                            Value::String(context_id.to_string()),
                        );
                        changed = true;
                    }
                }
                let mut session = inner.session.clone();
                if let Some(session) = session.as_mut() {
                    if session.event["sessionId"].as_str() == Some(session_id) {
                        session.event["contextId"] = json!(context_id);
                        changed = true;
                    }
                }
                (config, candidate, session, changed)
            };
            if changed {
                let revision = persist_incremental(&config, &candidate, session.as_ref())?;
                let mut inner = self.lock()?;
                inner.queue = candidate;
                if let Some(live) = inner.session.as_mut() {
                    if live.event["sessionId"].as_str() == Some(session_id) {
                        live.event["contextId"] = json!(context_id);
                    }
                }
                inner.committed_revision = revision;
                inner.last_persisted_session = session;
            }
            Ok(())
        })();
        self.record(result)
    }

    pub(crate) fn clear(&self) -> bool {
        let result = (|| {
            let _write_guard = self.lock_write()?;
            let config = {
                let inner = self.lock()?;
                inner
                    .config
                    .clone()
                    .ok_or_else(|| "native_event_backend_unconfigured".to_string())?
            };
            remove_queue(&config.path)?;
            *config
                .journal
                .lock()
                .map_err(|_| "native_event_lock_poisoned")? = EventJournal::new(&[], 0, 0);
            let mut inner = self.lock()?;
            inner.generation = inner.generation.wrapping_add(1);
            inner.queue.clear();
            inner.session = None;
            inner.last_persisted_session = None;
            inner.committed_revision = 0;
            inner.session_tracking = false;
            inner.active_event_ids.clear();
            Ok(())
        })();
        self.record(result)
    }

    /// Starts collection only after measurement consent. Closing/recovering the
    /// previous session and replacing its marker is one durable transaction.
    pub(crate) fn start_session(&self, event_json: &str, started_at_ms: i64) -> bool {
        let result = (|| {
            let event: Value = serde_json::from_str(event_json)
                .map_err(|_| "invalid_native_session_json".to_string())?;
            valid_event_id(&event)?;
            if event["eventType"] != "session_end" || started_at_ms <= 0 {
                return Err("invalid_native_session".to_string());
            }
            let _write_guard = self.lock_write()?;
            let (config, candidate, session, closed_session) = {
                let inner = self.lock()?;
                let config = inner
                    .config
                    .clone()
                    .ok_or_else(|| "native_event_backend_unconfigured".to_string())?;
                if inner.session_tracking
                    && inner
                        .session
                        .as_ref()
                        .is_some_and(|previous| previous.event["sessionId"] == event["sessionId"])
                {
                    return Ok(());
                }
                let mut candidate = inner.queue.clone();
                let mut closed_session = None;
                if let Some(previous) = inner.session.as_ref() {
                    let reason = if !inner.session_tracking && previous.open {
                        Some("process_restart")
                    } else if inner.session_tracking && !previous.has_end {
                        Some("new_session")
                    } else {
                        None
                    };
                    if let Some(reason) = reason {
                        let mut ended = previous.clone();
                        if reason == "new_session" {
                            ended.last_seen_ms = started_at_ms as u64;
                            ended.event["timestamp"] = event["timestamp"].clone();
                            ended.event["createdLocalAt"] = event["createdLocalAt"].clone();
                        }
                        push_session_end(
                            &inner,
                            &config,
                            &mut candidate,
                            session_end(&ended, reason, reason == "process_restart"),
                        )?;
                        closed_session = Some((previous.event["sessionId"].clone(), reason));
                    }
                }
                let session_seq = event
                    .get("payload")
                    .and_then(|p| p.get("sessionSeq"))
                    .and_then(Value::as_u64)
                    .and_then(|v| if v >= 1 { u32::try_from(v).ok() } else { None });
                let session = Session {
                    event,
                    started_at_ms: started_at_ms as u64,
                    last_seen_ms: started_at_ms as u64,
                    open: inner.foreground,
                    has_end: false,
                    duration_ms: Some(0),
                    session_state: None,
                    page_entered_session_ms: None,
                    snapshot_seq: 0,
                    session_seq,
                    sample_at_ms: started_at_ms as u64,
                    sample_foreground: inner
                        .session
                        .as_ref()
                        .filter(|_| inner.session_tracking)
                        .map(|previous| previous.sample_foreground)
                        .unwrap_or(inner.foreground),
                    foreground_start_ms: inner.foreground_time_ms,
                };
                (config, candidate, session, closed_session)
            };
            let revision = persist_incremental(&config, &candidate, Some(&session))?;
            {
                let mut inner = self.lock()?;
                let mut committed_session = session;
                // Align with any live foreground ticks sampled while disk I/O ran.
                committed_session.foreground_start_ms = inner.foreground_time_ms;
                if inner.session_tracking {
                    if let Some(live) = inner.session.as_ref() {
                        committed_session.sample_foreground = live.sample_foreground;
                        if live.sample_at_ms > committed_session.sample_at_ms {
                            committed_session.sample_at_ms = live.sample_at_ms;
                        }
                    }
                }
                inner.queue = candidate;
                inner.last_persisted_session = Some(committed_session.clone());
                inner.session = Some(committed_session);
                inner.committed_revision = revision;
                inner.session_tracking = true;
            }
            if let Some((session_id, reason)) = closed_session {
                platform_support::log(&format!(
                    "[GameAlgoSDK] session_end persisted: sessionId={}, reason={reason}, estimated={}",
                    session_id.as_str().unwrap_or_default(),
                    reason == "process_restart"
                ));
            }
            Ok(())
        })();
        self.record(result)
    }

    /// Persists the active session's standardized state snapshot (`currentPage`,
    /// `playerPhase`, `pageTrail`, `sessionCounters`, `customState`) so native
    /// background, rotation, and crash-recovery `session_end` events carry it.
    pub(crate) fn set_session_state(
        &self,
        state_json: &str,
        page_entered_foreground_ms: i64,
    ) -> bool {
        let result = (|| {
            let parsed: Value = serde_json::from_str(state_json)
                .map_err(|_| "invalid_native_session_state_json".to_string())?;
            let object = parsed
                .as_object()
                .ok_or_else(|| "invalid_native_session_state".to_string())?;
            let mut filtered = serde_json::Map::new();
            for key in [
                "currentPage",
                "previousPage",
                "currentPageDurationMs",
                "playerPhase",
                "pageTrail",
                "sessionCounters",
                "customState",
            ] {
                if let Some(value) = object.get(key) {
                    if !value.is_null() {
                        filtered.insert(key.to_string(), value.clone());
                    }
                }
            }
            let _write_guard = self.lock_write()?;
            let (config, session) = {
                let inner = self.lock()?;
                if !inner.session_tracking {
                    return Ok(());
                }
                let config = inner
                    .config
                    .clone()
                    .ok_or_else(|| "native_event_backend_unconfigured".to_string())?;
                let Some(mut session) = inner.session.clone() else {
                    return Ok(());
                };
                let current_session_ms = inner
                    .foreground_time_ms
                    .saturating_sub(session.foreground_start_ms);
                session.duration_ms = Some(session.duration_ms.unwrap_or(0).max(current_session_ms));
                session.page_entered_session_ms =
                    if filtered.contains_key("currentPage") && page_entered_foreground_ms >= 0 {
                        Some(
                            (page_entered_foreground_ms as u64)
                                .saturating_sub(session.foreground_start_ms),
                        )
                    } else {
                        None
                    };
                session.session_state = if filtered.is_empty() {
                    None
                } else {
                    Some(filtered)
                };
                (config, session)
            };
            let revision = persist_session_only(&config, Some(&session), || {
                self.inner
                    .lock()
                    .map(|inner| inner.queue.clone())
                    .unwrap_or_default()
            })?;
            let mut inner = self.lock()?;
            inner.committed_revision = revision;
            inner.last_persisted_session = Some(session.clone());
            if let Some(live) = inner.session.as_mut() {
                let merged_duration = live
                    .duration_ms
                    .unwrap_or(0)
                    .max(session.duration_ms.unwrap_or(0));
                live.duration_ms = Some(merged_duration);
                live.page_entered_session_ms = session.page_entered_session_ms;
                live.session_state = session.session_state;
            } else {
                inner.session = Some(session);
            }
            Ok(())
        })();
        self.record(result)
    }

    /// Runs on a dedicated serial background thread from the Android/iOS
    /// lifecycle bridge (never blocking the platform UI thread on disk I/O),
    /// and never holds `self.inner` across storage commits.
    #[cfg(any(target_os = "android", target_os = "ios", test))]
    pub(crate) fn lifecycle(
        &self,
        foreground: bool,
        now_ms: i64,
        timestamp: &str,
        created_local_at: &str,
        next_event_id: &str,
    ) -> bool {
        let mut should_flush = false;
        let result = (|| {
            if now_ms <= 0 || timestamp.is_empty() || created_local_at.is_empty() {
                return Err("invalid_native_lifecycle_time".to_string());
            }
            let _write_guard = self.lock_write()?;

            enum LifecyclePersist {
                SessionOnly,
                AppendFast(Value),
                ReplaceQueue { candidate: Vec<Value>, end: Value },
            }

            let prepared = {
                let mut inner = self.lock()?;
                let changed = inner.foreground != foreground;
                if !inner.session_tracking {
                    inner.foreground = foreground;
                    return Ok(());
                }
                let config = inner
                    .config
                    .clone()
                    .ok_or_else(|| "native_event_backend_unconfigured".to_string())?;
                let mut session = inner
                    .session
                    .clone()
                    .ok_or_else(|| "native_session_missing".to_string())?;
                let mut foreground_time_ms = inner.foreground_time_ms;
                sample_duration(
                    &mut session,
                    &mut foreground_time_ms,
                    foreground,
                    now_ms as u64,
                );
                session.last_seen_ms = now_ms as u64;
                session.event["timestamp"] = json!(timestamp);
                session.event["createdLocalAt"] = json!(created_local_at);

                // Skip redundant disk writes when already backgrounded or when
                // a periodic checkpoint has no durable changes to commit.
                if !changed
                    && (!foreground
                        || inner
                            .last_persisted_session
                            .as_ref()
                            .is_some_and(|saved| session_durable_eq(saved, &session)))
                {
                    inner.foreground_time_ms = inner.foreground_time_ms.max(foreground_time_ms);
                    let total_foreground_ms = inner.foreground_time_ms;
                    if let Some(live) = inner.session.as_mut() {
                        if session.sample_at_ms >= live.sample_at_ms {
                            live.sample_at_ms = session.sample_at_ms;
                            live.sample_foreground = session.sample_foreground;
                        }
                        if foreground && session.last_seen_ms >= live.last_seen_ms {
                            live.last_seen_ms = session.last_seen_ms;
                            live.event["timestamp"] = session.event["timestamp"].clone();
                            live.event["createdLocalAt"] =
                                session.event["createdLocalAt"].clone();
                        }
                        let merged_duration = total_foreground_ms
                            .saturating_sub(live.foreground_start_ms)
                            .max(session.duration_ms.unwrap_or(0))
                            .max(live.duration_ms.unwrap_or(0));
                        live.duration_ms = Some(merged_duration);
                    }
                    return Ok(());
                }

                let persist_mode = if changed && foreground {
                    if next_event_id.is_empty() {
                        return Err("invalid_native_session_event_id".to_string());
                    }
                    session.event["eventId"] = json!(next_event_id);
                    session.open = true;
                    LifecyclePersist::SessionOnly
                } else if changed {
                    let event = session_end(&session, "background", false);
                    let mode = if !inner.suppress_session_end(&event) {
                        session.snapshot_seq = session.snapshot_seq.saturating_add(1);
                        let already_queued = inner
                            .queue
                            .iter()
                            .any(|queued| event_id_of(queued) == event_id_of(&event));
                        if already_queued {
                            LifecyclePersist::SessionOnly
                        } else if inner.queue.len() < config.queue_limit {
                            LifecyclePersist::AppendFast(event)
                        } else {
                            let mut candidate = inner.queue.clone();
                            push_session_end(&inner, &config, &mut candidate, event.clone())?;
                            LifecyclePersist::ReplaceQueue {
                                candidate,
                                end: event,
                            }
                        }
                    } else {
                        LifecyclePersist::SessionOnly
                    };
                    session.open = false;
                    session.has_end = true;
                    mode
                } else {
                    LifecyclePersist::SessionOnly
                };
                (config, changed, session, foreground_time_ms, persist_mode)
            };

            let (config, changed, session, foreground_time_ms, persist_mode) = prepared;
            let (revision, committed_end, replacement_queue) = match persist_mode {
                LifecyclePersist::SessionOnly => {
                    let revision = persist_session_only(&config, Some(&session), || {
                        self.inner
                            .lock()
                            .map(|inner| inner.queue.clone())
                            .unwrap_or_default()
                    })?;
                    (revision, None, None)
                }
                LifecyclePersist::AppendFast(event) => {
                    let revision =
                        persist_new_event(&config, &event, Some(&session), || {
                            let mut snapshot = self
                                .inner
                                .lock()
                                .map(|inner| inner.queue.clone())
                                .unwrap_or_default();
                            snapshot.push(event.clone());
                            snapshot
                        })?;
                    (revision, Some(event), None)
                }
                LifecyclePersist::ReplaceQueue { candidate, end } => {
                    let revision =
                        persist_incremental(&config, &candidate, Some(&session))?;
                    (revision, Some(end), Some(candidate))
                }
            };

            let backgrounded = changed && !foreground;
            let session_id_for_log = {
                let mut inner = self.lock()?;
                if let Some(candidate) = replacement_queue {
                    inner.queue = candidate;
                    if let Some(event) = committed_end.as_ref() {
                        inner.remember_session_end(event);
                    }
                } else if let Some(event) = committed_end {
                    inner.remember_session_end(&event);
                    inner.queue.push(event);
                }
                let has_bound_events = inner.queue.iter().any(|event| {
                    event
                        .get("contextId")
                        .and_then(Value::as_str)
                        .is_some_and(|context| !context.is_empty())
                });
                inner.foreground = foreground;
                inner.foreground_time_ms = inner.foreground_time_ms.max(foreground_time_ms);
                let total_foreground_ms = inner.foreground_time_ms;
                inner.committed_revision = revision;
                inner.last_persisted_session = Some(session.clone());
                if let Some(live) = inner.session.as_mut() {
                    live.open = session.open;
                    live.has_end = session.has_end;
                    live.snapshot_seq = live.snapshot_seq.max(session.snapshot_seq);
                    if changed && foreground {
                        live.event["eventId"] = session.event["eventId"].clone();
                    }
                    if session.sample_at_ms >= live.sample_at_ms {
                        live.sample_at_ms = session.sample_at_ms;
                        live.sample_foreground = session.sample_foreground;
                    }
                    if session.last_seen_ms >= live.last_seen_ms {
                        live.last_seen_ms = session.last_seen_ms;
                        live.event["timestamp"] = session.event["timestamp"].clone();
                        live.event["createdLocalAt"] = session.event["createdLocalAt"].clone();
                    }
                    let merged_duration = total_foreground_ms
                        .saturating_sub(live.foreground_start_ms)
                        .max(session.duration_ms.unwrap_or(0))
                        .max(live.duration_ms.unwrap_or(0));
                    live.duration_ms = Some(merged_duration);
                } else {
                    inner.session = Some(session);
                }
                should_flush = backgrounded || (changed && foreground && has_bound_events);
                inner
                    .session
                    .as_ref()
                    .and_then(|s| s.event["sessionId"].as_str())
                    .unwrap_or_default()
                    .to_owned()
            };
            if backgrounded {
                platform_support::log(&format!(
                    "[GameAlgoSDK] session_end persisted: sessionId={session_id_for_log}, reason=background"
                ));
            }
            Ok(())
        })();
        let accepted = self.record(result);
        if accepted && should_flush {
            self.start_flush_with_policy(LIFECYCLE_FLUSH_TIMEOUT_MS, true);
        }
        accepted
    }

    /// No persistence, event creation or upload on the one-second sampling path.
    #[cfg(test)]
    pub(crate) fn sample_duration(&self, foreground: bool, now_ms: i64) {
        if now_ms <= 0 {
            return;
        }
        if let Ok(mut inner) = self.inner.lock() {
            if inner.session_tracking {
                let Inner {
                    session,
                    foreground_time_ms,
                    ..
                } = &mut *inner;
                if let Some(session) = session {
                    sample_duration(session, foreground_time_ms, foreground, now_ms as u64);
                }
            }
        }
    }

    #[cfg(any(target_os = "android", target_os = "ios", test))]
    pub(crate) fn sample_duration_at(
        &self,
        foreground: bool,
        now_ms: i64,
        timestamp: &str,
        local: &str,
    ) {
        if now_ms <= 0 {
            return;
        }
        if let Ok(mut inner) = self.inner.lock() {
            if inner.session_tracking {
                let Inner {
                    session,
                    foreground_time_ms,
                    ..
                } = &mut *inner;
                if let Some(session) = session {
                    sample_duration(session, foreground_time_ms, foreground, now_ms as u64);
                    if foreground {
                        session.last_seen_ms = now_ms as u64;
                        session.event["timestamp"] = json!(timestamp);
                        session.event["createdLocalAt"] = json!(local);
                    }
                }
            }
        }
    }

    pub(crate) fn duration_ms(&self) -> i64 {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| {
                if !inner.session_tracking {
                    return None;
                }
                inner.session.as_ref().map(|session| {
                    inner
                        .foreground_time_ms
                        .saturating_sub(session.foreground_start_ms)
                })
            })
            .unwrap_or(0)
            .min(i64::MAX as u64) as i64
    }

    /// Process-local cumulative clock; never restored from a previous process.
    pub(crate) fn foreground_time_ms(&self) -> i64 {
        self.inner
            .lock()
            .map(|inner| inner.foreground_time_ms.min(i64::MAX as u64) as i64)
            .unwrap_or(0)
    }

    pub(crate) fn snapshot_state_json(&self) -> String {
        let Ok(inner) = self.inner.lock() else {
            return String::new();
        };
        let revision = inner.config.as_ref().map(|_| inner.committed_revision);
        json!({"revision":revision,"events":inner.queue}).to_string()
    }

    pub(crate) fn snapshot_json(&self) -> String {
        let Ok(inner) = self.inner.lock() else {
            return String::new();
        };
        serde_json::to_string(&inner.queue).unwrap_or_default()
    }

    pub(crate) fn pending_count(&self) -> i64 {
        self.inner
            .lock()
            .map(|inner| inner.queue.len() as i64)
            .unwrap_or(-1)
    }

    pub(crate) fn last_error(&self) -> String {
        self.inner
            .lock()
            .map(|inner| inner.last_error.clone())
            .unwrap_or_else(|_| "native_event_lock_poisoned".to_string())
    }

    pub(crate) fn start_flush(&self, timeout_ms: i64) -> i64 {
        self.start_flush_with_policy(timeout_ms, false)
    }

    fn start_flush_with_policy(&self, timeout_ms: i64, extend_deadline: bool) -> i64 {
        let timeout_ms = timeout_ms.clamp(MIN_TIMEOUT_MS as i64, MAX_TIMEOUT_MS as i64) as u64;
        let mut inner = match self.inner.lock() {
            Ok(inner) => inner,
            Err(_) => return -1,
        };
        if inner.config.is_none() {
            inner.last_error = "native_event_backend_unconfigured".to_string();
            return -1;
        }
        let requested_deadline = Instant::now() + Duration::from_millis(timeout_ms);
        if let Some(active) = inner.active.as_mut() {
            active.deadline = if extend_deadline {
                active.deadline.max(requested_deadline)
            } else {
                active.deadline.min(requested_deadline)
            };
            return active.id as i64;
        }
        let job_id = inner.next_job_id;
        inner.next_job_id = inner.next_job_id.wrapping_add(1).max(1);
        let generation = inner.generation;
        let platform = inner
            .config
            .as_ref()
            .map(|config| config.platform.clone())
            .unwrap_or_default();
        inner.active = Some(ActiveJob {
            id: job_id,
            generation,
            deadline: requested_deadline,
        });
        inner.last_error.clear();
        drop(inner);

        let shared = Arc::clone(&self.inner);
        let write_lock = Arc::clone(&self.write_lock);
        let background_task = platform_support::begin_background_task(&platform);
        thread::Builder::new()
            .name("GameAlgoEventFlush".to_string())
            .spawn(move || {
                let _background_task = background_task;
                run_flush(shared, write_lock, job_id, generation);
            })
            .map(|_| job_id as i64)
            .unwrap_or_else(|_| {
                if let Ok(mut inner) = self.inner.lock() {
                    inner.active = None;
                    inner.last_error = "native_event_worker_start_failed".to_string();
                }
                -1
            })
    }

    pub(crate) fn result_json(&self, job_id: i64) -> String {
        if job_id <= 0 {
            return String::new();
        }
        self.inner
            .lock()
            .ok()
            .and_then(|inner| {
                inner
                    .results
                    .iter()
                    .find(|(id, _)| *id == job_id as u64)
                    .map(|(_, result)| result.clone())
            })
            .unwrap_or_default()
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Inner>, String> {
        self.inner
            .lock()
            .map_err(|_| "native_event_lock_poisoned".to_string())
    }

    fn lock_write(&self) -> Result<std::sync::MutexGuard<'_, ()>, String> {
        self.write_lock
            .lock()
            .map_err(|_| "native_event_lock_poisoned".to_string())
    }

    fn record(&self, result: Result<(), String>) -> bool {
        match result {
            Ok(()) => {
                if let Ok(mut inner) = self.inner.lock() {
                    inner.last_error.clear();
                }
                true
            }
            Err(error) => {
                if let Ok(mut inner) = self.inner.lock() {
                    inner.last_error = error;
                }
                false
            }
        }
    }
}

fn run_flush(
    shared: Arc<Mutex<Inner>>,
    write_lock: Arc<Mutex<()>>,
    job_id: u64,
    generation: u64,
) {
    run_flush_with_post(shared, write_lock, job_id, generation, post_batch);
}

fn run_flush_with_post(
    shared: Arc<Mutex<Inner>>,
    write_lock: Arc<Mutex<()>>,
    job_id: u64,
    generation: u64,
    mut post: impl FnMut(&Config, &[Value], Duration) -> Result<usize, String>,
) {
    let mut accepted_total = 0usize;
    let mut accepted_ids: Vec<String> = Vec::new();
    loop {
        let (config, batch, deadline) = {
            let Ok(_write_guard) = write_lock.lock() else {
                return;
            };
            let mut inner = match shared.lock() {
                Ok(inner) => inner,
                Err(_) => return,
            };
            let Some(active) = inner.active.as_ref() else {
                return;
            };
            let active_id = active.id;
            let active_generation = active.generation;
            let deadline = active.deadline;
            if active_id != job_id
                || active_generation != generation
                || inner.generation != generation
            {
                finish(
                    &mut inner,
                    job_id,
                    accepted_total,
                    accepted_ids,
                    false,
                    false,
                    "flush_generation_changed",
                );
                return;
            }
            if Instant::now() >= deadline {
                finish(
                    &mut inner,
                    job_id,
                    accepted_total,
                    accepted_ids,
                    false,
                    true,
                    "timeout",
                );
                return;
            }
            let config = match inner.config.clone() {
                Some(config) => config,
                None => {
                    finish(
                        &mut inner,
                        job_id,
                        accepted_total,
                        accepted_ids,
                        false,
                        false,
                        "native_event_backend_unconfigured",
                    );
                    return;
                }
            };
            let batch = select_flush_batch(&inner.queue, config.max_batch);
            if batch.is_empty() {
                let pending = inner.queue.len();
                finish(
                    &mut inner,
                    job_id,
                    accepted_total,
                    accepted_ids,
                    pending == 0,
                    false,
                    if pending == 0 {
                        ""
                    } else {
                        "context_not_ready"
                    },
                );
                return;
            }
            inner.active_event_ids = batch
                .iter()
                .filter_map(|event| event_id_of(event).map(str::to_owned))
                .collect();
            (config, batch, deadline)
        };

        let response = post(
            &config,
            &batch,
            deadline.saturating_duration_since(Instant::now()),
        );
        let accepted = match response {
            Ok(accepted) => accepted,
            Err(error) => {
                if let Ok(mut inner) = shared.lock() {
                    inner.active_event_ids.clear();
                    let timed_out = error == "timeout";
                    finish(
                        &mut inner,
                        job_id,
                        accepted_total,
                        accepted_ids,
                        false,
                        timed_out,
                        &error,
                    );
                }
                return;
            }
        };

        let batch_ids_in_order: Vec<String> = batch
            .iter()
            .filter_map(|event| event_id_of(event).map(str::to_owned))
            .collect();
        let batch_ids: HashSet<String> = batch_ids_in_order.iter().cloned().collect();
        let Ok(_write_guard) = write_lock.lock() else {
            return;
        };
        let (candidate, session) = {
            let mut inner = match shared.lock() {
                Ok(inner) => inner,
                Err(_) => return,
            };
            if inner.generation != generation {
                inner.active_event_ids.clear();
                finish(
                    &mut inner,
                    job_id,
                    accepted_total,
                    accepted_ids,
                    false,
                    false,
                    "flush_generation_changed",
                );
                return;
            }
            let candidate: Vec<Value> = inner
                .queue
                .iter()
                .filter(|event| {
                    event_id_of(event)
                        .map(|id| !batch_ids.contains(id))
                        .unwrap_or(true)
                })
                .cloned()
                .collect();
            (candidate, inner.session.clone())
        };
        match persist_incremental(&config, &candidate, session.as_ref()) {
            Ok(revision) => {
                let mut inner = match shared.lock() {
                    Ok(inner) => inner,
                    Err(_) => return,
                };
                inner.queue = candidate;
                inner.active_event_ids.clear();
                inner.committed_revision = revision;
                inner.last_persisted_session = session;
                accepted_total += accepted;
                accepted_ids.extend(batch_ids_in_order);
            }
            Err(error) => {
                if let Ok(mut inner) = shared.lock() {
                    inner.active_event_ids.clear();
                    accepted_ids.extend(batch_ids_in_order);
                    finish(
                        &mut inner,
                        job_id,
                        accepted_total + accepted,
                        accepted_ids,
                        false,
                        false,
                        &format!("server_acked_local_commit_failed:{error}"),
                    );
                }
                return;
            }
        }
    }
}

fn select_flush_batch(queue: &[Value], max_batch: usize) -> Vec<Value> {
    let eligible: Vec<&Value> = queue
        .iter()
        .filter(|event| {
            event
                .get("contextId")
                .and_then(Value::as_str)
                .is_some_and(|context| !context.is_empty())
        })
        .collect();
    if eligible.len() <= max_batch {
        return eligible.into_iter().cloned().collect();
    }
    let mut batch = Vec::with_capacity(max_batch);
    for event in &eligible {
        if event.get("eventType").and_then(Value::as_str) == Some("session_end") {
            batch.push((*event).clone());
            if batch.len() == max_batch {
                return batch;
            }
        }
    }
    for event in &eligible {
        if event.get("eventType").and_then(Value::as_str) != Some("session_end") {
            batch.push((*event).clone());
            if batch.len() == max_batch {
                break;
            }
        }
    }
    batch
}

enum PostAttemptError {
    RetryableTransport(String),
    Terminal(String),
}

fn send_batch_once(
    agent: &ureq::Agent,
    endpoint: &str,
    game_key: &str,
    encoded: &str,
    timeout: Duration,
) -> Result<Vec<u8>, PostAttemptError> {
    if timeout.is_zero() {
        return Err(PostAttemptError::Terminal("timeout".to_string()));
    }
    let response = agent
        .post(endpoint)
        .timeout(timeout)
        .set("Accept", "application/json")
        .set("Content-Type", "application/json")
        .set("X-GameAlgo-Key", game_key)
        .send_string(encoded)
        .map_err(|error| match error {
            ureq::Error::Status(code, _) => PostAttemptError::Terminal(format!("http_{code}")),
            ureq::Error::Transport(transport) if transport_timed_out(&transport) => {
                PostAttemptError::Terminal("timeout".to_string())
            }
            other => PostAttemptError::RetryableTransport(format!("transport:{other}")),
        })?;
    let mut body = Vec::new();
    response
        .into_reader()
        .take(RESPONSE_BODY_LIMIT + 1)
        .read_to_end(&mut body)
        .map_err(|error| {
            if matches!(
                error.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) {
                PostAttemptError::Terminal("timeout".to_string())
            } else {
                PostAttemptError::Terminal("response_read_failed".to_string())
            }
        })?;
    if body.len() as u64 > RESPONSE_BODY_LIMIT {
        return Err(PostAttemptError::Terminal(
            "response_body_too_large".to_string(),
        ));
    }
    Ok(body)
}

fn post_batch(config: &Config, batch: &[Value], timeout: Duration) -> Result<usize, String> {
    let request_timeout = timeout.min(Duration::from_millis(HTTP_REQUEST_TIMEOUT_CAP_MS));
    if request_timeout.is_zero() {
        return Err("timeout".to_string());
    }
    let attempt_deadline = Instant::now() + request_timeout;
    let encoded = serde_json::to_string(&json!({"events": batch}))
        .map_err(|_| "request_invalid_json".to_string())?;
    let body = match send_batch_once(
        &config.agent,
        &config.endpoint,
        &config.game_key,
        &encoded,
        request_timeout,
    ) {
        Ok(body) => body,
        Err(PostAttemptError::Terminal(error)) => return Err(error),
        Err(PostAttemptError::RetryableTransport(first_error)) => {
            // ureq does not automatically retry POST on a stale pooled keep-alive
            // socket. Event batches are deduplicated by eventId, so retry once on a
            // fresh connection within the remaining per-request budget.
            let remaining = attempt_deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(first_error);
            }
            match send_batch_once(
                &config.agent,
                &config.endpoint,
                &config.game_key,
                &encoded,
                remaining,
            ) {
                Ok(body) => body,
                Err(PostAttemptError::Terminal(error))
                | Err(PostAttemptError::RetryableTransport(error)) => return Err(error),
            }
        }
    };
    let value: Value =
        serde_json::from_slice(&body).map_err(|_| "invalid_event_response".to_string())?;
    let accepted = accepted_batch_count(&value, batch.len())?;
    if accepted < batch.len() {
        platform_support::log(&format!(
            "[GameAlgoSDK] flush batch completed: sent={}, accepted={}, notAccepted={}",
            batch.len(),
            accepted,
            batch.len() - accepted
        ));
        if let Some(rows) = value.get("rejected").and_then(Value::as_array) {
            for row in rows
                .iter()
                .filter(|row| row.is_object())
                .take(batch.len() - accepted)
            {
                platform_support::log(&format!("[GameAlgoSDK] flush event rejected: {row}"));
            }
        }
    }
    Ok(accepted)
}

fn accepted_batch_count(value: &Value, batch_size: usize) -> Result<usize, String> {
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err("event_rejected".to_string());
    }
    let accepted = value
        .get("accepted")
        .and_then(Value::as_f64)
        .filter(|count| {
            count.is_finite()
                && *count >= 0.0
                && *count <= batch_size as f64
                && count.fract() == 0.0
        })
        .map(|count| count as usize)
        .ok_or_else(|| "invalid_event_response".to_string())?;
    // Do not let incomplete or malformed optional rejection metadata turn an
    // already processed batch into an endless whole-batch replay.
    if accepted > 0 {
        return Ok(accepted);
    }
    if value
        .get("rejected")
        .and_then(Value::as_array)
        .is_some_and(|rows| rows.len() == batch_size && rows.iter().all(Value::is_object))
    {
        return Ok(0);
    }
    Err("accepted_count_mismatch".to_string())
}

fn transport_timed_out(transport: &ureq::Transport) -> bool {
    let mut source = transport.source();
    while let Some(error) = source {
        if let Some(io_error) = error.downcast_ref::<std::io::Error>() {
            if matches!(
                io_error.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) {
                return true;
            }
        }
        source = error.source();
    }
    transport
        .message()
        .map(|message| message.to_ascii_lowercase().contains("timed out"))
        .unwrap_or(false)
}

fn finish(
    inner: &mut Inner,
    job_id: u64,
    accepted: usize,
    acked_event_ids: Vec<String>,
    ok: bool,
    timed_out: bool,
    error: &str,
) {
    let result = json!({
        "ok": ok,
        "accepted": accepted,
        "remaining": inner.queue.len(),
        "timed_out": timed_out,
        "error": error,
        "acked_event_ids": acked_event_ids,
    });
    let encoded = serde_json::to_string(&result).unwrap_or_else(|_| {
        "{\"ok\":false,\"accepted\":0,\"remaining\":0,\"timed_out\":false,\"error\":\"result_encoding_failed\",\"acked_event_ids\":[]}".to_string()
    });
    inner.last_error = error.to_string();
    inner.results.push_back((job_id, encoded));
    while inner.results.len() > RESULT_HISTORY_LIMIT {
        inner.results.pop_front();
    }
    inner.active = None;
    inner.active_event_ids.clear();
    platform_support::log(&format!(
        "[GameAlgoSDK] flush {}: accepted={}, remaining={}, error={}",
        if ok { "ok" } else { "failed" },
        accepted,
        inner.queue.len(),
        if error.is_empty() { "<none>" } else { error }
    ));
}

fn valid_event_id(event: &Value) -> Result<String, String> {
    let object = event
        .as_object()
        .ok_or_else(|| "native_event_not_object".to_string())?;
    for field in [
        "eventId",
        "contextId",
        "userId",
        "sessionId",
        "eventType",
        "timestamp",
        "createdLocalAt",
    ] {
        if !object.get(field).map(Value::is_string).unwrap_or(false) {
            return Err(format!("native_event_missing_{field}"));
        }
    }
    let event_id = object
        .get("eventId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if event_id.is_empty()
        || object
            .get("userId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .is_empty()
        || object
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .is_empty()
        || object
            .get("eventType")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .is_empty()
        || !object
            .get("isDebug")
            .map(Value::is_boolean)
            .unwrap_or(false)
        || !object.get("payload").map(Value::is_object).unwrap_or(false)
    {
        return Err("invalid_native_event".to_string());
    }
    Ok(event_id.to_string())
}

fn event_id_of(event: &Value) -> Option<&str> {
    event.get("eventId").and_then(Value::as_str)
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn sample_duration(session: &mut Session, total: &mut u64, foreground: bool, now_ms: u64) {
    if foreground && session.sample_foreground {
        *total = total.saturating_add(now_ms.saturating_sub(session.sample_at_ms).min(1000));
    }
    session.duration_ms = Some(total.saturating_sub(session.foreground_start_ms));
    session.sample_at_ms = now_ms;
    session.sample_foreground = foreground;
}

fn advance_enqueued_session_end_seq(session: &mut Session, event: &mut Value) {
    let next_min = session.snapshot_seq.saturating_add(1);
    let recorded = event
        .get("payload")
        .and_then(|p| p.get("snapshotSeq"))
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());
    let resolved = recorded.unwrap_or(0).max(next_min);
    session.snapshot_seq = resolved;
    // Only adjust snapshotSeq on callers that already participate in snapshotSeq
    // sequencing; raw enqueued events without snapshotSeq stay untouched.
    if recorded.is_some() {
        if let Some(payload) = event.get_mut("payload").and_then(Value::as_object_mut) {
            payload.insert("snapshotSeq".to_string(), json!(resolved));
            if !payload.contains_key("sessionSeq") {
                if let Some(sess_seq) = session.session_seq.filter(|&v| v >= 1) {
                    payload.insert("sessionSeq".to_string(), json!(sess_seq));
                }
            }
        }
    }
}

fn session_end(session: &Session, reason: &str, recovered: bool) -> Value {
    let mut event = session.event.clone();
    let duration_ms = session
        .duration_ms
        .unwrap_or_else(|| session.last_seen_ms.saturating_sub(session.started_at_ms));
    let mut payload = serde_json::Map::new();
    if let Some(state) = session.session_state.as_ref() {
        for (key, value) in state {
            payload.insert(key.clone(), value.clone());
        }
        if !payload.contains_key("previousPage") {
            let derived_prev = payload
                .get("pageTrail")
                .and_then(Value::as_array)
                .and_then(|trail| {
                    if trail.len() >= 2 {
                        trail[trail.len() - 2].as_str().map(str::to_owned)
                    } else {
                        None
                    }
                });
            if let Some(prev) = derived_prev {
                payload.insert("previousPage".to_string(), json!(prev));
            }
        }
        if payload.contains_key("currentPage") {
            if let Some(entered_ms) = session.page_entered_session_ms {
                payload.insert(
                    "currentPageDurationMs".to_string(),
                    json!(duration_ms.saturating_sub(entered_ms)),
                );
            }
        }
    }
    payload.insert("reason".to_string(), json!(reason));
    payload.insert("recovered".to_string(), json!(recovered));
    payload.insert("endTimeEstimated".to_string(), json!(recovered));
    payload.insert("sessionDurationMs".to_string(), json!(duration_ms));
    payload.insert(
        "snapshotSeq".to_string(),
        json!(session.snapshot_seq.saturating_add(1)),
    );
    if let Some(sess_seq) = session.session_seq.filter(|&v| v >= 1) {
        payload.insert("sessionSeq".to_string(), json!(sess_seq));
    }
    event["payload"] = Value::Object(payload);
    event
}

fn push_session_end(
    inner: &Inner,
    config: &Config,
    candidate: &mut Vec<Value>,
    event: Value,
) -> Result<(), String> {
    if candidate
        .iter()
        .any(|queued| event_id_of(queued) == event_id_of(&event))
    {
        return Ok(());
    }
    if candidate.len() >= config.queue_limit {
        let index = candidate
            .iter()
            .position(|queued| {
                event_id_of(queued).is_some_and(|id| !inner.active_event_ids.contains(id))
            })
            .ok_or_else(|| "native_event_queue_full".to_string())?;
        candidate.remove(index);
    }
    candidate.push(event);
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct JournalOperation {
    sequence: u64,
    put: Vec<Value>,
    remove: Vec<String>,
    session: Option<Session>,
}

struct EventJournal {
    sequence: u64,
    operations: usize,
    committed: HashMap<String, String>,
}

impl EventJournal {
    fn new(queue: &[Value], sequence: u64, operations: usize) -> Self {
        Self {
            sequence,
            operations,
            committed: queue
                .iter()
                .filter_map(|event| {
                    Some((
                        event_id_of(event)?.to_owned(),
                        event["contextId"].as_str().unwrap_or_default().to_owned(),
                    ))
                })
                .collect(),
        }
    }
}

fn journal_directory(path: &Path) -> PathBuf {
    path.with_extension("journal")
}

fn load_journal_state(path: &Path) -> Result<(Vec<Value>, Option<Session>, u64, usize), String> {
    let (mut queue, mut session, mut sequence) = if path.exists() {
        let bytes = fs::read(path).map_err(|error| format!("native_event_read_failed:{error}"))?;
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "native_event_storage_invalid".to_string())?;
        if value.is_array() {
            (
                serde_json::from_value(value).map_err(|_| "native_event_storage_invalid")?,
                None,
                0,
            )
        } else {
            let state: StoredState =
                serde_json::from_value(value).map_err(|_| "native_event_storage_invalid")?;
            if !matches!(state.version, 2 | 3) {
                return Err("native_event_storage_version_invalid".into());
            }
            (state.events, state.session, state.sequence)
        }
    } else {
        (Vec::new(), None, 0)
    };
    let directory = journal_directory(path);
    let mut operations = 0;
    if directory.exists() {
        let mut files = fs::read_dir(&directory)
            .map_err(|error| format!("native_event_read_failed:{error}"))?
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|file| {
                file.extension()
                    .is_some_and(|extension| extension == "json")
            })
            .collect::<Vec<_>>();
        files.sort();
        for file in files {
            let operation: JournalOperation = serde_json::from_slice(
                &fs::read(file).map_err(|error| format!("native_event_read_failed:{error}"))?,
            )
            .map_err(|_| "native_event_storage_invalid")?;
            if operation.sequence <= sequence {
                continue;
            }
            let removed: HashSet<_> = operation.remove.iter().map(String::as_str).collect();
            queue.retain(|event| !event_id_of(event).is_some_and(|id| removed.contains(id)));
            for event in operation.put {
                let id = valid_event_id(&event)?;
                if let Some(index) = queue.iter().position(|old| event_id_of(old) == Some(&id)) {
                    queue[index] = event;
                } else {
                    queue.push(event);
                }
            }
            session = operation.session;
            sequence = operation.sequence;
            operations += 1;
        }
    }
    for event in &queue {
        valid_event_id(event)?;
    }
    if let Some(session) = session.as_ref() {
        valid_event_id(&session.event)?;
        if session.started_at_ms == 0 || session.event["eventType"] != "session_end" {
            return Err("invalid_native_session".into());
        }
    }
    Ok((queue, session, sequence, operations))
}

fn load_state(path: &Path) -> Result<(Vec<Value>, Option<Session>), String> {
    load_journal_state(path).map(|(events, session, _, _)| (events, session))
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
fn session_durable_eq(a: &Session, b: &Session) -> bool {
    a.started_at_ms == b.started_at_ms
        && a.last_seen_ms == b.last_seen_ms
        && a.open == b.open
        && a.has_end == b.has_end
        && a.duration_ms == b.duration_ms
        && a.page_entered_session_ms == b.page_entered_session_ms
        && a.snapshot_seq == b.snapshot_seq
        && a.session_seq == b.session_seq
        && a.session_state == b.session_state
        && a.event == b.event
}

fn persist_incremental(
    config: &Config,
    queue: &[Value],
    session: Option<&Session>,
) -> Result<u64, String> {
    if config.path.exists() && !config.path.is_file() {
        return Err("native_event_path_invalid".into());
    }
    let mut journal = config
        .journal
        .lock()
        .map_err(|_| "native_event_lock_poisoned")?;
    let mut current = HashMap::with_capacity(queue.len());
    let mut put = Vec::new();
    for event in queue {
        let id = valid_event_id(event)?;
        let context = event["contextId"].as_str().unwrap_or_default();
        if journal.committed.get(&id).map(String::as_str) != Some(context) {
            put.push(event.clone());
        }
        current.insert(id, context.to_owned());
    }
    let remove = journal
        .committed
        .keys()
        .filter(|id| !current.contains_key(*id))
        .cloned()
        .collect();
    append_operation(config, &mut journal, put, remove, session)?;
    journal.committed = current;
    let revision = journal.sequence;
    compact_if_needed(config, &mut journal, queue, session);
    Ok(revision)
}

fn persist_session_only(
    config: &Config,
    session: Option<&Session>,
    queue_snapshot: impl FnOnce() -> Vec<Value>,
) -> Result<u64, String> {
    if config.path.exists() && !config.path.is_file() {
        return Err("native_event_path_invalid".into());
    }
    let mut journal = config
        .journal
        .lock()
        .map_err(|_| "native_event_lock_poisoned")?;
    append_operation(config, &mut journal, Vec::new(), Vec::new(), session)?;
    let revision = journal.sequence;
    if journal.operations >= 256 {
        let snapshot = queue_snapshot();
        compact_if_needed(config, &mut journal, &snapshot, session);
    }
    Ok(revision)
}

fn append_operation(
    config: &Config,
    journal: &mut EventJournal,
    put: Vec<Value>,
    remove: Vec<String>,
    session: Option<&Session>,
) -> Result<(), String> {
    let next_sequence = journal.sequence + 1;
    let operation = JournalOperation {
        sequence: next_sequence,
        put,
        remove,
        session: session.cloned(),
    };
    let bytes = serde_json::to_vec(&operation).map_err(|_| "native_event_encoding_failed")?;
    commit_bytes(
        &journal_directory(&config.path).join(format!("{:020}.json", next_sequence)),
        &bytes,
    )?;
    journal.sequence = next_sequence;
    journal.operations += 1;
    Ok(())
}

fn persist_new_event(
    config: &Config,
    event: &Value,
    session: Option<&Session>,
    queue_snapshot: impl FnOnce() -> Vec<Value>,
) -> Result<u64, String> {
    if config.path.exists() && !config.path.is_file() {
        return Err("native_event_path_invalid".into());
    }
    let mut journal = config
        .journal
        .lock()
        .map_err(|_| "native_event_lock_poisoned")?;
    append_operation(
        config,
        &mut journal,
        vec![event.clone()],
        Vec::new(),
        session,
    )?;
    journal.committed.insert(
        valid_event_id(event)?,
        event["contextId"].as_str().unwrap_or_default().to_owned(),
    );
    let revision = journal.sequence;
    if journal.operations >= 256 {
        let snapshot = queue_snapshot();
        compact_if_needed(config, &mut journal, &snapshot, session);
    }
    Ok(revision)
}

fn compact_if_needed(
    config: &Config,
    journal: &mut EventJournal,
    queue: &[Value],
    session: Option<&Session>,
) {
    if journal.operations < 256 {
        return;
    }
    journal.operations = 0;
    let snapshot =
        json!({"version":3,"sequence":journal.sequence,"events":queue,"session":session});
    if let Ok(bytes) = serde_json::to_vec(&snapshot) {
        if commit_bytes(&config.path, &bytes).is_ok() {
            let directory = journal_directory(&config.path);
            let retired = directory.with_extension(format!("retired-{}", journal.sequence));
            if fs::rename(&directory, &retired).is_ok() {
                thread::spawn(move || {
                    let _ = fs::remove_dir_all(retired);
                });
            }
        }
    }
}

fn persist_state(path: &Path, queue: &[Value], session: Option<&Session>) -> Result<(), String> {
    if queue.is_empty() && session.is_none() {
        return remove_queue(path);
    }
    let bytes = serde_json::to_vec(&json!({"version":2,"events":queue,"session":session}))
        .map_err(|_| "native_event_encoding_failed")?;
    commit_bytes(path, &bytes)?;
    let _ = fs::remove_dir_all(journal_directory(path));
    Ok(())
}

#[cfg(test)]
type CommitBytesHook = Arc<dyn Fn(&Path) + Send + Sync>;

#[cfg(test)]
static COMMIT_BYTES_HOOKS: Mutex<Option<HashMap<PathBuf, CommitBytesHook>>> = Mutex::new(None);

#[cfg(test)]
struct CommitHookGuard(PathBuf);

#[cfg(test)]
impl CommitHookGuard {
    fn install(dir: PathBuf, hook: CommitBytesHook) -> Self {
        let mut guard = COMMIT_BYTES_HOOKS.lock().unwrap();
        guard.get_or_insert_with(HashMap::new).insert(dir.clone(), hook);
        Self(dir)
    }
}

#[cfg(test)]
impl Drop for CommitHookGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = COMMIT_BYTES_HOOKS.lock() {
            if let Some(map) = guard.as_mut() {
                map.remove(&self.0);
            }
        }
    }
}

fn commit_bytes(path: &Path, encoded: &[u8]) -> Result<(), String> {
    #[cfg(test)]
    {
        let matched = COMMIT_BYTES_HOOKS.lock().ok().and_then(|guard| {
            guard.as_ref().and_then(|map| {
                map.iter()
                    .find(|(dir, _)| path.starts_with(dir))
                    .map(|(_, hook)| Arc::clone(hook))
            })
        });
        if let Some(hook) = matched {
            hook(path);
        }
    }
    let parent = path
        .parent()
        .ok_or_else(|| "native_event_path_invalid".to_string())?;
    let parent_existed = parent.exists();
    fs::create_dir_all(parent).map_err(|error| format!("native_event_directory_failed:{error}"))?;
    if !parent_existed {
        if let Some(grandparent) = parent.parent() {
            sync_parent(grandparent);
        }
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let temporary = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("events"),
        nonce
    ));
    let write_result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| format!("native_event_temp_open_failed:{error}"))?;
        file.write_all(encoded)
            .map_err(|error| format!("native_event_write_failed:{error}"))?;
        file.sync_all()
            .map_err(|error| format!("native_event_sync_failed:{error}"))?;
        fs::rename(&temporary, path)
            .map_err(|error| format!("native_event_commit_failed:{error}"))?;
        sync_parent(parent);
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    write_result
}

fn remove_queue(path: &Path) -> Result<(), String> {
    let directory = journal_directory(path);
    if directory.exists() {
        fs::remove_dir_all(&directory)
            .map_err(|error| format!("native_event_remove_failed:{error}"))?;
    }
    if path.exists() {
        fs::remove_file(path).map_err(|error| format!("native_event_remove_failed:{error}"))?;
        if let Some(parent) = path.parent() {
            sync_parent(parent);
        }
    }
    if let (Some(parent), Some(stem)) = (
        path.parent(),
        path.file_stem().and_then(|value| value.to_str()),
    ) {
        if let Ok(entries) = fs::read_dir(parent) {
            for entry in entries.filter_map(Result::ok) {
                if entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(&format!("{stem}.retired-"))
                {
                    if let Err(error) = fs::remove_dir_all(entry.path()) {
                        if error.kind() != std::io::ErrorKind::NotFound {
                            return Err(format!("native_event_remove_failed:{error}"));
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

fn sync_parent(parent: &Path) {
    if let Ok(directory) = File::open(parent) {
        let _ = directory.sync_all();
    }
}

mod platform_support {
    pub(super) struct BackgroundTask(Option<usize>);

    impl Drop for BackgroundTask {
        fn drop(&mut self) {
            if let Some(identifier) = self.0.take() {
                end_ios_background_task(identifier);
            }
        }
    }

    pub(super) fn begin_background_task(platform: &str) -> BackgroundTask {
        BackgroundTask(if platform == "ios" {
            begin_ios_background_task()
        } else {
            None
        })
    }

    #[cfg(target_os = "ios")]
    fn begin_ios_background_task() -> Option<usize> {
        unsafe extern "C" {
            fn gamealgo_godot_begin_background_task() -> usize;
        }
        let identifier = unsafe { gamealgo_godot_begin_background_task() };
        (identifier != 0).then_some(identifier)
    }

    #[cfg(not(target_os = "ios"))]
    fn begin_ios_background_task() -> Option<usize> {
        None
    }

    #[cfg(target_os = "ios")]
    fn end_ios_background_task(identifier: usize) {
        unsafe extern "C" {
            fn gamealgo_godot_end_background_task(identifier: usize);
        }
        unsafe {
            gamealgo_godot_end_background_task(identifier);
        }
    }

    #[cfg(not(target_os = "ios"))]
    fn end_ios_background_task(_identifier: usize) {}

    #[cfg(target_os = "android")]
    pub(super) fn log(message: &str) {
        use std::ffi::{CString, c_char};
        #[link(name = "log")]
        unsafe extern "C" {
            fn __android_log_write(priority: i32, tag: *const c_char, text: *const c_char) -> i32;
        }
        if let (Ok(tag), Ok(text)) = (CString::new("GameAlgoSDK"), CString::new(message)) {
            unsafe {
                __android_log_write(4, tag.as_ptr(), text.as_ptr());
            }
        }
    }

    #[cfg(target_os = "ios")]
    pub(super) fn log(message: &str) {
        use std::ffi::{CString, c_char, c_void};
        #[link(name = "objc")]
        unsafe extern "C" {
            fn objc_getClass(name: *const c_char) -> *mut c_void;
            fn sel_registerName(name: *const c_char) -> *mut c_void;
            fn objc_msgSend();
        }
        #[link(name = "Foundation", kind = "framework")]
        unsafe extern "C" {
            fn NSLog(format: *mut c_void, ...);
        }
        unsafe {
            let Ok(class_name) = CString::new("NSString") else {
                return;
            };
            let Ok(selector_name) = CString::new("stringWithUTF8String:") else {
                return;
            };
            let Ok(format_text) = CString::new("%@") else {
                return;
            };
            let Ok(message_text) = CString::new(message) else {
                return;
            };
            let class = objc_getClass(class_name.as_ptr());
            if class.is_null() {
                return;
            }
            let make_string: extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let selector = sel_registerName(selector_name.as_ptr());
            let format = make_string(class, selector, format_text.as_ptr());
            let text = make_string(class, selector, message_text.as_ptr());
            if !format.is_null() && !text.is_null() {
                NSLog(format, text);
            }
        }
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub(super) fn log(message: &str) {
        eprintln!("{message}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(id: &str, session: &str, context: &str) -> Value {
        json!({
            "eventId": id,
            "contextId": context,
            "userId": "user",
            "sessionId": session,
            "eventType": "ad_view",
            "isDebug": false,
            "timestamp": "2026-01-01T00:00:00.000Z",
            "createdLocalAt": "2026-01-01T08:00:00.000+08:00",
            "payload": {}
        })
    }

    fn temporary_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "gamealgo-godot-{name}-{}-{}.json",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ))
    }

    fn configured(path: &Path) -> EventBackend {
        let backend = EventBackend::new();
        assert!(backend.configure(
            path.to_str().unwrap(),
            "https://gamealgo.example/v1/events/batch",
            "ga_live_test",
            100,
            1000,
            "android"
        ));
        backend
    }

    fn test_flush(
        backend: &EventBackend,
        post: impl FnMut(&Config, &[Value], Duration) -> Result<usize, String>,
    ) -> Value {
        let (job_id, generation) = reserve_test_flush(backend);
        run_flush_with_post(
            Arc::clone(&backend.inner),
            Arc::clone(&backend.write_lock),
            job_id,
            generation,
            post,
        );
        serde_json::from_str(&backend.result_json(i64::try_from(job_id).unwrap())).unwrap()
    }

    // Reserve a worker without making HTTP requests. Lifecycle-triggered flush
    // calls coalesce into this job; the test can then supply its own transport.
    fn reserve_test_flush(backend: &EventBackend) -> (u64, u64) {
        let mut inner = backend.lock().unwrap();
        assert!(inner.active.is_none());
        let id = inner.next_job_id;
        inner.next_job_id += 1;
        let generation = inner.generation;
        inner.active = Some(ActiveJob {
            id,
            generation,
            deadline: Instant::now() + Duration::from_secs(5),
        });
        (id, generation)
    }

    #[test]
    fn incremental_records_only_encode_changes_and_compaction_skips_old_records() {
        let path = temporary_path("incremental");
        let backend = configured(&path);
        let initial = (0..250)
            .map(|id| event(&format!("event-{id}"), "session", "ctx"))
            .collect::<Vec<_>>();
        assert!(backend.import_events(&serde_json::to_string(&initial).unwrap()));
        let before = fs::read(&path).ok();
        let delta: Value = serde_json::from_str(
            &backend.enqueue_delta(&event("tail", "session", "ctx").to_string()),
        )
        .unwrap();
        assert_eq!(delta["ok"], true);
        assert_eq!(delta["previous"], 1);
        assert_eq!(delta["revision"], 2);
        assert_eq!(fs::read(&path).ok(), before);
        let record: JournalOperation = serde_json::from_slice(
            &fs::read(journal_directory(&path).join("00000000000000000002.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(record.put.len(), 1);
        assert!(record.remove.is_empty());
        assert_eq!(configured(&path).pending_count(), 251);
        for id in 0..260 {
            assert!(backend.enqueue(&event(&format!("later-{id}"), "session", "ctx").to_string()));
        }
        assert!(path.exists());
        let stale = JournalOperation {
            sequence: 1,
            put: vec![event("must-not-reappear", "session", "ctx")],
            remove: vec![],
            session: None,
        };
        fs::write(
            journal_directory(&path).join("00000000000000000001.json"),
            serde_json::to_vec(&stale).unwrap(),
        )
        .unwrap();
        let restored = configured(&path);
        assert_eq!(restored.pending_count(), 511);
        assert!(!restored.snapshot_json().contains("must-not-reappear"));
        fs::write(
            journal_directory(&path).join(".interrupted.tmp"),
            "truncated",
        )
        .unwrap();
        assert_eq!(configured(&path).pending_count(), 511);
        assert!(backend.clear());
    }

    #[test]
    fn enqueue_deltas_detect_changes_outside_the_script_mirror() {
        let path = temporary_path("delta");
        let backend = configured(&path);
        let first: Value = serde_json::from_str(
            &backend.enqueue_delta(&event("first", "session", "").to_string()),
        )
        .unwrap();
        assert_eq!(first["previous"], 0);
        assert_eq!(first["revision"], 1);
        assert!(backend.bind_context("session", "ctx"));
        let next: Value = serde_json::from_str(
            &backend.enqueue_delta(&event("second", "session", "ctx").to_string()),
        )
        .unwrap();
        assert_eq!(next["previous"], 2);
        let state: Value = serde_json::from_str(&backend.snapshot_state_json()).unwrap();
        assert_eq!(state["revision"], 3);
        assert_eq!(state["events"].as_array().unwrap().len(), 2);
        assert_eq!(state["events"][0]["contextId"], "ctx");
        assert!(backend.clear());
    }

    fn durable_bytes(path: &Path) -> Vec<u8> {
        let mut bytes = fs::read(path).unwrap_or_default();
        let directory = journal_directory(path);
        if let Ok(entries) = fs::read_dir(directory) {
            let mut paths = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .collect::<Vec<_>>();
            paths.sort();
            for path in paths {
                bytes.extend(fs::read(path).unwrap());
            }
        }
        bytes
    }

    fn block_storage(path: &Path) -> Option<Vec<u8>> {
        let saved = fs::read(path).ok();
        if saved.is_some() {
            fs::remove_file(path).unwrap();
        }
        fs::create_dir(path).unwrap();
        saved
    }

    fn restore_storage(path: &Path, saved: Option<Vec<u8>>) {
        fs::remove_dir(path).unwrap();
        if let Some(bytes) = saved {
            fs::write(path, bytes).unwrap();
        }
    }

    #[test]
    fn batch_completion_matches_shared_maker_and_gdscript_fixtures() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../protocol/fixtures/event-batch-ack.json"
        ))
        .unwrap();
        let batch_size = fixture["batchSize"].as_u64().unwrap() as usize;
        for case in fixture["cases"].as_array().unwrap() {
            let result = accepted_batch_count(&case["response"], batch_size);
            assert_eq!(
                result.is_ok(),
                case["terminal"].as_bool().unwrap(),
                "{}: {result:?}",
                case["name"]
            );
            if let Ok(accepted) = result {
                assert_eq!(
                    accepted,
                    case["accepted"].as_u64().unwrap() as usize,
                    "{}",
                    case["name"]
                );
            }
        }
    }

    #[test]
    fn positive_partial_batch_is_removed_without_replaying_or_losing_new_events() {
        let path = temporary_path("partial-batch");
        let backend = configured(&path);
        backend.lock().unwrap().config.as_mut().unwrap().max_batch = 2;
        for id in ["first", "second"] {
            assert!(backend.enqueue(&event(id, "session", "context").to_string()));
        }
        let mut sent = Vec::new();
        let result = test_flush(&backend, |_, batch, _| {
            sent.push(
                batch
                    .iter()
                    .map(|e| e["eventId"].as_str().unwrap().to_owned())
                    .collect::<Vec<_>>(),
            );
            if sent.len() == 1 {
                // Enqueue while the first batch is in flight. Completing that
                // batch must not discard this unrelated new event.
                assert!(backend.enqueue(&event("third", "session", "context").to_string()));
            }
            accepted_batch_count(&json!({"ok": true, "accepted": 1}), batch.len())
        });
        assert_eq!(sent, vec![vec!["first", "second"], vec!["third"]]);
        assert_eq!(result["ok"], true);
        assert_eq!(result["accepted"], 2); // not the three dequeued events
        assert_eq!(result["remaining"], 0);
        assert_eq!(
            result["acked_event_ids"],
            json!(["first", "second", "third"])
        );
        assert_eq!(configured(&path).pending_count(), 0);
    }

    #[test]
    fn zero_with_complete_rejections_is_terminal_but_zero_without_them_retries() {
        let path = temporary_path("zero-batch");
        let backend = configured(&path);
        let events = vec![
            event("first", "session", "context"),
            event("second", "session", "context"),
        ];
        assert!(backend.import_events(&serde_json::to_string(&events).unwrap()));
        let result = test_flush(&backend, |_, batch, _| {
            accepted_batch_count(&json!({"ok": true, "accepted": 0}), batch.len())
        });
        assert_eq!(result["ok"], false);
        assert_eq!(result["error"], "accepted_count_mismatch");
        assert_eq!(result["remaining"], 2);
        assert_eq!(load_state(&path).unwrap().0, events);
        let result = test_flush(&backend, |_, batch, _| {
            accepted_batch_count(
                &json!({"ok": true, "accepted": 0,
                "rejected": [{"index": 0}, {"index": 1}]}),
                batch.len(),
            )
        });
        assert_eq!(result["ok"], true);
        assert_eq!(result["accepted"], 0);
        assert_eq!(result["remaining"], 0);
        assert_eq!(configured(&path).pending_count(), 0);
    }

    #[test]
    fn later_network_failure_preserves_only_the_unfinished_batch_across_restart() {
        let path = temporary_path("partial-then-timeout");
        let backend = configured(&path);
        backend.lock().unwrap().config.as_mut().unwrap().max_batch = 2;
        for id in ["first", "second", "third", "fourth"] {
            assert!(backend.enqueue(&event(id, "session", "context").to_string()));
        }
        let mut calls = 0;
        let result = test_flush(&backend, |_, batch, _| {
            calls += 1;
            if calls == 1 {
                accepted_batch_count(&json!({"ok": true, "accepted": 1}), batch.len())
            } else {
                Err("timeout".to_string())
            }
        });
        assert_eq!(calls, 2);
        assert_eq!(result["ok"], false);
        assert_eq!(result["timed_out"], true);
        assert_eq!(result["accepted"], 1);
        assert_eq!(result["acked_event_ids"], json!(["first", "second"]));
        assert_eq!(result["remaining"], 2);
        let restored = configured(&path);
        let result = test_flush(&restored, |_, batch, _| {
            assert_eq!(
                batch
                    .iter()
                    .map(|e| e["eventId"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                vec!["third", "fourth"]
            );
            accepted_batch_count(&json!({"ok": true, "accepted": 1}), batch.len())
        });
        assert_eq!(result["ok"], true);
        assert_eq!(result["accepted"], 1);
        assert_eq!(result["remaining"], 0);
    }

    #[test]
    fn partial_batch_local_commit_failure_keeps_the_durable_queue_for_retry() {
        let path = temporary_path("partial-commit");
        let backend = configured(&path);
        assert!(backend.enqueue(&event("first", "session", "context").to_string()));
        assert!(backend.enqueue(&event("second", "session", "context").to_string()));
        let saved = block_storage(&path);
        let result = test_flush(&backend, |_, batch, _| {
            accepted_batch_count(&json!({"ok": true, "accepted": 1}), batch.len())
        });
        assert_eq!(result["ok"], false);
        assert_eq!(result["accepted"], 1);
        assert_eq!(result["remaining"], 2);
        assert!(
            result["error"]
                .as_str()
                .unwrap()
                .starts_with("server_acked_local_commit_failed:")
        );
        restore_storage(&path, saved);
        assert_eq!(configured(&path).pending_count(), 2);
        assert!(
            test_flush(&backend, |_, batch, _| accepted_batch_count(
                &json!({"ok": true, "accepted": 1}),
                batch.len()
            ))["ok"]
                .as_bool()
                .unwrap()
        );
        assert_eq!(configured(&path).pending_count(), 0);
    }

    fn session_event(id: &str, session: &str, context: &str) -> Value {
        let mut value = event(id, session, context);
        value["eventType"] = json!("session_end");
        value
    }

    fn heartbeat(backend: &EventBackend, foreground: bool, now_ms: i64, id: &str) {
        {
            let mut inner = backend.inner.lock().unwrap();
            inner.test_now = Some(inner.test_clock_origin + Duration::from_millis(now_ms as u64));
        }
        assert!(
            backend.lifecycle(
                foreground,
                now_ms,
                "2026-10-21T04:00:01.000Z",
                "2026-10-21T12:00:01.000+08:00",
                id
            ),
            "{}",
            backend.last_error()
        );
    }

    #[test]
    fn session_end_reentry_is_shared_by_manual_and_lifecycle_and_does_not_slide() {
        let path = temporary_path("session-end-reentry");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("automatic", "session", "ctx").to_string(),
            1000
        ));
        heartbeat(&backend, true, 2000, "unused");
        assert!(backend.enqueue(&session_event("manual", "session", "ctx").to_string()));
        let (job_id, generation) = reserve_test_flush(&backend);
        heartbeat(&backend, false, 2200, "unused");
        let duplicate: Value = serde_json::from_str(
            &backend.enqueue_delta(&session_event("manual-again", "session", "ctx").to_string()),
        )
        .unwrap();
        assert_eq!(duplicate["duplicate"], true);
        assert_eq!(backend.pending_count(), 1);
        run_flush_with_post(
            Arc::clone(&backend.inner),
            Arc::clone(&backend.write_lock),
            job_id,
            generation,
            |_, batch, _| Ok(batch.len()),
        );
        let ack: Value = serde_json::from_str(&backend.result_json(job_id as i64)).unwrap();
        assert_eq!(ack["ok"], true);
        heartbeat(&backend, true, 2400, "rapid-resume");
        heartbeat(&backend, false, 2500, "unused");
        assert_eq!(backend.pending_count(), 0, "ACK does not disable the guard");
        assert!(
            !load_state(&path).unwrap().1.unwrap().open,
            "suppressed ends still close the durable marker"
        );
        heartbeat(&backend, true, 2900, "next-edge");
        heartbeat(&backend, false, 3000, "unused");
        assert_eq!(
            backend.pending_count(),
            1,
            "the original one-second window does not slide"
        );
        let duplicate: Value = serde_json::from_str(
            &backend
                .enqueue_delta(&session_event("manual-after-auto", "session", "ctx").to_string()),
        )
        .unwrap();
        assert_eq!(duplicate["duplicate"], true);
        assert!(backend.start_session(&session_event("next-end", "next", "ctx").to_string(), 3000));
        assert!(backend.enqueue(&session_event("new-session-manual", "next", "ctx").to_string()));
        assert_eq!(
            backend.pending_count(),
            2,
            "a new session is never throttled by the previous one"
        );
    }

    #[test]
    fn failed_session_end_commit_does_not_consume_the_reentry_window() {
        let path = temporary_path("failed-end-reentry");
        let backend = configured(&path);
        let saved = block_storage(&path);
        assert!(!backend.enqueue(&session_event("failed", "session", "ctx").to_string()));
        restore_storage(&path, saved);
        let retry: Value = serde_json::from_str(
            &backend.enqueue_delta(&session_event("retry", "session", "ctx").to_string()),
        )
        .unwrap();
        assert_eq!(retry["duplicate"], false);
        assert_eq!(backend.pending_count(), 1);
    }

    #[test]
    fn live_rotation_closes_the_old_session_and_commits_the_new_marker_atomically() {
        for platform in ["android", "ios"] {
            let path = temporary_path(&format!("rotate-{platform}"));
            let backend = EventBackend::new();
            assert!(backend.configure(
                path.to_str().unwrap(),
                "https://gamealgo.invalid/v1/events/batch",
                "ga_live_test",
                100,
                1000,
                platform,
            ));
            let mut old = session_event("old-end", "old-session", "");
            old["userId"] = json!("old-user");
            old["accountUserId"] = json!("old-account");
            old["isDebug"] = json!(true);
            assert!(backend.start_session(&old.to_string(), 1000));
            assert!(backend.bind_context("old-session", "old-context"));
            assert!(backend.enqueue(&event("gameplay", "old-session", "old-context").to_string()));
            // A Godot pause/resume need not be a true process-background edge.
            heartbeat(&backend, true, 1500, "unused");
            assert_eq!(backend.pending_count(), 1);
            let mut next = session_event("new-end", "new-session", "");
            next["timestamp"] = json!("2026-10-23T01:02:03.000Z");
            next["createdLocalAt"] = json!("2026-10-23T09:02:03.000+08:00");
            assert!(backend.start_session(&next.to_string(), 4000));
            let (queue, session) = load_state(&path).unwrap();
            assert_eq!(queue.len(), 2);
            assert_eq!(queue[0]["eventId"], "gameplay");
            assert_eq!(queue[1]["eventId"], "old-end");
            assert_eq!(queue[1]["sessionId"], "old-session");
            assert_eq!(queue[1]["contextId"], "old-context");
            assert_eq!(queue[1]["userId"], "old-user");
            assert_eq!(queue[1]["accountUserId"], "old-account");
            assert_eq!(queue[1]["isDebug"], true);
            assert_eq!(queue[1]["timestamp"], next["timestamp"]);
            assert_eq!(queue[1]["createdLocalAt"], next["createdLocalAt"]);
            assert_eq!(queue[1]["payload"]["reason"], "new_session");
            assert_eq!(queue[1]["payload"]["sessionDurationMs"], 500);
            assert_eq!(queue[1]["payload"]["recovered"], false);
            assert_eq!(queue[1]["payload"]["endTimeEstimated"], false);
            let session = session.unwrap();
            assert_eq!(session.event, next);
            assert_eq!(session.started_at_ms, 4000);
            assert!(session.open && !session.has_end);

            // Killing the process after the switch must not erase either end.
            let restored = configured(&path);
            assert!(restored.start_session(
                &session_event("third-end", "third-session", "").to_string(),
                9000,
            ));
            let queue: Vec<Value> = serde_json::from_str(&restored.snapshot_json()).unwrap();
            assert_eq!(
                queue.iter().filter(|e| e["eventId"] == "old-end").count(),
                1
            );
            assert_eq!(
                queue.iter().filter(|e| e["eventId"] == "new-end").count(),
                1
            );
            assert!(restored.clear());
        }
    }

    #[test]
    fn rotation_preserves_unbound_context_and_network_failure_does_not_undo_the_switch() {
        let path = temporary_path("rotate-offline");
        let backend = configured(&path);
        assert!(backend.start_session(&session_event("old-end", "old", "").to_string(), 1000));
        assert!(backend.start_session(&session_event("new-end", "new", "").to_string(), 2000));
        let blocked = test_flush(&backend, |_, _, _| panic!("unbound end must not be posted"));
        assert_eq!(blocked["error"], "context_not_ready");
        assert!(backend.bind_context("new", "new-context"));
        let queue: Vec<Value> = serde_json::from_str(&backend.snapshot_json()).unwrap();
        assert_eq!(queue[0]["contextId"], "");
        assert!(backend.bind_context("old", "old-context"));
        let failed = test_flush(&backend, |_, batch, _| {
            assert_eq!(batch[0]["sessionId"], "old");
            assert_eq!(batch[0]["contextId"], "old-context");
            Err("timeout".to_string())
        });
        assert_eq!(failed["ok"], false);
        assert_eq!(failed["remaining"], 1);
        let (queue, session) = load_state(&path).unwrap();
        assert_eq!(queue[0]["eventId"], "old-end");
        assert_eq!(session.unwrap().event["sessionId"], "new");
        let result = test_flush(&backend, |_, batch, _| {
            assert_eq!(batch[0]["eventId"], "old-end");
            Ok(batch.len())
        });
        assert_eq!(result["remaining"], 0);
        assert!(backend.clear());
    }

    #[test]
    fn rotation_after_background_ack_and_resume_does_not_extend_the_old_duration() {
        let path = temporary_path("rotate-after-ack");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("old-end", "old", "context").to_string(),
            1000
        ));
        let (job_id, generation) = reserve_test_flush(&backend);
        heartbeat(&backend, false, 2000, "unused");
        run_flush_with_post(
            Arc::clone(&backend.inner),
            Arc::clone(&backend.write_lock),
            job_id,
            generation,
            |_, batch, _| {
                assert_eq!(batch[0]["payload"]["sessionDurationMs"], 0);
                Ok(batch.len())
            },
        );
        assert_eq!(backend.pending_count(), 0);
        heartbeat(&backend, true, 3_600_000, "rearmed-end");
        assert!(backend.lock().unwrap().session.as_ref().unwrap().open);
        assert!(backend.start_session(&session_event("new-end", "new", "").to_string(), 3_601_000));
        let (queue, session) = load_state(&path).unwrap();
        assert!(queue.is_empty()); // no duplicate old end including the hour away
        assert_eq!(session.unwrap().event["sessionId"], "new");
        assert!(backend.clear());
    }

    #[test]
    fn rotation_after_a_manual_end_keeps_its_original_timestamp_and_duration() {
        let path = temporary_path("rotate-after-manual-end");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("native-end", "old", "context").to_string(),
            1000
        ));
        let mut manual = session_event("manual-end", "old", "context");
        manual["payload"] = json!({"sessionDurationMs": 500});
        assert!(backend.enqueue(&manual.to_string()));
        assert!(backend.start_session(&session_event("new-end", "new", "").to_string(), 9000));
        assert_eq!(load_state(&path).unwrap().0, vec![manual]);
        assert!(backend.clear());
    }

    #[test]
    fn live_rotation_commit_failure_preserves_the_old_session_for_a_single_retry() {
        let path = temporary_path("rotate-commit-failure");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("old-end", "old", "context").to_string(),
            1000
        ));
        assert!(backend.enqueue(&event("gameplay", "old", "context").to_string()));
        let durable_before = durable_bytes(&path);
        let saved = block_storage(&path);
        let next = session_event("new-end", "new", "").to_string();
        assert!(!backend.start_session(&next, 2000));
        assert_eq!(backend.pending_count(), 1);
        {
            let inner = backend.lock().unwrap();
            let previous = inner.session.as_ref().unwrap();
            assert_eq!(previous.event["sessionId"], "old");
            assert!(previous.open && !previous.has_end);
            assert!(inner.active.is_none());
        }
        restore_storage(&path, saved);
        assert_eq!(durable_bytes(&path), durable_before);
        assert!(backend.start_session(&next, 3000));
        let (queue, session) = load_state(&path).unwrap();
        assert_eq!(queue.len(), 2);
        assert_eq!(queue[1]["eventId"], "old-end");
        assert_eq!(queue[1]["payload"]["sessionDurationMs"], 0);
        assert_eq!(session.unwrap().event["sessionId"], "new");
        assert!(backend.clear());
    }

    #[test]
    fn rotation_during_upload_does_not_lose_the_old_end_when_the_batch_is_acked() {
        let path = temporary_path("rotate-inflight");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("old-end", "old", "context").to_string(),
            1000
        ));
        assert!(backend.enqueue(&event("gameplay", "old", "context").to_string()));
        let mut sent = Vec::new();
        let result = test_flush(&backend, |_, batch, _| {
            sent.push(batch[0]["eventId"].clone());
            if sent.len() == 1 {
                assert!(
                    backend.start_session(&session_event("new-end", "new", "").to_string(), 2000)
                );
            }
            Ok(batch.len())
        });
        assert_eq!(sent, vec![json!("gameplay"), json!("old-end")]);
        assert_eq!(result["remaining"], 0);
        assert_eq!(
            load_state(&path).unwrap().1.unwrap().event["sessionId"],
            "new"
        );
        assert!(backend.clear());
    }

    #[test]
    fn rotation_with_a_fully_inflight_queue_fails_without_overwriting_the_old_marker() {
        let path = temporary_path("rotate-full");
        let backend = configured(&path);
        backend.lock().unwrap().config.as_mut().unwrap().queue_limit = 1;
        assert!(backend.start_session(
            &session_event("old-end", "old", "context").to_string(),
            1000
        ));
        assert!(backend.enqueue(&event("gameplay", "old", "context").to_string()));
        let result = test_flush(&backend, |_, _, _| {
            let before = durable_bytes(&path);
            assert!(!backend.start_session(&session_event("new-end", "new", "").to_string(), 2000));
            assert_eq!(backend.last_error(), "native_event_queue_full");
            assert_eq!(durable_bytes(&path), before);
            assert_eq!(
                backend.lock().unwrap().session.as_ref().unwrap().event["sessionId"],
                "old"
            );
            Err("timeout".to_string())
        });
        assert_eq!(result["remaining"], 1);
        assert!(backend.clear());
    }

    #[test]
    fn restarting_the_same_live_session_is_a_noop() {
        let path = temporary_path("rotate-same-id");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("old-end", "same", "context").to_string(),
            1000
        ));
        let before = durable_bytes(&path);
        assert!(backend.start_session(&session_event("new-end", "same", "").to_string(), 9000));
        assert_eq!(durable_bytes(&path), before);
        assert_eq!(backend.pending_count(), 0);
        assert!(backend.clear());
    }

    #[test]
    fn pre_rotation_session_storage_remains_readable_for_recovery() {
        for open in [true, false] {
            let path = temporary_path("old-session-format");
            fs::write(
                &path,
                json!({
                    "version": 2, "events": [], "session": {
                        "event": session_event("old-end", "old", "context"),
                        "started_at_ms": 1000, "last_seen_ms": 2500, "open": open,
                    },
                })
                .to_string(),
            )
            .unwrap();
            let backend = configured(&path);
            assert!(backend.start_session(&session_event("new-end", "new", "").to_string(), 9000));
            assert_eq!(backend.pending_count(), i64::from(open));
            if open {
                let (queue, _) = load_state(&path).unwrap();
                assert_eq!(queue[0]["payload"]["sessionDurationMs"], 1500);
                assert_eq!(queue[0]["payload"]["reason"], "process_restart");
            }
            assert!(backend.clear());
        }
    }

    #[test]
    fn samples_recover_without_resume_and_only_checkpoints_are_durable() {
        let path = temporary_path("sampled-duration");
        let backend = configured(&path);
        assert!(backend.start_session(&session_event("end", "same", "ctx").to_string(), 1000));
        let initial = durable_bytes(&path);
        backend.sample_duration(true, 2000);
        backend.sample_duration(true, 43_000);
        assert_eq!(backend.duration_ms(), 2000); // never catch up a delayed callback
        for _ in 0..100 {
            assert_eq!(backend.foreground_time_ms(), 2000);
        }
        assert_eq!(durable_bytes(&path), initial); // sampling and reads never write
        heartbeat(&backend, false, 43_000, "unused");
        backend.sample_duration(false, 100_000);
        assert_eq!(backend.duration_ms(), 2000); // background handlers may still execute
        backend.sample_duration(true, 200_000); // omit the resume notification
        backend.sample_duration(true, 201_000);
        assert_eq!(backend.duration_ms(), 3000);
        heartbeat(&backend, true, 201_000, "rearmed-end");
        backend.sample_duration(true, 202_000);
        assert_eq!(backend.duration_ms(), 4000);
        let restored = configured(&path);
        assert!(restored.start_session(
            &session_event("new-end", "next", "ctx").to_string(),
            900_000
        ));
        let queue: Vec<Value> = serde_json::from_str(&restored.snapshot_json()).unwrap();
        let recovered = queue
            .iter()
            .find(|e| e["payload"]["reason"] == "process_restart")
            .unwrap();
        assert_eq!(recovered["payload"]["sessionDurationMs"], 3000);
        assert!(backend.start_session(
            &session_event("ignored", "same", "ctx2").to_string(),
            999_000
        ));
        assert_eq!(backend.duration_ms(), 4000); // same-ID metadata does not reset timing
        assert!(backend.start_session(
            &session_event("new-end", "next", "ctx").to_string(),
            999_000
        ));
        assert_eq!(backend.duration_ms(), 0);
        assert_eq!(
            backend.foreground_time_ms(),
            4000,
            "session rotation preserves the instance clock"
        );
        let start = backend.foreground_time_ms();
        backend.sample_duration(true, 1_000_000);
        assert_eq!(backend.foreground_time_ms() - start, 1000);
        assert_eq!(
            backend.duration_ms(),
            1000,
            "session duration is its clock delta"
        );
        heartbeat(&backend, false, 1_000_000, "unused");
        backend.sample_duration(true, 1_001_000); // no resume notification
        backend.sample_duration(true, 1_002_000);
        let before = backend.foreground_time_ms();
        assert!(backend.start_session(
            &session_event("third-end", "third", "ctx").to_string(),
            1_002_000
        ));
        backend.sample_duration(true, 1_003_000);
        assert_eq!(
            backend.foreground_time_ms(),
            before + 1000,
            "rotation preserves live sample state when resume was missed"
        );
        assert_eq!(
            restored.foreground_time_ms(),
            0,
            "recovery never restores process-local elapsed time"
        );
        assert!(backend.clear());
    }

    #[test]
    fn event_writes_between_heartbeats_save_matching_duration_and_observation_time() {
        let path = temporary_path("sample-event-persist");
        let backend = configured(&path);
        assert!(backend.start_session(&session_event("end", "old", "ctx").to_string(), 1000));
        backend.sample_duration_at(
            true,
            2000,
            "2026-10-30T00:00:02.000Z",
            "2026-10-30T08:00:02.000+08:00",
        );
        assert!(backend.enqueue(&event("ordinary", "old", "ctx").to_string()));
        let restored = configured(&path);
        assert!(
            restored.start_session(&session_event("new-end", "new", "ctx").to_string(), 900_000)
        );
        let queue: Vec<Value> = serde_json::from_str(&restored.snapshot_json()).unwrap();
        assert_eq!(queue[1]["payload"]["sessionDurationMs"], 1000);
        assert_eq!(queue[1]["timestamp"], "2026-10-30T00:00:02.000Z");
        assert!(restored.clear());
    }

    #[test]
    fn killed_session_recovers_original_identity_context_and_last_seen_time() {
        let path = temporary_path("killed-session");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("old-end", "old-session", "").to_string(),
            1000
        ));
        assert!(backend.bind_context("old-session", "old-context"));
        heartbeat(&backend, true, 3500, "unused");
        let restored = configured(&path);
        // Loading while consent is unresolved does not generate or upload data.
        heartbeat(&restored, false, 20_000, "unused");
        assert_eq!(restored.pending_count(), 0);
        assert!(restored.lock().unwrap().active.is_none());
        assert!(restored.start_session(
            &session_event("new-end", "new-session", "").to_string(),
            50_000
        ));
        let queue: Vec<Value> = serde_json::from_str(&restored.snapshot_json()).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0]["eventId"], "old-end");
        assert_eq!(queue[0]["sessionId"], "old-session");
        assert_eq!(queue[0]["contextId"], "old-context");
        assert_eq!(queue[0]["payload"]["sessionDurationMs"], 1000);
        assert_eq!(queue[0]["payload"]["reason"], "process_restart");
        assert_eq!(queue[0]["payload"]["endTimeEstimated"], true);
        assert_eq!(queue[0]["timestamp"], "2026-10-21T04:00:01.000Z");
        let again = configured(&path);
        assert!(again.start_session(
            &session_event("next-end", "next-session", "").to_string(),
            100_000
        ));
        let queue: Vec<Value> = serde_json::from_str(&again.snapshot_json()).unwrap();
        assert_eq!(
            queue.iter().filter(|e| e["eventId"] == "old-end").count(),
            1
        );
        assert!(again.clear());
    }

    #[test]
    fn every_background_reports_but_closed_sessions_do_not_recover_after_ack() {
        let path = temporary_path("background");
        let backend = configured(&path);
        assert!(backend.start_session(&session_event("end-1", "session", "").to_string(), 1000));
        // The app may already have reported; the process transition is allowed
        // to produce its own end, without a global sessionId deduplication rule.
        assert!(backend.enqueue(&session_event("app-end", "session", "").to_string()));
        heartbeat(&backend, false, 2000, "unused");
        heartbeat(&backend, true, 3000, "end-2");
        heartbeat(&backend, false, 4000, "unused");
        let queue: Vec<Value> = serde_json::from_str(&backend.snapshot_json()).unwrap();
        assert_eq!(queue.len(), 3);
        assert_eq!(queue[1]["eventId"], "end-1");
        assert_eq!(queue[2]["eventId"], "end-2");
        assert_eq!(queue[2]["payload"]["sessionDurationMs"], 0);
        // Simulate the same atomic removal that the upload worker performs.
        {
            let inner = backend.lock().unwrap();
            persist_state(&path, &[], inner.session.as_ref()).unwrap();
        }
        let restored = configured(&path);
        assert!(restored.start_session(
            &session_event("new-end", "new-session", "").to_string(),
            5000
        ));
        assert_eq!(restored.pending_count(), 0);
        assert!(restored.clear());
    }

    #[test]
    fn consent_clear_removes_session_recovery_and_disables_lifecycle_uploads() {
        let path = temporary_path("session-consent");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("end", "session", "context").to_string(),
            1000
        ));
        assert!(backend.clear());
        heartbeat(&backend, false, 2000, "unused");
        assert!(!path.exists());
        assert!(backend.lock().unwrap().active.is_none());
        let restored = configured(&path);
        assert!(restored.start_session(
            &session_event("new-end", "new-session", "").to_string(),
            3000
        ));
        assert_eq!(restored.pending_count(), 0);
        assert!(restored.clear());
    }

    #[test]
    fn session_recovery_commit_failure_retains_original_end_id_for_retry() {
        let path = temporary_path("session-commit");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("old-end", "old-session", "").to_string(),
            1000
        ));
        let restored = configured(&path);
        let saved = block_storage(&path); // Force the final atomic rename to fail.
        let new_event = session_event("new-end", "new-session", "").to_string();
        assert!(!restored.start_session(&new_event, 2000));
        assert_eq!(restored.pending_count(), 0);
        restore_storage(&path, saved);
        assert!(restored.start_session(&new_event, 2000));
        let queue: Vec<Value> = serde_json::from_str(&restored.snapshot_json()).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0]["eventId"], "old-end");
        assert!(restored.clear());
    }

    #[test]
    fn ios_background_persistence_failure_retries_without_losing_the_end() {
        let path = temporary_path("ios-background-retry");
        let backend = EventBackend::new();
        assert!(backend.configure(
            path.to_str().unwrap(),
            "https://gamealgo.invalid/v1/events/batch",
            "ga_live_test",
            100,
            1000,
            "ios"
        ));
        assert!(backend.start_session(
            &session_event("ios-end", "ios-session", "ios-context").to_string(),
            1000
        ));
        heartbeat(&backend, true, 1500, "unused");
        assert_eq!(backend.pending_count(), 0); // foreground/ad heartbeat
        let saved = block_storage(&path);
        assert!(!backend.lifecycle(false, 2000, "utc", "local", "unused"));
        assert_eq!(backend.pending_count(), 0);
        assert!(backend.lock().unwrap().foreground);
        assert!(backend.lock().unwrap().session.as_ref().unwrap().open);
        restore_storage(&path, saved);
        heartbeat(&backend, false, 2100, "unused");
        heartbeat(&backend, false, 2200, "unused"); // duplicate notification
        let queue: Vec<Value> = serde_json::from_str(&backend.snapshot_json()).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0]["eventId"], "ios-end");
        assert_eq!(queue[0]["payload"]["reason"], "background");
        assert_eq!(queue[0]["payload"]["endTimeEstimated"], false);
        assert_eq!(queue[0]["payload"]["sessionDurationMs"], 500);
        assert!(!backend.lock().unwrap().session.as_ref().unwrap().open);
        assert!(backend.clear());
    }

    #[test]
    fn legacy_array_queue_migrates_without_changing_event_ids() {
        let path = temporary_path("legacy");
        fs::write(
            &path,
            json!([event("legacy-event", "old", "context")]).to_string(),
        )
        .unwrap();
        let backend = configured(&path);
        assert!(backend.start_session(&session_event("end", "session", "").to_string(), 1000));
        let (events, session) = load_state(&path).unwrap();
        assert_eq!(events[0]["eventId"], "legacy-event");
        assert!(session.unwrap().open);
        assert!(backend.clear());
    }

    #[test]
    fn queue_is_durable_and_context_binding_is_atomic() {
        let path = temporary_path("queue");
        let backend = EventBackend::new();
        assert!(backend.configure(
            path.to_str().unwrap(),
            "https://gamealgo.example/v1/events/batch",
            "ga_live_test",
            100,
            1000,
            "android"
        ));
        assert!(backend.enqueue(&event("event-1", "session-1", "").to_string()));
        assert!(backend.bind_context("session-1", "context-1"));

        let restored = EventBackend::new();
        assert!(restored.configure(
            path.to_str().unwrap(),
            "https://gamealgo.example/v1/events/batch",
            "ga_live_test",
            100,
            1000,
            "android"
        ));
        let queue: Vec<Value> = serde_json::from_str(&restored.snapshot_json()).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0]["eventId"], "event-1");
        assert_eq!(queue[0]["contextId"], "context-1");
        assert!(restored.clear());
        assert!(!path.exists());
    }

    #[test]
    fn import_deduplicates_and_queue_limit_keeps_newest() {
        let path = temporary_path("import");
        let backend = EventBackend::new();
        assert!(backend.configure(
            path.to_str().unwrap(),
            "https://gamealgo.example/v1/events/batch",
            "ga_live_test",
            2,
            2,
            "ios"
        ));
        assert!(
            backend.import_events(
                &json!([
                    event("event-1", "session", "context"),
                    event("event-2", "session", "context"),
                    event("event-1", "session", "context"),
                    event("event-3", "session", "context")
                ])
                .to_string()
            )
        );
        let queue: Vec<Value> = serde_json::from_str(&backend.snapshot_json()).unwrap();
        assert_eq!(queue.len(), 2);
        assert_eq!(queue[0]["eventId"], "event-2");
        assert_eq!(queue[1]["eventId"], "event-3");
        assert!(backend.clear());
    }

    #[test]
    fn detached_flush_reports_unbound_events_without_deleting_them() {
        let path = temporary_path("unbound-flush");
        let backend = EventBackend::new();
        assert!(backend.configure(
            path.to_str().unwrap(),
            "https://gamealgo.example/v1/events/batch",
            "ga_live_test",
            100,
            1000,
            "android"
        ));
        assert!(backend.enqueue(&event("event-unbound", "session-1", "").to_string()));
        let job_id = backend.start_flush(2_500);
        assert!(job_id > 0);
        let encoded = (0..100)
            .find_map(|_| {
                let result = backend.result_json(job_id);
                if result.is_empty() {
                    thread::sleep(Duration::from_millis(1));
                    None
                } else {
                    Some(result)
                }
            })
            .expect("detached flush should finish");
        let result: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(result["ok"], false);
        assert_eq!(result["accepted"], 0);
        assert_eq!(result["remaining"], 1);
        assert_eq!(result["timed_out"], false);
        assert_eq!(result["error"], "context_not_ready");
        assert_eq!(backend.pending_count(), 1);
        assert!(backend.clear());
    }

    #[test]
    fn session_end_is_prioritized_in_first_batch_when_queue_exceeds_max_batch() {
        let path = temporary_path("prioritize-session-end");
        let backend = configured(&path);
        backend.lock().unwrap().config.as_mut().unwrap().max_batch = 2;
        assert!(backend.enqueue(&event("first", "session", "ctx").to_string()));
        assert!(backend.enqueue(&event("second", "session", "ctx").to_string()));
        assert!(backend.enqueue(&event("third", "session", "ctx").to_string()));
        assert!(backend.enqueue(&session_event("end-1", "session", "ctx").to_string()));
        let mut batches = Vec::new();
        let result = test_flush(&backend, |_, batch, _| {
            batches.push(
                batch
                    .iter()
                    .map(|e| e["eventId"].as_str().unwrap().to_owned())
                    .collect::<Vec<_>>(),
            );
            Ok(batch.len())
        });
        assert_eq!(result["ok"], true);
        assert_eq!(
            batches,
            vec![vec!["end-1", "first"], vec!["second", "third"]]
        );
        assert!(backend.clear());
    }

    #[test]
    fn foreground_resume_flushes_pending_bound_events_and_extends_lifecycle_deadline() {
        let path = temporary_path("resume-flush");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("end-1", "session", "ctx").to_string(),
            1000
        ));
        let (job_id, generation) = reserve_test_flush(&backend);
        // Shrink active deadline to 500ms before backgrounding; lifecycle flush
        // must extend the deadline to at least the full lifecycle budget.
        {
            let mut inner = backend.lock().unwrap();
            inner.active.as_mut().unwrap().deadline = Instant::now() + Duration::from_millis(500);
        }
        heartbeat(&backend, false, 2000, "unused");
        {
            let inner = backend.lock().unwrap();
            let remaining = inner
                .active
                .as_ref()
                .unwrap()
                .deadline
                .saturating_duration_since(Instant::now());
            assert!(
                remaining >= Duration::from_millis(8_000),
                "background lifecycle flush should extend a nearly-expired deadline, got {remaining:?}"
            );
        }
        // Fail the background flush so the bound session_end stays queued.
        run_flush_with_post(
            Arc::clone(&backend.inner),
            Arc::clone(&backend.write_lock),
            job_id,
            generation,
            |_, _, _| Err("timeout".to_string()),
        );
        assert_eq!(backend.pending_count(), 1);
        assert!(backend.lock().unwrap().active.is_none());

        // Returning to foreground with a pending bound session_end must trigger
        // an immediate flush (coalescing into our reserved test job and extending
        // its deadline).
        let (resume_job, resume_gen) = reserve_test_flush(&backend);
        {
            let mut inner = backend.lock().unwrap();
            inner.active.as_mut().unwrap().deadline = Instant::now() + Duration::from_millis(200);
        }
        heartbeat(&backend, true, 5000, "end-2");
        {
            let inner = backend.lock().unwrap();
            let remaining = inner
                .active
                .as_ref()
                .unwrap()
                .deadline
                .saturating_duration_since(Instant::now());
            assert!(
                remaining >= Duration::from_millis(8_000),
                "foreground resume with pending bound events must trigger lifecycle flush"
            );
        }
        run_flush_with_post(
            Arc::clone(&backend.inner),
            Arc::clone(&backend.write_lock),
            resume_job,
            resume_gen,
            |_, batch, _| Ok(batch.len()),
        );
        assert_eq!(backend.pending_count(), 0);
        assert!(backend.clear());
    }

    #[test]
    fn pooled_http_agent_reuses_keep_alive_and_retries_once_on_stale_connection() {
        use std::io::{BufRead, BufReader};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let accepted_connections = Arc::new(AtomicUsize::new(0));
        let connections_for_server = Arc::clone(&accepted_connections);

        let server = thread::spawn(move || {
            // Connection 1: serve two keep-alive requests, then close immediately
            // so the pooled socket goes stale before request 3.
            let (mut stream, _) = listener.accept().unwrap();
            connections_for_server.fetch_add(1, Ordering::SeqCst);
            for _ in 0..2 {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut content_length = 0usize;
                let mut line = String::new();
                loop {
                    line.clear();
                    let read = reader.read_line(&mut line).unwrap();
                    if read == 0 || line == "\r\n" {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("content-length:") {
                        content_length = rest.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; content_length];
                std::io::Read::read_exact(&mut reader, &mut body).unwrap();
                let resp = r#"{"ok":true,"accepted":1}"#;
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{}",
                    resp.len(),
                    resp
                )
                .unwrap();
                stream.flush().unwrap();
            }
            // Drop connection 1 so client pool holds a stale socket.
            drop(stream);

            // Connection 2: serves the retried 3rd request on a fresh socket.
            let (mut stream2, _) = listener.accept().unwrap();
            connections_for_server.fetch_add(1, Ordering::SeqCst);
            let mut reader = BufReader::new(stream2.try_clone().unwrap());
            let mut content_length = 0usize;
            let mut line = String::new();
            loop {
                line.clear();
                let read = reader.read_line(&mut line).unwrap();
                if read == 0 || line == "\r\n" {
                    break;
                }
                let lower = line.to_ascii_lowercase();
                if let Some(rest) = lower.strip_prefix("content-length:") {
                    content_length = rest.trim().parse().unwrap_or(0);
                }
            }
            let mut body = vec![0u8; content_length];
            std::io::Read::read_exact(&mut reader, &mut body).unwrap();
            let resp = r#"{"ok":true,"accepted":1}"#;
            write!(
                stream2,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp.len(),
                resp
            )
            .unwrap();
            stream2.flush().unwrap();
        });

        let path = temporary_path("keepalive-retry");
        let backend = configured(&path);
        let mut config = backend.lock().unwrap().config.clone().unwrap();
        config.endpoint = format!("http://{addr}/v1/events/batch");

        // Requests 1 & 2 reuse the exact same TCP connection.
        assert_eq!(
            post_batch(
                &config,
                &[session_event("e1", "s1", "c1")],
                Duration::from_secs(5)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            post_batch(
                &config,
                &[session_event("e2", "s1", "c1")],
                Duration::from_secs(5)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            accepted_connections.load(Ordering::SeqCst),
            1,
            "second batch should reuse pooled keep-alive connection"
        );
        // Give the server thread a moment to drop socket 1 before request 3.
        thread::sleep(Duration::from_millis(30));
        // Request 3 hits stale socket 1 and retries once on fresh socket 2.
        assert_eq!(
            post_batch(
                &config,
                &[session_event("e3", "s1", "c1")],
                Duration::from_secs(5)
            )
            .unwrap(),
            1
        );
        assert_eq!(accepted_connections.load(Ordering::SeqCst), 2);
        server.join().unwrap();
        assert!(backend.clear());
    }

    #[test]
    fn native_background_session_end_carries_synced_session_state_and_foreground_page_dwell() {
        let path = temporary_path("session-state-background");
        let backend = configured(&path);
        assert!(backend.start_session(&session_event("se-1", "s1", "c1").to_string(), 10_000));
        backend.sample_duration(true, 11_000);
        backend.sample_duration(true, 12_000);
        assert_eq!(backend.foreground_time_ms(), 2_000);

        let state = json!({
            "currentPage": "ad_revive_popup",
            "currentPageDurationMs": 0,
            "playerPhase": "monetization",
            "pageTrail": ["lobby", "battle", "ad_revive_popup"],
            "sessionCounters": {
                "levelsStarted": 2,
                "levelsCompleted": 1,
                "levelsFailed": 1,
                "adsViewed": 1,
                "purchases": 0
            },
            "customState": {
                "gold": 420,
                "is_vip": true,
                "chapter": "c2"
            },
            "reason": "must_be_ignored",
            "unknownKey": "must_be_ignored"
        });
        assert!(backend.set_session_state(&state.to_string(), 2_000));

        // 3s foreground dwell on ad_revive_popup before native background transition
        backend.sample_duration(true, 13_000);
        backend.sample_duration(true, 14_000);
        backend.sample_duration(true, 15_000);
        assert!(backend.lifecycle(
            false,
            15_500,
            "2026-12-02T10:00:15.500Z",
            "2026-12-02T18:00:15.500+08:00",
            "se-next"
        ));

        let queued: Vec<Value> = serde_json::from_str(&backend.snapshot_json()).unwrap();
        let ended = queued
            .iter()
            .find(|event| event["eventType"] == "session_end")
            .expect("background session_end should be queued");
        let payload = ended["payload"].as_object().expect("payload object");
        assert_eq!(payload.get("reason").and_then(Value::as_str), Some("background"));
        assert_eq!(payload.get("recovered").and_then(Value::as_bool), Some(false));
        assert_eq!(payload.get("sessionDurationMs").and_then(Value::as_u64), Some(5_000));
        assert_eq!(payload.get("currentPage").and_then(Value::as_str), Some("ad_revive_popup"));
        assert_eq!(payload.get("previousPage").and_then(Value::as_str), Some("battle"));
        assert_eq!(payload.get("currentPageDurationMs").and_then(Value::as_u64), Some(3_000));
        assert_eq!(payload.get("playerPhase").and_then(Value::as_str), Some("monetization"));
        assert_eq!(payload.get("snapshotSeq").and_then(Value::as_u64), Some(1));
        assert_eq!(
            payload.get("pageTrail"),
            Some(&json!(["lobby", "battle", "ad_revive_popup"]))
        );
        assert_eq!(
            payload.get("sessionCounters"),
            Some(&json!({
                "levelsStarted": 2,
                "levelsCompleted": 1,
                "levelsFailed": 1,
                "adsViewed": 1,
                "purchases": 0
            }))
        );
        assert_eq!(
            payload.get("customState"),
            Some(&json!({"gold": 420, "is_vip": true, "chapter": "c2"}))
        );
        assert!(!payload.contains_key("unknownKey"));
        assert!(backend.clear());
    }

    #[test]
    fn native_process_restart_and_new_session_preserve_and_reset_session_state() {
        let path = temporary_path("session-state-recovery");
        {
            let backend = configured(&path);
            assert!(backend.start_session(&session_event("se-crash", "s-crash", "c-crash").to_string(), 20_000));
            backend.sample_duration(true, 21_000);
            let state = json!({
                "currentPage": "boss_stage",
                "playerPhase": "gameplay",
                "pageTrail": ["lobby", "boss_stage"],
                "sessionCounters": {
                    "levelsStarted": 1,
                    "levelsCompleted": 0,
                    "levelsFailed": 0,
                    "adsViewed": 0,
                    "purchases": 0
                },
                "customState": {"boss_hp": 50}
            });
            assert!(backend.set_session_state(&state.to_string(), 1_000));
            backend.sample_duration(true, 22_000);
            // Update state again so persisted session captures updated foreground duration too
            assert!(backend.set_session_state(&state.to_string(), 1_000));
        }

        // Simulate process restart on next launch
        let restarted = configured(&path);
        assert!(restarted.start_session(&session_event("se-s2", "s2", "c2").to_string(), 30_000));
        let queued: Vec<Value> = serde_json::from_str(&restarted.snapshot_json()).unwrap();
        let recovered = queued
            .iter()
            .find(|event| event["sessionId"] == "s-crash" && event["eventType"] == "session_end")
            .expect("process_restart session_end should be recovered");
        let rec_payload = recovered["payload"].as_object().unwrap();
        assert_eq!(rec_payload.get("reason").and_then(Value::as_str), Some("process_restart"));
        assert_eq!(rec_payload.get("recovered").and_then(Value::as_bool), Some(true));
        assert_eq!(rec_payload.get("currentPage").and_then(Value::as_str), Some("boss_stage"));
        assert_eq!(rec_payload.get("previousPage").and_then(Value::as_str), Some("lobby"));
        assert_eq!(rec_payload.get("currentPageDurationMs").and_then(Value::as_u64), Some(1_000));
        assert_eq!(rec_payload.get("playerPhase").and_then(Value::as_str), Some("gameplay"));
        assert_eq!(rec_payload.get("customState"), Some(&json!({"boss_hp": 50})));
        assert_eq!(rec_payload.get("snapshotSeq").and_then(Value::as_u64), Some(1));

        // New session s2 starts clean (no leaked state from s-crash)
        assert!(restarted.start_session(&session_event("se-s3", "s3", "c3").to_string(), 35_000));
        let queued_after: Vec<Value> = serde_json::from_str(&restarted.snapshot_json()).unwrap();
        let s2_end = queued_after
            .iter()
            .find(|event| event["sessionId"] == "s2" && event["eventType"] == "session_end")
            .expect("new_session should close s2");
        let s2_payload = s2_end["payload"].as_object().unwrap();
        assert_eq!(s2_payload.get("reason").and_then(Value::as_str), Some("new_session"));
        assert_eq!(s2_payload.get("snapshotSeq").and_then(Value::as_u64), Some(1));
        assert!(!s2_payload.contains_key("currentPage"));
        assert!(!s2_payload.contains_key("customState"));
        assert!(!s2_payload.contains_key("sessionCounters"));
        assert!(restarted.clear());
    }

    #[test]
    fn native_session_end_carries_monotonic_snapshot_seq_and_session_seq() {
        let path = temporary_path("session-seq-monotonic");
        let backend = configured(&path);
        let mut s1 = session_event("se-seq-1", "s-seq-1", "c-seq-1");
        s1["payload"] = json!({"sessionSeq": 4});
        assert!(backend.start_session(&s1.to_string(), 10_000));

        // Background snapshot #1 -> snapshotSeq=1, sessionSeq=4
        assert!(backend.lifecycle(
            false,
            12_000,
            "2026-12-02T10:00:12.000Z",
            "2026-12-02T18:00:12.000+08:00",
            "se-seq-1-next"
        ));
        // Foreground resume and explicit session_end enqueue with stale snapshotSeq=1 gets bumped to 2
        assert!(backend.lifecycle(
            true,
            15_000,
            "2026-12-02T10:00:15.000Z",
            "2026-12-02T18:00:15.000+08:00",
            "se-seq-1-reopen"
        ));
        let explicit = json!({
            "eventId": "ev-explicit-seq",
            "contextId": "c-seq-1",
            "userId": "user",
            "sessionId": "s-seq-1",
            "eventType": "session_end",
            "isDebug": false,
            "timestamp": "2026-12-02T10:00:18.000Z",
            "createdLocalAt": "2026-12-02T18:00:18.000+08:00",
            "payload": {"reason": "explicit", "sessionDurationMs": 2000, "snapshotSeq": 1, "sessionSeq": 4}
        });
        // Advance test clock past 1s reentry window
        backend.inner.lock().unwrap().test_now = Some(Instant::now() + Duration::from_secs(5));
        assert!(backend.enqueue(&explicit.to_string()));

        let queued: Vec<Value> = serde_json::from_str(&backend.snapshot_json()).unwrap();
        let ends: Vec<&Value> = queued
            .iter()
            .filter(|e| e["eventType"] == "session_end" && e["sessionId"] == "s-seq-1")
            .collect();
        assert_eq!(ends.len(), 2);
        assert_eq!(ends[0]["payload"]["snapshotSeq"], json!(1));
        assert_eq!(ends[0]["payload"]["sessionSeq"], json!(4));
        assert_eq!(ends[1]["payload"]["snapshotSeq"], json!(2));
        assert_eq!(ends[1]["payload"]["sessionSeq"], json!(4));
        assert!(backend.clear());
    }

    #[test]
    fn sample_and_readers_never_block_on_slow_disk_persistence_and_preserve_ticks() {
        use std::sync::mpsc;

        let path = temporary_path("slow-io-nonblocking");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("se-slow", "s-slow", "c-slow").to_string(),
            10_000
        ));

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let entered_tx = Mutex::new(Some(entered_tx));
        let release_rx = Mutex::new(release_rx);
        let _hook = CommitHookGuard::install(
            journal_directory(&path),
            Arc::new(move |_written_path: &Path| {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                    let _ = release_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5));
                }
            }),
        );

        let writer_backend = backend.clone();
        let writer = thread::spawn(move || {
            assert!(writer_backend.lifecycle(
                true,
                11_000,
                "2026-12-23T04:00:11.000Z",
                "2026-12-23T12:00:11.000+08:00",
                "unused"
            ));
        });

        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("writer should reach commit_bytes");

        // While writer is blocked inside commit_bytes (simulating slow eMMC sync_all),
        // sampling and readers MUST return immediately without blocking on disk I/O.
        let started = Instant::now();
        backend.sample_duration_at(
            true,
            12_000,
            "2026-12-23T04:00:12.000Z",
            "2026-12-23T12:00:12.000+08:00",
        );
        backend.sample_duration_at(
            true,
            13_000,
            "2026-12-23T04:00:13.000Z",
            "2026-12-23T12:00:13.000+08:00",
        );
        assert_eq!(backend.pending_count(), 0);
        assert_eq!(backend.duration_ms(), 2_000);
        assert_eq!(backend.foreground_time_ms(), 2_000);
        assert!(!backend.snapshot_state_json().is_empty());
        assert_eq!(backend.snapshot_json(), "[]");
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "readers/samplers must not block on disk I/O, took {:?}",
            started.elapsed()
        );

        let _ = release_tx.send(());
        writer.join().unwrap();
        drop(_hook);

        // Committing the slower checkpoint must NOT clobber the newer ticks sampled
        // while disk I/O was in flight.
        assert_eq!(backend.duration_ms(), 2_000);
        assert_eq!(backend.foreground_time_ms(), 2_000);
        {
            let inner = backend.lock().unwrap();
            let session = inner.session.as_ref().unwrap();
            assert_eq!(session.last_seen_ms, 13_000);
            assert_eq!(session.event["timestamp"], json!("2026-12-23T04:00:13.000Z"));
        }
        assert!(backend.clear());
    }

    #[test]
    fn duplicate_background_and_unchanged_foreground_checkpoint_skip_redundant_disk_writes() {
        let path = temporary_path("skip-redundant-checkpoint");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("se-dup", "s-dup", "c-dup").to_string(),
            10_000
        ));

        heartbeat(&backend, true, 11_000, "unused");
        let rev_after_first = serde_json::from_str::<Value>(&backend.snapshot_state_json()).unwrap()
            ["revision"]
            .as_u64()
            .unwrap();
        let bytes_after_first = durable_bytes(&path);

        // Identical foreground checkpoint with no new elapsed time/state skips disk write.
        heartbeat(&backend, true, 11_000, "unused");
        let rev_after_repeat = serde_json::from_str::<Value>(&backend.snapshot_state_json())
            .unwrap()["revision"]
            .as_u64()
            .unwrap();
        assert_eq!(rev_after_repeat, rev_after_first);
        assert_eq!(durable_bytes(&path), bytes_after_first);

        // Background transition writes once; duplicate background skips extra disk writes.
        let (job_id, generation) = reserve_test_flush(&backend);
        heartbeat(&backend, false, 12_000, "unused");
        let rev_after_bg = serde_json::from_str::<Value>(&backend.snapshot_state_json()).unwrap()
            ["revision"]
            .as_u64()
            .unwrap();
        let bytes_after_bg = durable_bytes(&path);
        assert!(rev_after_bg > rev_after_first);

        heartbeat(&backend, false, 15_000, "unused");
        let rev_after_bg_dup = serde_json::from_str::<Value>(&backend.snapshot_state_json())
            .unwrap()["revision"]
            .as_u64()
            .unwrap();
        assert_eq!(rev_after_bg_dup, rev_after_bg);
        assert_eq!(durable_bytes(&path), bytes_after_bg);
        assert_eq!(backend.pending_count(), 1);

        run_flush_with_post(
            Arc::clone(&backend.inner),
            Arc::clone(&backend.write_lock),
            job_id,
            generation,
            |_, batch, _| Ok(batch.len()),
        );
        assert!(backend.clear());
    }

    #[test]
    fn slow_flush_ack_persistence_does_not_block_duration_sampling() {
        use std::sync::mpsc;

        let path = temporary_path("slow-flush-ack");
        let backend = configured(&path);
        assert!(backend.start_session(
            &session_event("se-flush", "s-flush", "c-flush").to_string(),
            10_000
        ));
        assert!(backend.enqueue(&event("ev-1", "s-flush", "c-flush").to_string()));

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let entered_tx = Mutex::new(Some(entered_tx));
        let release_rx = Mutex::new(release_rx);
        let _hook = CommitHookGuard::install(
            journal_directory(&path),
            Arc::new(move |_written_path: &Path| {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                    let _ = release_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5));
                }
            }),
        );

        let (job_id, generation) = reserve_test_flush(&backend);
        let flush_inner = Arc::clone(&backend.inner);
        let flush_write_lock = Arc::clone(&backend.write_lock);
        let flusher = thread::spawn(move || {
            run_flush_with_post(flush_inner, flush_write_lock, job_id, generation, |_, b, _| {
                Ok(b.len())
            });
        });

        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("flusher should reach ACK commit_bytes");

        let started = Instant::now();
        backend.sample_duration_at(
            true,
            11_000,
            "2026-12-23T04:00:11.000Z",
            "2026-12-23T12:00:11.000+08:00",
        );
        assert_eq!(backend.duration_ms(), 1_000);
        assert!(started.elapsed() < Duration::from_millis(200));

        let _ = release_tx.send(());
        flusher.join().unwrap();
        drop(_hook);

        assert_eq!(backend.pending_count(), 0);
        assert_eq!(backend.duration_ms(), 1_000);
        assert!(backend.clear());
    }
}
