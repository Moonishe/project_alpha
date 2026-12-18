// @id length-badge
// @name Отметки по длине
// @version 1.0.0
// @description Помечает длинные текстовые сообщения от собеседников.
// @permissions ui, storage, messages.read, render

const minLength = sdk.getSetting("threshold", 500);
return {
  createSettings() {
    return [
      { type: "slider", key: "threshold", text: "Минимальная длина текста",
        min: 100, max: 2000, step: 100, default: 500 },
    ];
  },
  onRenderMessage(ctx) {
    if (ctx.outgoing || ctx.kind !== "text" || ctx.text.length < minLength) return;
    return { badges: [{ label: "Длинный текст", tone: "muted" }] };
  },
};
