import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = path.join(root, "scripts", "telegram_errors.json");
const targetPath = path.join(root, "src", "lib", "telegramErrors.ts");
const allowedCategories = new Set(["retryable", "auth", "permission", "limit", "input", "general"]);

const source = JSON.parse(await readFile(sourcePath, "utf8"));
const messages = source?.messages;
if (!messages || typeof messages !== "object" || Array.isArray(messages) || Object.keys(messages).length === 0) {
  throw new Error("telegram_errors.json must contain a non-empty messages object");
}

const clean = {};
for (const [code, item] of Object.entries(messages)) {
  if (!code || !item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error(`invalid error entry: ${code}`);
  }
  const { ru, en, category } = item;
  if (![ru, en, category].every((value) => typeof value === "string" && value.length > 0)) {
    throw new Error(`invalid translations/category for ${code}`);
  }
  if (!allowedCategories.has(category)) throw new Error(`invalid category for ${code}: ${category}`);
  if (ru === en) throw new Error(`missing English translation for ${code}`);
  const placeholders = (text) => new Set([...text.matchAll(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g)].map((match) => match[1]));
  if (JSON.stringify([...placeholders(ru)].sort()) !== JSON.stringify([...placeholders(en)].sort())) {
    throw new Error(`placeholder mismatch for ${code}`);
  }
  clean[code] = { ru, en, category };
}

const target = await readFile(targetPath, "utf8");
const match = target.match(/export const TELEGRAM_ERRORS = (\{[\s\S]*?\}) as const satisfies Record<string, TelegramErrorEntry>;/);
if (!match) throw new Error("telegramErrors.ts has no generated TELEGRAM_ERRORS catalog");
const generated = JSON.parse(match[1]);
if (JSON.stringify(generated) !== JSON.stringify(clean)) {
  throw new Error("stale generated file: src/lib/telegramErrors.ts (run the Telegram error generator)");
}

process.stdout.write("telegram error catalog is up to date\n");
