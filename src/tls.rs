//! TLS for MCP over HTTP, without a certificate authority, and to public
//! servers such as `ask_human`'s relay, with one. `tabdeputy serve`
//! makes a self-signed certificate once and keeps it in its data directory;
//! the user copies its fingerprint (SHA-256 of the certificate) along with the
//! token, and `tabdeputy remote` accepts only a certificate with that
//! fingerprint. So nobody on the network can read the token or stand in for
//! the device, whatever network both are on.

use std::{path::Path, sync::Arc};

use anyhow::{Context, Result, bail};
use rustls::{
    DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{CryptoProvider, WebPkiSupportedAlgorithms, ring},
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime},
};
use sha2::{Digest, Sha256};

use crate::{paths, update::hex};

/// The certificate and its private key, as DER, in the data directory.
const CERT_FILE: &str = "mcp-cert.der";
const KEY_FILE: &str = "mcp-key.der";
/// The certificate's fingerprint as text, for the Android app to show.
pub const FINGERPRINT_FILE: &str = "mcp-fingerprint";

#[expect(
    deprecated,
    reason = "ring lacks post-quantum key exchange, but aws-lc-rs needs CMake to cross-compile for Android and musl"
)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}

/// The fingerprint of a certificate: SHA-256 of its DER, in lower-case hex.
#[must_use]
pub fn fingerprint(cert: &[u8]) -> String {
    hex(&Sha256::digest(cert))
}

/// Reads a fingerprint as the user pasted it: hex, in either case, with or
/// without `:` or spaces between bytes.
///
/// # Errors
///
/// When it is not 32 bytes of hex.
pub fn parse_fingerprint(text: &str) -> Result<[u8; 32]> {
    let digits: Vec<u8> = text
        .bytes()
        .filter(|b| !matches!(b, b':' | b' ' | b'-'))
        .collect();
    let value = |d: u8| char::from(d).to_digit(16);
    if digits.len() != 64 || digits.iter().any(|d| value(*d).is_none()) {
        bail!(
            "the fingerprint should be 64 hex digits, as the tabdeputy app or `tabdeputy serve` shows it"
        );
    }
    let mut out = [0u8; 32];
    for (i, pair) in digits.chunks(2).enumerate() {
        let (Some(high), Some(low)) = (value(pair[0]), value(pair[1])) else {
            unreachable!("checked above");
        };
        out[i] = u8::try_from(high * 16 + low).expect("two hex digits fit a byte");
    }
    Ok(out)
}

/// The server's TLS setup and its certificate's fingerprint. Uses the
/// certificate saved in `dir`, or makes one when there is none or `new` asks.
///
/// # Errors
///
/// When the certificate cannot be made, read or saved.
pub fn server_config(dir: &Path, new: bool) -> Result<(Arc<rustls::ServerConfig>, String)> {
    paths::create_private_dir(dir)?;
    let (cert_file, key_file) = (dir.join(CERT_FILE), dir.join(KEY_FILE));
    let saved = if new {
        None
    } else {
        std::fs::read(&cert_file)
            .ok()
            .zip(std::fs::read(&key_file).ok())
    };
    let (cert, key) = if let Some(pair) = saved {
        pair
    } else {
        // The name is never checked: the fingerprint is what identifies it.
        let made = rcgen::generate_simple_self_signed(vec!["tabdeputy".to_owned()])
            .context("making a certificate for MCP over HTTPS")?;
        let (cert, key) = (made.cert.der().to_vec(), made.signing_key.serialize_der());
        // The key first, so a certificate is never saved without its key.
        paths::write_atomically(&key_file, &key)?;
        paths::write_atomically(&cert_file, &cert)?;
        (cert, key)
    };
    let fingerprint = fingerprint(&cert);
    paths::write_atomically(&dir.join(FINGERPRINT_FILE), fingerprint.as_bytes())?;
    let config = rustls::ServerConfig::builder_with_provider(provider())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .context("setting up TLS")?
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(cert)],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key)),
        )
        .with_context(|| format!("reading {CERT_FILE} and {KEY_FILE}"))?;
    Ok((Arc::new(config), fingerprint))
}

/// TLS to a public server, such as `ask_human`'s relay: its certificate must
/// chain to one of Mozilla's root certificates, as in a browser.
#[must_use]
pub fn public_client_config() -> rustls::ClientConfig {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .expect("the ring provider supports TLS 1.2 and 1.3")
        .with_root_certificates(roots)
        .with_no_client_auth()
}

/// The client's TLS setup: it trusts exactly the certificate whose
/// fingerprint is `pin`, and no certificate authority.
#[must_use]
pub fn client_config(pin: [u8; 32]) -> rustls::ClientConfig {
    let provider = provider();
    let verifier = Pinned {
        pin,
        algorithms: provider.signature_verification_algorithms,
    };
    rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .expect("the ring provider supports TLS 1.3")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth()
}

/// Accepts the one certificate the user copied, by its fingerprint. Its
/// signatures are still checked, so only the holder of its key passes.
#[derive(Debug)]
struct Pinned {
    pin: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if Sha256::digest(end_entity.as_ref()).as_slice() == self.pin {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::InvalidCertificate(
                rustls::CertificateError::ApplicationVerificationFailure,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("tabdeputy-tls-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn reads_fingerprints_as_pasted() {
        let hex = "00112233445566778899aabbccddeeff00112233445566778899AABBCCDDEEFF";
        let parsed = parse_fingerprint(hex).unwrap();
        assert_eq!(parsed[0], 0x00);
        assert_eq!(parsed[15], 0xff);
        let colons = hex
            .as_bytes()
            .chunks(2)
            .map(|p| std::str::from_utf8(p).unwrap())
            .collect::<Vec<_>>()
            .join(":");
        assert_eq!(parse_fingerprint(&colons).unwrap(), parsed);
        assert!(parse_fingerprint(&hex[2..]).is_err());
        assert!(parse_fingerprint(&format!("{}zz", &hex[2..])).is_err());
    }

    #[test]
    fn keeps_its_certificate_until_asked_for_a_new_one() {
        let dir = temp_dir("keep");
        let (_, first) = server_config(&dir, false).unwrap();
        let (_, again) = server_config(&dir, false).unwrap();
        assert_eq!(first, again);
        assert_eq!(
            std::fs::read_to_string(dir.join(FINGERPRINT_FILE)).unwrap(),
            first
        );
        let (_, new) = server_config(&dir, true).unwrap();
        assert_ne!(first, new);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Connects with `pin` to a TLS server using the certificate in `dir`,
    /// and returns what the server echoed, or the client's error.
    async fn round_trip(dir: &Path, pin: [u8; 32]) -> Result<String> {
        let (server, _) = server_config(dir, false)?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            if let Ok(mut tls) = tokio_rustls::TlsAcceptor::from(server).accept(stream).await {
                let mut buf = [0u8; 5];
                if tls.read_exact(&mut buf).await.is_ok() {
                    let _ = tls.write_all(&buf).await;
                    let _ = tls.shutdown().await;
                }
            }
        });
        let stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
        let connector = tokio_rustls::TlsConnector::from(Arc::new(client_config(pin)));
        let mut tls = connector
            .connect(ServerName::try_from("127.0.0.1")?.to_owned(), stream)
            .await?;
        tls.write_all(b"hello").await?;
        let mut echoed = String::new();
        tls.read_to_string(&mut echoed).await?;
        Ok(echoed)
    }

    #[tokio::test]
    async fn trusts_only_the_pinned_certificate() {
        let dir = temp_dir("pin");
        let (_, fingerprint) = server_config(&dir, false).unwrap();
        let pin = parse_fingerprint(&fingerprint).unwrap();
        assert_eq!(round_trip(&dir, pin).await.unwrap(), "hello");

        let mut wrong = pin;
        wrong[0] ^= 1;
        let error = round_trip(&dir, wrong).await.unwrap_err();
        assert!(format!("{error:#}").contains("certificate"), "{error:#}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
