use super::{Access, DeviceError, DeviceRecord, Devices};

impl Devices {
    /// Set the ACP ceiling. Withdrawing access also withdraws query access.
    pub fn set_access(
        &mut self,
        selector: &str,
        level: Access,
    ) -> Result<DeviceRecord, DeviceError> {
        let record = self.select_mut(selector)?;
        record.acp = level != Access::None;
        record.access = record.acp.then_some(level);
        if !record.acp {
            record.data_queries = false;
        }
        Ok(record.clone())
    }

    /// Change the separate, owner-granted permission to query this store.
    pub fn set_data_queries(
        &mut self,
        selector: &str,
        allow: bool,
    ) -> Result<DeviceRecord, DeviceError> {
        let record = self.select_mut(selector)?;
        record.data_queries = allow;
        Ok(record.clone())
    }

    fn select_mut(&mut self, selector: &str) -> Result<&mut DeviceRecord, DeviceError> {
        let id = self.select(selector)?.id.clone();
        Ok(self
            .devices
            .iter_mut()
            .find(|record| record.id == id)
            .unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_records_and_new_pairings_default_to_no_query_access() {
        let mut devices = Devices::default();
        let (record, _) = devices.enroll("computer").unwrap();
        assert!(!record.data_queries);
        let mut old = serde_json::to_value(&devices).unwrap();
        old["devices"][0]
            .as_object_mut()
            .unwrap()
            .remove("data_queries");
        let old: Devices = serde_json::from_value(old).unwrap();
        assert!(!old.list()[0].data_queries);
    }

    #[test]
    fn withdrawing_acp_clears_the_separate_grant() {
        let mut devices = Devices::default();
        let (record, _) = devices.enroll("computer").unwrap();
        devices.set_access(&record.id, Access::Read).unwrap();
        devices.set_data_queries(&record.id, true).unwrap();
        let saved: Devices =
            serde_json::from_slice(&serde_json::to_vec(&devices).unwrap()).unwrap();
        assert!(saved.list()[0].data_queries);
        devices.set_access(&record.id, Access::None).unwrap();
        devices.set_access(&record.id, Access::Full).unwrap();
        assert!(!devices.list()[0].data_queries);
    }

    #[test]
    fn re_pairing_an_install_never_inherits_a_grant() {
        let mut devices = Devices::default();
        let first = devices
            .enroll_install("computer", Some("same-install-123456"))
            .unwrap();
        devices.set_access(&first.record.id, Access::Read).unwrap();
        devices.set_data_queries(&first.record.id, true).unwrap();
        let replacement = devices
            .enroll_install("computer", Some("same-install-123456"))
            .unwrap();
        assert_eq!(
            replacement.replaced.as_deref(),
            Some(first.record.id.as_str())
        );
        assert!(!replacement.record.data_queries);
        assert!(devices.set_data_queries(&first.record.id, true).is_err());
    }
}
