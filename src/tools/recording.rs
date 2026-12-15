//! `record_gif`: frames of one tab, each a screenshot PNG taken after an
//! action while the recording is on, written out as an animated GIF.

use std::io::Cursor;

use anyhow::{Context, Result, bail};

use super::handle::TabHandle;

/// Most frames one recording keeps; later ones are counted, not kept.
pub const MAX_FRAMES: usize = 100;

/// A recording in progress. One per MCP session.
pub struct Recording {
    /// The tab being recorded.
    pub tab: TabHandle,
    /// How much each frame is shrunk, as `screenshot`'s `scale`.
    pub scale: f64,
    /// The frames, as the PNGs the extension sent.
    pub frames: Vec<Vec<u8>>,
    /// Frames left out because the recording was full.
    pub skipped: usize,
    /// Why frames couldn't be taken, in order.
    pub failures: Vec<String>,
}

impl Recording {
    /// A recording of `tab` starting with `first`.
    pub fn new(tab: TabHandle, scale: f64, first: Vec<u8>) -> Self {
        Self {
            tab,
            scale,
            frames: vec![first],
            skipped: 0,
            failures: Vec::new(),
        }
    }

    /// Adds a frame, unless it repeats the last one (an action that changed
    /// nothing) or the recording is full.
    pub fn add(&mut self, png: Vec<u8>) {
        if self.frames.last() == Some(&png) {
            return;
        }
        if self.frames.len() >= MAX_FRAMES {
            self.skipped += 1;
            return;
        }
        self.frames.push(png);
    }
}

/// The largest GIF returned in a result (over MCP over HTTP, where it can't
/// be saved): base64 makes it a third larger, and clients refuse images much
/// past 5 MB.
pub const INLINE_LIMIT: usize = 3 * 1024 * 1024;

/// A size in megabytes, for messages.
#[expect(clippy::cast_precision_loss, reason = "a size shown to one decimal")]
pub fn megabytes(bytes: usize) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

/// "1 frame", "6 frames".
pub fn frames(count: usize) -> String {
    if count == 1 {
        "1 frame".to_owned()
    } else {
        format!("{count} frames")
    }
}

/// A decoded frame.
struct Rgba {
    width: u32,
    height: u32,
    pixels: Vec<u8>,
}

/// The frames as a looping GIF, each shown for `delay_ms`. Every frame takes
/// the first one's size: a frame of another size (the window was resized) is
/// stretched to fit. Returns the GIF and its width and height.
///
/// # Errors
///
/// When there are no frames, a frame isn't a PNG, or the first frame is
/// larger than a GIF can be (65535 pixels a side).
pub fn encode(frames: &[Vec<u8>], delay_ms: f64) -> Result<(Vec<u8>, u16, u16)> {
    let Some(first) = frames.first() else {
        bail!("the recording has no frames");
    };
    let first = decode(first)?;
    let (Ok(width), Ok(height)) = (u16::try_from(first.width), u16::try_from(first.height)) else {
        bail!(
            "frames of {}x{} are too large for a GIF: use a smaller scale",
            first.width,
            first.height
        );
    };
    // GIF delays count hundredths of a second.
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "delay_ms is checked to be 20 to 60000"
    )]
    let delay = (delay_ms / 10.0).round() as u16;
    let mut out = Vec::new();
    {
        let mut encoder = gif::Encoder::new(&mut out, width, height, &[])?;
        encoder.set_repeat(gif::Repeat::Infinite)?;
        for (index, png) in frames.iter().enumerate() {
            let frame = if index == 0 {
                first.pixels.clone()
            } else {
                let frame = decode(png).with_context(|| format!("frame {index}"))?;
                fit(&frame, first.width, first.height)
            };
            let mut pixels = frame;
            // Speed 10 of 1 (best) to 30: NeuQuant's usual trade-off.
            let mut frame = gif::Frame::from_rgba_speed(width, height, &mut pixels, 10);
            frame.delay = delay;
            encoder.write_frame(&frame)?;
        }
    }
    Ok((out, width, height))
}

/// A PNG as 8-bit RGBA.
fn decode(png: &[u8]) -> Result<Rgba> {
    let mut decoder = png::Decoder::new(Cursor::new(png));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().context("reading the PNG")?;
    let size = reader
        .output_buffer_size()
        .context("the PNG is too large")?;
    let mut buffer = vec![0; size];
    let info = reader.next_frame(&mut buffer).context("decoding the PNG")?;
    buffer.truncate(info.buffer_size());
    let pixels = match info.color_type {
        png::ColorType::Rgba => buffer,
        png::ColorType::Rgb => buffer
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|&[r, g, b]| [r, g, b, 255])
            .collect(),
        png::ColorType::GrayscaleAlpha => buffer
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|&[g, a]| [g, g, g, a])
            .collect(),
        png::ColorType::Grayscale => buffer.iter().flat_map(|&g| [g, g, g, 255]).collect(),
        png::ColorType::Indexed => bail!("the PNG is still indexed after expanding"),
    };
    Ok(Rgba {
        width: info.width,
        height: info.height,
        pixels,
    })
}

/// `frame`'s pixels at `width` x `height`, nearest pixel: frames differ in
/// size only when the window changed size during the recording.
fn fit(frame: &Rgba, width: u32, height: u32) -> Vec<u8> {
    if frame.width == width && frame.height == height {
        return frame.pixels.clone();
    }
    let mut out = Vec::with_capacity((width * height * 4) as usize);
    for y in 0..height {
        let source_y = u64::from(y) * u64::from(frame.height) / u64::from(height);
        for x in 0..width {
            let source_x = u64::from(x) * u64::from(frame.width) / u64::from(width);
            #[expect(
                clippy::cast_possible_truncation,
                reason = "an index into a frame that is in memory"
            )]
            let at = ((source_y * u64::from(frame.width) + source_x) * 4) as usize;
            out.extend_from_slice(&frame.pixels[at..at + 4]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32, rgb: [u8; 3]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(png::ColorType::Rgb);
            let mut writer = encoder.write_header().unwrap();
            let pixels: Vec<u8> = (0..width * height).flat_map(|_| rgb).collect();
            writer.write_image_data(&pixels).unwrap();
        }
        out
    }

    fn tab() -> TabHandle {
        TabHandle {
            browser: 1,
            tab: 42,
        }
    }

    #[test]
    fn repeated_frames_are_dropped_and_the_recording_is_capped() {
        let mut recording = Recording::new(tab(), 0.5, png(2, 2, [0, 0, 0]));
        recording.add(png(2, 2, [0, 0, 0]));
        assert_eq!(recording.frames.len(), 1);
        for i in 0..MAX_FRAMES + 5 {
            #[expect(clippy::cast_possible_truncation, reason = "a small test count")]
            recording.add(png(2, 2, [(i % 256) as u8, 1, 2]));
        }
        assert_eq!(recording.frames.len(), MAX_FRAMES);
        assert_eq!(recording.skipped, 6);
    }

    #[test]
    fn frames_become_a_looping_gif_of_the_first_frames_size() {
        let frames = [png(4, 3, [255, 0, 0]), png(8, 6, [0, 0, 255])];
        let (gif, width, height) = encode(&frames, 500.0).unwrap();
        assert_eq!((width, height), (4, 3));

        let mut options = gif::DecodeOptions::new();
        options.set_color_output(gif::ColorOutput::RGBA);
        let mut decoder = options.read_info(Cursor::new(gif)).unwrap();
        let mut seen = Vec::new();
        while let Some(frame) = decoder.read_next_frame().unwrap() {
            assert_eq!((frame.width, frame.height, frame.delay), (4, 3, 50));
            seen.push(frame.buffer[..4].to_vec());
        }
        assert_eq!(seen, [vec![255, 0, 0, 255], vec![0, 0, 255, 255]]);
    }

    #[test]
    fn no_frames_and_non_pngs_are_refused() {
        assert!(encode(&[], 1000.0).is_err());
        assert!(encode(&[b"not a png".to_vec()], 1000.0).is_err());
    }
}
