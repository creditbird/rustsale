//! The core's ports on NSH 0.8.1.
//!
//! NSH's platform services (notifications, dialogs, tray, window, launch at
//! login, open URL) answer only on the engine thread, in the reactive
//! context. The core calls its ports from tokio and blocking threads. So
//! every port here is a thin sender: it posts a [`Request`] to the **pump**,
//! a task on the engine thread (see [`crate::host`]), and blocking ports wait
//! for the answer. The pump is the only code that touches NSH services.
//!
//! There is no updater bridge any more (RS-V4 #184): the core never starts an update step, and the
//! TSX app drives `nsh/updater` (`checkForUpdate`, `downloadUpdate`, `installAndRestart`) on its
//! own (`app/stores/updater.ts`). The updater port is the core's no-op one.

use rustsale_core::host::PortError;
use rustsale_core::host::ports::{
    AutostartPort, DesktopNotifier, EventSink, FileDialog, NoopPorts, OpenerPort, PickFileRequest,
    Ports, SaveFileRequest, TrayPort, WindowPort,
};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::mpsc;

type Reply<T> = std::sync::mpsc::Sender<Result<T, PortError>>;

/// What a port asks the pump to do on the engine thread.
pub(crate) enum Request {
    Event {
        name: String,
        payload: Value,
    },
    Notify {
        title: String,
        body: String,
        reply: Reply<()>,
    },
    PickFile {
        request: PickFileRequest,
        reply: Reply<Option<PathBuf>>,
    },
    SaveFile {
        request: SaveFileRequest,
        reply: Reply<Option<PathBuf>>,
    },
    OpenUrl {
        url: String,
        reply: Reply<()>,
    },
    RevealPath {
        path: PathBuf,
        reply: Reply<()>,
    },
    TrayInit {
        reply: Reply<()>,
    },
    MainVisible {
        reply: Reply<bool>,
    },
    ShowMain {
        reply: Reply<()>,
    },
    HideMain {
        reply: Reply<()>,
    },
    Exit,
    AutostartGet {
        reply: Reply<bool>,
    },
    AutostartSet {
        enabled: bool,
        reply: Reply<()>,
    },
}

/// The sending half the ports share.
#[derive(Clone)]
pub(crate) struct Bridge {
    tx: mpsc::UnboundedSender<Request>,
}

impl Bridge {
    pub(crate) fn new(tx: mpsc::UnboundedSender<Request>) -> Self {
        Self { tx }
    }

    fn send(&self, request: Request) -> Result<(), PortError> {
        self.tx
            .send(request)
            .map_err(|_| PortError::Failed("the engine is gone".into()))
    }

    /// Sends a request that carries a reply channel and waits for it. Only
    /// blocking threads call this, never the engine thread.
    fn ask<T>(&self, make: impl FnOnce(Reply<T>) -> Request) -> Result<T, PortError> {
        let (reply, answer) = std::sync::mpsc::channel();
        self.send(make(reply))?;
        answer
            .recv()
            .map_err(|_| PortError::Failed("the engine did not answer".into()))?
    }
}

pub(crate) struct NshEvents(pub(crate) Bridge);
pub(crate) struct NshNotifier(pub(crate) Bridge);
pub(crate) struct NshDialog(pub(crate) Bridge);
pub(crate) struct NshWindow(pub(crate) Bridge);
pub(crate) struct NshTray(pub(crate) Bridge);
pub(crate) struct NshOpener(pub(crate) Bridge);
pub(crate) struct NshAutostart(pub(crate) Bridge);

impl EventSink for NshEvents {
    fn emit(&self, event: &str, payload: Value) -> Result<(), PortError> {
        self.0.send(Request::Event {
            name: event.to_owned(),
            payload,
        })
    }
}

impl DesktopNotifier for NshNotifier {
    fn show(&self, title: &str, body: &str) -> Result<(), PortError> {
        self.0.ask(|reply| Request::Notify {
            title: title.to_owned(),
            body: body.to_owned(),
            reply,
        })
    }
}

impl FileDialog for NshDialog {
    fn pick_file(&self, request: &PickFileRequest) -> Result<Option<PathBuf>, PortError> {
        self.0.ask(|reply| Request::PickFile {
            request: request.clone(),
            reply,
        })
    }

    fn save_file(&self, request: &SaveFileRequest) -> Result<Option<PathBuf>, PortError> {
        self.0.ask(|reply| Request::SaveFile {
            request: request.clone(),
            reply,
        })
    }
}

impl WindowPort for NshWindow {
    fn has_main_window(&self) -> bool {
        true
    }

    fn is_main_visible(&self) -> bool {
        self.0
            .ask(|reply| Request::MainVisible { reply })
            .unwrap_or(true)
    }

    fn show_main(&self) -> Result<(), PortError> {
        self.0.ask(|reply| Request::ShowMain { reply })
    }

    fn hide_main(&self) -> Result<(), PortError> {
        self.0.ask(|reply| Request::HideMain { reply })
    }

    fn exit(&self, _code: i32) {
        // NSH's `quit` has no exit code; a failed send means the engine is gone.
        let _ = self.0.send(Request::Exit);
    }
}

impl TrayPort for NshTray {
    fn init(&self) -> Result<(), PortError> {
        self.0.ask(|reply| Request::TrayInit { reply })
    }
}

impl OpenerPort for NshOpener {
    fn open_url(&self, url: &str) -> Result<(), PortError> {
        self.0.ask(|reply| Request::OpenUrl {
            url: url.to_owned(),
            reply,
        })
    }

    fn reveal_path(&self, path: &Path) -> Result<(), PortError> {
        self.0.ask(|reply| Request::RevealPath {
            path: path.to_path_buf(),
            reply,
        })
    }
}

impl AutostartPort for NshAutostart {
    fn is_enabled(&self) -> Result<bool, PortError> {
        self.0.ask(|reply| Request::AutostartGet { reply })
    }

    fn set_enabled(&self, enabled: bool) -> Result<(), PortError> {
        self.0.ask(|reply| Request::AutostartSet { enabled, reply })
    }
}

/// The ports the core runs on: every one forwards to the pump.
pub(crate) fn nsh_ports(bridge: &Bridge) -> Ports {
    Ports {
        events: Arc::new(NshEvents(bridge.clone())),
        notifier: Arc::new(NshNotifier(bridge.clone())),
        dialog: Arc::new(NshDialog(bridge.clone())),
        window: Arc::new(NshWindow(bridge.clone())),
        tray: Arc::new(NshTray(bridge.clone())),
        opener: Arc::new(NshOpener(bridge.clone())),
        updater: Arc::new(NoopPorts),
        autostart: Arc::new(NshAutostart(bridge.clone())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bridge() -> (Bridge, mpsc::UnboundedReceiver<Request>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (Bridge::new(tx), rx)
    }

    #[test]
    fn events_are_forwarded_to_the_pump() {
        let (bridge, mut rx) = bridge();
        let ports = nsh_ports(&bridge);
        assert!(ports.events.emit("lead-updated", json!({"id": 1})).is_ok());
        match rx.try_recv() {
            Ok(Request::Event { name, payload }) => {
                assert_eq!(name, "lead-updated");
                assert_eq!(payload["id"], 1);
            }
            _ => panic!("expected an event request"),
        }
    }

    #[test]
    fn blocking_port_waits_for_the_pump_answer() {
        let (bridge, mut rx) = bridge();
        let ports = nsh_ports(&bridge);
        let pump = std::thread::spawn(move || {
            if let Some(Request::PickFile { reply, .. }) = rx.blocking_recv() {
                let _ = reply.send(Ok(Some(PathBuf::from("/tmp/a.csv"))));
            }
        });
        let picked = ports.dialog.pick_file(&PickFileRequest::default());
        assert!(matches!(picked, Ok(Some(path)) if path == Path::new("/tmp/a.csv")));
        assert!(pump.join().is_ok());
    }

    #[test]
    fn dead_engine_is_an_error_not_a_hang() {
        let (bridge, rx) = bridge();
        drop(rx);
        let ports = nsh_ports(&bridge);
        assert!(ports.notifier.show("t", "b").is_err());
        assert!(ports.autostart.is_enabled().is_err());
    }

    #[test]
    fn pump_that_drops_the_reply_does_not_hang_the_caller() {
        let (bridge, mut rx) = bridge();
        let ports = nsh_ports(&bridge);
        let pump = std::thread::spawn(move || drop(rx.blocking_recv()));
        assert!(ports.opener.open_url("https://example.com").is_err());
        assert!(pump.join().is_ok());
    }

    #[tokio::test]
    async fn updater_is_the_core_no_op_port() {
        let (bridge, mut rx) = bridge();
        let ports = nsh_ports(&bridge);
        assert!(matches!(ports.updater.check().await, Ok(None)));
        assert!(matches!(
            ports.updater.download_and_install().await,
            Err(PortError::Unsupported(_))
        ));
        // Nothing reached the pump: the updater is no longer a bridge to TSX.
        assert!(rx.try_recv().is_err());
    }
}
