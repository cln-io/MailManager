/**
 * The backend interface (docs/SCOPE.md §5). The definitions live in src/types.ts (the shared contract); this
 * module re-exports them so mail-layer code can import the backend shape from where the layer diagram says.
 * Implementations: ImapBackend (src/mail/imap/) and FakeBackend (tests/helpers/fake-mail.ts).
 */
export type { BackendRaw, BackendSummary, MailBackend, MailBackendFactory } from '../types.js';
