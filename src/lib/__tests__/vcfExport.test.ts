import { describe, expect, it } from "vitest";
import { buildContactsVcf, escapeVcardValue } from "../vcfExport";

describe("vcfExport", () => {
  it("escapes vCard special characters", () => {
    expect(escapeVcardValue("Doe; John, Jr.\\dev\nline2")).toBe("Doe\\; John\\, Jr.\\\\dev\\nline2");
  });

  it("builds valid vCard 3.0 entries from contacts", () => {
    const vcf = buildContactsVcf([
      { id: 101, title: "Alice, Dev;1\u202E", photoId: null, presence: null, phone: "+79991112233", username: "alicedev" },
      { id: 202, title: "", photoId: null, presence: null },
    ]);
    expect(vcf).toContain("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Alice\\, Dev\\;1\r\n");
    expect(vcf).toContain("TEL;TYPE=CELL:+79991112233\r\n");
    expect(vcf).toContain("NOTE:Telegram ID: 101 · @alicedev\r\n");
    expect(vcf).toContain("FN:Contact 202\r\n");
    expect(vcf.endsWith("END:VCARD")).toBe(true);
  });
});
