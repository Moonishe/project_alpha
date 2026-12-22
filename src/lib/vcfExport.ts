import type { Contact } from "./ipc";
import { sanitizeDisplayLabel } from "./textSanitize";

type VcfContact = Omit<Contact, "phone" | "username"> & {
  phone?: string | null;
  username?: string | null;
};

export function escapeVcardValue(raw: string): string {
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

export function buildContactsVcf(contacts: readonly VcfContact[]): string {
  const cards: string[] = [];
  for (const contact of contacts) {
    const cleanName = sanitizeDisplayLabel(contact.title).trim() || `Contact ${contact.id}`;
    const fn = escapeVcardValue(cleanName);
    const lines = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      `FN:${fn}`,
      `N:;${fn};;;`,
    ];
    const rawPhone = typeof contact.phone === "string" ? contact.phone.trim() : "";
    const digits = rawPhone.replace(/\D/g, "");
    if (digits) {
      lines.push(`TEL;TYPE=CELL:+${digits}`);
    }
    const notes: string[] = [`Telegram ID: ${contact.id}`];
    if (typeof contact.username === "string" && contact.username.trim()) {
      notes.push(`@${contact.username.trim().replace(/^@/, "")}`);
    }
    lines.push(`NOTE:${escapeVcardValue(notes.join(" · "))}`);
    lines.push(`X-TELEGRAM-ID:${contact.id}`);
    lines.push("END:VCARD");
    cards.push(lines.join("\r\n"));
  }
  return cards.join("\r\n");
}

export function downloadContactsVcf(
  contacts: readonly VcfContact[],
  filename = "project_alpha-contacts.vcf",
  allowExport = true,
): boolean {
  if (!allowExport || typeof document === "undefined" || contacts.length === 0) return false;
  const vcf = buildContactsVcf(contacts);
  const blob = new Blob([vcf], { type: "text/vcard;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
