//! Desktop notifications: the test notification.

use crate::error::CoreApiError;
use crate::runtime::{on_core, state_of};
use nsh_core::JsonValue;
use nsh_core::prelude::*;
use rustsale_core::notification::{self, NotificationManager};
use std::sync::Arc;

/// Desktop notification behaviour that belongs to the window, not the CRM data.
#[module]
pub struct Desktop;

#[module]
impl Desktop {
    /// Shows a test desktop notification and emits `desktop-notification-sent` with
    /// `{ test: true, sound }`.
    pub async fn test_notification() -> Result<JsonValue, JsError> {
        on_core(move |h| async move {
            let app = h.clone();
            let state = state_of::<Arc<NotificationManager>>(&h)?;
            Ok::<_, CoreApiError>(notification::test_desktop_notification(app, state).await?)
        })
        .await
    }
}
