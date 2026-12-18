// @id context-actions
// @name Быстрые команды
// @version 1.0.0
// @description Копирует текст одной строкой и показывает подсказку в группах.
// @permissions ui, menus, storage

if (sdk.apiVersion >= 2) {
  sdk.registerMenu({
    id: "compact", label: "Копировать в одну строку", location: "message",
    hostAction: "copySingleLine", when: { hasText: true, outgoing: false },
  });
  if (sdk.getSetting("showTip", true)) {
    sdk.registerMenu({
      id: "tip", label: "Подсказка группы", icon: "info", location: "chat_header",
      when: { chatKinds: ["group"] },
    });
  }
}

function tip() {
  return sdk.getSetting("tip", "Закрепите важное сообщение в группе.");
}

return {
  createSettings() {
    const when = { key: "showTip", equals: true };
    return [
      { type: "switch", text: "Подсказка в группах", key: "showTip", default: true },
      { type: "input", text: "Текст подсказки", key: "tip", default: tip(), when },
      { type: "button", text: "Скопировать подсказку", id: "copy-tip", when },
    ];
  },
  onMenuAction(id, ctx) {
    if (id === "tip" && ctx.location === "chat_header") return { toast: tip() };
  },
  onSettingButton(id) {
    if (id === "copy-tip") return { copyText: tip() };
  },
};
