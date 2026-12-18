//! Two-step Stars checkout for a signed gift currently listed for resale.

use crate::{actions, chats, commands::ensure_main_window, error::UiError, tg::Telegram};
use grammers_client::{InvocationError, tl};
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};

static QUOTE_SEQUENCE: AtomicU64 = AtomicU64::new(1);
use std::time::{Duration, Instant};
use tauri::State;

const QUOTE_LIFETIME: Duration = Duration::from_secs(5 * 60);
const MAX_COMMENT_UNITS: usize = 128;

#[derive(Default)]
pub(crate) struct GiftCheckouts(Mutex<CheckoutState>);

#[derive(Default)]
struct CheckoutState {
    quotes: FxHashMap<String, Checkout>,
    latest_accepted: FxHashMap<String, u64>,
    submitting: FxHashSet<(i64, String)>,
}

struct Checkout {
    token: String,
    generation: u64,
    expires: Instant,
    slug_key: String,
    invoice: tl::enums::InputInvoice,
    form_id: i64,
}

impl GiftCheckouts {
    /// Drops quotes that belong to a retired account lifecycle. Keep
    /// `submitting` entries: an ambiguous Stars RPC must continue blocking a
    /// duplicate payment even if the account logs out before the process exits.
    pub(crate) fn forget_slot(&self, slot: &str) {
        let mut active = self.0.lock();
        active.quotes.remove(slot);
        active.latest_accepted.remove(slot);
    }

    fn add(
        &self,
        slot: String,
        account: i64,
        checkout: Checkout,
        sequence: u64,
    ) -> Result<(), UiError> {
        let mut active = self.0.lock();
        let now = Instant::now();
        active.quotes.retain(|_, entry| entry.expires > now);
        if active
            .submitting
            .contains(&(account, checkout.slug_key.clone()))
        {
            return Err(uncertain_payment());
        }
        let latest = active.latest_accepted.entry(slot.clone()).or_default();
        if sequence <= *latest {
            return Err(UiError::new(
                "GIFT_QUOTE_EXPIRED",
                "Запросите актуальную цену подарка",
            ));
        }
        *latest = sequence;
        active.quotes.insert(slot, checkout);
        Ok(())
    }

    fn consume(
        &self,
        slot: &str,
        account: i64,
        generation: u64,
        token: &str,
    ) -> Result<Checkout, UiError> {
        let expired = || UiError::new("GIFT_QUOTE_EXPIRED", "Запросите актуальную цену подарка");
        let mut active = self.0.lock();
        let checkout = active.quotes.get(slot).ok_or_else(expired)?;
        if checkout.token != token
            || checkout.generation != generation
            || checkout.expires <= Instant::now()
        {
            return Err(expired());
        }
        let key = (account, checkout.slug_key.clone());
        if !active.submitting.insert(key) {
            return Err(uncertain_payment());
        }
        active.quotes.remove(slot).ok_or_else(expired)
    }

    fn release(&self, account: i64, slug_key: String) {
        let mut active = self.0.lock();
        active.submitting.remove(&(account, slug_key));
    }
}

fn uncertain_payment() -> UiError {
    UiError::new(
        "GIFT_PAYMENT_UNCERTAIN",
        "Проверьте историю Telegram Stars. Повторная оплата этого подарка заблокирована до перезапуска project_alpha",
    )
}

fn payment_was_rejected(error: &InvocationError) -> bool {
    matches!(error, InvocationError::Rpc(rpc) if matches!(rpc.name.as_str(),
        "BALANCE_TOO_LOW" | "FORM_EXPIRED" | "STARS_FORM_AMOUNT_MISMATCH" |
        "STARGIFT_NOT_FOUND" | "STARGIFT_USAGE_LIMITED" | "STARGIFT_OWNER_INVALID" |
        "STARGIFT_SLUG_INVALID" | "TO_ID_INVALID" | "USER_ID_INVALID" | "PEER_ID_INVALID" |
        "PRECHECKOUT_FAILED" | "API_GIFT_RESTRICTED_UPDATE_APP" | "FORM_UNSUPPORTED"
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GiftQuote {
    token: String,
    slug: String,
    stars: String,
    expires_in_seconds: u64,
}

fn gift_slug(value: &str) -> Result<&str, UiError> {
    let value = value.trim();
    let slug = value
        .strip_prefix("https://t.me/nft/")
        .or_else(|| value.strip_prefix("t.me/nft/"))
        .or_else(|| value.strip_prefix("tg://nft?slug="))
        .unwrap_or(value);
    let valid = slug.len() <= 120
        && slug.rsplit_once('-').is_some_and(|(name, number)| {
            !name.is_empty()
                && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                && !number.is_empty()
                && number.bytes().all(|c| c.is_ascii_digit())
        });
    if valid {
        Ok(slug)
    } else {
        Err(UiError::new(
            "GIFT_LINK_INVALID",
            "Вставьте ссылку на коллекционный подарок t.me/nft/…",
        ))
    }
}

fn stars_for_form(form: tl::enums::payments::PaymentForm) -> Result<(i64, i64), UiError> {
    let tl::enums::payments::PaymentForm::StarGift(form) = form else {
        return Err(UiError::new(
            "GIFT_PAYMENT_UNSUPPORTED",
            "Этот подарок нельзя оплатить звёздами",
        ));
    };
    let tl::enums::Invoice::Invoice(invoice) = form.invoice;
    let sum = invoice.prices.iter().try_fold(0i64, |total, price| {
        let tl::enums::LabeledPrice::Price(price) = price;
        total.checked_add(price.amount)
    });
    match (invoice.currency.as_str(), sum) {
        ("XTR", Some(stars)) if stars > 0 => Ok((form.form_id, stars)),
        _ => Err(UiError::new(
            "GIFT_PAYMENT_UNSUPPORTED",
            "Этот подарок нельзя оплатить звёздами",
        )),
    }
}

#[tauri::command]
pub(crate) async fn quote_signed_gift(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    checkouts: State<'_, GiftCheckouts>,
    slot: String,
    recipient_id: i64,
    gift_link: String,
    comment: String,
) -> Result<GiftQuote, UiError> {
    ensure_main_window(&window)?;
    let slug = gift_slug(&gift_link)?.to_owned();
    if recipient_id <= 0 {
        return Err(UiError::new(
            "GIFT_RECIPIENT_INVALID",
            "Выберите пользователя",
        ));
    }
    let trimmed_comment = comment.trim();
    if trimmed_comment.len() > 2048 {
        return Err(UiError::new(
            "GIFT_COMMENT_LONG",
            "Комментарий к подарку слишком длинный",
        ));
    }
    let (text, entities) = crate::markup::parse(trimmed_comment);
    if text.encode_utf16().count() > MAX_COMMENT_UNITS {
        return Err(UiError::new(
            "GIFT_COMMENT_LONG",
            "Комментарий к подарку слишком длинный",
        ));
    }
    let sequence = QUOTE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let handles = actions::handles_for_action(&tg, Some(&slot)).await?;
    let recipient = chats::resolve_peer(&handles, recipient_id).await?;
    let invoice: tl::enums::InputInvoice = tl::types::InputInvoiceStarGiftResale {
        ton: false,
        show_name: true,
        slug: slug.clone(),
        to_id: (&recipient).into(),
        message: (!text.trim().is_empty())
            .then(|| tl::types::TextWithEntities { text, entities }.into()),
    }
    .into();
    let form = handles
        .client
        .invoke(&tl::functions::payments::GetPaymentForm {
            invoice: invoice.clone(),
            theme_params: None,
        })
        .await?;
    let (form_id, stars) = stars_for_form(form)?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "Аккаунт уже недоступен"));
    }
    let random = actions::generate_random_ids(2);
    let token = format!("{:016x}{:016x}", random[0] as u64, random[1] as u64);
    let checkout = Checkout {
        token: token.clone(),
        generation: handles.generation,
        expires: Instant::now() + QUOTE_LIFETIME,
        slug_key: slug.to_ascii_lowercase(),
        invoice,
        form_id,
    };
    tg.slot_generation_guard(&handles.slot, handles.generation)
        .run_if_current(|| checkouts.add(handles.slot.clone(), handles.self_id, checkout, sequence))
        .ok_or_else(|| UiError::new("ACCOUNT_GONE", "Аккаунт уже недоступен"))??;
    Ok(GiftQuote {
        token,
        slug,
        stars: stars.to_string(),
        expires_in_seconds: QUOTE_LIFETIME.as_secs(),
    })
}

#[tauri::command]
pub(crate) async fn confirm_signed_gift(
    window: tauri::Window,
    tg: State<'_, Telegram>,
    checkouts: State<'_, GiftCheckouts>,
    slot: String,
    token: String,
) -> Result<(), UiError> {
    ensure_main_window(&window)?;
    let handles = actions::handles_for_action(&tg, Some(&slot)).await?;
    if !tg.slot_is_current(&handles.slot, handles.generation) {
        return Err(UiError::new("ACCOUNT_GONE", "Аккаунт уже недоступен"));
    }
    let checkout = checkouts.consume(&slot, handles.self_id, handles.generation, &token)?;
    let result = handles
        .client
        .invoke(&tl::functions::payments::SendStarsForm {
            invoice: checkout.invoice,
            form_id: checkout.form_id,
        })
        .await;
    match result {
        Ok(tl::enums::payments::PaymentResult::Result(_)) => {
            checkouts.release(handles.self_id, checkout.slug_key);
            Ok(())
        }
        Ok(tl::enums::payments::PaymentResult::PaymentVerificationNeeded(verification)) => Err(
            UiError::new("GIFT_PAYMENT_VERIFICATION_NEEDED", verification.url),
        ),
        Err(err) if payment_was_rejected(&err) => {
            checkouts.release(handles.self_id, checkout.slug_key);
            Err(err.into())
        }
        _ => Err(uncertain_payment()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_a_resale_slug_and_rejects_unrelated_or_lookalike_urls() {
        assert_eq!(
            gift_slug(" https://t.me/nft/PlushPepe-135 ").unwrap(),
            "PlushPepe-135"
        );
        for invalid in [
            "https://t.me.example/nft/PlushPepe-135",
            "t.me/nft/../O-1",
            "OnlyName",
            "t.me/nft/Gift-10?bad=yes",
        ] {
            assert!(gift_slug(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn quote_is_bound_to_the_account_generation_and_can_only_be_used_once() {
        let checkouts = GiftCheckouts::default();
        let make_quote = || Checkout {
            token: "token".to_owned(),
            generation: 7,
            expires: Instant::now() + QUOTE_LIFETIME,
            slug_key: "gift-1".to_owned(),
            invoice: tl::types::InputInvoiceStarGiftResale {
                slug: "Gift-1".to_owned(),
                ton: false,
                show_name: true,
                to_id: tl::enums::InputPeer::PeerSelf,
                message: None,
            }
            .into(),
            form_id: 8,
        };
        checkouts
            .add("111".to_owned(), 42, make_quote(), 1)
            .unwrap();
        assert!(checkouts.consume("222", 42, 7, "token").is_err());
        assert!(checkouts.consume("111", 42, 8, "token").is_err());
        assert!(checkouts.consume("111", 42, 7, "other").is_err());
        assert_eq!(checkouts.consume("111", 42, 7, "token").unwrap().form_id, 8);
        assert!(checkouts.consume("111", 42, 7, "token").is_err());
        assert!(
            checkouts
                .add("222".to_owned(), 42, make_quote(), 2)
                .is_err()
        );
        assert!(checkouts.add("333".to_owned(), 99, make_quote(), 3).is_ok());
        checkouts.release(42, "gift-1".to_owned());
        assert!(checkouts.add("222".to_owned(), 42, make_quote(), 4).is_ok());
    }

    #[test]
    fn forgetting_a_slot_drops_its_quote_without_clearing_other_slots() {
        let checkouts = GiftCheckouts::default();
        let make_quote = |token: &str| Checkout {
            token: token.to_owned(),
            generation: 7,
            expires: Instant::now() + QUOTE_LIFETIME,
            slug_key: format!("{token}-gift"),
            invoice: tl::types::InputInvoiceStarGiftResale {
                slug: format!("{token}-Gift"),
                ton: false,
                show_name: true,
                to_id: tl::enums::InputPeer::PeerSelf,
                message: None,
            }
            .into(),
            form_id: 8,
        };
        checkouts
            .add("111".to_owned(), 42, make_quote("one"), 1)
            .unwrap();
        checkouts
            .add("222".to_owned(), 84, make_quote("two"), 2)
            .unwrap();

        checkouts.forget_slot("111");

        assert!(checkouts.consume("111", 42, 7, "one").is_err());
        assert_eq!(checkouts.consume("222", 84, 7, "two").unwrap().form_id, 8);
    }
}
