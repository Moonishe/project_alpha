//! Voice transcoder: recordings and re-sent voices arrive in whatever
//! container produced them (webm/opus from the recorder, ogg/opus from
//! Telegram), while Telegram renders a voice note from exactly one format.
//! Everything is converted to OGG/Opus, 48 kHz mono, 32 kbit/s, plus the
//! 100-byte waveform the chat bubble draws. The pipeline streams packet to
//! frame to page over fixed-size buffers — decoded PCM is re-encoded on the
//! fly and never buffered, so a long note costs kilobytes, not megabytes.

use std::io::Cursor;

use ogg::PacketWriteEndInfo;
use symphonia::core::audio::{AudioBuffer, Signal};
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_OPUS};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, Packet};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

use crate::error::UiError;

/// Every logical stream needs a serial number; a fixed one is fine because
/// each conversion writes exactly one stream of its own.
const SERIAL: u32 = 0x4F_58_49_47; // "OXIG"
/// libopus documents 1275 bytes as the maximum size of one compressed packet;
/// the headroom above that absorbs any encoder version's overhead.
const MAX_PACKET_BYTES: usize = 4000;
/// Opus always operates at 48 kHz internally; every other rate is resampled
/// to or from it, so the pipeline has exactly one sample rate to reason about.
const RATE: u32 = 48_000;
/// 20 ms per frame — the frame length Telegram's streams are made of, and
/// the speech-codec sweet spot between latency and efficiency.
const FRAME: usize = (RATE / 50) as usize; // 960 samples
/// How many bars the waveform draws, whatever the note's length.
const WINDOWS: usize = 100;
/// Capacity for one 120 ms Opus packet and the resampler's scratch buffer.
/// Other decoders can grow their reusable mono buffer to fit a larger block.
const MAX_DECODED: usize = 5760;

/// Returns the MediaRecorder MIME types this binary has compiled decoders for.
/// On macOS `symphonia` includes `isomp4` + `aac` for WKWebView's MP4/AAC recordings;
/// Windows/Linux builds only bundle WebM/OGG/PCM/WAV decoders to keep binary size small.
pub fn supported_voice_mime_types() -> Vec<String> {
    #[allow(unused_mut)]
    let mut mimes = vec![
        "audio/webm;codecs=opus".to_owned(),
        "audio/webm".to_owned(),
        "audio/ogg;codecs=opus".to_owned(),
        "audio/ogg".to_owned(),
    ];
    #[cfg(target_os = "macos")]
    {
        mimes.push("audio/mp4;codecs=mp4a.40.2".to_owned());
        mimes.push("audio/mp4".to_owned());
    }
    mimes
}

/// The result of a successful conversion, ready for upload.
pub struct ConvertedVoice {
    pub ogg: Vec<u8>,
    /// Whole seconds — what `inputMediaUploadedDocument` expects.
    pub duration: u32,
    /// 100 bars in 0..=31 — the scale the bubble renders directly.
    pub waveform: Vec<u8>,
}

/// One decode step: takes a compressed packet, writes mono f32 samples at
/// the source rate into `out`, returns how many. Behind this signature the
/// opus and symphonia decode paths are interchangeable.
type DecodeFn = Box<dyn FnMut(&[u8], &mut Vec<f32>) -> Result<usize, String>>;

/// Distributes per-packet energies into exactly `WINDOWS` bars by OUTPUT SAMPLE
/// (time), not packet index: each entry is `(energy, samples_reached_encoder)`
/// and its energy is spread across the windows its sample span overlaps,
/// assuming energy is uniform across the packet. Variable-duration packets
/// (Opus allows 2.5–60 ms) therefore land in proportion to the time they cover,
/// and the total energy is preserved. Empty input gives zeros.
fn windows_from_samples(energies: &[(f64, u64)]) -> [f64; WINDOWS] {
    let mut windows = [0.0; WINDOWS];
    let total: u64 = energies.iter().map(|&(_, n)| n).sum();
    if total == 0 {
        return windows;
    }
    let mut start: u64 = 0;
    for &(energy, n) in energies {
        if n == 0 {
            continue;
        }
        let end = start + n;
        // Windows partition [0, total); only [w_lo..=w_hi] can overlap [start, end).
        let w_lo = ((start * WINDOWS as u64) / total).min((WINDOWS - 1) as u64) as usize;
        let w_hi = (((end - 1) * WINDOWS as u64) / total).min((WINDOWS - 1) as u64) as usize;
        for w in w_lo..=w_hi {
            let w_start = w as u64 * total / WINDOWS as u64;
            let w_end = (w as u64 + 1) * total / WINDOWS as u64;
            let lo = start.max(w_start);
            let hi = end.min(w_end);
            if hi > lo {
                windows[w] += energy * (hi - lo) as f64 / n as f64;
            }
        }
        start = end;
    }
    windows
}

/// Normalizes window energies into the 0..=31 bars the bubble draws, the
/// loudest window pinned to 31 so every note uses the full height. The
/// square root turns energy into amplitude, which is what a bar depicts. A
/// silent note maps to zeros — there is nothing to scale by.
fn peaks(energies: &[f64; WINDOWS]) -> Vec<u8> {
    let loudest = energies.iter().cloned().fold(0.0_f64, f64::max);
    energies
        .iter()
        .map(|&e| ((e / loudest).sqrt() * 31.0).round() as u8)
        .collect()
}

/// Writes the two header pages an OGG/Opus stream must open with: OpusHead
/// (channel count, pre-skip, the rate the source claims) and a minimal
/// OpusTags. Each header gets a page of its own, as the mapping requires.
fn write_stream_headers(
    writer: &mut ogg::PacketWriter<&mut Vec<u8>>,
    rate: u32,
    pre_skip: u32,
) -> Result<(), std::io::Error> {
    let mut head = Vec::with_capacity(19);
    head.extend_from_slice(b"OpusHead");
    head.push(1); // mapping version
    head.push(1); // mono
    head.extend_from_slice(&(pre_skip as u16).to_le_bytes());
    head.extend_from_slice(&rate.to_le_bytes());
    head.extend_from_slice(&0i16.to_le_bytes()); // output gain
    head.push(0); // channel mapping family: mono
    writer.write_packet(head, SERIAL, PacketWriteEndInfo::EndPage, 0)?;

    let mut tags = Vec::with_capacity(16);
    tags.extend_from_slice(b"OpusTags");
    tags.extend_from_slice(&0u32.to_le_bytes()); // empty vendor string
    tags.extend_from_slice(&0u32.to_le_bytes()); // no comments
    writer.write_packet(tags, SERIAL, PacketWriteEndInfo::EndPage, 0)
}

/// The streaming encoder side: fills 20 ms mono frames, encodes each as it
/// fills, and wraps it in an OGG page. Kept as a struct so the resampler and
/// the packet loop share one instance without threading six buffers around.
struct VoiceEncoder {
    encoder: opus::Encoder,
    pre_skip: u32,
    /// The 960-sample frame being filled.
    frame: [f32; FRAME],
    filled: usize,
    /// PCM frames encoded so far, including any padding added by finish().
    granule: u64,
    finished: bool,
    /// The last encoded frame, held back one packet so finish() can mark it
    /// EndStream instead of appending an extra silent frame (which added 20 ms
    /// to every note). `(packet bytes, granule)`.
    pending: Option<(Vec<u8>, u64)>,
}

impl VoiceEncoder {
    fn with_bitrate(bit_rate: i32) -> Result<Self, String> {
        let mut encoder =
            opus::Encoder::new(RATE, opus::Channels::Mono, opus::Application::Voip)
                .map_err(|e| e.to_string())?;
        encoder
            .set_bitrate(opus::Bitrate::Bits(bit_rate.clamp(16_000, 64_000)))
            .map_err(|e| e.to_string())?;
        let pre_skip = encoder.get_lookahead().map_err(|e| e.to_string())? as u32;
        Ok(Self { encoder, pre_skip, frame: [0.0; FRAME], filled: 0, granule: 0, finished: false, pending: None })
    }

    /// Feeds one mono sample; encodes a frame whenever one fills up.
    fn push(&mut self, sample: f32, writer: &mut ogg::PacketWriter<&mut Vec<u8>>) -> Result<(), String> {
        self.frame[self.filled] = sample;
        self.filled += 1;
        if self.filled == FRAME {
            self.flush(writer)?;
        }
        Ok(())
    }

    fn flush(&mut self, writer: &mut ogg::PacketWriter<&mut Vec<u8>>) -> Result<(), String> {
        if self.filled == 0 {
            return Ok(());
        }
        let mut packet = [0u8; MAX_PACKET_BYTES];
        let size = self
            .encoder
            .encode_float(&self.frame[..self.filled], &mut packet)
            .map_err(|e| e.to_string())?;
        self.granule += self.filled as u64;
        self.filled = 0;
        let granule = self.granule;
        // One-packet lookahead: write the PREVIOUS frame now and hold this one,
        // so finish() can mark the last frame EndStream without appending an
        // extra silent frame.
        if let Some((prev, prev_granule)) = self.pending.take() {
            writer
                .write_packet(prev, SERIAL, PacketWriteEndInfo::NormalPacket, prev_granule)
                .map_err(|e| e.to_string())?;
        }
        self.pending = Some((packet[..size].to_vec(), granule));
        Ok(())
    }

    /// Drain encoder delay, then trim frame-alignment padding at EOS.
    fn finish(&mut self, writer: &mut ogg::PacketWriter<&mut Vec<u8>>) -> Result<(), String> {
        if self.finished {
            return Ok(());
        }
        let audible = self.granule + self.filled as u64;
        if audible == 0 {
            return Err("audio contains no samples".into());
        }
        let eos = audible + u64::from(self.pre_skip);
        while self.granule < eos {
            self.frame[self.filled..].fill(0.0);
            self.filled = FRAME;
            self.flush(writer)?;
        }
        let (last, _) = self.pending.take().ok_or("missing final Opus packet")?;
        writer
            .write_packet(last, SERIAL, PacketWriteEndInfo::EndStream, eos)
            .map_err(|e| e.to_string())?;
        self.finished = true;
        Ok(())
    }
}

/// Linear resampler to 48 kHz that works across packet boundaries: `pos` is
/// the position in source samples (fractional) of the next output sample,
/// `prev` the last sample of the previous packet. Linear interpolation is all
/// the fidelity a re-encoded voice note needs, and it keeps the state to two
/// numbers.
struct Resampler {
    src_rate: u32,
    pos: f64,
    prev: f32,
}

impl Resampler {
    fn new(src_rate: u32) -> Self {
        Self { src_rate, pos: 0.0, prev: 0.0 }
    }

    /// Resamples `src` (one packet of mono samples at `src_rate`) into
    /// `dst`, feeding each output sample to `sink`.
    fn run<F: FnMut(f32) -> Result<(), String>>(
        &mut self,
        src: &[f32],
        dst: &mut [f32; MAX_DECODED],
        sink: &mut F,
    ) -> Result<(), String> {
        // A zero rate would make `step` zero and spin forever; an absurdly
        // low rate would multiply every input sample into tens of thousands of
        // output samples (CPU/memory amplification from a crafted header).
        // Reject anything outside the sane audio range instead.
        if self.src_rate == 0 || !(8000..=192_000).contains(&self.src_rate) {
            return Err("invalid source sample rate".into());
        }
        let step = f64::from(self.src_rate) / f64::from(RATE);
        let mut produced = 0;
        // `pos` walks the source; the pair (prev, src[i]) brackets it. The
        // loop stops when pos leaves the packet; the tail carries over.
        while self.pos < src.len() as f64 {
            let i = self.pos.floor() as usize;
            let frac = (self.pos - self.pos.floor()) as f32;
            let s = if i == 0 { self.prev } else { src[i - 1] };
            let s = if i < src.len() { s * (1.0 - frac) + src[i] * frac } else { s };
            dst[produced] = s;
            produced += 1;
            // Upsampling multiplies the sample count (8 kHz → 48 kHz is 6×),
            // so one packet can produce far more than MAX_DECODED samples.
            // Flush whenever the buffer fills instead of assuming it always
            // fits — a low-rate packet would otherwise write past `dst`.
            if produced == dst.len() {
                for &sample in &dst[..produced] {
                    sink(sample)?;
                }
                produced = 0;
            }
            self.pos += step;
        }
        if let Some(&last) = src.last() {
            self.prev = last;
        }
        self.pos -= src.len() as f64;
        for &sample in &dst[..produced] {
            sink(sample)?;
        }
        Ok(())
    }
}

/// Streams one input, of any container symphonia probes, to the OGG/Opus
/// voice format. Returns `VOICE_CONVERT_FAILED` for anything it cannot
/// transcode; the UI maps that to a generic "voice unavailable".
pub fn convert_with_bitrate(input: Vec<u8>, bitrate_kbps: u16) -> Result<ConvertedVoice, UiError> {
    let bps = i32::from(bitrate_kbps.clamp(16, 64)) * 1000;
    convert_inner(input, bps).map_err(|message| UiError::new("VOICE_CONVERT_FAILED", message))
}

const MAX_VOICE_INPUT_BYTES: usize = 64 * 1024 * 1024;
const MAX_VOICE_OUTPUT_SAMPLES: u64 = (RATE as u64) * 3600;
const MAX_VOICE_MAX_PACKETS: usize = 250_000;
const MAX_VOICE_OUTPUT_BYTES: usize = 48 * 1024 * 1024;

fn convert_inner(input: Vec<u8>, bit_rate: i32) -> Result<ConvertedVoice, String> {
    if input.len() > MAX_VOICE_INPUT_BYTES {
        return Err(format!(
            "voice input exceeds {} MiB limit",
            MAX_VOICE_INPUT_BYTES / (1024 * 1024)
        ));
    }
    // Symphonia's stream type owns a 'static source. Taking the input by value
    // moves the caller's buffer straight into the cursor — no second copy.
    let input_len = input.len();
    let ogg_input = input.starts_with(b"OggS");
    let matroska_input = input.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]);
    let options = FormatOptions {
        enable_gapless: ogg_input,
        ..FormatOptions::default()
    };
    let mss = MediaSourceStream::new(Box::new(Cursor::new(input)), Default::default());
    let mut hint = Hint::new();
    // Recordings arrive as audio/webm; the mkv demuxer only probes in when
    // hinted (its EBML marker is shared by formats nobody would send).
    hint.mime_type("audio/webm");

    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &options, &MetadataOptions::default())
        .map_err(|e| format!("unrecognized audio format: {e}"))?;
    let mut format = probed.format;

    // default_track() is just the first track and may be video in a webm;
    // pick the first track that actually carries audio channels (V-2).
    let track = format
        .tracks()
        .iter()
        .find(|track| track.codec_params.channels.is_some())
        .or_else(|| format.default_track())
        .ok_or("the file has no audio track")?
        .clone();
    // libopus always decodes to 48 kHz regardless of the container's declared
    // rate; trusting a crafted WebM SamplingFrequency would play the note at
    // the wrong speed (V-1).
    let src_rate = if track.codec_params.codec == CODEC_TYPE_OPUS {
        RATE
    } else {
        track.codec_params.sample_rate.unwrap_or(RATE)
    };

    // The two decode paths share everything downstream: decode to mono f32
    // at the source rate, then resample (or pass) to 48 kHz.
    let params = &track.codec_params;
    let is_opus = params.codec == CODEC_TYPE_OPUS;
    // Matroska's n_frames is segment duration, not a decoded track-frame count.
    let declared_frames = params.n_frames.filter(|_| {
        !matroska_input && params.time_base.is_none_or(|tb| {
            u64::from(tb.numer) * u64::from(src_rate) == u64::from(tb.denom)
        })
    });
    // Prefer OpusHead: an Ogg reader can infer a different start delay when
    // the first audio page is also the trimmed final page.
    let mut input_skip = if is_opus {
        params.extra_data.as_deref()
            .and_then(|head| head.strip_prefix(b"OpusHead"))
            .and_then(|head| head.get(2..4))
            .map(|v| u32::from(u16::from_le_bytes([v[0], v[1]])))
            .or(params.delay)
            .unwrap_or(0)
    } else {
        0
    };
    let mut decoded_frames = 0u64;
    let mut decoded = vec![0.0f32; MAX_DECODED];
    let mut resampled = [0.0f32; MAX_DECODED];
    let mut encoder = VoiceEncoder::with_bitrate(bit_rate)?;
    let mut resampler = Resampler::new(src_rate);

    let mut ogg = Vec::with_capacity((input_len / 2).clamp(4096, 256 * 1024));
    let mut output_samples = 0u64;
    // One (energy, output-sample count) entry per decoded packet: the waveform
    // is distributed over the whole note by TIME at finalize, so its shape
    // tracks the audio even when packet durations vary.
    let mut packet_energies: Vec<(f64, u64)> = Vec::with_capacity(if is_opus {
        (input_len / 64).clamp(64, 4096)
    } else {
        256
    });
    let mut decode = if track.codec_params.codec == CODEC_TYPE_OPUS {
        // Symphonia 0.5 ships no Opus decoder, so its packets are handed to
        // libopus directly. A mono decoder downmixes stereo streams by
        // itself — libopus folds mid/side to the mid channel.
        let mut decoder =
            opus::Decoder::new(RATE, opus::Channels::Mono).map_err(|e| e.to_string())?;
        Box::new(move |packet: &[u8], out: &mut Vec<f32>| -> Result<usize, String> {
            let len = decoder.decode_float(packet, out, false).map_err(|e| e.to_string())?;
            Ok(len)
        }) as DecodeFn
    } else {
        // Every other codec goes through symphonia's own decoders, converted
        // to f32 and mixed down to mono plane-wise.
        let params = track.codec_params.clone();
        let mut sym_decoder = symphonia::default::get_codecs()
            .make(&params, &DecoderOptions::default())
            .map_err(|e| format!("unsupported codec: {e}"))?;
        let mut f32buf: Option<AudioBuffer<f32>> = None;
        Box::new(move |packet: &[u8], out: &mut Vec<f32>| -> Result<usize, String> {
            let buffer = sym_decoder
                .decode(&Packet::new_from_slice(0, 0, 0, packet))
                .map_err(|e| format!("decoding failed: {e}"))?;
            let frames = buffer.frames();
            if frames > out.len() {
                out.try_reserve(frames - out.len()).map_err(|e| e.to_string())?;
                out.resize(frames, 0.0);
            }
            // Reuse `f32buf` across packets when spec and capacity match.
            let converted = match &mut f32buf {
                Some(b) if b.spec() == buffer.spec() && b.capacity() >= frames => b,
                slot => slot.insert(buffer.make_equivalent()),
            };
            buffer.convert(converted);
            let channels = converted.spec().channels.count();
            if channels == 0 {
                return Err("audio packet has no channels".into());
            }
            if channels == 1 {
                out[..frames].copy_from_slice(converted.chan(0));
            } else {
                // Mix down to mono: average all channels per frame.
                for (i, o) in out.iter_mut().enumerate().take(frames) {
                    *o = (0..channels).map(|c| converted.chan(c)[i]).sum::<f32>()
                        / channels as f32;
                }
            }
            Ok(frames)
        }) as DecodeFn
    };

    // A SINGLE PacketWriter for headers + audio + EOS: PacketWriter::new
    // restarts the page sequence at 0, so recreating it per frame produced an
    // invalid OGG stream (repeating page sequences). One writer keeps the
    // sequence continuous; the block ends before `ogg` is moved out.
    {
        let mut writer = ogg::PacketWriter::new(&mut ogg);
        write_stream_headers(&mut writer, RATE, encoder.pre_skip)
            .map_err(|e| e.to_string())?;
        let mut packets_seen = 0usize;
        loop {
            let packet = match format.next_packet() {
                Ok(p) => p,
                // The demuxers signal a clean end the same way symphonia's
                // examples do: an UnexpectedEof from the underlying reader.
                Err(SymphoniaError::IoError(e))
                    if e.kind() == std::io::ErrorKind::UnexpectedEof =>
                {
                    if ogg_input && declared_frames.is_some_and(|n| decoded_frames < n) {
                        return Err(format!(
                            "truncated audio after {decoded_frames} decoded frames: {e}"
                        ));
                    }
                    break;
                }
                Err(e) => return Err(format!("reading the audio failed: {e}")),
            };

            // Bound total demuxed packets across ALL tracks before filtering so a
            // crafted container with millions of non-audio laced frames cannot burn CPU.
            packets_seen += 1;
            if packets_seen > MAX_VOICE_MAX_PACKETS {
                return Err("voice input exceeds maximum packet count".into());
            }

            // A container can carry several tracks (or video+audio). Only the
            // chosen audio track belongs in the voice note; foreign packets
            // would confuse the decoder (UC-5).
            if packet.track_id() != track.id {
                continue;
            }

            let len = decode(&packet.data, &mut decoded)?;
            let before = decoded_frames;
            decoded_frames += len as u64;
            let mono = if is_opus {
                let start = len.min(input_skip as usize);
                input_skip -= start as u32;
                let end = if ogg_input {
                    declared_frames.map_or_else(
                        || len.saturating_sub(packet.trim_end() as usize),
                        |n| n.saturating_sub(before).min(len as u64) as usize,
                    )
                } else {
                    len.saturating_sub(packet.trim_end() as usize)
                };
                &decoded[start.min(end)..end]
            } else {
                &decoded[..len]
            };

            if src_rate == RATE {
                let mut energy = 0.0f64;
                for &sample in mono {
                    energy += f64::from(sample) * f64::from(sample);
                    encoder.push(sample, &mut writer)?;
                }
                let n = mono.len() as u64;
                output_samples += n;
                packet_energies.push((energy, n));
            } else {
                let mut energy = 0.0f64;
                let mut n = 0u64;
                let mut sink = |sample: f32| {
                    energy += f64::from(sample) * f64::from(sample);
                    n += 1;
                    encoder.push(sample, &mut writer)
                };
                resampler.run(mono, &mut resampled, &mut sink)?;
                output_samples += n;
                packet_energies.push((energy, n));
            }
            if output_samples > MAX_VOICE_OUTPUT_SAMPLES
                || packet_energies.len() > MAX_VOICE_MAX_PACKETS
            {
                return Err("voice recording exceeds maximum 1 hour duration".into());
            }
        }
        encoder.finish(&mut writer)?;
    }

    if ogg.len() > MAX_VOICE_OUTPUT_BYTES {
        return Err(format!(
            "converted voice exceeds {} MiB limit",
            MAX_VOICE_OUTPUT_BYTES / (1024 * 1024)
        ));
    }

    // The waveform is drawn over the note as heard: energy spread by output
    // sample (time) across all 100 bars, whatever the packet durations.
    let waveform = peaks(&windows_from_samples(&packet_energies));
    // Duration counts the samples that reached the encoder (at RATE), not the
    // decoded input samples — a 44.1 kHz source resamples to a different count.
    let duration = (output_samples / u64::from(RATE)).max(1) as u32;

    Ok(ConvertedVoice { ogg, duration, waveform })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2 s of audio packed as OGG/Opus with the same `opus` + `ogg` crates
    /// the converter writes with: the probe must open a stream of exactly
    /// the shape a recording arrives in. `sample(n, i)` yields sample `i`
    /// of frame `n` (100 frames of 20 ms).
    const TEST_BIT_RATE: i32 = 32_000;

    fn generated_voice_with(sample: impl Fn(usize, usize) -> f32) -> Vec<u8> {
        const FRAMES: usize = 100; // 100 * 20 ms = 2 s

        let mut encoder =
            opus::Encoder::new(RATE, opus::Channels::Mono, opus::Application::Voip)
                .expect("opus encoder");
        encoder.set_bitrate(opus::Bitrate::Bits(TEST_BIT_RATE)).expect("bitrate");
        let pre_skip = encoder.get_lookahead().expect("lookahead") as u32;

        let mut stream = Vec::new();
        let mut writer = ogg::PacketWriter::new(&mut stream);
        write_stream_headers(&mut writer, RATE, pre_skip).expect("header pages");

        let mut frame = [0.0f32; FRAME];
        let mut packet = [0u8; MAX_PACKET_BYTES];
        let total_frames = FRAMES + usize::from(pre_skip > 0);
        for n in 0..total_frames {
            for (i, slot) in frame.iter_mut().enumerate() {
                *slot = if n < FRAMES { sample(n, i) } else { 0.0 };
            }
            let size = encoder.encode_float(&frame, &mut packet).expect("frame encodes");
            let granule = if n + 1 == total_frames {
                (FRAMES * FRAME) as u64 + pre_skip as u64
            } else {
                ((n + 1) * FRAME) as u64
            };
            let info = if n + 1 == total_frames {
                ogg::PacketWriteEndInfo::EndStream
            } else {
                ogg::PacketWriteEndInfo::NormalPacket
            };
            writer
                .write_packet(packet[..size].to_vec(), SERIAL, info, granule)
                .expect("packet writes");
        }
        stream
    }

    /// 2 s of a 440 Hz sine at constant amplitude.
    fn generated_voice() -> Vec<u8> {
        generated_voice_with(|n, i| {
            let t = (n * FRAME + i) as f32 / RATE as f32;
            0.5 * (std::f32::consts::TAU * 440.0 * t).sin()
        })
    }

    #[test]
    fn convert_waveform_spreads_over_the_whole_note() {
        // 1 s of silence then 1 s of tone: the loud half must fill the
        // second half of the bars. The first-packet-total bug piled every
        // sample after the first 20 ms into bar 99, leaving 99 zero bars.
        let stream = generated_voice_with(|n, i| {
            if n < 50 {
                0.0
            } else {
                let t = (n * FRAME + i) as f32 / RATE as f32;
                0.5 * (std::f32::consts::TAU * 440.0 * t).sin()
            }
        });
        let out = convert_with_bitrate(stream, 32).expect("converts the generated stream");
        assert_eq!(out.waveform.len(), 100);
        // The silent head stays silent (margin around the mid boundary for
        // codec delay/ringing).
        assert!(
            out.waveform[..40].iter().all(|&b| b == 0),
            "silent head leaked into the first bars: {:?}",
            out.waveform
        );
        // The loud tail fills the whole second half, not just bar 99.
        assert!(
            out.waveform[60..].iter().all(|&b| b > 0),
            "loud tail must fill bars 60..99, got {:?}",
            out.waveform
        );
        assert_eq!(out.waveform.iter().max(), Some(&31));
    }

    #[test]
    fn waveform_peaks_fit_100_bytes_0_to_31() {
        // 2 1/3 s of a sine in 20 ms packets: 112000 samples do not divide
        // into 100 windows evenly, so the remainder handling is exercised
        // too (the last packet is a partial one).
        let total = (RATE as usize) * 7 / 3;
        let mut energies = Vec::new();
        let mut start = 0;
        while start < total {
            let end = (start + FRAME).min(total);
            let mut energy = 0.0f64;
            for i in start..end {
                let t = i as f32 / RATE as f32;
                let s = 0.5 * (std::f32::consts::TAU * 440.0 * t).sin();
                energy += f64::from(s) * f64::from(s);
            }
            energies.push((energy, (end - start) as u64));
            start = end;
        }
        let peaks = peaks(&windows_from_samples(&energies));
        assert_eq!(peaks.len(), 100);
        assert!(peaks.iter().all(|&b| b <= 31));
        // The loudest window is scaled to the top of the range: zeros would
        // mean the normalization broke and the bubble would render empty.
        assert_eq!(peaks.iter().max(), Some(&31));
    }

    #[test]
    fn windows_from_samples_silent_head_loud_tail() {
        // 100 packets: first half silent, second half loud. The energy must
        // land in the LAST windows, with the boundary mid-array — not in
        // bar 99 alone (the first-packet-total bug).
        let mut energies = vec![(0.0, 960u64); 50];
        energies.extend(vec![(10.0, 960u64); 50]);
        let windows = windows_from_samples(&energies);
        assert_eq!(windows[0], 0.0);
        assert_eq!(windows[49], 0.0);
        assert!(windows[50] > 0.0);
        assert!(windows[99] > 0.0);
        // No energy is lost or duplicated by the distribution.
        let sum: f64 = windows.iter().sum();
        assert!((sum - 500.0).abs() < 1e-9);
    }

    #[test]
    fn windows_from_samples_uniform_energy_spreads_evenly() {
        // 300 equal packets → exactly 3 per window, all windows equal.
        let windows = windows_from_samples(&[(4.0, 960u64); 300]);
        assert!(windows.iter().all(|&e| (e - 12.0).abs() < 1e-9));
    }

    #[test]
    fn windows_from_samples_weights_by_time_not_packet_index() {
        // A short silent packet then a long loud one: by TIME the loud part
        // covers 90% of the note (windows 10..99), not just window 50 as the
        // old packet-index distribution did. This is the variable-duration
        // skew C17 fixes.
        let windows = windows_from_samples(&[(0.0, 100u64), (10.0, 900u64)]);
        assert!(windows[..10].iter().all(|&e| e == 0.0));
        assert!(windows[10..].iter().all(|&e| e > 0.0));
        let sum: f64 = windows.iter().sum();
        assert!((sum - 10.0).abs() < 1e-9);
    }

    #[test]
    fn windows_from_samples_single_packet_spreads_over_its_duration() {
        // One packet spanning the whole note spreads across all 100 windows by
        // time (the old packet-index piled it into window 0 alone).
        let windows = windows_from_samples(&[(7.0, 960u64)]);
        let sum: f64 = windows.iter().sum();
        assert!((sum - 7.0).abs() < 1e-9);
        assert!(windows.iter().all(|&e| e > 0.0));
    }

    #[test]
    fn windows_from_samples_empty_is_silent() {
        assert_eq!(windows_from_samples(&[]), [0.0; WINDOWS]);
    }

    #[test]
    fn convert_roundtrips_a_generated_stream() {
        let out = convert_with_bitrate(generated_voice(), 32).expect("converts the generated stream");
        assert_eq!(out.duration, 2);
        assert!(out.ogg.starts_with(b"OggS"), "output is not an OGG stream");
        assert_eq!(out.waveform.len(), 100);
    }

    #[test]
    fn convert_does_not_append_an_extra_silent_frame() {
        // 2 s exactly on a frame boundary: the last page granule must be the
        // real sample count + pre-skip, NOT inflated by an extra 20 ms silent
        // frame (the old finish() always appended one → granule 2.02 s).
        let out = convert_with_bitrate(generated_voice(), 32).expect("converts the generated stream");
        let mut reader = ogg::PacketReader::new(Cursor::new(out.ogg));
        let mut pre_skip = 0u64;
        let mut last_granule = 0u64;
        let mut index = 0usize;
        while let Some(packet) = reader.read_packet().expect("ogg reads") {
            // OpusHead is the first packet; pre-skip is its LE u16 at bytes 10..12.
            if index == 0 && packet.data.starts_with(b"OpusHead") {
                pre_skip = u16::from_le_bytes([packet.data[10], packet.data[11]]) as u64;
            }
            index += 1;
            if packet.last_in_stream() {
                last_granule = packet.absgp_page();
            }
        }
        // 100 frames of 960 samples = 96000; granule = 96000 + pre_skip.
        assert_eq!(last_granule, 96_000 + pre_skip);
    }

    #[test]
    fn resampler_upsamples_low_rate_without_overflow() {
        // 8 kHz → 48 kHz is 6×: a 1152-sample packet yields ~6912 output
        // samples, more than MAX_DECODED (5760). The old fixed-buffer write
        // panicked here; the streaming flush must feed every sample through.
        let mut resampler = Resampler::new(8_000);
        let src = vec![0.5f32; 1152];
        let mut dst = [0.0f32; MAX_DECODED];
        let mut count = 0usize;
        resampler
            .run(&src, &mut dst, &mut |_sample| {
                count += 1;
                Ok(())
            })
            .expect("low-rate upsampling must not overflow");
        assert!(
            (6900..=6925).contains(&count),
            "expected ~6912 resampled samples, got {count}"
        );
    }

    #[test]
    fn resampler_rejects_zero_source_rate() {
        let mut resampler = Resampler::new(0);
        let src = vec![0.1f32; 100];
        let mut dst = [0.0f32; MAX_DECODED];
        let err = resampler
            .run(&src, &mut dst, &mut |_| Ok(()))
            .expect_err("a zero source rate must be rejected, not spin");
        assert!(err.contains("sample rate"), "unexpected error: {err}");
    }

    #[test]
    fn resampler_rejects_absurd_source_rates() {
        for rate in [1, 7999, 192_001, u32::MAX] {
            let mut resampler = Resampler::new(rate);
            let src = vec![0.1f32; 10];
            let mut dst = [0.0f32; MAX_DECODED];
            assert!(
                resampler.run(&src, &mut dst, &mut |_| Ok(())).is_err(),
                "rate {rate} must be rejected, not amplified"
            );
        }
    }

    #[test]
    fn supported_voice_mime_types_match_compiled_decoders() {
        let mimes = super::supported_voice_mime_types();
        assert!(mimes.iter().any(|m| m.starts_with("audio/webm")));
        let has_mp4 = mimes.iter().any(|m| m.starts_with("audio/mp4"));
        assert_eq!(has_mp4, cfg!(target_os = "macos"));
    }

    #[test]
    fn convert_rejects_oversized_input_before_probing() {
        let oversized = vec![0u8; MAX_VOICE_INPUT_BYTES + 1];
        let err = match convert_with_bitrate(oversized, 32) {
            Ok(_) => panic!("oversized voice input must fail before probing"),
            Err(err) => err,
        };
        assert_eq!(err.code, "VOICE_CONVERT_FAILED");
        assert!(err.message.contains("limit"), "unexpected error: {}", err.message);
    }
}
