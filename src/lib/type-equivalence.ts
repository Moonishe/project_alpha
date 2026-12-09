// Compile-time guard: the hand-written mirrors in ipc.ts must stay structurally
// identical to the types ts-rs generates from Rust (generated-types.ts). Rust is
// the source of truth — if a field is added, removed, renamed or retyped on the
// Rust side, regeneration changes generated-types.ts and one of the assertions
// below stops holding, breaking `npm run check`. That is the whole point: the
// "Rust added a field, TS never heard about it" bug class cannot pass the gate.
//
// Regenerate after Rust IPC changes:
//   npm run types
// (cargo must run FROM src-tauri — the TS_RS_LARGE_INT=number env lives in
// src-tauri/.cargo/config.toml and cargo discovers config from the cwd.)
import type * as ipc from "./ipc";
import type * as gen from "./generated-types";

// Mutual assignability, wrapped in tuples so a union is compared as a whole
// instead of distributing over its members.
type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

// One assertion per IPC type. The manual name and the Rust name differ for the
// two row types (Dialog/DialogRow, Message/MessageRow); the rest share a name.
type _Dialog = Assert<Eq<ipc.Dialog, gen.DialogRow>>;
type _Message = Assert<Eq<ipc.Message, gen.MessageRow>>;
// Mutual assignability alone lets an optional property appear or disappear
// unnoticed: pin the key sets as well, so any added/removed field breaks.
type _MessageKeys = Assert<Eq<keyof ipc.Message, keyof gen.MessageRow>>;
type _UiEvent = Assert<Eq<ipc.UiEvent, gen.UiEvent>>;
type _UiState = Assert<Eq<ipc.UiState, gen.UiState>>;
type _AppSettings = Assert<Eq<ipc.AppSettings, gen.AppSettings>>;
type _Presence = Assert<Eq<ipc.Presence, gen.Presence>>;
type _Reaction = Assert<Eq<ipc.Reaction, gen.Reaction>>;
type _ReactionPeer = Assert<Eq<ipc.ReactionPeer, gen.ReactionPeer>>;
type _MessageReactionEntry = Assert<Eq<ipc.MessageReactionEntry, gen.MessageReactionEntry>>;
type _MessageReactionsPage = Assert<Eq<ipc.MessageReactionsPage, gen.MessageReactionsPage>>;
type _RepliesPage = Assert<Eq<ipc.RepliesPage, gen.RepliesPage>>;
type _ReadParticipant = Assert<Eq<ipc.ReadParticipant, gen.ReadParticipant>>;
type _DiscussionInfo = Assert<Eq<ipc.DiscussionInfo, gen.DiscussionInfo>>;
type _PollData = Assert<Eq<ipc.PollData, gen.PollData>>;
type _PollAnswer = Assert<Eq<ipc.PollAnswer, gen.PollAnswer>>;
type _Entity = Assert<Eq<ipc.Entity, gen.Entity>>;
type _EntityKeys = Assert<Eq<keyof ipc.Entity, keyof gen.Entity>>;
type _WebPreview = Assert<Eq<ipc.WebPreview, gen.WebPreview>>;
type _PeerSummary = Assert<Eq<ipc.PeerSummary, gen.PeerSummary>>;
type _PeerInfo = Assert<Eq<ipc.PeerInfo, gen.PeerInfo>>;
type _Folder = Assert<Eq<ipc.Folder, gen.Folder>>;
type _AccountInfo = Assert<Eq<ipc.AccountInfo, gen.AccountInfo>>;
type _Me = Assert<Eq<ipc.Me, gen.Me>>;
type _Contact = Assert<Eq<ipc.Contact, gen.Contact>>;
type _FoundChat = Assert<Eq<ipc.FoundChat, gen.FoundChat>>;
type _FoundMessage = Assert<Eq<ipc.FoundMessage, gen.FoundMessage>>;
type _DialogPage = Assert<Eq<ipc.DialogPage, gen.DialogPage>>;
type _UiEventEnvelope = Assert<Eq<ipc.UiEventEnvelope, gen.UiEventEnvelope>>;
type _ReadReceipt = Assert<Eq<ipc.ReadReceipt, gen.ReadReceipt>>;
type _LastSeen = Assert<Eq<ipc.LastSeen, gen.LastSeen>>;
type _Revision = Assert<Eq<ipc.Revision, gen.Revision>>;
type _ForwardResult = Assert<Eq<ipc.ForwardResult, gen.ForwardResult>>;
type _EditedText = Assert<Eq<ipc.EditedText, gen.EditedText>>;
type _ReadOutboxSource = Assert<Eq<ipc.ReadOutboxSource, gen.ReadOutboxSource>>;
type _UiError = Assert<Eq<ipc.UiError, gen.UiError>>;
type _QuotePreview = Assert<Eq<ipc.QuotePreview, gen.QuotePreview>>;
type _QuotePreviewKeys = Assert<Eq<keyof ipc.QuotePreview, keyof gen.QuotePreview>>;
type _AddLocalChannelResult = Assert<Eq<ipc.AddLocalChannelResult, gen.AddLocalChannelResult>>;
type _BirthdayEntry = Assert<Eq<ipc.BirthdayEntry, gen.BirthdayEntry>>;
type _ChannelStatus = Assert<Eq<ipc.ChannelStatus, gen.ChannelStatus>>;
type _CleanerProgress = Assert<Eq<ipc.CleanerProgress, gen.CleanerProgress>>;
type _ForumPinsPage = Assert<Eq<ipc.ForumPinsPage, gen.ForumPinsPage>>;
type _ForumSearchHit = Assert<Eq<ipc.ForumSearchHit, gen.ForumSearchHit>>;
type _ForumSearchPage = Assert<Eq<ipc.ForumSearchPage, gen.ForumSearchPage>>;
type _LocalChannelRow = Assert<Eq<ipc.LocalChannelRow, gen.LocalChannelRow>>;
type _LocalMediaFolder = Assert<Eq<ipc.LocalMediaFolder, gen.LocalMediaFolder>>;
type _LocalMediaItem = Assert<Eq<ipc.LocalMediaItem, gen.LocalMediaItem>>;
type _NetLogEntry = Assert<Eq<ipc.NetLogEntry, gen.NetLogEntry>>;
type _NetStatus = Assert<Eq<ipc.NetStatus, gen.NetStatus>>;
type _PinnedSummary = Assert<Eq<ipc.PinnedSummary, gen.PinnedSummary>>;
type _ProxyEntry = Assert<Eq<ipc.ProxyEntry, gen.ProxyEntry>>;
type _ProxyKind = Assert<Eq<ipc.ProxyKind, gen.ProxyKind>>;
type _ProxySubscription = Assert<Eq<ipc.ProxySubscription, gen.ProxySubscription>>;
type _RefreshLocalChannelsResult = Assert<Eq<ipc.RefreshLocalChannelsResult, gen.RefreshLocalChannelsResult>>;
type _RoundVideoReport = Assert<Eq<ipc.RoundVideoReport, gen.RoundVideoReport>>;
type _TgWsProxyStats = Assert<Eq<ipc.TgWsProxyStats, gen.TgWsProxyStats>>;
type _WikiLookupResult = Assert<Eq<ipc.WikiLookupResult, gen.WikiLookupResult>>;
type _GithubLookupResult = Assert<Eq<ipc.GithubLookupResult, gen.GithubLookupResult>>;