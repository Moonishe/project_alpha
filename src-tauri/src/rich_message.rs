//! Presentation data for Telegram's rich message blocks. Never exports file references or service HTML.

use crate::error::UiError;
use crate::store::chats::{Entity, InlineButton};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use grammers_client::tl;
use serde::{Deserialize, Serialize};

const MAX_DEPTH: usize = 12;
const MAX_NODES: usize = 1024;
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
    let mut decoder = Decoder {
        nodes: MAX_NODES,
        text_units: MAX_TEXT,
        documents: &raw.documents,
        interactive: true,
    };
    let blocks = decoder.blocks(&raw.blocks, 0);
    RichMessage {
        rtl: raw.rtl,
        partial: raw.part.then_some(true),
        blocks,
    }
}

struct Decoder<'a> {
    nodes: usize,
    text_units: usize,
    documents: &'a [tl::enums::Document],
    interactive: bool,
}

type Format = (&'static str, Option<String>);

impl Decoder<'_> {
    fn admit(&mut self, depth: usize) -> bool {
        if self.nodes == 0 || depth > MAX_DEPTH {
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
        use RichBlockStyle::{Code, Heading, Paragraph, Quote};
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
            B::Blockquote(block) => self.text_block(&block.text, Quote, next),
            B::Pullquote(block) => self.text_block(&block.text, Quote, next),
            B::Math(block) => RichMessageBlock::Text {
                style: Code,
                content: self
                    .text_inline(&block.source, &[("math", None)])
                    .into_iter()
                    .collect(),
            },
            B::Divider => RichMessageBlock::Divider,
            B::Anchor(_) => return None,
            B::ButtonRow(block) => RichMessageBlock::Buttons {
                buttons: block
                    .buttons
                    .iter()
                    .take(16)
                    .map(|raw| {
                        let tl::enums::PageButton::Button(raw) = raw;
                        Self::button(&raw.text, &raw.r#type)
                    })
                    .collect(),
            },
            B::Document(block) => self.document(block.document_id, &block.caption, next),
            B::Audio(block) => self.document(block.audio_id, &block.caption, next),
            B::Video(block) if !block.spoiler => {
                self.document(block.video_id, &block.caption, next)
            }
            B::List(block) => RichMessageBlock::List {
                ordered: false,
                start: 1,
                items: block
                    .items
                    .iter()
                    .take(128)
                    .map(|item| match item {
                        PageListItem::Text(t) => vec![self.text_block(&t.text, Paragraph, next)],
                        PageListItem::Blocks(b) => self.blocks(&b.blocks, next),
                    })
                    .collect(),
            },
            B::OrderedList(block) => RichMessageBlock::List {
                ordered: true,
                start: block.start.unwrap_or(1),
                items: block
                    .items
                    .iter()
                    .take(128)
                    .map(|item| match item {
                        PageListOrderedItem::Text(t) => {
                            vec![self.text_block(&t.text, Paragraph, next)]
                        }
                        PageListOrderedItem::Blocks(b) => self.blocks(&b.blocks, next),
                    })
                    .collect(),
            },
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
        let mut caption = self.inlines(&raw.text, depth);
        let credit = self.inlines(&raw.credit, depth);
        if !caption.is_empty() && !credit.is_empty() {
            caption.extend(self.text_inline("\n", &[]));
        }
        caption.extend(credit);
        RichMessageBlock::Document {
            document: RichDocument {
                id: id.to_string(),
                name,
                size,
                caption,
            },
        }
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
            .map(|(kind, target)| Entity {
                kind: (*kind).to_owned(),
                offset: 0,
                length,
                target: target.clone(),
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
                for part in &t.texts {
                    if self.nodes == 0 {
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
                } else {
                    out.push(RichInline::Button {
                        button: Self::button(&t.text, &t.r#type),
                    });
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
                Some(("textUrl", Some(t.url.chars().take(2048).collect()))),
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

    fn button(label: &tl::enums::RichText, raw: &tl::enums::InlineButtonType) -> InlineButton {
        use tl::enums::InlineButtonType as B;
        let mut decoder = Self {
            nodes: 64,
            text_units: 160,
            documents: &[],
            interactive: false,
        };
        let text: String = decoder
            .inlines(label, MAX_DEPTH / 2)
            .into_iter()
            .filter_map(|part| match part {
                RichInline::Text { text, .. } => Some(text),
                RichInline::Button { .. } => None,
            })
            .collect();
        let (kind, data) = match raw {
            B::Callback(callback) if !callback.requires_password && callback.data.len() <= 256 => {
                ("callback", Some(STANDARD.encode(&callback.data)))
            }
            B::Url(url) => ("url", Some(url.url.chars().take(2048).collect())),
            B::Copy(copy) => ("copy", Some(copy.copy_text.chars().take(2048).collect())),
            _ => ("other", None),
        };
        InlineButton {
            kind: kind.to_owned(),
            data,
            text,
        }
    }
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
}
