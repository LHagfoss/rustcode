use super::model::ScheduleSpec;
use super::{DaemonError, Result};
use chrono::{DateTime, Duration, LocalResult, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use cron::Schedule;
use std::str::FromStr;

/// How far ahead a [`ScheduleSpec::Manual`] job's due time is kept: far
/// enough never to arrive, near enough for every clock and timer to hold.
const MANUAL_HORIZON_DAYS: i64 = 3650;

const WEEKDAYS: [&str; 7] = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

/// A standard cron's weekday field (0 or 7 = Sunday, 1 = Monday) in names, which the `cron`
/// crate reads the same way: it numbers weekdays from Sunday = 1, so a plain `1-5` would run
/// Sunday to Thursday. Parts it cannot read as numbers (names, `*`, `*/2`) stay as written.
fn standard_weekdays(field: &str) -> String {
    let mut names: Vec<String> = Vec::new();
    for part in field.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((range, step)) => (range, step.parse::<usize>().ok().filter(|step| *step > 0)),
            None => (part, Some(1)),
        };
        let bounds = match range.split_once('-') {
            Some((from, to)) => from.parse::<usize>().ok().zip(to.parse::<usize>().ok()),
            None if !part.contains('/') => range.parse::<usize>().ok().map(|day| (day, day)),
            None => None,
        };
        match (bounds, step) {
            (Some((from, to)), Some(step)) if from <= to && to <= 7 => {
                for day in (from..=to).step_by(step) {
                    let name = WEEKDAYS[day % 7].to_string();
                    if !names.contains(&name) {
                        names.push(name);
                    }
                }
            }
            _ => names.push(part.to_string()),
        }
    }
    names.join(",")
}

/// A five-field cron with its weekday field read the standard way (see `standard_weekdays`).
fn standard_cron(expression: &str) -> String {
    let mut fields: Vec<String> = expression.split_whitespace().map(str::to_string).collect();
    if let Some(weekday) = fields.get_mut(4) {
        *weekday = standard_weekdays(weekday);
    }
    fields.join(" ")
}

fn cron_parts(spec: &ScheduleSpec) -> Result<(Schedule, Tz)> {
    let (expression, timezone) = match spec {
        ScheduleSpec::Cron {
            expression,
            timezone,
            ..
        } => (standard_cron(expression), timezone.as_str()),
        ScheduleSpec::Daily {
            hour,
            minute,
            timezone,
            ..
        } => (format!("{minute} {hour} * * *"), timezone.as_str()),
        ScheduleSpec::Monthly {
            day,
            hour,
            minute,
            timezone,
            ..
        } => (format!("{minute} {hour} {day} * *"), timezone.as_str()),
        ScheduleSpec::Once { .. } | ScheduleSpec::Manual => {
            return Err(DaemonError::InvalidSchedule(
                "one-shot and manual schedules do not contain cron fields".into(),
            ));
        }
    };
    parse_cron(&expression, timezone)
}

fn parse_cron(expression: &str, timezone: &str) -> Result<(Schedule, Tz)> {
    let field_count = expression.split_whitespace().count();
    if field_count != 5 {
        return Err(DaemonError::InvalidSchedule(
            "cron expressions must contain exactly five fields".into(),
        ));
    }
    let cron = Schedule::from_str(&format!("0 {expression}"))
        .map_err(|error| DaemonError::InvalidSchedule(format!("cron expression: {error}")))?;
    let timezone = timezone
        .parse::<Tz>()
        .map_err(|_| DaemonError::InvalidSchedule(format!("unknown timezone `{timezone}`")))?;
    Ok((cron, timezone))
}

pub fn validate(spec: &ScheduleSpec) -> Result<()> {
    match spec {
        ScheduleSpec::Daily { hour, minute, .. } => {
            if *hour > 23 || *minute > 59 {
                return Err(DaemonError::InvalidSchedule(
                    "daily hour/minute is outside its valid range".into(),
                ));
            }
            cron_parts(spec).map(|_| ())
        }
        ScheduleSpec::Monthly {
            day, hour, minute, ..
        } => {
            if !(1..=31).contains(day) || *hour > 23 || *minute > 59 {
                return Err(DaemonError::InvalidSchedule(
                    "monthly day/hour/minute is outside its valid range".into(),
                ));
            }
            cron_parts(spec).map(|_| ())
        }
        ScheduleSpec::Cron {
            additional,
            timezone,
            ..
        } => {
            if additional.len() > 7 {
                return Err(DaemonError::InvalidSchedule(
                    "an autopilot supports up to eight schedules".into(),
                ));
            }
            cron_parts(spec)?;
            for trigger in additional {
                parse_cron(&standard_cron(&trigger.expression), timezone)?;
            }
            Ok(())
        }
        ScheduleSpec::Once { .. } | ScheduleSpec::Manual => Ok(()),
    }
}

pub fn next_after(spec: &ScheduleSpec, after: DateTime<Utc>) -> Result<DateTime<Utc>> {
    if let ScheduleSpec::Once { at } = spec {
        return (*at > after)
            .then_some(*at)
            .ok_or_else(|| DaemonError::InvalidSchedule("one-shot schedule has elapsed".into()));
    }
    if matches!(spec, ScheduleSpec::Manual) {
        return Ok(after + Duration::days(MANUAL_HORIZON_DAYS));
    }

    let (schedule, timezone) = cron_parts(spec)?;
    let mut next = next_cron(&schedule, timezone, after)?;
    if let ScheduleSpec::Cron { additional, .. } = spec {
        for trigger in additional.iter().filter(|t| !t.paused) {
            let (extra, _) = parse_cron(&standard_cron(&trigger.expression), timezone.name())?;
            next = next.min(next_cron(&extra, timezone, after)?);
        }
    }
    Ok(next)
}

fn next_cron(schedule: &Schedule, timezone: Tz, after: DateTime<Utc>) -> Result<DateTime<Utc>> {
    let local_after = after.with_timezone(&timezone).naive_local();
    let civil_cursor = Utc.from_utc_datetime(&local_after);

    for candidate in schedule.after(&civil_cursor).take(10_000) {
        let mut civil = candidate.naive_utc();
        for _ in 0..=(26 * 60) {
            let resolved = match timezone.from_local_datetime(&civil) {
                LocalResult::Single(value) => Some(value.with_timezone(&Utc)),
                LocalResult::Ambiguous(first, second) => {
                    Some(first.min(second).with_timezone(&Utc))
                }
                LocalResult::None => None,
            };
            if let Some(instant) = resolved {
                if instant > after {
                    return Ok(instant);
                }
                break;
            }
            civil += Duration::minutes(1);
            civil = civil
                .with_second(0)
                .and_then(|value| value.with_nanosecond(0))
                .unwrap_or(civil);
        }
    }

    Err(DaemonError::InvalidSchedule(
        "cron expression has no future occurrence".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::super::model::{MisfirePolicy, ScheduleSpec};
    use chrono::{TimeZone, Utc};

    fn utc(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> chrono::DateTime<Utc> {
        Utc.with_ymd_and_hms(year, month, day, hour, minute, 0)
            .single()
            .unwrap()
    }

    #[test]
    fn recurring_triggers_share_one_timeline_and_coalesce_overlaps() {
        let mut spec: ScheduleSpec = serde_json::from_value(serde_json::json!({
            "kind":"cron","timezone":"UTC","expression":"0 9 * * *",
            "additional":[{"expression":"0 9,17 * * 1-5"},{"expression":"0 12 * * *","paused":true}]
        }))
        .unwrap();
        spec.validate().unwrap();
        let morning = spec.next_after(utc(2026, 12, 17, 8, 0)).unwrap();
        assert_eq!(morning, utc(2026, 12, 17, 9, 0));
        assert_eq!(spec.next_after(morning).unwrap(), utc(2026, 12, 17, 17, 0));
        assert_eq!(
            spec.next_after(utc(2026, 12, 19, 9, 0)).unwrap(),
            utc(2026, 12, 20, 9, 0)
        );
        if let ScheduleSpec::Cron { additional, .. } = &mut spec {
            additional[0].expression = "bad".into();
        }
        assert!(spec.validate().is_err());
    }

    #[test]
    fn a_manual_schedule_is_never_due_on_its_own() {
        let now = utc(2026, 11, 19, 9, 0);
        assert!(ScheduleSpec::Manual.validate().is_ok());
        let next = ScheduleSpec::Manual.next_after(now).unwrap();
        assert!(next - now >= chrono::Duration::days(3000), "{next}");
        assert_eq!(
            ScheduleSpec::Manual.misfire_policy(),
            MisfirePolicy::RunOnce
        );
    }

    #[test]
    fn daily_schedule_uses_iana_timezone() {
        let schedule = ScheduleSpec::daily(8, 0, "Europe/Oslo", MisfirePolicy::SkipMissed)
            .expect("valid daily schedule");
        assert_eq!(
            schedule.next_after(utc(2026, 1, 15, 6, 59)).unwrap(),
            utc(2026, 1, 15, 7, 0)
        );
    }

    #[test]
    fn monthly_schedule_advances_to_next_valid_month() {
        let schedule = ScheduleSpec::monthly(31, 9, 15, "Europe/Oslo", MisfirePolicy::RunOnce)
            .expect("valid monthly schedule");
        assert_eq!(
            schedule.next_after(utc(2026, 4, 1, 0, 0)).unwrap(),
            utc(2026, 5, 31, 7, 15)
        );
    }

    #[test]
    fn invalid_cron_expression_is_rejected() {
        let error =
            ScheduleSpec::cron("not a cron", "Europe/Oslo", MisfirePolicy::SkipMissed).unwrap_err();
        assert!(error.to_string().contains("cron"));
    }

    #[test]
    fn spring_forward_moves_nonexistent_time_to_next_valid_instant() {
        let schedule = ScheduleSpec::daily(2, 30, "Europe/Oslo", MisfirePolicy::SkipMissed)
            .expect("valid daily schedule");
        assert_eq!(
            schedule.next_after(utc(2026, 3, 28, 23, 0)).unwrap(),
            utc(2026, 3, 29, 1, 0)
        );
    }

    #[test]
    fn fall_back_ambiguous_time_fires_once_at_first_instant() {
        let schedule = ScheduleSpec::daily(2, 30, "Europe/Oslo", MisfirePolicy::SkipMissed)
            .expect("valid daily schedule");
        let first = schedule.next_after(utc(2026, 10, 24, 23, 0)).unwrap();
        assert_eq!(first, utc(2026, 10, 25, 0, 30));
        assert_eq!(
            schedule.next_after(first).unwrap(),
            utc(2026, 10, 26, 1, 30)
        );
    }

    #[test]
    fn weekday_numbers_are_read_as_standard_cron() {
        // 2026-11-15 is a Sunday.
        let next = |expression: &str| {
            ScheduleSpec::cron(expression, "UTC", MisfirePolicy::SkipMissed)
                .unwrap()
                .next_after(utc(2026, 11, 15, 0, 0))
                .unwrap()
        };
        assert_eq!(next("0 9 * * 1"), utc(2026, 11, 16, 9, 0));
        assert_eq!(next("0 9 * * 1-5"), utc(2026, 11, 16, 9, 0));
        assert_eq!(next("0 9 * * 0"), utc(2026, 11, 15, 9, 0));
        assert_eq!(next("0 9 * * 7"), utc(2026, 11, 15, 9, 0));
        assert_eq!(next("0 9 * * 6"), utc(2026, 11, 21, 9, 0));
        assert_eq!(next("0 9 * * MON-FRI"), utc(2026, 11, 16, 9, 0));
        assert_eq!(super::standard_weekdays("1-5/2,0"), "MON,WED,FRI,SUN");
        assert_eq!(super::standard_weekdays("*"), "*");
    }

    #[test]
    fn recurring_schedules_accept_both_misfire_policies() {
        for policy in [MisfirePolicy::SkipMissed, MisfirePolicy::RunOnce] {
            let schedule = ScheduleSpec::cron("0 8 * * *", "UTC", policy).unwrap();
            assert_eq!(schedule.misfire_policy(), policy);
            schedule.validate().unwrap();
        }
    }
}
