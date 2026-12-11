<script lang="ts">
  import Icon, { type IconName } from "./Icon.svelte";
  import { onMount, tick, untrack } from "svelte";
  import {
    api,
    describeError,
    pickerMediaThumbUrl,
    type SavedGifItem,
    type StickerItem,
    type StickerSetSummary,
  } from "./ipc";
  import { createPillSpring } from "./liquidGlass";
  import { saveSettings, settings } from "./settings.svelte";

  /**
   * Unified Emoji, Sticker & GIF picker. Emoji glyphs come from the system
   * font (0 IPC); Stickers & GIFs load lazily only when their tab is opened.
   */
  let {
    onpick,
    onclose,
    slot = undefined,
    onpicksticker = undefined,
    onpickgif = undefined,
  }: {
    onpick: (emoji: string) => void;
    onclose: () => void;
    slot?: string;
    onpicksticker?: (docId: string) => void;
    onpickgif?: (docId: string) => void;
  } = $props();

  type PickerTab = "emoji" | "stickers" | "gifs";
  let pickerTab = $state<PickerTab>("emoji");
  const hasMediaTabs = $derived(Boolean(onpicksticker || onpickgif));

  const STICKER_PAGE = 32;
  const GIF_PAGE = 24;

  let stickerSets = $state<StickerSetSummary[]>([]);
  let activeSetId = $state<string | null>(null);
  let stickerItems = $state<StickerItem[]>([]);
  let stickerLimit = $state(STICKER_PAGE);
  let stickerLoading = $state(false);
  let stickerError = $state("");
  const setItemsCache = new Map<string, StickerItem[]>();
  const visibleStickerItems = $derived(stickerItems.slice(0, stickerLimit));

  let savedGifs = $state<SavedGifItem[]>([]);
  let gifLimit = $state(GIF_PAGE);
  let gifsLoaded = false;
  let gifsLoading = $state(false);
  let gifsError = $state("");
  const visibleSavedGifs = $derived(savedGifs.slice(0, gifLimit));

  const THUMB_MAP_LIMIT = 96;
  const THUMB_CONCURRENCY = 4;
  let thumbMap = $state<Record<string, string>>({});
  let thumbGen = 0;
  let pickerDestroyed = false;
  let thumbQueue: string[] = [];
  let thumbKeepIds = new Set<string>();
  const thumbQueuedSet = new Set<string>();
  let thumbActiveWorkers = 0;

  $effect(() => {
    void slot;
    thumbGen += 1;
    setLoadSeq += 1;
    thumbQueue = [];
    thumbQueuedSet.clear();
    thumbKeepIds.clear();
    setItemsCache.clear();
    thumbMap = {};
    stickerSets = [];
    activeSetId = null;
    stickerItems = [];
    stickerLimit = STICKER_PAGE;
    stickerLoading = false;
    stickerError = "";
    savedGifs = [];
    gifLimit = GIF_PAGE;
    gifsLoaded = false;
    gifsLoading = false;
    gifsError = "";
    accountGen += 1;
    setLoadSeq += 1;
    untrack(() => {
      if (pickerTab === "stickers") void openStickersTab();
      else if (pickerTab === "gifs") void openGifsTab();
    });
  });

  function pruneThumbMap(keepIds: ReadonlySet<string>) {
    const keys = Object.keys(thumbMap);
    if (keys.length <= THUMB_MAP_LIMIT) return;
    const next: Record<string, string> = {};
    let kept = 0;
    // Always preserve every currently visible/requested tile so scrolled-back tiles never go blank.
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      if (keepIds.has(k)) {
        next[k] = thumbMap[k];
        kept += 1;
      }
    }
    for (let i = keys.length - 1; i >= 0 && kept < THUMB_MAP_LIMIT; i--) {
      const k = keys[i];
      if (!(k in next)) {
        next[k] = thumbMap[k];
        kept += 1;
      }
    }
    thumbMap = next;
  }

  async function runThumbWorker() {
    try {
      while (!pickerDestroyed && thumbQueue.length > 0) {
        const gen = thumbGen;
        const loadSlot = slot;
        const docId = thumbQueue.shift()!;
        thumbQueuedSet.delete(docId);
        if (thumbMap[docId]) continue;
        const url = await pickerMediaThumbUrl(docId, loadSlot);
        if (pickerDestroyed || gen !== thumbGen || slot !== loadSlot || !url) continue;
        thumbMap = { ...thumbMap, [docId]: url };
        if (Object.keys(thumbMap).length > THUMB_MAP_LIMIT) {
          pruneThumbMap(thumbKeepIds);
        }
      }
    } finally {
      thumbActiveWorkers -= 1;
      if (!pickerDestroyed && thumbQueue.length > 0 && thumbActiveWorkers < THUMB_CONCURRENCY) {
        thumbActiveWorkers += 1;
        void runThumbWorker();
      }
    }
  }

  function queuePickerThumbs(docIds: string[]) {
    thumbGen += 1;
    thumbQueue = [];
    thumbQueuedSet.clear();
    thumbKeepIds = new Set(docIds);
    pruneThumbMap(thumbKeepIds);
    for (const id of docIds) {
      if (!thumbMap[id] && !thumbQueuedSet.has(id)) {
        thumbQueuedSet.add(id);
        thumbQueue.push(id);
      }
    }
    const needed = Math.min(THUMB_CONCURRENCY - thumbActiveWorkers, thumbQueue.length);
    for (let i = 0; i < needed; i++) {
      thumbActiveWorkers += 1;
      void runThumbWorker();
    }
  }

  function loadMoreStickers() {
    if (stickerLimit >= stickerItems.length) return;
    stickerLimit = Math.min(stickerItems.length, stickerLimit + STICKER_PAGE);
    if (pickerTab === "stickers") {
      void queuePickerThumbs(stickerItems.slice(0, stickerLimit).map((s) => s.docId));
    }
  }

  function loadMoreGifs() {
    if (gifLimit >= savedGifs.length) return;
    gifLimit = Math.min(savedGifs.length, gifLimit + GIF_PAGE);
    if (pickerTab === "gifs") {
      void queuePickerThumbs(savedGifs.slice(0, gifLimit).map((g) => g.docId));
    }
  }

  function handleMediaScroll(kind: "stickers" | "gifs", event: Event) {
    const el = event.currentTarget as HTMLElement | null;
    if (!el) return;
    if (el.scrollTop + el.clientHeight < el.scrollHeight - 160) return;
    if (kind === "stickers") loadMoreStickers();
    else loadMoreGifs();
  }

  async function openStickersTab() {
    pickerTab = "stickers";
    if (stickerSets.length > 0) {
      if (stickerItems.length > 0) {
        void queuePickerThumbs(stickerItems.slice(0, stickerLimit).map((s) => s.docId));
        return;
      }
      if (!stickerLoading) {
        const target = stickerSets.find((s) => s.id === activeSetId) ?? stickerSets[0];
        if (target) await selectStickerSet(target);
      }
      return;
    }
    if (stickerLoading) return;
    const loadSlot = slot;
    const loadGen = accountGen;
    const listSeq = setLoadSeq;
    stickerLoading = true;
    stickerError = "";
    try {
      const sets = await api.stickerSetsList(loadSlot);
      if (pickerDestroyed || slot !== loadSlot || accountGen !== loadGen) return;
      stickerSets = sets;
      if (sets.length > 0) {
        await selectStickerSet(sets[0]);
      }
    } catch (err) {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen) stickerError = describeError(err);
    } finally {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen && listSeq === setLoadSeq) {
        stickerLoading = false;
      }
    }
  }

  let accountGen = 0;
  let setLoadSeq = 0;

  async function selectStickerSet(set: StickerSetSummary) {
    const seq = ++setLoadSeq;
    const loadSlot = slot;
    const loadGen = accountGen;
    activeSetId = set.id;
    stickerError = "";
    stickerLimit = STICKER_PAGE;
    const cached = setItemsCache.get(set.id);
    if (cached !== undefined) {
      stickerItems = cached;
      stickerLoading = false;
      if (pickerTab === "stickers") {
        void queuePickerThumbs(cached.slice(0, stickerLimit).map((s) => s.docId));
      }
      return;
    }
    stickerItems = [];
    stickerLoading = true;
    try {
      const items = await api.stickerSetItems(set.id, set.accessHash, loadSlot);
      if (pickerDestroyed || slot !== loadSlot || accountGen !== loadGen) return;
      setItemsCache.set(set.id, items);
      if (seq === setLoadSeq && activeSetId === set.id) {
        stickerItems = items;
        if (pickerTab === "stickers") {
          void queuePickerThumbs(items.slice(0, stickerLimit).map((s) => s.docId));
        }
      }
    } catch (err) {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen && seq === setLoadSeq && activeSetId === set.id) {
        stickerError = describeError(err);
      }
    } finally {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen && seq === setLoadSeq && activeSetId === set.id) {
        stickerLoading = false;
      }
    }
  }

  async function openGifsTab() {
    pickerTab = "gifs";
    if (gifsLoaded) {
      void queuePickerThumbs(savedGifs.slice(0, gifLimit).map((g) => g.docId));
      return;
    }
    if (gifsLoading) return;
    const loadSlot = slot;
    const loadGen = accountGen;
    gifsLoading = true;
    gifsError = "";
    try {
      const items = await api.savedGifsList(loadSlot);
      if (pickerDestroyed || slot !== loadSlot || accountGen !== loadGen) return;
      savedGifs = items;
      gifsLoaded = true;
      gifLimit = GIF_PAGE;
      if (pickerTab === "gifs") {
        void queuePickerThumbs(items.slice(0, gifLimit).map((g) => g.docId));
      }
    } catch (err) {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen) gifsError = describeError(err);
    } finally {
      if (!pickerDestroyed && slot === loadSlot && accountGen === loadGen) gifsLoading = false;
    }
  }

  function pickSticker(docId: string) {
    onpicksticker?.(docId);
    if (!settings.emojiKeepOpen) onclose();
  }

  function pickGif(docId: string) {
    onpickgif?.(docId);
    if (!settings.emojiKeepOpen) onclose();
  }

  const RECENT_KEY = "project_alpha.recentEmoji";
  const RECENT_MAX = 24;

  type EmojiGroup = {
    id: string;
    title: string;
    icon: IconName;
    list: string;
  };


  const GROUPS: EmojiGroup[] = [
    {
      id: "smileys",
      title: "Смайлы",
      icon: "smile",
      list: "😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🥳 😏 😒 😞 😔 😟 😕 🙁 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🫡 🤭 🤫 🤥 😶 😐 😑 😬 🙄 😯 😦 😧 😮 😲 🥱 😴 🤤 😪 😵 🤐 🥴 🤢 🤮 🤧 😷 🤒 🤕 🤑 🤠 😈 👿 💀 👻 👽 🤖 💩 😺 😸 😹 😻 😼 😽 🙀 😿 😾",
    },
    {
      id: "gestures",
      title: "Жесты",
      icon: "hand",
      list: "👍 👎 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐 🖖 👋 🤝 🙏 👏 🙌 🫶 👐 🤲 💪 🦾 ✍️ 💅 🤳 👀 👁 🧠 🫀 👂 👃 👅 👄 💋",
    },
    {
      id: "hearts",
      title: "Сердца",
      icon: "heart",
      list: "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ❤️‍🔥 ❤️‍🩹 🔥 ✨ 🌟 ⭐ 💫 💥 💯",
    },
    {
      id: "nature",
      title: "Животные и природа",
      icon: "leaf",
      list: "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🦆 🦅 🦉 🐺 🐗 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🐙 🦀 🐠 🐬 🐳 🦈 🌵 🌲 🌴 🌱 🍀 🍁 🌸 🌹 🌻 🌞 🌙 ⛅ 🌈 ❄️ ☔ 🌊",
    },
    {
      id: "food",
      title: "Еда",
      icon: "cup",
      list: "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🌽 🥕 🥔 🍞 🧀 🥚 🍳 🥓 🍗 🍔 🍟 🍕 🌭 🌮 🍣 🍜 🍝 🍰 🎂 🍩 🍪 🍫 🍬 🍿 ☕ 🍵 🧃 🥤 🍺 🍷 🥂",
    },
    {
      id: "objects",
      title: "Занятия и предметы",
      icon: "star",
      list: "⚽ 🏀 🏈 🎾 🏐 🎮 🕹 🎲 🎯 🎳 🎸 🎧 🎤 🎬 🎨 🏆 🥇 🎁 🎉 🎊 🎈 💻 ⌨️ 🖥 📱 📷 💡 🔦 📚 📝 ✏️ 📌 📎 🔑 🔒 💰 💳 ⏰ 🚗 ✈️ 🚀 🏠 ⛺",
    },
    {
      id: "symbols",
      title: "Символы",
      icon: "hash",
      list: "✅ ❌ ⭕ ❗ ❓ ‼️ ⁉️ 💤 🆗 🆒 🆕 🔝 ➕ ➖ ✖️ ➗ ♾ 💲 ©️ ®️ ™️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ ⬆️ ⬇️ ⬅️ ➡️ 🔄 🔁 ▶️ ⏸ ⏹",
    },
  ];

  const KEYWORDS: Record<string, string> = {
    "😀": "улыбка радость веселье смех smile grin happy",
    "😃": "улыбка радость smile happy",
    "😄": "смех радость улыбка laugh smile",
    "😁": "оскал улыбка радость grin",
    "😂": "слезы смех ржач lol laugh tears",
    "🤣": "смех рофл катаюсь lol rofl",
    "😊": "смущение улыбка мило blush smile",
    "😇": "нимб ангел святой angel",
    "😉": "подмигивание wink",
    "😍": "влюблен сердце глаза love heart eyes",
    "🥰": "любовь нежность сердца love",
    "😘": "поцелуй kiss",
    "😎": "крутой очки cool sunglasses",
    "🥳": "праздник день рождения вечеринка party",
    "🤔": "думаю мысль размышление think",
    "😢": "грусть слеза плач sad cry",
    "😭": "рыдание плач слезы cry sob",
    "😡": "злость гнев сердитый angry",
    "🤯": "взрыв мозга шок mind blown",
    "😱": "ужас страх крик scream shock",
    "😴": "сон спать устал sleep",
    "💀": "череп смерть смешно skull",
    "👻": "призрак привидение ghost",
    "🤖": "робот бот ии robot ai",
    "💩": "какашка poop",
    "👍": "лайк класс да хорошо палец вверх like thumbs up ok",
    "👎": "дизлайк плохо нет thumbs down",
    "👌": "ок хорошо отлично ok",
    "✌️": "мир победа привет peace victory",
    "🤞": "удача скрещенные пальцы luck",
    "👋": "привет пока рука wave hello bye",
    "🤝": "рукопожатие сделка handshake",
    "🙏": "пожалуйста спасибо молитва please thanks pray",
    "👏": "аплодисменты браво хлопать clap",
    "🙌": "ура руки вверх celebrate",
    "🫶": "сердце руки любовь heart hands",
    "💪": "сила мышцы мощь strong muscle",
    "👀": "глаза смотрю взгляд eyes look",
    "❤️": "сердце любовь красный heart love red",
    "🧡": "оранжевое сердце heart orange",
    "💛": "желтое сердце heart yellow",
    "💚": "зеленое сердце heart green",
    "💙": "синее сердце heart blue",
    "💜": "фиолетовое сердце heart purple",
    "🖤": "черное сердце heart black",
    "🤍": "белое сердце heart white",
    "💔": "разбитое сердце боль broken heart",
    "💕": "два сердца любовь hearts",
    "💖": "искра сердце любовь sparkle heart",
    "🔥": "огонь пламя круто пожар fire flame hot",
    "✨": "искры блеск магия звезды sparkles",
    "🌟": "звезда блеск star",
    "⭐": "звезда рейтинг star",
    "💥": "взрыв бум boom",
    "💯": "сто процентов идеально 100",
    "🐶": "собака пес щенок dog puppy",
    "🐱": "кот кошка котик cat kitty",
    "🦊": "лиса fox",
    "🐻": "медведь bear",
    "🐼": "панда panda",
    "🐸": "лягушка frog",
    "🌸": "цветок сакура весна flower",
    "🌹": "роза цветок rose",
    "🌞": "солнце лето sun",
    "🌙": "луна ночь moon",
    "🌈": "радуга rainbow",
    "❄️": "снег снежинка зима холод snow",
    "🍎": "яблоко фрукт apple",
    "🍌": "банан banana",
    "🍓": "клубника ягода strawberry",
    "🍔": "бургер еда фастфуд burger",
    "🍟": "картошка фри fries",
    "🍕": "пицца еда pizza",
    "🍰": "торт сладкое десерт cake",
    "🎂": "торт день рождения birthday cake",
    "☕": "кофе чай напиток утро coffee tea",
    "🍺": "пиво кружка beer",
    "🥂": "шампанское бокалы тост cheers",
    "⚽": "футбол мяч спорт soccer",
    "🎮": "игры геймпад консоль game",
    "🏆": "кубок победа трофей trophy win",
    "🎁": "подарок коробка gift present",
    "🎉": "праздник хлопушка ура party celebrate",
    "💻": "ноутбук компьютер код работа laptop",
    "📱": "телефон смартфон phone",
    "💡": "идея лампочка свет idea",
    "🔑": "ключ пароль доступ key",
    "🔒": "замок безопасность защита lock",
    "💰": "деньги мешок финансы money",
    "⏰": "будильник время часы alarm time",
    "🚀": "ракета космос запуск поехали rocket launch",
    "🏠": "дом жилье home house",
    "✅": "галочка готово верно да check done yes",
    "❌": "крест ошибка нет отмена cross no error",
    "❗": "внимание восклицание важно alert",
    "❓": "вопрос непонятно question",
    "💤": "сон тихо sleep zzz",
    "🔄": "обновить повтор sync refresh",
  };

  const FAVORITES_KEY = "project_alpha.favoriteEmojis";
  const FAVORITES_MAX = 36;

  function loadRecent(): string[] {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return [...new Set(parsed.filter((emoji): emoji is string => typeof emoji === "string" && emoji.length > 0))].slice(0, RECENT_MAX);
    } catch {
      return [];
    }
  }

  function loadFavorites(): string[] {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return [...new Set(parsed.filter((emoji): emoji is string => typeof emoji === "string" && emoji.length > 0))].slice(0, FAVORITES_MAX);
    } catch {
      return [];
    }
  }

  const initialRecent = loadRecent();
  const initialFavorites = loadFavorites();
  let recent = $state<string[]>(initialRecent);
  let favorites = $state<string[]>(initialFavorites);
  let query = $state("");
  let activeCat = $state<string>(
    initialFavorites.length > 0 ? "favorites" : initialRecent.length > 0 ? "recent" : GROUPS[0].id,
  );

  function toggleFavorite(emoji: string, event?: MouseEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    if (favorites.includes(emoji)) {
      favorites = favorites.filter((e) => e !== emoji);
    } else {
      favorites = [emoji, ...favorites].slice(0, FAVORITES_MAX);
    }
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
    } catch {
      // Ignore storage quota errors.
    }
  }

  let panel = $state<HTMLDivElement>();
  let searchInput = $state<HTMLInputElement>();
  let catsEl = $state<HTMLDivElement>();
  let pillEl = $state<HTMLDivElement>();
  let scrollEl = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  let pillSpring: ReturnType<typeof createPillSpring> | null = null;
  let lastPillCat: string | null = null;
  let suppressScrollUntil = 0;

  const PARSED_GROUPS = GROUPS.map((g) => ({
    id: g.id,
    title: g.title,
    emojis: g.list.split(" "),
  }));

  const trimmedQuery = $derived(query.trim().toLowerCase());

  const categories = $derived.by(() => {
    const base = GROUPS.map((g) => ({ id: g.id, title: g.title, icon: g.icon }));
    const head: { id: string; title: string; icon: IconName }[] = [];
    if (favorites.length > 0) {
      head.push({ id: "favorites", title: "Избранные", icon: "star" });
    }
    if (recent.length > 0) {
      head.push({ id: "recent", title: "Недавние", icon: "clock" });
    }
    return [...head, ...base];
  });

  const filteredGroups = $derived.by(() => {
    if (!trimmedQuery) return PARSED_GROUPS;
    const results: { id: string; title: string; emojis: string[] }[] = [];
    for (const g of PARSED_GROUPS) {
      const titleMatch = g.title.toLowerCase().includes(trimmedQuery);
      const emojis = g.emojis.filter((emoji) => {
        if (titleMatch || emoji.includes(trimmedQuery)) return true;
        return (KEYWORDS[emoji] ?? "").includes(trimmedQuery);
      });
      if (emojis.length > 0) results.push({ id: g.id, title: g.title, emojis });
    }
    return results;
  });

  const defaultActiveKey = $derived.by(() => {
    if (!trimmedQuery && favorites.length > 0) return `favorites:${favorites[0]}`;
    if (!trimmedQuery && recent.length > 0) return `recent:${recent[0]}`;
    const firstGroup = filteredGroups[0];
    return firstGroup && firstGroup.emojis.length > 0 ? `${firstGroup.id}:0` : null;
  });

  const favoriteSet = $derived(new Set(favorites));
  let allGroupsMounted = $state(false);
  const visibleGroups = $derived(
    allGroupsMounted || trimmedQuery.length > 0 ? filteredGroups : filteredGroups.slice(0, 1),
  );

  const renderedKeySet = $derived.by(() => {
    const set = new Set<string>();
    if (!trimmedQuery) {
      for (const e of favorites) set.add(`favorites:${e}`);
      for (const e of recent) set.add(`recent:${e}`);
    }
    for (const g of visibleGroups) {
      for (let i = 0; i < g.emojis.length; i += 1) {
        set.add(`${g.id}:${i}`);
      }
    }
    return set;
  });

  let activeEmojiKey = $state<string | null>(null);
  const effectiveActiveKey = $derived(
    activeEmojiKey && renderedKeySet.has(activeEmojiKey) ? activeEmojiKey : defaultActiveKey,
  );

  let activeEmojiEl: HTMLButtonElement | null = null;
  let scrollGroupRaf = 0;

  $effect(() => {
    void trimmedQuery;
    activeEmojiKey = null;
    activeEmojiEl = null;
  });

  $effect(() => {
    if (!categories.some((c) => c.id === activeCat)) {
      activeCat = categories[0]?.id ?? GROUPS[0].id;
    }
  });

  function emojiButtons(): HTMLButtonElement[] {
    return panel ? [...panel.querySelectorAll<HTMLButtonElement>(".grid button[data-emoji]")] : [];
  }

  function catButtons(): HTMLButtonElement[] {
    return catsEl ? [...catsEl.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)')] : [];
  }

  function makeCurrent(target: HTMLButtonElement) {
    if (activeEmojiEl && activeEmojiEl !== target && activeEmojiEl.isConnected) {
      activeEmojiEl.tabIndex = -1;
    }
    const key = target.dataset.emojiKey ?? null;
    if (key) activeEmojiKey = key;
    target.tabIndex = 0;
    activeEmojiEl = target;
  }

  function emojiButtonFromEvent(event: Event): HTMLButtonElement | null {
    return (event.target as Element | null)?.closest<HTMLButtonElement>("button[data-emoji]") ?? null;
  }

  function handleGridClick(event: MouseEvent) {
    const btn = emojiButtonFromEvent(event);
    const emoji = btn?.dataset.emoji;
    if (emoji) pick(emoji);
  }

  function handleGridContextMenu(event: MouseEvent) {
    const btn = emojiButtonFromEvent(event);
    const emoji = btn?.dataset.emoji;
    if (emoji) toggleFavorite(emoji, event);
  }

  function handleGridFocusIn(event: FocusEvent) {
    const btn = emojiButtonFromEvent(event);
    if (btn) makeCurrent(btn);
  }

  // Sliding pill spring along the horizontal category bar.
  $effect(() => {
    const strip = catsEl;
    const pill = pillEl;
    void categories.length;
    if (!strip || !pill) {
      pillSpring = null;
      lastPillCat = null;
      return;
    }
    const spring = createPillSpring(strip, pill, "x");
    pillSpring = spring;
    lastPillCat = untrack(() => activeCat);

    const syncImmediate = () => {
      spring.sync(strip.querySelector<HTMLElement>('[role="tab"].on'), true);
    };

    let roRaf = 0;
    const scheduleSync = () => {
      if (roRaf) return;
      roRaf = requestAnimationFrame(() => {
        roRaf = 0;
        syncImmediate();
      });
    };

    syncImmediate();

    const observer = new ResizeObserver(scheduleSync);
    observer.observe(strip);
    for (const tab of strip.querySelectorAll<HTMLElement>('[role="tab"]')) observer.observe(tab);
    strip.addEventListener("scroll", scheduleSync, { passive: true });

    return () => {
      if (roRaf) cancelAnimationFrame(roRaf);
      strip.removeEventListener("scroll", scheduleSync);
      observer.disconnect();
      spring.destroy();
      if (pillSpring === spring) pillSpring = null;
    };
  });

  $effect(() => {
    const currentCat = activeCat;
    void categories;
    const strip = catsEl;
    const spring = pillSpring;
    if (!strip || !spring) return;
    const immediate = lastPillCat === null || lastPillCat === currentCat;
    lastPillCat = currentCat;
    spring.sync(strip.querySelector<HTMLElement>('[role="tab"].on'), immediate);
  });

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (searchInput) {
      searchInput.focus({ preventScroll: true });
    } else {
      const first = panel?.querySelector<HTMLButtonElement>(".grid button[data-emoji]");
      if (first) {
        makeCurrent(first);
        first.focus({ preventScroll: true });
      } else {
        panel?.focus({ preventScroll: true });
      }
    }
    const mountRestRaf = requestAnimationFrame(() => {
      allGroupsMounted = true;
    });
    return () => {
      pickerDestroyed = true;
      setLoadSeq += 1;
      thumbGen += 1;
      thumbQueue = [];
      thumbQueuedSet.clear();
      thumbKeepIds.clear();
      thumbMap = {};
      setItemsCache.clear();
      cancelAnimationFrame(mountRestRaf);
      if (scrollGroupRaf) cancelAnimationFrame(scrollGroupRaf);
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function isStopAvailable(el: HTMLElement | null | undefined): el is HTMLElement {
    if (!el || (el as HTMLButtonElement).disabled || el.closest("[hidden], [inert]")) return false;
    return el.style.display !== "none" && el.style.visibility !== "hidden";
  }

  function visiblePanelControls(selector: string): HTMLElement[] {
    if (!panel) return [];
    return Array.from(panel.querySelectorAll<HTMLElement>(selector)).filter(isStopAvailable);
  }

  function tabStops(): HTMLElement[] {
    if (!panel) return [];
    const stops: HTMLElement[] = [];
    if (pickerTab === "emoji") {
      if (isStopAvailable(searchInput)) stops.push(searchInput);
      const pinBtn = panel.querySelector<HTMLButtonElement>("button.emoji-pin-btn");
      if (isStopAvailable(pinBtn)) stops.push(pinBtn);
    }
    stops.push(...visiblePanelControls(".picker-mode-bar button[role='tab']:not(:disabled)"));
    if (pickerTab === "emoji") {
      const activeTab = catsEl?.querySelector<HTMLButtonElement>('button[role="tab"][tabindex="0"]:not(:disabled)');
      if (isStopAvailable(activeTab)) stops.push(activeTab);
      const activeEmoji = emojiButtons().find((button) => button.tabIndex === 0 && isStopAvailable(button));
      if (activeEmoji) stops.push(activeEmoji);
    } else if (pickerTab === "stickers") {
      stops.push(...visiblePanelControls(".sticker-packs button.sticker-pack-pill"));
      stops.push(...visiblePanelControls(".sticker-grid button.sticker-cell"));
      stops.push(...visiblePanelControls(".picker-more-btn"));
    } else if (pickerTab === "gifs") {
      stops.push(...visiblePanelControls(".gif-grid button.gif-cell"));
      stops.push(...visiblePanelControls(".picker-more-btn"));
    }
    return stops;
  }

  function trapTab(event: KeyboardEvent) {
    if (!panel) return;
    const stops = tabStops();
    if (stops.length === 0) {
      event.preventDefault();
      panel.focus();
      return;
    }
    event.preventDefault();
    const active = document.activeElement as HTMLElement | null;
    const idx = active ? stops.indexOf(active) : -1;
    if (idx === -1) {
      (event.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
      return;
    }
    const next = (idx + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
    stops[next].focus();
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (pickerTab === "emoji" && query) {
        query = "";
        searchInput?.focus({ preventScroll: true });
        return;
      }
      onclose();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }

  async function selectCategory(catId: string) {
    activeCat = catId;
    suppressScrollUntil = performance.now() + 240;
    if (query) {
      query = "";
      await tick();
    }
    if (!allGroupsMounted) {
      allGroupsMounted = true;
      await tick();
    }
    const target = scrollEl?.querySelector<HTMLElement>(`[data-group="${catId}"]`);
    target?.scrollIntoView({ block: "start" });
  }

  function onScrollGroups() {
    if (!scrollEl || trimmedQuery) return;
    if (performance.now() < suppressScrollUntil) return;
    if (scrollGroupRaf) return;
    scrollGroupRaf = requestAnimationFrame(() => {
      scrollGroupRaf = 0;
      if (!scrollEl || trimmedQuery) return;
      if (performance.now() < suppressScrollUntil) return;
      const headings = [...scrollEl.querySelectorAll<HTMLElement>("[data-group]")];
      if (headings.length === 0) return;
      const scrollTopEdge = scrollEl.getBoundingClientRect().top;
      if (scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 4) {
        const currentTarget = scrollEl.querySelector<HTMLElement>(`[data-group="${activeCat}"]`);
        if (currentTarget && currentTarget.getBoundingClientRect().top >= scrollTopEdge - 4) return;
      }
      let current = headings[0].dataset.group ?? activeCat;
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top <= scrollTopEdge + 12) {
          current = heading.dataset.group ?? current;
        } else {
          break;
        }
      }
      if (current && current !== activeCat) activeCat = current;
    });
  }

  function navigate(event: KeyboardEvent) {
    const target = event.target as HTMLElement | null;
    if (target === searchInput) {
      if (event.key === "ArrowDown") {
        const buttons = emojiButtons();
        const current = buttons.find((b) => b.tabIndex === 0) ?? buttons[0];
        if (current) {
          event.preventDefault();
          event.stopPropagation();
          makeCurrent(current);
          current.focus();
        }
      }
      return;
    }

    if (target?.closest(".picker-mode-bar")) {
      const modeKeys = ["ArrowLeft", "ArrowRight", "Home", "End"];
      if (!modeKeys.includes(event.key)) return;
      const tabs = visiblePanelControls(".picker-mode-bar button[role='tab']:not(:disabled)");
      if (tabs.length === 0) return;
      const idx = Math.max(0, tabs.indexOf(target as HTMLButtonElement));
      let next = idx;
      if (event.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
      else if (event.key === "ArrowRight") next = (idx + 1) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      event.preventDefault();
      event.stopPropagation();
      tabs[next].click();
      tabs[next].focus();
      return;
    }

    if (target?.closest(".emoji-cats")) {
      const catKeys = ["ArrowLeft", "ArrowRight", "Home", "End"];
      if (!catKeys.includes(event.key)) return;
      const tabs = catButtons();
      if (tabs.length === 0) return;
      const idx = Math.max(0, tabs.indexOf(target as HTMLButtonElement));
      let next = idx;
      if (event.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
      else if (event.key === "ArrowRight") next = (idx + 1) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      event.preventDefault();
      event.stopPropagation();
      const cat = categories[next];
      if (cat) void selectCategory(cat.id);
      tabs[next].focus();
      return;
    }

    const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const buttons = emojiButtons();
    if (buttons.length === 0) return;
    const active = document.activeElement as HTMLButtonElement;
    const at = Math.max(0, buttons.indexOf(active));
    const gridEl = active?.closest<HTMLElement>(".grid");
    const rawCols = gridEl ? getComputedStyle(gridEl).gridTemplateColumns.trim() : "";
    const parsedCols = rawCols && rawCols !== "none" ? rawCols.split(/\s+/).length : 0;
    const cols = parsedCols > 0 ? parsedCols : 8;
    let next = at;
    switch (event.key) {
      case "ArrowLeft":
        next = Math.max(0, at - 1);
        break;
      case "ArrowRight":
        next = Math.min(buttons.length - 1, at + 1);
        break;
      case "ArrowUp":
        next = Math.max(0, at - cols);
        break;
      case "ArrowDown":
        next = Math.min(buttons.length - 1, at + cols);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = buttons.length - 1;
        break;
    }
    event.preventDefault();
    event.stopPropagation();
    makeCurrent(buttons[next]);
    buttons[next].focus();
  }

  function pick(emoji: string) {
    recent = [emoji, ...recent.filter((e) => e !== emoji)].slice(0, RECENT_MAX);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    } catch {
      // Not remembered; fine.
    }
    onpick(emoji);
    // The panel is modal: after a pick both the composer focus and Tab must
    // return to the chat, not stay trapped in the grid unless pinned open.
    if (!settings.emojiKeepOpen) onclose();
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="emoji-backdrop" onclick={onclose} role="presentation"></div>
<div
  class="emoji-panel glass-panel-static"
  role="dialog"
  aria-modal="true"
  aria-label="Эмодзи"
  tabindex="-1"
  bind:this={panel}
  onkeydown={navigate}
>
  <div class="emoji-head">
    {#if pickerTab === "emoji"}
      <div class="emoji-search-row">
        <input
          class="emoji-search"
          type="search"
          placeholder="Поиск эмодзи"
          aria-label="Поиск эмодзи"
          bind:value={query}
          bind:this={searchInput}
        />
        <button
          type="button"
          class="emoji-pin-btn"
          class:on={settings.emojiKeepOpen}
          aria-pressed={settings.emojiKeepOpen}
          aria-label="Не закрывать панель после выбора эмодзи"
          title="Не закрывать панель после выбора эмодзи"
          onclick={() => {
            settings.emojiKeepOpen = !settings.emojiKeepOpen;
            saveSettings();
          }}
        >
          📌
        </button>
      </div>
    {/if}
    {#if hasMediaTabs}
      <div class="picker-mode-bar" class:solo={pickerTab !== "emoji"} role="tablist" aria-label="Режим панели">
        <button
          type="button"
          role="tab"
          aria-selected={pickerTab === "emoji"}
          class:on={pickerTab === "emoji"}
          onclick={() => (pickerTab = "emoji")}
        >
          Эмодзи
        </button>
        {#if onpicksticker}
          <button
            type="button"
            role="tab"
            aria-selected={pickerTab === "stickers"}
            class:on={pickerTab === "stickers"}
            onclick={() => void openStickersTab()}
          >
            Стикеры
          </button>
        {/if}
        {#if onpickgif}
          <button
            type="button"
            role="tab"
            aria-selected={pickerTab === "gifs"}
            class:on={pickerTab === "gifs"}
            onclick={() => void openGifsTab()}
          >
            GIF
          </button>
        {/if}
      </div>
    {/if}
    {#if pickerTab === "emoji"}
      <div
        class="emoji-cats"
        role="tablist"
        aria-label="Категории эмодзи"
        bind:this={catsEl}
      >
      <div class="cats-pill" bind:this={pillEl} aria-hidden="true"></div>
      {#each categories as cat (cat.id)}
        <button
          type="button"
          role="tab"
          aria-selected={activeCat === cat.id}
          aria-label={cat.title}
          title={cat.title}
          class:on={activeCat === cat.id}
          tabindex={activeCat === cat.id ? 0 : -1}
          onclick={() => selectCategory(cat.id)}
        >
          <Icon name={cat.icon} size={16} tone="solid" />
        </button>
      {/each}
    </div>
    {/if}
  </div>

  {#if pickerTab === "stickers"}
    <div class="sticker-packs">
      {#each stickerSets as set (set.id)}
        <button
          type="button"
          class="sticker-pack-pill"
          class:on={activeSetId === set.id}
          title={set.title}
          onclick={() => void selectStickerSet(set)}
        >
          {set.title}
        </button>
      {/each}
    </div>
    <div class="emoji-scroll" onscroll={(event) => handleMediaScroll("stickers", event)}>
      {#if stickerLoading && stickerItems.length === 0}
        <p class="empty">Загрузка стикеров…</p>
      {:else if stickerError}
        <p class="empty">{stickerError}</p>
      {:else if stickerItems.length === 0}
        <p class="empty">Нет сохранённых стикерпаков</p>
      {:else}
        <div class="sticker-grid">
          {#each visibleStickerItems as st (st.docId)}
            <button
              type="button"
              class="sticker-cell"
              title={st.alt || "Отправить стикер"}
              onclick={() => pickSticker(st.docId)}
            >
              {#if thumbMap[st.docId]}
                <img src={thumbMap[st.docId]} alt={st.alt || "Стикер"} loading="lazy" decoding="async" />
              {:else}
                <span>{st.alt || "✨"}</span>
              {/if}
            </button>
          {/each}
        </div>
        {#if stickerLimit < stickerItems.length}
          <button type="button" class="picker-more-btn" onclick={loadMoreStickers}>
            Показать ещё ({stickerItems.length - stickerLimit})
          </button>
        {/if}
      {/if}
    </div>
  {:else if pickerTab === "gifs"}
    <div class="emoji-scroll" onscroll={(event) => handleMediaScroll("gifs", event)}>
      {#if gifsLoading && savedGifs.length === 0}
        <p class="empty">Загрузка GIF…</p>
      {:else if gifsError}
        <p class="empty">{gifsError}</p>
      {:else if savedGifs.length === 0}
        <p class="empty">Нет сохранённых GIF</p>
      {:else}
        <div class="gif-grid">
          {#each visibleSavedGifs as gif (gif.docId)}
            <button
              type="button"
              class="gif-cell"
              title="Отправить GIF"
              onclick={() => pickGif(gif.docId)}
            >
              {#if thumbMap[gif.docId]}
                <img src={thumbMap[gif.docId]} alt="GIF" loading="lazy" decoding="async" />
              {:else}
                <span class="gif-badge">GIF</span>
              {/if}
            </button>
          {/each}
        </div>
        {#if gifLimit < savedGifs.length}
          <button type="button" class="picker-more-btn" onclick={loadMoreGifs}>
            Показать ещё ({savedGifs.length - gifLimit})
          </button>
        {/if}
      {/if}
    </div>
  {:else}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="emoji-scroll"
    bind:this={scrollEl}
    onscroll={onScrollGroups}
    onclick={handleGridClick}
    oncontextmenu={handleGridContextMenu}
    onfocusin={handleGridFocusIn}
  >
    {#if !trimmedQuery && favorites.length > 0}
      <div class="emoji-group-block">
        <p class="group" data-group="favorites">Избранные</p>
        <div class="grid">
          {#each favorites as emoji (emoji)}
            {@const key = `favorites:${emoji}`}
            <button
              data-emoji={emoji}
              data-emoji-key={key}
              class="fav-emoji"
              aria-label={`Эмодзи ${emoji}`}
              title={`Вставить ${emoji} (ПКМ — убрать из избранного)`}
              tabindex={key === effectiveActiveKey ? 0 : -1}
            >{emoji}</button>
          {/each}
        </div>
      </div>
    {/if}
    {#if !trimmedQuery && recent.length > 0}
      <div class="emoji-group-block">
        <p class="group" data-group="recent">Недавние</p>
        <div class="grid">
          {#each recent as emoji (emoji)}
            {@const key = `recent:${emoji}`}
            <button
              data-emoji={emoji}
              data-emoji-key={key}
              class:fav-emoji={favoriteSet.has(emoji)}
              aria-label={`Эмодзи ${emoji}`}
              title={`Вставить ${emoji} (ПКМ — ★ избранное)`}
              tabindex={key === effectiveActiveKey ? 0 : -1}
            >{emoji}</button>
          {/each}
        </div>
      </div>
    {/if}
    {#each visibleGroups as group (group.id)}
      <div class="emoji-group-block">
        <p class="group" data-group={group.id}>{group.title}</p>
        <div class="grid">
          {#each group.emojis as emoji, index (index)}
            {@const key = `${group.id}:${index}`}
            <button
              data-emoji={emoji}
              data-emoji-key={key}
              class:fav-emoji={favoriteSet.has(emoji)}
              aria-label={`Эмодзи ${emoji}`}
              title={`Вставить ${emoji} (ПКМ — ★ избранное)`}
              tabindex={key === effectiveActiveKey ? 0 : -1}
            >{emoji}</button>
          {/each}
        </div>
      </div>
    {:else}
      <p class="empty">Ничего не найдено</p>
    {/each}
  </div>
  {/if}
</div>

<style>
  .emoji-backdrop {
    position: fixed;
    inset: 0;
    z-index: calc(var(--z-picker, 35) - 1);
  }

  .emoji-panel {
    position: absolute;
    bottom: calc(var(--chat-bottom-inset, 68px) + 8px);
    left: max(12px, calc((100% - 820px) / 2 + 16px));
    z-index: var(--z-picker, 35);
    width: min(340px, calc(100% - 24px));
    max-height: min(320px, max(0px, calc(100dvh - var(--chat-bottom-inset, 68px) - 24px)));
    display: flex;
    flex-direction: column;
    padding: 8px;
    overflow: hidden;
    border-radius: var(--radius-card, 22px);
    animation: emoji-pop 170ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes emoji-pop {
    from {
      opacity: 0;
      transform: translateY(6px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .emoji-head {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--contour-edge);
  }

  .emoji-search-row {
    flex: 1 0 100%;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .emoji-search {
    flex: 1;
    min-width: 0;
    min-height: 30px;
    height: auto;
    padding: 4px 12px;
    border-radius: var(--radius-pill, 9999px);
    border: 1px solid var(--border);
    background: var(--bg-input);
    box-shadow: none;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.25;
  }

  .emoji-pin-btn {
    flex: none;
    width: 30px;
    height: 30px;
    border: 0;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 8%, transparent);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    opacity: 0.65;
  }

  .emoji-pin-btn.on {
    opacity: 1;
    background: color-mix(in srgb, var(--accent) 26%, transparent);
  }

  .emoji-search:focus {
    border-color: var(--accent);
  }

  .emoji-cats {
    position: relative;
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    overflow-x: auto;
    overscroll-behavior: contain;
    scrollbar-width: none;
  }

  .emoji-cats::-webkit-scrollbar {
    display: none;
  }

  .cats-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0;
    border-radius: var(--radius-pill, 9999px);
    background: color-mix(in srgb, var(--accent) 20%, rgb(18 23 34 / 72%));
    border: 1px solid color-mix(in srgb, var(--accent) 44%, var(--contour-edge));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
  }

  :global(:where(:root[data-theme="light"])) .emoji-search {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .cats-pill {
    background: color-mix(in srgb, var(--accent) 16%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(15 23 42 / 16%));
    box-shadow: 0 1px 2px rgb(15 23 42 / 6%);
  }

  .emoji-cats button[role="tab"] {
    position: relative;
    z-index: 1;
    flex: 1 0 auto;
    min-width: 32px;
    min-height: 30px;
    height: auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 2px 6px;
    border: none;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
  }

  .emoji-cats button[role="tab"]:hover:not(.on) {
    color: var(--text);
  }

  .emoji-cats button[role="tab"].on {
    color: var(--accent);
  }

  .emoji-cats button[role="tab"]:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .emoji-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 2px 0 4px;
  }

  .group {
    margin: 8px 4px;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .empty {
    margin: 24px 8px;
    text-align: center;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .emoji-group-block {
    content-visibility: auto;
    contain: layout style paint;
    contain-intrinsic-size: auto 180px;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(
      auto-fill,
      minmax(min(max(36px, calc(26px * var(--text-scale, var(--scale, 1)))), 100%), 1fr)
    );
    contain: layout style;
  }

  .grid button {
    height: max(36px, calc(28px * var(--text-scale, var(--scale, 1))));
    padding: 0;
    border: none;
    border-radius: 10px;
    background: transparent;
    font-size: calc(22px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
  }

  .grid button:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
  }

  .grid button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .grid button.fav-emoji {
    box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--accent) 55%, transparent);
  }

  .picker-mode-bar button:focus-visible,
  .sticker-pack-pill:focus-visible,
  .sticker-cell:focus-visible,
  .gif-cell:focus-visible,
  .picker-more-btn:focus-visible,
  .emoji-pin-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .picker-mode-bar {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 55%;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: var(--radius-pill, 9999px);
    overflow-x: auto;
    overscroll-behavior: contain;
    scrollbar-width: none;
    background: color-mix(in srgb, var(--bg-input) 78%, transparent);
  }

  .picker-mode-bar::-webkit-scrollbar {
    display: none;
  }

  .picker-mode-bar button {
    flex: 0 0 auto;
    min-height: 30px;
    padding: 3px 10px;
    border: none;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    font-size: var(--fs-xs);
    font-weight: 600;
    line-height: 1.2;
    white-space: nowrap;
    cursor: pointer;
  }

  .picker-mode-bar button.on {
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    color: var(--text);
  }

  .picker-mode-bar.solo {
    flex: 1 1 100%;
    max-width: none;
  }

  .picker-mode-bar.solo button {
    flex: 1 1 0;
  }

  .sticker-packs {
    display: flex;
    gap: 4px;
    padding: 6px 0 4px;
    overflow-x: auto;
    scrollbar-width: none;
    flex: none;
  }

  .sticker-packs::-webkit-scrollbar {
    display: none;
  }

  .sticker-pack-pill {
    flex: none;
    max-width: 110px;
    padding: 4px 9px;
    border: none;
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-input) 75%, transparent);
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }

  .sticker-pack-pill.on {
    background: color-mix(in srgb, var(--accent) 24%, transparent);
    color: var(--text);
  }

  .sticker-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(64px, 100%), 1fr));
    gap: 6px;
    padding: 4px 0;
  }

  .sticker-cell {
    aspect-ratio: 1;
    padding: 4px;
    border: none;
    border-radius: 10px;
    background: transparent;
    display: grid;
    place-items: center;
    font-size: calc(24px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .sticker-cell:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
  }

  .sticker-cell img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .gif-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(108px, 100%), 1fr));
    gap: 6px;
    padding: 6px 0;
  }

  .gif-cell {
    aspect-ratio: 4 / 3;
    padding: 0;
    border: none;
    border-radius: 10px;
    overflow: hidden;
    background: color-mix(in srgb, var(--bg-input) 78%, transparent);
    display: grid;
    place-items: center;
    cursor: pointer;
  }

  .gif-cell img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .gif-badge {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    color: var(--text-dim);
  }

  .picker-more-btn {
    width: 100%;
    margin: 4px 0 8px;
    padding: 7px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: color-mix(in srgb, var(--bg-input) 72%, transparent);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
  }

  .picker-more-btn:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
  }

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .emoji-panel {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) :is(.grid button, .emoji-cats button[role="tab"]) {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .emoji-panel,
    .grid button,
    .emoji-cats button[role="tab"] {
      animation: none;
      transition: none;
    }

    .emoji-scroll,
    .emoji-cats {
      scroll-behavior: auto;
    }
  }
</style>