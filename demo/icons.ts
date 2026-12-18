// Development specimen: the real Icon component, no Telegram connection.
import { mockIPC } from "@tauri-apps/api/mocks";
import { mount } from "svelte";
import "../src/app.css";
import IconLab from "./IconLab.svelte";

mockIPC(() => null);
mount(IconLab, { target: document.getElementById("app")! });
