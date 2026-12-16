# MailManager logo proposal

**Direction "One door"** is the chosen design. The final logo files are one folder up (`docs/logo/`, see its
README) and are built by `scripts/build-logo.ts`. This folder keeps the proposal as drawn: `1-one-door/` (mark,
dark mark, light and dark lockups).

**One door** (indigo `#4b3fc4`): three mailbox strands merge into one arrow leaving the tile, meaning several
shared mailboxes behind one API. The final set adds a small-size variant of the mark for 16 to 32 px.

## Design rules

- **Mark = one flat shape on a 32-unit grid**: a rounded tile `x=2 y=2 28×28 rx=5`, so 2 units of padding all
  round, filled with the accent colour, with a white glyph in strokes `3.4` wide, round caps and round joins. No
  gradients. Secondary strokes use a light tint of the accent. A tile holds up at 16 px.
- **Wordmark set in Montserrat and converted to outlines** (Bold + Medium, generated from the vendored OFL font by
  `scripts/build-logo.ts`), so the SVGs need no font and render the same on every machine. Mixed case, no extra
  letter spacing.
- **The name is split in two tones**: "Mail" Bold in the main text colour, "Manager" Medium in a quieter grey,
  written as one word with no space.
- **Lockup geometry**: 96 units high, the mark 64 high at 16 padding, an 18-unit gap, the wordmark at 36 px with
  its cap height (0.7 em) centred on the mark, and 16 padding at the right.
- **Palette**: one saturated accent, used for the mark only. The wordmark uses neutral greys: `#3a3f44` /
  `#6b7178` on light, `#f2f4f7` / `#9aa3ad` on dark. `mark-dark.svg` uses a lighter tile so it stands off
  `#0d1117`, and the glyph stays white.
- **Files:** a square `viewBox="0 0 32 32"` mark; a horizontal logo with its viewBox sized to the text; a
  `<title>` and `role="img"` / `aria-label`. No raster images, scripts, links or fonts.

## How these were made

The marks are hand-written SVG. The wordmark outlines are produced by reading the TrueType outlines of
Montserrat Bold / Medium directly. The generator, `scripts/build-logo.ts`, reads the fonts from
`docs/logo/fonts/` (vendored, with OFL.txt).
