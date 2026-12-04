//! Fixed one-minute window per client. Counts every authenticated request,
//! send call, and image sent via `send_image`.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const REQUESTS_PER_MINUTE: u32 = 60;
pub const SENDS_PER_MINUTE: u32 = 10;
/// Caps total images queued per client per minute so a single 20-image call cannot bypass send
/// throttling by multiplying throughput 20x.
pub const IMAGES_PER_MINUTE: u32 = 60;
const WINDOW: Duration = Duration::from_secs(60);

/// Per-request send budget cost evaluated before the handler runs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SendCost {
    pub is_send: bool,
    pub image_count: u32,
}

impl SendCost {
    pub const NONE: Self = Self {
        is_send: false,
        image_count: 0,
    };
    pub const TEXT_SEND: Self = Self {
        is_send: true,
        image_count: 0,
    };

    pub const fn images(image_count: u32) -> Self {
        Self {
            is_send: true,
            image_count,
        }
    }
}

struct Window {
    start: Instant,
    requests: u32,
    sends: u32,
    images: u32,
}

#[derive(Default)]
pub struct RateLimiter {
    windows: Mutex<HashMap<String, Window>>,
}

impl RateLimiter {
    /// Checks request, send-call, and per-image budgets within the current 1-minute window.
    /// `Err(retry_after_secs)` when any limit would be exceeded.
    pub fn check_with_cost(&self, client: &str, cost: SendCost) -> Result<(), u64> {
        let mut map = match self.windows.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let now = Instant::now();
        let window = map.entry(client.to_string()).or_insert(Window {
            start: now,
            requests: 0,
            sends: 0,
            images: 0,
        });
        if now.duration_since(window.start) >= WINDOW {
            *window = Window {
                start: now,
                requests: 0,
                sends: 0,
                images: 0,
            };
        }
        let retry = WINDOW
            .saturating_sub(now.duration_since(window.start))
            .as_secs()
            .max(1);
        if window.requests >= REQUESTS_PER_MINUTE {
            return Err(retry);
        }
        window.requests += 1;
        if cost.is_send {
            if window.sends >= SENDS_PER_MINUTE {
                return Err(retry);
            }
            if cost.image_count > 0
                && window.images.saturating_add(cost.image_count) > IMAGES_PER_MINUTE
            {
                return Err(retry);
            }
            window.sends += 1;
            window.images = window.images.saturating_add(cost.image_count);
        }
        Ok(())
    }
}
