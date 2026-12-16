//! Framing shared by every hop: a 32-bit length in native byte order, then
//! that many bytes of UTF-8 JSON. Native messaging defines it for the
//! browser-to-host hop, and the host-to-server pipe reuses it so one reader
//! serves both.

use std::io;

use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Largest frame accepted from any peer. Native messaging allows 4 GiB toward
/// the host; nothing tabdeputy sends comes near this.
pub const MAX_FRAME: u32 = 64 * 1024 * 1024;

/// Largest frame the browser accepts from a native host.
pub const MAX_FRAME_TO_BROWSER: usize = 1024 * 1024;

/// Reads one frame. `Ok(None)` means the peer closed cleanly between frames.
///
/// # Errors
///
/// An I/O error, a frame over [`MAX_FRAME`], or a body that is not JSON.
pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<Value>> {
    let mut len = [0u8; 4];
    match reader.read_exact(&mut len).await {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_ne_bytes(len);
    if len > MAX_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame of {len} bytes is over the {MAX_FRAME} byte limit"),
        ));
    }
    let mut body = vec![0u8; len as usize];
    reader.read_exact(&mut body).await?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

/// Writes one frame and flushes it.
///
/// # Errors
///
/// An I/O error, or a message too large to frame.
pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, message: &Value) -> io::Result<()> {
    let body = serde_json::to_vec(message)?;
    let len = u32::try_from(body.len())
        .ok()
        .filter(|&len| len <= MAX_FRAME)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "message too large to send"))?;
    writer.write_all(&len.to_ne_bytes()).await?;
    writer.write_all(&body).await?;
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn round_trips_a_message() {
        let mut buf = Vec::new();
        write_frame(&mut buf, &json!({"type": "hello", "n": 1}))
            .await
            .unwrap();
        let mut reader = buf.as_slice();
        let read = read_frame(&mut reader).await.unwrap();
        assert_eq!(read, Some(json!({"type": "hello", "n": 1})));
        assert_eq!(read_frame(&mut reader).await.unwrap(), None);
    }

    #[tokio::test]
    async fn refuses_an_oversized_length() {
        let buf = (MAX_FRAME + 1).to_ne_bytes();
        let err = read_frame(&mut buf.as_slice()).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[tokio::test]
    async fn reports_a_truncated_body_as_an_error() {
        let mut buf = 10u32.to_ne_bytes().to_vec();
        buf.extend_from_slice(b"{}");
        assert!(read_frame(&mut buf.as_slice()).await.is_err());
    }
}
