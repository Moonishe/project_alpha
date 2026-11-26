use std::time::{Duration, Instant};

pub const SIDE: usize = 32;
// Raw RGBA export of icons/system/32x32.png keeps tray startup decoder-free.
const BRAND_PIXELS: &[u8; SIDE * SIDE * 4] = include_bytes!("../icons/system/tray.rgba");
const FLIGHT_PIXELS: &[u8; SIDE * SIDE * 4] = include_bytes!("../icons/system/flight.rgba");
const MONOGRAM_PIXELS: &[u8; SIDE * SIDE * 4] = include_bytes!("../icons/system/monogram.rgba");
const NOTHING_PIXELS: &[u8; SIDE * SIDE * 4] = include_bytes!("../icons/system/nothing.rgba");
const UPIXEL_PIXELS: &[u8; SIDE * SIDE * 4] = include_bytes!("../icons/system/upixel.rgba");
const PULSE_COOLDOWN: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IconStyle {
    Gear,
    Flight,
    Monogram,
    Nothing,
    UPixel,
}

impl IconStyle {
    pub fn name(self) -> &'static str {
        match self {
            Self::Gear => "gear",
            Self::Flight => "flight",
            Self::Monogram => "monogram",
            Self::Nothing => "nothing",
            Self::UPixel => "upixel",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Appearance {
    accent: [u8; 3],
    pub light: bool,
    pub icon: IconStyle,
}

impl Default for Appearance {
    fn default() -> Self {
        Self {
            accent: [94, 165, 232],
            light: false,
            icon: IconStyle::Gear,
        }
    }
}

impl Appearance {
    pub fn parse(accent: &str, light: bool, icon: &str) -> Option<Self> {
        let hex = accent.strip_prefix('#')?;
        if hex.len() != 6 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let packed = u32::from_str_radix(hex, 16).ok()?.to_be_bytes();
        let icon = match icon {
            "gear" => IconStyle::Gear,
            "flight" => IconStyle::Flight,
            "monogram" => IconStyle::Monogram,
            "nothing" => IconStyle::Nothing,
            "upixel" => IconStyle::UPixel,
            _ => return None,
        };
        Some(Self {
            accent: [packed[1], packed[2], packed[3]],
            light,
            icon,
        })
    }

    pub fn hex(self) -> String {
        let [r, g, b] = self.accent;
        format!("#{r:02x}{g:02x}{b:02x}")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PulseFrame {
    Idle,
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
        self.frame = PulseFrame::Bright;
        self.last_pulse = Some(now);
        true
    }

    pub fn advance_pulse(&mut self) -> bool {
        self.frame = match self.frame {
            PulseFrame::Idle => return false,
            PulseFrame::Bright => PulseFrame::Fading,
            PulseFrame::Fading => PulseFrame::Idle,
        };
        true
    }
}

fn badge_text(unread: u32) -> Option<String> {
    match unread {
        0 => None,
        1..=99 => Some(unread.to_string()),
        _ => Some("99+".to_owned()),
    }
}

pub fn tray_pixels(unread: u32, frame: PulseFrame, appearance: Appearance) -> Vec<u8> {
    let mut pixels = tinted_icon(appearance, frame);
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
    tinted_icon(appearance, PulseFrame::Idle)
}

fn mix(first: [u8; 3], second: [u8; 3], weight: u16) -> [u8; 3] {
    std::array::from_fn(|index| {
        ((u16::from(first[index]) * (100 - weight) + u16::from(second[index]) * weight) / 100) as u8
    })
}

fn tinted_icon(appearance: Appearance, frame: PulseFrame) -> Vec<u8> {
    let mut pixels = match appearance.icon {
        IconStyle::Gear => BRAND_PIXELS,
        IconStyle::Flight => FLIGHT_PIXELS,
        IconStyle::Monogram => MONOGRAM_PIXELS,
        IconStyle::Nothing => NOTHING_PIXELS,
        IconStyle::UPixel => UPIXEL_PIXELS,
    }
    .to_vec();
    let highlight = match frame {
        PulseFrame::Idle => 0,
        PulseFrame::Bright => 53,
        PulseFrame::Fading => 25,
    };
    let (surface, contour, mark) = if appearance.light {
        (
            mix([250, 253, 255], appearance.accent, 13 + highlight),
            mix([26, 37, 49], appearance.accent, 78),
            [13, 25, 42],
        )
    } else {
        (
            mix([10, 21, 35], appearance.accent, 11 + highlight),
            mix(appearance.accent, [232, 246, 255], 22),
            [249, 253, 255],
        )
    };
    for pixel in pixels.chunks_exact_mut(4).filter(|pixel| pixel[3] > 0) {
        let luma = (u16::from(pixel[0]) + 2 * u16::from(pixel[1]) + u16::from(pixel[2])) / 4;
        let color = if luma <= 197 {
            mix(surface, contour, luma.saturating_sub(23) * 100 / 174)
        } else {
            mix(contour, mark, ((luma - 197) * 100 / 51).min(100))
        };
        pixel[..3].copy_from_slice(&color);
    }
    pixels
}

// Three-by-five glyphs keep two digits legible when Windows scales to 16 px.
const GLYPHS: [[u8; 5]; 11] = [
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

fn badge_fill(accent: [u8; 3], weight: u16) -> [u8; 4] {
    let mut color = mix([9, 24, 41], accent, weight);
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
    // Keep 4.5:1 against the white digits, even with a very light accent.
    while luminance(color) > 1.05 / 4.5 - 0.05 {
        color = mix([0; 3], color, 95);
    }
    [color[0], color[1], color[2], 255]
}

fn draw_badge(
    pixels: &mut [u8],
    text: &str,
    overlay: bool,
    frame: PulseFrame,
    appearance: Appearance,
) {
    let scale = if overlay && text.len() < 3 { 3 } else { 2 };
    let width = (text.len() * 4 - 1) * scale + 6;
    let height = 5 * scale + 6;
    let (left, top) = if overlay {
        ((SIDE - width) / 2, (SIDE - height) / 2)
    } else {
        (SIDE - width, SIDE - height)
    };
    let weight = match frame {
        PulseFrame::Idle => 54,
        PulseFrame::Bright => 62,
        PulseFrame::Fading => 58,
    };
    let fill = badge_fill(appearance.accent, weight);
    for y in 0..height {
        for x in 0..width {
            if in_badge(x, y, width, height, 0) {
                let color = if in_badge(x, y, width, height, 1) {
                    fill
                } else {
                    [11, 27, 43, 255]
                };
                put_pixel(pixels, left + x, top + y, color);
            }
        }
    }
    for (index, ch) in text.bytes().enumerate() {
        let glyph = GLYPHS[if ch == b'+' {
            10
        } else {
            usize::from(ch - b'0')
        }];
        for (y, row) in glyph.iter().enumerate() {
            for x in 0..3 {
                if row & (0b100 >> x) == 0 {
                    continue;
                }
                for dy in 0..scale {
                    for dx in 0..scale {
                        put_pixel(
                            pixels,
                            left + 3 + (index * 4 + x) * scale + dx,
                            top + 3 + y * scale + dy,
                            [255; 4],
                        );
                    }
                }
            }
        }
    }
}

fn in_badge(x: usize, y: usize, width: usize, height: usize, inset: usize) -> bool {
    let radius = 5 - inset;
    let dx = (x.min(width - 1 - x)).saturating_sub(inset);
    let dy = (y.min(height - 1 - y)).saturating_sub(inset);
    let corner_x = radius.saturating_sub(dx);
    let corner_y = radius.saturating_sub(dy);
    x.min(width - 1 - x) >= inset
        && y.min(height - 1 - y) >= inset
        && corner_x * corner_x + corner_y * corner_y <= radius * radius
}

fn put_pixel(pixels: &mut [u8], x: usize, y: usize, color: [u8; 4]) {
    let start = (y * SIDE + x) * 4;
    pixels[start..start + 4].copy_from_slice(&color);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn white_badge_digits_keep_contrast_with_light_custom_accents() {
        let appearance = Appearance::parse("#ffffff", false, "gear").unwrap();
        for frame in [PulseFrame::Idle, PulseFrame::Bright, PulseFrame::Fading] {
            let mut pixels = vec![0; SIDE * SIDE * 4];
            draw_badge(&mut pixels, "1", false, frame, appearance);
            let sample = (18 * SIDE + 26) * 4;
            assert_eq!(pixels[sample + 3], 255);
            let linear = |channel: u8| {
                let srgb = f64::from(channel) / 255.0;
                if srgb <= 0.04045 {
                    srgb / 12.92
                } else {
                    ((srgb + 0.055) / 1.055).powf(2.4)
                }
            };
            let luminance = 0.2126 * linear(pixels[sample])
                + 0.7152 * linear(pixels[sample + 1])
                + 0.0722 * linear(pixels[sample + 2]);
            assert!(
                1.05 / (luminance + 0.05) >= 4.5,
                "{frame:?} badge is too light"
            );
        }
    }

    #[test]
    fn badge_displays_counts_and_caps_overflow() {
        assert_eq!(badge_text(0), None);
        for (count, expected) in [
            (1, "1"),
            (12, "12"),
            (99, "99"),
            (100, "99+"),
            (u32::MAX, "99+"),
        ] {
            assert_eq!(badge_text(count).as_deref(), Some(expected));
        }
    }

    #[test]
    fn appearance_tracks_theme_and_icon_variant_and_survives_reload() {
        let dark = Appearance::parse("#a78bfa", false, "gear").unwrap();
        let light = Appearance::parse("#a78bfa", true, "gear").unwrap();
        let flight = Appearance::parse("#a78bfa", false, "flight").unwrap();
        let custom = Appearance::parse("#f47296", false, "monogram").unwrap();
        let nothing = Appearance::parse("#a78bfa", false, "nothing").unwrap();
        let upixel = Appearance::parse("#a78bfa", false, "upixel").unwrap();
        assert_ne!(window_pixels(dark), window_pixels(light));
        assert_ne!(window_pixels(dark), window_pixels(flight));
        assert_ne!(window_pixels(flight), window_pixels(custom));
        assert_ne!(window_pixels(nothing), window_pixels(upixel));
        assert_ne!(window_pixels(dark), window_pixels(nothing));
        assert_ne!(overlay_pixels(7, dark), overlay_pixels(7, custom));
        assert_ne!(
            tray_pixels(7, PulseFrame::Bright, flight),
            tray_pixels(7, PulseFrame::Idle, flight)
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
    fn pulse_coalesces_bursts_and_restores_the_latest_count() {
        let now = Instant::now();
        let mut status = TrayStatus::new(7);
        assert!(!status.set_unread(7));
        assert!(status.begin_pulse(now));
        assert!(!status.begin_pulse(now + Duration::from_millis(100)));
        assert!(status.set_unread(8));
        assert!(status.advance_pulse());
        assert!(status.advance_pulse());
        assert!(!status.advance_pulse());
        assert_eq!(status.unread, 8);
        assert_eq!(status.frame, PulseFrame::Idle);
        assert!(!status.begin_pulse(now + PULSE_COOLDOWN - Duration::from_millis(1)));
        assert!(status.begin_pulse(now + PULSE_COOLDOWN));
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
}
