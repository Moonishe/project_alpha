import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

import { api } from "../ipc";
import { callsOf, stubCommand } from "../test-setup/tauri";

it("keeps staged files, voice recordings and albums in their captured topic and account", async () => {
  const peerId = -1000000000055;
  for (const command of ["stage_file", "send_file", "send_voice", "send_album", "send_video_as_round"]) stubCommand(command, undefined);

  const file = new File(["содержимое"], "планы.txt");
  await api.sendFile(peerId, file, { caption: "", asPhoto: false, video: "", replyTo: 91, token: "one", topicId: 21 }, "42");
  await api.sendVoice(peerId, new Blob(["recording"]), null, "99", 43);
  await api.sendAlbum(peerId, [{ token: "two", asPhoto: true, video: "" }, { token: "three", asPhoto: true, video: "" }], "Альбом", 75, "42", 1);
  await api.sendVideoAsRound(peerId, peerId, 72, null, false, "42", 21);

  expect(callsOf("send_file")[0].args[1]).toMatchObject({ headers: {
    "x-slot": "42", "x-peer": String(peerId), "x-topic-id": "21", "x-reply-to": "91", "x-staged": "1",
  } });
  expect(callsOf("send_voice")[0].args[1]).toMatchObject({ headers: {
    "x-slot": "99", "x-peer": String(peerId), "x-topic-id": "43", "x-reply-to": "",
  } });
  expect(callsOf("send_album")[0].args[0]).toMatchObject({ slot: "42", peerId, topicId: 1, replyTo: 75 });
  expect(callsOf("send_video_as_round")[0].args[0]).toMatchObject({ slot: "42", peerId, topicId: 21, sourceMessageId: 72, replyTo: null });
});
