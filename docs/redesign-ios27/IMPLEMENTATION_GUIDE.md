# Руководство по внедрению дизайна **v6 `oxigram-glass` (Authentic OriginOS 7 Crystal Fluid Glass)** в Oxigram (`Tauri v2 + WebView2 + Svelte 5`)

> **Статус:** Финальная архитектурная спецификация v6 для команды разработки (синтез 5 исследованных реализаций Liquid Glass + аутентичная кристальная калибровка OriginOS 7 + система ColorOS 17 × iOS 27 + универсальная пружинная физика `spring.ts` и настройки «Визуальная текстура»).  
> **Интерактивный прототип:** [`mockup.html`](./mockup.html) (автономный, открывается в любом современном Chromium-браузере без сборки).  
> **Живой стенд приложения:** `npm --prefix oxigram run dev` → `http://127.0.0.1:1420/demo/` (сцены `?scene=chat|context|menu|light|contacts|list|typing`).

---

## 1. Синтез ColorOS 17 × OriginOS 7 × iOS 27 и сравнение 5 изученных репозиториев

Oxigram — настольный Telegram-клиент для ежедневной работы (`Operate Mode`), ограниченный жёстким бюджетом WebView2 (`--in-process-gpu`, один renderer-процесс, V8-лимит `512 MB` в [`src-tauri/tauri.conf.json:25`](../../src-tauri/tauri.conf.json#L25)). Архитектура **v6 `oxigram-glass`** объединяет физически корректную кристальную оптику кромки (`1.0×` Snell-линзы с `maxShift = 28` и `stdDeviation = 1.0` + бесконечное разрешение векторных CSS-кантов), универсальную подпружиненную кинетику и визуальные паттерны трёх ОС.

### Сравнение 5 исследованных реализаций Liquid Glass

| Репозиторий | Технология рендеринга | Ключевая оптика и физика | Работа поверх живого скролла DOM | Стоимость GPU/RAM в WebView2 | Вердикт для `oxigram-glass` |
| --- | --- | --- | --- | --- | --- |
| **`shayann07/liquidglass`** | `engine="html"`: Chromium `backdrop-filter: url(#svg)` + `2D canvas` (`engine="canvas"`: CanvasKit SkSL) | Inward rest map (`band ≈ 0.6*R`, 0 outward sampling), `mapScale`, `Blur → Displacement`, Blinn-Phong + Schlick Fresnel | **Да (нативно)** в Chromium/WebView2 (`engine="html"`) | Минимальная: запекание 1 раз на resize (`<= 180k px`, `180ms` debounce), 0 JS-работы при скролле | **Взято за основу** `engine="html"`, inward rest map, `mapScale`, `detectLensing()`. **Отказались** от `canvaskit.wasm` (`7.3 МБ`) и (в v5) от растрового `rimCanvas` в пользу CSS-вектора. |
| **`aggarwal-h/liquikit`** | Chromium `backdrop-filter: url(#svg)` (`userSpaceOnUse`) + PNG light overlay + `GlassScope` | **At-Rest / In-Use** (`0` SVG-фильтров в покое), 3-канальная RGB-дисперсия (`feColorMatrix` + `feComposite`), `useSquish` (`STIFFNESS=240`, `DAMPING=17`, сохранение площади) | **Да (нативно)** в Chromium/WebView2 | Очень низкая: `0` lens-проходов в покое, LRU-кэш, 3-slice/snapping | **Взято:** `At-Rest / In-Use`, `userSpaceOnUse`, 3-канальная дисперсия для hero-акцентов (`ContextMenu` / `Orb`), `use:squish` + `BackdropRoot`-аудит. |
| **`Kyant0/AndroidLiquidGlass`** | Android Compose `RuntimeShader` (AGSL) + `RenderEffect` chain + `LayerBackdrop` | `Vibrancy` (`saturate 1.5`), `sdRoundedRect` + `gradSdRoundedRect` (`gradRadius = min(1.5r, hx, hy)`), `circleMap(x) = 1 - sqrt(1 - x²)`, 7-tap дисперсия | Нет (Android AGSL) | На Android 120fps; в WebView2 7-tap дисперсия = 7× readback Skia (смерть FPS) | **Взято:** `sdRoundedRect`, `gradSdRoundedRect`, `circleMap`, `Vibrancy` (`feColorMatrix saturate`). **Отказались** от 7-tap дисперсии. |
| **`iyinchao/liquid-glass-studio`** | WebGL2 / WebGPU 4-pass shader pipeline (`bgPass → vBlur → hBlur → main`) | Кубические углы (`smoothShapeUtils`), закон Снеллиуса, **CIE LCH** композитинг бликов и тёмных краёв, `@react-spring/web` | **Нет** (только текстуры/видео внутри `<canvas>`) | Тяжёлая: 3 `RGBA16F` FBO + `DEPTH24` + 200-tap separable Gaussian blur | **Взято:** концепция LCH-сохранения яркости/хромы при запекании бликов. **Отказались** от `RGBA16F` WebGL2-пайплайна. |
| **`ybouane/liquidglass`** | WebGL 1.0 + `html-to-image` (`SVG foreignObject`) растрирование DOM | 12 проходов 9-tap blur в FBO (`blurA`/`blurB`), 3-tap UV CA, top-biased `innerStroke` | **Плохо** (`data-dynamic` перерисовывает DOM через `foreignObject` каждый кадр) | Очень высокая: WebGL-контекст + `texImage2D` + 12 FBO-проходов на панель | **Отказались** полностью от `html-to-image` и WebGL-снапшотов DOM. Полезен лишь `topBias` акцентной кромки. |

### Визуальный синтез ColorOS 17 × OriginOS 7 × iOS 27

- **OriginOS 7 (`Authentic Crystal Fluid Glass / Визуальная текстура`):**
  - **Калибровка кристальной прозрачности (главный прорыв v6):**
    - В v5 полупрозрачная тёмная заливка `rgb(22 33 46 / 52%)` (`52%` непрозрачности) **убивала преломление**: плотная тёмная плёнка перекрывала выход `feDisplacementMap`, превращая пилюли в тёмные матовые плашки.
    - В **v6** стекло калибруется как чистый оптический кристалл поверх нейтрального обсидианового холста (`#07080B` / `#13151B` в Dark, `#eef3f9` в Light) и светящихся волн (`Aurora` / `Amber Wave`):
      - **`Реалистичный` (по умолчанию в v6):** `rgba(255, 255, 255, 0.065)` (Dark) / `rgba(255, 255, 255, 0.34)` (Light) + `stdDeviation="1.0"` + `maxShift = 28` (+ 3-канальная RGB-дисперсия на `ContextMenu` и `Mic/Send Orb`). Кристально прозрачный центр и отчётливое Snell-преломление на фаске кромки!
      - **`Естественный`:** `rgba(255, 255, 255, 0.09)` (Dark) / `rgba(255, 255, 255, 0.45)` (Light) + `stdDeviation="4.5"` для более мягкого оптического рассеяния.
      - **`Мягкий`:** `0.68` непрозрачности + CSS `backdrop-filter: blur(18px)` без тяжёлой линзы смещения.
      - **`Высококачественные текстуры = OFF` (`Eco`):** `0 blur · 0 lens` — мгновенная матовая деградация без GPU-размытия и SVG-фильтров.
  - **Экран настроек «Визуальная текстура»:** тумблер `Высококачественные текстуры`, интерактивное превью с перетаскиваемыми кристальными капсулами над 3D световой волной, 3 радио-строки со светящимся кольцом (`Реалистичный` / `Естественный` / `Мягкий`) и тумблер `Светится при касании` (`data-touch-glow`) с растягивающимся ползунком OriginOS 7.
  - **Тактильный `Glow on touch` + rAF edge-glint:** локальная радиальная вспышка (`transform`/`opacity`) при касании и скользящий `1.5px` призматический блик кромки `::before` по координатам курсора (`--mx`, `--my`).
- **ColorOS 17 (`Fluid Design / Luminous Rendering`):**
  - **Направленный векторный Contour Glow:** `100%` векторный верхний/угловой спекуляр `::after` + `1.5px` курсор-трекинговый призматический шиммер `::before` через `mask-composite: exclude` + `0.5px` контактный кант в Light mode (нулевая пикселизация на углах и круглых орбах).
  - **Отстыкованный Mic/Send Orb (`48×48px`):** отделён от пилюли поля ввода (`12px` зазор), исключая монолитную тяжесть футера.
  - **Правило активного флипа:** неактивные табы остаются кристальным стеклом, активный элемент переворачивается в чистый белый или яркий акцент (`--glass-flip-bg` / `--glass-flip-fg`).
  - **Fluid Cloud Island Toast:** компактный верхний тост по центру экрана, раскрывающийся горизонтально из пилюли с мягкой тенью.
- **iOS 26/27 Liquid Glass:**
  - **Стекло только на парящем управляющем слое:** `0 backdrop-filter` на строках `.dialog` и пузырях `.message`.
  - **Единый неперекрывающий парящий хедер + мягкая маска ленты (`mask-image`):** скроллер плавно затухает под хедером без нахлёста капсул.

### Как открыть интерактивный макет и живой стенд `/demo/`
1. **Интерактивный макет v6:** откройте [`mockup.html`](./mockup.html) в Chrome/Edge. Настройки **«Визуальная текстура»** (через `Drawer → Настройки`) и панель **Lab** синхронизированы двусторонне и позволяют переключать `Dark`/`Light`, `Высококачественные текстуры`, `Реалистичный | Естественный | Мягкий`, `Светится при касании`, `Aurora | Amber Wave`, рельс `76px` и `prefers-reduced-motion`.
2. **Живой стенд Oxigram (`/demo/`):** `npm --prefix oxigram run dev` → `http://127.0.0.1:1420/demo/?scene=chat` (работает на моках `@tauri-apps/api/mocks` без Rust/Tauri).

---

## 2. Двухслойные токены и совместимость с `themeSurfaces.test.ts` (58 тестов) и `chatBackground.test.ts`

### Почему 16 hex-токенов неприкосновенны
Хелпер [`contrastRatio(a, b)`](../../src/lib/test-setup/styleCheck.ts#L96-L114) в [`src/lib/test-setup/styleCheck.ts`](../../src/lib/test-setup/styleCheck.ts) принимает **строго** `#rgb` или `#rrggbb`:
```ts
const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
if (!match) throw new Error(`expected a #rgb or #rrggbb color, got "${color}"`);
```
Тест [`src/lib/themeSurfaces.test.ts`](../../src/lib/themeSurfaces.test.ts) проверяет 58 утверждений (`SURFACES` на строках `45-60`, `PAIRS` на строках `79-90`, ссылки, реакции, `.meta`/`.file-size`/`.q-name`/`.q-text`). Замена `--bg-raised`, `--bubble-in`, `--bubble-out` или базового `background` у `.menu`/`.toast` на `rgba(...)` / `color-mix(...)` немедленно уронит тесты.

**Решение — двухслойная архитектура в [`src/app.css`](../../src/app.css):**
- **Слой 1 (Solid WCAG AA Base):** все 16 hex-токенов в `:root` ([`src/app.css:64-93`](../../src/app.css#L64-L93)) и `:root[data-theme="light"]` ([`src/app.css:34-60`](../../src/app.css#L34-L60)) остаются `#rrggbb` без изменений; `--chat-bg` обновляется до нейтрального обсидианового холста (`#07080B` / `#13151B` в Dark) со светящимися волнами (`Aurora` / `Amber Wave`).
- **Слой 2 (OriginOS 7 Crystal Fluid Glass, Contour Glow, Шкалы & Пружины):** ортогональные переменные `--glass-*` (с кристальной калибровкой `rgba(255,255,255,0.065)` Dark / `0.34` Light в `realistic`), `--contour-*`, `--scrollbar-thumb` (закрывает хардкод `#2f3b4a` в [`src/app.css:116`](../../src/app.css#L116)), `--offline-*`, `--quote-tint`, шкала `4px`, радиусы `22px / 26px / 9999px`, `z-index` и `linear()`-пружины.

### Почему `52%` непрозрачная тёмная заливка убивает преломление
При `--glass-fill: rgb(22 33 46 / 52%)` (v5) половина яркости пикселей под пилюлей перекрывается тёмным полупрозрачным фоном **до** того, как глаз увидит сдвиг пикселей от `feDisplacementMap`. В результате вместо живой стеклянной линзы пользователь видит тёмную матовую плашку.
В **v6 (OriginOS 7 Crystal Fill Calibration)** сама заливка стекла делается ультра-прозрачной (`rgba(255, 255, 255, 0.065)` в Dark и `rgba(255, 255, 255, 0.34)` в Light для `Реалистичный`), а глубина и читаемость обеспечиваются нейтральным обсидиановым фоном (`#07080B` / `#13151B`), свечением волн под стеклом, резкой оптикой (`stdDeviation="1.0"`, `maxShift = 28`) и векторным `1px` Contour Glow (`::after`).

### Готовый CSS-блок для [`src/app.css`](../../src/app.css)

```css
:root {
  /* === СЛОЙ 1: Неприкосновенные Solid WCAG AA Hex-токены (Dark) === */
  --bg: #0e1621;
  --bg-raised: #17212b;
  --bg-input: #242f3d;
  --bg-hover: #202b36;
  --bg-active: #2b5278;
  --border: #0f1923;
  --text: #f5f5f5;
  --text-dim: #8a9cae;
  --accent: #5ea5e8;
  --accent-text: #06121f;
  --danger: #ff6b6b;
  --danger-text: #06121f;
  --ok: #4cd08a;
  --link: #6ab3f3;
  --bubble-in: #182533;
  --bubble-out: #2b5278;
  --pill-bg: rgb(14 22 33 / 72%);

  /* Нейтральный обсидиановый холст OriginOS 7 (#07080B / #13151B) + светящиеся волны */
  --chat-pattern: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='180' height='180' fill='none' stroke='%23ffffff' stroke-opacity='.045' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M18 22h22a6 6 0 0 1 6 6v10a6 6 0 0 1-6 6H28l-7 6v-6h-3a6 6 0 0 1-6-6V28a6 6 0 0 1 6-6z'/%3E%3Ccircle cx='120' cy='30' r='9'/%3E%3Ccircle cx='133' cy='19' r='3.5'/%3E%3Cpath d='M78 70v12M72 76h12'/%3E%3Cpath d='M150 92l4 9 9 4-9 4-4 9-4-9-9-4 9-4z'/%3E%3Cpath d='M30 112c8-8 20-8 28 0M36 120c5-4 11-4 16 0'/%3E%3Ccircle cx='44' cy='127' r='1.5'/%3E%3Cpath d='M102 132h30a5 5 0 0 1 5 5v8a5 5 0 0 1-5 5h-6l-6 5v-5h-18a5 5 0 0 1-5-5v-8a5 5 0 0 1 5-5z'/%3E%3Ccircle cx='160' cy='160' r='5'/%3E%3Cpath d='M10 168l8-8M14 172l8-8'/%3E%3Ccircle cx='88' cy='12' r='2'/%3E%3C/svg%3E");
  --chat-bg:
    var(--chat-pattern),
    radial-gradient(920px 560px at 14% 4%, rgb(88 154 255 / 22%) 0%, transparent 72%),
    radial-gradient(840px 540px at 88% 92%, rgb(255 152 68 / 16%) 0%, transparent 72%),
    radial-gradient(620px 440px at 56% 44%, rgb(138 108 255 / 14%) 0%, transparent 74%),
    linear-gradient(180deg, #13151B 0%, #07080B 100%);

  /* === СЛОЙ 2: OriginOS 7 Crystal Fluid Glass v6 (Реалистичный по умолчанию) === */
  --glass-blur: 10px;
  --glass-sat: 1.7;
  --glass-bright: 1.05;
  --glass-fill: rgba(255, 255, 255, 0.065);
  --glass-fill-strong: rgba(255, 255, 255, 0.095);
  --glass-fill-elevated: rgba(19, 21, 27, 0.82);
  --glass-rim: rgb(255 255 255 / 14%);
  --glass-shadow:
    0 18px 36px rgb(0 0 0 / 42%),
    0 4px 12px rgb(0 0 0 / 24%);
  --glass-pill-active: rgb(255 255 255 / 16%);
  --glass-flip-bg: #ffffff;
  --glass-flip-fg: #07080B;
  --scrim: rgb(7 8 11 / 56%);

  /* ColorOS 17 Contour Glow */
  --contour-top: rgb(255 255 255 / 44%);
  --contour-mid: rgb(255 255 255 / 5%);
  --contour-bottom: rgb(140 198 255 / 18%);
  --contour-contact: transparent;
  --contour-opacity: 1;
  --touch-glow: rgb(120 190 255 / 24%);

  /* Служебные токены */
  --scrollbar-thumb: rgb(140 164 190 / 28%);
  --offline-bg: rgb(198 40 40 / 16%);
  --offline-fg: #ff9c9c;
  --offline-border: rgb(255 107 107 / 28%);
  --quote-tint: rgb(94 165 232 / 14%);

  /* Шкала 4px, радиусы и слои */
  --sp-1: 4px;
  --sp-2: 8px;
  --sp-3: 12px;
  --sp-4: 16px;
  --sp-5: 20px;
  --sp-6: 24px;
  --radius: 10px;
  --radius-card: 22px;
  --radius-capsule: 26px;
  --radius-pill: 9999px;

  --z-chrome: 20;
  --z-panel: 40;
  --z-popover: 60;
  --z-modal: 80;
  --z-toast: 100;

  /* 4 Spring-семейства (CSS linear() для декларативных переходов) */
  --spring-tap: linear(0, 0.38 14%, 0.88 38%, 1.04 62%, 1);
  --spring-glide: linear(0, 0.28 12%, 0.78 36%, 1.02 68%, 1);
  --spring-pop: linear(0, 0.42 15%, 0.94 40%, 1.05 64%, 0.99 84%, 1);
  --spring-sheet: linear(0, 0.26 12%, 0.74 35%, 0.98 66%, 1);
  --dur-tap: 220ms;
  --dur-glide: 320ms;
  --dur-pop-in: 280ms;
  --dur-pop-out: 180ms;
  --dur-sheet-in: 340ms;
  --dur-sheet-out: 220ms;

  color-scheme: dark;
  font-family: "Twemoji Country Flags", "Open Sans", "Segoe UI", system-ui, -apple-system, "Noto Sans", sans-serif;
  font-size: calc(15px * var(--scale, 1));
  line-height: 1.4;
}

:root[data-theme="light"] {
  /* === СЛОЙ 1: Неприкосновенные Solid WCAG AA Hex-токены (Light) === */
  --bg: #ffffff;
  --bg-raised: #ffffff;
  --bg-input: #f1f3f5;
  --bg-hover: #f1f3f5;
  --bg-active: #3e88f7;
  --border: #e3e6ea;
  --text: #0f1419;
  --text-dim: #616b76;
  --accent: #1c6fc4;
  --accent-text: #ffffff;
  --danger: #c62828;
  --danger-text: #ffffff;
  --ok: #1f7a44;
  --link: #2a6fc0;
  --bubble-in: #ffffff;
  --bubble-out: #3d8ee6;
  --pill-bg: rgb(60 90 120 / 32%);

  --chat-pattern: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='180' height='180' fill='none' stroke='%232c4c6e' stroke-opacity='.065' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M18 22h22a6 6 0 0 1 6 6v10a6 6 0 0 1-6 6H28l-7 6v-6h-3a6 6 0 0 1-6-6V28a6 6 0 0 1 6-6z'/%3E%3Ccircle cx='120' cy='30' r='9'/%3E%3Ccircle cx='133' cy='19' r='3.5'/%3E%3Cpath d='M78 70v12M72 76h12'/%3E%3Cpath d='M150 92l4 9 9 4-9 4-4 9-4-9-9-4 9-4z'/%3E%3Cpath d='M30 112c8-8 20-8 28 0M36 120c5-4 11-4 16 0'/%3E%3Ccircle cx='44' cy='127' r='1.5'/%3E%3Cpath d='M102 132h30a5 5 0 0 1 5 5v8a5 5 0 0 1-5 5h-6l-6 5v-5h-18a5 5 0 0 1-5-5v-8a5 5 0 0 1 5-5z'/%3E%3Ccircle cx='160' cy='160' r='5'/%3E%3Cpath d='M10 168l8-8M14 172l8-8'/%3E%3Ccircle cx='88' cy='12' r='2'/%3E%3C/svg%3E");
  --chat-bg:
    var(--chat-pattern),
    radial-gradient(880px 540px at 14% 6%, #cfe5fc 0%, transparent 72%),
    radial-gradient(800px 540px at 90% 92%, #cdeee4 0%, transparent 72%),
    radial-gradient(600px 420px at 55% 48%, #dce5fa 0%, transparent 74%),
    linear-gradient(180deg, #eaf1f8 0%, #dfeaf4 100%);

  /* === СЛОЙ 2: Кристальное стекло Light Mode (v6) === */
  --glass-blur: 12px;
  --glass-sat: 1.65;
  --glass-bright: 1.04;
  --glass-fill: rgba(255, 255, 255, 0.34);
  --glass-fill-strong: rgba(255, 255, 255, 0.56);
  --glass-fill-elevated: rgba(255, 255, 255, 0.88);
  --glass-rim: rgb(15 24 38 / 9%);
  --glass-shadow:
    0 14px 32px rgb(15 28 46 / 10%),
    0 3px 10px rgb(15 28 46 / 6%);
  --glass-pill-active: rgb(28 111 196 / 14%);
  --glass-flip-bg: #ffffff;
  --glass-flip-fg: #0f1419;
  --scrim: rgb(15 24 36 / 36%);

  --contour-top: rgb(255 255 255 / 92%);
  --contour-mid: rgb(255 255 255 / 12%);
  --contour-bottom: rgb(15 25 40 / 10%);
  --contour-contact: rgb(15 25 40 / 8%);
  --touch-glow: rgb(28 111 196 / 18%);

  --scrollbar-thumb: rgb(15 25 40 / 20%);
  --offline-bg: rgb(198 40 40 / 10%);
  --offline-fg: #c62828;
  --offline-border: rgb(198 40 40 / 22%);
  --quote-tint: rgb(28 111 196 / 10%);

  color-scheme: light;
}

/* === Переопределения режимов «Визуальная текстура» === */
:root[data-glass="natural"] {
  --glass-blur: 16px;
  --glass-fill: rgba(255, 255, 255, 0.09);
}
:root[data-theme="light"][data-glass="natural"] {
  --glass-fill: rgba(255, 255, 255, 0.45);
}

:root[data-glass="soft"] {
  --glass-blur: 18px;
  --glass-fill: rgba(19, 21, 27, 0.68);
}
:root[data-theme="light"][data-glass="soft"] {
  --glass-fill: rgba(255, 255, 255, 0.68);
}

:root[data-hq="off"] {
  /* Высококачественные текстуры = OFF (Eco): 0 blur · 0 lens */
  --glass-blur: 0px;
  --glass-fill: rgba(19, 21, 27, 0.94);
}
:root[data-theme="light"][data-hq="off"] {
  --glass-fill: rgba(255, 255, 255, 0.96);
}
```

### Инвариант `chatBackground.test.ts` и опциональный `alphaCompositeHex`
- **Инвариант фона ленты ([`chatBackground.test.ts:21-30`](../../src/views/__tests__/chatBackground.test.ts#L21-L30)):** правило `.chat` в `Chat.svelte` обязано содержать `background: var(--chat-bg);`, а правило `.scroll-area` **не должно** объявлять `background`, иначе обои «прыгают» при появлении закреплённого сообщения или строки поиска.
- **Опциональное расширение `styleCheck.ts`:** при необходимости проверять контраст полупрозрачных поверхностей вроде `--glass-fill` поверх `--bg` добавляется чистый хелпер `alphaCompositeHex(fgRgba, bgHex) -> #rrggbb`, не меняя сигнатуру `contrastRatio` и 58 проверок в `themeSurfaces.test.ts`.

---

## 3. Архитектура модуля `src/lib/liquidGlass/` (`optics.ts`, `spring.ts`, `GlassSurface.svelte`)

Модуль изолирует всю математику преломления, запекания карты смещения, SVG-фильтров, настроек «Визуальная текстура» и желейной физики в три файла:
- `src/lib/liquidGlass/optics.ts` — SDF, inward rest map, `mapScale`, CPU-запекание **только `dispMap`** (`maxShift = 28`, `1.0×` для элементов `<= 240px`, лимит `<= 180k px`), LRU-кэш, генератор `userSpaceOnUse` SVG-фильтров (`stdDeviation="1.0"` для `Реалистичный`, `4.5` для `Естественный`) и `supportsOpticalGlass()`.
- `src/lib/liquidGlass/spring.ts` — Svelte 5 action `use:squish` (`stiffness = 380, damping = 13.5`, импульсы скорости press/release, rubber-band drag pull), вертикальная жидкая пилюля `#dialog-active-pill`, Liquid Mercury капли (`#folder-pill`, `#info-pill`, `#emoji-pill`), каскадный `Drawer`, встроенный кристальный поиск в чате, Fluid Cloud Island `Toast` и `prefers-reduced-motion` гвард.
- `src/lib/liquidGlass/GlassSurface.svelte` — декларативная обёртка для компактного парящего хрома (`Header`, `Composer`, `Orb`, `.to-bottom`, `ContextMenu`, `EmojiPicker`, `Drawer`) с `180ms` дебаунсом `ResizeObserver` и **100% векторными CSS-кромками** (`::after` Contour Glow + `::before` `1.5px` курсор-трекинговый призматический шиммер через `mask-composite: exclude`).

> **Эволюция v5 → v6 (отказ от растрового `rimCanvas` + кристальная калибровка):**  
> В v5 мы полностью удалили растровый `rimCanvas` / `<img class="lg-rim">` (дававший 240p пикселизированные ореолы) в пользу GPU-кромки `mask-composite: exclude`. В **v6** мы убрали `52%` тёмную заливку и снизили `stdDeviation` до `1.0` при `maxShift = 28`: теперь светящиеся волны и текст под фаской чётко преломляются в реальном времени.

### Готовый TypeScript-код для `src/lib/liquidGlass/optics.ts`

```ts
export type GlassTheme = "dark" | "light";

export interface BakedGlassMaps {
  dispUrl: string;
  mapScale: number;
  width: number;
  height: number;
}

const MAX_CACHE_ENTRIES = 16;
const MAX_AREA_PX = 180_000;
const FULL_RES_MAX_DIM = 240;
const SHAPE_STEP_PX = 2;

const mapCache = new Map<string, BakedGlassMaps>();

/** Двойная проверка: Firefox парсит url(#a) как валидный CSS, но не рендерит lensing. */
export function supportsOpticalGlass(): boolean {
  if (typeof window === "undefined" || typeof CSS === "undefined") return false;
  if (!CSS.supports("backdrop-filter", "url(#a)")) return false;
  const uaData = (navigator as Navigator & { userAgentData?: { brands: Array<{ brand: string }> } })
    .userAgentData;
  if (uaData?.brands?.some((b) => /chrom|edge|webview/i.test(b.brand))) return true;
  return /Chrome\/|Edg\//i.test(navigator.userAgent);
}

/** Kyant0: Signed Distance Function скруглённого прямоугольника. */
export function sdRoundedRect(px: number, py: number, hx: number, hy: number, r: number): number {
  const cx = Math.abs(px) - (hx - r);
  const cy = Math.abs(py) - (hy - r);
  const out = Math.hypot(Math.max(cx, 0), Math.max(cy, 0));
  const inside = Math.min(Math.max(cx, cy), 0);
  return out + inside - r;
}

/** Kyant0: аналитический градиент (нормаль) SDF скруглённого прямоугольника. */
export function gradSdRoundedRect(
  px: number,
  py: number,
  hx: number,
  hy: number,
  r: number,
): [number, number] {
  const cx = Math.abs(px) - (hx - r);
  const cy = Math.abs(py) - (hy - r);
  const sx = px < 0 ? -1 : 1;
  const sy = py < 0 ? -1 : 1;
  if (cx >= 0 || cy >= 0) {
    const mx = Math.max(cx, 0);
    const my = Math.max(cy, 0);
    const len = Math.hypot(mx, my) || 1;
    return [sx * (mx / len), sy * (my / len)];
  }
  return cx >= cy ? [sx, 0] : [0, sy];
}

/** Kyant0: профиль круговой фаски circleMap(x) = 1 - sqrt(1 - x^2). */
export function circleMap(x: number): number {
  const c = Math.max(0, Math.min(1, x));
  return 1 - Math.sqrt(1 - c * c);
}

/** shayann07: inward rest map — строгое смещение внутрь (0 outward sampling). */
function inwardRestShift(u: number, isCorner: number): number {
  const straight = u + 0.06 * (1 - u) * (1 - u);
  const corner = u * (0.72 + 0.28 * circleMap(1 - u));
  return straight * (1 - isCorner) + corner * isCorner;
}

function snapDim(v: number): number {
  return Math.max(4, Math.round(v / SHAPE_STEP_PX) * SHAPE_STEP_PX);
}

/** CPU-запекание dispMap с LRU-кэшем (16 записей, 2px snapping, 1.0× для <= 240px, <= 180k px). */
export function bakeGlassMaps(
  rawW: number,
  rawH: number,
  rawR: number,
): BakedGlassMaps {
  const w = snapDim(rawW);
  const h = snapDim(rawH);
  const r = Math.max(2, Math.min(Math.round(rawR), Math.floor(Math.min(w, h) / 2)));
  const key = `${w}x${h}:${r}`;

  const hit = mapCache.get(key);
  if (hit) {
    mapCache.delete(key);
    mapCache.set(key, hit);
    return hit;
  }

  const area = w * h;
  // Компактные орбы и пилюли (<= 240px) всегда запекаются в честном 1.0× разрешении
  const scaleFactor =
    Math.max(w, h) <= FULL_RES_MAX_DIM || area <= MAX_AREA_PX
      ? 1
      : Math.sqrt(MAX_AREA_PX / area);
  const cw = Math.max(4, Math.round(w * scaleFactor));
  const ch = Math.max(4, Math.round(h * scaleFactor));
  const cr = r * scaleFactor;
  const hx = cw / 2;
  const hy = ch / 2;
  const gradRadius = Math.min(cr * 1.5, Math.min(hx, hy));
  const band = Math.min(26 * scaleFactor, Math.max(12 * scaleFactor, 0.62 * cr));
  const maxShift = Math.max(2, Math.min(28, band * 1.12));
  // shayann07: ограничиваем ошибку 8-битного квантования величиной mapScale / 510
  const mapScale = Math.max(1, 2 * Math.ceil(maxShift + 0.5));
  const halfScale = mapScale / 2;

  const dispCanvas = document.createElement("canvas");
  dispCanvas.width = cw;
  dispCanvas.height = ch;
  const dispCtx = dispCanvas.getContext("2d")!;
  const dispImg = dispCtx.createImageData(cw, ch);
  const dd = dispImg.data;

  for (let y = 0; y < ch; y++) {
    const py = y + 0.5 - hy;
    for (let x = 0; x < cw; x++) {
      const px = x + 0.5 - hx;
      const idx = (y * cw + x) * 4;
      const sd = sdRoundedRect(px, py, hx, hy, cr);
      const depth = -sd;

      // 1. Внутренняя плоская область: строго rgb(128,128,128), текст 100% чёткий
      if (sd > 0 || depth >= band) {
        dd[idx] = 128;
        dd[idx + 1] = 128;
        dd[idx + 2] = 128;
        dd[idx + 3] = 255;
        continue;
      }

      const [gx, gy] = gradSdRoundedRect(px, py, hx, hy, gradRadius);
      // 2. Преломление в пределах кромки band (строго inward, без захвата фона снаружи)
      const u = Math.max(0, Math.min(1, depth / band));
      const isCorner = Math.abs(gx) > 0.15 && Math.abs(gy) > 0.15 ? 1 : 0;
      const profile = circleMap(1 - u) * (1 - inwardRestShift(u, isCorner) * 0.25);
      const shift = -profile * maxShift;
      const dx = gx * shift;
      const dy = gy * shift;
      dd[idx] = Math.max(0, Math.min(255, Math.round(128 + (dx / halfScale) * 127)));
      dd[idx + 1] = Math.max(0, Math.min(255, Math.round(128 + (dy / halfScale) * 127)));
      dd[idx + 2] = 128;
      dd[idx + 3] = 255;
    }
  }

  dispCtx.putImageData(dispImg, 0, 0);

  const result: BakedGlassMaps = {
    dispUrl: dispCanvas.toDataURL("image/png"),
    mapScale,
    width: w,
    height: h,
  };

  if (mapCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = mapCache.keys().next().value;
    if (oldestKey !== undefined) mapCache.delete(oldestKey);
  }
  mapCache.set(key, result);
  return result;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** Создаёт или обновляет <filter filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse">. */
export function upsertGlassFilter(
  defs: SVGDefsElement,
  id: string,
  maps: BakedGlassMaps,
  options: { blurSigma?: number; saturation?: number; dispersion?: boolean } = {},
): void {
  // v6: кристально чёткий stdDeviation 1.0 (Реалистичный, default) или 4.5 (Естественный)
  const { blurSigma = 1.0, saturation = 1.7, dispersion = false } = options;
  const { width: w, height: h, dispUrl, mapScale } = maps;

  let filter = defs.querySelector<SVGFilterElement>(`#${CSS.escape(id)}`);
  if (!filter) {
    filter = document.createElementNS(SVG_NS, "filter");
    filter.id = id;
    defs.appendChild(filter);
  }

  filter.setAttribute("filterUnits", "userSpaceOnUse");
  filter.setAttribute("primitiveUnits", "userSpaceOnUse");
  filter.setAttribute("x", "0");
  filter.setAttribute("y", "0");
  filter.setAttribute("width", String(w));
  filter.setAttribute("height", String(h));
  filter.setAttribute("color-interpolation-filters", "sRGB");

  const el = (tag: string, attrs: Record<string, string | number>) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "href") node.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", String(v));
      node.setAttribute(k, String(v));
    }
    return node;
  };

  filter.replaceChildren(
    el("feColorMatrix", { type: "saturate", values: saturation, result: "vib" }),
    el("feGaussianBlur", { in: "vib", stdDeviation: blurSigma, edgeMode: "duplicate", result: "blur" }),
    el("feImage", { x: 0, y: 0, width: w, height: h, preserveAspectRatio: "none", href: dispUrl, result: "map" }),
  );

  if (!dispersion) {
    filter.appendChild(
      el("feDisplacementMap", {
        in: "blur",
        in2: "map",
        scale: mapScale,
        xChannelSelector: "R",
        yChannelSelector: "G",
      }),
    );
    return;
  }

  // Hero 3-канальная RGB дисперсия (LiquiKit) — только для ContextMenu и Orb в режиме realistic
  filter.append(
    el("feDisplacementMap", { in: "blur", in2: "map", scale: mapScale * 0.85, xChannelSelector: "R", yChannelSelector: "G", result: "dR" }),
    el("feColorMatrix", { in: "dR", type: "matrix", values: "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0", result: "cR" }),
    el("feDisplacementMap", { in: "blur", in2: "map", scale: mapScale, xChannelSelector: "R", yChannelSelector: "G", result: "dG" }),
    el("feColorMatrix", { in: "dG", type: "matrix", values: "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0", result: "cG" }),
    el("feDisplacementMap", { in: "blur", in2: "map", scale: mapScale * 1.15, xChannelSelector: "R", yChannelSelector: "G", result: "dB" }),
    el("feColorMatrix", { in: "dB", type: "matrix", values: "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0", result: "cB" }),
    el("feComposite", { in: "cR", in2: "cG", operator: "arithmetic", k2: 1, k3: 1, result: "rg" }),
    el("feComposite", { in: "rg", in2: "cB", operator: "arithmetic", k2: 1, k3: 1 }),
  );
}
```

### Контракт `GlassSurface.svelte` и 100% векторные CSS-кромки (v5)
1. **Дебаунс `ResizeObserver` (`180ms`) и запрет запекания на `pointerenter`:**
   - `GlassSurface.svelte` слушает `ResizeObserver` с **`180ms` debounce-таймером** (и `2px` snapping из `optics.ts`). Это гарантирует, что `bakeGlassMaps()` и `dispCanvas.toDataURL()` **никогда** не выполняются синхронно в середине анимации сворачивания сайдбара или открытия `InfoPanel`.
   - **Запрещено** вызывать `bakeGlassMaps()` / `updateSurface()` в `pointerenter` — наведение курсора обновляет только CSS-переменные `--mx` / `--my` для курсор-трекингового шиммера.
2. **Кристально чистый `stdDeviation="1.0"` + `maxShift = 28` и `.sidebar` на чистом CSS-фросте:**
   - В `Реалистичный` (`realistic`, по умолчанию в v6) используется `stdDeviation="1.0"` и `maxShift = 28` перед `feDisplacementMap`; в `Естественный` (`natural`) — `stdDeviation="4.5"`; в `Мягкий` (`soft`) — CSS `blur(18px)` с `0.68` матовой заливкой без `feDisplacementMap`.
   - Линзирование `url(#lg-f-...)` держится активным на компактных парящих пилюлях (`Header`, `Composer`, `Mic/Send Orb`, `.to-bottom`, `ContextMenu`). Панель **`.sidebar`** использует **чистый векторный CSS** `backdrop-filter: blur(16px) saturate(1.7)` без `feDisplacementMap` — углы остаются идеально острыми, а переключение `76px` рельса идёт на стабильных `120fps`.

### Схема настроек OriginOS 7 «Визуальная текстура»
Состояние визуальной подсистемы хранится в одном реактивном объекте (`localStorage` + `data-*` атрибуты на `:root`) и двусторонне синхронизируется между экраном **`Drawer → Настройки → Визуальная текстура`** и отладочной панелью **`⚙ Lab`**:

```ts
export type GlassTextureMode = "realistic" | "natural" | "soft";
export type CanvasAtmosphere = "aurora" | "amber";

export interface VisualTextureSettings {
  /** Карточка 1: «Высококачественные текстуры» (false -> data-hq="off": 0 blur · 0 lens) */
  highQuality: boolean;
  /** Карточка 3: «Реалистичный» (default) | «Естественный» | «Мягкий» */
  mode: GlassTextureMode;
  /** Карточка 4: «Светится при касании» (data-touch-glow="on|off") */
  touchGlow: boolean;
  /** Атмосфера световой волны фона: Aurora | Amber Wave */
  atmosphere: CanvasAtmosphere;
}
```

- **Карточка 1 (`Высококачественные текстуры`):** переключатель OriginOS 7 со **светящимся кольцом и растягивающимся ползунком** (горизонтальное растяжение `scaleX` бегунка в момент переключения). Выключение переводит `:root[data-hq="off"]` в `0 blur · 0 lens` (режим `Eco`).
- **Карточка 2 (Live Crystal Glass Preview Box):** живое превью с 3D светящейся янтарно-фиолетовой волной, поверх которой можно перетаскивать кристальную пилюлю `[ ♡  ✎  🔍 ]` и отстыкованный орб `[ ✈ ]`, наблюдая реальное Snell-преломление кромки и резиновый отскок.
- **Карточка 3 (3 радио-строки OriginOS 7 со светящимся кольцом):** `Реалистичный` (`0.065` / `0.34`, `stdDeviation="1.0"`, `maxShift=28`), `Естественный` (`0.09` / `0.45`, `stdDeviation="4.5"`), `Мягкий` (`0.68` + `blur(18px)`).
- **Карточка 4 (`Светится при касании`):** растягивающийся светящийся тумблер для `data-touch-glow` (радиальная вспышка под указателем по всему приложению) + селектор `Aurora` / `Amber Wave`.
3. **100% векторные CSS-кромки (`::after` Contour Glow + `::before` `1.5px` призматический шиммер):**
   ```css
   .glass-surface::after {
     content: "";
     position: absolute;
     inset: 0;
     border-radius: inherit;
     padding: 1px;
     background: linear-gradient(155deg, var(--contour-top), var(--contour-mid) 45%, var(--contour-bottom));
     -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
     -webkit-mask-composite: xor;
     mask-composite: exclude;
     box-shadow: inset 0 0 0 0.5px var(--contour-contact);
     pointer-events: none;
   }

   .glass-surface::before {
     content: "";
     position: absolute;
     inset: 0;
     border-radius: inherit;
     padding: 1.5px;
     background: radial-gradient(
       140px circle at var(--mx, 50%) var(--my, 0%),
       rgb(255 255 255 / 55%),
       rgb(140 205 255 / 22%) 45%,
       transparent 72%
     );
     -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
     -webkit-mask-composite: xor;
     mask-composite: exclude;
     opacity: var(--glint-op, 0);
     transition: opacity 180ms ease;
     pointer-events: none;
   }
   ```

### Критические ловушки Chromium / WebView2 (обязательно учитывать)
1. **Почему `objectBoundingBox` ломает `stdDeviation` и `scale`:** при дефолтном `primitiveUnits="objectBoundingBox"` значения `stdDeviation="2.2"` и `scale="22"` интерпретируются не в пикселях, а в долях от `0..1` ширины/высоты элемента (давая 220–2200% размытие и сдвиг на широком хедере). Поэтому строго задаём `filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse"` и явные `x="0" y="0" width={w} height={h}`.
2. **`BackdropRoot` и запрет `mix-blend-mode: plus-lighter`:** в Chromium любой предок элемента с `backdrop-filter` (или сам элемент-сосед) со свойствами `opacity < 1`, `mask-image`, `clip-path`, `filter`, `backdrop-filter`, `mix-blend-mode` (включая `plus-lighter`) или `will-change` от них создаёт изолированный **`BackdropRoot`**. Из-за этого `backdrop-filter: url(#...)` видит только пустой чёрный/прозрачный фон.
   - Векторные `::before` / `::after` работают без `mix-blend-mode: plus-lighter` (`normal`), сохраняя `mask-composite: exclude` строго внутри своего псевдоэлемента.
   - Мягкая маска скролла `mask-image` вешается **только** на `.messages-scroll`, который является соседом/фоном, но **никогда** на предка `.glass-surface`.
3. **Двойная проверка поддержки:** `CSS.supports('backdrop-filter', 'url(#a)')` возвращает `true` даже в Firefox, где `url(#...)` внутри `backdrop-filter` не преломляет DOM. Обязательна связка с проверкой Chromium-движка (`supportsOpticalGlass()`).

---

## 4. Универсальная система анимаций и желейная физика `spring.ts`

Никаких анимаций `width`, `height`, `top`, `left`, `box-shadow` или `background-color` на горячем пути — только композитные `transform` и `opacity`.

> **Критическое правило v5/v6 — отключение CSS `transition` на JS-пружинах:**  
> На всех элементах с `[data-squish="on"]` и на JS-управляемых пилюлях (`#dialog-active-pill`, `#folder-pill`, `#info-pill`, `#emoji-pill`) **обязательно** выставлять `transition: none !important;` (или полностью убирать `transition: transform`). Если оставить CSS `transition: transform 220ms ...`, браузер будет интерполировать каждый кадр `requestAnimationFrame` заново — CSS и JS будут «драться» за `transform` `60×/сек`, вызывая заметное подёргивание и отставание!

```css
[data-squish="on"],
.dialog-active-pill,
.folder-pill,
.info-pill,
.emoji-pill {
  transition: none !important;
  will-change: transform;
}
```

### Готовый Svelte 5 action `src/lib/liquidGlass/spring.ts` (`use:squish`)

Апгрейд v5: недодемпфированный желейный осциллятор (`stiffness = 380`, `damping = 13.5`), мгновенные **импульсы скорости** при `pointerdown` (`vsy -= 3.2; vsx += 3.2`) и `pointerup` (`vsy += 2.2; vsx -= 2.2`) — благодаря чему даже быстрый `50ms` клик даёт ощутимый упругий отскок, — плюс **rubber-band orb pull** (`tanh`-притяжение за курсором для `#btn-orb-action` и `.to-bottom`).

```ts
export interface SquishOptions {
  maxSquash?: number;
  pullStrength?: number;
  stiffness?: number;
  damping?: number;
  disabled?: boolean;
}

const DEFAULT_STIFFNESS = 380;
const DEFAULT_DAMPING = 13.5;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return true;
  if (document.documentElement.dataset.reducedMotion === "true") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Svelte 5 action: сохраняющее площадь сжатие, импульсы press/release, tanh-притяжение и авто-стоп rAF. */
export function squish(node: HTMLElement, initialOpts: SquishOptions = {}) {
  let opts = initialOpts;
  let sx = 1, sy = 1, tx = 0, ty = 0;
  let vsx = 0, vsy = 0, vtx = 0, vty = 0;
  let targetSy = 1, targetTx = 0, targetTy = 0;
  let rafId = 0;
  let lastTime = 0;

  node.setAttribute("data-squish", "on");

  function stopLoop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTime = 0;
  }

  function step(now: number) {
    if (opts.disabled || prefersReducedMotion()) {
      node.style.transform = "";
      stopLoop();
      return;
    }

    const dt = lastTime ? Math.min(0.032, (now - lastTime) / 1000) : 1 / 60;
    lastTime = now;

    const k = opts.stiffness ?? DEFAULT_STIFFNESS;
    const c = opts.damping ?? DEFAULT_DAMPING;
    const targetSx = 1 / Math.max(0.7, targetSy); // Сохранение площади: scaleX * scaleY ≈ 1

    const ax = -k * (sx - targetSx) - c * vsx;
    const ay = -k * (sy - targetSy) - c * vsy;
    const atx = -k * (tx - targetTx) - c * vtx;
    const aty = -k * (ty - targetTy) - c * vty;

    vsx += ax * dt; sx += vsx * dt;
    vsy += ay * dt; sy += vsy * dt;
    vtx += atx * dt; tx += vtx * dt;
    vty += aty * dt; ty += vty * dt;

    node.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;

    const settled =
      Math.abs(sx - targetSx) < 0.001 &&
      Math.abs(sy - targetSy) < 0.001 &&
      Math.abs(tx - targetTx) < 0.001 &&
      Math.abs(ty - targetTy) < 0.001 &&
      Math.abs(vsx) < 0.001 &&
      Math.abs(vsy) < 0.001 &&
      Math.abs(vtx) < 0.001 &&
      Math.abs(vty) < 0.001;

    if (settled && targetSy === 1 && targetTx === 0 && targetTy === 0) {
      node.style.transform = "";
      stopLoop();
      return;
    }
    rafId = requestAnimationFrame(step);
  }

  function kick() {
    if (!rafId && !opts.disabled && !prefersReducedMotion()) {
      rafId = requestAnimationFrame(step);
    }
  }

  function onPointerDown() {
    const maxSquash = opts.maxSquash ?? 0.14;
    targetSy = 1 - maxSquash;
    // v5: импульс скорости при нажатии — мгновенный желейный отклик даже на коротком 50ms клике
    vsy -= 3.2;
    vsx += 3.2;
    kick();
  }

  function onPointerMove(e: PointerEvent) {
    const pull = opts.pullStrength ?? 0;
    if (!pull) return;
    const rect = node.getBoundingClientRect();
    const dx = e.clientX - (rect.left + rect.width / 2);
    const dy = e.clientY - (rect.top + rect.height / 2);
    targetTx = Math.tanh(dx / 65) * pull;
    targetTy = Math.tanh(dy / 65) * pull;
    kick();
  }

  function onPointerUp() {
    targetSy = 1;
    targetTx = 0;
    targetTy = 0;
    // v5: упругий импульс отскока при отпускании
    vsy += 2.2;
    vsx -= 2.2;
    kick();
  }

  function onPointerReset() {
    targetSy = 1;
    targetTx = 0;
    targetTy = 0;
    kick();
  }

  node.addEventListener("pointerdown", onPointerDown);
  node.addEventListener("pointermove", onPointerMove);
  node.addEventListener("pointerup", onPointerUp);
  node.addEventListener("pointerleave", onPointerReset);
  node.addEventListener("pointercancel", onPointerReset);

  return {
    update(nextOpts: SquishOptions = {}) {
      opts = nextOpts;
    },
    destroy() {
      stopLoop();
      node.removeAttribute("data-squish");
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerup", onPointerUp);
      node.removeEventListener("pointerleave", onPointerReset);
      node.removeEventListener("pointercancel", onPointerReset);
    },
  };
}
```

### Универсальные пружинные анимации в `spring.ts` и компонентах (v6)
- **Вертикальная жидкая пилюля активного диалога (`#dialog-active-pill`, `DialogList.svelte`):** абсолютно позиционированная кристальная пилюля плавно скользит по вертикали (`y`, `h`, `vy`) за активной строкой чата с нулевым CSS `transition`. В полёте вертикальная скорость `vy` растягивает каплю по Y и сжимает по X с сохранением площади:
  `scaleY = 1 + Math.min(0.26, Math.abs(vy) * 0.00035)`, `scaleX = 1 / scaleY`.
- **Liquid Mercury капли на ВСЕХ 3 сегментированных контролах (`stiffness = 320, damping = 18`):**
  1. `#folder-pill` — вкладки папок в `DialogList.svelte`;
  2. `#info-pill` — вкладки медиа/файлов/участников в `InfoPanel.svelte`;
  3. `#emoji-pill` — категории эмодзи в `EmojiPicker.svelte`.
  Во время перелёта по `(x, w, vx, vw)` горизонтальная скорость `vx` растягивает каплю: `scaleX = 1 + Math.min(0.30, Math.abs(vx) * 0.0004)`, `scaleY = 1 / scaleX` (активный таб флипается в `--glass-flip-bg` / `--glass-flip-fg`).
- **Универсальный `use:squish` (`stiffness = 380, damping = 13.5`) + rubber-band drag pull:**
  - С `pullStrength > 0` (`tanh`-притяжение за курсором и резиновый отскок при отпускании): `#btn-orb-action` (`Mic/Send Orb`) и `.to-bottom`.
  - С импульсами нажатия/отпускания: пилюля собеседника в хедере, кнопки поиска/инфо, закреплённое сообщение, вкладки папок, строки диалогов, пилюли реакций, варианты опросов и кнопка `⚙ Lab`.
- **Встроенный кристальный поиск в чате (`Chat.svelte`):** клик по кнопке поиска в хедере пружинисто (`--spring-pop`) раскрывает парящую кристальную пилюлю поиска прямо под хедером с живой фильтрацией сообщений (без покраски фона у `.scroll-area`, сохраняя `chatBackground.test.ts`).
- **Каскадный `Drawer` (`Main.svelte`):** пункты навигации выезжают с шагом задержки `18ms` (`stagger`), используя только `transform` + `opacity`.
- **Fluid Cloud Island `Toast` (`Toast.svelte`):** верхний центральный островок Origin Island раскрывается горизонтально из компактной пилюли с мягким пружинным отскоком.
- **Растягивающиеся светящиеся переключатели OriginOS 7:** в момент переключения бегунок горизонтально вытягивается (`scaleX`) с мягким свечением кольца вокруг активного состояния.
- **Упругая доставка сообщений и реакций:** новые пузыри `.message` и нажатые `.reaction` получают лёгкий пружинный отскок (`--spring-pop`).
- **4 CSS `linear()` spring-семейства (`src/app.css`):** `--spring-tap` (`220ms`), `--spring-glide` (`320ms`), `--spring-pop` (`280ms`/`180ms`), `--spring-sheet` (`340ms`/`220ms`) для декларативных открытий оверлеев (`ContextMenu`, `EmojiPicker`, `Drawer`, модалки).
- **Отстыкованный морф Mic ↔ Send Orb (`Chat.svelte`):** перетекание иконок микрофона и отправки через `transform: scale(...) rotate(...)` + `opacity` внутри `48×48px` круглой кнопки (`use:squish={{ maxSquash: 0.14, pullStrength: 5 }}`).
- **Расширение `VoiceRecorder.svelte` с 24-полосой аудиоволной:** 24 столбика анимируются исключительно через `transform: scaleY(var(--lvl))` от `AnalyserNode`.
- **Двухкапсульный `ContextMenu.svelte`:** верхняя капсула быстрых реакций + нижняя стеклянная капсула действий с `16px` иконками и квадрантным `transform-origin`.
- **Необрезаемый `EmojiPicker.svelte` с поиском:** вынесен из `overflow: hidden` родителя, открывается с `--spring-pop` и `#emoji-pill`.
- **Композитные замены старых анимаций:**
  - `@keyframes flash` ([`src/views/Chat.svelte:4135-4147`](../../src/views/Chat.svelte#L4135-L4147)): заменить анимацию `background`/`box-shadow` на псевдоэлемент `::before` с `opacity: 0 → 0.35 → 0`.
  - `.up-bar span` ([`src/views/Chat.svelte:4456`](../../src/views/Chat.svelte#L4456)): заменить анимацию `width` на `transform: scaleX(...)` с `transform-origin: left`.
- **Инварианты тестов (обязательны к сохранению):**
  - [`src/lib/reducedMotion.test.ts:14-40`](../../src/lib/reducedMotion.test.ts#L14-L40): в `@media (prefers-reduced-motion: reduce)` внутри `Progress.svelte` (`svg.spin` `animation: none`, `.bar` `transition: none`) и `VoiceRecorder.svelte` (`.dot` `animation: none`, `.mic` `transition: none`).
  - [`src/lib/voiceRecorder.dom.test.ts`](../../src/lib/voiceRecorder.dom.test.ts): жизненный цикл `MediaRecorder`, `onstop`-гонка и отключение JS-пульса при `prefers-reduced-motion`.

---

## 5. Покомпонентный план внедрения в `oxigram/src/`

### 5.1. Shell (`Main.svelte`, `DialogList.svelte`, `Contacts.svelte`, `Login.svelte`, `Keys.svelte`, `Card.svelte`, `App.svelte`)
- **[`src/views/Main.svelte`](../../src/views/Main.svelte):**
  - Инсет-карточка сайдбара: вместо жёсткого `border-right` ([`Main.svelte:1771`](../../src/views/Main.svelte#L1771)) — отступ от края окна и скругление `--radius-card` (`22px`), дефолтная ширина **`296px`** (`COMPACT_W = 76` на [`Main.svelte:473`](../../src/views/Main.svelte#L473)) для нулевого обрезания вкладок папок.
  - `InfoPanel` auto-overlay `<1360px` / dock `>=1360px`: обновить `DOCK_MIN_WINDOW` с `1200` ([`Main.svelte:506`](../../src/views/Main.svelte#L506)) на `1360`.
  - Каскадный `Drawer` ([`Main.svelte:1833`](../../src/views/Main.svelte#L1833)): убрать левый клиппинг (`x=12px`), добавить `18ms` stagger-появление пунктов, нижнюю карточку кэша, 7 лаконичных пунктов меню с `16px` монохромными иконками и экран настроек **«Визуальная текстура»**.
  - Фокус `.account` ([`Main.svelte:1872`](../../src/views/Main.svelte#L1872)) и `.grip` ([`Main.svelte:1775-1793`](../../src/views/Main.svelte#L1775-L1793)): единый `:focus-visible`.
- **[`src/views/DialogList.svelte`](../../src/views/DialogList.svelte):**
  - В компактном `76px` рельсе (`.compact`, [`1214-1238`](../../src/views/DialogList.svelte#L1214-L1238)) повысить контраст `.unread.quiet` ([`1145`](../../src/views/DialogList.svelte#L1145)) и `.unread.badge` ([`523`](../../src/views/DialogList.svelte#L523)).
  - **Фикс обрезания `Работа 3` в `296px` сайдбаре:** на `.folder-tabs` задать `flex: 1; padding: 0 6px; font-size: 11.5px; gap: 3px;` и `.cnt { font-size: 10.5px; }` ([`1071-1103`](../../src/views/DialogList.svelte#L1071-L1103)) — вкладки `Все 16`, `Личные 1`, `Каналы 12`, `Работа 3` помещаются в `296px` с запасом `>= 8px` до правой кромки и нулевым клиппингом.
  - **Две физические пилюли:** горизонтальная Liquid Mercury `#folder-pill` на вкладках папок + вертикальная `#dialog-active-pill` позади активного диалога (с `scaleY`/`scaleX` скольжением при смене чата) и `use:squish` на строках.
- **[`src/views/Contacts.svelte:130-242`](../../src/views/Contacts.svelte#L130-L242), [`Login.svelte:299-332`](../../src/views/Login.svelte#L299-L332), [`Keys.svelte:68-78`](../../src/views/Keys.svelte#L68-L78), [`Card.svelte:14-40`](../../src/views/Card.svelte#L14-L40), [`App.svelte:201-246`](../../src/App.svelte#L201-L246):**
  - Унифицировать карточки экранов под `--radius-card` (`22px`) и стеклянные инпуты, сохранив `--text` / `--text-dim` на `--bg-raised`.

### 5.2. Chat & Media (`Chat.svelte`, `InfoPanel.svelte`, `RoundVideo.svelte`, `VoiceRecorder.svelte`, `RichText.svelte`)
- **[`src/views/Chat.svelte`](../../src/views/Chat.svelte):**
  - Единый неперекрывающий парящий хедер ([`header` на строке `3298`](../../src/views/Chat.svelte#L3298)): `GlassSurface` с векторным CSS Contour Glow (`::after` / `::before`) + мягкая маска затухания ленты (`mask-image` на скроллере, без `background` на `.scroll-area` [`3330`](../../src/views/Chat.svelte#L3330)).
  - **Встроенный кристальный поиск:** кнопка поиска в хедере пружинисто открывает парящую кристальную пилюлю поиска под хедером с живой фильтрацией ленты.
  - Отстыкованный `48px` композер ([`footer` на строке `4492`](../../src/views/Chat.svelte#L4492)) + `48px` Mic/Send Orb с зазором `12px` и rubber-band drag pull; `.compose-bar` ([`4149`](../../src/views/Chat.svelte#L4149)) вписывается в верхний отсек капсулы.
  - **Безкоробочный `RoundVideo`:** `.message.round-bubble` ([`3490`](../../src/views/Chat.svelte#L3490)) без подложки пузыря, [`src/lib/RoundVideo.svelte`](../../src/lib/RoundVideo.svelte) рендерит чистый диск с `.ring` ([`230`](../../src/lib/RoundVideo.svelte#L230)) и центрированным бейджем времени `.time` ([`286`](../../src/lib/RoundVideo.svelte#L286)).
  - `.to-bottom` ([`4048-4076`](../../src/views/Chat.svelte#L4048-L4076)): на внешней кнопке `overflow: visible`, чтобы `.badge` не обрезался; `GlassSurface` и `use:squish` с rubber-band drag pull на внутреннем диске.
  - Группировка радиусов пузырей (`.message`, `.message.tail`, `.message.joined`, [`3438-3475`](../../src/views/Chat.svelte#L3438-L3475)): скругления `18px / 6px` и упругий отскок доставки/реакций.
  - Опрос ([`3516-3629`](../../src/views/Chat.svelte#L3516-L3629) и [`src/lib/poll.ts:34-36`](../../src/lib/poll.ts#L34-L36)): метод наибольших остатков (largest-remainder) для суммы ровно `100%`.
  - Цитаты (`.quote`, [`4084-4130`](../../src/views/Chat.svelte#L4084-L4130)): U24-чистка (`2.5px` штрих + `--quote-tint`).
  - Оптимизация `ensureRowObserver()` ([`490`](../../src/views/Chat.svelte#L490)): переиспользование единого `ResizeObserver`.
- **[`src/lib/RichText.svelte`](../../src/lib/RichText.svelte):** искрящийся спойлер (`.spoiler` / `.spoiler.shown`, [`222-230`](../../src/lib/RichText.svelte#L222-L230)) на композитных `opacity`/`transform`.
- **[`src/views/InfoPanel.svelte`](../../src/views/InfoPanel.svelte):** удалить разноцветные `hsl(...)` кружки иконок на [`510-557`, `605`, `626`](../../src/views/InfoPanel.svelte#L510-L557) (U11), добавить `12px` отступы медиа-сетки, Liquid Mercury пилюлю `#info-pill` на вкладках, `backdrop-filter` только в overlay-режиме (`.panel:not(.docked)`).
- **[`src/lib/VoiceRecorder.svelte`](../../src/lib/VoiceRecorder.svelte):** сохранить `.dot`, `.mic` и `@media (prefers-reduced-motion: reduce)` ([`296-300`](../../src/lib/VoiceRecorder.svelte#L296-L300)), добавив 24-полосую волну через `scaleY()`.

### 5.3. Overlays (`ContextMenu.svelte`, `EmojiPicker.svelte`, `ForwardPicker.svelte`, `SendFiles.svelte`, `Confirm.svelte`, `Toast.svelte`, `Progress.svelte`, `overlay.ts`)
- **[`src/lib/ContextMenu.svelte:152`](../../src/lib/ContextMenu.svelte#L152):** 2-капсульный дизайн (`16px` иконки), квадрантный флип `transform-origin`, 3-канальная RGB-дисперсия в `Реалистичный`, твёрдый fallback `background: var(--bg-raised)` для `themeSurfaces.test.ts`.
- **[`src/lib/EmojiPicker.svelte:164`](../../src/lib/EmojiPicker.svelte#L164):** вынос из `overflow: hidden` родителя ([`Chat.svelte:3032`](../../src/views/Chat.svelte#L3032)), строка поиска, Liquid Mercury пилюля `#emoji-pill` на категориях и `--spring-pop`.
- **[`src/lib/ForwardPicker.svelte:113-122`](../../src/lib/ForwardPicker.svelte#L113-L122), [`Confirm.svelte:114-123`](../../src/lib/Confirm.svelte#L114-L123):** усилить `.backdrop` через `var(--scrim)`.
- **[`src/lib/SendFiles.svelte:197-204`](../../src/lib/SendFiles.svelte#L197-L204):** flex-центрирование `.backdrop`, `role="dialog"`, `aria-modal="true"` и `trapTab`.
- **[`src/lib/Toast.svelte:10`](../../src/lib/Toast.svelte#L10):** верхний **Fluid Cloud Island Toast** по центру (`--z-toast: 100`), раскрывающийся горизонтально из компактной пилюли.
- **[`src/lib/Progress.svelte:59-100`](../../src/lib/Progress.svelte#L59-L100)** и **[`src/lib/overlay.ts:12-22`](../../src/lib/overlay.ts#L12-L22):** сохранить `prefers-reduced-motion` и обновить селекторы закрытия по `Escape`/клику.

---

## 6. Полный аудит Unslop (U1–U25 + unslop 13/14) и разбор 6 скриншотов

| Код | Область / `file:line` | Было (Slop / Баг) | Решение v6 `oxigram-glass` | Что сохранено (Real-State) |
| --- | --- | --- | --- | --- |
| **U1–U3** | [`src/app.css:116`](../../src/app.css#L116), `theme` | Тёмный хардкод скроллбара `#2f3b4a`; плоская или `52%` непрозрачная заливка, убивавшая преломление | `--scrollbar-thumb` + нейтральный обсидиановый `--chat-bg` (`#07080B` / `#13151B`) со светящимися волнами + кристальная заливка `0.065` / `0.34` | 16 hex-токенов Слой 1 (`themeSurfaces.test.ts` 58/58) |
| **U4–U6** | [`Main.svelte:1771,1833`](../../src/views/Main.svelte#L1771) | Жёсткая `border-right` сайдбара; клиппинг `Drawer`; `DOCK_MIN_WINDOW = 1200` | Инсет-карточка `296px`, каскадный `Drawer` (`18ms` шаг, `x=12px`) с карточкой кэша, 7 иконками и экраном «Визуальная текстура», dock `>= 1360px` | Ресайз `.grip` и сохранение `SIDEBAR_KEY` |
| **U7–U9** | [`DialogList.svelte:523,1071,1145`](../../src/views/DialogList.svelte#L523) | Низкий контраст `.unread.quiet` на рельсе `76px`; обрезание `Работа 3`; статичный выбор чата | Контрастный `.unread.quiet` + `296px` фикс вкладок (`Работа 3` без клиппинга) + `#folder-pill` и вертикальный `#dialog-active-pill` с `use:squish` | Счётчики `unread`, `unreadReactions`, `muted` |
| **U10** | [`Chat.svelte:3298,3330`](../../src/views/Chat.svelte#L3298) | Разделённые/резкие блоки под хедером | Единый парящий хедер + встроенный кристальный поиск + `mask-image` на скроллере | Инвариант `chatBackground.test.ts` |
| **U11** | [`InfoPanel.svelte:510-557,605,626`](../../src/views/InfoPanel.svelte#L510-L557) | Яркие декоративные `hsl(...)` кружки у иконок; нет отступов медиа-сетки | Монохромные иконки `--text-dim`/`--accent`, `12px` отступы медиа-сетки, Liquid Mercury `#info-pill` | Все действия, медиа-табы и docked-режим |
| **U12** | [`Chat.svelte:3490`](../../src/views/Chat.svelte#L3490), [`RoundVideo.svelte:230,286`](../../src/lib/RoundVideo.svelte#L230) | Видеокружок воспринимался в обёртке пузыря | Безкоробочный диск без `.msg-bubble` + центрированный бейдж `0:18` | Кольцо прогресса `.ring` и кнопка звука |
| **U13–U14** | [`Chat.svelte:4048,4492`](../../src/views/Chat.svelte#L4048) | Монолитный футер; риск обрезания `.badge` у `.to-bottom` | Отстыкованный `48px` композер + `48px` Orb (`12px` зазор) с rubber-band drag pull; `overflow: visible` на `.to-bottom` | Черновики, редактирование, `.compose-bar` |
| **U15–U18** | [`Chat.svelte:4135,4456`](../../src/views/Chat.svelte#L4135) | Некомпозитные `@keyframes flash` и `.up-bar span` (`width`) | Композитные `opacity` / `scaleX()` (`transform-origin: left`) + упругая доставка/реакции | Подсветка перехода к сообщению и прогресс |
| **U19–U21** | [`EmojiPicker.svelte:164`](../../src/lib/EmojiPicker.svelte#L164), [`SendFiles.svelte:197`](../../src/lib/SendFiles.svelte#L197) | `EmojiPicker` резался `overflow: hidden`; `SendFiles` без `trapTab`/`aria-modal` | Вынос `EmojiPicker` + поиск + `#emoji-pill`; flex-центр и `trapTab` в `SendFiles` | Фокус-ловушки и `Escape` в `overlay.ts` |
| **U22–U23** | [`ContextMenu.svelte:152`](../../src/lib/ContextMenu.svelte#L152), [`Toast.svelte:10`](../../src/lib/Toast.svelte#L10) | Однокапсульное меню; нижний тост перекрывал композер | 2-капсульный `ContextMenu` (`16px` иконки); верхний Fluid Cloud Island `Toast` | Статусы ошибок и быстрые реакции |
| **U24–U25** | [`Chat.svelte:4084`](../../src/views/Chat.svelte#L4084), [`poll.ts:34`](../../src/lib/poll.ts#L34) | Визуальный шум в `.quote`; сумма опросов 99%/101% | Чистая цитата (`2.5px` штрих + `--quote-tint`); largest-remainder `100%` | Ссылки на источник цитаты и превью опросов |

**Разбор 6 контрольных скриншотов:**
1. **Скриншот 1 (Светлая тема / диалоги):** устранено слияние `--bg-raised` и `--bg` за счёт `--glass-fill: rgba(255, 255, 255, 0.34)`, `0.5px` тёмного контактного канта `--contour-contact` в векторном `::after` и `--scrim` `36%`.
2. **Скриншот 2 (Компактный рельс `76px` и `296px` сайдбар):** возвращён читаемый контраст `.unread.muted` и `.unread.badge` поверх аватаров; `Работа 3` полностью помещается без обрезания.
3. **Скриншот 3 (Хедер чата):** заменён на единую неперекрывающую пилюлю с встроенным кристальным поиском и `mask-image` на скроллере ленты.
4. **Скриншот 4 (Композер и `.to-bottom`):** отстыкован `48px` Mic/Send Orb (`12px` зазор) с rubber-band drag pull, исправлено обрезание `.badge` (`overflow: visible`).
5. **Скриншот 5 (`RoundVideo` и `InfoPanel`):** убрана коробка вокруг кружка, удалены `hsl(...)` кружки в `InfoPanel`, добавлены `12px` поля медиа-сетки и `#info-pill`.
6. **Скриншот 6 (`ContextMenu` и `EmojiPicker`):** разделение на 2 капсулы с `16px` иконками, вынос `EmojiPicker` из клиппинга с `#emoji-pill`.

---

## 7. Жёсткий бюджет GPU/RAM под WebView2 (`--in-process-gpu`, `512 MB`)

### Стратегия `1.0×` оптики на пилюлях + чистый CSS-вектор на `.sidebar`
- **Лимит слоёв:** одновременно в кадре не более **5–7** CSS `backdrop-filter` поверхностей и **0** `backdrop-filter` на строках `.dialog`, пузырях `.message` и медиа-превью.
- **Режим `Реалистичный` (по умолчанию в v6):** компактные парящие пилюли (`Header`, `Composer`, `Mic/Send Orb`, `.to-bottom`) используют `1.0×` `dispMap` (при `<= 240px`, лимит `<= 180k px`) с кристально чётким `stdDeviation="1.0"`, `maxShift = 28` и прозрачной заливкой `rgba(255, 255, 255, 0.065)` (Dark) / `0.34` (Light). `ContextMenu` и `Mic/Send Orb` активируют 3-канальную RGB-дисперсию. Панель `.sidebar` работает на чистом векторном CSS `backdrop-filter: blur(16px) saturate(1.7)` без `feDisplacementMap`. Все кромки (`::after` Contour Glow + `::before` `1.5px` шиммер) — 100% векторный CSS (ноль растровых `rimCanvas` PNG в памяти). `ResizeObserver` дебаунсится на `180ms`, а `pointerenter` никогда не запускает `bakeGlassMaps()`.
- **Режим `Естественный`:** переход на `stdDeviation="4.5"` и `0.09` (Dark) / `0.45` (Light) для более мягкого рассеяния света.
- **Режим `Мягкий`:** матовая заливка `0.68` + `blur(18px)` без тяжёлой линзы смещения.
- **Режим `Высококачественные текстуры = OFF` (`Eco` / авто-деградация):** при выключении тумблера в «Визуальная текстура», `document.hidden === true`, `window` `blur` или сворачивании на `:root` выставляется `data-hq="off"` (`0 blur · 0 lens`, мгновенный сброс GPU-текстур).
- **Связка с Rust-хостом ([`src-tauri/src/webview.rs:30-100`](../../src-tauri/src/webview.rs#L30-L100)):** при сворачивании или уходе в трей `on_resized` / `on_destroyed` вызывают `set_low_memory(&webview, true)` (`ICoreWebView2_19::SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW)`), `shrink_sqlite_caches` и `trim_host_working_set()`. Переход в `data-hq="off"` на фронтенде синхронизирует очистку композитора WebView2 с этим циклом.

### Матрица совместимости с Vitest
| Тест-сьют | Что проверяет | Инвариант v6 |
| --- | --- | --- |
| [`src/lib/themeSurfaces.test.ts`](../../src/lib/themeSurfaces.test.ts) | 58 проверок контраста `contrastRatio` (строго `#rgb`/`#rrggbb`) | Слой 1 (16 hex-токенов) нетронут; `.menu`/`.toast` сохраняют solid fallback |
| [`src/views/__tests__/chatBackground.test.ts`](../../src/views/__tests__/chatBackground.test.ts) | Отсутствие прыжка обоев при открытии поиска/закрепа | `.chat` имеет `background: var(--chat-bg)`, `.scroll-area` без `background` |
| [`src/lib/reducedMotion.test.ts`](../../src/lib/reducedMotion.test.ts) | Отключение анимаций в `Progress.svelte` и `VoiceRecorder.svelte` | `@media (prefers-reduced-motion: reduce)` и гвард в `spring.ts` сохранены |
| [`src/lib/voiceRecorder.dom.test.ts`](../../src/lib/voiceRecorder.dom.test.ts) | Жизненный цикл `MediaRecorder`, `onstop`-гонка, отключение пульса | Волна `24` полос работает только через `scaleY()` при активном движении |

### 5 фаз внедрения
1. **Фаза 1 — Токены, «Визуальная текстура» и движок `oxigram-glass`:** обновить [`src/app.css`](../../src/app.css) (Слой 1 + Слой 2 с `0.065`/`0.34` и `#07080B`/`#13151B`), создать `src/lib/liquidGlass/` (`optics.ts` с `maxShift = 28` / `stdDeviation = 1.0`, `spring.ts`, `GlassSurface.svelte`) и авто-переключение `data-hq="off"`.
2. **Фаза 2 — Shell:** обновить инсет-сайдбар `296px` (фикс `Работа 3`), `1360px` dock-порог и каскадный `Drawer` (`18ms` шаг, `x=12px`, экран «Визуальная текстура») в [`Main.svelte`](../../src/views/Main.svelte), `#dialog-active-pill`, `#folder-pill` и контраст `.unread.quiet` в [`DialogList.svelte`](../../src/views/DialogList.svelte).
3. **Фаза 3 — Chat & Media:** единый хедер + встроенный кристальный поиск + `mask-image`, отстыкованный композер + Orb с rubber-band drag pull, безкоробочный `RoundVideo`, `.to-bottom`, спойлер, `poll.ts` (largest-remainder), чистка `InfoPanel` + `#info-pill` и 24-полосый `VoiceRecorder`.
4. **Фаза 4 — Overlays:** 2-капсульный `ContextMenu` (с 3-канальной дисперсией в `Реалистичный`), необрезаемый `EmojiPicker` с поиском и `#emoji-pill`, `SendFiles` (`aria-modal` + `trapTab`), Fluid Cloud Island `Toast` и `--scrim`.
5. **Фаза 5 — Полировка и регрессионный прогон:** профилирование GPU/RAM в WebView2, проверка `prefers-reduced-motion` и обеих тем.

### Команды проверки
```bash
# 1. Unit, DOM и styleCheck-тесты (themeSurfaces 58/58, chatBackground, reducedMotion, voiceRecorder)
npm --prefix oxigram test

# 2. Проверка типов TypeScript и Svelte
npm --prefix oxigram run check

# 3. Живой визуальный предпросмотр (/demo/)
npm --prefix oxigram run dev
```
После запуска `dev`-сервера проверить сцены: `?scene=chat`, `?scene=light`, `?scene=context`, `?scene=list`, `?scene=contacts`, `?scene=typing`, `?scene=menu`.
