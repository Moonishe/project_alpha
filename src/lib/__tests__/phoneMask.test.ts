import { describe, expect, it } from "vitest";
import { formatMaskedPhone } from "../phoneMask";

describe("formatMaskedPhone", () => {
  it("shows full number when off or revealed", () => {
    expect(formatMaskedPhone("79991234567", "off")).toBe("+79991234567");
    expect(formatMaskedPhone("+79991234567", "spoiler", true)).toBe("+79991234567");
    expect(formatMaskedPhone("79991234567", "hidden", true)).toBe("+79991234567");
  });

  it("masks digits in spoiler mode while keeping country prefix readable", () => {
    const masked = formatMaskedPhone("79991234567", "spoiler", false);
    expect(masked.startsWith("+79 ")).toBe(true);
    expect(masked).not.toContain("1234567");
    expect(masked).toContain("•");
  });

  it("replaces phone text cleanly in hidden mode and handles empty values", () => {
    expect(formatMaskedPhone("79991234567", "hidden", false)).toBe("Номер скрыт");
    expect(formatMaskedPhone("", "spoiler")).toBe("");
  });
});
