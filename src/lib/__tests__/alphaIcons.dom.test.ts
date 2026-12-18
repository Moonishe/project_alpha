import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import Icon from "../Icon.svelte";
import { ALPHA_MOTION_PARTS, ICON_FILLED_PATHS, ICON_PATHS, type IconName } from "../iconPaths";
import { ALPHA_SMALL_ICONS } from "../alphaSmallIconPaths";
import { ICON_PACK_OPTIONS, ICON_PACKS } from "../iconPacks";
import { resolveDesktopIcon } from "../desktopAppearance";
import { settings } from "../settings.svelte";
import GlassColorPicker from "../GlassColorPicker.svelte";
import PasswordEyeIcon from "../PasswordEyeIcon.svelte";
import { HELLAS_ICON_PATHS } from "../hellasIconPaths";
import { FOLDER_ICON_PRESETS } from "../folderIcons";

const names = Object.keys(ICON_PATHS) as IconName[];
const initialTint = settings.iconTint;

afterEach(() => {
  cleanup();
  settings.iconPack = "default";
  settings.iconTint = initialTint;
});

describe("Alpha icon family in the interface", () => {
  it("keeps existing saved pack ids and the native Alpha binding while naming the new family", () => {
    expect(ICON_PACKS).toEqual(["default", "nothing", "upixel", "hellas"]);
    expect(ICON_PACK_OPTIONS.find(({ id }) => id === "default")?.label).toBe("Альфа");
    expect(resolveDesktopIcon("default")).toBe("alpha");
  });

  it("renders the complete family and its compact drawings without dropping ink or filled details", async () => {
    const view = render(Icon, { props: { name: "chat", pack: "default", animate: false } });
    expect(names).toHaveLength(143);
    for (const name of names) {
      for (const size of [10, 12, 14, 16, 24]) {
        await view.rerender({ name, size });
        const svg = view.container.querySelector("svg")!;
        expect(svg.getAttribute("viewBox"), name).toBe("0 0 24 24");
        expect(svg.getAttribute("width"), name).toBe(String(size));
        expect(svg.getAttribute("height"), name).toBe(String(size));
        expect(svg.getAttribute("stroke-width"), name).toBe(String(size <= 12 ? 2.1 : size <= 16 ? 1.95 : 1.8));
        expect(svg.getAttribute("aria-hidden"), name).toBe("true");
        const compact = size <= 16 ? ALPHA_SMALL_ICONS[name] : undefined;
        const contour = svg.querySelector("path:not(.ox-detail)")!;
        expect(contour?.getAttribute("d"), `${name} at ${size}`).toBe(compact?.path ?? ICON_PATHS[name]);
        expect(contour?.namespaceURI, name).toBe("http://www.w3.org/2000/svg");
        const detail = compact ? compact.detail : ICON_FILLED_PATHS[name];
        expect(svg.querySelector(".ox-detail")?.getAttribute("d") ?? undefined, name).toBe(detail || undefined);
        expect(svg.hasAttribute("data-alpha-motion"), name).toBe(false);
      }
    }
  });

  it("adapts dense silhouettes at the compact boundary and preserves caller stroke weight", async () => {
    const view = render(Icon, { props: { name: "settings", pack: "default", size: 16, strokeWidth: 2.25, animate: false } });
    const svg = view.container.querySelector("svg")!;
    expect(ALPHA_SMALL_ICONS.settings?.path).not.toBe(ICON_PATHS.settings);
    expect(svg.querySelector("path")?.getAttribute("d")).toBe(ALPHA_SMALL_ICONS.settings?.path);
    expect(svg.getAttribute("stroke-width")).toBe("2.25");
    await view.rerender({ size: 17 });
    expect(view.container.querySelector("svg")).toBe(svg);
    expect(svg.querySelector("path")?.getAttribute("d")).toBe(ICON_PATHS.settings);
    expect(svg.getAttribute("stroke-width")).toBe("2.25");
    await view.rerender({ name: "qr-code", size: 12 });
    expect(svg.querySelector("path")?.getAttribute("d")).toBe(ALPHA_SMALL_ICONS["qr-code"]?.path);
  });

  it("retains the unread folder landmark across the compact drawing boundary", async () => {
    const preset = FOLDER_ICON_PRESETS.find(({ label }) => label === "Непрочитанные")!;
    const view = render(Icon, { props: { name: preset.icon, size: 18, pack: "default", animate: false } });
    for (const size of [18, 17, 16, 12]) {
      await view.rerender({ size });
      const landmark = view.container.querySelector(".ox-detail");
      expect(landmark?.getAttribute("d"), `unread landmark at ${size}px`).toBeTruthy();
      expect(landmark?.getAttribute("fill")).toBe("currentColor");
    }
  });

  it("lets each glyph opt out of interaction and loading motion through pack changes", async () => {
    const view = render(Icon, { props: { name: "send", pack: "default", animate: true } });
    for (const pack of ["default", "nothing", "upixel"] as const) {
      await view.rerender({ pack, name: "send", animate: true });
      const icon = () => view.container.querySelector(".ox-icon")!;
      expect(icon().getAttribute("data-alpha-motion"), pack).toBe("send");
      await view.rerender({ animate: false });
      expect(icon().hasAttribute("data-alpha-motion"), pack).toBe(false);
      expect(icon().classList.contains("icon-feedback"), pack).toBe(false);
      await view.rerender({ name: "loading-ring" });
      expect(icon().classList.contains("loading"), pack).toBe(false);
      await view.rerender({ animate: true });
      expect(icon().classList.contains("loading"), pack).toBe(true);
    }
    await view.rerender({ pack: "hellas", name: "send", animate: true });
    expect(view.container.querySelector(".ox-icon")?.hasAttribute("data-alpha-motion")).toBe(false);
    await waitFor(() => expect(view.container.querySelector(".ox-icon")?.getAttribute("data-hellas-motion")).toBe("send"));
  });

  it("scopes tinted paint to each instance and keeps monochrome controls free of gradient references", () => {
    settings.iconTint = "adaptive";
    const first = render(Icon, { props: { name: "chat", pack: "default" } });
    const second = render(Icon, { props: { name: "chat", pack: "default" } });
    const firstPaint = first.container.querySelector("linearGradient")!;
    const secondPaint = second.container.querySelector("linearGradient")!;
    expect(firstPaint.id).toBeTruthy();
    expect(firstPaint.id).not.toBe(secondPaint.id);
    const solid = render(Icon, { props: { name: "chat", pack: "default", tone: "solid" } });
    expect(solid.container.querySelector("linearGradient")).toBeNull();
    expect(solid.container.querySelector("svg")?.style.getPropertyValue("--ox-gradient-ref")).toBe("");
  });

  it("uses the family eye in the password control while preserving its masked state transition", async () => {
    const view = render(PasswordEyeIcon, { props: { size: 24 } });
    const other = render(PasswordEyeIcon, { props: { size: 24 } });
    const svg = view.container.querySelector("svg")!;
    expect(svg.querySelector(".pw-eye-contour")?.getAttribute("d")).toBe(ALPHA_MOTION_PARTS.eye?.body);
    expect(svg.querySelector(".pw-eye-iris")?.getAttribute("d")).toBe(ALPHA_MOTION_PARTS.eye?.part);
    expect(svg.querySelector("mask")?.id).not.toBe(other.container.querySelector("mask")?.id);
    await view.rerender({ revealed: true, size: 12 });
    expect(svg.dataset.eyeState).toBe("revealed");
    expect(svg.classList.contains("blink-a")).toBe(true);
    expect(svg.querySelector(".pw-eye-contour")?.getAttribute("d")).toBe(ALPHA_SMALL_ICONS.eye?.path);
    expect(svg.querySelector("g[mask] > .pw-eye-body")).not.toBeNull();
  });

  it("keeps the password eye optically consistent with the family at its real use sizes", async () => {
    const password = render(PasswordEyeIcon, { props: { size: 14 } });
    const standard = render(Icon, { props: { name: "eye", size: 14, pack: "default", animate: false } });
    for (const size of [14, 16, 24]) {
      await password.rerender({ size });
      await standard.rerender({ size });
      expect(password.container.querySelector("svg")?.getAttribute("stroke-width"), `eye at ${size}px`)
        .toBe(standard.container.querySelector("svg")?.getAttribute("stroke-width"));
    }
    await password.rerender({ size: Number.NaN });
    expect(password.container.querySelector("svg")?.getAttribute("width")).toBe("16");
    await password.rerender({ size: 14, strokeWidth: 2.25 });
    expect(password.container.querySelector("svg")?.getAttribute("stroke-width")).toBe("2.25");
    expect(password.container.querySelector(".pw-eye-slash-cut")?.getAttribute("stroke-width")).toBe("4.75");
  });

  it("previews the current vector drawings while changing tint independently from the chosen paint mode", async () => {
    settings.iconPack = "default";
    settings.iconTint = "mono";
    const view = render(GlassColorPicker, { props: {
      value: "#5EA5E8", label: "Оттенок", oninput: () => {}, oncommit: () => {},
    } });
    await fireEvent.click(view.getByTestId("glass-color-trigger"));
    const tile = document.body.querySelector('[data-testid="glass-preview-dark"]')!;
    const paths = () => [...tile.querySelectorAll("path")].map((path) => path.getAttribute("d"));
    expect(paths()).toEqual([ICON_PATHS.chat, ICON_PATHS.heart]);
    expect(tile.querySelectorAll("linearGradient stop")).toHaveLength(2);
    settings.iconPack = "hellas";
    await view.rerender({});
    expect(paths()).toEqual([HELLAS_ICON_PATHS.chat, HELLAS_ICON_PATHS.heart]);
  });
});
