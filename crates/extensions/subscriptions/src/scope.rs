use crate::repo::SubscriptionsRepo;
use gateway_store::{ApiKeyAuthRecord, KeyScopeOverlay, resource_scope::ScopeOverride};
use parking_lot::RwLock;
use scheduler_proto::ConfigSnapshot;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};

struct CacheEntry {
    expires_at: Instant,
    vm_ids: Option<Vec<String>>,
}

/// Overlay that narrows an API key's allowed nodes to the slots bound to its
/// active subscription plan. Refreshes asynchronously from PostgreSQL with a
/// short TTL so hot inference paths never block.
#[derive(Clone)]
pub struct SubscriptionsScope {
    repo: SubscriptionsRepo,
    cache: Arc<RwLock<HashMap<String, CacheEntry>>>,
}

impl SubscriptionsScope {
    pub fn new(repo: SubscriptionsRepo) -> Self {
        Self {
            repo,
            cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn invalidate_all(&self) {
        self.cache.write().clear();
    }

    pub fn put_key_slots(&self, key_id: &str, vm_ids: Option<Vec<String>>) {
        self.cache.write().insert(
            key_id.to_string(),
            CacheEntry {
                expires_at: Instant::now() + Duration::from_secs(15),
                vm_ids,
            },
        );
    }

    pub async fn refresh_key(&self, key_id: &str) {
        if let Ok(vm_ids) = self.repo.active_subscription_slots_for_key(key_id).await {
            self.put_key_slots(key_id, vm_ids);
        }
    }
}

impl KeyScopeOverlay for SubscriptionsScope {
    fn resolve(
        &self,
        key: &ApiKeyAuthRecord,
        snapshot: &ConfigSnapshot,
    ) -> Option<ScopeOverride> {
        let key_id = key.id.as_str();
        let cached = self.cache.read().get(key_id).map(|e| (e.expires_at, e.vm_ids.clone()));
        let vm_ids = match cached {
            Some((exp, ids)) if exp > Instant::now() => ids,
            other => {
                let this = self.clone();
                let kid = key_id.to_string();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        this.refresh_key(&kid).await;
                    });
                }
                other.and_then(|(_, ids)| ids)
            }
        }?;
        let mut nodes = HashSet::new();
        for node in &snapshot.nodes {
            if vm_ids.iter().any(|id| id == node.node_id.as_str()) {
                nodes.insert(node.node_key.clone());
            }
        }
        Some(ScopeOverride { nodes })
    }
}
