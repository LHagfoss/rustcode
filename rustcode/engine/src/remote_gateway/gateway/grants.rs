use super::{ConnectionControl, ErrorCode, Result, Shared, close_device};
use crate::remote_gateway::access::Access;
use crate::remote_gateway::devices::DeviceRecord;
use crate::remote_gateway::router::PeerPermissions;

fn permissions(record: &DeviceRecord) -> PeerPermissions {
    PeerPermissions {
        access: record.access_level(),
        data_queries: record.data_queries,
    }
}

impl Shared {
    pub(in crate::remote_gateway) fn mesh_allowed(&self, id: &str, target: &str) -> bool {
        target != self.gateway_id
            && self.state().devices.select(id).is_ok_and(|record| {
                record.id == id
                    && record.has_key()
                    && !record.is_expired(chrono::Utc::now())
                    && record.access_level() == Access::Full
                    && matches!(
                        record.kind,
                        super::DeviceKind::Desktop | super::DeviceKind::Cli
                    )
                    && record
                        .host_id
                        .as_deref()
                        .is_some_and(|host| host != target && host != self.gateway_id)
            })
    }

    pub(in crate::remote_gateway) fn configure_peer(
        &self,
        id: &str,
        control: &ConnectionControl,
    ) -> Access {
        let state = self.state();
        let permissions = state.devices.select(id).map_or(
            PeerPermissions {
                access: Access::None,
                data_queries: false,
            },
            permissions,
        );
        control.set_permissions(permissions);
        permissions.access
    }

    pub(super) fn set_access(&self, selector: &str, level: Access) -> Result<()> {
        let mut state = self.state();
        let mut devices = state.devices.clone();
        let record = devices.set_access(selector, level)?;
        self.persist(&mut state, devices)?;
        if level == Access::None {
            close_device(&mut state, &record.id, ErrorCode::UnauthorizedAccess);
        } else {
            for live in state
                .live
                .values()
                .filter(|live| live.device_id == record.id)
            {
                live.control.set_permissions(permissions(&record));
            }
        }
        Ok(())
    }

    pub(super) fn set_data_queries(&self, selector: &str, allow: bool) -> Result<()> {
        let mut state = self.state();
        let mut devices = state.devices.clone();
        let record = devices.set_data_queries(selector, allow)?;
        self.persist(&mut state, devices)?;
        for live in state
            .live
            .values()
            .filter(|live| live.device_id == record.id)
        {
            live.control.set_permissions(permissions(&record));
        }
        Ok(())
    }
}
