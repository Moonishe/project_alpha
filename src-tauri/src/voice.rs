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

/// Distributes per-packet energies (sum of squares of the mono samples that
/// reached the encoder, one entry per decoded packet) into exactly `WINDOWS`
/// bars by packet index: window `i` takes the packets
/// `[i*len/100, (i+1)*len/100)` — equal-time buckets, since packets are
/// ~20 ms each. Empty input gives zeros; fewer packets than windows leaves
/// some windows empty, and every packet lands in exactly one window.
fn windows_from_packets(energies: &[f64]) -> [f64; WINDOWS] {
    let mut windows = [0.0; WINDOWS];
    let len = energies.len();
    if len == 0 {
        return windows;
    }
    for (index, &energy) in energies.iter().enumerate() {
        let w = (index * WINDOWS / len).min(WINDOWS - 1);
        windows[w] += energy;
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
        // A zero rate would make `step` zero and spin forever; the demuxer
        // should never report one, but a corrupt header must not hang a
        // blocking thread.
        if self.src_rate == 0 {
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

    let mut output_samples = 0u64;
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

    // One energy entry per decoded packet (~20 ms each): the waveform is
    // distributed over the whole note by packet index at finalize, so its
    // shape never depends on when the first packet happened to arrive.
    let mut packet_energies: Vec<f64> = Vec::new();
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

        if src_rate == RATE {
            let mut energy = 0.0f64;
            for &sample in mono {
                energy += f64::from(sample) * f64::from(sample);
                encoder.push(sample, &mut ogg)?;
            }
            output_samples += mono.len() as u64;
            packet_energies.push(energy);
        } else {
            let mut energy = 0.0f64;
            let mut sink = |sample: f32| {
                energy += f64::from(sample) * f64::from(sample);
                output_samples += 1;
                encoder.push(sample, &mut ogg)
            };
            resampler.run(mono, &mut resampled, &mut sink)?;
            packet_energies.push(energy);
        }
    }
    encoder.finish(&mut ogg)?;

    // The waveform is drawn over the note as heard: equal-time buckets of
    // packets spread the energies across all 100 bars, whatever the length.
    let waveform = peaks(&windows_from_packets(&packet_energies));
    // Duration counts the samples that reached the encoder (at RATE), not the
    // decoded input samples — a 44.1 kHz source resamples to a different count.
    let duration = (output_samples.max(1) / RATE as u64) as u32;

    Ok(ConvertedVoice { ogg, duration, waveform })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2 s of audio packed as OGG/Opus with the same `opus` + `ogg` crates
    /// the converter writes with: the probe must open a stream of exactly
    /// the shape a recording arrives in. `sample(n, i)` yields sample `i`
    /// of frame `n` (100 frames of 20 ms).
    fn generated_voice_with(sample: impl Fn(usize, usize) -> f32) -> Vec<u8> {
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
            for (i, slot) in frame.iter_mut().enumerate() {
                *slot = sample(n, i);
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
        let out = convert(&stream).expect("converts the generated stream");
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
            energies.push(energy);
            start = end;
        }
        let peaks = peaks(&windows_from_packets(&energies));
        assert_eq!(peaks.len(), 100);
        assert!(peaks.iter().all(|&b| b <= 31));
        // The loudest window is scaled to the top of the range: zeros would
        // mean the normalization broke and the bubble would render empty.
        assert_eq!(peaks.iter().max(), Some(&31));
    }

    #[test]
    fn windows_from_packets_silent_head_loud_tail() {
        // 100 packets: first half silent, second half loud. The energy must
        // land in the LAST windows, with the boundary mid-array — not in
        // bar 99 alone (the first-packet-total bug).
        let mut energies = vec![0.0; 50];
        energies.extend(vec![10.0; 50]);
        let windows = windows_from_packets(&energies);
        assert_eq!(windows[0], 0.0);
        assert_eq!(windows[49], 0.0);
        assert!(windows[50] > 0.0);
        assert!(windows[99] > 0.0);
        // No energy is lost or duplicated by the distribution.
        let sum: f64 = windows.iter().sum();
        assert!((sum - 500.0).abs() < 1e-9);
    }

    #[test]
    fn windows_from_packets_uniform_energy_spreads_evenly() {
        // 300 equal packets → exactly 3 per window, all windows equal.
        let windows = windows_from_packets(&[4.0; 300]);
        assert!(windows.iter().all(|&e| (e - 12.0).abs() < 1e-9));
    }

    #[test]
    fn windows_from_packets_single_packet_lands_in_first_window() {
        let windows = windows_from_packets(&[7.0]);
        assert_eq!(windows[0], 7.0);
        assert!(windows[1..].iter().all(|&e| e == 0.0));
    }

    #[test]
    fn windows_from_packets_empty_is_silent() {
        assert_eq!(windows_from_packets(&[]), [0.0; WINDOWS]);
    }

    #[test]
    fn convert_roundtrips_a_generated_stream() {
        let out = convert(&generated_voice()).expect("converts the generated stream");
        assert_eq!(out.duration, 2);
        assert!(out.ogg.starts_with(b"OggS"), "output is not an OGG stream");
        assert_eq!(out.waveform.len(), 100);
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
}
