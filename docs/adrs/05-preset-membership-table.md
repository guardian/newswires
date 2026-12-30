# ADR 05: Precomputed preset membership table

## Status

Proposed. Would supersede the decision in
[ADR 04](./04-precomputation-of-presets.md).

## Context

See [How presets work](../presets.md) for a precise description of the current
implementation. In short: some inputs are derived at ingestion
(`category_codes`, `precomputed_categories`), and each preset is a Scala list of
rules (`SearchPresets.scala`) compiled into a large `WHERE` clause on every
request.

ADR 04 kept the logic at query time because it was "stateless": definition
changes apply retroactively, and can be tested against the whole corpus
immediately. We now want query-time preset filtering to be a simple join, while
keeping those two properties as far as possible, and prioritising:

1. **Readable definitions**, declarative where possible.
2. **Verifiable equivalence** between the old and new definitions.

Facts that shape the design:

- Membership is a pure function of one row, and rows are immutable after
  insert (apart from `precomputed_categories` recomputation).
- The corpus is bounded to ~14 days by `cleanup-lambda`, so recomputing every
  preset over the whole table is cheap.
- Text conditions rely on `websearch_to_tsquery('simple', …)` and Postgres's
  tokeniser, and exclusions rely on SQL `NULL` semantics (see
  [§2.2 of the presets doc](../presets.md#22-semantics-that-are-easy-to-get-wrong)).
  Neither is practical to reproduce exactly outside Postgres.

## Decision

### 1. Membership table, simple join at query time

```sql
CREATE TABLE wire_entry_preset (
    wire_entry_id BIGINT NOT NULL REFERENCES fingerpost_wire_entry (id) ON DELETE CASCADE,
    preset_id     TEXT   NOT NULL,
    PRIMARY KEY (preset_id, wire_entry_id)
);
CREATE INDEX wire_entry_preset_wire_entry_id_idx ON wire_entry_preset (wire_entry_id);
```

The Scala query replaces the preset clauses with:

```sql
JOIN wire_entry_preset wp ON wp.wire_entry_id = fm.id AND wp.preset_id = ?
```

(or the equivalent `EXISTS`). The primary key means at most one row per story
per preset, so the join doesn't duplicate results. If ordering by `ingested_at`
within a preset turns out to be the bottleneck, `ingested_at` can be
denormalised into this table with an index on `(preset_id, ingested_at DESC)`.

Every preset id, including composites like `world-plus-uk` and `sport-other`,
gets its own membership rows, so the query never needs to union or subtract
presets.

Unchanged at query time: user filters, date ranges, cursors, the
`UNAUTHED_EMAIL_FEED` exclusion unless `preset=dot-copy`, the Gu-supplier
feature switch, and "unknown preset id ⇒ no preset filter" (a join on an
unknown id would otherwise return nothing).

### 2. Declarative definitions, one source of truth, in TypeScript

Definitions move to `shared/src/presets/` as plain data, because both writers
(`ingestion-lambda`, `recomputation-lambda`) are TypeScript. The Scala app only
needs preset ids. A rule is a conjunction of conditions on one supplier; a
preset is a union of rules and/or other presets, minus an optional union of
excluded presets:

```ts
export const soccer = preset('soccer', [
	{ supplier: 'REUTERS', categoryCodes: { any: Soccer.REUTERS }, bodyText: '-(OPTA)' },
	{ supplier: 'PA', categoryCodes: { any: Soccer.PA }, slug: '-RUGBYU -RUGBY', hasDataFormatting: false },
	{ supplier: 'AFP', categoryCodes: { any: Sport.AFP }, slug: 'fbl', headline: '-result -results -scorers -table' },
	{ supplier: 'AAP', categoryCodes: { any: Soccer.AAP } },
	{ supplier: 'AP', categoryCodes: { any: Sport.AP }, slug: 'AP SOC -Glance', keywords: { any: ['Soccer'] } },
]);

export const worldPlusUk = preset('world-plus-uk', { include: [allWorld, allUk] });
export const sportOther = preset('sport-other', { include: [allSport], exclude: [soccer, soccerScores /* … */] });
```

Condition vocabulary (mirrors today's `FilterParams` exactly):
`categoryCodes: { any | all }`, `categoryCodesExcl`, `keywords: { any }`,
`keywordsExcl`, `hasDataFormatting`, `headline` / `bodyText` / `slug` (websearch
syntax), and `anyOf: [...]` for the one OR-combined text condition (PA
`olympics`). Code lists (`Sport.AP`, `Soccer.REUTERS`, …) move from
`Categories.scala` into `shared/src/categories.ts`, removing the duplicate copy.

A small **compiler** turns a definition into a SQL boolean expression over one
`fingerpost_wire_entry` row, using exactly the operators in
[§2.1 of the presets doc](../presets.md#21-rule-conditions--sql). Membership is
always evaluated **in Postgres**, so tokenisation and `NULL` behaviour are
identical by construction.

### 3. Write path

- **Ingestion**: in the same transaction as the `INSERT` (only when a new row
  was created), run one statement:

  ```sql
  INSERT INTO wire_entry_preset (wire_entry_id, preset_id)
  SELECT fm.id, p.id
  FROM fingerpost_wire_entry fm
  CROSS JOIN LATERAL (VALUES ('soccer', <compiled predicate>), …) AS p(id, matches)
  WHERE fm.id = $1 AND p.matches;
  ```

  Doing this in the same transaction matters: if a story became visible before
  its membership rows, a client polling a preset with an "after timestamp"
  cursor could skip it permanently (see
  [ADR 03](./03-post-ingestion-enhancement.md)). An `AFTER INSERT` trigger
  would also give atomicity for every write path, but would put the definitions
  into DDL. We prefer the transaction.
- **Recompute** (extends `recomputation-lambda`): for each preset whose
  definition changed, in one transaction,
  `DELETE FROM wire_entry_preset WHERE preset_id = $id` then
  `INSERT … SELECT id, $id FROM fingerpost_wire_entry WHERE <predicate>`. This
  is idempotent and, with 14 days of data, fast. A `preset_definition` table
  (`preset_id`, `definition_hash`, `computed_at`) records what has been
  applied. Recompute runs after the ingestion lambda deploy completes, so old
  lambda instances can't write stale membership afterwards.

This keeps ADR 04's benefits. Definition fixes still apply retroactively,
within minutes of deploy, and any candidate definition can still be tested
across the whole corpus by running its compiled SQL ad hoc (see §4).

## Verification strategy

Equivalence is checked in layers, from strongest to most realistic.

**A. Structural equivalence (proof for all possible rows).** Add
`SearchPresets.all: Map[String, SearchPreset]` and a Scala test or `runMain`
that dumps, for every preset id, the SQL and parameters produced by
`presetsBuilder` (positive and negated) to a committed golden file. The first TS
port is a mechanical 1:1 translation, ideally generated from that dump. A test
asserts that the TS compiler's output for each preset equals the golden SQL
after normalising whitespace and inlining parameters (the compiler emits clauses
in the same order as `filtersBuilder`). If the SQL is identical, the semantics
are identical for every row, including `NULL` and tokenisation quirks.

**B. Behavioural fixtures (fast, in CI).** A fixture set of rows covering the
edge cases in [§2.2](../presets.md#22-semantics-that-are-easy-to-get-wrong):
`NULL` arrays, missing or JSON-`null` keywords, `"dataformat": null`,
hyphenated slugs, `/RESULTS` tokens, and precedence cases. Evaluate both golden
and compiled predicates in Postgres (PGlite in unit tests, or
`docker-compose.test.yml`) and assert the same membership. These fixtures also
document intent and protect later readability refactors.

**C. Corpus diff (real data).** A script run read-only against CODE and PROD
via the RDS tunnel. For every preset it reports `|old \ new|` and
`|new \ old|` with sample ids, where `old` is the golden Scala SQL and `new` is
either the compiled predicate or, after rollout, the `wire_entry_preset` rows.
Both must be zero. Because the corpus is all wires from the last 14 days, this
covers real-world variety. The same script is the preview tool for future
definition changes.

**D. Shadow mode in production.** Write membership at ingestion while reads
still use the old SQL. Behind a feature switch, the app runs the old and new
preset query for real requests and logs any difference in result ids, and/or
a scheduled job runs (C) over the last N hours and alarms on mismatches. Run it
for at least 14 days, so that every row in the table was written by the new
code.

Readability refactors after the 1:1 port (factoring shared conditions, naming
code lists, replacing `precomputed_categories` with direct `categoryCodes`
conditions) each have to pass B and C. Inlining `precomputed_categories` is
only equivalent if the stored values equal `computePresetCategories(category_codes)`
for every row and `category_codes` is never `NULL`. Phase 0 checks this.

## Plan

**Phase 0: Pin down current behaviour (no production change).**

1. Add `SearchPresets.all` and the golden SQL dump (A). Commit the golden file
   so any change to Scala presets shows up in review.
2. Run data-invariant checks on CODE and PROD:
   ```sql
   SELECT
     count(*) FILTER (WHERE category_codes IS NULL)                 AS null_category_codes,
     count(*) FILTER (WHERE precomputed_categories IS NULL)         AS null_precomputed,
     count(*) FILTER (WHERE content->'keywords' IS NULL)            AS missing_keywords,
     count(*) FILTER (WHERE jsonb_typeof(content->'keywords') <> 'array') AS non_array_keywords,
     count(*) FILTER (WHERE content->'dataformat' = 'null'::jsonb)  AS json_null_dataformat
   FROM fingerpost_wire_entry;
   ```
   and a staleness check comparing stored `precomputed_categories` with
   `computePresetCategories(category_codes)` (a dry-run mode for
   `recomputation-lambda`).
3. Re-confirm the tokenisation findings in §2.2 on the production Postgres
   version.

**Phase 1: Declarative definitions and compiler (no production change).**

1. Add the DSL, the compiler, and a mechanical 1:1 port in `shared/src/presets/`.
2. Add tests A and B. Write script C and run it against CODE and PROD.
3. Optionally add a test that every id in `newswires/client/src/presets.ts`
   exists in the definitions, or derive the client list from them.

**Phase 2: Schema and write path (shadow).**

1. Migration: `wire_entry_preset` (+ `preset_definition`).
2. Ingestion writes membership in the insert transaction. Measure the added
   latency, which should be small: one statement, one row by primary key,
   tsvectors already generated.
3. Add the recompute mode to `recomputation-lambda` and backfill all presets.
4. Turn on shadow comparison (D) for at least 14 days.

**Phase 3: Cut over reads.**

1. Behind a feature switch, the Scala query uses the join instead of
   `presetsBuilder`. Keep the old path for instant rollback.
2. Compare latency, especially initial page loads, which motivated ADR 04.

**Phase 4: Clean up, and only then improve.**

1. Remove `SearchPresets.scala`, `CategoryCodes`/`Categories.scala`, the
   preset-related `FilterParams` fields and their SQL builders. Once its last
   uses are inlined, also remove `precomputed_categories` and its recomputation.
2. Wire recompute into deployment for definitions whose hash changed.
3. Readability refactors (B and C must pass). Behaviour fixes for the quirks
   listed in the presets doc (e.g. `basketball-scores` missing from
   `sport-other`, AP `cricket-scores` matching "Runs"/"Figures" in any sport,
   `NULL` exclusions) are made **as separate, intentional changes**, each
   previewed with script C, never mixed into the equivalence work. See
   [Options for revisiting text matching](#options-for-revisiting-text-matching).
4. Mark ADR 04 as superseded and update the presets doc.

## Options for revisiting text matching

The plan above preserves today's text-matching behaviour exactly, quirks
included. Once membership is precomputed, query-time indexes no longer
constrain how text is matched, because each condition runs against one row at
ingestion, or in a full scan of ~14 days of rows during a recompute. So we can
choose semantics for readability and predictability instead. There are two
separate problems, which need separate fixes:

1. **Expression structure.** Conditions are written as `websearch_to_tsquery`
   strings, where `AND` binds tighter than `OR` and parentheses are ignored.
   This causes the precedence surprises (e.g. AP `cricket-scores`). Changing
   how individual terms are matched doesn't fix it.
2. **Matching primitive.** How a single term such as `BC-SOC` is compared with
   the text. This causes the tokenisation surprises (hyphenated compounds,
   `/RESULTS`).

### Expression structure: replace query strings with explicit `all` / `any` / `none`

```ts
// today: '"AP-CRI" Glance OR Figures OR Runs'  ==  (AP-CRI & Glance) | Figures | Runs
slug: { all: ['AP-CRI'], any: ['Glance', 'Figures', 'Runs'] }

// today: '"RUGBY UNION" OR RUGBYU -SOCCER Summaries'  ==  "RUGBY UNION" | (RUGBYU & !SOCCER & Summaries)
slug: { any: ['RUGBY UNION', 'RUGBYU'], all: ['Summaries'], none: ['SOCCER'] }
```

A term matches if it is present in the field. `all` requires every term, `any`
at least one, and `none` excludes. The conditions on one rule are ANDed. A
rule-level `anyOf` covers the one OR across fields (PA `olympics`: slug or
headline). Every current condition can be expressed this way.

This can be done **without changing behaviour**: compile each term with
`websearch_to_tsquery` and combine the terms with the tsquery operators `&&`,
`||` and `!!`. Where the restructured form reproduces today's precedence, the
result is provably the same (verification layers A and C). Where we
deliberately "fix" precedence (both examples above), the change shows up as an
intentional, reviewable diff. Some current strings have ambiguous intent, e.g.
AP `all-sport-stories` ends with `… -Prep OR (AP Sports Glance)`. These need
an editorial decision rather than a mechanical translation.

### Matching primitive: options

Comparison of a single term against a field, on illustrative inputs (checked
in Postgres; these are representative shapes, not corpus samples):

| Term | Text | Today (tsquery) | Substring | Whole word |
| --- | --- | --- | --- | --- |
| `BC-SOC` | `BC-SOC-ENG-Results` | ✗ | ✓ | ✓ |
| `AP-BKN` | `AP-BKN-Celtics` | ✗ | ✓ | ✓ |
| `/RESULTS` | `NBA/RESULTS-EAST` | ✗ | ✓ | ✓ |
| `RUGBY UNION` | `RUGBY-UNION Wales` | ✓ | ✗ | ✓ |
| `CAR` (AP motor sport) | `BBN--Cardinals-Cubs` | ✗ | **✓** | ✗ |
| `Oly` (AFP olympics) | `fbl-gre-olympiacos` | ✗ | **✓** | ✗ |
| `table` (AFP soccer tables) | `Arsenal secure comfortable win` | ✗ | **✓** | ✗ |
| `OLY-` | `HOLY-SEE` | ✗ | **✓** | ✗ |
| `RUGBY` | `RUGBYU Wales` | ✗ | ✓ | ✗ |
| `result` | `Premier League results` | ✗ | ✓ | ✗ |
| `(OPTA)` | `according to Opta data` | ✓ | ✗ | ✗ |

**Option 1: keep tsquery tokens.** No behaviour change, and it works with the
structure change above. Downsides: the tokeniser rules (compound tokens,
`file`-type tokens such as `/results`) are hard to explain, and terms can only
be evaluated in Postgres.

**Option 2: case-insensitive substring** (`position(lower(term) in
lower(field)) > 0` / `.toLowerCase().includes()`). It's the simplest rule to
explain and fixes the hyphen and `/RESULTS` cases. But many presets use short
agency codes (`CAR`, `ATH`, `BOX`, `TEN`, `SOC`, `CYC`, `Oly`, `BC`, `AP`) and
common words (`table`, `auto`, `racing`), and those would match inside
unrelated words. That causes false positives, e.g. baseball stories in motor
sport, Olympiacos in Olympics, "comfortable" in soccer tables. Exclusions
(`none`) get the opposite problem: `-BC` would drop any slug containing "abc"
or "nbc". It also breaks multi-word terms when the separator differs
(`RUGBY UNION` vs `RUGBY-UNION`).

**Option 3: whole-word match (recommended).** Definition: *case-insensitive;
the term must not be glued to another letter or digit at either end; a space
in the term matches any run of non-alphanumeric characters.* Boundaries only
apply at ends of the term that are themselves alphanumeric, so `/RESULTS`,
`OLY-` and `(OPTA)` work naturally. This fixes every tokenisation surprise in
the [presets doc](../presets.md#22-semantics-that-are-easy-to-get-wrong)
without Option 2's false positives. Plural forms aren't matched, so `result`
and `results` stay listed explicitly, as they are today, which keeps the
definition explicit. "Alphanumeric" is defined as ASCII `[a-z0-9]`, so the
regex compiles identically for Postgres (`~`) and JavaScript (checked on all
the examples above). If a genuine stem or substring case turns up, an explicit
`{ contains: '…' }` escape hatch covers it.

**Option 4: parse slugs into parts at ingestion.** Store e.g.
`slug_parts text[]` (split on non-alphanumerics) and match like category codes
(`slug_parts && '{fbl}'`). Very declarative, but it loses ordering and
punctuation information that several rules rely on (`BC-SOC` vs `SOC`,
`/RESULTS`, `AP-CRI`). We would effectively need Option 3 for multi-part terms
anyway, and slug formats differ by agency and aren't documented.

Points that apply to any non-tsquery option:

- `body_text` is stored as HTML. The tsvector parser ignores tags; a substring
  or regex wouldn't, so `table` could match `<table>`. Match against
  tag-stripped text, or limit body-text conditions to the existing
  `(OPTA)`/`Gracenote` markers.
- `(OPTA)` changes meaning: today it is the token `opta`, so any Reuters story
  mentioning "Opta" counts as a data story. As a literal it only matches the
  bracketed marker. This is probably the intent, but it should be confirmed
  against real data.
- The user-facing slug search (`BaseRequestParams`) still uses
  `slug_text_tsv_simple`, so that column stays. `headline_tsv_simple` and
  `body_text_tsv_simple` appear to be used only by presets and could be dropped
  afterwards.

### Where membership is computed

With Option 3 and explicit structure, every condition has identical semantics
in SQL and TypeScript. That opens up evaluating presets as a pure TypeScript
function `presetsFor(story): PresetId[]`:

- unit tests become plain fixture objects, with no database;
- we could build a "why is this story (not) in this preset?" explainer for
  developers or users;
- ingestion writes the computed ids in its existing transaction, and recompute
  iterates over rows in batches.

The `NULL` behaviour in §2.2 has to be made explicit in that case, e.g.
`category_codes NOT NULL DEFAULT '{}'` and keywords defaulting to `[]`.
Compiling to SQL stays available, and the corpus diff (layer C) can compare
the two.

### Verifying deliberate changes

Changes here aren't meant to preserve behaviour, so the goal is to make every
difference visible and reviewable:

1. **Per-term disagreement report.** For each distinct `(field, term)` used in
   any preset (97 today), count the corpus rows where the old and new primitive
   disagree, with sample slugs/headlines. Terms with zero disagreement switch
   with no observable change; the rest get reviewed individually.
2. **Per-preset diff.** Layer C, reporting stories that enter or leave each
   preset (headline, slug, supplier), for editorial sign-off.
3. **Fixtures.** Add fixtures for each resolved quirk (the table above is a
   starting point), so the new semantics are pinned.

### Sequencing

Each step is separately verifiable, and only steps 2 and 3 change behaviour:

1. Equivalence port (Phases 0–3 above).
2. Restructure into `all`/`any`/`none` while still compiling to tsquery.
   Behaviour-preserving, except for precedence fixes, which are listed and
   approved explicitly.
3. Switch the primitive to whole-word matching, guided by the disagreement
   report. This can be done term by term if needed (`{ token: '…' }` vs the
   default).
4. Optionally move evaluation to TypeScript, then drop the unused tsvector
   columns.

## Consequences

- Query-time preset filtering becomes a primary-key join. It becomes possible
  to combine presets in a query (e.g. "sport but not cricket").
- Preset definitions live in one place, as data, with tests that pin both the
  generated SQL and behaviour on edge-case fixtures.
- New state to manage: membership can drift from definitions if a recompute is
  missed. Mitigations: definition hashes, idempotent recompute after deploy, and
  the corpus-diff job kept as a periodic check.
- Ingestion does slightly more work inside its transaction.
- Definition changes take effect on deploy + recompute (minutes), rather than
  instantly on deploy.
