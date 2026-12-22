import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import AdminAndAuditModal, {
  type AdminLogPage,
  type AdminMember,
  type AdminMembersPage,
  type ChatPermissionsSnapshot,
} from "../AdminAndAuditModal.svelte";
import { settle } from "../test-setup/chat";

function perms(overrides: Partial<ChatPermissionsSnapshot> = {}): ChatPermissionsSnapshot {
  return {
    canViewAdmins: true,
    canViewAdminLog: true,
    canSendPolls: true,
    canPinMessages: true,
    canDeleteMessages: true,
    canBanUsers: true,
    isCreator: false,
    isAdmin: true,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("AdminAndAuditModal (E5)", () => {
  it("keeps the admin list available while restricting the admin log and poll creation", async () => {
    const loadPermissions = vi.fn(async () =>
      perms({
        canViewAdmins: true,
        canViewAdminLog: false,
        canSendPolls: false,
        isAdmin: false,
      }),
    );
    const loadAdmins = vi.fn(async (): Promise<AdminMember[]> => []);
    const loadAdminLog = vi.fn(async (): Promise<AdminLogPage> => ({
      entries: [],
      nextMaxId: null,
      hasMore: false,
    }));
    const oncreatepoll = vi.fn();

    render(AdminAndAuditModal, {
      props: {
        slot: "42",
        peerId: 500,
        chatTitle: "Тестовая группа",
        loadPermissions,
        loadAdmins,
        loadAdminLog,
        oncreatepoll,
        onclose: vi.fn(),
      },
    });
    await settle(6);

    expect(screen.getByText(/Журнал действий доступен только администраторам/i)).toBeTruthy();
    expect(loadAdmins).toHaveBeenCalledTimes(1);

    const adminsTab = screen.getByRole("tab", { name: "Администраторы" });
    const logTab = screen.getByRole("tab", { name: "Журнал" });
    expect(adminsTab.hasAttribute("disabled")).toBe(false);
    expect(logTab.hasAttribute("disabled")).toBe(true);
    await fireEvent.click(logTab);
    await settle(4);
    expect(loadAdminLog).not.toHaveBeenCalled();

    // Poll button is hidden when sending is not allowed.
    await fireEvent.click(screen.getByRole("tab", { name: "Опросы и права" }));
    expect(screen.queryByRole("button", { name: "Создать опрос" })).toBeNull();
    expect(screen.getByText(/Недостаточно прав для отправки опросов/i)).toBeTruthy();
  });

  it("explains that admin sections are unavailable in basic groups", async () => {
    const loadAdmins = vi.fn(async (): Promise<AdminMember[]> => []);
    const loadAdminLog = vi.fn(async (): Promise<AdminLogPage> => ({
      entries: [],
      nextMaxId: null,
      hasMore: false,
    }));
    render(AdminAndAuditModal, {
      props: {
        slot: "42",
        peerId: 500,
        chatTitle: "Обычная группа",
        loadPermissions: async () => perms({ canViewAdmins: false, canViewAdminLog: false, isAdmin: false }),
        loadAdmins,
        loadAdminLog,
        onclose: vi.fn(),
      },
    });
    await settle(6);

    expect(screen.getByText(/доступны только в каналах и супергруппах/i)).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Администраторы" }).getAttribute("title"))
      .toMatch(/каналах и супергруппах/i);
    expect(screen.getByRole("tab", { name: "Журнал" }).getAttribute("title"))
      .toMatch(/каналах и супергруппах/i);
    expect(loadAdmins).not.toHaveBeenCalled();
    expect(loadAdminLog).not.toHaveBeenCalled();
  });

  it("handles mid-session FORBIDDEN revocation and supports admin log search + pagination", async () => {
    const invoker = document.createElement("button");
    document.body.appendChild(invoker);
    invoker.focus();

    let adminsCalls = 0;
    const loadAdmins = vi.fn(async (): Promise<AdminMember[]> => {
      adminsCalls += 1;
      if (adminsCalls === 1) {
        throw { code: "FORBIDDEN", message: "CHAT_ADMIN_REQUIRED" };
      }
      return [];
    });

    const loadAdminLog = vi.fn(async (query: string | null, maxId: number | null): Promise<AdminLogPage> => {
      if (query === "бан") {
        return {
          entries: [{ id: 30, date: 1_700_000_030, actorId: 1, actorName: "Модератор", actionKind: "ban", summary: "Забанил спамера" }],
          nextMaxId: null,
          hasMore: false,
        };
      }
      if (maxId === 20) {
        return {
          entries: [{ id: 10, date: 1_700_000_010, actorId: 1, actorName: "Создатель", actionKind: "pin", summary: "Закрепил пост" }],
          nextMaxId: null,
          hasMore: false,
        };
      }
      return {
        entries: [{ id: 20, date: 1_700_000_020, actorId: 1, actorName: "Создатель", actionKind: "edit", summary: "Изменил описание" }],
        nextMaxId: 20,
        hasMore: true,
      };
    });

    const oncreatepoll = vi.fn();
    const onclose = vi.fn();
    const { unmount } = render(AdminAndAuditModal, {
      props: {
        slot: "42",
        peerId: 500,
        chatTitle: "Канал",
        loadPermissions: async () => perms(),
        loadAdmins,
        loadAdminLog,
        oncreatepoll,
        onclose,
      },
    });
    await settle(6);

    const dialog = screen.getByRole("dialog", { name: "Управление и журнал" });
    expect(dialog.closest(".aa-backdrop")?.parentElement).toBe(document.body);
    // Mid-session FORBIDDEN turns into explicit revoked-rights banner.
    expect(screen.getByRole("alert").textContent).toContain("отозваны");

    // Admin Log pagination + search.
    await fireEvent.click(screen.getByRole("tab", { name: "Журнал" }));
    await settle(6);
    expect(screen.getByText("Изменил описание")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Загрузить ещё" }));
    await settle(6);
    expect(screen.getByText("Изменил описание")).toBeTruthy();
    expect(screen.getByText("Закрепил пост")).toBeTruthy();

    const searchInput = screen.getByRole("searchbox", { name: "Поиск по журналу действий" });
    await fireEvent.input(searchInput, { target: { value: "бан" } });
    await fireEvent.click(screen.getByRole("button", { name: "Найти" }));
    await settle(6);
    expect(screen.getByText("Забанил спамера")).toBeTruthy();

    // Rights tab allows poll creation when permitted.
    await fireEvent.click(screen.getByRole("tab", { name: "Опросы и права" }));
    await settle(4);
    await fireEvent.click(screen.getByRole("button", { name: "Создать опрос" }));
    expect(oncreatepoll).toHaveBeenCalledTimes(1);

    await fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);

    unmount();
    expect(document.activeElement).toBe(invoker);
    invoker.remove();
  });

  it("paginates >100 admins using AdminMembersPage with deduplication", async () => {
    const page1: AdminMembersPage = {
      items: [
        { userId: 1, name: "Создатель", username: "owner", rank: null, isCreator: true, canEdit: false, rights: [] },
        { userId: 2, name: "Админ 2", username: null, rank: "Модератор", isCreator: false, canEdit: true, rights: ["pin"] },
      ],
      nextOffset: 50,
      hasMore: true,
      totalCount: 120,
    };
    const page2: AdminMembersPage = {
      items: [
        // Duplicate userId 2 must be deduplicated cleanly.
        { userId: 2, name: "Админ 2", username: null, rank: "Модератор", isCreator: false, canEdit: true, rights: ["pin"] },
        { userId: 3, name: "Админ 120", username: null, rank: null, isCreator: false, canEdit: true, rights: [] },
      ],
      nextOffset: null,
      hasMore: false,
      totalCount: 120,
    };

    const loadAdmins = vi.fn(async (offset = 0) => (offset === 0 ? page1 : page2));

    render(AdminAndAuditModal, {
      props: {
        slot: "42",
        peerId: 500,
        chatTitle: "Большая группа",
        loadPermissions: async () => perms(),
        loadAdmins,
        loadAdminLog: async () => ({ entries: [], nextMaxId: null, hasMore: false }),
        onclose: vi.fn(),
      },
    });
    await settle(6);

    expect(screen.getByText("Показано 2 из 120")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Загрузить ещё" }));
    await settle(6);

    expect(loadAdmins).toHaveBeenNthCalledWith(1, 0);
    expect(loadAdmins).toHaveBeenNthCalledWith(2, 50);
    expect(screen.getByText("Админ 120")).toBeTruthy();
    expect(screen.getAllByText("Админ 2")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Загрузить ещё" })).toBeNull();
  });
});
