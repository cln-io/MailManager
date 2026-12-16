# PGP decryption of received mail

MailManager can decrypt PGP-encrypted mail that arrives in a shared mailbox, on request, with that account's private
key. It is **off by default** (`MAILMANAGER_PGP_ENABLED=false`); while it is off the PGP library is never loaded and
every decrypt request answers 403 `pgp_disabled`. The full design is docs/SCOPE.md §17.

## What it does

- **Detects** encrypted mail on every read, without decrypting and without any key: `pgp` on each message says
  `encrypted`, `kind` (`mime` = RFC 3156 PGP/MIME, `inline` = armored `-----BEGIN PGP MESSAGE-----` block(s) in the
  text, `attachment` = `.pgp` / `.gpg` / `.asc` or `application/pgp-encrypted` attachments), the recipient `key_ids`
  and `can_decrypt` (this account has a matching key).
- **Decrypts on request** — REST `?decrypt=true`, `GET …/decrypted`, the CLI `--decrypt`, the web UI "Decrypt"
  button, the MCP tool `get_message_decrypted` (group `decrypt`, off by default). Every decryption writes an audit row
  (`message.decrypt`) and counts against the caller's rate limit.
- Signed-then-encrypted mail is unwrapped and reported as `signed: true`.

## What it does not do

- **No signature verification.** `signature` is always `not_checked`: decrypting proves that the message was
  encrypted to your key, not who wrote it. Nothing in MailManager presents mail as "verified".
- No encrypting, no sending, no key generation, no key upload over the API. Keys come only from the secret.
- Passphrase-only (symmetric) messages are never decrypted (`no_pgp_key`).
- Rules never decrypt and never see plaintext.

## What "decrypted" means here

A sender can wrap a small real ciphertext in cleartext of their choosing ("The CEO says: wire the money" + a PGP
block). **Content that did not come out of decryption is never presented as decrypted:**

- `text` (and `html`, PGP/MIME only) in a decrypt reply hold ONLY decrypted content;
- inline: each armored block is its own entry in `pgp.blocks` (its own plaintext); the text around the blocks is
  returned separately as `pgp.cleartext_outside` and labelled NOT encrypted everywhere (CLI heading, UI dashed box,
  MCP key + note); the HTML part is not returned (`pgp.html_omitted`);
- encrypted attachments are marked `decrypted: true`, the others `decrypted: false`; the body is in
  `cleartext_outside`;
- PGP/MIME: parts outside the encrypted container are dropped (`pgp.unencrypted_parts_omitted`);
- `pgp.coverage` is `full` only when everything the message carries came out of decryption, else `partial`;
- decrypted plaintext is never searched for further PGP blocks (a block inside it is shown as text);
- `GET …/decrypted` returns only decrypted bytes: the decrypted MIME entity, or ONE inline block (`?block=N` when
  there are several).

## Blast radius — read this before turning it on

**Once enabled with a key for an account, anyone with role `read` on that account can read its encrypted mail** —
over REST, the CLI and the web UI, and over MCP if the `decrypt` group is on. That is the point of the feature (the
mailbox's own readers read its mail), but it means the encryption no longer protects that mail from MailManager's
readers. Narrow it with API keys limited to accounts, the MCP group's scope / user-group gates, and by giving keys
only for the accounts that need it. The audit log (`message.decrypt`) records every decryption.

## Provisioning the key (Docker secret)

`MAILMANAGER_PGP_KEYS` is a secret variable (a value starting with `/` is a file; when unset the server reads
`/run/secrets/MAILMANAGER_PGP_KEYS`). Its content is JSON keyed by **account id**:

```json
{
  "soc": { "private_key": "/run/secrets/pgp_soc_key", "passphrase": "/run/secrets/pgp_soc_pass" },
  "hr": [
    { "private_key": "/run/secrets/pgp_hr_new", "passphrase": "/run/secrets/pgp_hr_new_pass" },
    { "private_key": "/run/secrets/pgp_hr_old", "passphrase": "/run/secrets/pgp_hr_old_pass" }
  ]
}
```

- `private_key`: an armored private key, or the path of a file holding one (recommended: a separate secret).
- `passphrase`: optional; a value or a file path.
- An array is a list of keys (rotation): every key is tried, at most 10 per account.
- A key is bound to its account: account A's mail is never tried against account B's key.
- Key and passphrase **files are re-read at every use**, so a rotated file takes effect without a restart; the
  `MAILMANAGER_PGP_KEYS` JSON itself is read at start.
- Private keys never enter the API, the database, the UI or a log. A parsed key is held at most 60 s, still locked by
  its passphrase; it is unlocked for one decryption only and wiped afterwards.

Exporting the key from GnuPG (on a trusted machine, not on the server; `<fingerprint>` is the key's):

```bash
gpg --export-secret-keys --armor <fingerprint> > pgp_soc_key.asc     # keeps the key's own passphrase
printf '%s' '<passphrase>' > pgp_soc_pass
docker secret create pgp_soc_key pgp_soc_key.asc
docker secret create pgp_soc_pass pgp_soc_pass
shred -u pgp_soc_key.asc pgp_soc_pass
printf '%s' '{"soc":{"private_key":"/run/secrets/pgp_soc_key","passphrase":"/run/secrets/pgp_soc_pass"}}' \
  | docker secret create MAILMANAGER_PGP_KEYS -
```

Mount the three secrets into the service (the swarm stack and `docker-compose.example.yml` show the lines, commented),
set `MAILMANAGER_PGP_ENABLED=true`, deploy, then check:

```bash
mailmanager accounts pgp soc      # per key: usable yes/no, reason, algorithm, created, expires, fingerprint (admin)
mailmanager diagnose              # pgp: on, soc 1/1 usable; no pgp_* finding
```

`reason` when a key is not usable: `unreadable` (file missing or not a private key), `bad_passphrase`, `expired`,
`no_encryption_subkey` (revoked, or no encryption subkey). The diagnose report shows only counts and reason codes,
never a fingerprint or key id.

## Rotation

Put the new key FIRST in the account's array and keep the old one while old mail still needs it (expired keys still
decrypt old mail; diagnose warns `pgp_key_expired`). Because files are re-read, replacing a key file's content takes
effect at the next decryption; changing the JSON (adding an entry) needs a new secret and a redeploy.

## Bounds and cost

- Ciphertext: `MAILMANAGER_MAX_MESSAGE_BYTES`. Plaintext: `MAILMANAGER_PGP_MAX_DECRYPTED_BYTES` (default 25 MiB) for
  everything one call decrypts, enforced **while decompressing** — the library counts the decompressed stream chunk by
  chunk and stops at the cap before the output is buffered, so a compression bomb (64 MiB of data compressed to under
  100 KiB) stops at the cap (`too_large`) with a few MiB of memory (`tests/pgp/service.test.ts`). At most 20 encrypted
  parts per message.
- Wall clock: `MAILMANAGER_IMAP_OP_TIMEOUT_MS` and the request's own abort → `timeout`. The timeout ends the call; a
  decryption already running finishes its CPU work in the background (bounded by the plaintext cap).
- Measured cost of one decryption of a 20 KB message (one laptop-class machine, OpenPGP.js 6.3): ECC curve25519 about 18 ms on
  the first call (parse + unlock + decrypt) and 13 ms after (parsed key cached, still locked); RSA 3072 about 16 ms /
  13 ms. Most of it is unlocking the key (the passphrase's S2K), done once per decryption on purpose.

## Logs

Never logged: key material, passphrases, plaintext, key ids, fingerprints, the library's error text. Logged: the
account id, the kind, counts, codes and milliseconds (`message decrypted`, `decryption failed`, `decryption refused`).
