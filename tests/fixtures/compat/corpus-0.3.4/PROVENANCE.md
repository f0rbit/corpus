# corpus 0.3.4 schema fixtures — provenance

Vendored **verbatim** (no hand-edits) from the published npm package `@f0rbit/corpus@0.3.4` — the
version chamber's production D1 tables were created against. Version-fixture SSOT principle: 0.3.4's
published package is the authority on 0.3.4's shape, so its compiled `dist` schema modules are
extracted as-is rather than hand-transcribed (no hand-written SQL, no transcription drift).

## Fetch

```
npm pack @f0rbit/corpus@0.3.4
```

- Package: `@f0rbit/corpus@0.3.4`
- Tarball: `f0rbit-corpus-0.3.4.tgz`
- Registry integrity (SRI, sha512, from `npm pack --json`):
  `sha512-kqm/bGKkyHnaT4wmfTfXe+qB4AS6eNwkV4x3X32C5GbG0Lcd5Jf31Xl4wJAclD8uBr6ABFODikPOBhVX+SnLEQ==`
- Local re-verification (`shasum -a 512 f0rbit-corpus-0.3.4.tgz`):
  `92a9bf6c62a4c879da4f8c267d37d77bea81e004ba78dc24578c775f7d82e466c6d0b71de497f7d57978c0901c943f2e06be800453838a43ce061557f929cb11`
- npm registry shasum (sha1, `npm pack` notice output): `3d99e10c1d3289e612b05269631eb6657df03094`

## Vendored files

| Fixture file                    | Source in tarball                     | What it is                       |
| -------------------------------- | -------------------------------------- | --------------------------------- |
| `schema.js` / `schema.d.ts`             | `dist/schema.js` / `dist/schema.d.ts`             | `corpus_snapshots` Drizzle table  |
| `observations/schema.js` / `observations/schema.d.ts` | `dist/observations/schema.js` / `dist/observations/schema.d.ts` | `corpus_observations` Drizzle table |

Both modules import only from `drizzle-orm/sqlite-core` (an external dependency already installed in
this repo, itself pinned to the same `^0.44.7` range in 0.3.4 and 0.8.0) — no other module from
0.3.4's own graph is needed, so nothing else was vendored ("minimal imports").

Files are byte-identical to the tarball contents (verified with `diff` at vendoring time) — never
hand-edit them. See `tests/integration/compat-0-3-4.test.ts` for how these drive the schema/row-shape
compatibility gate against corpus 0.8.0 (`.plans/corpus-cli.html` task 7.1).
