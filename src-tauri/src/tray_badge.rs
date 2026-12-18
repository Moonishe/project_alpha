use std::time::{Duration, Instant};

pub const SIDE: usize = 32;
// 32 px artwork for each theme keeps tray startup decoder-free.
type IconPixels = [u8; SIDE * SIDE * 4];
const ALPHA_DARK: &IconPixels = include_bytes!("../icons/system/tray.rgba");
const ALPHA_LIGHT: &IconPixels = include_bytes!("../icons/system/tray-light.rgba");
const NOTHING_DARK: &IconPixels = include_bytes!("../icons/system/nothing.rgba");
const NOTHING_LIGHT: &IconPixels = include_bytes!("../icons/system/nothing-light.rgba");
const UPIXEL_DARK: &IconPixels = include_bytes!("../icons/system/upixel.rgba");
const UPIXEL_LIGHT: &IconPixels = include_bytes!("../icons/system/upixel-light.rgba");
const HELLAS_DARK: &IconPixels = include_bytes!("../icons/system/hellas.rgba");
const HELLAS_LIGHT: &IconPixels = include_bytes!("../icons/system/hellas-light.rgba");
const PULSE_COOLDOWN: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IconStyle {
    Alpha,
    Nothing,
    UPixel,
    Hellas,
}

impl IconStyle {
    pub fn name(self) -> &'static str {
        match self {
            Self::Alpha => "alpha",
            Self::Nothing => "nothing",
            Self::UPixel => "upixel",
            Self::Hellas => "hellas",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum IconTint {
    #[default]
    Adaptive,
    Accent,
    Mono,
}

impl IconTint {
    pub fn name(self) -> &'static str {
        match self {
            Self::Adaptive => "adaptive",
            Self::Accent => "accent",
            Self::Mono => "mono",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Appearance {
    accent: [u8; 3],
    pub light: bool,
    pub icon: IconStyle,
    pub tint: IconTint,
    gradient: Option<[[u8; 3]; 2]>,
}

impl Default for Appearance {
    fn default() -> Self {
        Self {
            accent: [232, 237, 247],
            light: false,
            icon: IconStyle::Alpha,
            tint: IconTint::Adaptive,
            gradient: None,
        }
    }
}

impl Appearance {
    pub fn parse(accent: &str, light: bool, icon: &str) -> Option<Self> {
        let accent = parse_rgb(accent)?;
        let icon = match icon {
            "alpha" | "gear" | "flight" | "monogram" => IconStyle::Alpha,
            "nothing" => IconStyle::Nothing,
            "upixel" => IconStyle::UPixel,
            "hellas" => IconStyle::Hellas,
            _ => return None,
        };
        Some(Self {
            accent,
            light,
            icon,
            tint: IconTint::Adaptive,
            gradient: None,
        })
    }

    pub fn with_tint(mut self, tint: Option<&str>, gradient: Option<&[String; 2]>) -> Option<Self> {
        self.tint = match tint {
            None | Some("adaptive") => IconTint::Adaptive,
            Some("accent") => IconTint::Accent,
            Some("mono") => IconTint::Mono,
            _ => return None,
        };
        if let Some([start, end]) = gradient {
            self.gradient = Some([parse_rgb(start)?, parse_rgb(end)?]);
        }
        Some(self)
    }

    pub fn hex(self) -> String {
        rgb_hex(self.accent)
    }

    pub fn gradient_hex(self) -> Option<[String; 2]> {
        self.gradient.map(|colors| colors.map(rgb_hex))
    }
}

fn parse_rgb(hex: &str) -> Option<[u8; 3]> {
    let hex = hex.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let [_, r, g, b] = u32::from_str_radix(hex, 16).ok()?.to_be_bytes();
    Some([r, g, b])
}

fn rgb_hex([r, g, b]: [u8; 3]) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PulseFrame {
    Idle,
    Rising,
    Bright,
    Fading,
}

#[derive(Clone, Copy)]
pub struct TrayStatus {
    pub unread: u32,
    pub frame: PulseFrame,
    pub appearance: Appearance,
    last_pulse: Option<Instant>,
}

impl TrayStatus {
    pub fn new(unread: u32) -> Self {
        Self {
            unread,
            frame: PulseFrame::Idle,
            appearance: Appearance::default(),
            last_pulse: None,
        }
    }

    pub fn set_unread(&mut self, unread: u32) -> bool {
        std::mem::replace(&mut self.unread, unread) != unread
    }

    pub fn begin_pulse(&mut self, now: Instant) -> bool {
        if self.frame != PulseFrame::Idle
            || self
                .last_pulse
                .is_some_and(|last| now.duration_since(last) < PULSE_COOLDOWN)
        {
            return false;
        }
        self.frame = PulseFrame::Rising;
        self.last_pulse = Some(now);
        true
    }

    pub fn stop_pulse(&mut self) -> bool {
        std::mem::replace(&mut self.frame, PulseFrame::Idle) != PulseFrame::Idle
    }

    pub fn advance_pulse(&mut self) -> bool {
        self.frame = match self.frame {
            PulseFrame::Idle => return false,
            PulseFrame::Rising => PulseFrame::Bright,
            PulseFrame::Bright => PulseFrame::Fading,
            PulseFrame::Fading => PulseFrame::Idle,
        };
        true
    }
}

fn badge_text(unread: u32) -> Option<String> {
    match unread {
        0 => None,
        1..=9 => Some(unread.to_string()),
        10..=90 if unread % 10 == 0 => Some(unread.to_string()),
        _ => Some(format!("{}+", (unread / 10).min(9) * 10)),
    }
}

pub fn tray_pixels(unread: u32, frame: PulseFrame, appearance: Appearance) -> Vec<u8> {
    let mut pixels = render_icon(appearance, frame);
    if let Some(text) = badge_text(unread) {
        draw_badge(&mut pixels, &text, false, frame, appearance);
    }
    pixels
}

pub fn overlay_pixels(unread: u32, appearance: Appearance) -> Option<Vec<u8>> {
    let text = badge_text(unread)?;
    let mut pixels = vec![0; SIDE * SIDE * 4];
    draw_badge(&mut pixels, &text, true, PulseFrame::Idle, appearance);
    Some(pixels)
}

pub fn window_pixels(appearance: Appearance) -> Vec<u8> {
    render_icon(appearance, PulseFrame::Idle)
}

fn mix(first: [u8; 3], second: [u8; 3], weight: u16) -> [u8; 3] {
    std::array::from_fn(|index| {
        ((u16::from(first[index]) * (100 - weight) + u16::from(second[index]) * weight) / 100) as u8
    })
}

fn render_icon(appearance: Appearance, frame: PulseFrame) -> Vec<u8> {
    let mut pixels = match (appearance.icon, appearance.light) {
        (IconStyle::Alpha, false) => ALPHA_DARK,
        (IconStyle::Alpha, true) => ALPHA_LIGHT,
        (IconStyle::Nothing, false) => NOTHING_DARK,
        (IconStyle::Nothing, true) => NOTHING_LIGHT,
        (IconStyle::UPixel, false) => UPIXEL_DARK,
        (IconStyle::UPixel, true) => UPIXEL_LIGHT,
        (IconStyle::Hellas, false) => HELLAS_DARK,
        (IconStyle::Hellas, true) => HELLAS_LIGHT,
    }
    .to_vec();
    if appearance.tint != IconTint::Mono {
        let [start, end] = appearance.gradient.unwrap_or([
            mix(appearance.accent, [255; 3], 46),
            appearance.accent,
        ]);
        let strength = if appearance.tint == IconTint::Accent { 72 } else { 42 };
        for (index, pixel) in pixels.chunks_exact_mut(4).enumerate() {
            if pixel[3] == 0 {
                continue;
            }
            let diagonal = index % SIDE + index / SIDE;
            let hue = mix(start, end, (diagonal * 100 / ((SIDE - 1) * 2)) as u16);
            let base = [pixel[0], pixel[1], pixel[2]];
            let light = |[r, g, b]: [u8; 3]| (r as i16 * 21 + g as i16 * 72 + b as i16 * 7) / 100;
            let delta = light(base) - light(hue);
            let colored = hue.map(|channel| (channel as i16 + delta).clamp(0, 255) as u8);
            pixel[..3].copy_from_slice(&mix(base, colored, strength));
        }
    }
    let (highlight, gleam_center): (u16, usize) = match frame {
        PulseFrame::Idle => (0, 0),
        PulseFrame::Rising => (10, 17),
        PulseFrame::Bright => (18, 30),
        PulseFrame::Fading => (8, 44),
    };
    if highlight != 0 {
        for (index, pixel) in pixels.chunks_exact_mut(4).enumerate() {
            if pixel[3] == 0 {
                continue;
            }
            // Sweep diagonally over the selected artwork while preserving its alpha.
            let diagonal = index % SIDE + index / SIDE;
            let distance = diagonal.abs_diff(gleam_center) as u16;
            let weight = highlight / 4 + (highlight * 3 / 4).saturating_sub(distance);
            let glass = [pixel[0], pixel[1], pixel[2]];
            pixel[..3].copy_from_slice(&mix(glass, [255; 3], weight));
        }
    }
    pixels
}

const COMPACT_GLYPHS: &[u8; 11 * 8 * 12] = include_bytes!("../icons/system/badge-compact.alpha");
const LARGE_GLYPHS: &[u8; 11 * 12 * 18] = include_bytes!("../icons/system/badge-large.alpha");

// Three-by-five cells retain UPixel's deliberately stepped shapes.
const PIXEL_GLYPHS: [[u8; 5]; 11] = [
    [0b111, 0b101, 0b101, 0b101, 0b111], // 0
    [0b010, 0b110, 0b010, 0b010, 0b111], // 1
    [0b111, 0b001, 0b111, 0b100, 0b111], // 2
    [0b111, 0b001, 0b111, 0b001, 0b111], // 3
    [0b101, 0b101, 0b111, 0b001, 0b001], // 4
    [0b111, 0b100, 0b111, 0b001, 0b111], // 5
    [0b111, 0b100, 0b111, 0b101, 0b111], // 6
    [0b111, 0b001, 0b010, 0b010, 0b010], // 7
    [0b111, 0b101, 0b111, 0b101, 0b111], // 8
    [0b111, 0b101, 0b111, 0b001, 0b111], // 9
    [0b000, 0b010, 0b111, 0b010, 0b000], // +
];

fn badge_fill(accent: [u8; 3], weight: u16) -> [u8; 3] {
    let gray = ((u16::from(accent[0]) + 2 * u16::from(accent[1]) + u16::from(accent[2])) / 4) as u8;
    let muted = mix([gray; 3], accent, 22);
    let mut color = mix([27, 32, 43], muted, weight);
    let luminance = |[r, g, b]: [u8; 3]| {
        let linear = |channel| {
            let srgb = f64::from(channel) / 255.0;
            if srgb <= 0.04045 {
                srgb / 12.92
            } else {
                ((srgb + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    };
    // Keep headroom for the softened edges when Windows shrinks the icon to 16 px.
    while luminance(color) > 1.05 / 7.0 - 0.05 {
        color = mix([0; 3], color, 95);
    }
    color
}

fn draw_badge(
    pixels: &mut [u8],
    text: &str,
    overlay: bool,
    frame: PulseFrame,
    appearance: Appearance,
) {
    let large = overlay && text.len() < 3;
    let scale = if large { 3 } else { 2 };
    let pixelated = appearance.icon == IconStyle::UPixel;
    let (glyph_width, glyph_height, advance, masks): (usize, usize, usize, &[u8]) = if pixelated {
        (3 * scale, 5 * scale, 4 * scale, &[])
    } else if large {
        (12, 18, 12, LARGE_GLYPHS)
    } else {
        (8, 12, 8, COMPACT_GLYPHS)
    };
    let padding = if overlay { 3 } else { 2 };
    let width = (text.len() - 1) * advance + glyph_width + 2 * padding;
    let height = glyph_height + 2 * padding;
    let (left, top) = if overlay {
        ((SIDE - width) / 2, (SIDE - height) / 2)
    } else {
        (SIDE - width, SIDE - height)
    };
    let weight = match frame {
        PulseFrame::Idle => 67,
        PulseFrame::Rising => 76,
        PulseFrame::Bright => 81,
        PulseFrame::Fading => 74,
    };
    let accent = if appearance.tint == IconTint::Mono {
        [232; 3]
    } else {
        appearance.gradient.map_or(appearance.accent, |colors| colors[1])
    };
    let fill = badge_fill(accent, weight);
    let edge = mix(fill, [224, 232, 245], 18);
    for y in 0..height {
        for x in 0..width {
            let outer = capsule_coverage(x, y, width, height, 0.0);
            let inner = capsule_coverage(x, y, width, height, 0.9);
            let fill_weight = if outer > 0.0 {
                (inner / outer * 100.0).round() as u16
            } else {
                0
            };
            blend_pixel(
                pixels,
                left + x,
                top + y,
                mix(edge, fill, fill_weight),
                coverage_byte(outer),
            );
        }
    }
    for (index, ch) in text.bytes().enumerate() {
        let glyph = if ch == b'+' {
            10
        } else {
            usize::from(ch - b'0')
        };
        for y in 0..glyph_height {
            for x in 0..glyph_width {
                let coverage = if pixelated {
                    let row = PIXEL_GLYPHS[glyph][y / scale];
                    u8::from(row & (0b100 >> (x / scale)) != 0) * 255
                } else {
                    masks[(glyph * glyph_height + y) * glyph_width + x]
                };
                blend_pixel(
                    pixels,
                    left + padding + index * advance + x,
                    top + padding + y,
                    [255; 3],
                    coverage,
                );
            }
        }
    }
}

fn capsule_coverage(x: usize, y: usize, width: usize, height: usize, inset: f32) -> f32 {
    let half_width = width as f32 / 2.0;
    let half_height = height as f32 / 2.0;
    let radius = half_width.min(half_height) - inset;
    let dx = ((x as f32 + 0.5 - half_width).abs() - (half_width - inset - radius)).max(0.0);
    let dy = ((y as f32 + 0.5 - half_height).abs() - (half_height - inset - radius)).max(0.0);
    (radius + 0.5 - dx.hypot(dy)).clamp(0.0, 1.0)
}

fn coverage_byte(coverage: f32) -> u8 {
    (coverage * 255.0).round() as u8
}

fn blend_pixel(pixels: &mut [u8], x: usize, y: usize, ink: [u8; 3], alpha: u8) {
    if alpha == 0 {
        return;
    }
    let start = (y * SIDE + x) * 4;
    let pixel = &mut pixels[start..start + 4];
    let foreground = u16::from(alpha);
    let background = (u16::from(pixel[3]) * (255 - foreground) + 127) / 255;
    let out_alpha = foreground + background;
    for channel in 0..3 {
        let intensity =
            u16::from(ink[channel]) * foreground + u16::from(pixel[channel]) * background;
        pixel[channel] = ((intensity + out_alpha / 2) / out_alpha) as u8;
    }
    pixel[3] = out_alpha as u8;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn white_badge_digits_keep_contrast_with_light_custom_accents() {
        for weight in [67, 74, 81] {
            let [r, g, b] = badge_fill([255; 3], weight);
            let linear = |channel: u8| {
                let srgb = f64::from(channel) / 255.0;
                if srgb <= 0.04045 {
                    srgb / 12.92
                } else {
                    ((srgb + 0.055) / 1.055).powf(2.4)
                }
            };
            let luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
            assert!(
                1.05 / (luminance + 0.05) >= 7.0,
                "badge is too light with an accent weight of {weight}"
            );
        }
    }

    #[test]
    fn badge_displays_exact_decades_and_groups_counts_between_them() {
        assert_eq!(badge_text(0), None);
        for decade in 1..=9 {
            let exact = (decade * 10).to_string();
            let above = format!("{exact}+");
            assert_eq!(badge_text(decade * 10).as_deref(), Some(exact.as_str()));
            for unread in (decade * 10 + 1)..=(decade * 10 + 9) {
                assert_eq!(badge_text(unread).as_deref(), Some(above.as_str()));
            }
        }
        for (count, expected) in [(1, "1"), (9, "9"), (100, "90+"), (u32::MAX, "90+")] {
            assert_eq!(badge_text(count).as_deref(), Some(expected));
        }
    }

    #[test]
    fn legacy_icon_ids_select_alpha() {
        let plain = Appearance::parse("#19a499", false, "alpha").unwrap();
        for old_name in ["gear", "flight", "monogram"] {
            let restored = Appearance::parse("#19a499", false, old_name).unwrap();
            assert_eq!(restored, plain);
            assert_eq!(window_pixels(restored), window_pixels(plain));
        }
    }

    #[test]
    fn appearance_tracks_theme_and_icon_variant_and_survives_reload() {
        let dark = Appearance::parse("#a78bfa", false, "gear").unwrap();
        let light = Appearance::parse("#a78bfa", true, "gear").unwrap();
        let custom = Appearance::parse("#f47296", false, "gear").unwrap();
        let nothing = Appearance::parse("#a78bfa", false, "nothing").unwrap();
        let upixel = Appearance::parse("#a78bfa", false, "upixel").unwrap();
        assert_ne!(window_pixels(dark), window_pixels(light));
        assert_ne!(window_pixels(dark), window_pixels(custom));
        assert_ne!(window_pixels(nothing), window_pixels(upixel));
        assert_ne!(window_pixels(dark), window_pixels(nothing));
        assert_ne!(overlay_pixels(7, dark), overlay_pixels(7, custom));
        assert_ne!(
            tray_pixels(7, PulseFrame::Bright, dark),
            tray_pixels(7, PulseFrame::Idle, dark)
        );
        assert_eq!(
            Appearance::parse(&custom.hex(), custom.light, custom.icon.name()),
            Some(custom)
        );
        assert!(Appearance::parse("#é42af", false, "gear").is_none());
        assert!(Appearance::parse("#a78bfa", false, "unknown").is_none());
        assert!(Appearance::parse("ff9900", false, "flight").is_none());
    }

    #[test]
    fn every_pack_selects_artwork_for_its_theme() {
        let tile_luma = |appearance| {
            let pixels = window_pixels(appearance);
            let offset = (8 * SIDE + 15) * 4;
            (u16::from(pixels[offset])
                + 2 * u16::from(pixels[offset + 1])
                + u16::from(pixels[offset + 2]))
                / 4
        };
        for pack in ["alpha", "nothing", "upixel", "hellas"] {
            let dark = Appearance::parse("#d1d7e3", false, pack).unwrap();
            let light = Appearance::parse("#475367", true, pack).unwrap();
            assert!(
                tile_luma(dark) < 110,
                "{pack}: dark tile should be graphite"
            );
            assert!(tile_luma(light) > 160, "{pack}: light tile should be pearl");
        }
    }

    #[test]
    fn pulse_coalesces_bursts_and_restores_the_latest_count() {
        let now = Instant::now();
        let mut status = TrayStatus::new(7);
        assert!(!status.set_unread(7));
        assert!(status.begin_pulse(now));
        assert!(!status.begin_pulse(now + Duration::from_millis(100)));
        assert!(status.set_unread(8));
        assert!(status.advance_pulse());
        assert!(status.advance_pulse());
        assert!(status.advance_pulse());
        assert!(!status.advance_pulse());
        assert_eq!(status.unread, 8);
        assert_eq!(status.frame, PulseFrame::Idle);
        assert!(!status.begin_pulse(now + PULSE_COOLDOWN - Duration::from_millis(1)));
        assert!(status.begin_pulse(now + PULSE_COOLDOWN));
        assert!(status.stop_pulse());
        assert!(!status.advance_pulse());
        assert!(!status.stop_pulse());
    }

    #[test]
    fn hellas_ramps_through_three_distinct_frames_before_resting() {
        for light in [false, true] {
            let mut status = TrayStatus::new(54);
            status.appearance = Appearance::parse("#e8edf7", light, "hellas").unwrap();
            let resting = tray_pixels(status.unread, PulseFrame::Idle, status.appearance);
            let mut previous = resting.clone();
            assert!(status.begin_pulse(Instant::now()));
            for frame in [PulseFrame::Rising, PulseFrame::Bright, PulseFrame::Fading] {
                assert_eq!(status.frame, frame);
                let drawn = tray_pixels(status.unread, frame, status.appearance);
                assert_ne!(drawn, previous);
                assert_ne!(drawn, resting);
                previous = drawn;
                assert!(status.advance_pulse());
            }
            assert_eq!(status.frame, PulseFrame::Idle);
            assert_eq!(
                tray_pixels(status.unread, status.frame, status.appearance),
                resting
            );
        }
    }

    #[test]
    fn custom_gradient_recolors_each_pack_and_keeps_alpha_and_mono() {
        let gradient = ["#ff2a80".to_owned(), "#1248ff".to_owned()];
        for pack in ["alpha", "nothing", "upixel", "hellas"] {
            for light in [false, true] {
                let base = Appearance::parse("#e8edf7", light, pack).unwrap();
                let mono = base.with_tint(Some("mono"), None).unwrap();
                let tinted = base.with_tint(Some("accent"), Some(&gradient)).unwrap();
                assert_eq!(tinted.gradient_hex(), Some(gradient.clone()));
                let colored = window_pixels(tinted);
                let plain = window_pixels(mono);
                assert_ne!(colored, plain);
                assert!(colored.chunks_exact(4).zip(plain.chunks_exact(4)).all(|(a, b)| a[3] == b[3]));
                assert_eq!(plain, window_pixels(base.with_tint(Some("mono"), Some(&gradient)).unwrap()));
            }
        }
    }

    #[test]
    fn render_preserves_the_plain_icon_and_adds_distinct_readable_badges() {
        let appearance = Appearance::default();
        let plain = window_pixels(appearance);
        assert_eq!(tray_pixels(0, PulseFrame::Idle, appearance), plain);
        assert!(overlay_pixels(0, appearance).is_none());
        assert_ne!(tray_pixels(0, PulseFrame::Bright, appearance), plain);
        let one = tray_pixels(1, PulseFrame::Idle, appearance);
        assert_ne!(one, plain);
        assert_ne!(one, tray_pixels(2, PulseFrame::Idle, appearance));
        assert_eq!(
            tray_pixels(100, PulseFrame::Idle, appearance),
            tray_pixels(999, PulseFrame::Idle, appearance)
        );
        assert_eq!(
            overlay_pixels(11, appearance),
            overlay_pixels(19, appearance)
        );
        assert_ne!(
            overlay_pixels(10, appearance),
            overlay_pixels(11, appearance)
        );
        let overlay = overlay_pixels(99, appearance).unwrap();
        assert_eq!(overlay.len(), SIDE * SIDE * 4);
        assert_eq!(
            overlay[3], 0,
            "the overlay is transparent outside its badge"
        );
        assert!(
            overlay
                .chunks_exact(4)
                .any(|pixel| pixel == [255, 255, 255, 255])
        );
    }

    #[test]
    fn default_numerals_blend_with_the_badge_interior() {
        let appearance = Appearance::default();
        let alpha = overlay_pixels(8, appearance).unwrap();
        let pixel = overlay_pixels(
            8,
            Appearance {
                icon: IconStyle::UPixel,
                ..appearance
            },
        )
        .unwrap();
        let fill = badge_fill(appearance.accent, 67);
        let interior_has_smoothed_ink = |pixels: &[u8]| {
            (10..22).any(|y| {
                (13..19).any(|x| {
                    let offset = (y * SIDE + x) * 4;
                    let color = &pixels[offset..offset + 4];
                    color[3] == 255 && fill[0] < color[0] && color[0] < 255
                })
            })
        };
        assert!(interior_has_smoothed_ink(&alpha));
        assert!(!interior_has_smoothed_ink(&pixel));
    }
}
