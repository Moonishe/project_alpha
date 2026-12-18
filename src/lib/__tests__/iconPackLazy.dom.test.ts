import { cleanup, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import Icon from "../Icon.svelte";
import { settings } from "../settings.svelte";

const hellas = vi.hoisted(() => {
  let releasePaths!: () => void;
  let releaseMotion!: () => void;
  const pathsReady = new Promise<void>((resolve) => { releasePaths = resolve; });
  const motionReady = new Promise<void>((resolve) => { releaseMotion = resolve; });
  return {
    pathsReady, motionReady, releasePaths, releaseMotion,
    pathLoads: 0,
    motionLoads: 0,
    attachments: [] as { node: SVGSVGElement; name: string; cleaned: boolean }[],
  };
});

vi.mock("../hellasIconPaths", async () => {
  hellas.pathLoads++;
  await hellas.pathsReady;
  return {
    HELLAS_ICON_PATHS: { chat: "M3 4h18v16H3z", settings: "M4 4h16v16H4z" },
    HELLAS_SMALL_ICONS: { settings: { path: "M6 6h12v12H6z" } },
    HELLAS_FILLED_PATHS: {},
    HELLAS_MOTION_PARTS: {},
  };
});

vi.mock("../hellasIconMotion", async () => {
  hellas.motionLoads++;
  await hellas.motionReady;
  return {
    attachHellasMotion(node: SVGSVGElement, name: string) {
      const attachment = { node, name, cleaned: false };
      hellas.attachments.push(attachment);
      return () => { attachment.cleaned = true; };
    },
  };
});

afterEach(() => {
  cleanup();
  settings.iconPack = "default";
});

it("loads Hellas once on demand, keeps cold icons empty, and cancels stale motion attachments", async () => {
  const ordinary = render(Icon, { props: { name: "chat", pack: "default", animate: false } });
  const ordinaryPath = ordinary.container.querySelector("path")?.getAttribute("d");
  await tick();
  expect(hellas.pathLoads).toBe(0);
  expect(hellas.motionLoads).toBe(0);

  settings.iconPack = "hellas";
  const startup = render(Icon, { props: { name: "settings", size: 12 } });
  const switching = render(Icon, { props: { name: "chat", pack: "default", size: 24 } });
  await switching.rerender({ pack: "hellas" });
  const removed = render(Icon, { props: { name: "chat", pack: "hellas" } });
  removed.unmount();
  const switchedAway = render(Icon, { props: { name: "chat", pack: "hellas" } });
  await switchedAway.rerender({ pack: "nothing" });
  await waitFor(() => {
    expect(hellas.pathLoads).toBe(1);
    expect(hellas.motionLoads).toBe(1);
  });

  const startupSvg = startup.container.querySelector("svg")!;
  const switchingSvg = switching.container.querySelector("svg")!;
  for (const [svg, size] of [[startupSvg, 12], [switchingSvg, 24]] as const) {
    expect(svg.getAttribute("width")).toBe(String(size));
    expect(svg.getAttribute("height")).toBe(String(size));
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.querySelector("path")).toBeNull();
    expect(svg.querySelector(".hellas-motion")).toBeNull();
    expect(svg.hasAttribute("data-alpha-motion")).toBe(false);
    expect(svg.hasAttribute("data-hellas-motion")).toBe(false);
  }
  await switching.rerender({ name: "settings" });
  hellas.releasePaths();
  await tick();
  expect(startupSvg.querySelector("path")).toBeNull();
  expect(hellas.attachments).toHaveLength(0);

  hellas.releaseMotion();
  await waitFor(() => {
    expect(startupSvg.querySelector("path")?.getAttribute("d")).toBe("M6 6h12v12H6z");
    expect(switchingSvg.querySelector("path")?.getAttribute("d")).toBe("M4 4h16v16H4z");
  });
  expect(hellas.attachments).toHaveLength(2);
  expect(new Set(hellas.attachments.map(({ node }) => node))).toEqual(new Set([startupSvg, switchingSvg]));
  expect(hellas.attachments.every(({ node, name }) => node.isConnected && name === "settings")).toBe(true);
  expect(ordinary.container.querySelector("path")?.getAttribute("d")).toBe(ordinaryPath);
  expect(switchedAway.container.querySelector('[data-icon-pack="nothing"]')).not.toBeNull();

  const firstSwitchMotion = hellas.attachments.find(({ node }) => node === switchingSvg)!;
  await switching.rerender({ name: "chat" });
  expect(firstSwitchMotion.cleaned).toBe(true);
  expect(hellas.attachments.at(-1)?.name).toBe("chat");
  await switching.rerender({ pack: "default" });
  expect(hellas.attachments.at(-1)?.cleaned).toBe(true);
  startup.unmount();
  expect(hellas.attachments.every(({ cleaned }) => cleaned)).toBe(true);

  const cached = render(Icon, { props: { name: "chat", pack: "hellas", animate: false } });
  expect(cached.container.querySelector("path")?.getAttribute("d")).toBe("M3 4h18v16H3z");
  expect(hellas.pathLoads).toBe(1);
  expect(hellas.motionLoads).toBe(1);
});
