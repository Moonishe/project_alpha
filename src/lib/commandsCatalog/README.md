# C4 command catalog and training surface

This directory owns the typed command registry, conflict checks, assignment editor, and a local gesture practice surface. The editor installs window-level capture handlers only while it is mounted. It does not dispatch production commands, call IPC, or mutate real chats.

## Registry contract

- `COMMANDS` contains the existing chat navigation, quick-chat keys, lock/privacy toggles, composer formatting, Alt+link copy, and six double-RMB actions.
- `bindings(command, overrides)` treats a missing key as the command default, `null` as disabled, and `[]` as intentionally unassigned.
- `availability` fails closed for covered overlays, wrong contexts, missing capabilities, or disabled commands.
- `resolveKey` and `resolveMouse` return a command only when exactly one available command matches. Ambiguous input is rejected.
- `RESERVED_BINDINGS` describes shortcuts and mouse actions already owned by Chat, browser/window chrome, focus traversal, overlay dismissal, or ordinary row activation. `conflicts` checks candidate overrides against those bindings and reports contexts before save.
- `decodeOverrides` validates persisted JSON and rejects unknown commands, malformed triggers, duplicate trigger entries, unsafe prototypes, and unsupported fields.
- `hydrateOverrides` preserves a saved catalog, including `{}`, and migrates `doubleRmbAction` only when the catalog key is absent and migration has not completed. A group reset removes only catalog assignments and never reapplies the legacy value.

The integrator remains responsible for persistence, context ownership, capability checks, rechecking state immediately before execution, and binding resolved IDs to existing handlers. Destructive commands still open their existing confirmation or picker. Do not replace context-menu arbitration with DOM `dblclick`; double RMB remains two context-menu events from the same message within the existing time window.

## Editor

`CommandsCatalogEditor.svelte` captures physical keyboard codes and mouse buttons, supports cancellation, disable/reset, group reset, and displays conflicts with human-readable labels. Mouse capture uses a short pending window so a second matching RMB press becomes a double-click assignment; a single click is committed after the window expires. The editor never executes the captured action.

## Training surface

`CommandsTrainer.svelte` renders fake folders, three fake chats, and a fake message. The six exercises (archive/undo, three-chat move, reply, forward, second pane, and radial menu) update local stage text and a live region only. `trainer.ts` reuses the pure production recognizer with a fixed training slot and IDs; all effects are returned to the caller and no command callback, client, settings store, or IPC module is imported. Sensitivity scales the synthetic coordinates.

## Verification

PowerShell:

```powershell
npm test -- src/lib/commandsCatalog
npx tsc --ignoreConfig --noEmit --target es2022 --module esnext --moduleResolution bundler --skipLibCheck --types svelte src/lib/commandsCatalog/index.ts src/lib/commandsCatalog/trainer.ts
```

Current result: 2 files and 23 tests passed; targeted TypeScript reports no errors. Full `svelte-check` still reports unrelated errors in `DialogList.svelte` from the active B4 worktree and existing warnings in `MessageCardEditor.svelte`.
