//! X.509 证书与 SSL 解析器：解析 PEM / DER 格式证书，提取域名 (SANs)、颁发者、
//! 过期时间与倒计时、序列号与指纹等结构化元数据。

use serde::Serialize;
use sha1::Digest;
use std::time::{SystemTime, UNIX_EPOCH};
use x509_parser::certificate::X509Certificate;
use x509_parser::extensions::{GeneralName, ParsedExtension};
use x509_parser::pem::parse_x509_pem;

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CertificateInfo {
    pub subject_cn: String,
    pub subject_full: String,
    pub issuer_cn: String,
    pub issuer_full: String,
    pub not_before: String,
    pub not_after: String,
    pub not_after_timestamp: i64,
    pub days_remaining: i64,
    pub status: String,
    pub sans: Vec<String>,
    pub serial_number: String,
    pub signature_algorithm: String,
    pub public_key_info: String,
    pub sha256_fingerprint: String,
    pub sha1_fingerprint: String,
    pub is_self_signed: bool,
    pub is_ca: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CertParseResult {
    pub certificates: Vec<CertificateInfo>,
    pub raw_pem: String,
}

fn format_colon_hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

fn parse_single_cert(cert: &X509Certificate<'_>, der_bytes: &[u8]) -> CertificateInfo {
    // 1. Subject 与 Issuer 提取
    let subject_full = cert.subject().to_string();
    let subject_cn = cert
        .subject()
        .iter_common_name()
        .next()
        .and_then(|cn| cn.as_str().ok())
        .map(String::from)
        .unwrap_or_else(|| subject_full.clone());

    let issuer_full = cert.issuer().to_string();
    let issuer_cn = cert
        .issuer()
        .iter_common_name()
        .next()
        .and_then(|cn| cn.as_str().ok())
        .map(String::from)
        .unwrap_or_else(|| issuer_full.clone());

    let is_self_signed = cert.subject() == cert.issuer();

    // 2. 有效期与剩余天数计算
    let not_before = cert.validity().not_before.to_string();
    let not_after = cert.validity().not_after.to_string();
    let not_after_timestamp = cert.validity().not_after.timestamp();

    let now_ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let sec_remaining = not_after_timestamp - now_ts;
    let days_remaining = sec_remaining / 86400;

    let status = if sec_remaining < 0 {
        "expired".to_string()
    } else if days_remaining <= 30 {
        "expiring_soon".to_string()
    } else {
        "valid".to_string()
    };

    // 3. SANs (Subject Alternative Names)
    let mut sans = Vec::new();
    let mut is_ca = false;

    for ext in cert.iter_extensions() {
        match ext.parsed_extension() {
            ParsedExtension::SubjectAlternativeName(san) => {
                for name in &san.general_names {
                    match name {
                        GeneralName::DNSName(dns) => sans.push(dns.to_string()),
                        GeneralName::IPAddress(ip) => {
                            if let [a, b, c, d] = ip[..] {
                                sans.push(format!("{a}.{b}.{c}.{d}"));
                            } else {
                                sans.push(format_colon_hex(ip));
                            }
                        }
                        GeneralName::URI(uri) => sans.push(uri.to_string()),
                        GeneralName::RFC822Name(mail) => sans.push(mail.to_string()),
                        _ => {}
                    }
                }
            }
            ParsedExtension::BasicConstraints(bc) => {
                is_ca = bc.ca;
            }
            _ => {}
        }
    }

    // 4. 序列号
    let serial_number = format_colon_hex(cert.raw_serial());

    // 5. 签名与公钥算法信息
    let signature_algorithm = cert.signature_algorithm.algorithm.to_string();
    let pub_key = cert.public_key();
    let pub_alg = pub_key.algorithm.algorithm.to_string();
    let pub_bits = pub_key.raw.len() * 8;
    let public_key_info = format!("{pub_alg} (~{pub_bits} bits)");

    // 6. 指纹
    let sha256 = sha2::Sha256::digest(der_bytes);
    let sha256_fingerprint = format_colon_hex(&sha256);

    let sha1 = sha1::Sha1::digest(der_bytes);
    let sha1_fingerprint = format_colon_hex(&sha1);

    CertificateInfo {
        subject_cn,
        subject_full,
        issuer_cn,
        issuer_full,
        not_before,
        not_after,
        not_after_timestamp,
        days_remaining,
        status,
        sans,
        serial_number,
        signature_algorithm,
        public_key_info,
        sha256_fingerprint,
        sha1_fingerprint,
        is_self_signed,
        is_ca,
    }
}

/// 解析 X.509 证书内容（支持单证书、证书链、PEM 与裸 DER）
#[tauri::command]
pub fn parse_certificate(content: String) -> Result<CertParseResult, String> {
    let mut certificates = Vec::new();
    let input = content.trim();

    // 1. 尝试按 PEM 解析
    let mut remaining = input.as_bytes();
    while let Ok((rem, pem)) = parse_x509_pem(remaining) {
        if let Ok((_, cert)) = x509_parser::parse_x509_certificate(&pem.contents) {
            certificates.push(parse_single_cert(&cert, &pem.contents));
        }
        remaining = rem;
        if remaining.is_empty() {
            break;
        }
    }

    // 2. 如果 PEM 未解析出任何证书，尝试作为裸 DER 格式解析
    if certificates.is_empty()
        && let Ok((_, cert)) = x509_parser::parse_x509_certificate(input.as_bytes())
    {
        certificates.push(parse_single_cert(&cert, input.as_bytes()));
    }

    if certificates.is_empty() {
        return Err("无法识别为合法的 X.509 证书格式（支持 .crt / .pem / .cer / .key）".to_string());
    }

    Ok(CertParseResult {
        certificates,
        raw_pem: content,
    })
}

#[derive(Debug)]
struct NoCertVerifier;

impl rustls::client::danger::ServerCertVerifier for NoCertVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &rustls::pki_types::CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &rustls::pki_types::CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        rustls::crypto::aws_lc_rs::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn der_to_pem(der: &[u8]) -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let mut out = String::from("-----BEGIN CERTIFICATE-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        if let Ok(line) = std::str::from_utf8(chunk) {
            out.push_str(line);
            out.push('\n');
        }
    }
    out.push_str("-----END CERTIFICATE-----");
    out
}

/// 在线探测远程主机 TLS 证书链（跳过验证以便完整检视过期或自签证书）。
#[tauri::command]
pub async fn probe_remote_ssl_cert(
    host: String,
    port: Option<u16>,
) -> Result<CertParseResult, String> {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return Err("Host is empty".to_string());
    }
    // 支持直接输入 example.com:8443 或分别传 host + port
    let (clean_host, resolved_port) = if let Some((h, p_str)) = trimmed.rsplit_once(':')
        && !h.contains(':')
        && let Ok(p) = p_str.parse::<u16>()
    {
        (h.trim().to_string(), p)
    } else {
        (trimmed.to_string(), port.unwrap_or(443))
    };

    tokio::task::spawn_blocking(move || probe_remote_ssl_sync(&clean_host, resolved_port))
        .await
        .map_err(|e| format!("Failed to join SSL probe task: {e}"))?
}

fn probe_remote_ssl_sync(host: &str, port: u16) -> Result<CertParseResult, String> {
    use std::net::{TcpStream, ToSocketAddrs};
    use std::sync::Arc;
    use std::time::Duration;

    let addr = format!("{host}:{port}")
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed for '{host}:{port}': {e}"))?
        .next()
        .ok_or_else(|| format!("No address resolved for '{host}:{port}'"))?;

    let mut tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(8))
        .map_err(|e| format!("TCP connection failed to '{host}:{port}': {e}"))?;
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(8)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(8)));

    let config = rustls::ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(NoCertVerifier))
        .with_no_client_auth();

    let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|e| format!("Invalid server name '{host}': {e}"))?;

    let mut conn = rustls::ClientConnection::new(Arc::new(config), server_name)
        .map_err(|e| format!("Failed to initialize TLS session: {e}"))?;
    let _ = conn.complete_io(&mut tcp);

    let certs = conn
        .peer_certificates()
        .ok_or_else(|| format!("No peer certificates returned by '{host}:{port}'"))?;

    let mut certificates = Vec::new();
    let mut pem_parts = Vec::new();
    for der in certs {
        if let Ok((_, cert)) = x509_parser::parse_x509_certificate(der.as_ref()) {
            certificates.push(parse_single_cert(&cert, der.as_ref()));
            pem_parts.push(der_to_pem(der.as_ref()));
        }
    }

    if certificates.is_empty() {
        return Err("Peer returned certificates but none could be parsed".to_string());
    }

    Ok(CertParseResult {
        certificates,
        raw_pem: pem_parts.join("\n"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_invalid_cert() {
        let res = parse_certificate("not a cert".to_string());
        assert!(res.is_err());
    }
}
