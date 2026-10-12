import { describe, expect, it } from "vitest";
import { sanitizePrompt } from "../src/daemon/promptText.js";

describe("sanitizePrompt", () => {
  it("keeps ordinary text, unicode and spaces", () => {
    expect(sanitizePrompt("fix the bug in ünïcødé 🚀 please")).toBe("fix the bug in ünïcødé 🚀 please");
  });

  it("turns line breaks and tabs into spaces so they cannot submit or autocomplete", () => {
    expect(sanitizePrompt("line one\r\nline two\nthree\rfour\tfive")).toBe("line one line two three four five");
  });

  it("removes escape sequences and other control bytes", () => {
    expect(sanitizePrompt("a\u001b[Bb\u0003c\u0004d\u007fe\u0000f")).toBe("a[Bbcdef");
  });

  it("removes C1 controls such as the 8-bit CSI", () => {
    expect(sanitizePrompt("a\u009b31mb\u0085c")).toBe("a31mbc");
  });
});
