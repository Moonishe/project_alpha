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

type _CacheBreakdown = Assert<Eq<ipc.CacheBreakdown, gen.CacheBreakdown>>;
type _CacheBreakdownKeys = Assert<Eq<keyof ipc.CacheBreakdown, keyof gen.CacheBreakdown>>;
type _CacheCategory = Assert<Eq<ipc.CacheCategory, gen.CacheCategory>>;

// One assertion per IPC type. The manual name and the Rust name differ for the
// two row types (Dialog/DialogRow, Message/MessageRow); the rest share a name.
type _Dialog = Assert<Eq<ipc.Dialog, gen.DialogRow>>;
type _CustomNotificationItem = Assert<Eq<ipc.CustomNotificationItem, gen.CustomNotificationItem>>;
type _CustomNotificationSnapshot = Assert<Eq<ipc.CustomNotificationSnapshot, gen.CustomNotificationSnapshot>>;
type _Message = Assert<Eq<ipc.Message, gen.MessageRow>>;
type _ServiceAction = Assert<Eq<ipc.ServiceAction, gen.ServiceAction>>;
type _InlineBotSwitch = Assert<Eq<ipc.InlineBotSwitch, gen.InlineBotSwitch>>;
type _InlineBotResult = Assert<Eq<ipc.InlineBotResult, gen.InlineBotResult>>;
type _InlineBotPage = Assert<Eq<ipc.InlineBotPage, gen.InlineBotPage>>;
type _HistoryPage = Assert<Eq<ipc.HistoryPage, gen.HistoryPage>>;
// Mutual assignability alone lets an optional property appear or disappear
// unnoticed: pin the key sets as well, so any added/removed field breaks.
type _MessageKeys = Assert<Eq<keyof ipc.Message, keyof gen.MessageRow>>;
type _UiEvent = Assert<Eq<ipc.UiEvent, gen.UiEvent>>;
type _UiState = Assert<Eq<ipc.UiState, gen.UiState>>;
type _AppSettings = Assert<Eq<ipc.AppSettings, gen.AppSettings>>;
type _AppSettingsKeys = Assert<Eq<keyof ipc.AppSettings, keyof gen.AppSettings>>;
type _FolderMembershipChange = Assert<Eq<ipc.FolderMembershipChange, gen.FolderMembershipChange>>;
type _FolderMembershipInput = Assert<Eq<ipc.FolderMembershipInput, gen.FolderMembershipInput>>;
type _FolderMembershipPreview = Assert<Eq<ipc.FolderMembershipPreview, gen.FolderMembershipPreview>>;
type _FolderMembershipResult = Assert<Eq<ipc.FolderMembershipResult, gen.FolderMembershipResult>>;
type _AccountPrivacyPatch = Assert<Eq<ipc.AccountPrivacyPatch, gen.AccountPrivacyPatch>>;
type _AccountPrivacyPatchKeys = Assert<Eq<keyof ipc.AccountPrivacyPatch, keyof gen.AccountPrivacyPatch>>;
type _GlobalPrivacyPatch = Assert<Eq<ipc.GlobalPrivacyPatch, gen.GlobalPrivacyPatch>>;
type _GlobalPrivacyPatchKeys = Assert<Eq<keyof ipc.GlobalPrivacyPatch, keyof gen.GlobalPrivacyPatch>>;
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
type _TodoData = Assert<Eq<ipc.TodoData, gen.TodoData>>;
type _TodoItemData = Assert<Eq<ipc.TodoItemData, gen.TodoItemData>>;
type _Entity = Assert<Eq<ipc.Entity, gen.Entity>>;
type _EntityKeys = Assert<Eq<keyof ipc.Entity, keyof gen.Entity>>;
type _WebPreview = Assert<Eq<ipc.WebPreview, gen.WebPreview>>;
type _LinkPreviewOptions = Assert<Eq<ipc.LinkPreviewOptions, gen.LinkPreviewOptions>>;
type _LinkPreviewOptionsKeys = Assert<Eq<keyof ipc.LinkPreviewOptions, keyof gen.LinkPreviewOptions>>;
type _AiTextResult = Assert<Eq<ipc.AiTextResult, gen.AiTextResult>>;
type _AiComposeMode = Assert<Eq<ipc.AiComposeMode, gen.AiComposeMode>>;
type _PeerSummary = Assert<Eq<ipc.PeerSummary, gen.PeerSummary>>;
type _PeerInfo = Assert<Eq<ipc.PeerInfo, gen.PeerInfo>>;
type _PeerInfoKeys = Assert<Eq<keyof ipc.PeerInfo, keyof gen.PeerInfo>>;
type _MediaCount = Assert<Eq<ipc.PeerInfo["media"][number], gen.MediaCount>>;
type _ProfileEmojiStatus = Assert<Eq<ipc.ProfileEmojiStatus, gen.ProfileEmojiStatus>>;
type _PublicActivityProvider = Assert<Eq<ipc.PublicActivityProvider, gen.PublicActivityProvider>>;
type _PublicActivityDay = Assert<Eq<ipc.PublicActivityDay, gen.PublicActivityDay>>;
type _PublicActivityLanguage = Assert<Eq<ipc.PublicActivityLanguage, gen.PublicActivityLanguage>>;
type _PublicActivityWeek = Assert<Eq<ipc.PublicActivityWeek, gen.PublicActivityWeek>>;
type _PublicActivity = Assert<Eq<ipc.PublicActivity, gen.PublicActivity>>;
type _ProfilePhoto = Assert<Eq<ipc.ProfilePhoto, gen.ProfilePhoto>>;
type _ProfilePhotoPage = Assert<Eq<ipc.ProfilePhotoPage, gen.ProfilePhotoPage>>;
type _ProfileTrack = Assert<Eq<ipc.ProfileTrack, gen.ProfileTrack>>;
type _ProfileRarity = Assert<Eq<ipc.ProfileRarity, gen.ProfileRarity>>;
type _ProfileCommonGroup = Assert<Eq<ipc.ProfileCommonGroup, gen.ProfileCommonGroup>>;
type _ProfileCommonGroupsPage = Assert<Eq<ipc.ProfileCommonGroupsPage, gen.ProfileCommonGroupsPage>>;
type _ProfileGiftCollection = Assert<Eq<ipc.ProfileGiftCollection, gen.ProfileGiftCollection>>;
type _ProfileGift = Assert<Eq<ipc.ProfileGift, gen.ProfileGift>>;
type _ProfileChannel = Assert<Eq<ipc.ProfileChannel, gen.ProfileChannel>>;
type _ProfileShowcase = Assert<Eq<ipc.ProfileShowcase, gen.ProfileShowcase>>;
type _ProfileGiftPage = Assert<Eq<ipc.ProfileGiftPage, gen.ProfileGiftPage>>;
type _ProfileMusicPage = Assert<Eq<ipc.ProfileMusicPage, gen.ProfileMusicPage>>;
type _Folder = Assert<Eq<ipc.Folder, gen.Folder>>;
type _AccountInfo = Assert<Eq<ipc.AccountInfo, gen.AccountInfo>>;
type _Me = Assert<Eq<ipc.Me, gen.Me>>;
type _Contact = Assert<Eq<ipc.Contact, gen.Contact>>;
type _FoundChat = Assert<Eq<ipc.FoundChat, gen.FoundChat>>;
type _FoundMessage = Assert<Eq<ipc.FoundMessage, gen.FoundMessage>>;
type _SearchChatPage = Assert<Eq<ipc.SearchChatPage, gen.SearchChatPage>>;
type _SearchGlobalPage = Assert<Eq<ipc.SearchGlobalPage, gen.SearchGlobalPage>>;
type _SavedSourceItem = Assert<Eq<ipc.SavedSourceItem, gen.SavedSourceItem>>;
type _SavedSourcesPage = Assert<Eq<ipc.SavedSourcesPage, gen.SavedSourcesPage>>;
type _ChatPermissionsSnapshot = Assert<Eq<ipc.ChatPermissionsSnapshot, gen.ChatPermissionsSnapshot>>;
type _AdminMember = Assert<Eq<ipc.AdminMember, gen.AdminMember>>;
type _AdminMembersPage = Assert<Eq<ipc.AdminMembersPage, gen.AdminMembersPage>>;
type _AdminLogEntry = Assert<Eq<ipc.AdminLogEntry, gen.AdminLogEntry>>;
type _AdminLogPage = Assert<Eq<ipc.AdminLogPage, gen.AdminLogPage>>;
type _ScheduledMessageItem = Assert<Eq<ipc.ScheduledMessageItem, gen.ScheduledMessageItem>>;
type _DialogPage = Assert<Eq<ipc.DialogPage, gen.DialogPage>>;
type _UiEventEnvelope = Assert<Eq<ipc.UiEventEnvelope, gen.UiEventEnvelope>>;
type _ReadReceipt = Assert<Eq<ipc.ReadReceipt, gen.ReadReceipt>>;
type _LastSeen = Assert<Eq<ipc.LastSeen, gen.LastSeen>>;
type _Revision = Assert<Eq<ipc.Revision, gen.Revision>>;
type _MediaRevision = Assert<Eq<ipc.MediaRevision, gen.MediaRevision>>;
type _ForwardResult = Assert<Eq<ipc.ForwardResult, gen.ForwardResult>>;
type _EditedText = Assert<Eq<ipc.EditedText, gen.EditedText>>;
type _ReadOutboxSource = Assert<Eq<ipc.ReadOutboxSource, gen.ReadOutboxSource>>;
type _UiError = Assert<Eq<ipc.UiError, gen.UiError>>;
type _QuotePreview = Assert<Eq<ipc.QuotePreview, gen.QuotePreview>>;
type _ChatActivityDay = Assert<Eq<ipc.ChatActivityDay, gen.ChatActivityDay>>;
type _ActivityFilters = Assert<Eq<ipc.ActivityFilters, gen.ActivityFilters>>;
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
type _ProxyHealth = Assert<Eq<ipc.ProxyHealth, gen.ProxyHealth>>;
type _ProxyHealthStatus = Assert<Eq<ipc.ProxyHealthStatus, gen.ProxyHealthStatus>>;
type _PinnedSummary = Assert<Eq<ipc.PinnedSummary, gen.PinnedSummary>>;
type _ProxyEntry = Assert<Eq<ipc.ProxyEntry, gen.ProxyEntry>>;
type _ProxyKind = Assert<Eq<ipc.ProxyKind, gen.ProxyKind>>;
type _ProxySubscription = Assert<Eq<ipc.ProxySubscription, gen.ProxySubscription>>;
type _RefreshLocalChannelsResult = Assert<Eq<ipc.RefreshLocalChannelsResult, gen.RefreshLocalChannelsResult>>;
type _RoundVideoReport = Assert<Eq<ipc.RoundVideoReport, gen.RoundVideoReport>>;
type _TgWsProxyStats = Assert<Eq<ipc.TgWsProxyStats, gen.TgWsProxyStats>>;
type _WikiLookupResult = Assert<Eq<ipc.WikiLookupResult, gen.WikiLookupResult>>;
type _GithubLookupResult = Assert<Eq<ipc.GithubLookupResult, gen.GithubLookupResult>>;
