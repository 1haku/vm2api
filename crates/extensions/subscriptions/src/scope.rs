use crate::repo::SubscriptionsRepo;
use gateway_store::{ApiKeyAuthRecord, KeyScopeOverlay, resource_scope::ScopeOverride};
use parking_lot::RwLock;
use scheduler_proto::{ConfigSnapshot, NodeKey};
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
    cache: Arc<RwLock<HashMap<(String, i64), CacheEntry>>>,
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

    pub async fn refresh_key(&self, user_id: &str, group_id: i64) {
        if let Ok(vm_ids) = self.repo.active_subscription_slots(user_id, group_id).await {
            self.cache.write().insert(
                (user_id.to_string(), group_id),
                CacheEntry {
                    expires_at: Instant::now() + Duration::from_secs(15),
                    vm_ids,
                },
            );
        }
    }
}

impl KeyScopeOverlay for SubscriptionsScope {
    fn resolve(
        &self,
        key: &ApiKeyAuthRecord,
        snapshot: &ConfigSnapshot,
    ) -> Option<ScopeOverride> {
        let user_id = key.user_id.as_deref()?;
        let group_id = key.group_id?;
        let cache_key = (user_id.to_string(), group_id);
        let cached = self.cache.read().get(&cache_key).map(|e| (e.expires_at, e.vm_ids.clone()));
        let vm_ids = match cached {
            Some((exp, ids)) if exp > Instant::now() => ids,
            other => {
                // Trigger background refresh without blocking the hot dispatch thread.
                let this = self.clone();
                let uid = user_id.to_string();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        this.refresh_key(&uid, group_id).await;
                    });
                }
                other.and_then(|(_, ids)| ids)
            }
        }?;
        let mut nodes = HashSet::new();
        for node in &snapshot.nodes {
            if vm_ids.iter().any(|id| id == &node.id) {
                nodes.insert(NodeKey::new(node.node_type, node.id.clone()));
            }
        }
        Some(ScopeOverride { nodes })
    }
}
