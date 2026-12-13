//! `util.hardwareId` (RS-V4 #182 D2): byte-identical delegation to
//! `rustsale_core::commands::get_hardware_id`.

use super::to_single_line_json;
use crate::dispatch::{Group, Lane, OpCtx, OpError, OpResult, RegisterError, Registry};

pub(crate) const OP_UTIL_HARDWARE_ID: &str = "util.hardwareId";

pub(crate) fn register(registry: &mut Registry) -> Result<(), RegisterError> {
    registry.register(
        OP_UTIL_HARDWARE_ID,
        Group::Read,
        Lane::Fast,
        handle_hardware_id,
    )
}

fn handle_hardware_id(_ctx: &OpCtx, _args_raw: &str) -> OpResult {
    let info = rustsale_core::commands::get_hardware_id().map_err(OpError::Domain)?;
    to_single_line_json(&info)
}
