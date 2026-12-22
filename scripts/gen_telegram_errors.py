#!/usr/bin/env python3
"""Generate the small, typed Telegram error catalog used by the frontend.

Usage: python scripts/gen_telegram_errors.py [--check]
"""
from __future__ import annotations
import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "scripts" / "telegram_errors.json"
TARGET = ROOT / "src" / "lib" / "telegramErrors.ts"
ALLOWED_CATEGORIES = {"retryable", "auth", "permission", "limit", "input", "general"}


def render(data: dict) -> str:
    messages = data.get("messages", {})
    if not isinstance(messages, dict) or not messages:
        raise SystemExit("telegram_errors.json must contain a non-empty messages object")
    clean = {}
    for code, item in messages.items():
        if not isinstance(code, str) or not code or not isinstance(item, dict):
            raise SystemExit(f"invalid error entry: {code!r}")
        ru, en, category = item.get("ru"), item.get("en"), item.get("category")
        if not all(isinstance(v, str) and v for v in (ru, en, category)):
            raise SystemExit(f"invalid translations/category for {code}")
        if category not in ALLOWED_CATEGORIES:
            raise SystemExit(f"invalid category for {code}: {category}")
        if ru == en:
            raise SystemExit(f"missing English translation for {code}")
        if set(re.findall(r"\{([a-zA-Z][a-zA-Z0-9_]*)\}", ru)) != set(re.findall(r"\{([a-zA-Z][a-zA-Z0-9_]*)\}", en)):
            raise SystemExit(f"placeholder mismatch for {code}")
        clean[code] = {"ru": ru, "en": en, "category": category}
    catalog = json.dumps(clean, ensure_ascii=False, indent=2)
    return f'''/* GENERATED FILE. Edit scripts/telegram_errors.json and run the generator. */

export type ErrorLocale = "ru" | "en";
export type ErrorCategory = "retryable" | "auth" | "permission" | "limit" | "input" | "general";
export type CatalogUiError = {{ code: string; message: string; waitSeconds: number | null }};
export type TelegramErrorEntry = {{ readonly ru: string; readonly en: string; readonly category: ErrorCategory }};

export const TELEGRAM_ERRORS = {catalog} as const satisfies Record<string, TelegramErrorEntry>;

function formatWait(seconds: number, locale: ErrorLocale): string {{
  if (locale === "en") {{
    if (seconds < 60) return `${{seconds}} s`;
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return `${{minutes}} min`;
    return `${{Math.ceil(minutes / 60)}} h`;
  }}
  if (seconds < 60) return `${{seconds}} с`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${{minutes}} мин`;
  return `${{Math.ceil(minutes / 60)}} ч`;
}}

/** Formats backend UiError values without adding an i18n runtime to the app. */
export function formatUiError(err: CatalogUiError, locale: ErrorLocale = "ru"): string {{
  const entry = (TELEGRAM_ERRORS as Record<string, TelegramErrorEntry>)[err.code];
  if (err.waitSeconds != null) {{
    if (entry) return entry[locale].replaceAll("{{duration}}", formatWait(err.waitSeconds, locale));
    return locale === "en"
      ? `Telegram asks you to wait ${{formatWait(err.waitSeconds, locale)}} before trying again.`
      : `Telegram просит подождать ${{formatWait(err.waitSeconds, locale)}} перед следующей попыткой.`;
  }}
  if (entry?.[locale].includes("{{duration}}")) {{
    return entry[locale].replaceAll("{{duration}}", locale === "en" ? "a little while" : "некоторое время");
  }}
  if (err.code === "PARTIAL_DELETE" || err.code === "PARTIAL_DELETE_CACHE_FAILED") {{
    const deleted = /^Удалено (\\d+) из (\\d+) сообщений(?:[:,.]|$)/.exec(err.message);
    if (deleted) {{
      if (err.code === "PARTIAL_DELETE_CACHE_FAILED") return locale === "en"
        ? `Deleted ${{deleted[1]}} of ${{deleted[2]}} messages, but the local list did not update. Refresh it.`
        : `Удалено ${{deleted[1]}} из ${{deleted[2]}} сообщений, но локальный список не обновился. Обновите его.`;
      return locale === "en"
        ? `Deleted ${{deleted[1]}} of ${{deleted[2]}} messages. Some messages could not be deleted.`
        : `Удалено ${{deleted[1]}} из ${{deleted[2]}} сообщений. Некоторые сообщения не удалось удалить.`;
    }}
  }}
  if (entry) return entry[locale];
  // RPC and backend messages are not a stable user interface. They may be
  // English, expose implementation detail, or change without a release. Keep
  // the stable code visible so support can diagnose the failure without
  // surfacing the raw internal message to everyone.
  const code = /^[A-Z][A-Z0-9_]{{0,63}}$/.test(err.code) ? err.code : "UNKNOWN_ERROR";
  return locale === "en"
    ? `The action failed. Try again. Error code: ${{code}}`
    : `Не удалось выполнить действие. Повторите. Код ошибки: ${{code}}`;
}}

export function errorCategory(code: string): ErrorCategory | null {{
  return (TELEGRAM_ERRORS as Record<string, TelegramErrorEntry>)[code]?.category ?? null;
}}
'''


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    data = json.loads(SOURCE.read_text(encoding="utf-8"))
    output = render(data)
    if args.check:
        current = TARGET.read_text(encoding="utf-8") if TARGET.exists() else ""
        if current != output:
            print(f"stale generated file: {TARGET.relative_to(ROOT)}")
            return 1
        print("telegram error catalog is up to date")
        return 0
    TARGET.write_text(output, encoding="utf-8")
    print(f"generated {TARGET.relative_to(ROOT)} from {SOURCE.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

