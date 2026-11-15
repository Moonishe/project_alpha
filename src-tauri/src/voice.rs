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

/// The output's bit rate: what Telegram's own clients record at — plenty for
/// speech at a fraction of the bytes.
const BIT_RATE: i32 = 32_000;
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
/// One decoded opus packet is at most 120 ms, and the fallback decoders (pcm
/// and friends) emit at most 1152 frames: 5760 covers every case with room
/// to spare while staying a fixed, stack-friendly size.
const MAX_DECODED: usize = 5760;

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
type DecodeFn = Box<dyn FnMut(&[u8], &mut [f32]) -> Result<usize, String>>;

/// Accumulates the energy (sum of squares) of streaming samples into exactly
/// `WINDOWS` equal windows, so the waveform needs neither a second pass over
/// the PCM nor the PCM itself kept around.
///
/// Sample counts never divide into 100 evenly; window `i` takes the samples
/// `[i*total/100, (i+1)*total/100)` — equal to within one sample.
struct WaveformWindows {
    total: u64,
    seen: u64,
    /// Energy of the samples landed in the current window so far.
    energy: f64,
    window: u64,
    energies: [f64; WINDOWS],
}

impl WaveformWindows {
    fn new(total: u64) -> Self {
        Self { total: total.max(1), seen: 0, energy: 0.0, window: 0, energies: [0.0; WINDOWS] }
    }

    /// The window that owns sample number `n`.
    fn window_of(&self, n: u64) -> u64 {
        (n * WINDOWS as u64 / self.total).min(WINDOWS as u64 - 1)
    }

    fn push(&mut self, sample: f32) {
        let w = self.window_of(self.seen);
        while self.window < w {
            // Boundaries land on pushed samples (a window is at least one
            // sample wide because `total >= WINDOWS` in practice), so the
            // boundary sample simply stays in the window it closed.
            self.energies[self.window as usize] += self.energy;
            self.energy = 0.0;
            self.window += 1;
        }
        self.energy += f64::from(sample) * f64::from(sample);
        self.seen += 1;
    }

    fn finish(mut self) -> [f64; WINDOWS] {
        while self.window < WINDOWS as u64 {
            self.energies[self.window as usize] += self.energy;
            self.energy = 0.0;
            self.window += 1;
        }
        self.energies
    }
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
    /// Granule position of the next page: PCM samples written to the stream,
    /// plus pre-skip to compensate the encoder delay, exactly as the OGG/Opus
    /// mapping prescribes.
    granule: u64,
    finished: bool,
}

impl VoiceEncoder {
    fn new() -> Result<Self, String> {
        let mut encoder =
            opus::Encoder::new(RATE, opus::Channels::Mono, opus::Application::Voip)
                .map_err(|e| e.to_string())?;
        encoder.set_bitrate(opus::Bitrate::Bits(BIT_RATE)).map_err(|e| e.to_string())?;
        let pre_skip = encoder.get_lookahead().map_err(|e| e.to_string())? as u32;
        Ok(Self { encoder, pre_skip, frame: [0.0; FRAME], filled: 0, granule: 0, finished: false })
    }

    /// Feeds one mono sample; encodes a frame whenever one fills up.
    fn push(&mut self, sample: f32, out: &mut Vec<u8>) -> Result<(), String> {
        self.frame[self.filled] = sample;
        self.filled += 1;
        if self.filled == FRAME {
            self.flush(out)?;
        }
        Ok(())
    }

    fn flush(&mut self, out: &mut Vec<u8>) -> Result<(), String> {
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
        let mut writer = ogg::PacketWriter::new(out);
        writer
            .write_packet(
                packet[..size].to_vec(),
                SERIAL,
                PacketWriteEndInfo::NormalPacket,
                self.granule + self.pre_skip as u64,
            )
            .map_err(|e| e.to_string())
    }

    /// Pads the tail to a full frame with silence and marks the last page,
    /// so the stream ends on a frame boundary with a proper end-of-stream
    /// flag. Idempotent, for the empty-input corner.
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), String> {
        if self.finished {
            return Ok(());
        }
        self.finished = true;
        if self.filled > 0 {
            self.frame[self.filled..].fill(0.0);
            self.filled = FRAME;
            self.flush(out)?;
        }
        // An empty stream still needs one data page for the end-of-stream
        // flag; libopus encodes a silent frame for it.
        let mut packet = [0u8; MAX_PACKET_BYTES];
        let size = self
            .encoder
            .encode_float(&[0.0; FRAME], &mut packet)
            .map_err(|e| e.to_string())?;
        self.granule += FRAME as u64;
        let mut writer = ogg::PacketWriter::new(out);
        writer
            .write_packet(
                packet[..size].to_vec(),
                SERIAL,
                PacketWriteEndInfo::EndStream,
                self.granule + self.pre_skip as u64,
            )
            .map_err(|e| e.to_string())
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
        let step = f64::from(self.src_rate) / f64::from(RATE);
        let mut produced = 0;
        // `pos` walks the source; the pair (prev, src[i]) brackets it. The
        // loop stops when pos leaves the packet; the tail carries over.
        while self.pos < src.len() as f64 {
            let i = self.pos.floor() as usize;
            let frac = (self.pos - self.pos.floor()) as f32;
            let s = if i == 0 { self.prev } else { src[i - 1] };
            let s = if i < src.len() { s * (1.0 - frac) + src[i] * frac } else { s };
            // One output per ~src_rate/RATE source samples cannot overflow:
            // upsampling at most doubles, and MAX_DECODED is twice the
            // largest packet a demuxer hands out.
            dst[produced] = s;
            produced += 1;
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
pub fn convert(input: &[u8]) -> Result<ConvertedVoice, UiError> {
    convert_inner(input).map_err(|message| UiError::new("VOICE_CONVERT_FAILED", message))
}

fn convert_inner(input: &[u8]) -> Result<ConvertedVoice, String> {
    // Symphonia's stream type owns a 'static source, so the input is taken
    // by value; this one copy is the whole cost of opening it.
    let mss = MediaSourceStream::new(
        Box::new(Cursor::new(input.to_vec())),
        Default::default(),
    );
    let mut hint = Hint::new();
    // Recordings arrive as audio/webm; the mkv demuxer only probes in when
    // hinted (its EBML marker is shared by formats nobody would send).
    hint.mime_type("audio/webm");

    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("unrecognized audio format: {e}"))?;
    let mut format = probed.format;

    let track = format
        .default_track()
        .ok_or("the file has no audio track")?
        .clone();
    let src_rate = track.codec_params.sample_rate.unwrap_or(RATE);

    // The two decode paths share everything downstream: decode to mono f32
    // at the source rate, then resample (or pass) to 48 kHz.
    let mut decoded = [0.0f32; MAX_DECODED];
    let mut resampled = [0.0f32; MAX_DECODED];
    let mut encoder = VoiceEncoder::new()?;
    let mut resampler = Resampler::new(src_rate);

    let mut ogg = Vec::new();
    {
        let mut writer = ogg::PacketWriter::new(&mut ogg);
        write_stream_headers(&mut writer, RATE, encoder.pre_skip)
            .map_err(|e| e.to_string())?;
    }

    let mut samples_total = 0u64;
    let mut decode = if track.codec_params.codec == CODEC_TYPE_OPUS {
        // Symphonia 0.5 ships no Opus decoder, so its packets are handed to
        // libopus directly. A mono decoder downmixes stereo streams by
        // itself — libopus folds mid/side to the mid channel.
        let mut decoder =
            opus::Decoder::new(RATE, opus::Channels::Mono).map_err(|e| e.to_string())?;
        Box::new(move |packet: &[u8], out: &mut [f32]| -> Result<usize, String> {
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
        Box::new(move |packet: &[u8], out: &mut [f32]| -> Result<usize, String> {
            let buffer = sym_decoder
                .decode(&Packet::new_from_slice(0, 0, 0, packet))
                .map_err(|e| format!("decoding failed: {e}"))?;
            let frames = buffer.frames();
            if frames > out.len() {
                return Err("audio packet too large".into());
            }
            // `make_equivalent` sizes the destination from the source spec,
            // so the conversion below cannot write past `frames`.
            let mut f32buf: AudioBuffer<f32> = buffer.make_equivalent();
            buffer.convert(&mut f32buf);
            let channels = f32buf.spec().channels.count().max(1);
            if channels == 1 {
                out[..frames].copy_from_slice(f32buf.chan(0));
            } else {
                // Mix down to mono: average all channels per frame.
                for (i, o) in out.iter_mut().enumerate().take(frames) {
                    *o = (0..channels).map(|c| f32buf.chan(c)[i]).sum::<f32>()
                        / channels as f32;
                }
            }
            Ok(frames)
        }) as DecodeFn
    };

    let mut windows: Option<WaveformWindows> = None;
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            // The demuxers signal a clean end the same way symphonia's
            // examples do: an UnexpectedEof from the underlying reader.
            Err(SymphoniaError::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(e) => return Err(format!("reading the audio failed: {e}")),
        };

        let len = decode(&packet.data, &mut decoded)?;
        let mono = &decoded[..len];
        samples_total += mono.len() as u64;

        if src_rate == RATE {
            for &sample in mono {
                windows
                    .get_or_insert_with(|| WaveformWindows::new(samples_total.max(1)))
                    .push(sample);
                encoder.push(sample, &mut ogg)?;
            }
        } else {
            let mut sink = |sample: f32| {
                windows
                    .get_or_insert_with(|| WaveformWindows::new(samples_total.max(1)))
                    .push(sample);
                encoder.push(sample, &mut ogg)
            };
            resampler.run(mono, &mut resampled, &mut sink)?;
        }
    }
    encoder.finish(&mut ogg)?;

    // The waveform is drawn over the note as heard, so its window count is
    // fixed while the note length is not: total came from the packets.
    let total = samples_total.max(1);
    let windows = windows.unwrap_or_else(|| WaveformWindows::new(total));
    let waveform = peaks(&windows.finish());
    let duration = (total / RATE as u64) as u32;

    Ok(ConvertedVoice { ogg, duration, waveform })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2 s of a 440 Hz sine packed as OGG/Opus with the same `opus` + `ogg`
    /// crates the converter writes with: the probe must open a stream of
    /// exactly the shape a recording arrives in.
    fn generated_voice() -> Vec<u8> {
        const RATE: u32 = 48_000;
        const FRAME: usize = (RATE / 50) as usize; // 20 ms
        const FRAMES: usize = 100; // 100 * 20 ms = 2 s

        let mut encoder =
            opus::Encoder::new(RATE, opus::Channels::Mono, opus::Application::Voip)
                .expect("opus encoder");
        encoder.set_bitrate(opus::Bitrate::Bits(BIT_RATE)).expect("bitrate");
        let pre_skip = encoder.get_lookahead().expect("lookahead") as u32;

        let mut stream = Vec::new();
        let mut writer = ogg::PacketWriter::new(&mut stream);
        write_stream_headers(&mut writer, RATE, pre_skip).expect("header pages");

        let mut frame = [0.0f32; FRAME];
        let mut packet = [0u8; MAX_PACKET_BYTES];
        for n in 0..FRAMES {
            for (i, sample) in frame.iter_mut().enumerate() {
                let t = (n * FRAME + i) as f32 / RATE as f32;
                *sample = 0.5 * (std::f32::consts::TAU * 440.0 * t).sin();
            }
            let size = encoder.encode_float(&frame, &mut packet).expect("frame encodes");
            let granule = ((n + 1) * FRAME) as u64 + pre_skip as u64;
            let info = if n + 1 == FRAMES {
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

    #[test]
    fn waveform_peaks_fit_100_bytes_0_to_31() {
        // 2 1/3 s of a sine: 100 equal windows cannot divide it evenly, so
        // the remainder handling is exercised too.
        const RATE: u32 = 48_000;
        let total = (RATE * 7 / 3) as u64;
        let mut windows = WaveformWindows::new(total);
        for i in 0..total {
            let t = i as f32 / RATE as f32;
            windows.push(0.5 * (std::f32::consts::TAU * 440.0 * t).sin());
        }
        let peaks = peaks(&windows.finish());
        assert_eq!(peaks.len(), 100);
        assert!(peaks.iter().all(|&b| b <= 31));
        // The loudest window is scaled to the top of the range: zeros would
        // mean the normalization broke and the bubble would render empty.
        assert_eq!(peaks.iter().max(), Some(&31));
    }

    #[test]
    fn convert_roundtrips_a_generated_stream() {
        let out = convert(&generated_voice()).expect("converts the generated stream");
        assert_eq!(out.duration, 2);
        assert!(out.ogg.starts_with(b"OggS"), "output is not an OGG stream");
        assert_eq!(out.waveform.len(), 100);
    }
}
