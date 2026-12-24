import type { Dialog, PeerInfo, ProfileChannel } from "../src/lib/ipc";

// Demo IDs are synthetic: several groups/channels deliberately have positive
// IDs. Resolve peers from their declared fixture type, never from their ID.
export const demoPersonalChannel: ProfileChannel = {
  title: "Линии и формы", id: -1001011, photoId: "design",
};

export const demoCommonGroups = [
  { id: -37, title: "Дизайн-ревью", photoId: null },
  { id: -1000000000038, title: "Книжный клуб", photoId: null },
];

type DemoRow = Record<string, unknown>;
type PeerFixture = Pick<PeerInfo, "id" | "kind" | "title" | "photoId"> & Partial<Pick<PeerInfo, "members" | "username" | "about" | "muted">>;
const extraPeers: readonly PeerFixture[] = [
  { ...demoPersonalChannel, kind: "channel", members: 1240, username: "lines_forms_demo", about: "Заметки о дизайне, типографике и композиции." },
  ...demoCommonGroups.map(group => ({ ...group, kind: "group" as const, members: 3 })),
  { id: -1009999, title: "Обсуждение Rust по-русски", photoId: null, kind: "group", members: 3 },
  { id: -1001012, title: "Архив ссылок", photoId: null, kind: "channel" },
  { id: 1099, title: "Архивный канал", photoId: null, kind: "channel", username: "arch_demo" },
  { id: 2000, title: "Рабочий", photoId: "p2000", kind: "user", username: "project_alpha_work" },
];

function isKind(kind: unknown): kind is Dialog["kind"] {
  return kind === "user" || kind === "saved" || kind === "group" || kind === "channel";
}

function profile(fixture: PeerFixture): PeerInfo {
  return {
    id: fixture.id, kind: fixture.kind, title: fixture.title, photoId: fixture.photoId,
    username: fixture.username ?? null, phone: null, about: fixture.about ?? "", birthday: null,
    members: fixture.members ?? null, online: null, commonChats: null, inviteLink: null,
    muted: fixture.muted ?? false, media: [], telegramWarnings: null,
  };
}

export function demoPeerInfo(id: unknown, dialogs: readonly DemoRow[], localChannels: readonly DemoRow[]): PeerInfo | null {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id === 0) return null;
  const dialog = dialogs.find(d => d.id === id);
  if (dialog && isKind(dialog.kind)) return profile({
    id, kind: dialog.kind, title: String(dialog.title || (dialog.kind === "saved" ? "Избранное" : "Демо")),
    photoId: typeof dialog.photoId === "string" ? dialog.photoId : null,
    username: id === 1003 ? "max_kotov" : id === -1001004 ? "rust_ru" : null,
    members: dialog.kind === "group" ? 3 : null, muted: Boolean(dialog.muted),
  });
  const special = extraPeers.find(peer => peer.id === id);
  if (special) return profile(special);
  const local = localChannels.find(channel => channel.peerId === id);
  if (local) return profile({
    id, kind: "channel", title: String(local.title || "Локальный канал"),
    photoId: typeof local.photoId === "string" ? local.photoId : null,
    username: typeof local.username === "string" ? local.username : null,
    muted: Boolean(local.muted),
  });
  // An unknown profile is unavailable, rather than a fictitious user.
  return null;
}
