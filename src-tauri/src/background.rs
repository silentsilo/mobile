//! Locking every open silo when the app has been in the background longer
//! than the user allows. Done here rather than in the page, because Android
//! stops a backgrounded page's timers, and a timer that never fires is a
//! silo left open.

use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use silentsilo_app::{AppEvent, AppState, Host, SyncReport};
use silentsilo_vault::SiloEntry;
use tauri::{AppHandle, Emitter, Manager};

use crate::host::MobileHost;

/// Seconds a silo stays open after the app leaves the screen.
const DEFAULT_LOCK_AFTER: u64 = 15 * 60;
const CHOICES: [u64; 7] = [0, 30, 60, 300, 900, 1800, 3600];
/// The longest a system prompt, picker or key wait may keep a silo open
/// with the app away: someone who pressed Home there has left.
const PROMPT_LIMIT: u64 = 120;

/// Time since boot, the time the phone slept included. `Instant` and tokio's
/// timers stop in deep sleep on Android, so a phone that slept all night came
/// back counting minutes, with its silo still open.
#[cfg(target_os = "android")]
pub(crate) fn since_boot() -> Duration {
    let mut now = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `now` is a valid place for the answer.
    if unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut now) } == 0 {
        Duration::new(now.tv_sec as u64, now.tv_nsec as u32)
    } else {
        Duration::ZERO
    }
}

/// iOS: `Instant` is CLOCK_UPTIME_RAW there, which stops while the iPhone
/// sleeps, so a silo left open at night came back counting only the minutes
/// the phone was awake. Darwin's CLOCK_MONOTONIC keeps counting asleep.
#[cfg(target_os = "ios")]
pub(crate) fn since_boot() -> Duration {
    const CLOCK_MONOTONIC: u32 = 6;
    unsafe extern "C" {
        fn clock_gettime_nsec_np(clock: u32) -> u64;
    }
    // SAFETY: a plain query; 0 means it failed.
    Duration::from_nanos(unsafe { clock_gettime_nsec_np(CLOCK_MONOTONIC) })
}

/// Elsewhere, only for building and testing on a computer.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) fn since_boot() -> Duration {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START.get_or_init(std::time::Instant::now).elapsed()
}

/// How long ago `at`, a reading of [`since_boot`], was.
fn since(at: Duration) -> Duration {
    since_boot().saturating_sub(at)
}

/// The longest a lock timer sleeps before it looks at the clock again: a
/// sleep of its own stops while the phone does.
const TIMER_STEP: Duration = Duration::from_secs(30);

pub struct BackgroundLock {
    suspended_at: Mutex<Option<Duration>>,
    /// Suspended while a prompt was up, which may be the prompt itself, and
    /// how long that prompt may keep a silo open.
    prompt_suspended_at: Mutex<Option<(Duration, u64)>>,
    /// The longest any prompt up now may keep a silo open with the app away.
    prompt_limit: AtomicU64,
    /// Android cancels a fingerprint prompt started while the app is away.
    foreground: AtomicBool,
    /// On screen right now, prompts or not: a sign-in in the browser also
    /// counts as a prompt, and its next request must wait for this.
    visible: AtomicBool,
    /// Bumped on every suspend and resume, so a timer from an earlier trip to
    /// the background cannot lock a silo the user came back to.
    generation: AtomicU64,
    /// A biometric prompt covers the activity and pauses it. That is the
    /// user unlocking, not leaving.
    prompts: AtomicUsize,
    /// Long work under way (a join, an import): the screen stays on and a
    /// lock that falls due waits for it to end, up to [`BUSY_LIMIT`].
    busy: AtomicUsize,
    /// When the busy work began, on the clock that counts sleep.
    busy_since: Mutex<Option<Duration>>,
    /// A lock fell due while busy work ran.
    lock_held: AtomicBool,
    /// When the armed lock falls due, on the clock that counts sleep. Read on
    /// every way in, because Android may freeze the timer's process past it.
    deadline: Mutex<Option<Duration>>,
    /// A lock has begun and is sending what was not sent yet. The silos are
    /// still open for that, up to [`PUSH_LIMIT`], but nothing else may use
    /// them: autofill opens the silo with its own key instead.
    locking: AtomicBool,
}

impl Default for BackgroundLock {
    fn default() -> Self {
        Self {
            suspended_at: Mutex::new(None),
            prompt_suspended_at: Mutex::new(None),
            prompt_limit: AtomicU64::new(PROMPT_LIMIT),
            foreground: AtomicBool::new(true),
            visible: AtomicBool::new(true),
            generation: AtomicU64::new(0),
            prompts: AtomicUsize::new(0),
            busy: AtomicUsize::new(0),
            busy_since: Mutex::new(None),
            lock_held: AtomicBool::new(false),
            deadline: Mutex::new(None),
            locking: AtomicBool::new(false),
        }
    }
}

/// Whether a lock is under way, the open sessions kept only to send.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn locking(app: &AppHandle) -> bool {
    app.state::<BackgroundLock>().locking.load(Ordering::SeqCst)
}

/// Held while a system prompt is on screen.
pub struct PromptGuard<'a>(&'a BackgroundLock);

impl Drop for PromptGuard<'_> {
    fn drop(&mut self) {
        if self.0.prompts.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.prompt_limit.store(PROMPT_LIMIT, Ordering::SeqCst);
        }
    }
}

impl BackgroundLock {
    pub fn prompt(&self) -> PromptGuard<'_> {
        self.prompts.fetch_add(1, Ordering::SeqCst);
        PromptGuard(self)
    }

    /// A prompt that runs longer than a system one: a sign-in in the browser,
    /// with a password and a second factor to type, gets its own time out.
    pub fn prompt_for(&self, seconds: u64) -> PromptGuard<'_> {
        self.prompt_limit.fetch_max(seconds, Ordering::SeqCst);
        self.prompt()
    }

    /// Returns once the app is on screen, so a prompt started now is shown
    /// rather than cancelled by the system.
    pub async fn on_screen(&self) {
        if self.foreground.load(Ordering::SeqCst) {
            return;
        }
        while !self.foreground.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        // The activity reports resumed a moment before a prompt can attach.
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    pub fn is_visible(&self) -> bool {
        self.visible.load(Ordering::SeqCst)
    }

    /// Returns once the app is on screen again, prompt or not.
    pub async fn visible_again(&self) {
        while !self.visible.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }

    /// Whether busy work holds a lock back now. Past [`BUSY_LIMIT`] it stops
    /// counting, so a page that never said the work ended, or work that never
    /// ends, cannot keep a silo open.
    fn work_holds(&self) -> bool {
        if self.busy.load(Ordering::SeqCst) == 0 {
            return false;
        }
        let within = self
            .busy_since
            .lock()
            .ok()
            .and_then(|at| *at)
            .is_some_and(|at| since(at) < BUSY_LIMIT);
        if !within {
            self.busy.store(0, Ordering::SeqCst);
            if let Ok(mut at) = self.busy_since.lock() {
                *at = None;
            }
        }
        within
    }
}

/// The longest busy work may hold back a lock that fell due.
const BUSY_LIMIT: Duration = Duration::from_secs(30 * 60);

/// The app's data and cache directories, read once at startup. On Android
/// asking Tauri for them calls into Kotlin and waits on the main thread, so
/// asking from the main thread (a window event, the screen-off receiver)
/// never returns.
static DIRS: std::sync::OnceLock<(PathBuf, PathBuf)> = std::sync::OnceLock::new();

pub fn data_dir() -> Option<&'static PathBuf> {
    DIRS.get().map(|(data, _)| data)
}

pub fn cache_dir() -> Option<&'static PathBuf> {
    DIRS.get().map(|(_, cache)| cache)
}

fn prefs_path(_app: &AppHandle) -> Option<PathBuf> {
    data_dir().map(|d| d.join("lock-after"))
}

pub fn lock_after(app: &AppHandle) -> u64 {
    prefs_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| s.trim().parse().ok())
        .filter(|s| CHOICES.contains(s))
        .unwrap_or(DEFAULT_LOCK_AFTER)
}

pub fn lock_all(app: &AppHandle) {
    app.state::<BackgroundLock>()
        .locking
        .store(true, Ordering::SeqCst);
    // What was saved and not sent yet goes first: once locked, nothing can
    // send it until the next unlock on this phone, which may be days away.
    let unsent = with_unsent(app);
    if !unsent.is_empty() {
        #[cfg(target_os = "ios")]
        let task = crate::ios::background_begin();
        tauri::async_runtime::block_on(push_unsent(app, unsent, PUSH_LIMIT));
        #[cfg(target_os = "ios")]
        crate::ios::background_end(task);
    }
    close_all(app);
}

/// The longest a lock waits for unsent changes to go out.
const PUSH_LIMIT: Duration = Duration::from_secs(20);

/// Locks `silo` after a pass learned that the key its session was opened
/// with was removed on another device (core's `opened_key_removed`). The
/// pass just sent what was saved, so nothing waits.
pub(crate) fn lock_for_removed_key(app: &AppHandle, silo: &SiloEntry) {
    let state = app.state::<AppState>();
    app.state::<crate::presence::Presence>().forget(silo.id);
    crate::password::cancel_ask(app);
    if state
        .close_session(&MobileHost(app.clone()), silo.id)
        .is_ok()
    {
        let _ = app.emit(
            "silo-key-removed-locked",
            serde_json::json!({ "id": silo.id.to_string(), "name": silo.name }),
        );
    }
    let _ = state.sweep_scratch();
    if state.open_silo_ids().is_empty() {
        tauri::async_runtime::spawn(silentsilo_vault::forget_cloud_sign_ins());
    }
    crate::viewer::wipe_opened(app);
    clear_clipboard(app);
}

/// Locks without sending first: for a deadline already past, and whenever
/// the user is looking. What was not sent goes at the next unlock.
fn close_all(app: &AppHandle) {
    let state = app.state::<AppState>();
    // Cleared once everything below has closed.
    struct Done<'a>(&'a AppHandle);
    impl Drop for Done<'_> {
        fn drop(&mut self) {
            self.0
                .state::<BackgroundLock>()
                .locking
                .store(false, Ordering::SeqCst);
        }
    }
    let _done = Done(app);
    let host = MobileHost(app.clone());
    if let Ok(mut deadline) = app.state::<BackgroundLock>().deadline.lock() {
        *deadline = None;
    }
    // Nothing confirmed before a lock counts after it, nor is still asked.
    app.state::<crate::presence::Presence>().forget_all();
    crate::password::cancel_ask(app);
    // A file handed to another app goes with the lock, the automatic ones
    // too: the other app keeps only what it copied for itself.
    crate::viewer::wipe_opened_after_lock(app);
    // Busy work that ran out of time no longer keeps the screen on.
    if app.state::<BackgroundLock>().busy.load(Ordering::SeqCst) == 0 {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { keep_awake(&app, false).await });
    }
    let open = state.open_silo_ids();
    if open.is_empty() {
        return;
    }
    for id in open {
        let _ = state.close_session(&host, id);
    }
    let _ = state.sweep_scratch();
    clear_clipboard(app);
    // No silo open: a sign-in nothing saved has nothing left to be for.
    tauri::async_runtime::spawn(silentsilo_vault::forget_cloud_sign_ins());
    let _ = app.emit("silos-locked", ());
}

/// A copied secret goes with the lock instead of waiting out its 45 s.
pub fn clear_clipboard(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = app
            .state::<crate::device_key::DeviceKey<tauri::Wry>>()
            .clear_secret()
            .await;
    });
}

#[cfg_attr(not(mobile), allow(dead_code))]
pub fn suspended(app: &AppHandle) {
    #[cfg(feature = "e2e")]
    crate::e2e::note(app, "suspended");
    let lock = app.state::<BackgroundLock>();
    lock.visible.store(false, Ordering::SeqCst);
    if lock.prompts.load(Ordering::SeqCst) > 0 {
        // Most likely the prompt covering the app, which is not leaving. It
        // may also be Home pressed from a picker or a key wait, so a longer
        // timer still runs; coming back cancels it.
        let limit = lock.prompt_limit.load(Ordering::SeqCst).max(PROMPT_LIMIT);
        if let Ok(mut at) = lock.prompt_suspended_at.lock() {
            at.get_or_insert_with(|| (since_boot(), limit));
        }
        arm(app, lock_after(app).max(limit));
        return;
    }
    lock.foreground.store(false, Ordering::SeqCst);
    if let Ok(mut at) = lock.suspended_at.lock() {
        *at = Some(since_boot());
    }
    let delay = lock_after(app);
    // "At once" locks right away, and the lock sends what is waiting itself.
    if delay > 0 {
        sync_on_the_way_out(app);
    }
    // iOS sends this when the scene only resigns active: Control Center, a
    // notification banner, the Face ID sheet of a protected entry. That is
    // not leaving, so "At once" waits for `entered_background`, with this
    // as the backstop.
    #[cfg(target_os = "ios")]
    let delay = if delay == 0 { RESIGN_GRACE } else { delay };
    arm(app, delay);
}

#[cfg(target_os = "ios")]
const RESIGN_GRACE: u64 = 60;

/// iOS: the app went to the background for real, from Swift. "At once"
/// locks now.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn entered_background() {
    if let Some(app) = APP.get() {
        // A pass begun on screen would freeze mid-request with the app. The
        // one on the way out has background time of its own.
        app.state::<PassCancel>().left_screen();
        let lock = app.state::<BackgroundLock>();
        if lock_after(app) == 0 && lock.prompts.load(Ordering::SeqCst) == 0 {
            lock_soon(app, true);
        }
    }
}

/// The phone stops the app soon after it leaves the screen (iOS within
/// seconds, Android once it is cached), and the sync loop with it: what was
/// saved just before would wait for the next time the app is opened. So a
/// silo with changes not sent yet gets one pass now; on iOS in the time it
/// grants for it, about 30 seconds. An upload that does not fit goes on at
/// the next opening. On iOS the snapshot is written first, off the main
/// thread: AutoFill opens the silo from it, in another process.
fn sync_on_the_way_out(app: &AppHandle) {
    #[cfg(target_os = "ios")]
    let task = crate::ios::background_begin();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        #[cfg(target_os = "ios")]
        {
            let flushing = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                flushing
                    .state::<AppState>()
                    .flush_all(&MobileHost(flushing.clone()));
            })
            .await;
        }
        // Here, off the main thread: what is owed is read with the storage
        // settings, which the phone's key store unseals.
        let waiting = with_unsent(&app);
        if !waiting.is_empty() {
            push_unsent(&app, waiting, PUSH_LIMIT).await;
        }
        #[cfg(target_os = "ios")]
        crate::ios::background_end(task);
    });
}

/// The open silos owing a copy that is due now something not sent yet. A
/// copy resting after a failure would be skipped by the pass anyway.
pub fn with_unsent(app: &AppHandle) -> Vec<uuid::Uuid> {
    let state = app.state::<AppState>();
    let host = MobileHost(app.clone());
    state
        .open_silo_ids()
        .into_iter()
        .filter(|id| silentsilo_app::owed_now(&state, &host, *id) > 0)
        .collect()
}

/// One sync pass for each silo, within `limit`. A pass already running is
/// waited out, then this one sends what is left. Stops when iOS says the
/// background time is up.
pub async fn push_unsent(app: &AppHandle, silos: Vec<uuid::Uuid>, limit: Duration) {
    let Some(data) = data_dir().cloned() else {
        return;
    };
    let registry = silentsilo_vault::load_registry(&data);
    let _ = tokio::time::timeout(limit, async {
        for id in silos {
            let Some(silo) = registry.get(id).cloned() else {
                continue;
            };
            loop {
                match run_pass(app, PassKind::WayOut, &silo, false).await {
                    Some(Ok(report)) if report.skipped => {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                    }
                    None => return,
                    _ => break,
                }
            }
        }
    })
    .await;
}

/// Which passes leaving the screen stops: one begun on screen, or one begun
/// for the way out, which holds background time of its own.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PassKind {
    Foreground,
    WayOut,
}

/// Stops passes iOS would otherwise freeze mid-request, each one holding its
/// silo's pass slot until timeouts the frozen clock never counted run out.
/// Dropping a pass is safe: record pushes are idempotent and downloads go
/// through `.part` files.
pub struct PassCancel {
    /// Bumped on every stop; a pass remembers the value it started under.
    epoch: AtomicU64,
    stops: tokio::sync::watch::Sender<Stops>,
    /// The app went to the background since it was last on screen.
    left: AtomicBool,
}

/// Passes started under an epoch below these are stopped.
#[derive(Clone, Copy, Default)]
struct Stops {
    foreground: u64,
    all: u64,
}

impl Default for PassCancel {
    fn default() -> Self {
        Self {
            epoch: AtomicU64::new(0),
            stops: tokio::sync::watch::Sender::new(Stops::default()),
            left: AtomicBool::new(false),
        }
    }
}

impl PassCancel {
    /// `pass`, unless a stop for its kind comes first: then `None`.
    async fn run<T>(
        &self,
        kind: PassKind,
        pass: impl std::future::Future<Output = T>,
    ) -> Option<T> {
        // Begun while the app is away: it would freeze with the app as soon
        // as the background time ends. The way-out push has its own.
        if kind == PassKind::Foreground && self.left.load(Ordering::SeqCst) {
            return None;
        }
        let started = self.epoch.load(Ordering::SeqCst);
        let mut stops = self.stops.subscribe();
        let stopped = move |s: &Stops| {
            s.all > started || (kind == PassKind::Foreground && s.foreground > started)
        };
        tokio::select! {
            out = pass => Some(out),
            _ = stops.wait_for(stopped) => None,
        }
    }

    fn stop(&self, all: bool) {
        let epoch = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.stops.send_modify(|s| {
            s.foreground = epoch;
            if all {
                s.all = epoch;
            }
        });
    }

    /// iOS: the app entered the background.
    fn left_screen(&self) {
        self.left.store(true, Ordering::SeqCst);
        self.stop(false);
    }

    /// Back on screen after a trip to the background: whatever was running
    /// may have been frozen, and a fresh pass follows at once.
    fn back_on_screen(&self) {
        if self.left.swap(false, Ordering::SeqCst) {
            self.stop(true);
        }
    }
}

/// iOS's background time ran out: every pass stops now.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn time_is_up() {
    if let Some(app) = APP.get() {
        app.state::<PassCancel>().stop(true);
    }
}

/// One pass over `silo` (`manual`: as the Sync button asks, every wait
/// cleared), then what follows a pass that ran. `None` when the app's
/// suspension stopped it; the screen hears a skipped report, so its
/// progress line ends.
pub async fn run_pass(
    app: &AppHandle,
    kind: PassKind,
    silo: &SiloEntry,
    manual: bool,
) -> Option<Result<SyncReport, String>> {
    let state = app.state::<AppState>();
    let host = MobileHost(app.clone());
    let pass = async {
        if manual {
            silentsilo_app::sync_now(&state, &host, silo).await
        } else {
            silentsilo_app::run_sync_pass(&state, &host, silo).await
        }
    };
    let outcome = app.state::<PassCancel>().run(kind, pass).await;
    if let Some(Ok(report)) = &outcome
        && report.opened_key_removed
    {
        let (app, silo) = (app.clone(), silo.clone());
        let _ =
            tauri::async_runtime::spawn_blocking(move || lock_for_removed_key(&app, &silo)).await;
        return outcome;
    }
    match &outcome {
        // Outside the cancel: a pass that finished stays finished. Not on
        // the way out, whose time is for the push.
        Some(Ok(report)) if kind == PassKind::Foreground => {
            crate::backup::after_pass(app, silo, report).await;
        }
        Some(_) => {}
        None => host.emit(AppEvent::SyncReport(SyncReport {
            silo_id: silo.id.to_string(),
            configured: true,
            skipped: true,
            ..SyncReport::default()
        })),
    }
    outcome
}

/// Long work starts or ends, from the page: a join, an import of many
/// files. While any runs, the screen stays on, iOS grants time if the app is
/// left, and a lock that falls due waits for the work to end.
#[tauri::command]
pub async fn app_busy(app: AppHandle, on: bool) -> Result<(), String> {
    let lock = app.state::<BackgroundLock>();
    if on {
        if lock.busy.fetch_add(1, Ordering::SeqCst) == 0 {
            if let Ok(mut at) = lock.busy_since.lock() {
                *at = Some(since_boot());
            }
            keep_awake(&app, true).await;
        }
    } else if lock
        .busy
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
        == Ok(1)
    {
        if let Ok(mut at) = lock.busy_since.lock() {
            *at = None;
        }
        keep_awake(&app, false).await;
        if lock.lock_held.swap(false, Ordering::SeqCst) {
            // On screen, the user sees the silo: it closes at once.
            lock_soon(&app, !lock.is_visible());
        }
    }
    Ok(())
}

async fn keep_awake(app: &AppHandle, on: bool) {
    let _ = app
        .state::<crate::device_key::DeviceKey<tauri::Wry>>()
        .keep_awake(on)
        .await;
}

/// Whether the armed lock's deadline passed while the process could not act
/// on it (Android freezes a cached app's timers). If so the lock starts now,
/// and the caller treats the silo as locked: nothing is read from a session
/// that is overdue. Asked first on every way in from outside the window.
pub fn past_deadline(app: &AppHandle) -> bool {
    let lock = app.state::<BackgroundLock>();
    let due = lock
        .deadline
        .lock()
        .ok()
        .and_then(|d| *d)
        .is_some_and(|d| since_boot() >= d);
    if due && !lock.work_holds() {
        // Overdue: closed at once, not left open while changes go out.
        lock_soon(app, false);
        return true;
    }
    false
}

/// Locks after `delay` unless the app comes back or goes away again first.
fn arm(app: &AppHandle, delay: u64) {
    let lock = app.state::<BackgroundLock>();
    let generation = lock.generation.fetch_add(1, Ordering::SeqCst) + 1;
    if delay == 0 {
        lock_soon(app, true);
        return;
    }
    let app = app.clone();
    let armed = since_boot();
    let delay = Duration::from_secs(delay);
    if let Ok(mut deadline) = lock.deadline.lock() {
        *deadline = Some(armed + delay);
    }
    tauri::async_runtime::spawn(async move {
        // In steps, reading the clock that counts sleep each time, so a
        // phone that slept past the deadline locks soon after it wakes.
        loop {
            let left = delay.saturating_sub(since(armed));
            if left.is_zero() {
                break;
            }
            tokio::time::sleep(left.min(TIMER_STEP)).await;
            if app
                .state::<BackgroundLock>()
                .generation
                .load(Ordering::SeqCst)
                != generation
            {
                return;
            }
        }
        let lock = app.state::<BackgroundLock>();
        if lock.generation.load(Ordering::SeqCst) == generation {
            lock_soon(&app, true);
        }
    });
}

/// Autofill or a passkey opened a silo into the app while it is away. The
/// suspend timer already ran or was never started for this, so one starts
/// now. A short grace when the choice is "at once", so the fill that opened
/// it can finish.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn opened_while_away(app: &AppHandle) {
    let lock = app.state::<BackgroundLock>();
    if lock.foreground.load(Ordering::SeqCst) {
        return;
    }
    arm(app, lock_after(app).max(5));
}

/// The timer may not have run while Android had the process frozen, so the
/// elapsed time is checked again before anything is shown.
#[cfg_attr(not(mobile), allow(dead_code))]
pub fn resumed(app: &AppHandle) {
    #[cfg(feature = "e2e")]
    crate::e2e::note(app, "resumed");
    let lock = app.state::<BackgroundLock>();
    app.state::<PassCancel>().back_on_screen();
    lock.generation.fetch_add(1, Ordering::SeqCst);
    lock.foreground.store(true, Ordering::SeqCst);
    lock.visible.store(true, Ordering::SeqCst);
    crate::viewer::wipe_opened(app);
    let away = lock
        .suspended_at
        .lock()
        .ok()
        .and_then(|mut at| at.take())
        .map(since);
    let away_prompting = lock
        .prompt_suspended_at
        .lock()
        .ok()
        .and_then(|mut at| at.take());
    let overdue = away.is_some_and(|away| away >= Duration::from_secs(lock_after(app)))
        || away_prompting.is_some_and(|(at, limit)| {
            since(at) >= Duration::from_secs(lock_after(app).max(limit))
        });
    if let Ok(mut deadline) = lock.deadline.lock() {
        // Overdue stays due until the lock clears it, so the page asking in
        // the meantime is told the silo is locked.
        *deadline = overdue.then_some(Duration::ZERO);
    }
    if overdue {
        // Back after the lock fell due: closed before anything shows, and
        // what was not sent goes at the next unlock.
        lock_soon(app, false);
    } else if away.is_some() {
        // Back from elsewhere with the silo open: a pass now, past any wait
        // the copies collected while the system kept the app offline.
        crate::commands::wake_sync_all(app);
    }
}

/// Window events arrive on the main thread, which closing a silo must not
/// hold: it writes the database and then needs that thread to tell the page.
/// `send_first` sends what is waiting before closing, for a lock nobody is
/// looking at.
fn lock_soon(app: &AppHandle, send_first: bool) {
    let lock = app.state::<BackgroundLock>();
    if lock.work_holds() {
        if !lock.lock_held.swap(true, Ordering::SeqCst) {
            hold_until_limit(app);
        }
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if send_first {
            lock_all(&app);
        } else {
            close_all(&app);
        }
    });
}

/// A lock held back for busy work still happens once the work outlasts
/// [`BUSY_LIMIT`].
fn hold_until_limit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(TIMER_STEP).await;
            let lock = app.state::<BackgroundLock>();
            if !lock.lock_held.load(Ordering::SeqCst) {
                return;
            }
            if !lock.work_holds() {
                if lock.lock_held.swap(false, Ordering::SeqCst) {
                    keep_awake(&app, false).await;
                    lock_soon(&app, !lock.is_visible());
                }
                return;
            }
        }
    });
}

#[tauri::command(async)]
pub fn lock_after_get(app: AppHandle) -> u64 {
    lock_after(&app)
}

#[tauri::command(async)]
pub fn lock_after_set(app: AppHandle, seconds: u64) -> Result<(), String> {
    if !CHOICES.contains(&seconds) {
        return Err("That is not one of the choices.".into());
    }
    let path = prefs_path(&app).ok_or_else(|| "No place to save the setting.".to_string())?;
    std::fs::write(path, seconds.to_string()).map_err(|e| e.to_string())
}

/// The running app, for Kotlin code outside its window: the Quick Settings
/// tile and the screen-off receiver.
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn app() -> Option<&'static AppHandle> {
    APP.get()
}

pub fn remember(app: &AppHandle) {
    let _ = APP.set(app.clone());
    if let (Ok(data), Ok(cache)) = (crate::paths::data_dir(app), app.path().app_cache_dir()) {
        keep_the_old_default(&data);
        let _ = DIRS.set((data, cache));
    }
}

/// A phone that had silos before this release and never chose a time keeps
/// the 30 seconds it had: an update should not keep a silo open longer
/// without asking. Written on the first start of this release, so a new
/// install gets the new default and keeps it.
fn keep_the_old_default(data: &std::path::Path) {
    let path = data.join("lock-after");
    if path.exists() {
        return;
    }
    let had_silos = silentsilo_vault::registry_path(data).exists();
    let seconds = if had_silos { 30 } else { DEFAULT_LOCK_AFTER };
    // The folder may not exist yet on a first start, and a write lost then
    // would read a later start, with silos, as an update.
    let _ = std::fs::create_dir_all(data);
    let _ = std::fs::write(path, seconds.to_string());
}

/// Locks everything now, from outside the window. Nothing is open when the
/// app is not running, so there is nothing to do then.
///
/// Off the calling thread: Kotlin calls this on the main thread, and closing
/// a silo both writes its database and tells the page, which needs that same
/// thread. Doing it inline froze the app until Android killed it.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn lock_from_outside() {
    if let Some(app) = APP.get().cloned() {
        tauri::async_runtime::spawn_blocking(move || {
            lock_all(&app);
            crate::viewer::wipe_opened(&app);
        });
    }
}

/// Whether leaving the screen now should keep the app syncing: a silo open,
/// a delay before it locks, and no picker or key sheet of the app's own on
/// top, which is not leaving.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn keeps_syncing() -> bool {
    APP.get().is_some_and(|app| {
        let lock = app.state::<BackgroundLock>();
        lock_after(app) > 0 && lock.prompts.load(Ordering::SeqCst) == 0 && any_open()
    })
}

/// One pass for every open silo, for the service that keeps the app
/// syncing in the background. Blocks its caller's thread, at most a minute.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn sync_open() -> bool {
    let Some(app) = APP.get().cloned() else {
        return false;
    };
    if !any_open() {
        return false;
    }
    let open = app.state::<AppState>().open_silo_ids();
    tauri::async_runtime::block_on(push_unsent(&app, open, SYNC_LIMIT));
    true
}

/// The longest one background pass may take.
const SYNC_LIMIT: Duration = Duration::from_secs(60);

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn any_open() -> bool {
    APP.get().is_some_and(|app| {
        !past_deadline(app) && !app.state::<AppState>().open_silo_ids().is_empty()
    })
}

fn screen_off_path(_app: &AppHandle) -> Option<PathBuf> {
    data_dir().map(|d| d.join("lock-on-screen-off"))
}

/// On unless turned off: a phone left on a table with the silo open is the
/// case this exists for.
pub fn lock_on_screen_off(app: &AppHandle) -> bool {
    screen_off_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .is_none_or(|s| s.trim() != "0")
}

/// The screen went off (on the iPhone, the phone locked): lock at once when
/// the user wants that, whatever the background delay.
#[cfg_attr(not(mobile), allow(dead_code))]
pub fn screen_off() {
    if let Some(app) = APP.get()
        && lock_on_screen_off(app)
    {
        lock_soon(app, true);
    }
}

#[tauri::command(async)]
pub fn lock_on_screen_off_get(app: AppHandle) -> bool {
    lock_on_screen_off(&app)
}

#[tauri::command(async)]
pub fn lock_on_screen_off_set(app: AppHandle, on: bool) -> Result<(), String> {
    let path = screen_off_path(&app).ok_or_else(|| "No place to save the setting.".to_string())?;
    std::fs::write(path, if on { "1" } else { "0" }).map_err(|e| e.to_string())
}

#[cfg(test)]
mod pass_cancel_tests {
    use super::*;

    /// A pass that runs until stopped, as one frozen mid-request does.
    async fn hangs() {
        std::future::pending::<()>().await
    }

    #[test]
    fn leaving_the_screen_stops_only_a_pass_begun_on_it() {
        tauri::async_runtime::block_on(async {
            let cancel = std::sync::Arc::new(PassCancel::default());
            let (on_screen, way_out) = {
                let a = cancel.clone();
                let b = cancel.clone();
                let on_screen = tauri::async_runtime::spawn(async move {
                    a.run(PassKind::Foreground, hangs()).await
                });
                let way_out =
                    tauri::async_runtime::spawn(
                        async move { b.run(PassKind::WayOut, hangs()).await },
                    );
                (on_screen, way_out)
            };
            tokio::time::sleep(Duration::from_millis(50)).await;
            cancel.left_screen();
            assert_eq!(on_screen.await.unwrap(), None);
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert!(
                !way_out.inner().is_finished(),
                "the way-out pass keeps its time"
            );
            cancel.back_on_screen();
            assert_eq!(way_out.await.unwrap(), None);
        });
    }

    #[test]
    fn a_pass_begun_after_a_stop_runs() {
        tauri::async_runtime::block_on(async {
            let cancel = PassCancel::default();
            cancel.stop(true);
            assert_eq!(cancel.run(PassKind::Foreground, async { 7 }).await, Some(7));
            // Coming back without having left stops nothing.
            cancel.back_on_screen();
            assert_eq!(cancel.run(PassKind::WayOut, async { 8 }).await, Some(8));
        });
    }
}

#[cfg(test)]
mod removed_key_tests {
    /// Every pass goes through `run_pass`, which locks a silo whose own key
    /// was removed elsewhere. A second caller of core's pass would skip that
    /// lock without anything failing.
    #[test]
    fn every_pass_locks_a_silo_whose_key_went() {
        let source = include_str!("background.rs").replace("\r\n", "\n");
        let app_code = &source[..source.find("#[cfg(test)]").unwrap()];
        let start = app_code.find("pub async fn run_pass(").unwrap();
        let run_pass = &app_code[start..start + app_code[start..].find("\n}\n").unwrap()];
        assert!(run_pass.contains("report.opened_key_removed"));
        assert!(run_pass.contains("lock_for_removed_key"));
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut dirs = vec![src];
        while let Some(dir) = dirs.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    dirs.push(path);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    let source = std::fs::read_to_string(&path)
                        .unwrap()
                        .replace("\r\n", "\n");
                    let code = source.split("#[cfg(test)]").next().unwrap();
                    let calls = code.matches("silentsilo_app::run_sync_pass(").count()
                        + code.matches("silentsilo_app::sync_now(").count();
                    let allowed = if path.ends_with("background.rs") {
                        2
                    } else {
                        0
                    };
                    assert_eq!(
                        calls,
                        allowed,
                        "{} calls core's pass itself",
                        path.display()
                    );
                }
            }
        }
    }
}
