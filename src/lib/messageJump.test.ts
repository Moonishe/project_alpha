import { expect, it } from "vitest";
import { jumpForPane, messageJump } from "./messageJump";

it("isolates a pending profile jump from a different chat, topic or account", () => {
  const dest = messageJump("Alice", -123, 42);
  expect(jumpForPane(dest, "Alice", -123, null)).toBe(dest);
  expect(jumpForPane(dest, "Bob", -123, null)).toBeNull();
  expect(jumpForPane(dest, "Alice", 234, null)).toBeNull();
  expect(jumpForPane(dest, "Alice", -123, 1)).toBeNull();
  expect(jumpForPane(messageJump("Alice", -123, 42, 1), "Alice", -123, null)).toBeNull();
  expect(messageJump("Alice", -123, 42)).not.toBe(dest);
});

it.each([undefined, null, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN])("ordinary navigation or invalid id %s cancels the request", id => {
  expect(messageJump("Alice", -123, id)).toBeNull();
});
