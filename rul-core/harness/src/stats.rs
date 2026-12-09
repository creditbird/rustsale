//! Percentile helpers for the AOT timing test and benchmark.

/// p50 / p99 / max of a sample, in nanoseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Percentiles {
    /// Number of samples.
    pub n: usize,
    /// Median.
    pub p50: u64,
    /// 99th percentile (nearest rank).
    pub p99: u64,
    /// Maximum.
    pub max: u64,
}

impl Percentiles {
    /// Nearest-rank percentiles; `None` for an empty sample.
    #[must_use]
    pub fn of(samples: &[u64]) -> Option<Self> {
        let mut v = samples.to_vec();
        v.sort_unstable();
        let rank = |p: usize| -> Option<u64> {
            let idx = (p * v.len()).div_ceil(100).saturating_sub(1);
            v.get(idx).copied()
        };
        Some(Self {
            n: v.len(),
            p50: rank(50)?,
            p99: rank(99)?,
            max: v.last().copied()?,
        })
    }
}

impl std::fmt::Display for Percentiles {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "n={} p50={:.1}us p99={:.1}us max={:.1}us",
            self.n,
            self.p50 as f64 / 1e3,
            self.p99 as f64 / 1e3,
            self.max as f64 / 1e3
        )
    }
}
