import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";
import RichMessageBlocks from "../RichMessageBlocks.svelte";
import type { RichMessage } from "../richMessage";

afterEach(cleanup);

it("renders headings, inline controls and a document using its own id", async () => {
  const rich: RichMessage = {
    rtl: false,
    blocks: [
      { kind: "text", style: "heading", content: [{ kind: "text", text: "План встречи", entities: [] }] },
      { kind: "text", style: "paragraph", content: [
        { kind: "text", text: "Выберите время ", entities: [] },
        { kind: "button", button: { text: "Голосовать", kind: "callback", data: "b2s=" } },
      ] },
      { kind: "document", document: { id: "9223372036854775807", name: "План.pdf", size: 512, caption: [] } },
    ],
  };
  const onbutton = vi.fn();
  const ondocument = vi.fn();
  const view = render(RichMessageBlocks, {
    rich,
    onbutton,
    ondocument,
    onlink: vi.fn(),
    onmention: vi.fn(),
    onmentionid: vi.fn(),
  });
  expect(view.getByRole("heading", { name: "План встречи" })).toBeTruthy();
  await fireEvent.click(view.getByRole("button", { name: "Голосовать" }));
  expect(onbutton).toHaveBeenCalledWith({ text: "Голосовать", kind: "callback", data: "b2s=" }, "rich:1:1");
  await fireEvent.click(view.getByRole("button", { name: /План\.pdf/ }));
  expect(ondocument).toHaveBeenCalledWith(rich.blocks[2].kind === "document" ? rich.blocks[2].document : null);
});
