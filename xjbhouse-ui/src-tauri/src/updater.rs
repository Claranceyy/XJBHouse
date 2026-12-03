use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub const REPO: &str = "Claranceyy/openhouse-CN";
pub const API_LATEST: &str = "https://api.github.com/repos/Claranceyy/openhouse-CN/releases/latest";
pub const ATOM_RELEASES: &str = "https://github.com/Claranceyy/openhouse-CN/releases.atom";
pub const DOWNLOAD_PREFIX: &str = "https://github.com/Claranceyy/openhouse-CN/releases/download/";
pub const RELEASE_PAGE: &str = "https://github.com/Claranceyy/openhouse-CN/releases/latest";
pub const RELEASE_TAG_PREFIX: &str = "https://github.com/Claranceyy/openhouse-CN/releases/tag/";
pub const REPO_WEB_PREFIX: &str = "https://github.com/Claranceyy/openhouse-CN";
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
    if parts.len() != 2 || !is_safe_tag(parts[0]) || parts[1].is_empty() {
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
        let p = system32_tool("curl.exe");
        if p.is_file() {
            return p;
        }
        PathBuf::from("curl.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from("curl")
    }
}

fn tar_executable() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let p = system32_tool("tar.exe");
        if p.is_file() {
            return p;
        }
        PathBuf::from("tar.exe")
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from("tar")
    }
}

#[cfg(target_os = "windows")]
fn powershell_executable() -> PathBuf {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let p = PathBuf::from(root)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    if p.is_file() {
        p
    } else {
        PathBuf::from("powershell.exe")
    }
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
            "-sSL",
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
    if has_required_payload_files(unpacked_dir) {
        return Ok(unpacked_dir.to_path_buf());
    }
    let entries = fs::read_dir(unpacked_dir)
        .map_err(|e| format!("无法读取解压目录: {}", e))?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() && has_required_payload_files(&p) {
            return Ok(p);
        }
    }
    Err(
        "更新包内容不完整：缺少必需核心文件 (xjbhouse.exe / xjbhouse_bridge.dll / driver_lighthouse.dll)"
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
            "-fsSL",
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

if ($ParentPid -gt 0) {
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        $proc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
        if (-not $proc) { break }
        Start-Sleep -Milliseconds 200
    }
    Start-Sleep -Milliseconds 400
}

function Copy-PayloadTree {
    param(
        [Parameter(Mandatory=$true)][string]$Src,
        [Parameter(Mandatory=$true)][string]$Dst
    )
    if (-not (Test-Path -LiteralPath $Dst)) {
        New-Item -ItemType Directory -Path $Dst -Force | Out-Null
    }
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
        $parent = Split-Path -Path $destPath -Parent
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        $copied = $false
        for ($attempt = 0; $attempt -lt 12; $attempt++) {
            try {
                Copy-Item -LiteralPath $item.FullName -Destination $destPath -Force
                $copied = $true
                break
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
        if (-not $copied) {
            throw "Failed to copy $($item.FullName) to $destPath"
        }
    }
}

function Normalize-PathKey {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return "" }
    return [System.IO.Path]::GetFullPath($PathValue).TrimEnd('\', '/').ToLowerInvariant()
}

Copy-PayloadTree -Src $PayloadDir -Dst $TargetDir

$targetKey = Normalize-PathKey $TargetDir
$dataKey = Normalize-PathKey $DataDir
if (-not [string]::IsNullOrWhiteSpace($dataKey) -and ($dataKey -ne $targetKey) -and (Test-Path -LiteralPath $DataDir)) {
    try {
        Copy-PayloadTree -Src $PayloadDir -Dst $DataDir
        $savedPkg = Join-Path $DataDir "package"
        if (Test-Path -LiteralPath $savedPkg) {
            Copy-PayloadTree -Src $PayloadDir -Dst $savedPkg
        }
    } catch {
        # Best-effort sync of LOCALAPPDATA copy; never block relaunching main app
    }
}

$exePath = Join-Path $TargetDir "xjbhouse.exe"
if (Test-Path -LiteralPath $exePath) {
    Start-Process -FilePath $exePath -WorkingDirectory $TargetDir | Out-Null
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

fn download_and_apply_inner(
    app: &AppHandle,
    validated_url: &str,
    channel: &str,
    custom_mirror: &str,
) -> Result<(), String> {
    emit_progress(app, "checking", 2.0, 0, 0, "正在准备本地更新暂存目录...");

    let data_dir = resolve_data_dir();
    let staging_dir = data_dir.join("ota-staging");
    let _ = fs::remove_dir_all(&staging_dir);
    fs::create_dir_all(&staging_dir).map_err(|e| format!("无法创建更新暂存目录: {}", e))?;

    let zip_path = staging_dir.join("update.zip");
    let unpacked_dir = staging_dir.join("unpacked");
    let candidates = build_download_candidates(validated_url, channel, custom_mirror);

    let mut downloaded_size = 0_u64;
    let mut last_err = String::new();
    let mut succeeded = false;
    for (label, url) in candidates {
        match curl_download_with_progress(app, &url, &zip_path, &label) {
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
    let tar_out = new_hidden_command(&tar_executable())
        .arg("-xf")
        .arg(&zip_path)
        .arg("-C")
        .arg(&unpacked_dir)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("无法调用 tar 解压更新包: {}", e))?;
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
        app.exit(0);
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = payload_root;
        Err("自动替换更新当前仅在 Windows 桌面端受支持".to_string())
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
            "html_url": "https://github.com/Claranceyy/openhouse-CN/releases/tag/v1.0.1",
            "draft": false,
            "assets": [
                {
                    "name": "xjbhouse-linux-x64.tar.gz",
                    "size": 1000,
                    "browser_download_url": "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/xjbhouse-linux-x64.tar.gz"
                },
                {
                    "name": "xjbhouse-windows-x64.zip",
                    "size": 24500000,
                    "browser_download_url": "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/xjbhouse-windows-x64.zip"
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
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/xjbhouse-windows-x64.zip"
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
  <id>tag:github.com,2008:https://github.com/Claranceyy/openhouse-CN/releases</id>
  <title>Release notes from openhouse-CN</title>
  <entry>
    <id>tag:github.com,2008:Repository/999999/v1.0.2</id>
    <updated>2026-12-03T12:30:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/Claranceyy/openhouse-CN/releases/tag/v1.0.2"/>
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
                    "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.2/xjbhouse-windows-x64.zip"
                );
                assert_eq!(
                    rel.release_page_url,
                    "https://github.com/Claranceyy/openhouse-CN/releases/tag/v1.0.2"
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
                    "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.3-cn1/xjbhouse-windows-x64.zip"
                );
            }
            other => panic!("expected Found from id, got {:?}", other),
        }

        // Empty releases feed
        let empty = r#"<feed xmlns="http://www.w3.org/2005/Atom">
  <id>tag:github.com,2008:https://github.com/Claranceyy/openhouse-CN/releases</id>
  <title>Release notes from openhouse-CN</title>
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
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/xjbhouse-windows-x64.zip"
        )
        .is_ok());

        // Reject arbitrary domains, wrong repo, non-zip, traversal, query injection
        assert!(validate_download_url("https://evil.com/xjbhouse-windows-x64.zip").is_err());
        assert!(validate_download_url(
            "https://github.com/OtherUser/openhouse-CN/releases/download/v1.0.1/xjbhouse-windows-x64.zip"
        )
        .is_err());
        assert!(validate_download_url(
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/xjbhouse.exe"
        )
        .is_err());
        assert!(validate_download_url(
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/../evil.zip"
        )
        .is_err());
        assert!(validate_download_url(
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/a.zip?x=1"
        )
        .is_err());

        assert!(validate_external_url("https://github.com/Claranceyy/openhouse-CN").is_ok());
        assert!(validate_external_url(
            "https://github.com/Claranceyy/openhouse-CN/releases/latest"
        )
        .is_ok());
        assert!(validate_external_url("https://github.com/Claranceyy/openhouse-CN-evil").is_err());
        assert!(validate_external_url("https://example.com").is_err());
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
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.0/xjbhouse-windows-x64.zip",
        );
        assert_eq!(
            wrapped,
            Some("https://gh-proxy.com/https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.0/xjbhouse-windows-x64.zip".to_string())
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
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/xjbhouse-windows-x64.zip",
            "auto",
            "",
        );
        assert_eq!(dl_auto.len(), 3);
        assert!(dl_auto[0].1.starts_with(DOWNLOAD_PREFIX));
        assert!(dl_auto[1].1.starts_with("https://gh-proxy.com/"));

        let dl_direct = build_download_candidates(
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.0.1/xjbhouse-windows-x64.zip",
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
    fn payload_root_verification_enforces_all_three_binaries() {
        let base = std::env::temp_dir().join(format!("xjb-ota-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let nested = base.join("xjbhouse-windows-x64");
        fs::create_dir_all(&nested).unwrap();

        // Missing files -> error
        fs::write(nested.join("xjbhouse.exe"), b"stub").unwrap();
        fs::write(nested.join("xjbhouse_bridge.dll"), b"stub").unwrap();
        assert!(find_verified_payload_root(&base).is_err());

        // All three present -> Ok(nested)
        fs::write(nested.join("driver_lighthouse.dll"), b"stub").unwrap();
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
            "https://github.com/Claranceyy/openhouse-CN/releases/download/v1.3.0/xjbhouse-windows-x64.zip"
        );
    }
}
