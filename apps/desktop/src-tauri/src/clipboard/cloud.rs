//! The encrypted history transaction owns the selection and its merge base.
//! Never join groups by display name. An unrelated local group with the same
//! name must not become an upload source when a desktop joins.
use super::{
  ClipboardGroup, ClipboardGroupColor, ClipboardItem, ClipboardItemOrigin,
  ClipboardItemRetentionClass, ClipboardManager, ClipboardManagerCheckpoint,
  MAX_GROUP_NAME_CHARACTERS, MAX_GROUPS, MAX_ITEM_TEXT_BYTES,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;

pub(crate) const MAX_PACKET: usize = 65_536 - 32;
const MAX_PLAINTEXT: usize = MAX_PACKET - 12 - 16;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Owner {
  pub server: String,
  pub user: String,
  pub organization: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
  Pending,
  Synced,
  Failed,
  GroupLimit,
  TooLarge,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
  enabled: bool,
  group_ids: Vec<String>,
  status: Status,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Settings {
  active: Profile,
  paused: Vec<Profile>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Profile {
  pending_packet: Option<String>,
  owner: Owner,
  enabled: bool,
  // Local group id -> independent cloud id. Keep a removed link until the
  // server acknowledges it, including across restarts without a connection.
  links: BTreeMap<String, Link>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Link {
  id: String,
  selected: bool,
  base: Option<Base>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Base {
  local_name: String,
  cloud_name: String,
  // Membership counts preserve duplicate clips without keeping deleted text.
  counts: BTreeMap<String, usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Group {
  #[serde(default, skip_serializing_if = "Option::is_none")]
  sync_id: Option<String>,
  name: String,
  pins: Vec<String>,
}

fn digest(text: &str) -> String {
  hex::encode(Sha256::digest(text.as_bytes()))
}

impl Group {
  fn id(&self) -> Result<String, ()> {
    if self.name.trim().is_empty()
      || self.name.chars().count() > MAX_GROUP_NAME_CHARACTERS
      || self
        .pins
        .iter()
        .any(|text| text.trim().is_empty() || text.len() > MAX_ITEM_TEXT_BYTES)
    {
      return Err(());
    }
    if let Some(id) = &self.sync_id {
      return Uuid::parse_str(id)
        .map(|id| id.to_string())
        .map_err(|_error| ());
    }
    // Old publications had unique names but no ids. Every joining device
    // must independently derive the same identity before the first edit.
    let bytes = Sha256::digest(self.name.as_bytes());
    let mut id = [0; 16];
    id.copy_from_slice(&bytes[..16]);
    Ok(uuid::Builder::from_random_bytes(id).into_uuid().to_string())
  }

  fn base(&self, local_name: String) -> Base {
    let mut counts = BTreeMap::new();
    for pin in &self.pins {
      *counts.entry(digest(pin)).or_default() += 1;
    }
    Base {
      local_name,
      cloud_name: self.name.clone(),
      counts,
    }
  }
}

fn pin(item: &ClipboardItem) -> Option<(&str, &str)> {
  if let ClipboardItem::Text {
    group_id: Some(group),
    plain_text,
    full_byte_size: None,
    origin: ClipboardItemOrigin::Copied,
    ..
  } = item
    && !item.is_large_text()
    && !plain_text.trim().is_empty()
  {
    return Some((group, plain_text));
  }
  None
}

impl Settings {
  pub(super) fn protects(&self, item: &ClipboardItem) -> bool {
    let Some((id, _)) = pin(item) else {
      return false;
    };
    std::iter::once(&self.active)
      .chain(&self.paused)
      .any(|profile| profile.links.get(id).is_some_and(|link| link.selected))
  }
}

impl ClipboardManager {
  pub(crate) fn cloud_owner(&self) -> Option<&Owner> {
    self
      .cloud
      .as_ref()
      .map(|settings| &settings.active)
      .filter(|s| s.enabled)
      .map(|s| &s.owner)
  }

  pub(super) fn wake_for_pin_changes(&mut self, before: &ClipboardManagerCheckpoint) {
    let Some(settings) = self
      .cloud
      .as_ref()
      .map(|settings| &settings.active)
      .filter(|s| s.enabled)
    else {
      return;
    };
    // Import and acknowledgement commits already belong to this pass.
    if self.cloud != before.cloud {
      return;
    }
    let selected = |(id, _): &(&str, &str)| {
      settings.links.get(*id).is_some_and(|link| link.selected)
    };
    let names =
      |g: &ClipboardGroup| settings.links.get(&g.id).is_some_and(|link| link.selected);
    if before
      .groups
      .iter()
      .filter(|g| names(g))
      .ne(self.groups.iter().filter(|g| names(g)))
      || before
        .items
        .iter()
        .filter_map(pin)
        .filter(selected)
        .ne(self.items.iter().filter_map(pin).filter(selected))
    {
      self.queue_cloud_sync();
    }
  }

  fn queue_cloud_sync(&mut self) {
    self.cloud_generation += 1;
    self.cloud_status = Status::Pending;
    self.cloud_wake.notify_one();
  }

  pub(crate) fn selection(&self, owner: &Owner) -> Selection {
    let settings = self.cloud.as_ref().and_then(|settings| {
      std::iter::once(&settings.active)
        .chain(&settings.paused)
        .find(|s| &s.owner == owner)
    });
    let enabled = settings.is_some_and(|s| s.enabled);
    Selection {
      enabled,
      status: if enabled {
        self.cloud_status
      } else {
        Status::Synced
      },
      group_ids: self
        .groups
        .iter()
        .filter(|group| {
          settings
            .and_then(|s| s.links.get(&group.id))
            .is_some_and(|link| link.selected)
        })
        .map(|group| group.id.clone())
        .collect(),
    }
  }

  pub(crate) fn configure_cloud(
    &mut self,
    owner: Owner,
    enabled: bool,
    previous: &[String],
    ids: &[String],
  ) -> Result<(), ()> {
    if previous.len() > MAX_GROUPS
      || ids.len() > MAX_GROUPS
      || ids.iter().collect::<HashSet<_>>().len() != ids.len()
      || ids
        .iter()
        .any(|id| !previous.contains(id) && !self.groups.iter().any(|g| &g.id == id))
    {
      return Err(());
    }
    let before = self.checkpoint();
    let mut paused = Vec::new();
    if let Some(mut settings) = self.cloud.take() {
      settings.active.enabled = false;
      paused = settings.paused;
      paused.push(settings.active);
    }
    let mut settings = if let Some(index) = paused.iter().position(|s| s.owner == owner)
    {
      paused.swap_remove(index)
    } else {
      Profile {
        owner,
        enabled,
        links: BTreeMap::new(),
        pending_packet: None,
      }
    };
    settings.enabled = enabled;
    if enabled {
      for (local, link) in &mut settings.links {
        if previous.contains(local) && !ids.contains(local) {
          link.selected = false;
        }
      }
      for id in ids.iter().filter(|id| !previous.contains(id)) {
        settings
          .links
          .entry(id.clone())
          .and_modify(|link| link.selected = true)
          .or_insert_with(|| Link {
            id: Uuid::new_v4().to_string(),
            selected: true,
            base: None,
          });
      }
    }
    self.cloud = Some(Settings {
      active: settings,
      paused,
    });
    self.persist_or_restore(before).map_err(|_error| ())?;
    self.queue_cloud_sync();
    Ok(())
  }

  fn available_name(&self, name: &str, local: &str) -> Result<String, ()> {
    if let Ok(name) = self.valid_group_name(name, Some(local)) {
      return Ok(name);
    }
    for n in 2..=MAX_GROUPS + 1 {
      let suffix = format!(" ({n})");
      let prefix: String = name
        .chars()
        .take(MAX_GROUP_NAME_CHARACTERS - suffix.len())
        .collect();
      if let Ok(name) = self.valid_group_name(&format!("{prefix}{suffix}"), Some(local))
      {
        return Ok(name);
      }
    }
    Err(())
  }

  // Reconcile against the last observed cloud membership. An edit is a
  // removal and an addition. Concurrent edits retain both new versions.
  fn merge_members(
    &mut self,
    local: &str,
    base: Option<&Base>,
    remote: &Group,
    now: DateTime<Utc>,
  ) {
    let mut counts = HashMap::new();
    for text in &remote.pins {
      *counts.entry(text.as_str()).or_insert(0usize) += 1;
    }
    let mut seen = HashMap::new();
    for item in &mut self.items {
      let Some((id, text)) = pin(item) else {
        continue;
      };
      if id != local {
        continue;
      }
      let hash = digest(text);
      let index = seen.entry(hash.clone()).or_insert(0usize);
      *index += 1;
      let old = base
        .and_then(|b| b.counts.get(&hash))
        .copied()
        .unwrap_or_default();
      if *index <= old && *index > counts.get(text).copied().unwrap_or_default() {
        // Preserve the local clip and its metadata outside the synced group.
        item.set_group_id(None, now);
      }
    }
    let mut incoming = HashMap::new();
    let mut additions = Vec::new();
    for text in &remote.pins {
      let hash = digest(text);
      let index = incoming.entry(text).or_insert(0usize);
      *index += 1;
      let old = base
        .and_then(|b| b.counts.get(&hash))
        .copied()
        .unwrap_or_default();
      if *index > old.max(seen.get(&hash).copied().unwrap_or_default()) {
        additions.push(ClipboardItem::Text {
          copied_at: now,
          full_byte_size: None,
          group_id: Some(local.to_owned()),
          grouped_at: Some(now),
          id: Uuid::new_v4().to_string(),
          name: None,
          origin: ClipboardItemOrigin::Copied,
          plain_text: text.clone(),
          retention_class: ClipboardItemRetentionClass::History,
          source_app: None,
        });
      }
    }
    self.items.splice(0..0, additions);
  }

  pub(crate) fn reconcile(
    &mut self,
    remote: &[Group],
    now: DateTime<Utc>,
  ) -> Result<(Vec<Group>, bool, Status), ()> {
    let before = self.checkpoint();
    let mut settings = self.cloud.take().ok_or(())?;
    let result = self.merge_cloud(&mut settings.active, remote, now);
    self.cloud = Some(settings);
    let Ok((next, status)) = result else {
      self.restore(before);
      return Err(());
    };
    let changed = self.groups != before.groups || self.items != before.items;
    let selection_changed = self.cloud != before.cloud;
    if changed || selection_changed {
      self.persist_or_restore(before).map_err(|_error| ())?;
    }
    Ok((next, changed || selection_changed, status))
  }

  fn merge_cloud(
    &mut self,
    settings: &mut Profile,
    remote: &[Group],
    now: DateTime<Utc>,
  ) -> Result<(Vec<Group>, Status), ()> {
    if !settings.enabled || remote.len() > MAX_GROUPS {
      return Err(());
    }
    let mut present = HashSet::new();
    let mut status = Status::Synced;
    let mut next = Vec::new();
    let mut retained = Vec::new();
    for group in remote {
      let id = group.id()?;
      if !present.insert(id.clone()) {
        return Err(());
      }
      let local =
        if let Some((key, _)) = settings.links.iter().find(|(_, link)| link.id == id) {
          key.clone()
        } else {
          if self.groups.len() >= MAX_GROUPS {
            // Carry forward groups that cannot be imported. A full desktop
            // can still remove other groups or update their membership.
            status = Status::GroupLimit;
            next.push(group.clone());
            retained.push(group.clone());
            continue;
          }
          let key = Uuid::new_v4().to_string();
          self.groups.push(ClipboardGroup {
            name: self.available_name(&group.name, &key)?,
            id: key.clone(),
            color: ClipboardGroupColor::default(),
          });
          settings.links.insert(
            key.clone(),
            Link {
              id,
              selected: true,
              base: None,
            },
          );
          key
        };
      let link = settings.links.get_mut(&local).ok_or(())?;
      let Some(index) = self.groups.iter().position(|g| g.id == local) else {
        link.selected = false;
        continue;
      };
      if !link.selected {
        continue;
      }
      retained.push(group.clone());
      let mut local_name = self.groups[index].name.clone();
      if let Some(base) = &link.base {
        if local_name == base.local_name && group.name != base.cloud_name {
          local_name = self.available_name(&group.name, &local)?;
          self.groups[index].name.clone_from(&local_name);
        } else if local_name != base.local_name {
          local_name.clone_from(&base.local_name);
        }
      }
      self.merge_members(&local, link.base.as_ref(), group, now);
      link.base = Some(group.base(local_name));
    }
    // A remote deselection stops further publication, never erases local data.
    settings.links.retain(|local, link| {
      present.contains(&link.id)
        || (link.base.is_none()
          && link.selected
          && self.groups.iter().any(|g| &g.id == local))
    });
    let mut remaining = MAX_ITEM_TEXT_BYTES;
    for (local, link) in &settings.links {
      if !link.selected {
        continue;
      }
      let group = self.groups.iter().find(|g| &g.id == local).ok_or(())?;
      let name = link
        .base
        .as_ref()
        .filter(|b| b.local_name == group.name)
        .map_or_else(|| group.name.clone(), |b| b.cloud_name.clone());
      let mut pins = Vec::new();
      for (_, text) in self
        .items
        .iter()
        .filter_map(pin)
        .filter(|(id, _)| id == local)
      {
        let Some(left) = remaining.checked_sub(text.len()) else {
          return Ok((retained, Status::TooLarge));
        };
        remaining = left;
        pins.push(text.to_owned());
      }
      next.push(Group {
        sync_id: Some(link.id.clone()),
        name,
        pins,
      });
    }
    if next.len() > MAX_GROUPS {
      return Ok((retained, Status::GroupLimit));
    }
    // Local history order differs by device. Keep the existing wire order
    // whenever membership agrees to avoid a permanent re-upload loop.
    next.sort_by_key(|g| {
      remote
        .iter()
        .position(|r| r.sync_id == g.sync_id)
        .unwrap_or(MAX_GROUPS)
    });
    for group in &mut next {
      if let Some(old) = remote.iter().find(|r| r.sync_id == group.sync_id)
        && group.base(String::new()).counts == old.base(String::new()).counts
      {
        group.pins.clone_from(&old.pins);
      }
    }
    // Check the actual encoded size, including JSON escaping, before
    // choosing a removal-only update for an oversized selection.
    let bytes =
      zeroize::Zeroizing::new(serde_json::to_vec(&next).map_err(|_error| ())?);
    if bytes.len() > MAX_PLAINTEXT {
      return Ok((retained, Status::TooLarge));
    }
    Ok((next, status))
  }

  pub(crate) fn record_submission(&mut self, ciphertext: &str) -> Result<(), ()> {
    let before = self.checkpoint();
    let profile = &mut self.cloud.as_mut().ok_or(())?.active;
    profile.pending_packet = Some(digest(ciphertext));
    self.persist_or_restore(before).map_err(|_error| ())
  }

  // A matching encrypted packet proves the server applied this desktop's
  // write even if the response was lost. Otherwise retain the old merge base.
  pub(crate) fn recover_submission(
    &mut self,
    ciphertext: Option<&str>,
    remote: &[Group],
  ) -> Result<(), ()> {
    let profile = &self.cloud.as_ref().ok_or(())?.active;
    let Some(pending) = &profile.pending_packet else {
      return Ok(());
    };
    if ciphertext.is_some_and(|value| &digest(value) == pending) {
      return self.acknowledge(remote);
    }
    let before = self.checkpoint();
    self.cloud.as_mut().ok_or(())?.active.pending_packet = None;
    self.persist_or_restore(before).map_err(|_error| ())
  }

  pub(crate) fn acknowledge(&mut self, sent: &[Group]) -> Result<(), ()> {
    let by_id = sent
      .iter()
      .map(|group| Ok((group.id()?, group)))
      .collect::<Result<HashMap<_, _>, ()>>()?;
    let before = self.checkpoint();
    let settings = &mut self.cloud.as_mut().ok_or(())?.active;
    settings.pending_packet = None;
    settings.links.retain(|local, link| {
      let Some(group) = by_id.get(&link.id) else {
        return link.selected && link.base.is_none();
      };
      let local_name = link
        .base
        .as_ref()
        .filter(|b| b.cloud_name == group.name)
        .map_or_else(|| group.name.clone(), |b| b.local_name.clone());
      link.base = Some(group.base(local_name));
      link.selected &= self.groups.iter().any(|g| &g.id == local);
      true
    });
    self.persist_or_restore(before).map_err(|_error| ())
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::clipboard::{ClipboardImageCleanupStatus, ClipboardLoad};
  use crate::clipboard_store::ClipboardStore;

  fn owner() -> Owner {
    Owner {
      server: "https://example.test".into(),
      user: "member".into(),
      organization: "firm".into(),
    }
  }

  fn desktop() -> ClipboardManager {
    let mut manager = ClipboardManager::new();
    manager.install(ClipboardLoad::MemoryOnly);
    manager.configure_cloud(owner(), true, &[], &[]).unwrap();
    manager
  }

  fn join(manager: &mut ClipboardManager, name: &str, text: &str) -> String {
    let id = manager
      .create_group(name, ClipboardGroupColor::default(), None)
      .unwrap();
    let now = Utc::now();
    manager.items.push(ClipboardItem::Text {
      copied_at: now,
      full_byte_size: None,
      group_id: Some(id.clone()),
      grouped_at: Some(now),
      id: Uuid::new_v4().to_string(),
      name: None,
      origin: ClipboardItemOrigin::Copied,
      plain_text: text.into(),
      retention_class: ClipboardItemRetentionClass::History,
      source_app: None,
    });
    id
  }

  fn exchange(manager: &mut ClipboardManager, cloud: &mut Vec<Group>) {
    let (next, _, _) = manager.reconcile(cloud, Utc::now()).unwrap();
    if next != *cloud {
      manager.acknowledge(&next).unwrap();
      *cloud = next;
    }
  }

  #[test]
  fn independent_edits_converge_without_uploading_a_local_namesake() {
    let mut a = desktop();
    let mut b = desktop();
    let mut cloud = Vec::new();
    let first = join(&mut a, "Templates", "original");
    let private = join(&mut b, "Templates", "private");
    a.configure_cloud(owner(), true, &[], std::slice::from_ref(&first))
      .unwrap();
    exchange(&mut a, &mut cloud);
    exchange(&mut b, &mut cloud);
    let imported = b.selection(&owner()).group_ids.remove(0);
    assert_ne!(imported, private);
    assert_eq!(b.groups[1].name, "Templates (2)");
    for (manager, group, text) in
      [(&mut a, &first, "left"), (&mut b, &imported, "right")]
    {
      let item = manager
        .items
        .iter()
        .find(|i| i.group_id() == Some(group.as_str()))
        .unwrap()
        .id()
        .to_owned();
      assert!(
        manager
          .update_item(&item, text, None, Some(group.clone()))
          .unwrap()
      );
    }
    exchange(&mut a, &mut cloud);
    exchange(&mut b, &mut cloud);
    exchange(&mut a, &mut cloud);
    assert_eq!(cloud.len(), 1);
    assert_eq!(cloud[0].name, "Templates");
    let mut pins = cloud[0].pins.clone();
    pins.sort();
    assert_eq!(pins, ["left", "right"]);
    for manager in [&mut a, &mut b] {
      let revision = manager.revision;
      assert_eq!(manager.reconcile(&cloud, Utc::now()).unwrap().0, cloud);
      assert_eq!(revision, manager.revision);
    }
    a.update_group(&first, "Letters", ClipboardGroupColor::default())
      .unwrap();
    exchange(&mut a, &mut cloud);
    exchange(&mut b, &mut cloud);
    assert_eq!(b.groups[1].name, "Letters");
    b.configure_cloud(owner(), true, &[imported], &[]).unwrap();
    exchange(&mut b, &mut cloud);
    exchange(&mut a, &mut cloud);
    assert!(cloud.is_empty());
    assert!(a.selection(&owner()).group_ids.is_empty());
    assert_eq!(a.items.iter().filter_map(pin).count(), 2);
  }

  #[test]
  fn encrypted_selection_survives_restart_and_pause_without_crossing_accounts() {
    let path =
      std::env::temp_dir().join(format!("stella-cloud-{}.enc", Uuid::new_v4()));
    let store = ClipboardStore::new([7; 32], path.clone());
    let reopen = || {
      let mut manager = ClipboardManager::new();
      manager.install(ClipboardLoad::Encrypted {
        image_discovery_status: ClipboardImageCleanupStatus::Idle,
        state: store.load().unwrap(),
        store: store.clone(),
      });
      manager
    };
    let mut a = reopen();
    let id = join(&mut a, "Shared", "one");
    a.configure_cloud(owner(), true, &[], std::slice::from_ref(&id))
      .unwrap();
    let mut cloud = Vec::new();
    exchange(&mut a, &mut cloud);
    drop(a);
    let mut a = reopen();
    assert_eq!(a.cloud_owner(), Some(&owner()));
    let other = Owner {
      organization: "other".into(),
      ..owner()
    };
    assert!(!a.selection(&other).enabled);
    assert!(a.selection(&other).group_ids.is_empty());
    let ids = [id];
    a.configure_cloud(owner(), false, &ids, &ids).unwrap();
    drop(a);
    let mut a = reopen();
    assert!(a.cloud_owner().is_none());
    assert!(a.reconcile(&cloud, Utc::now()).is_err());
    a.configure_cloud(owner(), true, &ids, &ids).unwrap();
    exchange(&mut a, &mut cloud);
    assert_eq!(a.groups.len(), 1);
    assert_eq!(cloud[0].pins, ["one"]);
    ClipboardStore::remove(&path).unwrap();
  }

  #[test]
  fn pending_packet_only_advances_the_base_when_the_server_applied_it() {
    for committed in [false, true] {
      let mut a = desktop();
      let mut cloud = Vec::new();
      let id = join(&mut a, "Templates", "original");
      a.configure_cloud(owner(), true, &[], std::slice::from_ref(&id))
        .unwrap();
      exchange(&mut a, &mut cloud);
      let item = a.items[0].id().to_owned();
      a.update_item(&item, "edited", None, Some(id)).unwrap();
      let (sent, _, _) = a.reconcile(&cloud, Utc::now()).unwrap();
      a.record_submission("new packet").unwrap();
      a.delete_item(&item).unwrap();
      let packet = if committed {
        cloud = sent;
        "new packet"
      } else {
        "previous packet"
      };
      a.recover_submission(Some(packet), &cloud).unwrap();
      exchange(&mut a, &mut cloud);
      assert!(a.items.is_empty());
      assert!(cloud[0].pins.is_empty());
    }
  }

  #[test]
  fn changing_accounts_and_pausing_keep_links_until_their_removal() {
    let mut a = desktop();
    let mut cloud = Vec::new();
    let ids = [join(&mut a, "Templates", "one")];
    a.configure_cloud(owner(), true, &[], &ids).unwrap();
    exchange(&mut a, &mut cloud);
    let other = Owner {
      user: "other".into(),
      ..owner()
    };
    a.configure_cloud(other.clone(), true, &[], &[]).unwrap();
    assert!(a.selection(&other).group_ids.is_empty());
    assert!(!a.selection(&owner()).enabled);
    a.configure_cloud(owner(), true, &ids, &ids).unwrap();
    exchange(&mut a, &mut cloud);
    assert_eq!(a.groups.len(), 1);
    a.configure_cloud(owner(), false, &ids, &ids).unwrap();
    a.delete_group(
      &ids[0],
      crate::clipboard::ClipboardGroupDeletionMode::KeepClips,
    )
    .unwrap();
    a.configure_cloud(owner(), true, &ids, &ids).unwrap();
    exchange(&mut a, &mut cloud);
    assert!(cloud.is_empty());
    assert!(a.groups.is_empty());
  }

  #[test]
  fn automatic_eviction_cannot_publish_a_deletion_even_while_paused() {
    use crate::clipboard::MAX_HISTORY_BYTES;
    let mut a = desktop();
    let mut cloud = Vec::new();
    let ids = [join(&mut a, "Templates", "one")];
    a.configure_cloud(owner(), true, &[], &ids).unwrap();
    exchange(&mut a, &mut cloud);
    let local = a
      .create_group("Local", ClipboardGroupColor::default(), None)
      .unwrap();
    let mut filler = a.items[0].clone();
    filler.set_group_id(Some(local.clone()), Utc::now());
    filler.replace_content("a".repeat(MAX_ITEM_TEXT_BYTES), None);
    for _ in 1..MAX_HISTORY_BYTES / MAX_ITEM_TEXT_BYTES {
      let mut item = filler.clone();
      if let ClipboardItem::Text { id, .. } = &mut item {
        *id = Uuid::new_v4().to_string();
      }
      a.items.insert(0, item);
    }
    let mut edit = filler;
    if let ClipboardItem::Text { id, .. } = &mut edit {
      *id = Uuid::new_v4().to_string();
    }
    edit.replace_content("short".into(), None);
    let target = edit.id().to_owned();
    a.items.insert(0, edit);
    for enabled in [true, false, true] {
      a.configure_cloud(owner(), enabled, &ids, &ids).unwrap();
      assert!(
        a.update_item(
          &target,
          &"b".repeat(MAX_ITEM_TEXT_BYTES),
          None,
          Some(local.clone())
        )
        .is_err()
      );
      assert_eq!(a.items[0].plain_text(), Some("short"));
      assert!(
        a.items.iter().map(ClipboardItem::byte_len).sum::<usize>() <= MAX_HISTORY_BYTES
      );
    }
    exchange(&mut a, &mut cloud);
    assert_eq!(cloud[0].pins, ["one"]);
    let id = a.items.last().unwrap().id().to_owned();
    a.delete_item(&id).unwrap();
    exchange(&mut a, &mut cloud);
    assert!(cloud[0].pins.is_empty());
  }

  #[test]
  fn capacity_limits_do_not_prevent_removal_or_drop_unimported_groups() {
    let mut a = desktop();
    let mut cloud = Vec::new();
    let ids = [join(&mut a, "Templates", "one")];
    a.configure_cloud(owner(), true, &[], &ids).unwrap();
    exchange(&mut a, &mut cloud);
    for index in 1..MAX_GROUPS {
      join(&mut a, &index.to_string(), "private");
    }
    let incoming = Group {
      sync_id: Some(Uuid::new_v4().to_string()),
      name: "Other".into(),
      pins: vec!["two".into()],
    };
    cloud.push(incoming.clone());
    a.configure_cloud(owner(), true, &ids, &[]).unwrap();
    let (next, _, status) = a.reconcile(&cloud, Utc::now()).unwrap();
    assert_eq!(status, Status::GroupLimit);
    assert_eq!(next, [incoming]);
  }

  #[test]
  fn oversized_text_and_json_escaping_preserve_remote_data_and_report_the_limit() {
    for text in [
      "a".repeat(MAX_ITEM_TEXT_BYTES),
      r#"""#.repeat(MAX_ITEM_TEXT_BYTES / 2),
    ] {
      let mut a = desktop();
      let mut cloud = Vec::new();
      let ids = [join(&mut a, "Small", "one")];
      a.configure_cloud(owner(), true, &[], &ids).unwrap();
      exchange(&mut a, &mut cloud);
      let big = join(&mut a, "Large", &text);
      a.configure_cloud(owner(), true, &ids, &[ids[0].clone(), big])
        .unwrap();
      let (next, _, status) = a.reconcile(&cloud, Utc::now()).unwrap();
      assert_eq!(status, Status::TooLarge);
      assert_eq!(next, cloud);
    }
  }

  #[test]
  fn rejected_inputs_and_lost_acknowledgements_leave_the_selection_intact() {
    let mut manager = desktop();
    let id = join(&mut manager, "Čísla", "§ 12");
    manager.configure_cloud(owner(), true, &[], &[id]).unwrap();
    let (sent, _, _) = manager.reconcile(&[], Utc::now()).unwrap();
    assert_eq!(manager.reconcile(&sent, Utc::now()).unwrap().0, sent);
    let before = manager.persisted_state();
    let invalid = Group {
      sync_id: None,
      name: "".into(),
      pins: vec![],
    };
    assert!(manager.reconcile(&[invalid], Utc::now()).is_err());
    assert!(
      manager
        .configure_cloud(owner(), true, &[], &["unknown".into()])
        .is_err()
    );
    assert_eq!(before, manager.persisted_state());
  }
}
