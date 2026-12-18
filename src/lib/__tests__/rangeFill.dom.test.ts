import { fireEvent, render } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import FullAudioPlayerModal from "../FullAudioPlayerModal.svelte";
import { rangeFill } from "../rangeFill";

it("tracks a fractional drag above a nonzero minimum and releases the input listener", async () => {
  const input = document.createElement("input");
  Object.assign(input, { type: "range", min: "0.5", max: "2", step: "0.05", value: "1.25" });
  const action = rangeFill(input, 1.25);
  const fill = () => input.style.getPropertyValue("--range-fill");
  expect(fill()).toBe("0.5");
  await fireEvent.input(input, { target: { value: "1.7" } });
  expect(Number(fill())).toBeCloseTo(0.8);
  input.max = "0.5";
  action.update();
  await Promise.resolve();
  expect(fill()).toBe("0");
  action.destroy();
  input.max = "2";
  await fireEvent.input(input, { target: { value: "2" } });
  expect(fill()).toBe("0");
});

it("updates a media range as duration arrives and previews a seek without starting playback", async () => {
  const props = { title: "Test", position: 0, duration: 0, ontoggle: vi.fn(), onseek: vi.fn(), onrate: vi.fn(), onclose: vi.fn() };
  const view = render(FullAudioPlayerModal, props);
  const slider = view.getByRole("slider") as HTMLInputElement;
  expect(slider.disabled).toBe(true);
  await view.rerender({ ...props, duration: 120, position: 30 });
  expect(slider.disabled).toBe(false);
  expect(slider.style.getPropertyValue("--range-fill")).toBe("0.25");
  await fireEvent.input(slider, { target: { value: "90" } });
  expect(slider.getAttribute("aria-valuetext")).toBe("1:30 из 2:00");
  expect(slider.style.getPropertyValue("--range-fill")).toBe("0.75");
  expect(props.onseek).not.toHaveBeenCalled();
  await fireEvent.change(slider);
  expect(props.onseek).toHaveBeenCalledExactlyOnceWith(90);
});
