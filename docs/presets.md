# How presets work (current implementation)

This document describes exactly how a wire story ends up in a given preset
(e.g. "World", "Soccer scores") as of this writing. It is the reference for
[ADR 05](./adrs/05-preset-membership-table.md), which proposes replacing the
query-time logic with a precomputed membership table.

Preset membership is decided in two stages:

1. **At ingestion** (TypeScript, `ingestion-lambda` + `shared`), we derive and
   store the columns the presets depend on.
2. **At query time** (Scala, `newswires` app), the preset is translated into a
   SQL `WHERE` clause over those stored columns.

Membership is a pure function of a single row: no preset depends on other rows,
the current time, or the requesting user. Rows are effectively immutable after
insert (`ON CONFLICT (external_id) DO NOTHING`), except that the
`recomputation-lambda` can rewrite `precomputed_categories`. The
`cleanup-lambda` deletes rows with `ingested_at` older than 14 days, so the
whole corpus is at most ~14 days of wires.

## 1. Ingestion: the inputs presets depend on

`ingestion-lambda/src/processContentObject.ts` (`processFingerpostJsonContent`)
and `ingestion-lambda/src/db.ts` (`putItemToDb`) write these columns of
`fingerpost_wire_entry`:

| Column | How it's derived | Used by presets via |
| --- | --- | --- |
| `supplier` | `lookupSupplier(content['source-feed'])` in `ingestion-lambda/src/suppliers.ts`: `PA`/`PA_*`/`PA *` → `PA`; lookup table for `REUTERS`, `AP` (many AP feed names), `AAP`, `AFP`, `MINOR_AGENCIES` (`COMET`, `WIREFAST`), `GUREUTERS`, `GUAP`; otherwise `Unknown`. Email feed items are `UNAUTHED_EMAIL_FEED` (`processEmailContent.ts`). | every rule (`upper(supplier) IN (...)`) |
| `category_codes` | `processCategoryCodes` in `processContentObject.ts`, per supplier (see below). Always written as an array. | `&&` (any) / `@>` (all) / `NOT (... && ...)` |
| `precomputed_categories` | `computePresetCategories(category_codes)` in `shared/src/precomputeCategories.ts` (see §1.2). | `&&` / `NOT (... && ...)` |
| `content` (JSONB) | Parsed Fingerpost JSON. `keywords` is normalised to an array by `processKeywords`. | `content->'keywords' ?\| array[...]`, `content->'dataformat' IS [NOT] NULL` |
| `headline_tsv_simple`, `body_text_tsv_simple`, `slug_text_tsv_simple` | Postgres generated columns: `to_tsvector('simple', lower(coalesce(content->>'<field>', '')))` (migrations V14, V15, V19). | `websearch_to_tsquery('simple', lower(q)) @@ <column>` |

### 1.1 Category codes

`processCategoryCodes` builds `category_codes` from the supplier's subject /
destination codes plus some inferred codes:

- All suppliers: `HIGH_PRIORITY` if `priority === '1'`; `gu:obits` if the text
  matches an obituary phrase.
- All except PA: `experimentalCountryCode:XX`, `experimentalRegionName:…` etc.
  inferred from country names in headline/abstract/body.
- `REUTERS`: raw subject codes (e.g. `N2:SOCC`, `MCC:OEC`, `subj:…`), supported
  destinations as `REUTERS:<dest>`, `REUTERS:WORLD` when a world destination
  (`RWS`/`RWSA`) is combined with a world topic code, and remapped country codes.
- `AP`: `iptccat:` → `apCat:` (e.g. `apCat:s` = sport).
- `AAP`: media topics plus legacy `subj:NNNNNNNN` codes.
- `AFP`: `iptccat:` → `afpCat:`; `guCat:PressRelease` when the headline contains
  "press release from business wire".
- `PA`: `iptccat:` → `paCat:`, plus `paCat:<mediaCatCodes>`, plus other codes.
- `MINOR_AGENCIES`: subject codes plus `N2:GB` (and UK geo codes) if NLP finds a
  UK place name in the text.

### 1.2 Precomputed categories

`computePresetCategories` adds a label for each condition that holds, using the
lists in `shared/src/categories.ts`:

| Label | Condition on `category_codes` |
| --- | --- |
| `all-sports` | intersects `AllSports` |
| `no-soccer` | intersects `AllSports` **and** does not intersect `Soccer` |
| `sports-related-topic-codes` | intersects `sportsRelatedTopicCodes` |
| `sports-related-news-codes` | intersects `sportsRelatedNewsCodes` |
| `business-related-topic-codes` | intersects `businessRelatedTopicCodes` |
| `business-related-news-codes` | intersects `businessRelatedNewsCodes` |
| `other-topic-codes` | intersects `otherTopicCodes` |

Stored values are only as fresh as the code at the time of ingestion or of the
last `recomputation-lambda` run. The same lists are duplicated in Scala
(`newswires/app/conf/Categories.scala`) for use in query-time rules; at the time
of writing the two copies contain the same codes.

## 2. Query time: from `?preset=<id>` to SQL

1. The client sends `GET /api/search?preset=<id>&…` (ids are listed in
   `newswires/client/src/presets.ts`; `all-presets` is the "no preset" option).
2. `QueryController.query` calls `SearchPresets.get(id)`
   (`newswires/app/conf/SearchPresets.scala`). Unknown ids (including
   `all-presets`) return `None`, meaning **no preset filter at all**.
3. A `SearchPreset` is two lists of `FilterParams` ("rules"): `searchParams`
   (included) and `negatedSearchParams` (excluded). Each rule is built with
   `SearchPreset.apply(supplier, …)`, so **every rule is scoped to exactly one
   supplier**.
4. `FingerpostWireEntry.buildWhereClause` combines:

   ```
   WHERE <date range>
     AND <user's own filters>
     AND ( rule_1 OR rule_2 OR … )               -- searchParams
     AND NOT ( neg_rule_1 OR neg_rule_2 OR … )  -- negatedSearchParams
     AND <pagination cursor>
   ```

   Each rule is the `AND` of its non-empty conditions (`filtersBuilder`).

### 2.1 Rule conditions → SQL

| `SearchPreset` field | SQL emitted (alias `fm`) |
| --- | --- |
| `supplier` | `upper(fm.supplier) IN (upper(?))` |
| `categoryCodes = CategoryCodesCondition(codes, SOME)` | `fm.category_codes && ?` |
| `categoryCodes = CategoryCodesCondition(codes, ALL)` | `fm.category_codes @> ?` |
| `categoryCodesExcl` | `NOT (fm.category_codes && ?)` |
| `keyword` / `keywords` | `(fm.content -> 'keywords') ?\| ?` (any of) |
| `keywordExcl` | `NOT ((fm.content -> 'keywords') ?\| ?)` |
| `preComputedCategories` | `fm.precomputed_categories && ?` |
| `preComputedCategoriesExcl` | `NOT (fm.precomputed_categories && ?)` |
| `hasDataFormatting = Some(true/false)` | `(fm.content->'dataformat') IS NOT NULL` / `IS NULL` |
| `searchTerms = SingleTerm(SingleField(q, field))` | `websearch_to_tsquery('simple', lower(?)) @@ fm.<field>_tsv_simple` |
| `searchTerms = ComboTerm(terms, AND/OR)` | the above for each term, joined with `AND`/`OR` |

Notes:

- The `variant=not_exists` request parameter does **not** affect preset (or
  user-filter) SQL: `query()` doesn't pass it to `buildWhereClause`, so
  exclusions are always plain `NOT (…)`.
- Separately from presets, `SearchParams.computeSupplierExcl` always excludes
  `UNAUTHED_EMAIL_FEED` unless the preset is `dot-copy`, and excludes
  `GuReuters`/`GuAP` unless the `ShowGuSuppliers` feature switch is on. This is
  part of the user filter, not the preset clause.

### 2.2 Semantics that are easy to get wrong

These were confirmed against PostgreSQL (PGlite 0.6 / PG 19, and should be
re-confirmed on the production version). Any replacement must reproduce them,
or deliberately change them.

**Three-valued logic in exclusions.** `NOT (NULL && …)` and
`NOT (NULL ?| …)` are `NULL`, which `WHERE` treats as false. So:

- a row with `category_codes IS NULL` fails **every** `categoryCodesExcl`;
- a row with `precomputed_categories IS NULL` fails every
  `preComputedCategoriesExcl` (e.g. is never in `aap-world`);
- a row whose `content` has no `keywords` key fails every `keywordExcl`
  (`content->'keywords'` is SQL `NULL`). A JSON `null` value behaves differently
  (`'null'::jsonb ?| …` is `false`, so `NOT` is `true`).
- In `sport-other`, `NOT (r1 OR r2 …)` is `NULL` if no excluded rule is true but
  any is `NULL`, so the row is dropped.
- `hasDataFormatting = false` is `content->'dataformat' IS NULL`; a JSON
  `"dataformat": null` counts as *having* data formatting.

**`websearch_to_tsquery('simple', …)` parsing.**

- Space = `AND`, `OR` = `OR`, `-x` = `NOT x`, `"a b"` = phrase. `AND` binds
  tighter than `OR`: `"AP-CRI" Glance OR Figures OR Runs` is
  `(ap-cri & glance) | figures | runs`, so the AP `cricket-scores` rule matches
  any AP sport story whose slug contains "Runs" or "Figures" (e.g. a baseball
  slug `BBO--Yankees-Runs`).
- Parentheses are **not** grouping (contrary to the comment in
  `SearchTerm.scala`): `foo (bar OR baz)` is `(foo & bar) | baz`. The AP
  `all-sport-stories` rule `… -Prep OR (AP Sports Glance)` is
  `(all the negations) | (ap & sports & glance)`.
- Hyphenated words become a compound token plus parts: `BC-SOC` →
  `'bc-soc' <-> 'bc' <-> 'soc'`. A slug `BC-SOC-ENG-Results` produces the
  compound `'bc-soc-eng-results'`, so it does **not** match `"BC-SOC"`, whereas
  `BC-SOC--ENG-Results` does.
- `-"BC-"` is `NOT 'bc'`; `OLY-` is just `'oly'`.
- `/RESULTS` matches only the file-path-style token `'/results'`, not the word
  `results`. The slugs `BASKETBALL-NBA/RESULTS` and `BASKETBALL-NBA /RESULTS`
  produce that token. `BASKETBALL-NBA/ RESULTS` (a space after the slash),
  `NBA/RESULTS-EAST` and `BASKETBALL/NBA/RESULTS` (tokenised whole, as
  `nba/results-east` and `basketball/nba/results`) don't. So the Reuters
  `/RESULTS`, `/STANDINGS` and `/FIXTURES` conditions depend on the exact slug
  format.

Because of these, re-implementing text matching outside Postgres is risky.

## 3. Preset catalogue

Rule counts are per supplier; see `SearchPresets.scala` for each rule's
conditions. "∪" is a union of rule lists (OR).

| Preset id | Definition |
| --- | --- |
| `ap-world` | AP (1) |
| `reuters-world` | REUTERS (4) |
| `reuters-schedule` | REUTERS (1) |
| `aap-world` | AAP (1) |
| `afp-world` | AFP (1) |
| `minor-agencies-world` | MINOR_AGENCIES (1) |
| `all-world` | `ap-world` ∪ `reuters-world` ∪ `reuters-schedule` ∪ `aap-world` ∪ `afp-world` ∪ `minor-agencies-world` ∪ PA world (1, not exposed as its own preset) |
| `all-uk` | PA (1), MINOR_AGENCIES (1) |
| `uk-election` | PA (1) (hidden from the nav) |
| `all-us` | AP (2), REUTERS (3) |
| `world-plus-uk` | `all-world` ∪ `all-uk` |
| `all-business` | PA, REUTERS, AP, AAP (1 each) |
| `all-sport` | PA (exclusion-only rule), REUTERS/AP/AAP/AFP via precomputed `all-sports` |
| `all-sport-stories` | REUTERS, PA, AFP, AAP, AP |
| `soccer` | REUTERS, PA, AFP, AAP, AP |
| `soccer-scores` | REUTERS, PA (2), AFP, AP |
| `soccer-tables` | AFP, PA |
| `no-soccer` | REUTERS, PA, AFP, AAP, AP |
| `american-football` | REUTERS, PA, AAP, AFP, AP (2) |
| `australian-rules` | REUTERS, AAP |
| `baseball` | REUTERS, AFP, AP (2) |
| `basketball` | REUTERS, PA, AAP, AFP, AP |
| `basketball-scores` | REUTERS, PA, AP |
| `college-sports` | REUTERS, AP (2) |
| `cricket` | REUTERS, PA, AFP, AAP, AP |
| `cricket-scores` | REUTERS, PA (3), AP |
| `rugby-league` | REUTERS (2), PA (2), AFP, AAP, AP |
| `rugby-union` | REUTERS, PA (2), AFP, AAP, AP |
| `rugby-scores` | PA (3), AFP, REUTERS |
| `tennis` / `cycling` / `golf` / `boxing` / `horse-racing` / `athletics` | REUTERS, PA, AFP, AAP, AP |
| `tennis-scores` | REUTERS, PA, AFP, AP |
| `golf-scores` | REUTERS, PA, AP |
| `motor-sport` / `olympics` | REUTERS, PA, AFP, AAP, AP (2) |
| `ice-hockey` | REUTERS, PA, AFP, AP (2) |
| `all-data-formats` | PA with `dataformat` |
| `dot-copy` | all `UNAUTHED_EMAIL_FEED` items |
| `sport-other` | `all-sport` **minus** (`soccer` ∪ `soccer-scores` ∪ `soccer-tables` ∪ `american-football` ∪ `athletics` ∪ `australian-rules` ∪ `baseball` ∪ `basketball` ∪ `boxing` ∪ `college-sports` ∪ `cricket` ∪ `cricket-scores` ∪ `cycling` ∪ `golf` ∪ `golf-scores` ∪ `horse-racing` ∪ `ice-hockey` ∪ `motor-sport` ∪ `olympics` ∪ `rugby-league` ∪ `rugby-union` ∪ `rugby-scores` ∪ `tennis` ∪ `tennis-scores` ∪ `all-data-formats`) |

Observations (current behaviour, not necessarily intended):

- `basketball-scores` is not subtracted from `sport-other`.
- No preset includes `GUREUTERS`/`GUAP` (our own pollers) or `Unknown`.
- `CategoryCodes.World.AAP` is defined but unused.

## 4. Worked example

An AP story with slug `BC-SOC--ENG-Results`, `category_codes = {apCat:s}`,
`keywords = ["Soccer"]`:

- Precomputed at ingestion: `apCat:s` ∈ `AllSports` and ∉ `Soccer`, so
  `precomputed_categories = {all-sports, no-soccer}`.
- `all-sport`: AP rule needs `precomputed_categories && {all-sports}` → **in**.
- `soccer`: AP rule needs slug `AP SOC -Glance` = `ap & soc & !glance`; the slug
  has no `ap` token → **out** (no other AP soccer rule).
- `soccer-scores`: AP rule `"BC-SOC" OR SOC Glance` and `apCat:s` → **in**.
- `all-sport-stories`: AP rule excludes `-"BC-"` (`!bc`) → **out**.
- `no-soccer`: AP rule needs slug `-BC -SOC` and `keywordExcl = Soccer`; both
  fail → **out**.
- `sport-other`: in `all-sport` but also in `soccer-scores` → **out**.
