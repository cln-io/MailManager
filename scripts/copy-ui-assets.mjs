// Part of `npm run build`: copies the web UI's static files (src/ui/public) to dist/ui/public, where the built
// src/ui/routes.ts reads them (docs/UI.md). Replaces the target folder so a deleted file does not linger.
import { cpSync, rmSync } from 'node:fs';

const from = new URL('../src/ui/public/', import.meta.url);
const to = new URL('../dist/ui/public/', import.meta.url);
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
