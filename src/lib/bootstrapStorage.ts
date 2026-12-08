import { migrateLegacyLocalStorage } from "./storageMigration";

// Executed as the first side-effect import in `src/main.ts` so ESM import
// hoisting never evaluates eager `project_alpha.*` storage reads beforehand.
migrateLegacyLocalStorage();
