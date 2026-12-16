# MailManager logo

The mark is **"One door"**: on an indigo tile, mailbox strands merge into one arrow that leaves the tile, meaning
several shared mailboxes behind one API. The design rules (tile, wordmark, lockup, palette) are in
`proposals/README.md`.

Every file here is built by `npm run logo` (`scripts/build-logo.ts`, needs `rsvg-convert` from librsvg on the
PATH). Change a drawing or a colour in the script and run it again; do not edit the output by hand. Open
`preview.html` in this folder to see the whole set on light and dark.

| File | Use |
|------|-----|
| `mailmanager-mark.svg`, `mailmanager-mark-dark.svg` | the full mark, 48 px and up; the dark one has a lighter tile for dark backgrounds |
| `mailmanager-mark-small.svg`, `mailmanager-mark-small-dark.svg` | the mark for 16 to 32 px (favicons, the UI header) |
| `mailmanager-logo-light.svg` / `-dark.svg` (+ `.png`, `@2x.png`) | horizontal logo, 96 px high (the README header) |
| `mailmanager-logo-stacked-light.svg` / `-dark.svg` | mark above the name |
| `mailmanager-mark-{64,128,256,512}.png` | the full mark as PNG |
| `mailmanager-social-preview.svg` / `.png` | 1280 × 640 repository social preview |
| `mailmanager-favicon.svg`, `-favicon-32.png`, `-apple-touch-icon.png`, `-favicon.ico` | the icons; the web UI serves its own copies from `src/ui/public/` (written by the same script) |
| `fonts/` | Montserrat Bold and Medium with their licence (SIL OFL 1.1, `fonts/OFL.txt`), read by the script to outline the name |

**Small sizes.** At 16 px the full mark's three strands and their light tint fuse into one shape, so the small
mark has two strands instead of three, all white, a thicker stroke (4 instead of 3.4 units), a plain shaft between
the merge point and a larger arrow head, and its horizontal runs on whole pixels at 16 px.

**Colours.** Tile `#4b3fc4` (white on it 7.5:1; on white 7.5:1). On dark backgrounds use the dark variants, tile
`#6f66e6` (on `#0d1117` 4.3:1; white on it 4.5:1): the light tile on `#0d1117` is only 2.5:1. Text greys are
neutrals (`#3a3f44` / `#6b7178` on light, `#f2f4f7` / `#9aa3ad` on dark).

**GitHub social preview** (cannot be set through the API): Settings → General → Social preview → upload
`docs/logo/mailmanager-social-preview.png`.
