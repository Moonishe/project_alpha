<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    COMMANDS,
    availability,
    bindings,
    captureKeyTrigger,
    commandLabel,
    conflicts,
    isModifierCode,
    resetGroup,
    unsafeKeyInput,
    type Context,
    type Environment,
    type Group,
    type Overrides,
    type Trigger,
  } from "./index";

  let {
    value = {},
    context = "navigation" as Context,
    capabilities = {} as Readonly<Record<string, boolean>>,
    onChange,
  }: {
    value?: Overrides;
    context?: Context;
    capabilities?: Readonly<Record<string, boolean>>;
    onChange?: (next: Overrides) => void | Promise<void>;
  } = $props();

  const isDemo = $derived(onChange === undefined);

  let draft: Overrides = $state({});
  let captureId: string | null = $state(null);
  let captureKind: "key" | "mouse" | null = $state(null);
  let notice = $state("");
  let noticeError = $state(false);
  let saving = $state(false);
  let group: Group | "all" = $state("all");
  let writeSeq = 0;
  let pendingMouse: { id: string; button: number; target: EventTarget | null; at: number; modifiers: { alt: boolean; ctrl: boolean; meta: boolean; shift: boolean }; timer: ReturnType<typeof setTimeout> } | null = null;
  let suppressContextMenuUntil = 0;

  onDestroy(() => { clearPendingMouse(); });

  $effect(() => {
    draft = { ...value };
  });

  const groups: { id: Group; label: string }[] = [
    { id: "chats", label: "Чаты" },
    { id: "messages", label: "Сообщения" },
    { id: "rightMouse", label: "Правая кнопка мыши" },
    { id: "app", label: "Приложение и приватность" },
  ];

  function environment(_command: typeof COMMANDS[number]): Environment {
    return { context, capabilities };
  }

  function showNotice(text: string, isError = false) {
    notice = text;
    noticeError = isError;
  }

  function errorText(err: unknown): string {
    if (err instanceof Error && err.message) return err.message;
    if (typeof err === "string" && err) return err;
    return "неизвестная ошибка";
  }

  function commitDraft(updated: Overrides, validateId?: string): boolean {
    if (validateId !== undefined) {
      const issues = conflicts(updated);
      const own = issues.find((item) => item.first === validateId || item.second === validateId);
      if (own) {
        showNotice(`Конфликт: ${commandLabel(own.first)} (${own.first}) и ${commandLabel(own.second)} (${own.second})`, true);
        return false;
      }
    }
    const previous = { ...draft };
    draft = updated;
    showNotice("", false);

    if (!onChange) return true;

    const seq = ++writeSeq;
    saving = true;
    try {
      const result = onChange(updated);
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        void Promise.resolve(result)
          .then(() => {
            if (seq === writeSeq) saving = false;
          })
          .catch((err) => {
            if (seq === writeSeq) {
              saving = false;
              draft = previous;
              showNotice(`Не удалось сохранить: ${errorText(err)}. Изменения отменены.`, true);
            }
          });
      } else if (seq === writeSeq) {
        saving = false;
      }
      return true;
    } catch (err) {
      if (seq === writeSeq) {
        saving = false;
        draft = previous;
        showNotice(`Не удалось сохранить: ${errorText(err)}. Изменения отменены.`, true);
      }
      return false;
    }
  }

  function setDraft(id: string, next: readonly Trigger[] | null): boolean {
    return commitDraft({ ...draft, [id]: next }, id);
  }

  function disable(id: string) { setDraft(id, null); }
  function resetOne(id: string) {
    const updated = { ...draft };
    delete updated[id];
    commitDraft(updated);
  }
  function resetCurrentGroup() {
    if (group === "all") return;
    commitDraft(resetGroup(draft, group));
  }
  function beginCapture(id: string) {
    clearPendingMouse();
    captureId = id;
    captureKind = "key";
    showNotice("Нажмите сочетание клавиш. Escape или кнопка отмены завершает захват.", false);
  }
  function beginMouseCapture(id: string) {
    clearPendingMouse();
    captureId = id;
    captureKind = "mouse";
    showNotice("Нажмите кнопку мыши вне этого редактора; два одинаковых нажатия задают двойной клик.", false);
  }
  function cancelCapture() {
    clearPendingMouse();
    captureId = null;
    captureKind = null;
    suppressContextMenuUntil = 0;
    showNotice("", false);
  }
  function captureKey(event: KeyboardEvent) {
    if (!captureId || event.defaultPrevented) return;
    const isIme = Boolean(event.isComposing || event.keyCode === 229 || event.key === "Process");
    if (!isIme && (event.key === "Escape" || event.code === "Escape")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelCapture();
      return;
    }
    if (captureKind !== "key") return;
    if (unsafeKeyInput(event) || event.repeat) return;
    // Compute trigger BEFORE event.preventDefault() because captureKeyTrigger
    // rejects events whose default action was already prevented upstream.
    const trigger = captureKeyTrigger(event);
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.code || isModifierCode(event.code) || (event.ctrlKey && event.metaKey)) return;
    if (!trigger) return;
    if (setDraft(captureId, [trigger])) {
      captureId = null;
      captureKind = null;
    }
  }
  function clearPendingMouse() {
    if (pendingMouse) clearTimeout(pendingMouse.timer);
    pendingMouse = null;
  }
  function capturedPointerDown(event: PointerEvent) {
    if (captureKind !== "mouse" || !captureId || event.defaultPrevented || event.pointerType !== "mouse") return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".command-editor")) return;
    if (event.button < 0 || event.button > 4) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.button === 2) suppressContextMenuUntil = performance.now() + 1200;
    const modifiers = { alt: !!event.altKey, ctrl: !!event.ctrlKey, meta: !!event.metaKey, shift: !!event.shiftKey };
    const previous = pendingMouse;
    const sameClickPair = previous && previous.id === captureId && previous.button === event.button && previous.target === event.target && event.timeStamp - previous.at >= 0 && event.timeStamp - previous.at <= 350 &&
      previous.modifiers.alt === modifiers.alt && previous.modifiers.ctrl === modifiers.ctrl && previous.modifiers.meta === modifiers.meta && previous.modifiers.shift === modifiers.shift;
    if (sameClickPair) {
      clearPendingMouse();
      completeMouse(event.button, 2, modifiers);
      return;
    }
    if (previous) {
      clearPendingMouse();
      completeMouse(previous.button, 1, previous.modifiers);
      if (!captureId) return;
    }
    if (event.button !== 2) {
      completeMouse(event.button, 1, modifiers);
      return;
    }
    const id = captureId;
    const timer = setTimeout(() => {
      const pending = pendingMouse;
      if (!pending || pending.id !== id) return;
      pendingMouse = null;
      completeMouse(pending.button, 1, pending.modifiers);
    }, 360);
    pendingMouse = { id, button: event.button, target: event.target, at: event.timeStamp, modifiers, timer };
  }
  function capturedContextMenu(event: MouseEvent) {
    if (captureKind !== "mouse" || !captureId || performance.now() > suppressContextMenuUntil) return;
    suppressContextMenuUntil = 0;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function completeMouse(button: number, clicks: 1 | 2, modifiers: { alt: boolean; ctrl: boolean; meta: boolean; shift: boolean }) {
    if (!captureId) return;
    const id = captureId;
    if (setDraft(id, [{ kind: "mouse", button, clicks, ...modifiers }])) {
      captureId = null;
      captureKind = null;
      suppressContextMenuUntil = 0;
    }
  }
  function triggerText(trigger: Trigger): string {
    if (trigger.kind === "mouse") {
      const button = trigger.button === 0 ? "ЛКМ" : trigger.button === 2 ? "ПКМ" : `Кнопка ${trigger.button}`;
      return `${trigger.alt ? "Alt+" : ""}${button}${trigger.clicks === 2 ? " ×2" : ""}`;
    }
    const keyName = /^Key[A-Z]$/.test(trigger.code) ? trigger.code.slice(3)
      : /^Digit[0-9]$/.test(trigger.code) ? trigger.code.slice(5)
      : ({ ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Slash: "/", Space: "Пробел", Escape: "Esc" } as Record<string, string>)[trigger.code] ?? trigger.code;
    const parts = [trigger.ctrl || trigger.mod ? "Ctrl/Cmd" : "", trigger.alt ? "Alt" : "", trigger.shift ? "Shift" : "", keyName].filter(Boolean);
    return parts.join("+");
  }
  function shownCommands() {
    return group === "all" ? COMMANDS : COMMANDS.filter((item) => item.group === group);
  }
  function commandStatus(command: typeof COMMANDS[number], reason: string | null, current: readonly Trigger[]): string {
    if (draft[command.id] === null) return "Отключено";
    if (reason) return reason;
    return current.length ? "Доступно" : "Нет назначения";
  }
</script>

<svelte:window onkeydowncapture={captureKey} onpointerdowncapture={capturedPointerDown} oncontextmenucapture={capturedContextMenu} />
<section class="command-editor" data-command-capturing={captureId ? "true" : undefined} aria-label="Редактор команд клавиатуры и мыши">
  <div class="editor-head">
    <div>
      <h3>Команды клавиатуры и мыши</h3>
      <p>Назначения применяются владельцем настроек после проверки конфликта.</p>
    </div>
    <label>Группа
      <select aria-label="Группа команд" value={group} onchange={(event) => { group = event.currentTarget.value as Group | "all"; }}>
        <option value="all">Все</option>
        {#each groups as item}<option value={item.id}>{item.label}</option>{/each}
      </select>
    </label>
  </div>
  {#if isDemo}
    <div class="demo-banner" role="note" data-demo-mode="true">
      <strong>Режим демонстрации:</strong> сохранение команд ещё не подключено — изменения видны только здесь и не применяются к приложению.
    </div>
  {/if}
  {#if saving}<div class="saving-note" role="status">Сохранение назначений…</div>{/if}
  {#if notice}<div class="capture-notice" class:is-error={noticeError} role={noticeError ? "alert" : "status"}><p class="command-notice" class:is-error={noticeError}>{notice}</p>{#if captureId}<button type="button" onclick={cancelCapture}>Отменить захват</button>{/if}</div>{/if}
  {#if conflicts(draft).length}
    <div class="conflict-list" role="alert" aria-label="Конфликты назначений">
      <strong>Есть конфликтующие назначения:</strong>
      {#each conflicts(draft) as conflict}<span>{commandLabel(conflict.first)} ↔ {commandLabel(conflict.second)} · {conflict.contexts.join(", ")}</span>{/each}
    </div>
  {/if}
  <div class="command-list">
    {#each shownCommands() as command (command.id)}
      {@const reason = availability(command, environment(command), draft)}
      {@const current = bindings(command, draft)}
      <article class:disabled={draft[command.id] === null} class="command-row">
        <div class="command-copy">
          <strong>{command.label}</strong>
          <small>{command.id} · {current.length ? current.map(triggerText).join(", ") : "Нет назначения"}</small>
          <small class:command-reason={reason !== null} class="command-status">{commandStatus(command, reason, current)}</small>
        </div>
        <div class="command-actions">
          <button type="button" onclick={() => beginCapture(command.id)} disabled={captureId !== null && captureId !== command.id}>Назначить клавишу</button>
          <button type="button" onclick={() => beginMouseCapture(command.id)} disabled={captureId !== null && captureId !== command.id}>Назначить мышь</button>
          <button type="button" onclick={() => disable(command.id)} disabled={captureId !== null} aria-label={`Отключить: ${command.label}`}>Отключить</button>
          <button type="button" onclick={() => resetOne(command.id)} disabled={captureId !== null}>Сбросить</button>
        </div>
      </article>
    {/each}
  </div>
  {#if group !== "all"}
    <button type="button" class="reset-group" onclick={resetCurrentGroup} disabled={captureId !== null}>Сбросить группу</button>
  {/if}
</section>

<style>
  .command-editor { display: grid; gap: 12px; }
  .editor-head { display: flex; justify-content: space-between; gap: 16px; align-items: end; }
  h3 { margin: 0; color: var(--text); font-size: 15px; }
  p { margin: 4px 0 0; color: var(--text-dim); font-size: 12px; }
  label { display: grid; gap: 4px; color: var(--text-dim); font-size: 12px; }
  select, button { font: inherit; }
  select { min-height: 30px; color: var(--text); background: var(--bg-raised); border: 1px solid var(--border); border-radius: 7px; }
  .command-list { display: grid; gap: 7px; }
  .command-row { display: flex; gap: 12px; justify-content: space-between; padding: 10px; border: 1px solid var(--border); border-radius: 8px; background: color-mix(in srgb, var(--bg-raised) 82%, transparent); }
  .command-row.disabled { opacity: .65; }
  .command-copy { min-width: 0; display: grid; gap: 3px; }
  strong { color: var(--text); font-size: 13px; }
  small { color: var(--text-dim); overflow-wrap: anywhere; }
  .command-reason { color: var(--danger, #b42318); }
  .command-actions { display: flex; flex-wrap: wrap; gap: 5px; justify-content: end; }
  button { min-height: 28px; padding: 4px 8px; color: var(--text); background: var(--bg-raised); border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }
  button:hover, button:focus-visible { border-color: var(--accent); }
  button:disabled { opacity: .6; cursor: wait; }
  .reset-group { justify-self: start; }
  .demo-banner { padding: 8px 10px; border: 1px dashed var(--accent); border-radius: 7px; background: color-mix(in srgb, var(--accent) 10%, var(--bg-raised)); color: var(--text); font-size: 12px; }
  .saving-note { color: var(--text-dim); font-size: 12px; }
  .command-notice { padding: 7px 9px; border-radius: 6px; background: color-mix(in srgb, var(--accent) 12%, var(--bg-raised)); color: var(--text); }
  .command-notice.is-error { background: color-mix(in srgb, var(--danger, #b42318) 12%, var(--bg-raised)); color: var(--danger, #b42318); }
  .capture-notice { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  .conflict-list { display: grid; gap: 3px; padding: 8px 10px; color: var(--danger, #b42318); border: 1px solid color-mix(in srgb, var(--danger, #b42318) 45%, transparent); border-radius: 7px; font-size: 12px; }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
  @media (forced-colors: active) {
    .command-row,
    .demo-banner,
    .conflict-list,
    .command-notice,
    select,
    button { border: 1px solid CanvasText; }
    .conflict-list,
    .command-notice.is-error { border-color: Highlight; }
    button:focus-visible,
    select:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
  }
</style>

