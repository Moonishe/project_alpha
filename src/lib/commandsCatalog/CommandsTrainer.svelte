<script lang="ts">
  import { createRecognizerExercise } from "./trainer";
  import { evaluateDialogSwipe } from "../gestures/recognizer";
  let exercise = $state(createRecognizerExercise());
  let surfaceEl = $state<HTMLElement>();
  let stage = $state("Готово к началу");
  let announcement = $state("");
  let startX = 0;
  let startY = 0;
  let swipeWidth = 360;
  let swipeReady = $state(false);
  let trayOpen = $state(false);
  let swipeOffset = $state(0);
  let example = $state("archive");
  let archived = $state(false);
  let folder = $state("Входящие");
  const examples = [
    { id: "archive", label: "Архивировать и отменить" },
    { id: "move", label: "Перенести три тестовых чата" },
    { id: "reply", label: "Ответить на учебное сообщение" },
    { id: "forward", label: "Выбрать пересылку" },
    { id: "pane", label: "Открыть вторую панель" },
    { id: "radial", label: "Попробовать радиальное меню" },
  ];
  function announce(value: string) { announcement = value; }
  function folderTargetAtPoint(clientX: number, clientY: number): string | null {
    if (!surfaceEl) return null;
    const candidates: Array<{ selector: string; label: string }> = [
      { selector: ".top-folder", label: "Сверху" },
      { selector: ".fake-folder", label: "Слева" },
    ];
    for (const candidate of candidates) {
      const el = surfaceEl.querySelector<HTMLElement>(candidate.selector);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        return candidate.label;
      }
    }
    if (typeof document.elementFromPoint === "function") {
      const hit = document.elementFromPoint(clientX, clientY);
      if (hit instanceof Element && surfaceEl.contains(hit)) {
        if (hit.closest(".top-folder")) return "Сверху";
        if (hit.closest(".fake-folder")) return "Слева";
      }
    }
    return null;
  }
  function resetSwipeVisual() {
    swipeReady = false;
    trayOpen = false;
    swipeOffset = 0;
  }
  function start(event?: MouseEvent | PointerEvent) {
    startX = event?.clientX ?? 0; startY = event?.clientY ?? 0;
    const row = event?.currentTarget;
    swipeWidth = row instanceof HTMLElement ? row.getBoundingClientRect().width || 360 : 360;
    exercise.reset();
    exercise.begin(
      startX,
      startY,
      performance.now(),
      -101,
      example === "move" ? [-101, -102, -103] : [],
    );
    resetSwipeVisual();
    stage = "Тяните дальше";
    announce(
      example === "archive"
        ? archived
          ? "Упражнение начато. Потяните строку вправо для возврата из учебного архива."
          : "Упражнение начато. Потяните строку вправо для учебного архива или влево для панели действий."
        : example === "move"
          ? "Упражнение начато. Перетащите строку на папку сверху или слева."
          : "Упражнение начато. Потяните учебную строку вправо или влево.",
    );
  }
  function move(event: PointerEvent) {
    if (!exercise.state || exercise.state.finished) return;
    const transition = exercise.move(event.clientX, event.clientY, performance.now());
    if (transition?.state.status === "swiping") {
      const evalResult = evaluateDialogSwipe(event.clientX - startX, swipeWidth, {
        wasReady: swipeReady,
        archived,
        wasTrayOpen: trayOpen,
      });
      swipeReady = evalResult.ready;
      trayOpen = evalResult.trayOpen;
      swipeOffset = evalResult.x;
      if (example === "archive") {
        if (evalResult.direction === "right") {
          if (evalResult.ready) {
            stage = archived ? "Отпустите для возврата из архива" : "Отпустите для архивации";
            announce("Порог достигнут. Отпустите, чтобы выполнить учебное действие.");
          } else {
            stage = "Тяните дальше";
            announce("Недостаточно смещения — можно вернуть строку обратно.");
          }
        } else if (evalResult.direction === "left") {
          stage = evalResult.trayOpen ? "Панель действий (учебно)" : "Тяните влево для панели действий";
        }
      } else if (transition.action?.type === "swipe-start") {
        stage = "Отпустите";
        announce("Жест распознан. Отпустите, чтобы увидеть учебный результат.");
      }
    }
  }
  function end(event: PointerEvent) {
    if (!exercise.state || exercise.state.finished) return;
    const transition = exercise.end(event.clientX, event.clientY, performance.now());
    const dx = event.clientX - startX;
    if (example === "move") {
      resetSwipeVisual();
      if (transition?.action?.type === "swipe-commit" || transition?.action?.type === "drag-end") {
        const target = folderTargetAtPoint(event.clientX, event.clientY);
        if (target) {
          folder = target;
          stage = `Чаты перемещены: ${folder} (учебно)`;
        } else {
          stage = "Папка не выбрана — возвращено (учебно)";
        }
        announce(stage);
      } else {
        stage = "Готово к началу";
        announce("Жест отменён. Можно начать снова.");
      }
      return;
    }
    if (transition?.action?.type === "swipe-commit") {
      if (example === "archive") {
        const evalResult = evaluateDialogSwipe(dx, swipeWidth, {
          wasReady: swipeReady,
          archived,
          wasTrayOpen: trayOpen,
        });
        resetSwipeVisual();
        if (evalResult.action === "archive") {
          archived = true;
          stage = "Чат перенесён в учебный архив";
        } else if (evalResult.action === "unarchive") {
          archived = false;
          stage = "Чат возвращён из учебного архива";
        } else if (evalResult.action === "open-tray") {
          trayOpen = true;
          stage = "Панель действий открыта (учебно)";
        } else {
          stage = "Готово к началу";
          announce("Ниже порога — учебный чат остался на месте.");
          return;
        }
      } else if (example === "reply") {
        resetSwipeVisual();
        stage = "Ответ открыт в учебном режиме";
      } else if (example === "forward") {
        resetSwipeVisual();
        stage = "Выбор адресата открыт в учебном режиме";
      } else if (example === "pane") {
        resetSwipeVisual();
        stage = "Вторая панель открыта в учебном режиме";
      } else if (example === "radial") {
        resetSwipeVisual();
        stage = "Меню показано в учебном режиме; отпускание не выполняет действие";
      } else {
        resetSwipeVisual();
        stage = "Жест распознан в учебном режиме";
      }
      announce(stage);
    } else {
      resetSwipeVisual();
      stage = "Готово к началу";
      announce("Жест отменён. Можно начать снова.");
    }
  }
  function cancel() {
    exercise.cancel();
    resetSwipeVisual();
    stage = "Отменено";
    announce("Отменено. Никакая команда не выполнялась.");
  }
  function undo() { archived = false; resetSwipeVisual(); stage = "Отмена применена в учебных данных"; announce(stage); }
  function chooseExample(value: string) {
    example = value;
    archived = false;
    folder = "Входящие";
    resetSwipeVisual();
    start();
  }
</script>
<svelte:window onblur={cancel} />
<section class="trainer" aria-label="Тренажёр жестов">
  <div class="trainer-head"><strong>Попробовать жесты</strong><span>{stage}</span></div>
  <p>Демонстрация распознавания жеста и этапов на вымышленных данных. Здесь нельзя изменить реальные чаты, вызвать команды или IPC.</p>
  <label>Упражнение
    <select aria-label="Упражнение тренажёра" value={example} onchange={(event) => chooseExample(event.currentTarget.value)}>
      {#each examples as item}<option value={item.id}>{item.label}</option>{/each}
    </select>
  </label>
  <div class="trainer-surface" bind:this={surfaceEl} role="group" onpointermove={move} onpointerup={end} onpointercancel={cancel} onlostpointercapture={cancel} aria-label="Поле учебного жеста">
    <div class="top-folder">Важное</div>
    <span class="fake-folder">Слева</span>
    <div class="fake-list" aria-label="Три вымышленных чата">
      {#each ["Тестовый чат 1", "Тестовый чат 2", "Тестовый чат 3"] as chat, index}
        <button
          type="button"
          class="fake-chat"
          class:archived={archived && index === 0}
          style:transform={index === 0 && swipeOffset ? `translateX(${swipeOffset}px)` : undefined}
          onpointerdown={(event) => {
            start(event);
            try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* Synthetic pointer. */ }
          }}
          onclick={() => { if (stage === "Готово к началу") { stage = "Учебный чат выбран"; announce(stage); } }}
        >{chat}</button>
      {/each}
    </div>
    <div class="fake-message">Учебное сообщение</div>
  </div>
  {#if trayOpen}<div class="trainer-tray" role="status">Учебная панель: Закрепить · Звук · Ещё (без действия)</div>{/if}
  <div class="folder-state" aria-label="Учебная папка">Учебная папка: {folder}</div>
  <div class="trainer-actions">
    {#if archived}<button type="button" onclick={undo}>Отменить архив в тренажёре</button>{/if}
    <button type="button" onclick={start}>Повторить</button>
    <button type="button" onclick={cancel}>Отменить жест</button>
  </div>
  <p class="trainer-result" aria-live="polite" aria-atomic="true">{announcement}</p>
</section>
<style>
  .trainer { display: grid; gap: 8px; margin-top: 12px; padding: 10px; border: 1px dashed var(--border); border-radius: 8px; }
  .trainer-head { display: flex; justify-content: space-between; color: var(--text); }
  .trainer-head span, p, label { color: var(--text-dim); font-size: 12px; }
  p { margin: 0; }
  label { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--text-dim); }
  select { min-height: 30px; padding: 3px 7px; color: var(--text); background: var(--bg-raised); border: 1px solid var(--border); border-radius: 6px; }
  .trainer-surface { min-height: 180px; display: grid; grid-template-columns: 74px 1fr; grid-template-rows: auto auto 1fr; gap: 6px; padding: 8px; color: var(--text); background: color-mix(in srgb, var(--bg-raised) 86%, transparent); border-radius: 7px; touch-action: pan-y; user-select: none; }
  .top-folder { grid-column: 1 / 3; padding: 5px 8px; border-bottom: 1px solid var(--border); }
  .fake-folder { grid-row: 2 / 4; padding: 8px 5px; border-right: 1px solid var(--border); }
  .fake-list { display: grid; gap: 2px; }
  .fake-chat { width: 100%; text-align: left; padding: 6px 7px; border-bottom: 1px solid var(--border); }
  .fake-chat.archived { opacity: .45; text-decoration: line-through; }
  .fake-message { align-self: center; justify-self: start; padding: 9px; border-radius: 7px; background: color-mix(in srgb, var(--accent) 15%, var(--bg-raised)); }
  .trainer-tray { padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-input); color: var(--text-dim); font-size: 12px; }
  .folder-state { color: var(--text-dim); font-size: 12px; }
  .trainer-actions { display: flex; flex-wrap: wrap; gap: 6px; }
  .trainer-result { min-height: 1.2em; }
  button { justify-self: start; min-height: 28px; padding: 4px 9px; color: var(--text); background: var(--bg-raised); border: 1px solid var(--border); border-radius: 6px; }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
  @media (forced-colors: active) {
    .trainer,
    .trainer-surface,
    .trainer-tray,
    .top-folder,
    .fake-folder,
    .fake-chat,
    .fake-message,
    select,
    button { border-color: CanvasText; }
    .fake-chat.archived { outline: 1px dashed Highlight; }
    button:focus-visible,
    select:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
  }
</style>

