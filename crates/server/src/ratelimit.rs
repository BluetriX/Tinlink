//! Simple in-memory limiters: against password guessing and poke spam.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use uuid::Uuid;

/// Failed attempts allowed per key within `WINDOW`.
pub const MAX_FAILURES: u32 = 10;
pub const WINDOW: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub struct LoginLimiter {
    failures: Mutex<HashMap<String, (u32, Instant)>>,
}

impl LoginLimiter {
    /// Returns how long the key is still blocked, if it is.
    pub fn blocked_for(&self, key: &str) -> Option<Duration> {
        let map = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        let (count, since) = map.get(key)?;
        let elapsed = since.elapsed();
        (*count >= MAX_FAILURES && elapsed < WINDOW).then(|| WINDOW - elapsed)
    }

    pub fn record_failure(&self, key: &str) {
        let mut map = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        // Drop stale entries so the map cannot grow without bound.
        if map.len() > 10_000 {
            map.retain(|_, (_, since)| since.elapsed() < WINDOW);
        }
        let entry = map.entry(key.to_owned()).or_insert((0, Instant::now()));
        if entry.1.elapsed() >= WINDOW {
            *entry = (0, Instant::now());
        }
        entry.0 += 1;
    }

    pub fn reset(&self, key: &str) {
        self.failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(key);
    }
}

/// Pokes: one per sender and recipient every `POKE_PAIR_GAP`, and at most
/// `POKE_BURST` per sender within `POKE_WINDOW`.
pub const POKE_PAIR_GAP: Duration = Duration::from_secs(3);
pub const POKE_BURST: usize = 10;
pub const POKE_WINDOW: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct PokeLimiter {
    /// Sender -> recent pokes (recipient, when), oldest first.
    sent: Mutex<HashMap<Uuid, Vec<(Uuid, Instant)>>>,
}

impl PokeLimiter {
    /// Records a poke if allowed; otherwise returns how long to wait.
    pub fn try_poke(&self, from: Uuid, to: Uuid) -> Result<(), Duration> {
        self.try_poke_at(from, to, Instant::now())
    }

    fn try_poke_at(&self, from: Uuid, to: Uuid, now: Instant) -> Result<(), Duration> {
        let mut map = self.sent.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() > 10_000 {
            map.retain(|_, list| {
                list.last()
                    .is_some_and(|(_, at)| now.duration_since(*at) < POKE_WINDOW)
            });
        }
        let list = map.entry(from).or_default();
        list.retain(|(_, at)| now.duration_since(*at) < POKE_WINDOW);
        if let Some((_, at)) = list.iter().rev().find(|(user, _)| *user == to) {
            let since = now.duration_since(*at);
            if since < POKE_PAIR_GAP {
                return Err(POKE_PAIR_GAP - since);
            }
        }
        if list.len() >= POKE_BURST {
            return Err(POKE_WINDOW - now.duration_since(list[0].1));
        }
        list.push((to, now));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pokes_are_spaced_and_capped() {
        let limiter = PokeLimiter::default();
        let (a, b) = (Uuid::now_v7(), Uuid::now_v7());
        let t0 = Instant::now();
        assert!(limiter.try_poke_at(a, b, t0).is_ok());
        assert!(
            limiter
                .try_poke_at(a, b, t0 + Duration::from_secs(1))
                .is_err()
        );
        // Someone else, or the same person a bit later, is fine.
        assert!(
            limiter
                .try_poke_at(b, a, t0 + Duration::from_secs(1))
                .is_ok()
        );
        let mut t = t0 + POKE_PAIR_GAP;
        for _ in 1..POKE_BURST {
            assert!(limiter.try_poke_at(a, b, t).is_ok());
            t += POKE_PAIR_GAP;
        }
        // The burst is used up until the first poke leaves the window.
        assert!(limiter.try_poke_at(a, Uuid::now_v7(), t).is_err());
        assert!(
            limiter
                .try_poke_at(a, b, t0 + POKE_WINDOW + POKE_PAIR_GAP)
                .is_ok()
        );
    }

    #[test]
    fn blocks_after_max_failures() {
        let limiter = LoginLimiter::default();
        for _ in 0..MAX_FAILURES - 1 {
            limiter.record_failure("erik");
        }
        assert!(limiter.blocked_for("erik").is_none());
        limiter.record_failure("erik");
        assert!(limiter.blocked_for("erik").is_some());
        assert!(limiter.blocked_for("other").is_none());
        limiter.reset("erik");
        assert!(limiter.blocked_for("erik").is_none());
    }
}
