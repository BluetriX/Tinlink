//! Link previews, for users who turn them on. Browsers cannot read other
//! sites, so the server fetches the page and returns its title, description
//! and picture. It only connects to public addresses on ports 80 and 443,
//! follows at most three redirects and reads at most a few hundred KB.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::{Client, Url, redirect};
use serde::Serialize;
use uuid::Uuid;

const MAX_HTML_BYTES: usize = 512 * 1024;
const MAX_IMAGE_BYTES: usize = 512 * 1024;
const CACHE_TTL: Duration = Duration::from_secs(3600);
const CACHE_SIZE: usize = 1000;
/// Previews a user may request per minute (cached ones included).
const PER_MINUTE: u32 = 30;
const MAX_TEXT: usize = 300;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Preview {
    pub url: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub site_name: Option<String>,
    /// The page's picture as a data URL, so the browser loads nothing from
    /// the linked site.
    pub image: Option<String>,
}

pub struct LinkPreviews {
    client: Client,
    cache: Mutex<HashMap<String, (Instant, Option<Preview>)>>,
    budget: Mutex<HashMap<Uuid, (Instant, u32)>>,
}

impl Default for LinkPreviews {
    fn default() -> Self {
        Self::new()
    }
}

/// Whether an address is on the public internet. Everything else (loopback,
/// private networks, link-local, CGNAT, multicast, documentation ...) is
/// refused, so a preview cannot reach the server's own network.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_v4(v4);
            }
            let s = v6.segments();
            !(v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00 // unique local
                || (s[0] & 0xffc0) == 0xfe80 // link-local
                || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation
                || (s[0] == 0x0064 && s[1] == 0xff9b) // NAT64
                || s[0] == 0x2002 // 6to4
                || (s[0] == 0x2001 && s[1] == 0)) // Teredo
        }
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    !(ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || o[0] == 0
        || (o[0] == 100 && (o[1] & 0xc0) == 64) // CGNAT
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 198 && (o[1] & 0xfe) == 18) // benchmarking
        || o[0] >= 240)
}

/// Installs rustls' crypto provider; every HTTP client needs it, also the
/// one for LiveKit. ring builds without cmake or a C++ toolchain; it lacks
/// only the post-quantum key exchange, which public page metadata does not need.
pub fn install_crypto() {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Resolves names like the system does, but drops every non-public address.
struct PublicResolver;

impl Resolve for PublicResolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let host = name.as_str().to_owned();
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .filter(|a| is_public(a.ip()))
                .collect();
            if addrs.is_empty() {
                return Err(format!("{host} has no public address").into());
            }
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

/// Only http(s) on the default ports, and no address literals outside the
/// public internet (the resolver does not see those).
pub fn allowed_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") || url.port().is_some() {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.host() {
        Some(url::Host::Domain(d)) => !d.eq_ignore_ascii_case("localhost") && d.contains('.'),
        Some(url::Host::Ipv4(ip)) => is_public(IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => is_public(IpAddr::V6(ip)),
        None => false,
    }
}

impl LinkPreviews {
    pub fn new() -> Self {
        install_crypto();
        let client = Client::builder()
            .dns_resolver(Arc::new(PublicResolver))
            .redirect(redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 3 || !allowed_url(attempt.url()) {
                    attempt.stop()
                } else {
                    attempt.follow()
                }
            }))
            .timeout(Duration::from_secs(6))
            .connect_timeout(Duration::from_secs(3))
            .user_agent("Mozilla/5.0 (compatible; TinlinkPreview/1.0)")
            .build()
            .expect("HTTP client with rustls builds");
        Self {
            client,
            cache: Mutex::default(),
            budget: Mutex::default(),
        }
    }

    /// Counts a request against the user's budget; false when it is used up.
    pub fn allow(&self, user: Uuid) -> bool {
        let mut budget = self.budget.lock().unwrap();
        let now = Instant::now();
        budget.retain(|_, (start, _)| now.duration_since(*start) < Duration::from_secs(60));
        let entry = budget.entry(user).or_insert((now, 0));
        entry.1 += 1;
        entry.1 <= PER_MINUTE
    }

    /// The preview of a page, from the cache or freshly fetched. None when
    /// the page cannot be fetched or has nothing to show.
    pub async fn get(&self, url: &Url) -> Option<Preview> {
        let key = url.as_str().to_owned();
        if let Some((at, preview)) = self.cache.lock().unwrap().get(&key)
            && at.elapsed() < CACHE_TTL
        {
            return preview.clone();
        }
        let preview = self.fetch(url).await;
        let mut cache = self.cache.lock().unwrap();
        if cache.len() >= CACHE_SIZE {
            cache.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
            if cache.len() >= CACHE_SIZE {
                cache.clear();
            }
        }
        cache.insert(key, (Instant::now(), preview.clone()));
        preview
    }

    async fn fetch(&self, url: &Url) -> Option<Preview> {
        let res = self
            .client
            .get(url.clone())
            .header("accept", "text/html")
            .send()
            .await
            .ok()?;
        if !res.status().is_success() || !content_type_is(&res, "text/html") {
            return None;
        }
        let page_url = res.url().clone();
        let html = read_limited(res, MAX_HTML_BYTES).await?;
        let html = String::from_utf8_lossy(&html);
        let meta = parse_meta(&html);
        let title = meta
            .get("og:title")
            .or(meta.get("twitter:title"))
            .cloned()
            .or(meta.get("title").cloned());
        let description = meta
            .get("og:description")
            .or(meta.get("twitter:description"))
            .or(meta.get("description"))
            .cloned();
        if title.is_none() && description.is_none() {
            return None;
        }
        let image = match meta.get("og:image").or(meta.get("twitter:image")) {
            Some(src) => match page_url.join(src) {
                Ok(src) if allowed_url(&src) => self.fetch_image(&src).await,
                _ => None,
            },
            None => None,
        };
        Some(Preview {
            url: url.to_string(),
            title: title.map(|t| clip(&t)),
            description: description.map(|d| clip(&d)),
            site_name: meta.get("og:site_name").map(|s| clip(s)),
            image,
        })
    }

    async fn fetch_image(&self, url: &Url) -> Option<String> {
        let res = self.client.get(url.clone()).send().await.ok()?;
        if !res.status().is_success() {
            return None;
        }
        let bytes = read_limited(res, MAX_IMAGE_BYTES).await?;
        // The type comes from the bytes, never from the remote server.
        let content_type = crate::api::sniff_image(&bytes)?;
        Some(format!(
            "data:{content_type};base64,{}",
            STANDARD.encode(bytes)
        ))
    }
}

fn content_type_is(res: &reqwest::Response, wanted: &str) -> bool {
    res.headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().to_ascii_lowercase().starts_with(wanted))
}

/// Reads the body up to `max` bytes; None if it is larger (for images) or
/// fails. HTML is cut instead, since the head comes first.
async fn read_limited(mut res: reqwest::Response, max: usize) -> Option<Vec<u8>> {
    let html = content_type_is(&res, "text/html");
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        body.extend_from_slice(&chunk);
        if body.len() > max {
            if html {
                body.truncate(max);
                break;
            }
            return None;
        }
    }
    Some(body)
}

fn clip(text: &str) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() > MAX_TEXT {
        let cut: String = text.chars().take(MAX_TEXT - 1).collect();
        format!("{cut}…")
    } else {
        text
    }
}

/// `<meta property|name="..." content="...">` values (lower-case keys) and
/// the `<title>` under "title". A small scanner, not a full HTML parser:
/// enough for the head of ordinary pages.
pub fn parse_meta(html: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let lower = html.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(start) = lower[pos..].find("<meta").map(|i| pos + i) {
        let Some(end) = lower[start..].find('>').map(|i| start + i) else {
            break;
        };
        let attrs = parse_attrs(&html[start + 5..end]);
        let key = attrs.get("property").or(attrs.get("name"));
        if let (Some(key), Some(content)) = (key, attrs.get("content")) {
            out.entry(key.to_ascii_lowercase())
                .or_insert_with(|| decode_entities(content));
        }
        pos = end;
    }
    if let Some(start) = lower.find("<title")
        && let Some(open_end) = lower[start..].find('>').map(|i| start + i + 1)
        && let Some(close) = lower[open_end..].find("</title").map(|i| open_end + i)
    {
        let title = decode_entities(html[open_end..close].trim());
        if !title.is_empty() {
            out.insert("title".into(), title);
        }
    }
    out
}

fn parse_attrs(s: &str) -> HashMap<String, String> {
    let mut attrs = HashMap::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && (chars[i].is_whitespace() || chars[i] == '/') {
            i += 1;
        }
        let name_start = i;
        while i < chars.len() && !chars[i].is_whitespace() && chars[i] != '=' && chars[i] != '/' {
            i += 1;
        }
        let name: String = chars[name_start..i]
            .iter()
            .collect::<String>()
            .to_ascii_lowercase();
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        let mut value = String::new();
        if i < chars.len() && chars[i] == '=' {
            i += 1;
            while i < chars.len() && chars[i].is_whitespace() {
                i += 1;
            }
            if i < chars.len() && (chars[i] == '"' || chars[i] == '\'') {
                let quote = chars[i];
                i += 1;
                while i < chars.len() && chars[i] != quote {
                    value.push(chars[i]);
                    i += 1;
                }
                i += 1;
            } else {
                while i < chars.len() && !chars[i].is_whitespace() {
                    value.push(chars[i]);
                    i += 1;
                }
            }
        }
        if name.is_empty() {
            i += 1;
        } else {
            attrs.entry(name).or_insert(value);
        }
    }
    attrs
}

fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        let Some(semi) = rest[..rest.len().min(12)].find(';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let entity = &rest[1..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => entity[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match decoded {
            Some(c) => {
                out.push(c);
                rest = &rest[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_internal_addresses() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.30",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:192.168.1.1",
            "64:ff9b::a00:1",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["1.1.1.1", "93.184.216.34", "2606:4700::1111"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn checks_urls() {
        let ok = |u: &str| allowed_url(&Url::parse(u).unwrap());
        assert!(ok("https://example.org/page"));
        assert!(ok("http://example.org"));
        assert!(!ok("https://example.org:8443/"));
        assert!(!ok("ftp://example.org/"));
        assert!(!ok("http://localhost/"));
        assert!(!ok("http://intranet/"));
        assert!(!ok("http://192.168.1.30/"));
        assert!(!ok("http://[::1]/"));
        assert!(!ok("https://user:pw@example.org/"));
        assert!(ok("http://1.1.1.1/"));
    }

    #[test]
    fn reads_open_graph_tags() {
        let html = r#"<html><head><title> Plain &amp; simple </title>
            <meta property="og:title" content="Big &quot;news&quot;">
            <META name='description' content='A &#x27;page&#39; text'>
            <meta property=og:image content=/img.png />
            <meta charset="utf-8"></head>"#;
        let meta = parse_meta(html);
        assert_eq!(meta["og:title"], "Big \"news\"");
        assert_eq!(meta["description"], "A 'page' text");
        assert_eq!(meta["og:image"], "/img.png");
        assert_eq!(meta["title"], "Plain & simple");
        assert_eq!(clip(&"x".repeat(400)).chars().count(), MAX_TEXT);
    }
}
