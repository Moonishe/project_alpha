import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

import { activateAccount, api, captureStagingGeneration } from "../ipc";
import { outboxApi } from "../outbox";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";

it("keeps staged files, voice recordings and albums in their captured topic and account", async () => {
  const peerId = -1000000000055;
  activateAccount("");
  activateAccount("42");
  for (const command of ["send_file", "send_voice", "send_album", "send_video_as_round"]) stubCommand(command, undefined);
  stubCommand("stage_file", 0);

  const file = new File(["содержимое"], "планы.txt");
  await api.sendFile(peerId, file, { caption: "", asPhoto: false, video: "", replyTo: 91, token: "one", topicId: 21 }, "42");
  await api.sendVoice(peerId, new Blob(["recording"]), null, "99", 43);
  await api.sendAlbum(peerId, [{ token: "two", asPhoto: true, video: "" }, { token: "three", asPhoto: true, video: "" }], "Альбом", 75, "42", 0, 1);
  await api.sendVideoAsRound(peerId, peerId, 72, null, false, "42", 21);

  expect(callsOf("send_file")[0].args[1]).toMatchObject({ headers: {
    "x-slot": "42", "x-generation": "0", "x-peer": String(peerId), "x-topic-id": "21", "x-reply-to": "91", "x-staged": "1",
  } });
  expect(callsOf("send_voice")[0].args[1]).toMatchObject({ headers: {
    "x-slot": "99", "x-peer": String(peerId), "x-topic-id": "43", "x-reply-to": "",
  } });
  expect(callsOf("send_album")[0].args[0]).toMatchObject({ slot: "42", generation: 0, peerId, topicId: 1, replyTo: 75 });
  expect(callsOf("send_video_as_round")[0].args[0]).toMatchObject({ slot: "42", peerId, topicId: 21, sourceMessageId: 72, replyTo: null });
});

it("captures the slot generation before staging the first file chunk", async () => {
  resetTauriMock();
  activateAccount("");
  activateAccount("slot-a");
  const capturedGeneration = deferredInvoke<number>("staging_generation");
  stubCommand("stage_file", (args: unknown[]) => {
    const options = args[1] as { headers: Record<string, string> };
    return Number(options.headers["x-generation"]);
  });
  const file = new File(["payload"], "payload.bin");
  const send = api.sendFile(42, file, {
    caption: "", asPhoto: false, spoiler: true, video: "", replyTo: null, token: "token",
  }, "slot-a");

  expect(callsOf("staging_generation")).toHaveLength(1);
  expect(callsOf("stage_file")).toHaveLength(0);
  capturedGeneration.resolve(7);
  await send;

  expect(callsOf("stage_file")[0].args[1]).toMatchObject({
    headers: { "x-slot": "slot-a", "x-generation": "7", "x-offset": "0" },
  });
  expect(callsOf("send_file")[0].args[1]).toMatchObject({
    headers: { "x-generation": "7", "x-staged": "1", "x-spoiler": "1" },
  });
});

it("rejects a staging-generation response after the frontend slot is invalidated", async () => {
  resetTauriMock();
  activateAccount("");
  activateAccount("slot-a");
  const capturedGeneration = deferredInvoke<number>("staging_generation");
  const file = new File(["payload"], "payload.bin");
  const send = api.sendFile(42, file, {
    caption: "", asPhoto: false, video: "", replyTo: null, token: "token",
  }, "slot-a");

  activateAccount("");
  activateAccount("slot-a");
  capturedGeneration.resolve(8);

  await expect(send).rejects.toMatchObject({ code: "ACCOUNT_GONE" });
  expect(callsOf("stage_file")).toHaveLength(0);
});

it("cleans a failed partial stage using its captured account generation", async () => {
  resetTauriMock();
  activateAccount("");
  activateAccount("slot-a");
  let stageCalls = 0;
  stubCommand("stage_file", (args: unknown[]) => {
    if (++stageCalls === 2) throw new Error("second chunk failed");
    const options = args[1] as { headers: Record<string, string> };
    return Number(options.headers["x-generation"]);
  });
  stubCommand("discard_staged_file", () => { throw new Error("discard failed"); });

  const file = new File([new Uint8Array(1024 * 1024 + 1)], "large.bin");
  await expect(api.sendFile(42, file, {
    caption: "", asPhoto: false, video: "", replyTo: null, token: "partial-token",
  }, "slot-a")).rejects.toThrow("second chunk failed");

  expect(callsOf("stage_file")).toHaveLength(2);
  expect(callsOf("discard_staged_file").map((call) => call.args[0])).toEqual([{
    slot: "slot-a", token: "partial-token", generation: 0,
  }]);
  expect(callsOf("send_file")).toHaveLength(0);
});

it("cleans earlier staged outbox files when a later file fails before queue submission", async () => {
  resetTauriMock();
  activateAccount("");
  activateAccount("slot-a");
  let stageCalls = 0;
  stubCommand("stage_file", (args: unknown[]) => {
    if (++stageCalls === 2) throw new Error("second file failed");
    const options = args[1] as { headers: Record<string, string> };
    return Number(options.headers["x-generation"]);
  });
  stubCommand("discard_staged_file", undefined);

  await expect(outboxApi.files({ slot: "slot-a", peerId: 42, topicId: null }, null, [[
    { file: new File(["first"], "first.txt"), token: "first-token", asPhoto: false, video: "" },
    { file: new File(["second"], "second.txt"), token: "second-token", asPhoto: false, video: "" },
  ]], "")).rejects.toThrow("second file failed");

  expect(callsOf("discard_staged_file").map((call) => (call.args[0] as { token: string }).token).sort())
    .toEqual(["first-token", "second-token"]);
  expect(callsOf("submit_outgoing")).toHaveLength(0);
});

it("carries one generation through staged album uploads and the album send", async () => {
  resetTauriMock();
  activateAccount("");
  activateAccount("album-slot");
  stubCommand("stage_file", (args: unknown[]) => {
    const options = args[1] as { headers: Record<string, string> };
    return Number(options.headers["x-generation"]);
  });
  stubCommand("upload_file", undefined);
  stubCommand("send_album", undefined);

  const generation = await captureStagingGeneration("album-slot");
  await api.uploadFile(new File(["first"], "one.jpg"), "one", "album-slot", generation);
  await api.uploadFile(new File(["second"], "two.jpg"), "two", "album-slot", generation);
  await api.sendAlbum(42, [
    { token: "one", asPhoto: true, video: "" },
    { token: "two", asPhoto: true, video: "" },
  ], "", null, "album-slot", generation);

  expect(callsOf("upload_file").map((call) => (call.args[1] as { headers: Record<string, string> }).headers["x-generation"]))
    .toEqual(["0", "0"]);
  expect(callsOf("send_album")[0].args[0]).toMatchObject({ slot: "album-slot", generation: 0 });
});
