import { tick } from "svelte";
import { applyComposerEdit, replacement, toggleLines, toggleMarker, wholeCharacters, type ComposerEdit } from "../../lib/composerEdits";
import type { ComposerFormatAction, ComposerSelectionSnapshot } from "../../lib/ComposerSelectionMenu.svelte";
import { composerLinkTarget, escapeLinkLabel, type Message } from "../../lib/ipc";
import { openMenu, type MenuItem } from "../../lib/menu.svelte";
import { showToast } from "../../lib/notify.svelte";
import { extractWikiQueryHint, extractGithubTargetHint } from "../../lib/quickLookup";
import { cleanTextUrls } from "../../lib/urlCleanerLazy";

/** Live accessors keep edits attached to their pane and revision, while selection,
 * composition, clipboard continuations and link dialog state belong to the editor. */
export function createComposerEditing(context: {
  readonly field: HTMLTextAreaElement | undefined; readonly draft: string; readonly draftRevision: number;
  readonly editing: Message | null; readonly editRevision: number; readonly masked: boolean; readonly stripOnPaste: boolean;
  current: () => boolean; menuOwner: symbol; pick: (files: FileList) => void;
  copy: (text: string, toast: string) => Promise<unknown>;
  lookup: (kind: "wiki" | "github", prefill: string, autoRun: boolean) => void;
}) {
  let linkModal = $state<{ start: number; end: number; isCurrent: () => boolean; text: string; url: string; error: string } | null>(null);
  // The URL field of the open link modal. Ctrl+K hands the keyboard here: the
  // first keystroke types the address, not into the hidden composer.
  let linkUrlInput = $state<HTMLInputElement>();
  let composerHasSelection = $state(false);
  let composerSnapshot = $state<ComposerSelectionSnapshot | null>(null);
  let composerComposing = $state(false);
  let formatBarEl = $state<HTMLDivElement>();

  function syncComposerSelection() {
    if (!context.field || document.activeElement !== context.field || composerComposing) {
      composerHasSelection = false;
      return;
    }
    const start = context.field.selectionStart ?? 0;
    const end = context.field.selectionEnd ?? 0;
    composerHasSelection = start < end;
    composerSnapshot = composerHasSelection ? composerSelection(start, end) : null;
  }

  function formatComposerSelection(action: ComposerFormatAction) {
    const selection = composerSnapshot;
    if (!selection?.isCurrent()) { composerHasSelection = false; return; }
    const { start, end } = selection;
    const markers = { bold: "**", italic: "__", underline: "++", strike: "~~", code: "`", spoiler: "||" };
    if (action === "quote") quoteSelection(start, end);
    else if (action === "link") { openLinkModal(start, end); composerHasSelection = false; }
    else wrapSelection(markers[action], start, end);
  }

  function handleComposerBlur(event: FocusEvent) {
    const next = event.relatedTarget as Node | null;
    if (next && (next === context.field || formatBarEl?.contains(next))) return;
    composerHasSelection = false;
  }

  $effect(() => {
    const onSelectionChange = () => {
      if (document.activeElement === context.field) {
        syncComposerSelection();
      } else if (composerHasSelection && !formatBarEl?.contains(document.activeElement)) {
        composerHasSelection = false;
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  });

  function applyEdit(edit: ComposerEdit) {
    const field = context.field;
    if (!field || context.masked || !context.current()) return false;
    if (context.draft.length - (edit.end - edit.start) + edit.text.length > field.maxLength) {
      showToast("Для этой правки не хватает места. Сократите сообщение.", "error");
      return false;
    }
    if (!applyComposerEdit(field, context.draft, edit)) return false;
    syncComposerSelection();
    return true;
  }

  function insertAtRange(start: number, end: number, text: string) {
    return applyEdit(replacement(wholeCharacters(context.draft, start, end), text));
  }

  function wrapSelection(marker: string, start = context.field?.selectionStart ?? context.draft.length, end = context.field?.selectionEnd ?? start) {
    applyEdit(toggleMarker(context.draft, start, end, marker));
  }

  function quoteSelection(start = context.field?.selectionStart ?? context.draft.length, end = context.field?.selectionEnd ?? start) {
    applyEdit(toggleLines(context.draft, start, end, "> "));
  }

  // Keep the raw offsets for staleness checks. The clipboard and every edit
  // must use the same full characters, even for a split UTF-16 selection.
  function composerSelection(rawStart = context.field?.selectionStart ?? context.draft.length, rawEnd = context.field?.selectionEnd ?? rawStart) {
    const editor = context.field;
    if (!editor || context.masked || editor.disabled || editor.value !== context.draft) return null;
    const source = context.draft;
    const revision = context.draftRevision;
    const edit = context.editing;
    const editRev = context.editRevision;
    const isCurrent = () => context.current() && !context.masked && context.field === editor &&
      !editor.disabled && editor.value === source && context.draft === source && context.draftRevision === revision &&
      context.editing === edit && context.editRevision === editRev && editor.selectionStart === rawStart && editor.selectionEnd === rawEnd;
    return { editor, source, isCurrent, rawStart, rawEnd, ...wholeCharacters(source, rawStart, rawEnd) };
  }

  function openLinkModal(start?: number, end?: number) {
    const selection = composerSelection(start, end);
    if (!selection) return;
    linkModal = {
      start: selection.start,
      end: selection.end,
      isCurrent: selection.isCurrent,
      text: selection.source.slice(selection.start, selection.end),
      url: "",
      error: "",
    };
    void tick().then(() => linkUrlInput?.focus());
  }

  function submitLinkModal() {
    if (!linkModal) return;
    if (!linkModal.isCurrent()) {
      linkModal.error = "Текст или выделение изменились. Закройте окно и выберите текст заново.";
      return;
    }
    const target = composerLinkTarget(linkModal.url);
    if (!target) {
      linkModal.error = "Введите корректную ссылку (https://…)";
      return;
    }
    const label = linkModal.text.trim() || linkModal.url.trim();
    const inserted = `[${escapeLinkLabel(label)}](${target})`;
    const { start, end } = linkModal;
    if (context.field && context.draft.length - (end - start) + inserted.length > context.field.maxLength) {
      linkModal.error = "Ссылка не помещается в сообщение. Сократите текст или адрес.";
      return;
    }
    if (applyEdit(replacement({ start, end }, inserted))) linkModal = null;
  }

  function composerMenu(event: MouseEvent) {
    const selection = composerSelection();
    if (!selection) return;
    const { editor, source, start: selStart, end: selEnd, rawStart, rawEnd, isCurrent: selectionCurrent } = selection;
    const hasSel = selStart < selEnd;
    const hasText = source.length > 0;
    const items: MenuItem[] = [
      {
        label: "Вырезать",
        icon: "cut",
        shortcut: "Ctrl+X",
        disabled: !hasSel,
        action: async () => {
          if (!selectionCurrent()) return;
          try {
            const clipboard = navigator.clipboard;
            if (!clipboard?.writeText) return;
            await clipboard.writeText(source.slice(selStart, selEnd));
          } catch {
            return;
          }
          if (selectionCurrent()) insertAtRange(selStart, selEnd, "");
        },
      },
      {
        label: "Копировать",
        icon: "copy",
        shortcut: "Ctrl+C",
        disabled: !hasSel,
        action: () => {
          if (selectionCurrent()) {
            void context.copy(source.slice(selStart, selEnd), "Текст скопирован");
          }
        },
      },
      {
        label: "Вставить",
        icon: "paste",
        shortcut: "Ctrl+V",
        action: async () => {
          if (!selectionCurrent()) return;
          try {
            if (typeof navigator.clipboard?.read === "function" && typeof DataTransfer !== "undefined") {
              const items = await navigator.clipboard.read();
              if (!selectionCurrent()) return;
              const imgItem = items.find((item) => item.types.some((t) => t.startsWith("image/")));
              if (imgItem) {
                const imgType = imgItem.types.includes("image/png")
                  ? "image/png"
                  : imgItem.types.find((t) => t.startsWith("image/"))!;
                const blob = await imgItem.getType(imgType);
                if (!selectionCurrent()) return;
                const ext = imgType.split("/")[1]?.split(";")[0] || "png";
                const transfer = new DataTransfer();
                transfer.items.add(new File([blob], `clipboard.${ext}`, { type: imgType }));
                context.pick(transfer.files);
                return;
              }
            }
            const raw = await navigator.clipboard?.readText?.();
            if (!raw || !selectionCurrent()) return;
            const pending = context.stripOnPaste ? cleanTextUrls(raw) : raw;
            const text = typeof pending === "string" ? pending : await pending;
            if (selectionCurrent()) insertAtRange(selStart, selEnd, text);
          } catch {
            // Fallback to text-only paste when clipboard.read() is unavailable or denied.
            try {
              const raw = await navigator.clipboard?.readText?.();
              if (!raw || !selectionCurrent()) return;
              const pending = context.stripOnPaste ? cleanTextUrls(raw) : raw;
              const text = typeof pending === "string" ? pending : await pending;
              if (selectionCurrent()) insertAtRange(selStart, selEnd, text);
            } catch {
              // Clipboard read denied or unavailable.
            }
          }
        },
      },
      {
        label: "Вставить как обычный текст",
        icon: "paste",
        shortcut: "Ctrl+Shift+V",
        action: async () => {
          if (!selectionCurrent()) return;
          try {
            const raw = await navigator.clipboard?.readText?.();
            if (!raw || !selectionCurrent()) return;
            insertAtRange(selStart, selEnd, raw);
          } catch {
            // Clipboard read denied or unavailable.
          }
        },
      },
      {
        label: "Выделить всё",
        icon: "selectAll",
        shortcut: "Ctrl+A",
        disabled: !hasText,
        action: () => {
          if (!selectionCurrent()) return;
          editor.focus();
          editor.setSelectionRange(0, source.length);
        },
      },
      {
        label: "Жирный",
        separator: true,
        icon: "bold",
        shortcut: "Ctrl+B",
        action: () => { if (selectionCurrent()) wrapSelection("**", selStart, selEnd); },
      },
      {
        label: "Курсив",
        icon: "italic",
        shortcut: "Ctrl+I",
        action: () => { if (selectionCurrent()) wrapSelection("__", selStart, selEnd); },
      },
      {
        label: "Подчёркнутый",
        icon: "underline",
        shortcut: "Ctrl+U",
        action: () => { if (selectionCurrent()) wrapSelection("++", selStart, selEnd); },
      },
      {
        label: "Зачёркнутый",
        icon: "strike",
        shortcut: "Ctrl+Shift+X",
        action: () => { if (selectionCurrent()) wrapSelection("~~", selStart, selEnd); },
      },
      {
        label: "Моноширинный",
        icon: "code",
        shortcut: "Ctrl+Shift+M",
        action: () => { if (selectionCurrent()) wrapSelection("`", selStart, selEnd); },
      },
      {
        label: "Скрытый",
        icon: "spoiler",
        shortcut: "Ctrl+Shift+H",
        action: () => { if (selectionCurrent()) wrapSelection("||", selStart, selEnd); },
      },
      {
        label: "Цитата",
        icon: "quote",
        action: () => { if (selectionCurrent()) quoteSelection(selStart, selEnd); },
      },
      {
        label: "Добавить ссылку",
        icon: "link",
        shortcut: "Ctrl+K",
        action: () => { if (selectionCurrent()) openLinkModal(rawStart, rawEnd); },
      },
      {
        label: "Отразить текст",
        icon: "flip",
        disabled: !hasText,
        action: () => {
          if (!selectionCurrent()) return;
          const reverseGraphemes = (str: string) => {
            if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
              const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
              return [...seg.segment(str)].map((s) => s.segment).reverse().join("");
            }
            return [...str].reverse().join("");
          };
          if (hasSel) {
            insertAtRange(selStart, selEnd, reverseGraphemes(source.slice(selStart, selEnd)));
          } else {
            insertAtRange(0, source.length, reverseGraphemes(source));
          }
        },
      },
      {
        label: "Команды (Wiki / GitHub)",
        separator: true,
        icon: "search",
        action: () => {},
        submenu: [
          {
            label: hasSel ? "Найти выделенное в Wikipedia" : "Поиск в Wikipedia…",
            icon: "search",
            action: () => {
              if (!selectionCurrent()) return;
              const raw = hasSel ? source.slice(selStart, selEnd) : source;
              const hint = extractWikiQueryHint(raw);
              context.lookup("wiki", hint, hasSel && Boolean(hint));
            },
          },
          {
            label: hasSel ? "Проверить выделенное на GitHub" : "Проверить на GitHub…",
            icon: "code",
            action: () => {
              if (!selectionCurrent()) return;
              const raw = hasSel ? source.slice(selStart, selEnd) : source;
              const hint = extractGithubTargetHint(raw) ?? (hasSel ? raw.trim() : "");
              context.lookup("github", hint, Boolean(hint));
            },
          },
        ],
      },
    ];
    openMenu(event, items, null, context.menuOwner);
  }


  return {
    syncComposerSelection, formatComposerSelection, handleComposerBlur, applyEdit, insertAtRange, wrapSelection, quoteSelection, composerSelection, openLinkModal, submitLinkModal, composerMenu,
    get linkModal() { return linkModal; }, set linkModal(value: typeof linkModal) { linkModal = value; },
    get linkUrlInput() { return linkUrlInput; }, set linkUrlInput(value: typeof linkUrlInput) { linkUrlInput = value; },
    get composerHasSelection() { return composerHasSelection; }, set composerHasSelection(value: typeof composerHasSelection) { composerHasSelection = value; },
    get composerSnapshot() { return composerSnapshot; }, set composerSnapshot(value: typeof composerSnapshot) { composerSnapshot = value; },
    get composerComposing() { return composerComposing; }, set composerComposing(value: typeof composerComposing) { composerComposing = value; },
    get formatBarEl() { return formatBarEl; }, set formatBarEl(value: typeof formatBarEl) { formatBarEl = value; },
  };
}
