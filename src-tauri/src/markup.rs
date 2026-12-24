//! Telegram Desktop's typing shortcuts for formatting: `**bold**`,
//! `__italic__`, `++underline++`, `~~strike~~`, `||spoiler||`, `` `code` ``,
//! ```` ```pre``` ````, `>` blockquotes at the start of a line and
//! `[text](url)` links. The markers are removed and become entities, whose
//! offsets count UTF-16 units as Telegram expects.

use grammers_client::tl;
use rustc_hash::FxHashSet;

/// Markers that wrap a span, longest first so ``` wins over `.
const MARKERS: [(&str, Kind); 7] = [
    ("```", Kind::Pre),
    ("**", Kind::Bold),
    ("++", Kind::Underline),
    ("__", Kind::Italic),
    ("~~", Kind::Strike),
    ("||", Kind::Spoiler),
    ("`", Kind::Code),
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Bold,
    Italic,
    Underline,
    Strike,
    Spoiler,
    Code,
    Pre,
    Blockquote,
}

struct OpenSpan {
    kind: Kind,
    start: i32,
    has_content: bool,
    in_quote: bool,
    source_pos: usize,
}

struct PendingLink {
    start: i32,
    // The inline marks already open at `[`. None means one closed inside
    // the label, so the bracket has to be restored as literal text.
    outer_depth: Option<usize>,
    in_quote: bool,
    source_pos: usize,
    escapes: Vec<usize>, // source byte positions of provisional escapes
}

fn is_p2p_envelope(text: &str) -> bool {
    text.starts_with("project_alpha-p2p:key:v1:")
        || text.starts_with("project_alpha-ink:v1:")
        || text.starts_with("project_alpha-capsule:v1:")
        || text.starts_with("kyus-p2p:key:v1:")
        || text.starts_with("kyus-ink:v1:")
        || text.starts_with("kyus-capsule:v1:")
}

/// Splits `text` into the plain text to send and its formatting.
pub fn parse(text: &str) -> (String, Vec<tl::enums::MessageEntity>) {
    if is_p2p_envelope(text) {
        return (text.to_string(), Vec::new());
    }
    let mut literal_escapes = FxHashSet::default();
    let parsed = parse_with_link_escapes(text, &mut literal_escapes);
    if literal_escapes.is_empty() {
        parsed
    } else {
        // Rejected escapes still consume two source bytes as one token, but
        // emit the backslash too. Reparse to recalculate all UTF-16 ranges,
        // including those of quotes and nested marks.
        parse_with_link_escapes(text, &mut literal_escapes)
    }
}

fn parse_with_link_escapes(
    text: &str,
    literal_escapes: &mut FxHashSet<usize>,
) -> (String, Vec<tl::enums::MessageEntity>) {
    let mut out = String::with_capacity(text.len());
    let mut units: i32 = 0; // UTF-16 length of `out`
    // Restored literal markers do NOT count as content, so `**__**` stays
    // fully literal instead of becoming bold.
    let mut open: Vec<OpenSpan> = Vec::new();
    let mut entities: Vec<(usize, tl::enums::MessageEntity)> = Vec::new();
    let mut rest = text;
    // A `[` waiting for its `](url)`: the UTF-16 offset the bracket will sit
    // at once it is restored as a literal (it is not in `out` yet).
    let mut link: Option<PendingLink> = None;
    // Adjacent quote lines merge into one blockquote. A group is (start, end
    // of the last line's text); groups are emitted only at the very end, so
    // late marker restorations can still move their edges.
    let mut quotes: Vec<(i32, i32)> = Vec::new();
    let mut quote: Option<(i32, i32)> = None;
    let mut quoting = false; // inside a quote line, after its `>` prefix

    while !rest.is_empty() {
        // Inside code nothing is parsed until the same marker closes it.
        if let Some(&OpenSpan { kind, start, .. }) = open.last() {
            if matches!(kind, Kind::Code | Kind::Pre) {
                let marker = if kind == Kind::Pre { "```" } else { "`" };
                if let Some(end) = rest.find(marker) {
                    let raw_body = &rest[..end];
                    // A language tag on the first line of a block is dropped,
                    // but never at the cost of emptying the whole body: a
                    // language-only block keeps its text instead of vanishing.
                    let body = if kind == Kind::Pre && units == start {
                        let stripped = strip_language(raw_body);
                        if stripped.is_empty() { raw_body } else { stripped }
                    } else {
                        raw_body
                    };
                    if quoting {
                        if let Some((first_line, _)) = raw_body.split_once('\n') {
                            if let Some((_, end)) = &mut quote {
                                *end = units + if body.len() == raw_body.len() {
                                    utf16_len(first_line)
                                } else {
                                    0
                                };
                            }
                            if let Some(group) = quote.take() {
                                quotes.push(group);
                            }
                            quoting = false;
                        }
                    }
                    out.push_str(body);
                    units += utf16_len(body);
                    let has_content = !body.is_empty();
                    if has_content {
                        for span in &mut open {
                            span.has_content = true;
                        }
                    }
                    let popped = open.pop().expect("checked above");
                    if has_content {
                        let mut formatted = entity(kind, start, units - start);
                        if body.len() != raw_body.len() {
                            if let tl::enums::MessageEntity::Pre(ref mut pre) = formatted {
                                pre.language = raw_body.split_once('\n').map(|(tag, _)| tag.trim_end_matches('\r').to_owned()).unwrap_or_default();
                            }
                        }
                        entities.push((popped.source_pos, formatted));
                    } else {
                        // An empty span must not swallow the markers: keep
                        // both as literal text (M-1).
                        restore_literal(
                            &mut out,
                            &mut units,
                            &mut open,
                            &mut entities,
                            &mut quotes,
                            &mut quote,
                            &mut link,
                            start,
                            marker,
                            popped.in_quote,
                            popped.source_pos,
                        );
                        out.push_str(marker);
                        units += utf16_len(marker);
                    }
                    rest = &rest[end + marker.len()..];
                    continue;
                }
                // Never closed: the marker was literal after all.
                let popped = open.pop().expect("checked above");
                restore_literal(
                    &mut out,
                    &mut units,
                    &mut open,
                    &mut entities,
                    &mut quotes,
                    &mut quote,
                    &mut link,
                    popped.start,
                    marker,
                    popped.in_quote,
                    popped.source_pos,
                );
                continue;
            }
        }

        // A `>` at the start of a line quotes the rest of it; any other line
        // breaks the group of adjacent quote lines.
        if !quoting && (out.is_empty() || out.ends_with('\n')) {
            if rest.starts_with('>') {
                let body = &rest[1..];
                let body = body.strip_prefix(' ').unwrap_or(body);
                if body.is_empty() || body.starts_with('\n') {
                    // A bare `>` (or spaces before a line break) is not a
                    // quote: it goes through as a literal character, so
                    // nothing the user typed vanishes.
                } else {
                    if quote.is_none() {
                        quote = Some((units, units));
                    }
                    rest = &rest[1..];
                    if rest.starts_with(' ') {
                        rest = &rest[1..];
                    }
                    quoting = true;
                    continue;
                }
            }
            if let Some(group) = quote.take() {
                quotes.push(group);
            }
        }

        if let Some(&(marker, kind)) = MARKERS.iter().find(|(m, _)| rest.starts_with(m)) {
            if let Some(index) = open.iter().rposition(|span| span.kind == kind) {
                if link.as_ref().is_some_and(|p| p.outer_depth.is_some_and(|d| index < d)) {
                    let pending = link.take().expect("checked above");
                    literal_escapes.extend(pending.escapes);
                    restore_literal(
                        &mut out, &mut units, &mut open, &mut entities,
                        &mut quotes, &mut quote, &mut link, pending.start,
                        "[", pending.in_quote, pending.source_pos,
                    );
                    for span in &mut open {
                        if span.source_pos < pending.source_pos {
                            span.has_content = true;
                        }
                    }
                }
                // Closing. A span with NO real content is empty even if it
                // contains restored literal markers: those are not content.
                let start = open[index].start;
                let empty = !open[index].has_content;
                let inner: Vec<OpenSpan> = open.drain(index + 1..).collect();
                let popped = open.pop().expect("index is in range");
                for inner_span in inner.into_iter().rev() {
                    let marker_text = MARKERS
                        .iter()
                        .find(|(_, k)| *k == inner_span.kind)
                        .expect("known kind")
                        .0;
                    restore_literal(
                        &mut out,
                        &mut units,
                        &mut open,
                        &mut entities,
                        &mut quotes,
                        &mut quote,
                        &mut link,
                        inner_span.start,
                        marker_text,
                        inner_span.in_quote,
                        inner_span.source_pos,
                    );
                }
                if !empty && units > start {
                    entities.push((popped.source_pos, entity(kind, start, units - start)));
                } else {
                    // Empty span: the markers were literal after all (M-1).
                    restore_literal(
                        &mut out,
                        &mut units,
                        &mut open,
                        &mut entities,
                        &mut quotes,
                        &mut quote,
                        &mut link,
                        start,
                        marker,
                        popped.in_quote,
                        popped.source_pos,
                    );
                    out.push_str(marker);
                    units += utf16_len(marker);
                }
            } else {
                open.push(OpenSpan {
                    kind,
                    start: units,
                    has_content: false,
                    in_quote: quoting,
                    source_pos: text.len() - rest.len(),
                });
            }
            rest = &rest[marker.len()..];
            continue;
        }

        let c = rest.chars().next().expect("rest is not empty");
        if c == '\\' {
            // Generated link labels escape only brackets and backslashes.
            if let (Some(link), Some(escaped @ (b'[' | b']' | b'\\'))) =
                (&mut link, rest.as_bytes().get(1).copied())
            {
                let source = text.len() - rest.len();
                if literal_escapes.contains(&source) {
                    out.push('\\');
                    units += 1;
                } else {
                    link.escapes.push(source);
                }
                out.push(char::from(escaped));
                units += 1;
                for span in &mut open {
                    span.has_content = true;
                }
                rest = &rest[2..];
                continue;
            }
        }
        if c == '[' {
            // A second `[` closes the first one as a literal: only one
            // bracket waits for its `](url)` at a time.
            if let Some(PendingLink {
                start,
                in_quote,
                source_pos,
                escapes,
                ..
            }) = link.take()
            {
                literal_escapes.extend(escapes);
                restore_literal(
                    &mut out,
                    &mut units,
                    &mut open,
                    &mut entities,
                    &mut quotes,
                    &mut quote,
                    &mut link,
                    start,
                    "[",
                    in_quote,
                    source_pos,
                );
            }
            let run = rest.bytes().take_while(|&b| b == b'[').count();
            if run > 1 {
                let literal = &rest[..run - 1];
                out.push_str(literal);
                units += literal.len() as i32;
                for span in &mut open {
                    span.has_content = true;
                }
                rest = &rest[run - 1..];
            }
            link = Some(PendingLink {
                start: units,
                outer_depth: Some(open.len()),
                in_quote: quoting,
                source_pos: text.len() - rest.len(),
                escapes: Vec::new(),
            });
            rest = &rest[1..];
            continue;
        }
        if c == ']'
            && link.as_ref().is_some_and(|link| link.outer_depth == Some(open.len()))
            && rest[1..].starts_with('(')
        {
            let PendingLink {
                start,
                in_quote,
                source_pos,
                escapes,
                ..
            } = link.take().expect("checked above");
            let tail = &rest[2..];
            let mut depth = 0usize;
            let mut end = None;
            for (index, ch) in tail.char_indices() {
                match ch {
                    '(' => depth += 1,
                    ')' if depth == 0 => {
                        end = Some(index);
                        break;
                    }
                    ')' => depth -= 1,
                    ch if ch.is_whitespace() => break,
                    _ => {}
                }
            }
            let url = end
                .map(|index| &tail[..index])
                .filter(|url| valid_url(url));
            if units > start {
                if let Some(url) = url {
                    entities.push((
                        source_pos,
                        tl::types::MessageEntityTextUrl {
                            offset: start,
                            length: units - start,
                            url: url.to_owned(),
                        }
                        .into(),
                    ));
                    // Skip `](`, the url, and the closing `)`.
                    rest = &rest[2 + url.len() + 1..];
                    continue;
                }
            }
            // Not a link: the `[` was literal after all; retry from the `]`.
            literal_escapes.extend(escapes);
            restore_literal(
                &mut out,
                &mut units,
                &mut open,
                &mut entities,
                &mut quotes,
                &mut quote,
                &mut link,
                start,
                "[",
                in_quote,
                source_pos,
            );
            continue;
        }
        if c == '\n' && quoting {
            if let Some((_, end)) = &mut quote {
                *end = units;
            }
            quoting = false;
        }
        out.push(c);
        units += c.len_utf16() as i32;
        for span in &mut open {
            span.has_content = true;
        }
        rest = &rest[c.len_utf8()..];
    }

    // Markers never closed stay as typed: put them back, last first.
    while let Some(span) = open.pop() {
        let marker = MARKERS.iter().find(|(_, k)| *k == span.kind).expect("known kind").0;
        restore_literal(
            &mut out,
            &mut units,
            &mut open,
            &mut entities,
            &mut quotes,
            &mut quote,
            &mut link,
            span.start,
            marker,
            span.in_quote,
            span.source_pos,
        );
    }
    // An unterminated `[` stays as typed.
    if let Some(PendingLink {
        start,
        in_quote,
        source_pos,
        escapes,
        ..
    }) = link.take()
    {
        literal_escapes.extend(escapes);
        restore_literal(
            &mut out,
            &mut units,
            &mut open,
            &mut entities,
            &mut quotes,
            &mut quote,
            &mut link,
            start,
            "[",
            in_quote,
            source_pos,
        );
    }
    // The group that survived until the end of the text closes here; a quote
    // line still being read extends to the very end of `out`.
    if let Some((start, end)) = quote.take() {
        quotes.push((start, if quoting { utf16_len(&out) } else { end }));
    }
    let mut final_entities: Vec<tl::enums::MessageEntity> =
        entities.into_iter().map(|(_, entity)| entity).collect();
    for (start, end) in quotes.into_iter() {
        if end > start {
            final_entities.push(entity(Kind::Blockquote, start, end - start));
        }
    }
    final_entities.sort_by_key(offset_of);
    (out, final_entities)
}

fn strip_language(body: &str) -> &str {
    match body.split_once('\n') {
        Some((first, rest)) if {
            let tag = first.strip_suffix('\r').unwrap_or(first);
            tag.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b"._+-#".contains(&b))
        } => rest,
        _ => body,
    }
}

/// Links must use an allowed scheme and fit Telegram's length limit; a bare
/// host without a scheme is not a link.
fn valid_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once(':') else { return false };
    if url.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\')
        || url.encode_utf16().count() > 2048
    {
        return false;
    }
    let dest = rest.split(['?', '#']).next().unwrap_or("");
    if scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https") {
        // URL parsers silently repair a missing authority in https:///path.
        dest.strip_prefix("//").is_some_and(|s| !s.is_empty() && !s.starts_with('/'))
            && tauri::Url::parse(url).is_ok_and(|u| {
                u.host_str().is_some_and(|host| !host.is_empty() && !host.contains(['(', ')']))
            })
    } else if scheme.eq_ignore_ascii_case("mailto") {
        dest.split(',').all(|address| {
            !address.contains('/') && address.split_once('@').is_some_and(|(a, b)| {
                !a.is_empty() && !b.is_empty() && !b.contains('@')
            })
        })
    } else if scheme.eq_ignore_ascii_case("tel") {
        !dest.contains('/') && dest.bytes().any(|c| c.is_ascii_digit())
    } else if scheme.eq_ignore_ascii_case("tg") {
        let action = dest.strip_prefix("//").unwrap_or(dest);
        !action.is_empty() && !action.starts_with('/')
    } else {
        false
    }
}

fn utf16_len(text: &str) -> i32 {
    text.encode_utf16().count() as i32
}

/// The byte index in `text` of the given UTF-16 offset.
fn byte_index(text: &str, units: i32) -> usize {
    let mut count = 0;
    for (index, c) in text.char_indices() {
        if count >= units {
            return index;
        }
        count += c.len_utf16() as i32;
    }
    text.len()
}

/// Restores an unclosed or invalid `literal` marker/bracket at UTF-16 offset
/// `at` and updates all recorded entity, open-span, quote, and pending-link
/// ranges around the inserted text.
#[allow(clippy::too_many_arguments)]
fn restore_literal(
    out: &mut String,
    units: &mut i32,
    open: &mut [OpenSpan],
    entities: &mut [(usize, tl::enums::MessageEntity)],
    quotes: &mut [(i32, i32)],
    open_quote: &mut Option<(i32, i32)>,
    link: &mut Option<PendingLink>,
    at: i32,
    literal: &str,
    in_quote: bool,
    source_pos: usize,
) {
    let by = utf16_len(literal);
    out.insert_str(byte_index(out, at), literal);
    *units += by;
    for (ent_pos, entity) in entities.iter_mut() {
        if let Some((offset, length)) = entity_span_mut(entity) {
            if *offset > at || (*offset == at && *ent_pos > source_pos) {
                *offset += by;
            } else if *offset + *length > at {
                *length += by;
            }
        }
    }
    for span in open.iter_mut() {
        if span.start > at || (span.start == at && span.source_pos > source_pos) {
            span.start += by;
        }
    }
    for (start, end) in quotes.iter_mut().chain(open_quote.iter_mut()) {
        if *start > at || (*start == at && !in_quote) {
            *start += by;
        }
        if *end >= at {
            *end += by;
        }
    }
    if let Some(pending) = link.as_mut() {
        if pending.start > at || (pending.start == at && pending.source_pos > source_pos) {
            pending.start += by;
        }
    }
}

fn entity(kind: Kind, offset: i32, length: i32) -> tl::enums::MessageEntity {
    use tl::types as t;
    match kind {
        Kind::Bold => t::MessageEntityBold { offset, length }.into(),
        Kind::Italic => t::MessageEntityItalic { offset, length }.into(),
        Kind::Underline => t::MessageEntityUnderline { offset, length }.into(),
        Kind::Strike => t::MessageEntityStrike { offset, length }.into(),
        Kind::Spoiler => t::MessageEntitySpoiler { offset, length }.into(),
        Kind::Code => t::MessageEntityCode { offset, length }.into(),
        Kind::Pre => t::MessageEntityPre {
            offset,
            length,
            language: String::new(),
        }
        .into(),
        Kind::Blockquote => t::MessageEntityBlockquote {
            collapsed: false,
            offset,
            length,
        }
        .into(),
    }
}

fn offset_of(entity: &tl::enums::MessageEntity) -> i32 {
    use tl::enums::MessageEntity as E;
    match entity {
        E::Bold(e) => e.offset,
        E::Italic(e) => e.offset,
        E::Underline(e) => e.offset,
        E::Strike(e) => e.offset,
        E::Spoiler(e) => e.offset,
        E::Code(e) => e.offset,
        E::Pre(e) => e.offset,
        E::Blockquote(e) => e.offset,
        E::TextUrl(e) => e.offset,
        _ => 0,
    }
}

fn entity_span_mut(entity: &mut tl::enums::MessageEntity) -> Option<(&mut i32, &mut i32)> {
    use tl::enums::MessageEntity as E;
    match entity {
        E::Bold(e) => Some((&mut e.offset, &mut e.length)),
        E::Italic(e) => Some((&mut e.offset, &mut e.length)),
        E::Underline(e) => Some((&mut e.offset, &mut e.length)),
        E::Strike(e) => Some((&mut e.offset, &mut e.length)),
        E::Spoiler(e) => Some((&mut e.offset, &mut e.length)),
        E::Code(e) => Some((&mut e.offset, &mut e.length)),
        E::Pre(e) => Some((&mut e.offset, &mut e.length)),
        E::Blockquote(e) => Some((&mut e.offset, &mut e.length)),
        E::TextUrl(e) => Some((&mut e.offset, &mut e.length)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(text: &str) -> (String, Vec<(&'static str, i32, i32)>) {
        use tl::enums::MessageEntity as E;
        let (plain, entities) = parse(text);
        let list = entities
            .iter()
            .map(|entity| match entity {
                E::Bold(e) => ("bold", e.offset, e.length),
                E::Italic(e) => ("italic", e.offset, e.length),
                E::Underline(e) => ("underline", e.offset, e.length),
                E::Strike(e) => ("strike", e.offset, e.length),
                E::Spoiler(e) => ("spoiler", e.offset, e.length),
                E::Code(e) => ("code", e.offset, e.length),
                E::Pre(e) => ("pre", e.offset, e.length),
                E::Blockquote(e) => ("blockquote", e.offset, e.length),
                E::TextUrl(e) => ("textUrl", e.offset, e.length),
                _ => ("other", 0, 0),
            })
            .collect();
        (plain, list)
    }

    /// Like `spans`, but keeps link targets and the few kinds the link tests
    /// need to see next to them.
    fn links(text: &str) -> (String, Vec<(&'static str, i32, i32, Option<String>)>) {
        use tl::enums::MessageEntity as E;
        let (plain, entities) = parse(text);
        let list: Vec<(&'static str, i32, i32, Option<String>)> = entities
            .iter()
            .map(|entity| match entity {
                E::TextUrl(e) => ("textUrl", e.offset, e.length, Some(e.url.clone())),
                E::Bold(e) => ("bold", e.offset, e.length, None),
                _ => ("other", 0, 0, None),
            })
            .collect();
        (plain, list)
    }

    #[test]
    fn mention_protection_vectors_match_outgoing_entities() {
        #[derive(serde::Deserialize)]
        struct Vector {
            raw: String,
            protected: Vec<bool>,
        }
        let vectors: Vec<Vector> = serde_json::from_str(include_str!(
            "../../src/lib/test-setup/mentionMarkupVectors.json"
        )).unwrap();
        for vector in vectors {
            let (plain, spans) = spans(&vector.raw);
            let actual: Vec<bool> = plain.match_indices("@all").map(|(byte, token)| {
                let from = plain[..byte].encode_utf16().count() as i32;
                let to = from + token.len() as i32;
                spans.iter().any(|(_, start, len)| *start <= from && to <= *start + *len)
            }).collect();
            assert_eq!(actual, vector.protected, "{}", vector.raw);
        }
    }

    #[test]
    fn plain_text_is_untouched() {
        assert_eq!(spans("привет, мир"), ("привет, мир".into(), vec![]));
    }

    #[test]
    fn markers_become_entities() {
        assert_eq!(
            spans("a **b** __c__ ~~d~~ ||e|| `f`"),
            (
                "a b c d e f".into(),
                vec![("bold", 2, 1), ("italic", 4, 1), ("strike", 6, 1), ("spoiler", 8, 1), ("code", 10, 1)]
            )
        );
    }

    #[test]
    fn offsets_count_utf16_units() {
        // The emoji is two UTF-16 units.
        assert_eq!(spans("😀 **жир**"), ("😀 жир".into(), vec![("bold", 3, 3)]));
    }

    #[test]
    fn code_keeps_markers_inside() {
        assert_eq!(spans("`**x**`"), ("**x**".into(), vec![("code", 0, 5)]));
        assert_eq!(
            spans("```rust\nfn main() {}\n```"),
            ("fn main() {}\n".into(), vec![("pre", 0, 13)])
        );
    }

    #[test]
    fn fenced_language_survives_send_and_incoming_conversion() {
        let (text, spans) = parse("```python\r\nprint(1)\n```");
        assert_eq!(text, "print(1)\n");
        let tl::enums::MessageEntity::Pre(pre) = &spans[0] else { panic!("expected pre") };
        assert_eq!(pre.language, "python");
        let wire = crate::chats::entities(&spans);
        assert_eq!(wire[0].target.as_deref(), Some("python"));
    }

    #[test]
    fn unclosed_markers_stay_literal() {
        assert_eq!(spans("2 ** 3"), ("2 ** 3".into(), vec![]));
        assert_eq!(spans("a `b"), ("a `b".into(), vec![]));
        assert_eq!(spans("**a __b**"), ("a __b".into(), vec![("bold", 0, 5)]));
    }

    #[test]
    fn nesting_works() {
        assert_eq!(
            spans("**жирный __и курсив__**"),
            ("жирный и курсив".into(), vec![("bold", 0, 15), ("italic", 7, 8)])
        );
    }

    #[test]
    fn empty_spans_stay_literal() {
        // M-1: a marker pair with no content must not delete the characters
        // the user typed.
        assert_eq!(spans("****"), ("****".into(), vec![]));
        assert_eq!(spans("~~~~"), ("~~~~".into(), vec![]));
        assert_eq!(spans("||||"), ("||||".into(), vec![]));
        assert_eq!(spans("____"), ("____".into(), vec![]));
        assert_eq!(spans("a``b"), ("a``b".into(), vec![]));
        assert_eq!(spans("``````"), ("``````".into(), vec![]));
        // Nested empty spans: the inner markers are literal, so the outer pair
        // is empty too and must also stay literal (no entity over "__").
        assert_eq!(spans("**__**"), ("**__**".into(), vec![]));
        assert_eq!(spans("**``**"), ("**``**".into(), vec![]));
        assert_eq!(spans("**____**"), ("**____**".into(), vec![]));
    }

    #[test]
    fn language_only_pre_keeps_its_text() {
        // Stripping the language tag must not empty the block and swallow it.
        assert_eq!(spans("```rust\n```"), ("rust\n".into(), vec![("pre", 0, 5)]));
    }

    #[test]
    fn underline_works() {
        assert_eq!(spans("++u++"), ("u".into(), vec![("underline", 0, 1)]));
        assert_eq!(
            spans("**b** ++u++ __i__"),
            ("b u i".into(), vec![("bold", 0, 1), ("underline", 2, 1), ("italic", 4, 1)])
        );
        assert_eq!(
            spans("++**b** u++"),
            ("b u".into(), vec![("bold", 0, 1), ("underline", 0, 3)])
        );
        // The emoji is two UTF-16 units.
        assert_eq!(spans("😀 ++жир++"), ("😀 жир".into(), vec![("underline", 3, 3)]));
    }

    #[test]
    fn underline_m1_and_unclosed_stay_literal() {
        assert_eq!(spans("++++"), ("++++".into(), vec![]));
        // The restored `__` is not content, so the whole pair is empty (M-1).
        assert_eq!(spans("++__++"), ("++__++".into(), vec![]));
        assert_eq!(spans("a ++ b"), ("a ++ b".into(), vec![]));
        // Spaces are real content, so this underline is NOT empty — same as
        // `** __ **` has always behaved.
        assert_eq!(spans("++ __ ++"), (" __ ".into(), vec![("underline", 0, 4)]));
    }

    #[test]
    fn links_become_text_url() {
        assert_eq!(
            links("[текст](https://t.me/x)"),
            ("текст".into(), vec![("textUrl", 0, 5, Some("https://t.me/x".into()))])
        );
        assert_eq!(
            links("[a](https://x.y)[b](https://z.w)"),
            (
                "ab".into(),
                vec![("textUrl", 0, 1, Some("https://x.y".into())), ("textUrl", 1, 1, Some("https://z.w".into()))]
            )
        );
        // Bold nested inside the link text is kept: valid nesting.
        assert_eq!(
            links("[**жирная** ссылка](https://t.me)"),
            (
                "жирная ссылка".into(),
                vec![("bold", 0, 6, None), ("textUrl", 0, 13, Some("https://t.me".into()))]
            )
        );
        assert_eq!(
            links("[m](mailto:a@b)"),
            ("m".into(), vec![("textUrl", 0, 1, Some("mailto:a@b".into()))])
        );
    }

    #[test]
    fn link_destinations_require_a_host_recipient_or_telegram_action() {
        for target in ["https://", "https:///path", "https://a(b)", "http://:8443", "mailto:", "mailto:?subject=x",
                       "mailto:@test", "tel:", "tel:+", "tg://", "tg://?domain=x", "tg:///user"] {
            let text = format!("[a]({target})");
            assert_eq!(links(&text), (text, vec![]));
        }
        for target in ["https://example.org:8080/path_%28entry%29", "mailto:a@b?subject=hi",
                       "https://example.com/a%28b", "https://example.com/a%29b",
                       "https://example.com/a(b(c))", "tel:+100", "tg://resolve?domain=demo", "tg:user?id=1"] {
            assert_eq!(links(&format!("[a]({target})")),
                ("a".into(), vec![("textUrl", 0, 1, Some(target.into()))]));
        }
    }

    #[test]
    fn links_nested_in_outer_marks_preserve_both_entities() {
        assert_eq!(
            links("**see [here](https://example.com)**"),
            (
                "see here".into(),
                vec![("bold", 0, 8, None), ("textUrl", 4, 4, Some("https://example.com".into()))]
            )
        );
        let draft = "> 😀 **see [here](https://example.com) now**";
        assert_eq!(
            spans(draft),
            (
                "😀 see here now".into(),
                vec![("blockquote", 0, 15), ("bold", 3, 12), ("textUrl", 7, 4)]
            )
        );
        assert!(links(draft).1.contains(&("textUrl", 7, 4, Some("https://example.com".into()))));
    }

    #[test]
    fn links_keep_literal_brackets_and_backslashes_in_the_label() {
        let url = "https://example.com";
        for (draft, label) in [
            (r"[issue \[urgent\]](https://example.com)", "issue [urgent]"),
            (r"[😀 C:\\ path \] \[](https://example.com)", r"😀 C:\ path ] ["),
            (r"[\](draft)](https://example.com)", "](draft)"),
        ] {
            assert_eq!(
                links(draft),
                (label.into(), vec![("textUrl", 0, utf16_len(label), Some(url.into()))]),
            );
        }
        assert_eq!(links(r"\[ outside"), (r"\[ outside".into(), vec![]));
    }

    #[test]
    fn rejected_link_candidates_keep_their_literal_escapes() {
        for text in [r"[C:\\tmp", r"[a\]](invalid)"] {
            assert_eq!(links(text), (text.into(), vec![]));
        }

        let prefix = r"[a\[ ";
        let text = format!("{prefix}[ok](https://x)");
        assert_eq!(
            links(&text),
            (
                format!("{prefix}ok"),
                vec![("textUrl", utf16_len(prefix), 2, Some("https://x".into()))],
            )
        );
        assert_eq!(
            spans(r"> [**x\]**](invalid)"),
            (r"[x\]](invalid)".into(), vec![("blockquote", 0, 14), ("bold", 1, 3)])
        );
    }

    #[test]
    fn links_crossing_an_outer_mark_closure_stay_literal() {
        assert_eq!(
            spans("**[a** b](https://x)"),
            ("[a b](https://x)".into(), vec![("bold", 0, 2)])
        );
        // Replacing the outer mark at the same stack depth still crosses it.
        assert_eq!(
            spans("**[a** __b](https://x)__"),
            ("[a b](https://x)".into(), vec![("bold", 0, 2), ("italic", 3, 13)])
        );
    }

    #[test]
    fn broken_links_stay_literal() {
        // Schemes outside the allowlist are not links.
        assert_eq!(
            links("[текст](javascript:alert(1))"),
            ("[текст](javascript:alert(1))".into(), vec![])
        );
        // Empty url, whitespace inside, unterminated, orphan `](`.
        assert_eq!(links("[a]()"), ("[a]()".into(), vec![]));
        assert_eq!(links("[a](http://x y)"), ("[a](http://x y)".into(), vec![]));
        assert_eq!(links("[a](http://x"), ("[a](http://x".into(), vec![]));
        assert_eq!(links("a](https://x)"), ("a](https://x)".into(), vec![]));
        // A bare host without a scheme is not a link.
        assert_eq!(links("[a](en.wikipedia.org)"), ("[a](en.wikipedia.org)".into(), vec![]));
        // A second `[` closes the first one as a literal.
        assert_eq!(
            links("[a [b](https://x) c]"),
            ("[a b c]".into(), vec![("textUrl", 3, 1, Some("https://x".into()))])
        );
        // Balanced parentheses inside the URL stay part of the destination.
        assert_eq!(
            links("[a](https://en.wikipedia.org/wiki/Foo_(bar))"),
            (
                "a".into(),
                vec![("textUrl", 0, 1, Some("https://en.wikipedia.org/wiki/Foo_(bar)".into()))]
            )
        );
        // Over the 2048 UTF-16 unit limit.
        let long = format!("[a](https://x/{}", "y".repeat(2100));
        let (long_text, long_entities) = links(&long);
        assert!(long_entities.is_empty());
        assert_eq!(long_text, long);
    }

    #[test]
    fn quote_lines_merge_into_one_blockquote() {
        assert_eq!(spans("> текст"), ("текст".into(), vec![("blockquote", 0, 5)]));
        // No space after `>`: the text starts right there.
        assert_eq!(spans(">x"), ("x".into(), vec![("blockquote", 0, 1)]));
        assert_eq!(
            spans("> первая\n> вторая"),
            ("первая\nвторая".into(), vec![("blockquote", 0, 13)])
        );
        assert_eq!(spans("a\n> b"), ("a\nb".into(), vec![("blockquote", 2, 1)]));
        assert_eq!(
            spans("> **цитата**"),
            ("цитата".into(), vec![("bold", 0, 6), ("blockquote", 0, 6)])
        );
    }

    #[test]
    fn quote_edit_drafts_preserve_utf16_spans_and_link_targets() {
        assert_eq!(
            spans("> 😀 **bold\n> more**!"),
            (
                "😀 bold\nmore!".into(),
                vec![("blockquote", 0, 13), ("bold", 3, 9)]
            )
        );

        let draft = "__top__\n> **😀 x\n> **[**link**](https://example.com)\n~~end~~";
        assert_eq!(
            spans(draft),
            (
                "top\n😀 x\nlink\nend".into(),
                vec![
                    ("italic", 0, 3),
                    ("bold", 4, 5),
                    ("blockquote", 4, 9),
                    ("bold", 9, 4),
                    ("textUrl", 9, 4),
                    ("strike", 14, 3),
                ]
            )
        );
        assert!(parse(draft).1.iter().any(|entity| matches!(
            entity,
            tl::enums::MessageEntity::TextUrl(link) if link.url == "https://example.com"
        )));
    }

    #[test]
    fn quote_group_breaks() {
        assert_eq!(
            spans("> a\nне цитата\n> b"),
            (
                "a\nне цитата\nb".into(),
                vec![("blockquote", 0, 1), ("blockquote", 12, 1)]
            )
        );
        // An empty line breaks the group too.
        assert_eq!(
            spans("> a\n\n> b"),
            ("a\n\nb".into(), vec![("blockquote", 0, 1), ("blockquote", 3, 1)])
        );
    }

    #[test]
    fn gt_off_line_start_is_literal() {
        assert_eq!(spans("a > b"), ("a > b".into(), vec![]));
        // A second `>` stays in the text, like Telegram Desktop.
        assert_eq!(spans(">> x"), ("> x".into(), vec![("blockquote", 0, 3)]));
        // Inside code the `>` is just text.
        assert_eq!(spans("`> x`"), ("> x".into(), vec![("code", 0, 3)]));
    }

    #[test]
    fn marker_across_quote_line_crosses_it() {
        // Characterization: a span opened on a quote line and closed after its
        // end crosses the blockquote, because the quote closes outside the
        // stack. Telegram Desktop behaves the same; the renderer draws both.
        assert_eq!(
            spans("> a **b\nc**"),
            ("a b\nc".into(), vec![("blockquote", 0, 3), ("bold", 2, 3)])
        );
    }

    #[test]
    fn link_guard_with_open_markers() {
        // A mark opened inside the label must close there too. The whole
        // link candidate stays literal if its closer crosses the bold mark.
        assert_eq!(
            links("[a **b](https://x) c **d"),
            (
                "[a b](https://x) c d".into(),
                vec![("bold", 3, 16, None)]
            )
        );
    }

    #[test]
    fn bare_gt_is_literal() {
        // WB-R-03: a bare `>` (nothing, a space, or a line break after it) is
        // not a quote and must not swallow the character the user typed.
        assert_eq!(spans(">"), (">".into(), vec![]));
        assert_eq!(spans("> "), ("> ".into(), vec![]));
        assert_eq!(spans(">\n"), (">\n".into(), vec![]));
    }

    #[test]
    fn bare_gt_then_quote_line() {
        // The literal `>` does not open a quote group; the next line still does.
        assert_eq!(
            spans(">\n> x"),
            (">\nx".into(), vec![("blockquote", 2, 1)])
        );
    }

    #[test]
    fn quote_after_unclosed_bracket() {
        // Characterization: a quote line opened while a `[` is pending still
        // quotes; restoring the literal `[` shifts the blockquote edge right.
        assert_eq!(spans("[> a"), ("[a".into(), vec![("blockquote", 1, 1)]));
    }

    #[test]
    fn quote_contains_a_restored_literal_bracket() {
        assert_eq!(
            spans("> [note"),
            ("[note".into(), vec![("blockquote", 0, 5)])
        );
        assert_eq!(
            spans("> [note](invalid)"),
            ("[note](invalid)".into(), vec![("blockquote", 0, 15)])
        );
        assert_eq!(
            spans("> [ [ok](https://x)"),
            ("[ ok".into(), vec![("blockquote", 0, 4), ("textUrl", 2, 2)])
        );
    }

    #[test]
    fn restored_markers_preserve_quote_and_link_edges() {
        assert_eq!(spans("> **a"), ("**a".into(), vec![("blockquote", 0, 3)]));
        assert_eq!(spans("> ****"), ("****".into(), vec![("blockquote", 0, 4)]));
        assert_eq!(spans("> `a"), ("`a".into(), vec![("blockquote", 0, 2)]));
        assert_eq!(
            spans("> **__a**"),
            ("__a".into(), vec![("bold", 0, 3), ("blockquote", 0, 3)])
        );
        assert_eq!(spans("**> a"), ("**a".into(), vec![("blockquote", 2, 1)]));

        assert_eq!(spans("[**a"), ("[**a".into(), vec![]));
        assert_eq!(spans("**[a"), ("**[a".into(), vec![]));
        assert_eq!(spans("[****a"), ("[****a".into(), vec![]));
        assert_eq!(spans("[**__**a"), ("[**__**a".into(), vec![]));

        assert_eq!(
            spans("**a [b** c"),
            ("a [b c".into(), vec![("bold", 0, 4)])
        );
        assert_eq!(
            spans("**[a** b"),
            ("[a b".into(), vec![("bold", 0, 2)])
        );
        assert_eq!(
            spans("[**a** b"),
            ("[a b".into(), vec![("bold", 1, 1)])
        );
        assert_eq!(
            spans("[**foo] bar**"),
            ("[foo] bar".into(), vec![("bold", 1, 8)])
        );
        assert_eq!(
            spans("**[foo] bar**"),
            ("[foo] bar".into(), vec![("bold", 0, 9)])
        );
    }

    #[test]
    fn p2p_envelopes_bypass_markup_parsing() {
        for raw in [
            "project_alpha-p2p:key:v1:AA__BB__CC--DD",
            "project_alpha-ink:v1:iv__part.ct__with__double__underscores",
            "project_alpha-capsule:v1:1800000000:iv__1.ct__2__3",
            "kyus-p2p:key:v1:AA__BB__CC--DD",
            "kyus-ink:v1:iv__part.ct__with__double__underscores",
            "kyus-capsule:v1:1800000000:iv__1.ct__2__3",
        ] {
            let (out, ents) = parse(raw);
            assert_eq!(out, raw);
            assert!(ents.is_empty());
        }
    }
}
