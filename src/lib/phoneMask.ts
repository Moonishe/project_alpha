export const HIDE_PHONE_MODES = ["off", "spoiler", "hidden"] as const;
export type HidePhoneMode = (typeof HIDE_PHONE_MODES)[number];

/**
 * Formats a phone number according to `hidePhoneMode`:
 * - `"off"` or `revealed`: full `+digits`
 * - `"hidden"`: generic `"Номер скрыт"`
 * - `"spoiler"`: keeps `+` and first 1–2 country digits visible and masks the rest with `•`
 */
export function formatMaskedPhone(
  phone: string,
  mode: HidePhoneMode,
  revealed = false,
): string {
  const digits = phone.trim().replace(/^\+/, "");
  if (!digits) return "";
  if (mode === "off" || revealed) return `+${digits}`;
  if (mode === "hidden") return "Номер скрыт";

  const visiblePrefixLen = digits.length > 6 ? 2 : 1;
  const prefix = digits.slice(0, visiblePrefixLen);
  const restLen = Math.max(2, digits.length - visiblePrefixLen);
  const maskedGroups: string[] = [];
  for (let i = 0; i < restLen; i += 3) {
    maskedGroups.push("•".repeat(Math.min(3, restLen - i)));
  }
  return `+${prefix} ${maskedGroups.join(" ")}`;
}
