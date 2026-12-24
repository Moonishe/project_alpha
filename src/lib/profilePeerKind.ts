import type { PeerInfo } from "./ipc";

/**
 * Profile details are authoritative when they arrive, but cannot turn a known
 * chat into a private user (or contradict their own MTProto peer metadata).
 * A user-shaped dialog may just be a stub created while resolving a deep
 * link, so a valid full group/channel result may replace that stub.
 */
export function profilePeerKindIsConsistent(
  info: Pick<PeerInfo, "kind" | "technical">,
  knownKind?: PeerInfo["kind"],
): boolean {
  const personal = info.kind === "user" || info.kind === "saved";
  const groupLike = info.kind === "channel" || info.kind === "group";
  if (!personal && !groupLike) return false;
  if ((knownKind === "group" || knownKind === "channel") && personal) return false;
  const tech = info.technical;
  if (!tech) return true;
  if (tech.peerType === "user") return personal;
  if (tech.peerType === "chat") return info.kind === "group";
  // A supergroup is a group at product level, but uses the Channel MTProto
  // peer kind. Both group and broadcast channel are legitimate here.
  return tech.peerType === "channel" && groupLike;
}
