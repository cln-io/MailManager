# MailManager — notes for AI coding assistants

The project's rules, code layout and checks are in CONTRIBUTING.md; follow it exactly. The behaviour contract is
docs/SCOPE.md (`src/types.ts` wins over it; fix both in the same change). Before finishing a change run
`npm run verify`, `npm run build` and `npx tsx scripts/gen-env.ts --check`.
