import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchProfiles } = vi.hoisted(() => ({ fetchProfiles: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: fetchProfiles }));
vi.mock("../assets/project-alpha-roles.json", () => ({
  default: { users: [101, 102, 103], supporters: [102, 103], admins: [103] },
}));

const CACHE_KEY = "project_alpha.extera-badges.v1";

beforeEach(() => {
  vi.resetModules();
  localStorage.removeItem(CACHE_KEY);
  localStorage.removeItem("kyus.extera-badges.v1");
  fetchProfiles.mockReset();
});

describe("Client badges", () => {
  it("resolves the highest project_alpha role and reserves the basic badge for known users", async () => {
    const { badgesForPeer } = await import("../badgeDirectory.svelte");
    expect(badgesForPeer(101)).toEqual(["project_alpha-user"]);
    expect(badgesForPeer(102)).toEqual(["project_alpha-supporter"]);
    expect(badgesForPeer(103)).toEqual(["project_alpha-admin"]);
    expect(badgesForPeer(900)).toEqual([]);
    expect(badgesForPeer(900, true)).toEqual(["project_alpha-user"]);
    expect(badgesForPeer(-103, true)).toEqual([]);
  });

  it("loads the public supporter directory once with no peer-specific request", async () => {
    fetchProfiles.mockResolvedValue(new Response(JSON.stringify([
      { id: 102, type: "USER", status: "SUPPORTER" },
      { id: 300, type: "USER", status: "DEVELOPER" },
      { id: 301, type: "CHAT", status: "SUPPORTER" },
      { id: 302, type: "USER", status: "DEFAULT" },
      { id: 303, type: "USER", status: "SUPPORTER", deleted: true },
    ])));
    const { badgesForPeer, refreshExteraBadges } = await import("../badgeDirectory.svelte");

    await Promise.all([refreshExteraBadges(), refreshExteraBadges()]);
    expect(fetchProfiles).toHaveBeenCalledExactlyOnceWith(
      "https://api.exteragram.app/api/v1/profiles", expect.objectContaining({ credentials: "omit" }),
    );
    expect(badgesForPeer(102)).toEqual(["project_alpha-supporter", "extera-supporter"]);
    expect(badgesForPeer(300)).toEqual(["extera-developer"]);
    expect(badgesForPeer(301)).toEqual([]);
    expect(badgesForPeer(302)).toEqual([]);
    expect(badgesForPeer(303)).toEqual([]);
  });

  it("keeps cached badges when the directory is unavailable", async () => {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      time: Date.now() - 25 * 60 * 60 * 1000,
      roles: [[905, "extera-supporter"]],
    }));
    fetchProfiles.mockRejectedValue(new Error("offline"));
    const { badgesForPeer, refreshExteraBadges } = await import("../badgeDirectory.svelte");
    await refreshExteraBadges();
    expect(badgesForPeer(905)).toEqual(["extera-supporter"]);
  });

  it("restores compact v2 cache as well as legacy v1 cache", async () => {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      v: 2,
      time: Date.now() - 1_000,
      d: [501, 502],
      s: [502, 503],
    }));
    const { badgesForPeer, refreshExteraBadges } = await import("../badgeDirectory.svelte");
    await refreshExteraBadges();
    expect(fetchProfiles).not.toHaveBeenCalled();
    expect(badgesForPeer(501)).toEqual(["extera-developer"]);
    expect(badgesForPeer(502)).toEqual(["extera-developer"]);
    expect(badgesForPeer(503)).toEqual(["extera-supporter"]);
    expect(badgesForPeer(504)).toEqual([]);
  });

  it("shows the project_alpha icon and explains the role on click without propagation", async () => {
    const { fireEvent, render } = await import("@testing-library/svelte");
    const { default: ClientBadges } = await import("../ClientBadges.svelte");
    const { toastState } = await import("../notify.svelte");
    const view = render(ClientBadges, { peerId: 103 });
    const badge = view.getByRole("button", { name: "Администратор project_alpha" });
    expect(badge.textContent?.trim()).toBe("");
    expect(badge.querySelector('img.alpha-logo[alt=""]')).not.toBeNull();
    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    await fireEvent(badge, clickEvent);
    expect(toastState.text).toBe("Этот аккаунт принадлежит администратору проекта project_alpha.");
    expect(clickEvent.cancelBubble).toBe(true);
  });

  it("shows the project_alpha badge for an authenticated local account outside its own profile", async () => {
    const { render } = await import("@testing-library/svelte");
    const { default: ClientBadges } = await import("../ClientBadges.svelte");
    const { LOCAL_PROJECT_ALPHA_ACCOUNTS } = await import("../badgeDirectory.svelte");
    const view = render(ClientBadges, {
      props: { peerId: 900 },
      context: new Map([[LOCAL_PROJECT_ALPHA_ACCOUNTS, () => new Set([900])]]),
    });
    const badge = view.getByRole("button", { name: "Пользователь project_alpha" });
    expect(badge.querySelector('img.alpha-logo[alt=""]')).not.toBeNull();
  });
});
