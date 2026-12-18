//! Presentation data for Telegram's rich message blocks. Never exports file references or service HTML.

use crate::error::UiError;
use crate::store::chats::{Entity, InlineButton};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use grammers_client::tl;
use serde::{Deserialize, Serialize};

const MAX_DEPTH: usize = 12;
const MAX_NODES: usize = 1024;
const MAX_ROW_BUTTONS: usize = 16;
const MAX_TEXT: usize = 32_768;

pub(crate) fn prepare_markdown(
    source: &str,
) -> Result<(String, tl::enums::InputRichMessage), UiError> {
    if source.trim().is_empty() {
        return Err(UiError::new("MESSAGE_EMPTY", "message is empty"));
    }
    if source.encode_utf16().count() > MAX_TEXT {
        return Err(UiError::new("MESSAGE_TOO_LONG", "rich message is too long"));
    }
    let mut budget = 4096;
    let fallback = source
        .trim()
        .chars()
        .take_while(|character| {
            let length = character.len_utf16();
            if length > budget {
                return false;
            }
            budget -= length;
            true
        })
        .collect();
    let raw = grammers_client::message::InputRichMessage::markdown(source).raw;
    Ok((fallback, raw))
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ts_rs::TS)]
#[ts(export)]
pub(crate) struct RichMessage {
    pub rtl: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub partial: Option<bool>,
    pub blocks: Vec<RichMessageBlock>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum RichMessageBlock {
    Text {
        style: RichBlockStyle,
        content: Vec<RichInline>,
    },
    Divider,
    Buttons {
        buttons: Vec<InlineButton>,
    },
    Document {
        document: RichDocument,
    },
    List {
        ordered: bool,
        start: i32,
        items: Vec<Vec<RichMessageBlock>>,
    },
    Details {
        title: Vec<RichInline>,
        open: bool,
        blocks: Vec<RichMessageBlock>,
    },
    Unsupported,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RichBlockStyle {
    Paragraph,
    Heading,
    Quote,
    Code,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ts_rs::TS)]
#[ts(export)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum RichInline {
    Text { text: String, entities: Vec<Entity> },
    Button { button: InlineButton },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, ts_rs::TS)]
#[ts(export)]
pub(crate) struct RichDocument {
    pub id: String,
    pub name: String,
    pub size: i64,
    pub caption: Vec<RichInline>,
}

pub(crate) fn decode(raw: &tl::enums::RichMessage) -> RichMessage {
    let tl::enums::RichMessage::Message(raw) = raw;
    decode_content(&raw.blocks, &raw.documents, raw.rtl, raw.part)
}

/// Decodes a Telegram Instant View `Page` (`tl::types::Page`) through the exact
/// same bounded block/text decoder used for rich messages (`MAX_DEPTH`, `MAX_NODES`,
/// `MAX_TEXT`, `truncated` partial flag, `is_safe_rich_url`, spoiler safety).
pub(crate) fn decode_page(raw: &tl::types::Page) -> RichMessage {
    decode_content(&raw.blocks, &raw.documents, raw.rtl, raw.part)
}

fn decode_content(
    blocks: &[tl::enums::PageBlock],
    documents: &[tl::enums::Document],
    rtl: bool,
    part: bool,
) -> RichMessage {
    let mut decoder = Decoder {
        nodes: MAX_NODES,
        text_units: MAX_TEXT,
        documents,
        interactive: true,
        truncated: false,
    };
    let blocks = decoder.blocks(blocks, 0);
    RichMessage {
        rtl,
        partial: (part || decoder.truncated).then_some(true),
        blocks,
    }
}

struct Decoder<'a> {
    nodes: usize,
    text_units: usize,
    documents: &'a [tl::enums::Document],
    interactive: bool,
    truncated: bool,
}

type Format = (&'static str, Option<String>);

impl Decoder<'_> {
    fn admit(&mut self, depth: usize) -> bool {
        if self.nodes == 0 || depth > MAX_DEPTH {
            self.truncated = true;
            return false;
        }
        self.nodes -= 1;
        true
    }

    fn blocks(&mut self, raw: &[tl::enums::PageBlock], depth: usize) -> Vec<RichMessageBlock> {
        let mut blocks = Vec::new();
        for item in raw {
            if !self.admit(depth) {
                blocks.push(RichMessageBlock::Unsupported);
                break;
            }
            if let Some(block) = self.block(item, depth) {
                blocks.push(block);
            }
        }
        blocks
    }

    fn block(&mut self, raw: &tl::enums::PageBlock, depth: usize) -> Option<RichMessageBlock> {
        use RichBlockStyle::{Code, Heading, Paragraph};
        use tl::enums::{PageBlock as B, PageListItem, PageListOrderedItem};
        let next = depth + 1;
        let result = match raw {
            B::Title(block) => self.text_block(&block.text, Heading, next),
            B::Subtitle(block) => self.text_block(&block.text, Heading, next),
            B::Header(block) => self.text_block(&block.text, Heading, next),
            B::Subheader(block) => self.text_block(&block.text, Heading, next),
            B::Heading1(block) => self.text_block(&block.text, Heading, next),
            B::Heading2(block) => self.text_block(&block.text, Heading, next),
            B::Heading3(block) => self.text_block(&block.text, Heading, next),
            B::Heading4(block) => self.text_block(&block.text, Heading, next),
            B::Heading5(block) => self.text_block(&block.text, Heading, next),
            B::Heading6(block) => self.text_block(&block.text, Heading, next),
            B::Paragraph(block) => self.text_block(&block.text, Paragraph, next),
            B::Footer(block) => self.text_block(&block.text, Paragraph, next),
            B::AuthorDate(block) => self.text_block(&block.author, Paragraph, next),
            B::Thinking(block) => self.text_block(&block.text, Paragraph, next),
            B::Kicker(block) => self.text_block(&block.text, Paragraph, next),
            B::Preformatted(block) => self.text_block(&block.text, Code, next),
            B::Blockquote(block) => self.quote(&block.text, &block.caption, next),
            B::Pullquote(block) => self.quote(&block.text, &block.caption, next),
            B::Math(block) => RichMessageBlock::Text {
                style: Code,
                content: self
                    .text_inline(&block.source, &[("math", None)])
                    .into_iter()
                    .collect(),
            },
            B::Divider => RichMessageBlock::Divider,
            B::Anchor(_) => return None,
            B::ButtonRow(block) => {
                self.truncated |= block.buttons.len() > MAX_ROW_BUTTONS;
                let buttons = block
                    .buttons
                    .iter()
                    .take(MAX_ROW_BUTTONS)
                    .filter_map(|raw| {
                        if !self.admit(next) {
                            return None;
                        }
                        let tl::enums::PageButton::Button(raw) = raw;
                        self.button(&raw.text, &raw.r#type, next + 1)
                    })
                    .collect();
                RichMessageBlock::Buttons { buttons }
            }
            B::Document(block) => self.document(block.document_id, &block.caption, next),
            B::Audio(block) => self.document(block.audio_id, &block.caption, next),
            B::Video(block) if !block.spoiler => {
                self.document(block.video_id, &block.caption, next)
            }
            B::List(block) => {
                if block.items.len() > 128 {
                    self.truncated = true;
                }
                RichMessageBlock::List {
                    ordered: false,
                    start: 1,
                    items: block
                        .items
                        .iter()
                        .take(128)
                        .map_while(|item| {
                            if !self.admit(next) {
                                return None;
                            }
                            Some(match item {
                                PageListItem::Text(t) => vec![self.text_block(&t.text, Paragraph, next + 1)],
                                PageListItem::Blocks(b) => self.blocks(&b.blocks, next + 1),
                            })
                        })
                        .collect(),
                }
            }
            B::OrderedList(block) => {
                if block.items.len() > 128 {
                    self.truncated = true;
                }
                RichMessageBlock::List {
                    ordered: true,
                    start: block.start.unwrap_or(1),
                    items: block
                        .items
                        .iter()
                        .take(128)
                        .map_while(|item| {
                            if !self.admit(next) {
                                return None;
                            }
                            Some(match item {
                                PageListOrderedItem::Text(t) => {
                                    vec![self.text_block(&t.text, Paragraph, next + 1)]
                                }
                                PageListOrderedItem::Blocks(b) => self.blocks(&b.blocks, next + 1),
                            })
                        })
                        .collect(),
                }
            }
            B::Details(block) => RichMessageBlock::Details {
                title: self.inlines(&block.title, next),
                open: block.open,
                blocks: self.blocks(&block.blocks, next),
            },
            _ => RichMessageBlock::Unsupported,
        };
        Some(result)
    }

    fn document(
        &mut self,
        id: i64,
        raw: &tl::enums::PageCaption,
        depth: usize,
    ) -> RichMessageBlock {
        let Some(document) = find_document(self.documents, id) else {
            return RichMessageBlock::Unsupported;
        };
        let tl::enums::PageCaption::Caption(raw) = raw;
        let name = document
            .attributes
            .iter()
            .find_map(|attr| match attr {
                tl::enums::DocumentAttribute::Filename(attr) => Some(attr.file_name.as_str()),
                _ => None,
            })
            .filter(|name| !name.trim().is_empty())
            .unwrap_or("Документ");
        let name = name.chars().take(255).collect();
        let size = document.size.max(0);
        let caption = self.captioned(&raw.text, &raw.credit, depth);
        RichMessageBlock::Document {
            document: RichDocument {
                id: id.to_string(),
                name,
                size,
                caption,
            },
        }
    }

    fn quote(
        &mut self,
        text: &tl::enums::RichText,
        caption: &tl::enums::RichText,
        depth: usize,
    ) -> RichMessageBlock {
        RichMessageBlock::Text {
            style: RichBlockStyle::Quote,
            content: self.captioned(text, caption, depth),
        }
    }

    fn captioned(
        &mut self,
        text: &tl::enums::RichText,
        caption: &tl::enums::RichText,
        depth: usize,
    ) -> Vec<RichInline> {
        let mut content = self.inlines(text, depth);
        if matches!(caption, tl::enums::RichText::TextEmpty) {
            return content;
        }
        let extra = self.inlines(caption, depth);
        if !content.is_empty() && !extra.is_empty() {
            content.extend(self.text_inline("\n", &[]));
        }
        content.extend(extra);
        content
    }

    fn text_block(
        &mut self,
        raw: &tl::enums::RichText,
        style: RichBlockStyle,
        depth: usize,
    ) -> RichMessageBlock {
        RichMessageBlock::Text {
            style,
            content: self.inlines(raw, depth),
        }
    }

    fn inlines(&mut self, raw: &tl::enums::RichText, depth: usize) -> Vec<RichInline> {
        let mut out = Vec::new();
        self.inline(raw, &mut Vec::new(), &mut out, depth);
        out
    }

    fn text_inline(&mut self, raw: &str, formats: &[Format]) -> Option<RichInline> {
        let mut length = 0;
        let text: String = raw
            .chars()
            .take_while(|character| {
                if character.len_utf16() > self.text_units {
                    self.truncated = true;
                    return false;
                }
                self.text_units -= character.len_utf16();
                length += character.len_utf16() as i32;
                true
            })
            .collect();
        if text.is_empty() {
            return None;
        }
        let entities = formats
            .iter()
            .filter_map(|(kind, target)| {
                if *kind == "url" && !is_safe_rich_url(&text) {
                    return None;
                }
                if let Some(target) = target {
                    let units = target.encode_utf16().count();
                    self.text_units = self.text_units.checked_sub(units)?;
                }
                Some(Entity {
                    kind: (*kind).to_owned(),
                    offset: 0,
                    length,
                    target: target.clone(),
                })
            })
            .collect();
        Some(RichInline::Text { text, entities })
    }

    fn inline(
        &mut self,
        raw: &tl::enums::RichText,
        styles: &mut Vec<Format>,
        out: &mut Vec<RichInline>,
        depth: usize,
    ) {
        use tl::enums::RichText as R;
        if !self.admit(depth) {
            return;
        }
        let styled = match raw {
            R::TextEmpty => return,
            R::TextPlain(t) => {
                out.extend(self.text_inline(&t.text, styles));
                return;
            }
            R::TextCustomEmoji(t) => {
                out.extend(self.text_inline(&t.alt, styles));
                return;
            }
            R::TextMath(t) => {
                out.extend(self.text_inline(&t.source, styles));
                return;
            }
            R::TextImage(_) => {
                out.extend(self.text_inline("[Изображение]", styles));
                return;
            }
            R::TextConcat(t) => {
                if depth == MAX_DEPTH {
                    if !t.texts.is_empty() {
                        self.truncated = true;
                    }
                    return;
                }
                for part in &t.texts {
                    if self.nodes == 0 {
                        self.truncated = true;
                        break;
                    }
                    self.inline(part, styles, out, depth + 1);
                }
                return;
            }
            R::TextButton(t) => {
                // A concealed button must not be pressable before its spoiler is revealed.
                if !self.interactive || styles.iter().any(|(style, _)| *style == "spoiler") {
                    self.inline(&t.text, styles, out, depth + 1);
                } else if let Some(button) = self.button(&t.text, &t.r#type, depth + 1) {
                    out.push(RichInline::Button { button });
                }
                return;
            }
            R::TextBold(t) => (&t.text, Some(("bold", None))),
            R::TextItalic(t) => (&t.text, Some(("italic", None))),
            R::TextUnderline(t) => (&t.text, Some(("underline", None))),
            R::TextStrike(t) => (&t.text, Some(("strike", None))),
            R::TextFixed(t) => (&t.text, Some(("code", None))),
            R::TextSpoiler(t) => (&t.text, Some(("spoiler", None))),
            R::TextUrl(t) => (
                &t.text,
                (Self::fits_payload(&t.url) && is_safe_rich_url(&t.url))
                    .then(|| ("textUrl", Some(t.url.clone()))),
            ),
            R::TextAutoUrl(t) => (&t.text, Some(("url", None))),
            R::TextEmail(t) => (
                &t.text,
                Some(("email", Some(t.email.chars().take(2048).collect()))),
            ),
            R::TextAutoEmail(t) => (&t.text, Some(("email", None))),
            R::TextPhone(t) => (
                &t.text,
                Some(("phone", Some(t.phone.chars().take(64).collect()))),
            ),
            R::TextAutoPhone(t) => (&t.text, Some(("phone", None))),
            R::TextMention(t) => (&t.text, Some(("mention", None))),
            R::TextMentionName(t) => (&t.text, Some(("mentionName", Some(t.user_id.to_string())))),
            R::TextHashtag(t) => (&t.text, Some(("hashtag", None))),
            R::TextBotCommand(t) => (&t.text, Some(("command", None))),
            R::TextCashtag(t) => (&t.text, None),
            R::TextSubscript(t) => (&t.text, Some(("subscript", None))),
            R::TextSuperscript(t) => (&t.text, Some(("superscript", None))),
            R::TextMarked(t) => (&t.text, Some(("marked", None))),
            R::TextAnchor(t) => (&t.text, None),
            R::TextBankCard(t) => (&t.text, None),
            R::TextDate(t) => (&t.text, None),
            R::TextDiff(t) => (&t.text, None),
            R::TextTonAddress(t) => (&t.text, None),
        };
        let restore = styles.len();
        styles.extend(styled.1);
        self.inline(styled.0, styles, out, depth + 1);
        styles.truncate(restore);
    }

    fn fits_payload(value: &str) -> bool {
        value.len() <= 2048 * 4 && value.chars().count() <= 2048
    }

    fn button(
        &mut self,
        label: &tl::enums::RichText,
        raw: &tl::enums::InlineButtonType,
        depth: usize,
    ) -> Option<InlineButton> {
        use tl::enums::InlineButtonType as B;
        if depth > MAX_DEPTH || self.nodes == 0 || self.text_units == 0 {
            self.truncated = true;
            return None;
        }
        let nodes = self.nodes.min(64);
        let text_units = self.text_units.min(160);
        let mut decoder = Self {
            nodes,
            text_units,
            documents: &[],
            interactive: false,
            truncated: false,
        };
        let parts = decoder.inlines(label, depth);
        self.nodes -= nodes - decoder.nodes;
        self.text_units -= text_units - decoder.text_units;
        self.truncated |= decoder.truncated;
        let mut text = String::new();
        for part in parts {
            if let RichInline::Text { text: fragment, entities } = part {
                // InlineButton has no entity field. Never flatten concealed text.
                if entities.iter().any(|entity| entity.kind == "spoiler") {
                    return Some(InlineButton {
                        kind: "other".to_owned(),
                        data: None,
                        text: String::new(),
                    });
                }
                text.push_str(&fragment);
            }
        }
        if text.is_empty() {
            return None;
        }
        let (kind, data) = match raw {
            B::Callback(callback) if !callback.requires_password && callback.data.len() <= 256 => {
                ("callback", Some(STANDARD.encode(&callback.data)))
            }
            B::Url(url) if Self::fits_payload(&url.url) && is_safe_rich_url(&url.url) => {
                ("url", Some(url.url.clone()))
            }
            B::Copy(copy) if Self::fits_payload(&copy.copy_text) => {
                ("copy", Some(copy.copy_text.clone()))
            }
            _ => ("other", None),
        };
        Some(InlineButton {
            kind: kind.to_owned(),
            data,
            text,
        })
    }
}

pub(crate) fn is_safe_rich_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        if trimmed.contains('\\') {
            return false;
        }
        return url::Url::parse(trimmed)
            .ok()
            .is_some_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host());
    }
    if let Some(rest) = lower.strip_prefix("tg://") {
        return !rest.is_empty() && rest.chars().any(|c| c.is_ascii_alphanumeric());
    }
    if let Some(rest) = lower.strip_prefix("mailto:").or_else(|| lower.strip_prefix("tel:")) {
        return !rest.is_empty();
    }
    false
}

pub(crate) fn find_document(
    documents: &[tl::enums::Document],
    id: i64,
) -> Option<&tl::types::Document> {
    documents
        .iter()
        .take(MAX_NODES)
        .find_map(|document| match document {
            tl::enums::Document::Document(document) if document.id == id => Some(document),
            _ => None,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(text: &str) -> tl::enums::RichText {
        tl::enums::RichText::TextPlain(tl::types::TextPlain {
            text: text.to_owned(),
        })
    }

    fn decode_blocks(blocks: Vec<tl::enums::PageBlock>) -> RichMessage {
        decode(&tl::enums::RichMessage::Message(tl::types::RichMessage {
            rtl: false,
            part: false,
            photos: vec![],
            documents: vec![],
            blocks,
        }))
    }

    #[test]
    fn quotes_preserve_caption_formatting_and_skip_empty_separators() {
        use tl::enums::{PageBlock as B, RichText as R};
        let caption = R::TextItalic(Box::new(tl::types::TextItalic { text: plain("🟢 A") }));
        let decoded = decode_blocks(vec![
            B::Blockquote(tl::types::PageBlockBlockquote {
                collapsed: false,
                text: plain("quote"),
                caption: caption.clone(),
            }),
            B::Pullquote(tl::types::PageBlockPullquote {
                text: plain("quote"),
                caption,
            }),
            B::Pullquote(tl::types::PageBlockPullquote {
                text: plain("alone"),
                caption: R::TextEmpty,
            }),
        ]);
        let blocks = serde_json::to_value(decoded.blocks).unwrap();
        for i in [0usize, 1] {
            let content = &blocks[i]["content"];
            assert_eq!(content[0]["text"], "quote");
            assert_eq!(content[1]["text"], "\n");
            assert_eq!(content[2]["text"], "🟢 A");
            assert_eq!(content[2]["entities"][0]["kind"], "italic");
            assert_eq!(content[2]["entities"][0]["length"], 4);
        }
        assert_eq!(blocks[2]["content"].as_array().unwrap().len(), 1);
        assert_eq!(decoded.partial, None);
    }

    #[test]
    fn clipped_button_rows_report_partial_only_when_truncated() {
        let row = |count| {
            let button = tl::enums::PageButton::Button(tl::types::PageButton {
                text: plain("Open"),
                style: None,
                r#type: tl::enums::InlineButtonType::Callback(tl::types::InlineButtonTypeCallback {
                    requires_password: false,
                    data: vec![1],
                }),
            });
            tl::enums::PageBlock::ButtonRow(tl::types::PageBlockButtonRow {
                align_left: false,
                align_right: false,
                align_center: false,
                buttons: vec![button; count],
            })
        };
        assert_eq!(decode_blocks(vec![row(16)]).partial, None);
        let clipped = decode_blocks(vec![row(17)]);
        assert_eq!(clipped.partial, Some(true));
        let RichMessageBlock::Buttons { buttons } = &clipped.blocks[0] else { panic!() };
        assert_eq!(buttons.len(), 16);
        let full_text = tl::enums::PageBlock::Paragraph(tl::types::PageBlockParagraph {
            text: plain(&"x".repeat(MAX_TEXT)),
        });
        assert_eq!(decode_blocks(vec![full_text, row(1)]).partial, Some(true));
    }

    #[test]
    fn formats_utf16_text_and_exports_only_clickable_button_data() {
        let raw = tl::enums::RichMessage::Message(tl::types::RichMessage {
            rtl: false,
            part: false,
            photos: vec![],
            documents: vec![],
            blocks: vec![tl::enums::PageBlock::Paragraph(
                tl::types::PageBlockParagraph {
                    text: tl::enums::RichText::TextConcat(tl::types::TextConcat {
                        texts: vec![
                            tl::enums::RichText::TextBold(Box::new(tl::types::TextBold {
                                text: plain("🟢 ok"),
                            })),
                            tl::enums::RichText::TextButton(Box::new(tl::types::TextButton {
                                text: plain("Открыть"),
                                style: None,
                                r#type: tl::enums::InlineButtonType::Callback(
                                    tl::types::InlineButtonTypeCallback {
                                        requires_password: false,
                                        data: vec![0, 255],
                                    },
                                ),
                            })),
                        ],
                    }),
                },
            )],
        });
        let actual = serde_json::to_value(decode(&raw)).unwrap();
        assert_eq!(
            actual["blocks"][0]["content"][0]["entities"][0]["length"],
            5
        );
        assert_eq!(actual["blocks"][0]["content"][1]["button"]["data"], "AP8=");
    }

    #[test]
    fn filters_unsafe_url_schemes_caps_deep_nesting_and_validates_markdown_limits() {
        // 1. TextUrl & URL button scheme filtering
        let make_url = |url: &str, label: &str| {
            tl::enums::RichText::TextUrl(Box::new(tl::types::TextUrl {
                text: plain(label),
                url: url.to_owned(),
                webpage_id: 0,
            }))
        };
        let make_btn = |url: &str, label: &str| {
            tl::enums::RichText::TextButton(Box::new(tl::types::TextButton {
                text: plain(label),
                style: None,
                r#type: tl::enums::InlineButtonType::Url(tl::types::InlineButtonTypeUrl {
                    url: url.to_owned(),
                }),
            }))
        };
        let raw = tl::enums::RichMessage::Message(tl::types::RichMessage {
            rtl: false,
            part: false,
            photos: vec![],
            documents: vec![],
            blocks: vec![tl::enums::PageBlock::Paragraph(
                tl::types::PageBlockParagraph {
                    text: tl::enums::RichText::TextConcat(tl::types::TextConcat {
                        texts: vec![
                            make_url("javascript:alert(1)", "badjs"),
                            make_url("file:///C:/Windows/win.ini", "badfile"),
                            make_url("https://safe.example/path", "goodhttps"),
                            make_btn("javascript:alert(2)", "badbtn"),
                            make_btn("https://btn.example/ok", "goodbtn"),
                        ],
                    }),
                },
            )],
        });
        let decoded = serde_json::to_value(decode(&raw)).unwrap();
        let serialized = decoded.to_string();
        assert!(!serialized.contains("javascript:"));
        assert!(!serialized.contains("file:///"));
        assert!(serialized.contains("https://safe.example/path"));
        assert!(serialized.contains("https://btn.example/ok"));

        // 2. Deep nesting (40 levels > MAX_DEPTH=12) truncates before reaching the leaf.
        let mut deep = plain("leaf");
        for _ in 0..40 {
            deep = tl::enums::RichText::TextBold(Box::new(tl::types::TextBold { text: deep }));
        }
        let deep_msg = tl::enums::RichMessage::Message(tl::types::RichMessage {
            rtl: false,
            part: false,
            photos: vec![],
            documents: vec![],
            blocks: vec![tl::enums::PageBlock::Paragraph(
                tl::types::PageBlockParagraph { text: deep },
            )],
        });
        let deep_out = decode(&deep_msg);
        assert_eq!(deep_out.blocks.len(), 1);
        assert!(
            !serde_json::to_value(&deep_out)
                .unwrap()
                .to_string()
                .contains("leaf"),
            "nesting past MAX_DEPTH must truncate deep leaf nodes"
        );

        // 3. prepare_markdown enforces UTF-16 code-unit limits (non-BMP emoji = 2 UTF-16 units, 4 UTF-8 bytes).
        assert_eq!(prepare_markdown("   ").unwrap_err().code, "MESSAGE_EMPTY");
        let exact_utf16_limit = "🚀".repeat(MAX_TEXT / 2);
        assert_eq!(exact_utf16_limit.encode_utf16().count(), MAX_TEXT);
        assert!(exact_utf16_limit.len() > MAX_TEXT);
        assert!(prepare_markdown(&exact_utf16_limit).is_ok());

        let over_utf16_limit = format!("{exact_utf16_limit}a");
        assert_eq!(over_utf16_limit.encode_utf16().count(), MAX_TEXT + 1);
        assert_eq!(
            prepare_markdown(&over_utf16_limit).unwrap_err().code,
            "MESSAGE_TOO_LONG"
        );
    }

    #[test]
    fn decode_page_strips_malformed_urls_and_marks_partial_on_truncation() {
        assert!(is_safe_rich_url("https://example.org/path?a=1"));
        assert!(is_safe_rich_url("tg://resolve?domain=telegram"));
        assert!(is_safe_rich_url("mailto:user@example.org"));
        assert!(is_safe_rich_url("tel:+1234567890"));
        assert!(!is_safe_rich_url("https://user:pass@"));
        assert!(!is_safe_rich_url("https://@@"));
        assert!(!is_safe_rich_url("https://:80"));
        assert!(!is_safe_rich_url("https://\\evil.com"));
        assert!(!is_safe_rich_url("tg://"));
        assert!(!is_safe_rich_url("mailto:"));
        assert!(!is_safe_rich_url("tel:"));
        assert!(!is_safe_rich_url("javascript:alert(1)"));

        let page = tl::types::Page {
            part: false,
            rtl: false,
            v2: true,
            url: "https://telegra.ph/test".to_owned(),
            blocks: vec![
                tl::enums::PageBlock::Header(tl::types::PageBlockHeader {
                    text: plain("Title"),
                }),
                tl::enums::PageBlock::Paragraph(tl::types::PageBlockParagraph {
                    text: tl::enums::RichText::TextUrl(Box::new(tl::types::TextUrl {
                        text: plain("bad"),
                        url: "https://user:pass@".to_owned(),
                        webpage_id: 0,
                    })),
                }),
                tl::enums::PageBlock::Paragraph(tl::types::PageBlockParagraph {
                    text: tl::enums::RichText::TextUrl(Box::new(tl::types::TextUrl {
                        text: plain("good"),
                        url: "https://telegra.ph/ok".to_owned(),
                        webpage_id: 0,
                    })),
                }),
            ],
            photos: vec![],
            documents: vec![],
            views: Some(7),
        };
        let out = decode_page(&page);
        assert_eq!(out.blocks.len(), 3);
        let json = serde_json::to_value(&out).unwrap().to_string();
        assert!(!json.contains("user:pass@"));
        assert!(json.contains("https://telegra.ph/ok"));
        assert_ne!(out.partial, Some(true));

        let huge_page = tl::types::Page {
            blocks: (0..=MAX_NODES)
                .map(|_| {
                    tl::enums::PageBlock::Paragraph(tl::types::PageBlockParagraph {
                        text: plain("x"),
                    })
                })
                .collect(),
            ..page
        };
        assert_eq!(decode_page(&huge_page).partial, Some(true));
    }
}
