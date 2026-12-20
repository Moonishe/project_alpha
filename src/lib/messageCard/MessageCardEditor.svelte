<script lang="ts">
  import {
    buildMessageCard,
    DEFAULT_MESSAGE_CARD_OPTIONS,
    MESSAGE_CARD_FIXTURES,
    type MessageCardBackground,
    type MessageCardFixtureId,
    type MessageCardOptions,
    type MessageCardTheme,
  } from './model';
  import { drawMessageCard, renderMessageCardPng, downloadMessageCardPng, copyMessageCardPng, MESSAGE_CARD_HEIGHT, MESSAGE_CARD_WIDTH } from './renderer';

  type Props = {
    fixtureId?: MessageCardFixtureId;
    options?: Partial<MessageCardOptions>;
  };

  let { fixtureId = 'release-note', options: initialOptions = {} }: Props = $props();
  let selectedFixture = $state<MessageCardFixtureId>('release-note');
  let theme = $state<MessageCardTheme>(DEFAULT_MESSAGE_CARD_OPTIONS.theme);
  let background = $state<MessageCardBackground>(DEFAULT_MESSAGE_CARD_OPTIONS.background);
  let anonymizeName = $state(DEFAULT_MESSAGE_CARD_OPTIONS.anonymizeName);
  let anonymizeAvatar = $state(DEFAULT_MESSAGE_CARD_OPTIONS.anonymizeAvatar);
  let anonymizeQuote = $state(DEFAULT_MESSAGE_CARD_OPTIONS.anonymizeQuote);
  let showDate = $state(DEFAULT_MESSAGE_CARD_OPTIONS.showDate);
  let showReactions = $state(DEFAULT_MESSAGE_CARD_OPTIONS.showReactions);
  let canvas = $state<HTMLCanvasElement>();
  let busy = $state<'save' | 'copy' | null>(null);
  let status = $state('');
  let error = $state('');

  let lastPropFixture: MessageCardFixtureId | undefined;
  let lastPropOptionsKey: string | undefined;

  // Keep local state synchronized whenever parent props change without remounting,
  // while preserving user edits between unchanged parent renders.
  $effect(() => {
    const nextFixture = fixtureId;
    if (nextFixture !== lastPropFixture) {
      lastPropFixture = nextFixture;
      selectedFixture = nextFixture;
    }

    const nextTheme = initialOptions.theme ?? DEFAULT_MESSAGE_CARD_OPTIONS.theme;
    const nextBackground = initialOptions.background ?? DEFAULT_MESSAGE_CARD_OPTIONS.background;
    const nextAnonymizeName = initialOptions.anonymizeName ?? DEFAULT_MESSAGE_CARD_OPTIONS.anonymizeName;
    const nextAnonymizeAvatar = initialOptions.anonymizeAvatar ?? DEFAULT_MESSAGE_CARD_OPTIONS.anonymizeAvatar;
    const nextAnonymizeQuote = initialOptions.anonymizeQuote ?? DEFAULT_MESSAGE_CARD_OPTIONS.anonymizeQuote;
    const nextShowDate = initialOptions.showDate ?? DEFAULT_MESSAGE_CARD_OPTIONS.showDate;
    const nextShowReactions = initialOptions.showReactions ?? DEFAULT_MESSAGE_CARD_OPTIONS.showReactions;
    const nextKey = JSON.stringify([
      nextTheme,
      nextBackground,
      nextAnonymizeName,
      nextAnonymizeAvatar,
      nextAnonymizeQuote,
      nextShowDate,
      nextShowReactions,
    ]);
    if (nextKey !== lastPropOptionsKey) {
      lastPropOptionsKey = nextKey;
      theme = nextTheme;
      background = nextBackground;
      anonymizeName = nextAnonymizeName;
      anonymizeAvatar = nextAnonymizeAvatar;
      anonymizeQuote = nextAnonymizeQuote;
      showDate = nextShowDate;
      showReactions = nextShowReactions;
    }
  });

  const content = $derived(buildMessageCard({
    fixtureId: selectedFixture,
    options: { theme, background, anonymizeName, anonymizeAvatar, anonymizeQuote, showDate, showReactions },
  }));

  $effect(() => {
    const target = canvas;
    if (!target) return;
    try {
      drawMessageCard(target, content);
      error = '';
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Preview could not be rendered.';
    }
  });

  function setFixture(value: string): void {
    if (MESSAGE_CARD_FIXTURES.some((fixture) => fixture.id === value)) selectedFixture = value as MessageCardFixtureId;
  }

  async function savePng(): Promise<void> {
    if (busy) return;
    busy = 'save'; status = ''; error = '';
    try {
      const blob = await renderMessageCardPng(content);
      downloadMessageCardPng(blob);
      status = 'PNG saved';
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'PNG saving failed.';
    } finally {
      busy = null;
    }
  }

  async function copyPng(): Promise<void> {
    if (busy) return;
    busy = 'copy'; status = ''; error = '';
    try {
      const blob = await renderMessageCardPng(content);
      await copyMessageCardPng(blob);
      status = 'PNG copied';
    } catch (reason) {
      error = reason instanceof Error ? reason.message : 'Copy failed.';
    } finally {
      busy = null;
    }
  }
</script>

<section class="message-card-editor" aria-labelledby="message-card-title">
  <header class="editor-header">
    <div>
      <p class="eyebrow">Synthetic fixture renderer</p>
      <h2 id="message-card-title">Message card PNG</h2>
      <p class="demo-label">{content.demoLabel}. No Telegram messages, network requests, or window capture are used.</p>
    </div>
  </header>

  <div class="editor-grid">
    <div class="preview-panel">
      <canvas
        bind:this={canvas}
        width={MESSAGE_CARD_WIDTH}
        height={MESSAGE_CARD_HEIGHT}
        aria-label="Synthetic message card preview"
        class="preview-canvas"
      ></canvas>
      {#if error}<p class="message error" role="alert">{error}</p>{/if}
      {#if status}<p class="message success" role="status">{status}</p>{/if}
    </div>

    <form class="controls" onsubmit={(event) => event.preventDefault()}>
      <label>Fixture
        <select aria-label="Demo fixture" value={selectedFixture} onchange={(event) => setFixture(event.currentTarget.value)}>
          {#each MESSAGE_CARD_FIXTURES as fixture (fixture.id)}<option value={fixture.id}>{fixture.label}</option>{/each}
        </select>
      </label>
      <label>Theme
        <select aria-label="Theme" value={theme} onchange={(event) => { theme = event.currentTarget.value as MessageCardTheme; }}>
          <option value="light">Light</option><option value="dark">Dark</option>
        </select>
      </label>
      <label>Background
        <select aria-label="Background" value={background} onchange={(event) => { background = event.currentTarget.value as MessageCardBackground; }}>
          <option value="plain">Plain</option><option value="gradient">Gradient</option><option value="dots">Dots</option>
        </select>
      </label>

      <fieldset>
        <legend>Privacy and metadata</legend>
        <label><input type="checkbox" bind:checked={anonymizeName} /> Anonymize author</label>
        <label><input type="checkbox" bind:checked={anonymizeAvatar} /> Anonymize avatar</label>
        <label><input type="checkbox" bind:checked={anonymizeQuote} /> Hide quote author and body</label>
        <label><input type="checkbox" bind:checked={showDate} /> Show date</label>
        <label><input type="checkbox" bind:checked={showReactions} /> Show reactions</label>
      </fieldset>

      <div class="actions">
        <button type="button" onclick={savePng} disabled={busy !== null}>{busy === 'save' ? 'Saving…' : 'Save PNG'}</button>
        <button type="button" onclick={copyPng} disabled={busy !== null}>{busy === 'copy' ? 'Copying…' : 'Copy PNG'}</button>
      </div>
      <p class="hint">Saving and copying happen only after an explicit action.</p>
    </form>
  </div>
</section>

<style>
  .message-card-editor { display: grid; gap: 18px; max-width: 1100px; padding: 20px; border: 1px solid color-mix(in srgb, currentColor 16%, transparent); border-radius: 16px; background: var(--bg-raised, #fff); color: var(--text, #182033); }
  .editor-header { display: flex; justify-content: space-between; gap: 16px; }
  .eyebrow { margin: 0 0 4px; color: var(--text-dim, #5d6780); font-size: 0.78rem; letter-spacing: .08em; text-transform: uppercase; }
  h2 { margin: 0; font-size: 1.35rem; }
  .demo-label, .hint { margin: 6px 0 0; color: var(--text-dim, #5d6780); font-size: .88rem; }
  .editor-grid { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(240px, .8fr); gap: 18px; align-items: start; }
  .preview-panel { display: grid; gap: 8px; min-width: 0; }
  .preview-canvas { display: block; width: 100%; height: auto; border-radius: 12px; background: #e9edf7; box-shadow: 0 8px 30px rgb(0 0 0 / 12%); }
  .controls { display: grid; gap: 12px; }
  .controls label { display: grid; gap: 5px; font-size: .9rem; }
  select { width: 100%; padding: 8px 10px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 8px; background: var(--bg, #fff); color: inherit; font: inherit; }
  fieldset { display: grid; gap: 8px; margin: 2px 0 0; padding: 10px 12px; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 10px; }
  fieldset label { display: flex; grid-template-columns: none; align-items: center; gap: 8px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  button { padding: 9px 13px; border: 0; border-radius: 8px; background: var(--accent, #4d69cf); color: #fff; font: inherit; cursor: pointer; }
  button + button { background: color-mix(in srgb, var(--accent, #4d69cf) 62%, #000); }
  button:disabled { cursor: wait; opacity: .6; }
  .message { margin: 0; font-size: .88rem; }
  .error { color: #b42318; }
  .success { color: #16794a; }
  @media (max-width: 760px) { .editor-grid { grid-template-columns: 1fr; } }
  @media (prefers-reduced-motion: reduce) { .message-card-editor * { transition: none !important; animation: none !important; } }
</style>
