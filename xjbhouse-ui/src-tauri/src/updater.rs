use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const REPO: &str = "Claranceyy/XJBHouse";
pub const API_LATEST: &str = "https://api.github.com/repos/Claranceyy/XJBHouse/releases/latest";
pub const ATOM_RELEASES: &str = "https://github.com/Claranceyy/XJBHouse/releases.atom";
pub const DOWNLOAD_PREFIX: &str = "https://github.com/Claranceyy/XJBHouse/releases/download/";
pub const RELEASE_PAGE: &str = "https://github.com/Claranceyy/XJBHouse/releases/latest";
pub const RELEASE_TAG_PREFIX: &str = "https://github.com/Claranceyy/XJBHouse/releases/tag/";
pub const REPO_WEB_PREFIX: &str = "https://github.com/Claranceyy/XJBHouse";
pub const DEFAULT_MIRRORS: &[&str] = &["https://gh-proxy.com/", "https://ghfast.top/"];
pub const DEFAULT_WIN_ASSET: &str = "xjbhouse-windows-x64.zip";

const OTA_PROGRESS_EVENT: &str = "xjb://ota-progress";
const HTTP_CODE_MARKER: &str = "\n__XJB_HTTP_CODE__:";

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;
#[cfg(target_os = "windows")]
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x01000000;

static OTA_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct OtaBusyGuard;

impl OtaBusyGuard {
    fn acquire() -> Result<Self, String> {
        if OTA_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("已有更新任务正在进行中，请等待完成".to_string());
        }
        Ok(Self)
    }
}

impl Drop for OtaBusyGuard {
    fn drop(&mut self) {
        OTA_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtaCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub notes: String,
    pub published_at: String,
    pub asset_name: String,
    pub asset_size: u64,
    pub download_url: String,
    pub release_page_url: String,
    pub source: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtaProgressEvent {
    pub stage: String,
    pub percent: f64,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetadataFormat {
    GithubApiJson,
    ReleasesAtomXml,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchCandidate {
    pub url: String,
    pub format: MetadataFormat,
    pub source_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRelease {
    pub tag: String,
    pub release_name: String,
    pub notes: String,
    pub published_at: String,
    pub asset_name: String,
    pub asset_size: u64,
    pub download_url: String,
    pub release_page_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AtomParseResult {
    Found(ParsedRelease),
    EmptyFeed,
    Invalid,
}

/// Parses a release version string into `[major, minor, patch, rc, rev]`.
///
/// - Leading `v`/`V` is ignored.
/// - Standard releases have `rc = i32::MAX`, so `1.0.0-rc1 < 1.0.0 < 1.0.0-cn1 / 1.0.0-zh1 / 1.0.0.1`.
/// - Trailing git commit / dirty suffixes (e.g. `1.0.0-abc1234`, `1.0.0-abc1234-dirty`) are ignored.
pub fn parse_version(raw: &str) -> Option<[i32; 5]> {
    let mut s = raw.trim();
    if let Some(stripped) = s.strip_prefix('v').or_else(|| s.strip_prefix('V')) {
        s = stripped;
    }
    let bytes = s.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_digit() {
        return None;
    }

    let mut out = [0_i32, 0, 0, i32::MAX, 0];
    let mut i = 0_usize;
    for part in 0..4 {
        if i >= bytes.len() || !bytes[i].is_ascii_digit() {
            break;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        let val = s[start..i].parse::<i32>().ok()?;
        if part < 3 {
            out[part] = val;
        } else {
            out[4] = val;
        }
        if i < bytes.len() && bytes[i] == b'.' {
            i += 1;
        } else {
            break;
        }
    }

    if i < s.len() {
        let rest = s[i..].to_ascii_lowercase();
        for token in rest.split('-').filter(|t| !t.is_empty()) {
            if let Some(rc_num) = parse_prefixed_number(token, "rc") {
                out[3] = rc_num;
            } else if let Some(rev) = parse_prefixed_number(token, "zh")
                .or_else(|| parse_prefixed_number(token, "cn"))
                .or_else(|| parse_prefixed_number(token, "r"))
            {
                out[4] = rev;
            }
        }
    }

    Some(out)
}

fn parse_prefixed_number(token: &str, prefix: &str) -> Option<i32> {
    let after = token.strip_prefix(prefix)?;
    let digits = after.strip_prefix('.').unwrap_or(after);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<i32>().ok()
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_version(current), parse_version(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

pub fn is_safe_tag(tag: &str) -> bool {
    let t = tag.trim();
    !t.is_empty()
        && t.len() <= 80
        && !t.contains("..")
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
}

pub fn sanitize_mirror_prefix(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with("https://") {
        return None;
    }
    let after_scheme = &trimmed["https://".len()..];
    let host_end = after_scheme.find('/').unwrap_or(after_scheme.len());
    let host = &after_scheme[..host_end];
    if host.is_empty() || host.starts_with('.') || host.contains('@') {
        return None;
    }
    if trimmed.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || matches!(
                c,
                '"' | '\'' | '`' | '\\' | '|' | ';' | '&' | '$' | '<' | '>' | '?' | '#'
            )
    }) {
        return None;
    }
    if trimmed.ends_with('/') {
        Some(trimmed.to_string())
    } else {
        Some(format!("{}/", trimmed))
    }
}

pub fn wrap_with_mirror(mirror_prefix: &str, target_url: &str) -> Option<String> {
    let prefix = sanitize_mirror_prefix(mirror_prefix)?;
    if !target_url.starts_with("https://") {
        return None;
    }
    Some(format!("{}{}", prefix, target_url))
}

pub fn resolve_mirrors(custom_mirror: &str) -> Vec<String> {
    if let Some(m) = sanitize_mirror_prefix(custom_mirror) {
        vec![m]
    } else {
        DEFAULT_MIRRORS.iter().map(|s| (*s).to_string()).collect()
    }
}

fn host_of_url(url: &str) -> String {
    let without_scheme = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or(url);
    without_scheme
        .split('/')
        .next()
        .unwrap_or("mirror")
        .to_string()
}

pub fn validate_download_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with(DOWNLOAD_PREFIX) {
        return Err("拒绝下载：更新包地址不在官方仓库白名单内".to_string());
    }
    if !trimmed.to_ascii_lowercase().ends_with(".zip") {
        return Err("拒绝下载：仅允许下载官方 .zip 更新包".to_string());
    }
    if trimmed.contains("..")
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(
                    c,
                    '"' | '\'' | '`' | '\\' | '|' | ';' | '&' | '$' | '<' | '>' | '?' | '#'
                )
        })
    {
        return Err("拒绝下载：更新包地址包含非法字符".to_string());
    }
    let rel = &trimmed[DOWNLOAD_PREFIX.len()..];
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() != 2 || !is_safe_tag(parts[0]) || parts[1] != DEFAULT_WIN_ASSET {
        return Err("拒绝下载：更新包路径格式无效".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with(REPO_WEB_PREFIX) {
        return Err("拒绝打开：仅允许打开官方 GitHub 仓库页面".to_string());
    }
    let rest = &trimmed[REPO_WEB_PREFIX.len()..];
    if !rest.is_empty() && !rest.starts_with('/') {
        return Err("拒绝打开：链接前缀不合法".to_string());
    }
    if trimmed.contains("..")
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(
                    c,
                    '"' | '\'' | '`' | '\\' | '|' | ';' | '&' | '$' | '<' | '>'
                )
        })
    {
        return Err("拒绝打开：链接包含非法字符".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn build_check_candidates(channel: &str, custom_mirror: &str) -> Vec<FetchCandidate> {
    let mirrors = resolve_mirrors(custom_mirror);
    let direct_api = FetchCandidate {
        url: API_LATEST.to_string(),
        format: MetadataFormat::GithubApiJson,
        source_label: "GitHub API 直连".to_string(),
    };
    let direct_atom = FetchCandidate {
        url: ATOM_RELEASES.to_string(),
        format: MetadataFormat::ReleasesAtomXml,
        source_label: "GitHub Atom 直连".to_string(),
    };

    let mut mirror_candidates = Vec::new();
    for m in &mirrors {
        let host = host_of_url(m);
        if let Some(atom_url) = wrap_with_mirror(m, ATOM_RELEASES) {
            mirror_candidates.push(FetchCandidate {
                url: atom_url,
                format: MetadataFormat::ReleasesAtomXml,
                source_label: format!("国内镜像 {} (Atom)", host),
            });
        }
        if let Some(api_url) = wrap_with_mirror(m, API_LATEST) {
            mirror_candidates.push(FetchCandidate {
                url: api_url,
                format: MetadataFormat::GithubApiJson,
                source_label: format!("国内镜像 {} (API)", host),
            });
        }
    }

    match channel.trim().to_ascii_lowercase().as_str() {
        "direct" => vec![direct_api, direct_atom],
        "mirror" => {
            let mut list = mirror_candidates;
            list.push(direct_api);
            list.push(direct_atom);
            list
        }
        _ => {
            let mut list = vec![direct_api, direct_atom];
            list.extend(mirror_candidates);
            list
        }
    }
}

pub fn build_download_candidates(
    validated_url: &str,
    channel: &str,
    custom_mirror: &str,
) -> Vec<(String, String)> {
    let mirrors = resolve_mirrors(custom_mirror);
    let direct = ("GitHub 直连".to_string(), validated_url.to_string());
    let mirror_entries: Vec<(String, String)> = mirrors
        .iter()
        .filter_map(|m| {
            let wrapped = wrap_with_mirror(m, validated_url)?;
            Some((format!("国内镜像 {}", host_of_url(m)), wrapped))
        })
        .collect();

    match channel.trim().to_ascii_lowercase().as_str() {
        "direct" => vec![direct],
        "mirror" => {
            let mut list = mirror_entries;
            list.push(direct);
            list
        }
        _ => {
            let mut list = vec![direct];
            list.extend(mirror_entries);
            list
        }
    }
}

pub fn parse_github_release_json(body: &str) -> Option<ParsedRelease> {
    let v: Value = serde_json::from_str(body).ok()?;
    if v.get("draft").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let tag = v.get("tag_name").and_then(Value::as_str)?.trim();
    if !is_safe_tag(tag) {
        return None;
    }

    let release_name = v
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(tag)
        .to_string();

    let notes = truncate_chars(
        v.get("body").and_then(Value::as_str).unwrap_or("").trim(),
        4000,
    );
    let published_at = v
        .get("published_at")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    let release_page_url = v
        .get("html_url")
        .and_then(Value::as_str)
        .and_then(|u| validate_external_url(u).ok())
        .unwrap_or_else(|| format!("{}{}", RELEASE_TAG_PREFIX, tag));

    let mut picked: Option<(String, u64, String)> = None;
    if let Some(assets) = v.get("assets").and_then(Value::as_array) {
        for asset in assets {
            let name = asset
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let dl = asset
                .get("browser_download_url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let size = asset.get("size").and_then(Value::as_u64).unwrap_or(0);
            let lower = name.to_ascii_lowercase();
            if lower.contains("windows") && lower.ends_with(".zip") {
                if let Ok(valid_dl) = validate_download_url(dl) {
                    let is_preferred = lower == DEFAULT_WIN_ASSET;
                    if is_preferred || picked.is_none() {
                        picked = Some((name.to_string(), size, valid_dl));
                        if is_preferred {
                            break;
                        }
                    }
                }
            }
        }
    }

    let (asset_name, asset_size, download_url) = picked.unwrap_or_default();
    Some(ParsedRelease {
        tag: tag.to_string(),
        release_name,
        notes,
        published_at,
        asset_name,
        asset_size,
        download_url,
        release_page_url,
    })
}

pub fn parse_releases_atom(xml: &str) -> AtomParseResult {
    if !xml.contains("<feed") {
        return AtomParseResult::Invalid;
    }

    let mut search_from = 0_usize;
    let mut saw_any_entry = false;
    while let Some(rel_start) = xml[search_from..].find("<entry") {
        let entry_start = search_from + rel_start;
        let Some(rel_end) = xml[entry_start..].find("</entry>") else {
            break;
        };
        let entry = &xml[entry_start..entry_start + rel_end + "</entry>".len()];
        search_from = entry_start + rel_end + "</entry>".len();
        saw_any_entry = true;

        let tag = extract_tag_from_atom_link(entry).or_else(|| extract_tag_from_atom_id(entry));
        let Some(tag) = tag.filter(|t| is_safe_tag(t)) else {
            continue;
        };

        let title = extract_xml_tag_text(entry, "title")
            .map(|t| decode_xml_entities(t.trim()))
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| tag.clone());

        let published_at = extract_xml_tag_text(entry, "updated")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();

        let notes = extract_xml_tag_text(entry, "content")
            .map(|raw| {
                let unescaped = decode_xml_entities(raw.trim());
                truncate_chars(strip_html_tags(&unescaped).trim(), 2000)
            })
            .unwrap_or_default();

        let download_url = format!("{}{}/{}", DOWNLOAD_PREFIX, tag, DEFAULT_WIN_ASSET);
        let release_page_url = format!("{}{}", RELEASE_TAG_PREFIX, tag);

        return AtomParseResult::Found(ParsedRelease {
            tag,
            release_name: title,
            notes,
            published_at,
            asset_name: DEFAULT_WIN_ASSET.to_string(),
            asset_size: 0,
            download_url,
            release_page_url,
        });
    }

    if !saw_any_entry && xml.contains("</feed>") && (xml.contains("releases") || xml.contains(REPO))
    {
        return AtomParseResult::EmptyFeed;
    }

    AtomParseResult::Invalid
}

fn extract_tag_from_atom_link(entry: &str) -> Option<String> {
    const MARKER: &str = "releases/tag/";
    let pos = entry.find(MARKER)?;
    let rest = &entry[pos + MARKER.len()..];
    let end = rest
        .find(|c: char| matches!(c, '"' | '\'' | '<' | '>' | '?' | '#') || c.is_whitespace())
        .unwrap_or(rest.len());
    let tag = rest[..end].trim();
    if tag.is_empty() {
        None
    } else {
        Some(tag.to_string())
    }
}

fn extract_tag_from_atom_id(entry: &str) -> Option<String> {
    let id_text = extract_xml_tag_text(entry, "id")?;
    let trimmed = id_text.trim();
    let tag = trimmed.rsplit('/').next()?.trim();
    if tag.is_empty() {
        None
    } else {
        Some(tag.to_string())
    }
}

fn extract_xml_tag_text<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open_prefix = format!("<{}", tag);
    let close_tag = format!("</{}>", tag);
    let start = xml.find(&open_prefix)?;
    let after_open = &xml[start + open_prefix.len()..];
    // Ensure boundary after tag name ('>' or whitespace)
    let first_byte = after_open.as_bytes().first().copied()?;
    if first_byte != b'>' && !first_byte.is_ascii_whitespace() {
        return None;
    }
    let gt = after_open.find('>')?;
    let content_start = start + open_prefix.len() + gt + 1;
    let content_end = xml[content_start..].find(&close_tag)?;
    Some(&xml[content_start..content_start + content_end])
}

fn decode_xml_entities(input: &str) -> String {
    input
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_tag = false;
    for ch in input.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                if !out.ends_with('\n') && !out.ends_with(' ') {
                    out.push(' ');
                }
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    let mut out: String = input.chars().take(max_chars).collect();
    out.push_str("...");
    out
}

#[cfg(target_os = "windows")]
fn system32_tool(name: &str) -> PathBuf {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    PathBuf::from(root).join("System32").join(name)
}

fn curl_executable() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        system32_tool("curl.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from("curl")
    }
}

fn tar_executable() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        system32_tool("tar.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from("tar")
    }
}

#[cfg(target_os = "windows")]
fn powershell_executable() -> PathBuf {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    PathBuf::from(root)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

fn new_hidden_command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn curl_fetch_text(url: &str, accept: &str) -> Result<(u16, String), String> {
    let output = new_hidden_command(&curl_executable())
        .args([
            "-q", "-sSL", "--proto", "=https", "--proto-redir", "=https", "--max-filesize", "2097152",
            "--connect-timeout",
            "6",
            "--max-time",
            "10",
            "-A",
            "XJBHouse-OTA/1.0",
            "-H",
            &format!("Accept: {}", accept),
            "-w",
            &format!("{}%{{http_code}}", HTTP_CODE_MARKER),
            url,
        ])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("无法启动 curl: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("curl 请求失败 (退出码 {:?})", output.status.code())
        } else {
            stderr
        });
    }

    let raw = String::from_utf8_lossy(&output.stdout).into_owned();
    let Some(idx) = raw.rfind(HTTP_CODE_MARKER) else {
        return Err("未能解析 HTTP 状态码".to_string());
    };
    let body = raw[..idx].to_string();
    let code_str = raw[idx + HTTP_CODE_MARKER.len()..].trim();
    let code = code_str.parse::<u16>().unwrap_or(0);
    Ok((code, body))
}

pub fn parse_content_length_from_headers(headers: &str) -> u64 {
    let mut last_len: u64 = 0;
    for line in headers.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("content-length:") {
            if let Ok(n) = rest.trim().parse::<u64>() {
                if n > 0 {
                    last_len = n;
                }
            }
        }
    }
    last_len
}

fn curl_head_content_length(url: &str) -> u64 {
    let Ok(output) = new_hidden_command(&curl_executable())
        .args([
            "-fsSIL",
            "--connect-timeout",
            "6",
            "--max-time",
            "10",
            "-A",
            "XJBHouse-OTA/1.0",
            url,
        ])
        .stdin(Stdio::null())
        .output()
    else {
        return 0;
    };
    if !output.status.success() {
        return 0;
    }
    let headers = String::from_utf8_lossy(&output.stdout);
    parse_content_length_from_headers(&headers)
}

fn synthetic_test_update(current_version: &str, raw_ver: &str) -> Option<OtaCheckResult> {
    let trimmed = raw_ver.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.starts_with('v') || trimmed.starts_with('V') {
        trimmed.to_string()
    } else {
        format!("v{}", trimmed)
    };
    let tag = if is_safe_tag(&candidate) {
        candidate
    } else {
        "v9.9.9".to_string()
    };
    Some(OtaCheckResult {
        current_version: current_version.to_string(),
        latest_version: tag.clone(),
        has_update: true,
        release_name: format!("XJBHouse {}", tag),
        notes: format!("发现 XJBHouse 新版本 {}，可点击前往一键在线更新。", tag),
        published_at: "2026-12-03T00:00:00Z".to_string(),
        asset_name: DEFAULT_WIN_ASSET.to_string(),
        asset_size: 26_214_400,
        download_url: format!("{}{}/{}", DOWNLOAD_PREFIX, tag, DEFAULT_WIN_ASSET),
        release_page_url: format!("{}{}", RELEASE_TAG_PREFIX, tag),
        source: "test-env".to_string(),
        error: String::new(),
    })
}

pub fn check_update(current_version: &str, channel: &str, custom_mirror: &str) -> OtaCheckResult {
    let env_override = std::env::var("XJBHOUSE_TEST_UPDATE_VERSION").ok();
    check_update_with_override(current_version, channel, custom_mirror, env_override.as_deref())
}

pub fn check_update_with_override(
    current_version: &str,
    channel: &str,
    custom_mirror: &str,
    test_override: Option<&str>,
) -> OtaCheckResult {
    if let Some(raw_ver) = test_override {
        if let Some(synth) = synthetic_test_update(current_version, raw_ver) {
            return synth;
        }
    }

    let candidates = build_check_candidates(channel, custom_mirror);
    let mut saw_no_release = false;
    let mut last_err = String::new();

    for cand in candidates {
        let accept = match cand.format {
            MetadataFormat::GithubApiJson => "application/vnd.github+json",
            MetadataFormat::ReleasesAtomXml => "application/atom+xml, application/xml, text/xml",
        };
        match curl_fetch_text(&cand.url, accept) {
            Ok((code, body)) => match cand.format {
                MetadataFormat::GithubApiJson => {
                    if code == 404 && body.contains("Not Found") {
                        saw_no_release = true;
                        continue;
                    }
                    if code != 200 {
                        last_err = format!("{} 返回 HTTP {}", cand.source_label, code);
                        continue;
                    }
                    if let Some(rel) = parse_github_release_json(&body) {
                        let has_update =
                            is_newer_version(current_version, &rel.tag) && !rel.download_url.is_empty();
                        return OtaCheckResult {
                            current_version: current_version.to_string(),
                            latest_version: rel.tag,
                            has_update,
                            release_name: rel.release_name,
                            notes: rel.notes,
                            published_at: rel.published_at,
                            asset_name: rel.asset_name,
                            asset_size: rel.asset_size,
                            download_url: rel.download_url,
                            release_page_url: rel.release_page_url,
                            source: cand.source_label,
                            error: String::new(),
                        };
                    }
                    last_err = format!("{} 响应 JSON 格式无效", cand.source_label);
                }
                MetadataFormat::ReleasesAtomXml => {
                    if code == 404 {
                        saw_no_release = true;
                        continue;
                    }
                    if code != 200 {
                        last_err = format!("{} 返回 HTTP {}", cand.source_label, code);
                        continue;
                    }
                    match parse_releases_atom(&body) {
                        AtomParseResult::Found(rel) => {
                            let has_update = is_newer_version(current_version, &rel.tag)
                                && !rel.download_url.is_empty();
                            return OtaCheckResult {
                                current_version: current_version.to_string(),
                                latest_version: rel.tag,
                                has_update,
                                release_name: rel.release_name,
                                notes: rel.notes,
                                published_at: rel.published_at,
                                asset_name: rel.asset_name,
                                asset_size: rel.asset_size,
                                download_url: rel.download_url,
                                release_page_url: rel.release_page_url,
                                source: cand.source_label,
                                error: String::new(),
                            };
                        }
                        AtomParseResult::EmptyFeed => {
                            return OtaCheckResult {
                                current_version: current_version.to_string(),
                                latest_version: current_version.to_string(),
                                has_update: false,
                                release_name: "暂未发布正式版本".to_string(),
                                notes: "仓库尚未发布新的正式版本，当前已是最新。".to_string(),
                                published_at: String::new(),
                                asset_name: String::new(),
                                asset_size: 0,
                                download_url: String::new(),
                                release_page_url: RELEASE_PAGE.to_string(),
                                source: cand.source_label,
                                error: String::new(),
                            };
                        }
                        AtomParseResult::Invalid => {
                            last_err = format!("{} 响应 Atom 内容无效", cand.source_label);
                        }
                    }
                }
            },
            Err(err) => {
                last_err = format!("{} 连接失败: {}", cand.source_label, err);
            }
        }
    }

    if saw_no_release {
        return OtaCheckResult {
            current_version: current_version.to_string(),
            latest_version: current_version.to_string(),
            has_update: false,
            release_name: "暂未发布正式版本".to_string(),
            notes: "仓库尚未发布新的正式版本，当前已是最新。".to_string(),
            published_at: String::new(),
            asset_name: String::new(),
            asset_size: 0,
            download_url: String::new(),
            release_page_url: RELEASE_PAGE.to_string(),
            source: "github".to_string(),
            error: String::new(),
        };
    }

    OtaCheckResult {
        current_version: current_version.to_string(),
        latest_version: current_version.to_string(),
        has_update: false,
        release_name: String::new(),
        notes: String::new(),
        published_at: String::new(),
        asset_name: String::new(),
        asset_size: 0,
        download_url: String::new(),
        release_page_url: RELEASE_PAGE.to_string(),
        source: String::new(),
        error: if last_err.is_empty() {
            "无法连接更新服务器，请检查网络或切换下载通道".to_string()
        } else {
            format!("所有更新源均连接失败（{}）", last_err)
        },
    }
}

fn emit_progress(
    app: &AppHandle,
    stage: &str,
    percent: f64,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: impl Into<String>,
) {
    let _ = app.emit(
        OTA_PROGRESS_EVENT,
        OtaProgressEvent {
            stage: stage.to_string(),
            percent: percent.clamp(0.0, 100.0),
            downloaded_bytes,
            total_bytes,
            message: message.into(),
        },
    );
}

fn is_valid_zip_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if meta.len() < 1024 {
        return false;
    }
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut magic = [0_u8; 4];
    if f.read_exact(&mut magic).is_err() {
        return false;
    }
    magic == *b"PK\x03\x04"
}

fn has_required_payload_files(dir: &Path) -> bool {
    dir.join("xjbhouse.exe").is_file()
        && dir.join("xjbhouse_bridge.dll").is_file()
        && dir.join("driver_lighthouse.dll").is_file()
}

pub fn find_verified_payload_root(unpacked_dir: &Path) -> Result<PathBuf, String> {
    let complete = |dir: &Path| {
        has_required_payload_files(dir)
            && ["apps/cosign.exe", "apps/sigstore-trusted-root.json"].iter().all(|name| {
                fs::metadata(dir.join(name)).is_ok_and(|meta| meta.is_file() && meta.len() > 0)
            })
    };
    if complete(unpacked_dir) {
        return Ok(unpacked_dir.to_path_buf());
    }
    let entries = fs::read_dir(unpacked_dir)
        .map_err(|e| format!("无法读取解压目录: {}", e))?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() && complete(&p) {
            return Ok(p);
        }
    }
    Err(
        "更新包缺少核心程序、驱动或下一次升级所需的验签工具和信任根"
            .to_string(),
    )
}

fn resolve_data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            if !local.trim().is_empty() {
                return PathBuf::from(local).join("xjbhouse");
            }
        }
    }
    std::env::temp_dir().join("xjbhouse")
}

fn curl_download_with_progress(
    app: &AppHandle,
    url: &str,
    dest: &Path,
    label: &str,
) -> Result<u64, String> {
    let _ = fs::remove_file(dest);
    emit_progress(
        app,
        "downloading",
        5.0,
        0,
        0,
        format!("正在连接下载源（{}）...", label),
    );

    let total_bytes = curl_head_content_length(url);
    let mut child = new_hidden_command(&curl_executable())
        .args([
            "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-filesize", "536870912",
            "--connect-timeout",
            "10",
            "--max-time",
            "600",
            "--retry",
            "1",
            "-A",
            "XJBHouse-OTA/1.0",
            "-o",
        ])
        .arg(dest)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 curl 下载: {}", e))?;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    let mut err_buf = String::new();
                    if let Some(mut stderr) = child.stderr.take() {
                        let _ = stderr.read_to_string(&mut err_buf);
                    }
                    let msg = err_buf.trim();
                    return Err(if msg.is_empty() {
                        format!("{} 下载失败 (退出码 {:?})", label, status.code())
                    } else {
                        format!("{} 下载失败: {}", label, msg)
                    });
                }
                break;
            }
            Ok(None) => {
                let downloaded = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
                let pct = if total_bytes > 0 {
                    5.0 + (downloaded as f64 / total_bytes as f64).clamp(0.0, 1.0) * 75.0
                } else if downloaded > 0 {
                    5.0 + (downloaded as f64 / (downloaded as f64 + 16_000_000.0)) * 70.0
                } else {
                    6.0
                };
                let msg = if total_bytes > 0 {
                    format!(
                        "正在下载更新包（{} · {:.1} / {:.1} MB）...",
                        label,
                        downloaded as f64 / 1_048_576.0,
                        total_bytes as f64 / 1_048_576.0
                    )
                } else {
                    format!(
                        "正在下载更新包（{} · {:.1} MB）...",
                        label,
                        downloaded as f64 / 1_048_576.0
                    )
                };
                emit_progress(app, "downloading", pct, downloaded, total_bytes, msg);
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => {
                let _ = child.kill();
                return Err(format!("监控下载进程失败: {}", e));
            }
        }
    }

    if !is_valid_zip_file(dest) {
        let _ = fs::remove_file(dest);
        return Err(format!("{} 返回的不是有效的 ZIP 更新包", label));
    }

    let final_size = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
    emit_progress(
        app,
        "downloading",
        80.0,
        final_size,
        if total_bytes > 0 {
            total_bytes
        } else {
            final_size
        },
        format!(
            "更新包下载完成（{:.1} MB）",
            final_size as f64 / 1_048_576.0
        ),
    );
    Ok(final_size)
}

#[cfg(target_os = "windows")]
const APPLY_UPDATE_PS1: &str = r#"param(
    [int]$ParentPid = 0,
    [Parameter(Mandatory=$true)][string]$PayloadDir,
    [Parameter(Mandatory=$true)][string]$TargetDir,
    [string]$DataDir = "",
    [string]$StagingDir = ""
)

$ErrorActionPreference = "Stop"

function Normalize-PathKey {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return "" }
    return [System.IO.Path]::GetFullPath($PathValue).TrimEnd('\', '/').ToLowerInvariant()
}

try {
    $ev = [System.Threading.EventWaitHandle]::OpenExisting("Local\XJBHouseVrOverlayStop")
    if ($ev) {
        $null = $ev.Set()
        $ev.Dispose()
    }
} catch {}

if ($ParentPid -gt 0) {
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        $proc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
        if (-not $proc) { break }
        Start-Sleep -Milliseconds 200
    }
    if (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) { throw "应用仍在退出，已停止更新" }
}

$targetKey = Normalize-PathKey $TargetDir
$dataKey = Normalize-PathKey $DataDir

function Get-LingeringXjbProcesses {
    $out = @()
    $procs = Get-Process -Name "xjbhouse" -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
        if ($p.Id -eq $PID) { continue }
        $pKey = ""
        try {
            if ($p.Path) {
                $pKey = Normalize-PathKey (Split-Path -Path $p.Path -Parent)
            }
        } catch {}
        if ([string]::IsNullOrWhiteSpace($pKey)) { continue }
        $matchTarget = (-not [string]::IsNullOrWhiteSpace($targetKey)) -and ($pKey -eq $targetKey -or $pKey.StartsWith("$targetKey\"))
        $matchData = (-not [string]::IsNullOrWhiteSpace($dataKey)) -and ($pKey -eq $dataKey -or $pKey.StartsWith("$dataKey\"))
        if ($matchTarget -or $matchData) {
            $out += $p
        }
    }
    return $out
}

$overlayWaitDeadline = (Get-Date).AddMilliseconds(1500)
while ((Get-Date) -lt $overlayWaitDeadline) {
    $lingering = @(Get-LingeringXjbProcesses)
    if ($lingering.Count -eq 0) { break }
    Start-Sleep -Milliseconds 150
}
if (@(Get-LingeringXjbProcesses).Count -gt 0) { throw "仍有活动进程，已停止替换文件" }
$maintenance = [IO.File]::Open((Join-Path $DataDir "maintenance.lock"), 'OpenOrCreate', 'ReadWrite', 'None')

function Get-OldSuffixStamp {
    if ([Environment].GetProperty("TickCount64")) {
        return [Environment]::TickCount64
    }
    return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

function Copy-FileWithFallback {
    param(
        [Parameter(Mandatory=$true)][string]$SrcFile,
        [Parameter(Mandatory=$true)][string]$DstFile
    )
    $parent = Split-Path -Path $DstFile -Parent
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $copied = $false
    for ($attempt = 0; $attempt -lt 8; $attempt++) {
        try {
            if (Test-Path -LiteralPath $DstFile) {
                $existingItem = Get-Item -LiteralPath $DstFile -Force -ErrorAction SilentlyContinue
                if ($existingItem -and ($existingItem.Attributes -band [System.IO.FileAttributes]::ReadOnly)) {
                    $existingItem.Attributes = $existingItem.Attributes -bxor [System.IO.FileAttributes]::ReadOnly
                }
            }
            Copy-Item -LiteralPath $SrcFile -Destination $DstFile -Force -ErrorAction Stop
            $copied = $true
            break
        } catch {
            Start-Sleep -Milliseconds 350
        }
    }
    if (-not $copied -and (Test-Path -LiteralPath $DstFile)) {
        try {
            $oldPath = "$DstFile.old-$(Get-OldSuffixStamp)"
            Move-Item -LiteralPath $DstFile -Destination $oldPath -Force -ErrorAction Stop
            Copy-Item -LiteralPath $SrcFile -Destination $DstFile -Force -ErrorAction Stop
            $copied = $true
        } catch {}
    }
    if (-not $copied) {
        throw "Failed to copy $SrcFile to $DstFile"
    }
}

function Copy-PayloadTree {
    param(
        [Parameter(Mandatory=$true)][string]$Src,
        [Parameter(Mandatory=$true)][string]$Dst
    )
    if (-not (Test-Path -LiteralPath $Dst)) {
        New-Item -ItemType Directory -Path $Dst -Force | Out-Null
    }
    try {
        Get-ChildItem -LiteralPath $Dst -Filter "*.old-*" -Recurse -File -Force -ErrorAction SilentlyContinue |
            ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    } catch {}
    $srcRoot = [System.IO.Path]::GetFullPath($Src).TrimEnd('\', '/')
    $items = Get-ChildItem -LiteralPath $srcRoot -Recurse -Force
    foreach ($item in $items) {
        $rel = $item.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
        if ([string]::IsNullOrWhiteSpace($rel)) { continue }
        $destPath = Join-Path $Dst $rel
        if ($item.PSIsContainer) {
            if (-not (Test-Path -LiteralPath $destPath)) {
                New-Item -ItemType Directory -Path $destPath -Force | Out-Null
            }
            continue
        }
        Copy-FileWithFallback -SrcFile $item.FullName -DstFile $destPath
    }
}

Copy-PayloadTree -Src $PayloadDir -Dst $TargetDir

if (-not [string]::IsNullOrWhiteSpace($dataKey) -and (Test-Path -LiteralPath $DataDir)) {
    if ($dataKey -ne $targetKey) {
        try {
            Copy-PayloadTree -Src $PayloadDir -Dst $DataDir
        } catch {
            # Best-effort sync of LOCALAPPDATA copy; never block relaunching main app
        }
    }
    try {
        $bsHelperSrc = Join-Path $PayloadDir "apps\openhouse-basestations.exe"
        if (-not (Test-Path -LiteralPath $bsHelperSrc)) {
            $bsHelperSrc = Join-Path $PayloadDir "openhouse-basestations.exe"
        }
        if (Test-Path -LiteralPath $bsHelperSrc) {
            Copy-FileWithFallback -SrcFile $bsHelperSrc -DstFile (Join-Path $DataDir "openhouse-basestations.exe")
        }
    } catch {}
    try {
        $savedPkg = Join-Path $DataDir "package"
        if (Test-Path -LiteralPath $savedPkg) {
            Copy-PayloadTree -Src $PayloadDir -Dst $savedPkg
        }
    } catch {}
}

$legacyFiles = @(
    "openhouse-overlay.exe",
    "openhouse-overlay.vrmanifest",
    "doorman-dongle-manager.exe",
    "openhouse-installer.exe",
    "update-checker.exe",
    "openhouse-check.exe"
)

function Remove-LegacyBinariesInDir {
    param([string]$DirPath)
    if ([string]::IsNullOrWhiteSpace($DirPath) -or -not (Test-Path -LiteralPath $DirPath)) { return }
    foreach ($lf in $legacyFiles) {
        $cand = Join-Path $DirPath $lf
        if (Test-Path -LiteralPath $cand) {
            Remove-Item -LiteralPath $cand -Force -ErrorAction SilentlyContinue
        }
    }
}

try {
    Remove-LegacyBinariesInDir $TargetDir
    Remove-LegacyBinariesInDir (Join-Path $TargetDir "apps")
    if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
        Remove-LegacyBinariesInDir $DataDir
        Remove-LegacyBinariesInDir (Join-Path $DataDir "package")
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $legacyOh = Join-Path $env:LOCALAPPDATA "openhouse"
        if (Test-Path -LiteralPath $legacyOh) {
            Remove-LegacyBinariesInDir $legacyOh
            $legacyOhPkg = Join-Path $legacyOh "package"
            if (Test-Path -LiteralPath $legacyOhPkg) {
                Remove-LegacyBinariesInDir $legacyOhPkg
                Remove-Item -LiteralPath $legacyOhPkg -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
} catch {}

# Best-effort silent SteamVR driver sync when SteamVR is closed and path is writable without UAC
try {
    $payloadDriver = Join-Path $PayloadDir "driver_lighthouse.dll"
    if ((Test-Path -LiteralPath $payloadDriver) -and -not (Get-Process -Name "vrserver" -ErrorAction SilentlyContinue)) {
        $steamvrCandidates = @()
        if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
            $instJsonPath = Join-Path $env:APPDATA "lh\installer.json"
            if (Test-Path -LiteralPath $instJsonPath) {
                try {
                    $instObj = Get-Content -LiteralPath $instJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($instObj -and -not [string]::IsNullOrWhiteSpace($instObj.steamvr)) {
                        $steamvrCandidates += [string]$instObj.steamvr
                    }
                } catch {}
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
            $vrpathFile = Join-Path $env:LOCALAPPDATA "openvr\openvrpaths.vrpath"
            if (Test-Path -LiteralPath $vrpathFile) {
                try {
                    $vpObj = Get-Content -LiteralPath $vrpathFile -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($vpObj -and $vpObj.runtime) {
                        foreach ($rt in @($vpObj.runtime)) {
                            if (-not [string]::IsNullOrWhiteSpace([string]$rt)) {
                                $steamvrCandidates += [string]$rt
                            }
                        }
                    }
                } catch {}
            }
        }
        foreach ($svr in $steamvrCandidates) {
            $win64Dir = Join-Path $svr "drivers\lighthouse\bin\win64"
            $drvDll = Join-Path $win64Dir "driver_lighthouse.dll"
            $drvStock = "$drvDll.stock"
            if ((Test-Path -LiteralPath $drvDll) -and (Test-Path -LiteralPath $drvStock)) {
                $bytes = [System.IO.File]::ReadAllBytes($drvDll)
                $latin1 = [System.Text.Encoding]::GetEncoding(28591).GetString($bytes)
                if ($latin1.Contains("liblh session started")) {
                    Get-ChildItem -LiteralPath $win64Dir -Filter "*.old-*" -File -Force -ErrorAction SilentlyContinue |
                        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
                    Copy-Item -LiteralPath $payloadDriver -Destination $drvDll -Force -ErrorAction Stop
                    $payloadBle = Join-Path $PayloadDir "lighthouse.dll"
                    if (Test-Path -LiteralPath $payloadBle) {
                        try {
                            Copy-Item -LiteralPath $payloadBle -Destination (Join-Path $win64Dir "lighthouse.dll") -Force -ErrorAction SilentlyContinue
                        } catch {}
                    }
                }
                break
            }
        }
    }
} catch {}

try {
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $programsDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
        $xjbMenu = Join-Path $programsDir "XJBHouse"
        $legacyMenu = Join-Path $programsDir "openhouse"
        $hadMenu = (Test-Path -LiteralPath $xjbMenu) -or (Test-Path -LiteralPath $legacyMenu)
        if (Test-Path -LiteralPath $legacyMenu) {
            Remove-Item -LiteralPath $legacyMenu -Recurse -Force -ErrorAction SilentlyContinue
        }
        $rootStudioLnk = Join-Path $programsDir "XJBHouse Studio.lnk"
        if (Test-Path -LiteralPath $rootStudioLnk) {
            Remove-Item -LiteralPath $rootStudioLnk -Force -ErrorAction SilentlyContinue
        }
        if ($hadMenu) {
            if (-not (Test-Path -LiteralPath $xjbMenu)) {
                New-Item -ItemType Directory -Path $xjbMenu -Force | Out-Null
            }
            $staleLnk = Join-Path $xjbMenu "XJBHouse Studio.lnk"
            if (Test-Path -LiteralPath $staleLnk) {
                Remove-Item -LiteralPath $staleLnk -Force -ErrorAction SilentlyContinue
            }
            $dataExe = if (-not [string]::IsNullOrWhiteSpace($DataDir)) { Join-Path $DataDir "xjbhouse.exe" } else { "" }
            $lnkTarget = if (-not [string]::IsNullOrWhiteSpace($dataExe) -and (Test-Path -LiteralPath $dataExe)) {
                $dataExe
            } else {
                Join-Path $TargetDir "xjbhouse.exe"
            }
            if (Test-Path -LiteralPath $lnkTarget) {
                $wsh = New-Object -ComObject WScript.Shell
                $sc = $wsh.CreateShortcut((Join-Path $xjbMenu "XJBHouse.lnk"))
                $sc.TargetPath = $lnkTarget
                $sc.WorkingDirectory = Split-Path -Path $lnkTarget -Parent
                $sc.Description = "XJBHouse: SteamVR Lighthouse tracking, 3D room, Doorman RF & firmware tools"
                $sc.IconLocation = "$lnkTarget,0"
                $sc.Save()
            }
        }
    }
} catch {}

$maintenance.Dispose()
$exePath = Join-Path $TargetDir "xjbhouse.exe"
if (Test-Path -LiteralPath $exePath) {
    Start-Process -FilePath $exePath -ArgumentList "--open-tab","firmware","--post-ota" -WorkingDirectory $TargetDir | Out-Null
}

if (-not [string]::IsNullOrWhiteSpace($StagingDir) -and (Test-Path -LiteralPath $StagingDir)) {
    Start-Sleep -Milliseconds 600
    Remove-Item -LiteralPath $StagingDir -Recurse -Force -ErrorAction SilentlyContinue
}
"#;

pub fn download_and_apply_update(
    app: AppHandle,
    download_url: &str,
    channel: &str,
    custom_mirror: &str,
) -> Result<(), String> {
    let validated_url = validate_download_url(download_url)?;
    let _guard = OtaBusyGuard::acquire()?;

    let result = download_and_apply_inner(&app, &validated_url, channel, custom_mirror);
    if let Err(ref err) = result {
        emit_progress(&app, "error", 0.0, 0, 0, err.clone());
    }
    result
}

struct StagingCleanup(Option<PathBuf>);
impl Drop for StagingCleanup {
    fn drop(&mut self) {
        if let Some(dir) = &self.0 { let _ = fs::remove_dir_all(dir); }
    }
}

#[cfg(target_os = "windows")]
fn lock_update_dir(dir: &Path) -> Result<File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).write(true).create(true).truncate(false)
        .share_mode(0).open(dir.join("maintenance.lock"))
        .map_err(|e| format!("暂时无法独占更新目录，若正在刷写固件请等待结束：{e}"))
}

fn try_acquire_maintenance_lock(dir: &Path) -> Result<File, String> {
    #[cfg(target_os = "windows")]
    {
        lock_update_dir(dir)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("maintenance.lock"))
            .map_err(|e| format!("无法打开维护锁文件：{e}"))?;
        file.try_lock()
            .map_err(|e| format!("暂时无法独占更新目录，若正在刷写固件请等待结束：{e}"))?;
        Ok(file)
    }
}

struct TimedCommandOutput {
    status: std::process::ExitStatus,
    stderr: Vec<u8>,
}

fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
    spawn_err_prefix: &str,
    timeout_err_msg: &str,
    capture_stderr: bool,
) -> Result<TimedCommandOutput, String> {
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{spawn_err_prefix}：{e}"))?;

    // Drain piped stderr on a helper thread so the child process can never deadlock on a full pipe.
    let stderr_reader = if capture_stderr {
        child.stderr.take().map(|mut pipe| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = pipe.read_to_end(&mut buf);
                buf
            })
        })
    } else {
        None
    };

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let reap_deadline = Instant::now() + Duration::from_secs(2);
                    loop {
                        match child.try_wait() {
                            Ok(Some(_)) | Err(_) => break,
                            Ok(None) if Instant::now() >= reap_deadline => break,
                            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
                        }
                    }
                    return Err(timeout_err_msg.to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.try_wait();
                return Err(format!("{spawn_err_prefix}：{e}"));
            }
        }
    };

    let stderr = stderr_reader
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    Ok(TimedCommandOutput { status, stderr })
}

fn update_tag<'a>(url: &'a str, current: &str) -> Result<&'a str, String> {
    validate_download_url(url)?;
    let (tag, _) = url.strip_prefix(DOWNLOAD_PREFIX).and_then(|s| s.split_once('/'))
        .ok_or("更新地址缺少版本标签")?;
    if !is_newer_version(current, tag) {
        return Err("仅允许安装高于当前版本的正式更新包".into());
    }
    Ok(tag)
}

fn verify_release_zip(zip: &Path, bundle: &Path, tag: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let tools = exe.parent().ok_or("无法定位更新验证器")?.join("apps");
    let identity = format!("https://github.com/{REPO}/.github/workflows/build.yml@refs/tags/{tag}");
    let mut cmd = new_hidden_command(&tools.join("cosign.exe"));
    cmd.arg("verify-blob")
        .arg("--trusted-root")
        .arg(tools.join("sigstore-trusted-root.json"))
        .arg("--certificate-identity")
        .arg(identity)
        .args([
            "--certificate-oidc-issuer",
            "https://token.actions.githubusercontent.com",
            "--bundle",
        ])
        .arg(bundle)
        .arg(zip)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let output = run_command_with_timeout(
        &mut cmd,
        Duration::from_secs(60),
        "无法运行安装包自带的签名验证器",
        "更新包签名验证超时（超过 60 秒）",
        false,
    )?;
    if !output.status.success() {
        return Err("更新包签名、版本身份或完整性验证失败".into());
    }
    Ok(())
}

fn download_and_apply_inner(
    app: &AppHandle,
    validated_url: &str,
    channel: &str,
    custom_mirror: &str,
) -> Result<(), String> {
    emit_progress(app, "checking", 2.0, 0, 0, "正在准备本地更新暂存目录...");

    let data_dir = resolve_data_dir();
    let mut current = env!("CARGO_PKG_VERSION").to_owned();
    if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) {
        let installed = read_trimmed_version_file(&dir);
        if is_newer_version(&current, &installed) { current = installed; }
    }
    let tag = update_tag(validated_url, &current)?;
    fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    let maintenance = lock_update_dir(&data_dir)?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?.as_nanos();
    let staging_dir = data_dir.join(format!("ota-staging-{}-{stamp}", std::process::id()));
    fs::create_dir(&staging_dir).map_err(|e| format!("无法创建更新暂存目录: {}", e))?;
    let mut cleanup = StagingCleanup(Some(staging_dir.clone()));
    let bundle_path = staging_dir.join("update.sigstore.json");

    let zip_path = staging_dir.join("update.zip");
    let unpacked_dir = staging_dir.join("unpacked");
    let candidates = build_download_candidates(validated_url, channel, custom_mirror);

    let mut downloaded_size = 0_u64;
    let mut last_err = String::new();
    let mut succeeded = false;
    for (label, url) in candidates {
        let fetch_verified = || -> Result<u64, String> {
            let (status, body) = curl_fetch_text(&format!("{url}.sigstore.json"), "application/json")?;
            if status != 200 || body.len() > 256 * 1024 {
                return Err("该来源未提供有效的版本签名文件".into());
            }
            fs::write(&bundle_path, body).map_err(|e| e.to_string())?;
            let bytes = curl_download_with_progress(app, &url, &zip_path, &label)?;
            emit_progress(app, "verifying", 82.0, bytes, bytes, "正在验证发布工作流签名和整个更新包…");
            verify_release_zip(&zip_path, &bundle_path, tag)?;
            Ok(bytes)
        };
        match fetch_verified() {
            Ok(bytes) => {
                downloaded_size = bytes;
                succeeded = true;
                break;
            }
            Err(err) => {
                last_err = err;
            }
        }
    }

    if !succeeded {
        return Err(if last_err.is_empty() {
            "更新包下载失败，请检查网络或切换镜像通道".to_string()
        } else {
            last_err
        });
    }

    emit_progress(
        app,
        "verifying",
        83.0,
        downloaded_size,
        downloaded_size,
        "正在校验更新包完整性...",
    );
    if !is_valid_zip_file(&zip_path) {
        return Err("下载的更新包损坏或不是有效的 ZIP 压缩包".to_string());
    }

    emit_progress(
        app,
        "extracting",
        88.0,
        downloaded_size,
        downloaded_size,
        "正在解压更新包...",
    );
    fs::create_dir_all(&unpacked_dir).map_err(|e| format!("无法创建解压目录: {}", e))?;
    let mut tar_cmd = new_hidden_command(&tar_executable());
    tar_cmd
        .arg("-xf")
        .arg(&zip_path)
        .arg("-C")
        .arg(&unpacked_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let tar_out = run_command_with_timeout(
        &mut tar_cmd,
        Duration::from_secs(120),
        "无法调用 tar 解压更新包",
        "解压更新包超时（超过 120 秒）",
        true,
    )?;
    if !tar_out.status.success() {
        let stderr = String::from_utf8_lossy(&tar_out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("解压更新包失败 (退出码 {:?})", tar_out.status.code())
        } else {
            format!("解压更新包失败: {}", stderr)
        });
    }

    emit_progress(
        app,
        "verifying",
        93.0,
        downloaded_size,
        downloaded_size,
        "正在校验核心程序与驱动文件...",
    );
    let payload_root = find_verified_payload_root(&unpacked_dir)?;

    #[cfg(target_os = "windows")]
    {
        let current_exe = std::env::current_exe()
            .map_err(|e| format!("无法定位当前程序路径: {}", e))?;
        let target_dir = current_exe
            .parent()
            .ok_or_else(|| "无法确定当前程序所在目录".to_string())?
            .to_path_buf();

        let script_path = staging_dir.join("apply-update.ps1");
        let mut script_bytes = Vec::with_capacity(3 + APPLY_UPDATE_PS1.len());
        // UTF-8 BOM so Windows PowerShell 5.1 handles non-ASCII paths cleanly
        script_bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        script_bytes.extend_from_slice(APPLY_UPDATE_PS1.as_bytes());
        fs::write(&script_path, script_bytes)
            .map_err(|e| format!("无法写入更新应用脚本: {}", e))?;

        // Cleanly stop any running external `xjbhouse.exe --overlay` so %LOCALAPPDATA%\xjbhouse is unlocked.
        let _ = crate::vr_overlay::set_external_overlay_enabled(false);

        let pid_str = std::process::id().to_string();
        let ps = powershell_executable();
        let spawn_script = |flags: u32| -> std::io::Result<std::process::Child> {
            use std::os::windows::process::CommandExt;
            let mut cmd = Command::new(&ps);
            cmd.args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&script_path)
            .args(["-ParentPid", &pid_str, "-PayloadDir"])
            .arg(&payload_root)
            .arg("-TargetDir")
            .arg(&target_dir)
            .arg("-DataDir")
            .arg(&data_dir)
            .arg("-StagingDir")
            .arg(&staging_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(flags);
            cmd.spawn()
        };

        spawn_script(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB)
            .or_else(|_| spawn_script(CREATE_NO_WINDOW))
            .map_err(|e| format!("无法启动后台更新应用脚本: {}", e))?;

        emit_progress(
            app,
            "applying",
            100.0,
            downloaded_size,
            downloaded_size,
            "更新包已就绪，正在退出并自动替换重启...",
        );
        std::thread::sleep(Duration::from_millis(300));
        cleanup.0.take(); // The helper owns this staging directory after a successful handoff.
        std::mem::forget(maintenance); // Windows closes the lock when this process actually exits.
        if let Some(st) = app.try_state::<crate::AppState>() {
            st.allow_exit.store(true, Ordering::SeqCst);
        }
        app.exit(0);
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = payload_root;
        Err("自动替换更新当前仅在 Windows 桌面端受支持".to_string())
    }
}

pub const LEGACY_BINARY_NAMES: &[&str] = &[
    "openhouse-overlay.exe",
    "openhouse-overlay.vrmanifest",
    "doorman-dongle-manager.exe",
    "openhouse-installer.exe",
    "update-checker.exe",
    "openhouse-check.exe",
];

const PAYLOAD_SYNC_FILES: &[&str] = &[
    "xjbhouse.exe",
    "xjbhouse_bridge.dll",
    "lighthouse.dll",
    "driver_lighthouse.dll",
    "VERSION.txt",
    "BUILD.json",
];

const BASESTATIONS_HELPER_NAME: &str = if cfg!(target_os = "windows") {
    "openhouse-basestations.exe"
} else {
    "openhouse-basestations"
};

const PAYLOAD_SYNC_DIRS: &[&str] = &["lh-libs", "firmwares", "apps"];

pub fn cleanup_stale_old_files(dir: &Path) -> usize {
    if !dir.is_dir() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0_usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name_os) = path.file_name() else {
            continue;
        };
        let name = name_os.to_string_lossy();
        if path.is_dir() {
            if matches!(
                name.to_ascii_lowercase().as_str(),
                "recordings" | "logs" | "webview-overlay" | "ota-staging"
            ) {
                continue;
            }
            removed += cleanup_stale_old_files(&path);
        } else if name.contains(".old-") && fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

pub fn cleanup_legacy_binaries_in_dir(dir: &Path) -> usize {
    if !dir.is_dir() {
        return 0;
    }
    let mut removed = 0_usize;
    for &legacy_name in LEGACY_BINARY_NAMES {
        let candidate = dir.join(legacy_name);
        if candidate.is_file() && fs::remove_file(&candidate).is_ok() {
            removed += 1;
        }
    }
    removed
}

pub fn cleanup_start_menu_shortcuts_in(programs_dir: &Path) {
    if !programs_dir.is_dir() {
        return;
    }
    let xjb_menu = programs_dir.join("XJBHouse");
    let legacy_menu = programs_dir.join("openhouse");

    if xjb_menu.is_dir() && legacy_menu.is_dir() {
        let _ = fs::remove_dir_all(&legacy_menu);
    }

    let root_studio = programs_dir.join("XJBHouse Studio.lnk");
    if root_studio.is_file() {
        let _ = fs::remove_file(&root_studio);
    }

    if xjb_menu.is_dir() {
        let stale_studio = xjb_menu.join("XJBHouse Studio.lnk");
        let main_lnk = xjb_menu.join("XJBHouse.lnk");
        if stale_studio.is_file() {
            if main_lnk.is_file() {
                let _ = fs::remove_file(&stale_studio);
            } else if fs::rename(&stale_studio, &main_lnk).is_err() {
                let _ = fs::remove_file(&stale_studio);
            }
        }
    }
}

fn normalize_dir_key(p: &Path) -> String {
    let resolved = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = resolved.to_string_lossy();
    let trimmed = s.trim_end_matches(['\\', '/']);
    #[cfg(target_os = "windows")]
    {
        trimmed.to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        trimmed.to_string()
    }
}

fn read_trimmed_version_file(dir: &Path) -> String {
    fs::read_to_string(dir.join("VERSION.txt"))
        .ok()
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

pub fn copy_file_with_old_fallback(src: &Path, dst: &Path) -> bool {
    if let Some(parent) = dst.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::copy(src, dst).is_ok() {
        return true;
    }
    if dst.exists() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(1);
        if let Some(fname) = dst.file_name().map(|n| n.to_string_lossy().into_owned()) {
            let old_path = dst.with_file_name(format!("{}.old-{}", fname, stamp));
            if fs::rename(dst, &old_path).is_ok() && fs::copy(src, dst).is_ok() {
                let _ = fs::remove_file(&old_path);
                return true;
            }
        }
    }
    false
}

fn sync_dir_tree_with_fallback(src_dir: &Path, dst_dir: &Path) {
    let Ok(entries) = fs::read_dir(src_dir) else {
        return;
    };
    let _ = fs::create_dir_all(dst_dir);
    for entry in entries.flatten() {
        let sp = entry.path();
        let dp = dst_dir.join(entry.file_name());
        if sp.is_dir() {
            sync_dir_tree_with_fallback(&sp, &dp);
        } else if sp.is_file() {
            let _ = copy_file_with_old_fallback(&sp, &dp);
        }
    }
}

fn sync_payload_into_dir(src_root: &Path, dst_root: &Path) -> bool {
    let _ = cleanup_stale_old_files(dst_root);
    let mut all_core_ok = true;
    for &fname in PAYLOAD_SYNC_FILES {
        let sp = src_root.join(fname);
        if sp.is_file() {
            let ok = copy_file_with_old_fallback(&sp, &dst_root.join(fname));
            if matches!(fname, "xjbhouse.exe" | "xjbhouse_bridge.dll" | "VERSION.txt") && !ok {
                all_core_ok = false;
            }
        }
    }
    for &dname in PAYLOAD_SYNC_DIRS {
        let sd = src_root.join(dname);
        if sd.is_dir() {
            sync_dir_tree_with_fallback(&sd, &dst_root.join(dname));
        }
    }
    let _ = cleanup_legacy_binaries_in_dir(dst_root);
    all_core_ok
}

fn sync_basestations_helper_to_data_root(src_root: &Path, data_dir: &Path, force: bool) -> bool {
    let apps_candidate = src_root.join("apps").join(BASESTATIONS_HELPER_NAME);
    let root_candidate = src_root.join(BASESTATIONS_HELPER_NAME);
    let src = if apps_candidate.is_file() {
        apps_candidate
    } else if root_candidate.is_file() {
        root_candidate
    } else {
        return false;
    };
    let dst = data_dir.join(BASESTATIONS_HELPER_NAME);
    if normalize_dir_key(&src) == normalize_dir_key(&dst) {
        return false;
    }
    if !force && dst.is_file() {
        if let (Ok(sm), Ok(dm)) = (fs::metadata(&src), fs::metadata(&dst)) {
            if sm.len() == dm.len() {
                if let (Ok(st), Ok(dt)) = (sm.modified(), dm.modified()) {
                    if dt >= st {
                        return false;
                    }
                } else {
                    return false;
                }
            }
        }
    }
    copy_file_with_old_fallback(&src, &dst)
}

pub fn sync_data_dir_if_stale(exe_dir: &Path, data_dir: &Path) -> bool {
    if normalize_dir_key(exe_dir) == normalize_dir_key(data_dir) {
        if !data_dir.is_dir() {
            return false;
        }
        let Ok(_maintenance_lock) = try_acquire_maintenance_lock(data_dir) else {
            return false;
        };
        let mut healed = sync_basestations_helper_to_data_root(data_dir, data_dir, false);
        let saved_pkg = data_dir.join("package");
        if saved_pkg.is_dir() && has_required_payload_files(data_dir) {
            let data_ver = read_trimmed_version_file(data_dir);
            if !data_ver.is_empty() {
                let pkg_ver = read_trimmed_version_file(&saved_pkg);
                if pkg_ver.is_empty() || is_newer_version(&pkg_ver, &data_ver) {
                    healed |= sync_payload_into_dir(data_dir, &saved_pkg);
                }
            }
        }
        return healed;
    }

    if !has_required_payload_files(exe_dir) || !data_dir.join("xjbhouse.exe").is_file() {
        return false;
    }

    let exe_ver = read_trimmed_version_file(exe_dir);
    if exe_ver.is_empty() {
        return false;
    }
    let data_ver = read_trimmed_version_file(data_dir);
    let needs_sync = data_ver.is_empty() || is_newer_version(&data_ver, &exe_ver);
    if !needs_sync {
        return false;
    }

    let Ok(_maintenance_lock) = try_acquire_maintenance_lock(data_dir) else {
        return false;
    };

    let ok = sync_payload_into_dir(exe_dir, data_dir);
    let _ = sync_basestations_helper_to_data_root(exe_dir, data_dir, true);
    let saved_pkg = data_dir.join("package");
    if saved_pkg.is_dir() {
        let _ = sync_payload_into_dir(exe_dir, &saved_pkg);
    }
    ok
}

pub fn run_desktop_startup_maintenance() {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let data_dir = resolve_data_dir();

    if let Some(ref ed) = exe_dir {
        let _ = cleanup_stale_old_files(ed);
    }
    if data_dir.is_dir() {
        let _ = cleanup_stale_old_files(&data_dir);
        let _ = cleanup_legacy_binaries_in_dir(&data_dir);
        let pkg = data_dir.join("package");
        if pkg.is_dir() {
            let _ = cleanup_stale_old_files(&pkg);
            let _ = cleanup_legacy_binaries_in_dir(&pkg);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            if !local_app_data.trim().is_empty() {
                let legacy_oh = PathBuf::from(&local_app_data).join("openhouse");
                if legacy_oh.is_dir() {
                    let _ = cleanup_legacy_binaries_in_dir(&legacy_oh);
                    let legacy_pkg = legacy_oh.join("package");
                    if legacy_pkg.is_dir() {
                        let _ = cleanup_legacy_binaries_in_dir(&legacy_pkg);
                        let _ = fs::remove_dir_all(&legacy_pkg);
                    }
                }
            }
        }
        if let Ok(app_data) = std::env::var("APPDATA") {
            if !app_data.trim().is_empty() {
                let programs = PathBuf::from(app_data)
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs");
                cleanup_start_menu_shortcuts_in(&programs);
            }
        }
    }

    if let Some(ref ed) = exe_dir {
        let _ = sync_data_dir_if_stale(ed, &data_dir);
    }
}

pub fn open_external_url(url: &str) -> Result<(), String> {
    let valid = validate_external_url(url)?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb: Vec<u16> = "open\0".encode_utf16().collect();
        let target: Vec<u16> = std::ffi::OsStr::new(&valid)
            .encode_wide()
            .chain(Some(0))
            .collect();
        let res = unsafe {
            ShellExecuteW(
                None,
                PCWSTR(verb.as_ptr()),
                PCWSTR(target.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (res.0 as isize) <= 32 {
            return Err("无法调用默认浏览器打开页面".to_string());
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        Command::new("xdg-open")
            .arg(&valid)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法打开外部链接: {}", e))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_parsing_and_comparison() {
        assert_eq!(parse_version("1.0.0"), Some([1, 0, 0, i32::MAX, 0]));
        assert_eq!(parse_version("v1.0.0"), Some([1, 0, 0, i32::MAX, 0]));
        assert_eq!(parse_version("V1.2.3"), Some([1, 2, 3, i32::MAX, 0]));
        assert_eq!(
            parse_version("1.0.0-abc1234"),
            Some([1, 0, 0, i32::MAX, 0])
        );
        assert_eq!(
            parse_version("1.0.0-4d771af-dirty"),
            Some([1, 0, 0, i32::MAX, 0])
        );
        assert_eq!(parse_version("1.0.0-rc1"), Some([1, 0, 0, 1, 0]));
        assert_eq!(parse_version("1.0.0-rc2-4d771af"), Some([1, 0, 0, 2, 0]));
        assert_eq!(parse_version("v1.0.0-cn1"), Some([1, 0, 0, i32::MAX, 1]));
        assert_eq!(parse_version("v1.0.0-zh2"), Some([1, 0, 0, i32::MAX, 2]));
        assert_eq!(parse_version("v1.3.5.01"), Some([1, 3, 5, i32::MAX, 1]));
        assert_eq!(parse_version("v1.3.5.02"), Some([1, 3, 5, i32::MAX, 2]));
        assert!(is_newer_version("1.3.5", "v1.3.5.01"));
        assert!(is_newer_version("1.3.5.01", "v1.3.5.02"));
        assert!(is_newer_version("1.3.5", "v1.3.5.02"));
        assert!(!is_newer_version("1.3.5.01", "v1.3.5.01"));
        assert!(!is_newer_version("1.3.5.02", "v1.3.5.02"));
        assert_eq!(parse_version(""), None);
        assert_eq!(parse_version("not-a-version"), None);

        // Git commit build vs matching release is NOT newer
        assert!(!is_newer_version("1.0.0-abc1234", "v1.0.0"));
        assert!(!is_newer_version("1.0.0-abc1234-dirty", "v1.0.0"));
        assert!(!is_newer_version("1.0.0", "v1.0.0"));

        // True upgrades
        assert!(is_newer_version("1.0.0", "v1.0.1"));
        assert!(is_newer_version("1.0.9", "v1.0.10"));
        assert!(is_newer_version("1.0.0-rc1", "v1.0.0-rc2"));
        assert!(is_newer_version("1.0.0-rc2", "v1.0.0"));
        assert!(is_newer_version("v1.0.0", "v1.0.0-cn1"));
        assert!(is_newer_version("v1.0.0-cn1", "v1.0.0-zh2"));
        assert!(is_newer_version("v1.0.0-zh2", "v1.0.1"));

        // Downgrades / invalid
        assert!(!is_newer_version("1.0.1", "v1.0.0"));
        assert!(!is_newer_version("1.0.0", ""));
        assert!(!is_newer_version("1.0.0", "invalid"));
    }

    #[test]
    fn parses_github_release_json_and_enforces_allowlist() {
        let json = r#"{
            "tag_name": "v1.0.1",
            "name": "XJBHouse v1.0.1",
            "body": "修复若干问题",
            "published_at": "2026-12-03T12:00:00Z",
            "html_url": "https://github.com/Claranceyy/XJBHouse/releases/tag/v1.0.1",
            "draft": false,
            "assets": [
                {
                    "name": "xjbhouse-linux-x64.tar.gz",
                    "size": 1000,
                    "browser_download_url": "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/xjbhouse-linux-x64.tar.gz"
                },
                {
                    "name": "xjbhouse-windows-x64.zip",
                    "size": 24500000,
                    "browser_download_url": "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/xjbhouse-windows-x64.zip"
                }
            ]
        }"#;
        let parsed = parse_github_release_json(json).expect("should parse valid release json");
        assert_eq!(parsed.tag, "v1.0.1");
        assert_eq!(parsed.release_name, "XJBHouse v1.0.1");
        assert_eq!(parsed.asset_name, "xjbhouse-windows-x64.zip");
        assert_eq!(parsed.asset_size, 24_500_000);
        assert_eq!(
            parsed.download_url,
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/xjbhouse-windows-x64.zip"
        );

        // Asset hosted on an untrusted domain must be rejected
        let rogue_json = r#"{
            "tag_name": "v1.0.2",
            "name": "Rogue",
            "assets": [
                {
                    "name": "xjbhouse-windows-x64.zip",
                    "size": 1234,
                    "browser_download_url": "https://evil.example.com/xjbhouse-windows-x64.zip"
                }
            ]
        }"#;
        let rogue_parsed = parse_github_release_json(rogue_json).expect("tag valid");
        assert!(rogue_parsed.download_url.is_empty());
    }

    #[test]
    fn parses_releases_atom_xml_and_empty_feed() {
        let atom = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>tag:github.com,2008:https://github.com/Claranceyy/XJBHouse/releases</id>
  <title>Release notes from XJBHouse</title>
  <entry>
    <id>tag:github.com,2008:Repository/999999/v1.0.2</id>
    <updated>2026-12-03T12:30:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/Claranceyy/XJBHouse/releases/tag/v1.0.2"/>
    <title>XJBHouse &amp; Doorman v1.0.2</title>
    <content type="html">&lt;p&gt;新增国内镜像更新&lt;/p&gt;</content>
  </entry>
</feed>"#;
        match parse_releases_atom(atom) {
            AtomParseResult::Found(rel) => {
                assert_eq!(rel.tag, "v1.0.2");
                assert_eq!(rel.release_name, "XJBHouse & Doorman v1.0.2");
                assert_eq!(rel.published_at, "2026-12-03T12:30:00Z");
                assert_eq!(rel.notes, "新增国内镜像更新");
                assert_eq!(
                    rel.download_url,
                    "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.2/xjbhouse-windows-x64.zip"
                );
                assert_eq!(
                    rel.release_page_url,
                    "https://github.com/Claranceyy/XJBHouse/releases/tag/v1.0.2"
                );
            }
            other => panic!("expected Found, got {:?}", other),
        }

        // Fallback to <id> when <link> does not include /releases/tag/
        let id_only_atom = r#"<feed>
  <entry>
    <id>tag:github.com,2008:Repository/999999/v1.0.3-cn1</id>
    <title>v1.0.3-cn1</title>
  </entry>
</feed>"#;
        match parse_releases_atom(id_only_atom) {
            AtomParseResult::Found(rel) => {
                assert_eq!(rel.tag, "v1.0.3-cn1");
                assert_eq!(
                    rel.download_url,
                    "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.3-cn1/xjbhouse-windows-x64.zip"
                );
            }
            other => panic!("expected Found from id, got {:?}", other),
        }

        // Empty releases feed
        let empty = r#"<feed xmlns="http://www.w3.org/2005/Atom">
  <id>tag:github.com,2008:https://github.com/Claranceyy/XJBHouse/releases</id>
  <title>Release notes from XJBHouse</title>
</feed>"#;
        assert_eq!(parse_releases_atom(empty), AtomParseResult::EmptyFeed);

        // HTML error page
        assert_eq!(
            parse_releases_atom("<html><body>502 Bad Gateway</body></html>"),
            AtomParseResult::Invalid
        );
    }

    #[test]
    fn enforces_url_allowlists() {
        assert!(validate_download_url(
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/xjbhouse-windows-x64.zip"
        )
        .is_ok());

        // Reject arbitrary domains, wrong repo, non-zip, traversal, query injection
        assert!(validate_download_url("https://evil.com/xjbhouse-windows-x64.zip").is_err());
        assert!(validate_download_url(
            "https://github.com/OtherUser/XJBHouse/releases/download/v1.0.1/xjbhouse-windows-x64.zip"
        )
        .is_err());
        assert!(validate_download_url(
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/xjbhouse.exe"
        )
        .is_err());
        assert!(validate_download_url(
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/../evil.zip"
        )
        .is_err());
        assert!(validate_download_url(
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/a.zip?x=1"
        )
        .is_err());

        assert!(validate_external_url("https://github.com/Claranceyy/XJBHouse").is_ok());
        assert!(validate_external_url(
            "https://github.com/Claranceyy/XJBHouse/releases/latest"
        )
        .is_ok());
        assert!(validate_external_url("https://github.com/Claranceyy/XJBHouse-evil").is_err());
        assert!(validate_external_url("https://example.com").is_err());
    }

    #[test]
    fn release_zip_must_match_product_and_be_newer() {
        let url = format!("{DOWNLOAD_PREFIX}v1.3.3/{DEFAULT_WIN_ASSET}");
        assert_eq!(update_tag(&url, "1.3.2").unwrap(), "v1.3.3");
        assert!(update_tag(&url, "1.3.3").is_err());
        assert!(update_tag(&url, "1.4.0").is_err());
        assert!(update_tag(&url.replace(DEFAULT_WIN_ASSET, "symbols.zip"), "1.3.2").is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn firmware_readers_block_desktop_update_until_closed() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join(format!("xjb-maintenance-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("maintenance.lock");
        fs::write(&path, b"").unwrap();
        let hardware = fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
        assert!(lock_update_dir(&dir).is_err());
        drop(hardware);
        let update = lock_update_dir(&dir).unwrap();
        assert!(fs::OpenOptions::new().read(true).share_mode(1).open(&path).is_err());
        drop(update);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn mirror_wrapping_and_channel_ordering() {
        assert_eq!(
            sanitize_mirror_prefix("https://my-mirror.cn"),
            Some("https://my-mirror.cn/".to_string())
        );
        assert_eq!(
            sanitize_mirror_prefix("https://my-mirror.cn/proxy/"),
            Some("https://my-mirror.cn/proxy/".to_string())
        );
        assert_eq!(sanitize_mirror_prefix("http://insecure.cn/"), None);
        assert_eq!(sanitize_mirror_prefix("https://bad mirror.cn/"), None);
        assert_eq!(sanitize_mirror_prefix("https://bad\"quote.cn/"), None);

        let wrapped = wrap_with_mirror(
            "https://gh-proxy.com",
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.0/xjbhouse-windows-x64.zip",
        );
        assert_eq!(
            wrapped,
            Some("https://gh-proxy.com/https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.0/xjbhouse-windows-x64.zip".to_string())
        );

        let auto_cands = build_check_candidates("auto", "");
        assert_eq!(auto_cands[0].url, API_LATEST);
        assert_eq!(auto_cands[1].url, ATOM_RELEASES);
        assert!(auto_cands[2].url.starts_with("https://gh-proxy.com/"));

        let mirror_cands = build_check_candidates("mirror", "https://custom.cn");
        assert_eq!(
            mirror_cands[0].url,
            format!("https://custom.cn/{}", ATOM_RELEASES)
        );
        assert_eq!(
            mirror_cands[1].url,
            format!("https://custom.cn/{}", API_LATEST)
        );
        assert_eq!(mirror_cands[2].url, API_LATEST);

        let direct_cands = build_check_candidates("direct", "https://custom.cn");
        assert_eq!(direct_cands.len(), 2);
        assert_eq!(direct_cands[0].url, API_LATEST);

        let dl_auto = build_download_candidates(
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/xjbhouse-windows-x64.zip",
            "auto",
            "",
        );
        assert_eq!(dl_auto.len(), 3);
        assert!(dl_auto[0].1.starts_with(DOWNLOAD_PREFIX));
        assert!(dl_auto[1].1.starts_with("https://gh-proxy.com/"));

        let dl_direct = build_download_candidates(
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.0.1/xjbhouse-windows-x64.zip",
            "direct",
            "",
        );
        assert_eq!(dl_direct.len(), 1);
    }

    #[test]
    fn parses_last_content_length_across_redirects() {
        let headers = "HTTP/1.1 302 Found\r\nContent-Length: 0\r\nLocation: https://objects.githubusercontent.com/x\r\n\r\nHTTP/2 200\r\ncontent-length: 18456789\r\n";
        assert_eq!(parse_content_length_from_headers(headers), 18_456_789);
    }

    #[test]
    fn payload_root_requires_driver_and_next_update_verifier() {
        let base = std::env::temp_dir().join(format!("xjb-ota-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let nested = base.join("xjbhouse-windows-x64");
        fs::create_dir_all(&nested).unwrap();

        // Missing files -> error
        fs::write(nested.join("xjbhouse.exe"), b"stub").unwrap();
        fs::write(nested.join("xjbhouse_bridge.dll"), b"stub").unwrap();
        assert!(find_verified_payload_root(&base).is_err());

        fs::write(nested.join("driver_lighthouse.dll"), b"stub").unwrap();
        assert!(find_verified_payload_root(&base).is_err());
        fs::create_dir(nested.join("apps")).unwrap();
        fs::write(nested.join("apps/cosign.exe"), b"verifier").unwrap();
        fs::write(nested.join("apps/sigstore-trusted-root.json"), b"").unwrap();
        assert!(find_verified_payload_root(&base).is_err());
        fs::write(nested.join("apps/sigstore-trusted-root.json"), b"root").unwrap();
        assert_eq!(find_verified_payload_root(&base).unwrap(), nested);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_env_hook_produces_synthetic_update() {
        assert!(synthetic_test_update("1.0.0", "").is_none());
        assert!(synthetic_test_update("1.0.0", "   ").is_none());

        let r1 = check_update_with_override("1.0.0", "auto", "", Some("v1.2.3"));
        assert!(r1.has_update);
        assert_eq!(r1.current_version, "1.0.0");
        assert_eq!(r1.latest_version, "v1.2.3");
        assert_eq!(r1.source, "test-env");
        assert!(r1.error.is_empty());
        assert!(validate_download_url(&r1.download_url).is_ok());
        assert!(validate_external_url(&r1.release_page_url).is_ok());

        let r2 = check_update_with_override("1.0.0", "direct", "", Some("1.3.0"));
        assert!(r2.has_update);
        assert_eq!(r2.latest_version, "v1.3.0");
        assert_eq!(
            r2.download_url,
            "https://github.com/Claranceyy/XJBHouse/releases/download/v1.3.0/xjbhouse-windows-x64.zip"
        );
    }

    #[test]
    fn cleanup_helpers_remove_old_and_legacy_files_preserving_user_data() {
        let base = std::env::temp_dir().join(format!("xjb-maint-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("recordings")).unwrap();
        fs::create_dir_all(base.join("logs")).unwrap();
        fs::create_dir_all(base.join("lh-libs")).unwrap();

        // Stale .old-* and legacy binaries
        fs::write(base.join("xjbhouse.exe.old-12345"), b"old").unwrap();
        fs::write(base.join("lh-libs").join("foo.dll.old-999"), b"old").unwrap();
        for &legacy in LEGACY_BINARY_NAMES {
            fs::write(base.join(legacy), b"legacy").unwrap();
        }

        // User data that MUST be preserved
        fs::write(base.join("recordings").join("capture.bin"), b"rec").unwrap();
        fs::write(base.join("recordings").join("keep.old-not-touched"), b"rec2").unwrap();
        fs::write(base.join("logs").join("session.log"), b"log").unwrap();
        fs::write(base.join("space_calib.json"), b"{}").unwrap();

        assert_eq!(cleanup_stale_old_files(&base), 2);
        assert_eq!(
            cleanup_legacy_binaries_in_dir(&base),
            LEGACY_BINARY_NAMES.len()
        );

        assert!(!base.join("xjbhouse.exe.old-12345").exists());
        assert!(!base.join("lh-libs").join("foo.dll.old-999").exists());
        for &legacy in LEGACY_BINARY_NAMES {
            assert!(!base.join(legacy).exists());
        }
        assert!(base.join("recordings").join("capture.bin").is_file());
        assert!(base.join("recordings").join("keep.old-not-touched").is_file());
        assert!(base.join("logs").join("session.log").is_file());
        assert!(base.join("space_calib.json").is_file());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn start_menu_cleanup_removes_studio_lnk_and_legacy_folder() {
        let programs =
            std::env::temp_dir().join(format!("xjb-menu-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&programs);
        let xjb_dir = programs.join("XJBHouse");
        let legacy_dir = programs.join("openhouse");
        fs::create_dir_all(&xjb_dir).unwrap();
        fs::create_dir_all(&legacy_dir).unwrap();

        fs::write(legacy_dir.join("openhouse.lnk"), b"old").unwrap();
        fs::write(programs.join("XJBHouse Studio.lnk"), b"root-stale").unwrap();
        fs::write(xjb_dir.join("XJBHouse Studio.lnk"), b"studio-stale").unwrap();
        fs::write(xjb_dir.join("XJBHouse.lnk"), b"current").unwrap();

        cleanup_start_menu_shortcuts_in(&programs);

        assert!(!legacy_dir.exists());
        assert!(!programs.join("XJBHouse Studio.lnk").exists());
        assert!(!xjb_dir.join("XJBHouse Studio.lnk").exists());
        assert_eq!(fs::read(xjb_dir.join("XJBHouse.lnk")).unwrap(), b"current");

        let _ = fs::remove_dir_all(&programs);
    }

    #[test]
    fn sync_data_dir_self_heals_older_install_and_preserves_json_logs() {
        let root = std::env::temp_dir().join(format!("xjb-sync-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let exe_dir = root.join("portable");
        let data_dir = root.join("localappdata");
        let pkg_dir = data_dir.join("package");
        fs::create_dir_all(exe_dir.join("firmwares").join("dongle")).unwrap();
        fs::create_dir_all(exe_dir.join("apps")).unwrap();
        fs::create_dir_all(&pkg_dir).unwrap();
        fs::create_dir_all(data_dir.join("recordings")).unwrap();

        fs::write(exe_dir.join("xjbhouse.exe"), b"exe-v120").unwrap();
        fs::write(exe_dir.join("xjbhouse_bridge.dll"), b"dll-v120").unwrap();
        fs::write(exe_dir.join("driver_lighthouse.dll"), b"drv-v120").unwrap();
        fs::write(exe_dir.join("VERSION.txt"), b"1.2.0\n").unwrap();
        fs::write(exe_dir.join("BUILD.json"), b"{\"version\":\"1.2.0\"}\n").unwrap();
        fs::write(
            exe_dir.join("apps").join(BASESTATIONS_HELPER_NAME),
            b"bs-helper-v120",
        )
        .unwrap();
        fs::write(
            exe_dir.join("firmwares").join("dongle").join("fw.uf2"),
            b"uf2-v120",
        )
        .unwrap();

        fs::write(data_dir.join("xjbhouse.exe"), b"exe-v100").unwrap();
        fs::write(data_dir.join("xjbhouse_bridge.dll"), b"dll-v100").unwrap();
        fs::write(data_dir.join(BASESTATIONS_HELPER_NAME), b"bs-helper-v100").unwrap();
        fs::write(data_dir.join("VERSION.txt"), b"1.0.0\n").unwrap();
        fs::write(data_dir.join("openhouse-overlay.exe"), b"legacy").unwrap();
        fs::write(data_dir.join("user_prefs.json"), b"{\"keep\":true}").unwrap();
        fs::write(data_dir.join("recordings").join("r1.bin"), b"keep-rec").unwrap();
        fs::write(pkg_dir.join("xjbhouse.exe"), b"exe-v100").unwrap();
        fs::write(pkg_dir.join("VERSION.txt"), b"1.0.0\n").unwrap();

        assert!(sync_data_dir_if_stale(&exe_dir, &data_dir));
        assert_eq!(fs::read(data_dir.join("xjbhouse.exe")).unwrap(), b"exe-v120");
        assert_eq!(fs::read(pkg_dir.join("xjbhouse.exe")).unwrap(), b"exe-v120");
        assert_eq!(
            fs::read(data_dir.join(BASESTATIONS_HELPER_NAME)).unwrap(),
            b"bs-helper-v120"
        );
        assert_eq!(
            fs::read(data_dir.join("apps").join(BASESTATIONS_HELPER_NAME)).unwrap(),
            b"bs-helper-v120"
        );
        assert_eq!(
            fs::read(pkg_dir.join("apps").join(BASESTATIONS_HELPER_NAME)).unwrap(),
            b"bs-helper-v120"
        );
        assert_eq!(
            fs::read(data_dir.join("BUILD.json")).unwrap(),
            b"{\"version\":\"1.2.0\"}\n"
        );
        assert_eq!(
            fs::read(pkg_dir.join("BUILD.json")).unwrap(),
            b"{\"version\":\"1.2.0\"}\n"
        );
        assert_eq!(
            fs::read_to_string(data_dir.join("VERSION.txt")).unwrap().trim(),
            "1.2.0"
        );
        assert_eq!(
            fs::read_to_string(pkg_dir.join("VERSION.txt")).unwrap().trim(),
            "1.2.0"
        );
        assert_eq!(
            fs::read(data_dir.join("firmwares").join("dongle").join("fw.uf2")).unwrap(),
            b"uf2-v120"
        );
        assert!(!data_dir.join("openhouse-overlay.exe").exists());
        assert_eq!(
            fs::read_to_string(data_dir.join("user_prefs.json")).unwrap(),
            "{\"keep\":true}"
        );
        assert_eq!(
            fs::read(data_dir.join("recordings").join("r1.bin")).unwrap(),
            b"keep-rec"
        );

        // Second run is a no-op since versions now match
        assert!(!sync_data_dir_if_stale(&exe_dir, &data_dir));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn sync_data_dir_skips_when_maintenance_lock_is_held() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = std::env::temp_dir().join(format!("xjb-sync-lock-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let exe_dir = root.join("portable");
        let data_dir = root.join("localappdata");
        fs::create_dir_all(&exe_dir).unwrap();
        fs::create_dir_all(&data_dir).unwrap();

        fs::write(exe_dir.join("xjbhouse.exe"), b"exe-v135").unwrap();
        fs::write(exe_dir.join("xjbhouse_bridge.dll"), b"dll-v135").unwrap();
        fs::write(exe_dir.join("driver_lighthouse.dll"), b"drv-v135").unwrap();
        fs::write(exe_dir.join("VERSION.txt"), b"1.3.5\n").unwrap();

        fs::write(data_dir.join("xjbhouse.exe"), b"exe-v100").unwrap();
        fs::write(data_dir.join("VERSION.txt"), b"1.0.0\n").unwrap();

        // Simulate an active firmware flash holding a shared read lock on maintenance.lock.
        let lock_path = data_dir.join("maintenance.lock");
        fs::write(&lock_path, b"").unwrap();
        let active_flash = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&lock_path)
            .unwrap();

        assert!(!sync_data_dir_if_stale(&exe_dir, &data_dir));
        assert_eq!(fs::read(data_dir.join("xjbhouse.exe")).unwrap(), b"exe-v100");

        drop(active_flash);
        assert!(sync_data_dir_if_stale(&exe_dir, &data_dir));
        assert_eq!(fs::read(data_dir.join("xjbhouse.exe")).unwrap(), b"exe-v135");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_data_dir_when_running_from_data_dir_heals_package_and_basestations_helper() {
        let root = std::env::temp_dir().join(format!("xjb-self-sync-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let data_dir = root.join("localappdata");
        let pkg_dir = data_dir.join("package");
        fs::create_dir_all(data_dir.join("apps")).unwrap();
        fs::create_dir_all(data_dir.join("firmwares").join("dongle")).unwrap();
        fs::create_dir_all(&pkg_dir).unwrap();

        fs::write(data_dir.join("xjbhouse.exe"), b"exe-v130").unwrap();
        fs::write(data_dir.join("xjbhouse_bridge.dll"), b"dll-v130").unwrap();
        fs::write(data_dir.join("driver_lighthouse.dll"), b"drv-v130").unwrap();
        fs::write(data_dir.join("VERSION.txt"), b"1.3.0\n").unwrap();
        fs::write(
            data_dir.join("apps").join(BASESTATIONS_HELPER_NAME),
            b"bs-helper-v130",
        )
        .unwrap();
        fs::write(
            data_dir.join("firmwares").join("dongle").join("fw.zip"),
            b"fw-v130",
        )
        .unwrap();

        // Simulate older package backup and missing root openhouse-basestations.exe after Start Menu OTA
        fs::write(pkg_dir.join("xjbhouse.exe"), b"exe-v120").unwrap();
        fs::write(pkg_dir.join("driver_lighthouse.dll"), b"drv-v120").unwrap();
        fs::write(pkg_dir.join("VERSION.txt"), b"1.2.0\n").unwrap();

        assert!(sync_data_dir_if_stale(&data_dir, &data_dir));
        assert_eq!(
            fs::read(data_dir.join(BASESTATIONS_HELPER_NAME)).unwrap(),
            b"bs-helper-v130"
        );
        assert_eq!(fs::read(pkg_dir.join("xjbhouse.exe")).unwrap(), b"exe-v130");
        assert_eq!(
            fs::read(pkg_dir.join("driver_lighthouse.dll")).unwrap(),
            b"drv-v130"
        );
        assert_eq!(
            fs::read(pkg_dir.join("apps").join(BASESTATIONS_HELPER_NAME)).unwrap(),
            b"bs-helper-v130"
        );
        assert_eq!(
            fs::read_to_string(pkg_dir.join("VERSION.txt")).unwrap().trim(),
            "1.3.0"
        );

        // Second run is a no-op since both root helper and package backup are now current
        assert!(!sync_data_dir_if_stale(&data_dir, &data_dir));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn apply_update_ps1_parses_cleanly_in_windows_powershell() {
        assert!(APPLY_UPDATE_PS1.contains("--post-ota"));
        assert!(APPLY_UPDATE_PS1.contains("Local\\XJBHouseVrOverlayStop"));
        assert!(APPLY_UPDATE_PS1.contains("liblh session started"));
        assert!(APPLY_UPDATE_PS1.contains("XJBHouse Studio.lnk"));
        assert!(APPLY_UPDATE_PS1.contains("Copy-FileWithFallback"));
        assert!(APPLY_UPDATE_PS1.contains("openhouse-basestations.exe"));

        let tmp = std::env::temp_dir().join(format!("xjb-ps1-ast-{}.ps1", std::process::id()));
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(APPLY_UPDATE_PS1.as_bytes());
        fs::write(&tmp, bytes).unwrap();

        let check_cmd = format!(
            "$tokens = $null; $errs = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('{}', [ref]$tokens, [ref]$errs); if ($errs.Count -gt 0) {{ $errs | ForEach-Object {{ Write-Error $_.ToString() }}; exit 1 }}",
            tmp.to_string_lossy().replace('\'', "''")
        );
        let out = new_hidden_command(&powershell_executable())
            .args(["-NoProfile", "-NonInteractive", "-Command", &check_cmd])
            .output()
            .expect("invoke powershell parser");
        let _ = fs::remove_file(&tmp);
        assert!(
            out.status.success(),
            "APPLY_UPDATE_PS1 syntax error: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
