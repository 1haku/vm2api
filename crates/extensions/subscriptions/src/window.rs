use chrono::{DateTime, FixedOffset, TimeZone, Utc};

pub const DAY_MS: i64 = 86_400_000;
pub const WEEK_MS: i64 = 7 * DAY_MS;

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn iso_from_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn parse_iso_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// Start of the current Asia/Shanghai calendar day as UTC ISO-8601 string.
pub fn shanghai_day_start_iso(now_ms_val: i64) -> String {
    let shanghai = FixedOffset::east_opt(8 * 3600).expect("valid offset");
    let utc = DateTime::<Utc>::from_timestamp_millis(now_ms_val).unwrap_or_else(Utc::now);
    let local = utc.with_timezone(&shanghai).date_naive();
    let start_local = local
        .and_hms_opt(0, 0, 0)
        .expect("valid midnight");
    let start_utc = shanghai
        .from_local_datetime(&start_local)
        .single()
        .unwrap_or_else(|| utc.with_timezone(&shanghai))
        .with_timezone(&Utc);
    start_utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[derive(Debug, Clone)]
pub struct WeeklyWindow {
    pub start_ms: i64,
    pub end_ms: i64,
    pub status: &'static str,
}

/// Resolve weekly quota window for either independent or slot-anchored mode.
pub fn resolve_weekly_window(
    mode: &str,
    window_start: Option<&str>,
    window_end: Option<&str>,
    reset_at: &str,
    now_ms_val: i64,
) -> Option<WeeklyWindow> {
    if mode != "slot" {
        return None;
    }
    let start_ms = window_start.and_then(parse_iso_ms);
    let end_ms = window_end.and_then(parse_iso_ms);
    match (start_ms, end_ms) {
        (Some(s), Some(e)) if e > s && e > now_ms_val => {
            let floor = parse_iso_ms(reset_at).unwrap_or(s);
            Some(WeeklyWindow {
                start_ms: s.max(floor),
                end_ms: e,
                status: "synced",
            })
        }
        _ => Some(WeeklyWindow {
            start_ms: parse_iso_ms(reset_at).unwrap_or(now_ms_val),
            end_ms: 0,
            status: "waiting",
        }),
    }
}

pub struct Progress {
    pub day_start_iso: String,
    pub week_start_iso: String,
    pub daily_reset_at: String,
    pub weekly_reset_at: Option<String>,
    pub weekly_reset_mode: String,
    pub weekly_sync_status: &'static str,
}

pub fn compute_window_progress(
    reset_at: &str,
    daily_quota_reset_at: Option<&str>,
    weekly_reset_mode: &str,
    weekly_window_start: Option<&str>,
    weekly_window_end: Option<&str>,
    now_ms_val: i64,
) -> Progress {
    let day = shanghai_day_start_iso(now_ms_val);
    let day_ms = parse_iso_ms(&day).unwrap_or(now_ms_val);
    let daily_override = daily_quota_reset_at.and_then(parse_iso_ms).unwrap_or(0);
    let day_start_ms = day_ms.max(daily_override);

    let official = resolve_weekly_window(
        weekly_reset_mode,
        weekly_window_start,
        weekly_window_end,
        reset_at,
        now_ms_val,
    );
    let week_start_ms = if let Some(ref w) = official {
        w.start_ms
    } else {
        let base = parse_iso_ms(reset_at).unwrap_or(now_ms_val);
        let elapsed = (now_ms_val - base).max(0);
        base + (elapsed / WEEK_MS) * WEEK_MS
    };
    let week_end_ms = official
        .as_ref()
        .map(|w| w.end_ms)
        .unwrap_or(week_start_ms + WEEK_MS);
    let midnight = day_ms + DAY_MS;
    let daily_reset_ms = if week_end_ms > now_ms_val {
        midnight.min(week_end_ms)
    } else {
        midnight
    };
    let status = official.as_ref().map(|w| w.status).unwrap_or("independent");
    let weekly_reset_at = if week_end_ms > 0 {
        Some(iso_from_ms(week_end_ms))
    } else {
        None
    };

    Progress {
        day_start_iso: iso_from_ms(day_start_ms),
        week_start_iso: iso_from_ms(week_start_ms),
        daily_reset_at: iso_from_ms(daily_reset_ms),
        weekly_reset_at,
        weekly_reset_mode: weekly_reset_mode.to_string(),
        weekly_sync_status: status,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shanghai_midnight_matches_utc_minus_8() {
        // 2026-12-23T16:30:00Z is 2026-12-24T00:30:00+08:00 -> day start 2026-12-23T16:00:00.000Z
        let ms = parse_iso_ms("2026-12-23T16:30:00Z").unwrap();
        assert_eq!(shanghai_day_start_iso(ms), "2026-12-23T16:00:00.000Z");
    }

    #[test]
    fn independent_weekly_window_rolls_forward() {
        let now = parse_iso_ms("2026-12-24T00:00:00Z").unwrap();
        let p = compute_window_progress("2026-12-01T00:00:00Z", None, "independent", None, None, now);
        assert_eq!(p.weekly_sync_status, "independent");
        assert_eq!(p.week_start_iso, "2026-12-22T00:00:00.000Z");
        assert_eq!(p.weekly_reset_at.as_deref(), Some("2026-12-29T00:00:00.000Z"));
    }
}
