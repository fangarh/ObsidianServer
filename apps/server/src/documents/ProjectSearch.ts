import { randomUUID } from "node:crypto";
import type { ProjectId } from "@project-memory/contracts/ids";
import type { DocumentKey, DocumentRevision } from "@project-memory/contracts/knowledge";
import type { PoolClient } from "pg";
import type { DocumentRepository } from "./DocumentRepository.ts";
import { MarkdownParser } from "./MarkdownParser.ts";

export const MAX_SEARCH_QUERY_LENGTH = 200;
const PROJECTION_VERSION = 2;
const MAX_TEXT_EXCERPT_LENGTH = 320;

type Backlink = { key: DocumentKey; kind: DocumentRevision["kind"]; revisionId: DocumentRevision["id"]; title: string };
type SearchHit = Backlink & { snippet: string; match: "text" | "identifier" };
type SearchRow = Backlink & { identifier: boolean; total: number; excerpt: string; prose: string | null; display: string | null };
type DocumentAddress = { projectId: ProjectId; key: DocumentKey };
type OffsetShift = { end: number; shift: number };
type Headline = { text: string; firstMatch: number };

const token = /[\p{L}\p{M}\p{N}_$]+(?:(?:\.|::)[\p{L}\p{M}\p{N}_$]+)*/gu;
const codeShape = /[a-z][A-Z]|^[A-Z][A-Z0-9]+[A-Z][a-z]|[_.:$]|^[A-Z][A-Z0-9]+$/u;
const wholeIdentifier = new RegExp(`^(?:${token.source})$`, "u");
const whitespace = /[\u0000\s]+/gu;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function identifierExcerpt(text: string, query: string): string {
  for (const match of text.matchAll(token)) {
    if (match[0] !== query) continue;
    const start = Math.max(0, match.index - 90);
    const end = match.index + query.length + 90;
    return `${start ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`.toWellFormed();
  }
  return query;
}

function hideIdentifiers(text: string, hide: (word: string, offset: number) => string): string {
  return text.replace(token, (word, offset: number) => codeShape.test(word) ? hide(word, offset) : word);
}

function trackOffset(shifts: OffsetShift[], end: number, difference: number): void {
  if (!difference) return;
  const shift = (shifts.at(-1)?.shift ?? 0) + difference;
  shifts.push({ end: end - shift, shift });
}

function originalOffset(offset: number, shifts: OffsetShift[]): number {
  let original = offset;
  for (const { end, shift } of shifts) {
    if (offset < end) break;
    original = offset + shift;
  }
  return original;
}

function limitTextExcerpt(before: string, after: string): string {
  // Keep the first matched word in view even if restoring inline code expands its context.
  let context = before.trimStart().replace(whitespace, " ");
  if (context.length > 200) {
    const points = Array.from(context);
    if (points.length > 200) {
      const start = context.length - points.slice(-120).join("").length;
      const cluster = graphemes.segment(context).containing(start);
      context = context.slice(cluster && cluster.index < start ? cluster.index + cluster.segment.length : start);
    }
  }
  const excerpt = (context + after.replace(whitespace, " ")).trim().toWellFormed();
  if (excerpt.length <= MAX_TEXT_EXCERPT_LENGTH) return excerpt;

  let points = 0;
  for (const { index, segment } of graphemes.segment(excerpt)) {
    for (const _ of segment) {
      if (++points > MAX_TEXT_EXCERPT_LENGTH) return excerpt.slice(0, index).trimEnd();
    }
  }
  return excerpt;
}

function readHeadline(marked: string, marker: string): Headline {
  return { text: marked.replaceAll(marker, ""), firstMatch: Math.max(0, marked.indexOf(marker)) };
}

function plainExcerpt({ text, firstMatch }: Headline): string {
  return limitTextExcerpt(text.slice(0, firstMatch), text.slice(firstMatch));
}

function restoreWindow(headline: Headline, prose: string, visible: string, toVisible: (offset: number) => number) {
  const start = headline.text ? prose.indexOf(headline.text) : -1;
  if (start < 0) return;
  const match = toVisible(start + headline.firstMatch);
  return limitTextExcerpt(visible.slice(toVisible(start), match), visible.slice(match, toVisible(start + headline.text.length)));
}

function hideNamesForExcerpt(text: string, shifts: OffsetShift[]): string {
  return hideIdentifiers(text, (name, offset) => {
    trackOffset(shifts, offset + name.length, name.length - 1);
    return " ";
  });
}

function projectionExcerpt(headline: Headline, prose: string, display: string) {
  const nameShifts: OffsetShift[] = [];
  // Use the display projection directly only when masking names reconstructs the exact searchable text.
  if (hideNamesForExcerpt(display, nameShifts) !== prose) return;
  return restoreWindow(headline, prose, display, (offset) => originalOffset(offset, nameShifts));
}

function sourceExcerpt(headline: Headline, parts: ReturnType<MarkdownParser["excerptParts"]>) {
  // The searchable string omits inline code, normalizes whitespace and masks code-like names.
  // Record each offset shift so the FTS window can be restored in the original visible wording.
  const codeShifts: OffsetShift[] = [];
  const spaceShifts: OffsetShift[] = [];
  const nameShifts: OffsetShift[] = [];
  let visible = "";
  let searchable = "";
  for (const { value, code } of parts) {
    visible += value;
    searchable += code ? " " : value;
    if (code) trackOffset(codeShifts, visible.length, value.length - 1);
  }
  const normalized = searchable.replace(whitespace, (space, offset: number) => {
    const end = offset + space.length;
    const replacement = offset === 0 || end === searchable.length ? "" : " ";
    trackOffset(spaceShifts, end, space.length - replacement.length);
    return replacement;
  }).toWellFormed();
  const prose = hideNamesForExcerpt(normalized, nameShifts);
  return restoreWindow(headline, prose, visible, (offset) => {
    const normalizedOffset = originalOffset(offset, nameShifts);
    const searchableOffset = originalOffset(normalizedOffset, spaceShifts);
    return originalOffset(searchableOffset, codeShifts);
  });
}

async function assertRussianSearchSupported(client: PoolClient): Promise<void> {
  const { rows: [{ encoding, locale }] } = await client.query<{ encoding: string; locale: string }>(`
    SELECT pg_encoding_to_char(encoding) AS encoding, COALESCE(datlocale, datctype) AS locale
    FROM pg_database WHERE datname = current_database()
  `);
  if (encoding === "UTF8") {
    const { rows: [{ supported }] } = await client.query<{ supported: boolean }>(`
      SELECT to_tsvector('pg_catalog.russian', $1) @@ plainto_tsquery('pg_catalog.russian', $2) AS supported
    `, ["Инвентаризация", "инвентаризации"]);
    if (supported) return;
  }
  throw new Error(`Russian full-text search probe failed for PostgreSQL locale ${locale} (${encoding}). ` +
    "Use a UTF-8 database with Unicode character classification, such as builtin C.UTF-8.");
}

export class ProjectSearch {
  readonly #parser = new MarkdownParser();

  async indexRevision(client: PoolClient, revision: DocumentRevision): Promise<void> {
    const { projectId, key, id, markdown, codeSymbols } = revision;
    const parsed = this.#parser.parse(key, markdown);
    const identifiers = new Set<string>();
    const addIdentifier = (identifier: string) => {
      if (identifier.length <= MAX_SEARCH_QUERY_LENGTH) identifiers.add(identifier);
    };
    // Code-like names in prose are indexed verbatim, without passing through the case-folding dictionary.
    const prose = hideIdentifiers(parsed.prose, (word) => {
      addIdentifier(word);
      return " ";
    });
    for (const code of [...parsed.codeSpans, ...parsed.codeBlocks.map(({ value }) => value)]) {
      for (const match of code.matchAll(token)) addIdentifier(match[0]);
    }
    for (const { symbol } of codeSymbols) {
      if (!symbol.includes("\0")) addIdentifier(symbol.toWellFormed());
    }

    await client.query(`
      INSERT INTO document_search (project_id, key, revision_id, title, prose, display_text, identifiers, long_prose_lexemes,
        projection_version, projection_version_revision_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN octet_length($5::text) > 65536 THEN ARRAY(
        SELECT DISTINCT lexeme COLLATE "C" FROM ts_debug('pg_catalog.russian', $5) AS parsed
        CROSS JOIN LATERAL unnest(parsed.lexemes) AS words(lexeme)
        WHERE octet_length(lexeme) < 2048
      ) END, $8, $3)
      ON CONFLICT (project_id, key) DO UPDATE SET
        revision_id = EXCLUDED.revision_id, title = EXCLUDED.title, prose = EXCLUDED.prose,
        display_text = EXCLUDED.display_text, identifiers = EXCLUDED.identifiers,
        long_prose_lexemes = EXCLUDED.long_prose_lexemes, projection_version = EXCLUDED.projection_version,
        projection_version_revision_id = EXCLUDED.projection_version_revision_id
    `, [projectId, key, id, parsed.headings[0]?.text || key, prose, parsed.display, [...identifiers], PROJECTION_VERSION]);
    await client.query("DELETE FROM document_links WHERE project_id = $1 AND source_key = $2", [projectId, key]);
    const targets = [...new Set(parsed.links.map((link) => link.key).filter((target) => target !== key))];
    if (targets.length) {
      await client.query(`
        INSERT INTO document_links (project_id, source_key, target_key) SELECT $1, $2, unnest($3::text[])
      `, [projectId, key, targets]);
    }
  }

  async remove(client: PoolClient, projectId: ProjectId, key: DocumentKey): Promise<void> {
    await client.query("DELETE FROM document_search WHERE project_id = $1 AND key = $2", [projectId, key]);
  }

  async backfill(repository: DocumentRepository): Promise<void> {
    await repository.transaction(assertRussianSearchSupported);
    let remaining: number;
    do {
      remaining = await repository.transaction(async (client) => {
        const { rows } = await client.query<DocumentAddress>(`
          SELECT d.project_id AS "projectId", d.key
          FROM documents d LEFT JOIN document_search s USING (project_id, key)
          WHERE d.archived_at IS NULL AND d.published_revision_id IS NOT NULL
            AND (s.revision_id IS DISTINCT FROM d.published_revision_id OR s.projection_version < $1
              OR s.projection_version_revision_id IS DISTINCT FROM d.published_revision_id)
          ORDER BY d.project_id, d.key LIMIT 20 FOR NO KEY UPDATE OF d
        `, [PROJECTION_VERSION]);
        for (const { projectId, key } of rows) {
          const current = await repository.getRevision(client, projectId, key, undefined, false);
          if (current) await this.indexRevision(client, current);
        }
        return rows.length;
      });
    } while (remaining === 20);
  }

  async query(client: PoolClient, projectId: ProjectId, query: string): Promise<{ total: number; results: SearchHit[] }> {
    const identifierOnly = wholeIdentifier.test(query) && codeShape.test(query);
    const marker = randomUUID();
    // In fragment mode PostgreSQL 19 uses HighlightAll for presentation only, preserving literal tags.
    const headlineOptions = `StartSel=${marker}, StopSel=${marker}, MaxWords=24, MinWords=8, MaxFragments=1, HighlightAll=true`;
    const { rows } = await client.query<SearchRow>(`
      WITH input AS (
        SELECT plainto_tsquery('pg_catalog.russian', $2) AS words,
          tsvector_to_array(to_tsvector('pg_catalog.russian', $2)) AS lexemes
      ),
      results AS (
        SELECT s.key, s.revision_id, d.published_kind AS kind, s.title, s.prose, s.display_text,
          s.identifiers @> ARRAY[$2::text] AS identifier, count(*) OVER ()::int AS total,
          COALESCE(ts_rank(s.search_vector, input.words), 0) AS rank
        FROM document_search s
        JOIN documents d ON (d.project_id, d.key, d.published_revision_id) = (s.project_id, s.key, s.revision_id)
        CROSS JOIN input
        WHERE s.project_id = $1 AND d.archived_at IS NULL
          AND (s.identifiers @> ARRAY[$2::text] OR (NOT $3::boolean AND (
            s.search_vector @@ input.words OR
            (cardinality(input.lexemes) > 0 AND s.long_prose_lexemes @> input.lexemes)
          )))
        ORDER BY identifier DESC, rank DESC, s.key
        LIMIT 20
      )
      SELECT r.key, r.revision_id AS "revisionId", r.kind, r.title, r.identifier, r.total,
        CASE WHEN r.identifier THEN r.display_text
          ELSE ts_headline('pg_catalog.russian', r.prose, input.words, $4) END AS excerpt,
        CASE WHEN NOT r.identifier AND r.prose COLLATE "C" <> r.display_text THEN r.prose END AS prose,
        CASE WHEN NOT r.identifier AND r.prose COLLATE "C" <> r.display_text THEN r.display_text END AS display
      FROM results r
      CROSS JOIN input
      ORDER BY r.identifier DESC, r.rank DESC, r.key
    `, [projectId, query, identifierOnly, headlineOptions]);
    const prepared = rows.map((row) => {
      const { excerpt, identifier, prose, display } = row;
      if (identifier) return { row, snippet: identifierExcerpt(excerpt, query) };
      const headline = readHeadline(excerpt, marker);
      const snippet = prose !== null && display !== null ? projectionExcerpt(headline, prose, display) : plainExcerpt(headline);
      return { row, snippet, headline };
    });
    const missing = prepared.filter((result) => result.snippet === undefined);
    if (missing.length) {
      // Fetch only the exact immutable revisions selected above when the projections cannot locate the original window.
      const { rows: revisions } = await client.query<{ key: DocumentKey; content: { markdown: string } }>(`
        SELECT candidate.key, revision.content
        FROM unnest($2::text[], $3::uuid[]) AS candidate(key, id)
        JOIN document_revisions revision
          ON (revision.project_id, revision.key, revision.id) = ($1, candidate.key COLLATE "C", candidate.id)
      `, [projectId, missing.map(({ row }) => row.key), missing.map(({ row }) => row.revisionId)]);
      const sources = new Map(revisions.map(({ key, content }) => [key, content.markdown]));
      for (const result of missing) {
        const markdown = sources.get(result.row.key);
        if (markdown !== undefined && result.headline) result.snippet = sourceExcerpt(result.headline, this.#parser.excerptParts(markdown));
      }
    }
    const results = prepared.map(({ row: { total: _total, excerpt, prose, display, identifier, ...document }, snippet }): SearchHit => ({
      ...document,
      snippet: snippet ?? plainExcerpt(readHeadline(excerpt, marker)),
      match: identifier ? "identifier" : "text",
    }));
    return { total: rows[0]?.total ?? 0, results };
  }

  async navigation(client: PoolClient, revision: DocumentRevision) {
    const { projectId, key, id, markdown } = revision;
    const { headings, links } = this.#parser.parse(key, markdown);
    const targetKeys = [...new Set([key, ...links.map((link) => link.key)])];
    const { rows: [navigation] } = await client.query<{ keys: DocumentKey[]; backlinks: Backlink[] }>(`
      WITH targets AS (
        SELECT key FROM documents
        WHERE project_id = $1 AND key = ANY($3::text[]) AND archived_at IS NULL AND published_revision_id IS NOT NULL
      )
      SELECT ARRAY(SELECT key FROM targets) AS keys, COALESCE((
        SELECT json_agg(json_build_object('key', s.key, 'kind', d.published_kind,
          'revisionId', s.revision_id, 'title', s.title) ORDER BY s.key)
        FROM document_links l
        JOIN document_search s ON (s.project_id, s.key) = (l.project_id, l.source_key)
        JOIN documents d ON (d.project_id, d.key, d.published_revision_id) = (s.project_id, s.key, s.revision_id)
        WHERE l.project_id = $1 AND l.target_key = $2 AND d.archived_at IS NULL
          AND EXISTS (SELECT 1 FROM targets WHERE key = $2)
          AND EXISTS (SELECT 1 FROM document_revisions
            WHERE project_id = $1 AND key = $2 AND id = $4 AND status = 'published')
      ), '[]'::json) AS backlinks
    `, [projectId, key, targetKeys, id]);
    const available = new Set(navigation.keys);
    return {
      headings,
      links: links.filter((link) => link.href.startsWith("#") || available.has(link.key)),
      backlinks: navigation.backlinks,
    };
  }
}
