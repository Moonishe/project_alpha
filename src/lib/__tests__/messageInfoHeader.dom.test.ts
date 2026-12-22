import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/svelte";
import { makeMessage } from "../test-setup/fixtures";
import MessageInfoModal from "../MessageInfoModal.svelte";
import { MAX_HEADER_READ_BYTES as limit } from "../metadataStrip";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());
afterEach(() => vi.unstubAllGlobals());

function modalProps(techOpen = true, id = 73) {
  return {
    info: {
      message: makeMessage(id, { kind: "file", mediaPath: "fixture.jpg" }),
      readAt: null, lastSeen: null, participants: [], reactions: [], reactionsTotal: 0,
      reactionsNextOffset: null, reactionsLoadingMore: false, reactionsError: "", reactionsPartial: false,
      loadingExtra: false, techOpen, techLoading: false, techError: "", techDetails: null, exportBusy: false,
    },
    peerId: 7, dialogKind: "user", readOutboxMax: 0, deletedAtLabel: "", resolvePeerTitle: () => "",
    onclose: vi.fn(), oncopy: vi.fn(), onloadmorereactions: vi.fn(), ontoggletech: vi.fn(), oncopyjson: vi.fn(),
  };
}

async function inspect(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  const view = render(MessageInfoModal, { props: modalProps() });
  const button = await view.findByRole("button", { name: /Проверить EXIF/ });
  expect(fetchMock).not.toHaveBeenCalled();
  await fireEvent.click(button);
  await vi.waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  return { view, fetchMock };
}

function jpeg(size: number) {
  const data = new Uint8Array(size);
  data.set([0xff, 0xd8, 0xff, 0xd9]);
  return data;
}

it("keeps the inspected header across toggles only for the same message", async () => {
  const { view, fetchMock } = await inspect(new Response(jpeg(16)));
  await view.rerender(modalProps(false));
  expect(view.queryByText("JPEG")).toBeNull();
  await view.rerender(modalProps());
  expect(view.getByText("JPEG")).toBeTruthy();
  const next = modalProps(true, 74);
  await view.rerender(next);
  expect(view.queryByText("JPEG")).toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
  await fireEvent.click(view.getByTitle("Скопировать ID сообщения"));
  expect(next.oncopy).toHaveBeenCalledWith("74", "ID сообщения скопирован", expect.any(MouseEvent));
});

it("announces loading of additional message details", async () => {
  const props = modalProps(false);
  props.info.loadingExtra = true;
  const view = render(MessageInfoModal, { props });
  expect(view.getByRole("status").textContent).toContain("Загрузка сведений");
  await view.rerender({ ...props, info: { ...props.info, loadingExtra: false } });
  expect(view.getByRole("status").textContent?.trim()).toBe("");
});

it("cancels header reads on message changes and unmount, even if a response arrives late", async () => {
  let reply!: (response: Response) => void;
  const fetchMock = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>((resolve) => { reply = resolve; }));
  vi.stubGlobal("fetch", fetchMock);
  const view = render(MessageInfoModal, { props: modalProps() });
  await fireEvent.click(await view.findByRole("button", { name: /Проверить EXIF/ }));
  await view.rerender(modalProps(true, 74));
  expect(fetchMock.mock.calls[0][1].signal?.aborted).toBe(true);
  const cancel = vi.fn();
  reply(new Response(new ReadableStream({ cancel })));
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  await fireEvent.click(view.getByRole("button", { name: /Проверить EXIF/ }));
  view.unmount();
  expect(fetchMock.mock.calls[1][1].signal?.aborted).toBe(true);
  reply(new Response(jpeg(16)));
});

it("requests a bounded range and distinguishes an exact-size file from an incomplete scan", async () => {
  const { view, fetchMock } = await inspect(new Response(jpeg(limit), { headers: { "Content-Length": String(limit) } }));
  expect(view.container.textContent).toContain("JPEG");
  expect(view.container.textContent).not.toContain("часть файла");
  expect(fetchMock.mock.calls[0][1].headers.Range).toBe(`bytes=0-${limit - 1}`);
});

it("reports a partial header for short local range responses", async () => {
  const { view } = await inspect(new Response(jpeg(16), { status: 206, headers: { "Content-Range": "bytes 0-15/6000000" } }));
  expect(view.container.textContent).toContain("JPEG");
  expect(view.container.textContent).toContain("часть файла");
});

it("does not claim an unrecognized file has no metadata", async () => {
  const { view } = await inspect(new Response(new Uint8Array([1, 2, 3, 4])));
  expect(view.container.textContent).not.toContain("Чисто");
  expect(view.container.textContent).toContain("Формат не распознан");
});

it.each([0, 100])("stops an unbounded response at the limit with %i excess bytes", async (extra) => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(jpeg(limit + extra)); },
    cancel,
  });
  const { view } = await inspect(new Response(body));
  expect(view.container.textContent).toContain("JPEG");
  expect(view.container.textContent).toContain("часть файла");
  expect(cancel).toHaveBeenCalledOnce();
});

it("reports partial results even when EXIF is detected", async () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 8, 69, 120, 105, 102, 0, 0, 0xff, 0xd9]);
  const { view } = await inspect(new Response(bytes, { status: 206, headers: { "Content-Range": "bytes 0-13/999999" } }));
  expect(view.getByText("EXIF")).toBeTruthy();
  expect(view.container.textContent).toContain("часть файла");
});
