//! Local CRAG Docker platform. ARM hosts can retain a legacy x86 wrap default.
pub fn parse_override(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "amd64" | "x86_64" | "x64" => Some("amd64"),
        "arm64" | "aarch64" => Some("arm64"),
        _ => None,
    }
}

pub fn local_arch(host: &str, platform: &str) -> &'static str {
    if let Ok(raw) = std::env::var("KIN_CRAG_ARCH")
        && let Some(arch) = parse_override(&raw)
    {
        return arch;
    }
    let platform = platform.trim().to_ascii_lowercase();
    let arch = platform
        .strip_prefix("linux/")
        .unwrap_or(&platform)
        .split('/')
        .next();
    if matches!(host, "arm64" | "aarch64") || matches!(arch, Some("arm64" | "aarch64")) {
        "arm64"
    } else {
        "amd64"
    }
}

pub fn slot_arch(host: &str, platform: &str, explicit: &str, remote_or_kvm: bool) -> &'static str {
    if !remote_or_kvm {
        if let Ok(raw) = std::env::var("KIN_CRAG_ARCH")
            && let Some(arch) = parse_override(&raw)
            && explicit.is_empty()
        {
            return arch;
        }
        if matches!(host, "arm64" | "aarch64") || explicit.is_empty() {
            return local_arch(host, platform);
        }
    }
    if matches!(explicit, "arm64" | "aarch64") {
        "arm64"
    } else {
        "amd64"
    }
}

pub fn process_arch() -> &'static str {
    local_arch(
        std::env::consts::ARCH,
        &std::env::var("DOCKER_DEFAULT_PLATFORM").unwrap_or_default(),
    )
}

/// The original store is also the KVM/amd64 store. ARM has independent versions and links.
pub fn store_dir(base: String, arch: &str) -> String {
    if arch == "arm64" && !base.is_empty() {
        format!("{}/arm64", base.trim_end_matches('/'))
    } else {
        base
    }
}
