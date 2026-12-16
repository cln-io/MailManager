/**
 * THE one place the PGP library (OpenPGP.js) is loaded: a dynamic import behind this seam, reached only while
 * MAILMANAGER_PGP_ENABLED is on (SCOPE §17). With PGP off nothing calls loadPgpLibrary(), so the library is never
 * loaded into the process; tests assert that through pgpLibraryLoaded().
 *
 * `openpgp` is imported nowhere else (tests/pgp/source-scan.test.ts); everything else in src/mail/pgp gets the
 * module from here, as a type-only import plus this loader.
 */
import type * as OpenPgp from 'openpgp';

export type OpenPgpModule = typeof OpenPgp;

let loading: Promise<OpenPgpModule> | null = null;
let loaded = false;

export function loadPgpLibrary(): Promise<OpenPgpModule> {
  loading ??= import('openpgp').then(m => { loaded = true; return m; }, e => { loading = null; throw e; });
  return loading;
}

/** Whether the library was ever loaded in this process (tests: PGP off must leave this false). */
export function pgpLibraryLoaded(): boolean {
  return loaded;
}
