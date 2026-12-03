import { Parser } from '@traqula/parser-sparql-1-1';
import { Generator } from '@traqula/generator-sparql-1-1';
import { type SolutionModifierOrder } from '@traqula/rules-sparql-1-1';
import { fmtVars, getOrderModifier, lineAwareIndent } from "@/compact-pagination/util";
import type { MulticardinalTableData } from "@/multi-cardinal-table-util";
import { splitQueryPreamble } from "@/query-util";
import type { SparqlTableResult } from "@/sparql_queries";
import { formatCellQuery, type CellRequest } from "./cell";
import { blankNodePseudoKey, pseudoKeyVar, unboundPseudoKey } from "./pseudo-key";

/**
 * Filters that keep the rows whose `blankVars` are blank nodes and whose other id vars are not.
 */
function formatBlankPatternFilters(idVars: string[], blankVars: string[]): string[] {
  return idVars.map((idVar) => blankVars.includes(idVar)
    ? `FILTER(isBLANK(?${idVar}))`
    // NOTE: `isBLANK` of an unbound variable is an error, so unbound values are let through first
    : `FILTER(!BOUND(?${idVar}) || !isBLANK(?${idVar}))`);
}

/**
 * Inject the order of `queryToWrap` into `newQuery`, without the order conditions on bare
 * `blankVars`. Those are blank nodes in every row and have no defined order among themselves.
 */
function injectOrderByWithoutVars({
  queryToWrap,
  newQuery,
  blankVars,
}: {
  queryToWrap: string,
  newQuery: string,
  blankVars: string[],
}): string {
  const order = getOrderModifier(queryToWrap);
  if (!order) return newQuery;

  const orderDefs = order.orderDefs.filter(({ expression }) => !(
    expression.type === "term"
    && expression.subType === "variable"
    && blankVars.includes(expression.value)
  ));
  if (orderDefs.length === 0) return newQuery;

  const ast = new Parser().parse(newQuery);
  if (!(ast.type === "query" && ast.subType === "select")) {
    throw new Error("Expected SELECT query, got something else!");
  }

  return new Generator().generate({
    ...ast,
    solutionModifiers: {
      ...ast.solutionModifiers,
      order: { ...order, orderDefs },
    },
  });
}

/**
 * Vars selected by a key query. Blank vars are not selected because they become a pseudo-key, but
 * when every id var is blank one of them is still selected, so that a row tells that the key exists.
 */
function keyQueryVars(idVars: string[], blankVars: string[]): string[] {
  const nonBlankVars = idVars.filter((it) => !blankVars.includes(it));
  return nonBlankVars.length === 0 && blankVars.length > 0 ? [blankVars[0]] : nonBlankVars;
}

/**
 * Format query that only retrieves grouped result keys.
 *
 * Without `blankVars` it retrieves the keys that contain no blank node. With `blankVars` it
 * retrieves the keys in which exactly those id vars are blank nodes. Those vars are collapsed into
 * blank node pseudo-keys by `parseKeyQueryResults`, which also turns unbound id vars into unbound
 * pseudo-keys. DISTINCT already makes all unbound values of an id var a single key and ORDER BY
 * places them before the bound ones (or after, when descending).
 */
export function formatKeyQuery({
  queryToWrap,
  idVars,
  groupOffset,
  groupLimit,
  blankVars = [],
}: {
  queryToWrap: string,
  idVars: string[],
  groupOffset: number,
  groupLimit: number,
  blankVars?: string[],
}) {
  const { preamble, main } = splitQueryPreamble(queryToWrap);

  const initialConstraint = `SELECT DISTINCT ${fmtVars(keyQueryVars(idVars, blankVars))}
WHERE {
${lineAwareIndent(`{\n${lineAwareIndent(main)}\n}`)}
${formatBlankPatternFilters(idVars, blankVars).map((it) => lineAwareIndent(it)).join("\n")}
}
LIMIT ${groupLimit}
OFFSET ${groupOffset}`;

  return injectOrderByWithoutVars({
    queryToWrap,
    // NOTE: We need to inject preamble so that parser can recognize prefixes
    newQuery: preamble.concat(initialConstraint),
    blankVars,
  });
}

export function parseKeyQueryResults({
  table,
  idVars,
  blankVars = [],
}: {
  table: SparqlTableResult,
  idVars: string[],
  /** Same as the `blankVars` the query was formatted with. */
  blankVars?: string[],
}): MulticardinalTableData["rows"][number]["idValues"][] {
  // NOTE: There might be more vars but as long as we have the required ones, it is fine.
  if (!keyQueryVars(idVars, blankVars).every((varName) => table.head.vars.includes(varName))) {
    throw new Error("Results do not include all vars!");
  }

  return table.results.bindings.map((it) => {
    const entries = idVars.map((varName) => [
      varName,
      blankVars.includes(varName) ? blankNodePseudoKey : it[varName] ?? unboundPseudoKey,
    ] as const);
    return Object.fromEntries(entries);
  });
}

/**
 * Every combination of id vars that can be blank nodes in a key, i.e. every non-empty subset of
 * `idVars`. They are sorted the way their keys are shown: going through the ordered id vars, blank
 * nodes come before other values, unless the id var is ordered descending.
 */
export function blankPatterns(idVars: string[], order: SolutionModifierOrder | undefined): string[][] {
  const orderedVars = orderedIdVars(idVars, order);

  const subsets = idVars.reduce<string[][]>(
    (acc, idVar) => acc.flatMap((it) => [it, [...it, idVar]]),
    [[]],
  ).filter((it) => it.length > 0);

  return subsets.toSorted((a, b) => {
    for (const { idVar, descending } of orderedVars) {
      const aBlank = a.includes(idVar);
      if (aBlank === b.includes(idVar)) continue;
      return (aBlank ? -1 : 1) * (descending ? -1 : 1);
    }
    return 0;
  });
}

/** Id vars in the order they are sorted by, followed by the unsorted ones. */
function orderedIdVars(idVars: string[], order: SolutionModifierOrder | undefined) {
  const sorted = (order?.orderDefs ?? []).flatMap(({ expression, descending }) => (
    expression.type === "term" && expression.subType === "variable" && idVars.includes(expression.value)
      ? [{ idVar: expression.value, descending }]
      : []
  ));
  const unsorted = idVars
    .filter((idVar) => !sorted.some((it) => it.idVar === idVar))
    .map((idVar) => ({ idVar, descending: false }));
  return [...sorted, ...unsorted];
}

type Key = MulticardinalTableData["rows"][number]["idValues"];

function formatNonBlankKeyCountQuery({
  queryToWrap,
  idVars,
  countVar,
}: {
  queryToWrap: string,
  idVars: string[],
  countVar: string,
}) {
  const { preamble, main } = splitQueryPreamble(queryToWrap);
  return `${preamble}
SELECT (COUNT(*) AS ?${countVar}) WHERE {
  SELECT DISTINCT ${fmtVars(idVars)} WHERE {
${lineAwareIndent(lineAwareIndent(`{\n${lineAwareIndent(main)}\n}`))}
${formatBlankPatternFilters(idVars, []).map((it) => lineAwareIndent(lineAwareIndent(it))).join("\n")}
  }
}`;
}

/**
 * Fetch the keys at `[groupOffset, groupOffset + groupLimit)`.
 *
 * Keys that contain blank nodes are grouped into pseudo-keys, which are placed before the other
 * keys. If the first ordered id var is ordered descending, they are placed after them instead.
 *
 * NOTE: The keys with and without blank nodes are fetched by separate queries that are sent at the
 * same time. Since the number of keys with blank nodes is not known beforehand, the query for the
 * other keys assumes there is at most one key per blank pattern and fetches that many extra keys.
 * A further query is only sent when that assumption is wrong, which can happen if some id vars of
 * a blank pattern are not blank nodes, or when the keys after the other keys are requested without
 * having the preceding page.
 */
export async function fetchKeys({
  queryToWrap,
  idVars,
  groupOffset: start,
  groupLimit: limit,
  runQuery,
}: {
  queryToWrap: string,
  idVars: string[],
  groupOffset: number,
  groupLimit: number,
  runQuery: (query: string) => Promise<SparqlTableResult>,
}): Promise<Key[]> {
  async function fetchNonBlank(groupOffset: number, groupLimit: number) {
    const query = formatKeyQuery({ queryToWrap, idVars, groupOffset, groupLimit });
    return parseKeyQueryResults({ table: await runQuery(query), idVars });
  }

  if (idVars.length === 0) return fetchNonBlank(start, limit);

  const order = getOrderModifier(queryToWrap);
  const patterns = blankPatterns(idVars, order);

  /** Keys with blank nodes, the first `groupLimit` of them. */
  async function fetchBlank(groupLimit: number) {
    const keysPerPattern = await Promise.all(patterns.map(async (blankVars) => {
      const query = formatKeyQuery({
        queryToWrap,
        idVars,
        blankVars,
        groupOffset: 0,
        // NOTE: A pattern of only blank vars has a single key
        groupLimit: blankVars.length === idVars.length ? 1 : groupLimit,
      });
      return parseKeyQueryResults({ table: await runQuery(query), idVars, blankVars });
    }));
    return keysPerPattern.flat();
  }

  // NOTE: The first id var is the first ordered one, if any id var is ordered
  const blankFirst = !orderedIdVars(idVars, order)[0].descending;

  if (blankFirst) {
    // NOTE: Room for one key per blank pattern before the page
    const prefetchOffset = Math.max(0, start - patterns.length);
    const prefetchLimit = start - prefetchOffset + limit;
    const [blankKeys, prefetched] = await Promise.all([
      fetchBlank(start + limit),
      fetchNonBlank(prefetchOffset, prefetchLimit),
    ]);

    const fromBlank = blankKeys.slice(start, start + limit);
    const remaining = limit - fromBlank.length;
    if (remaining === 0) return fromBlank;

    const nonBlankStart = Math.max(0, start - blankKeys.length);
    const nonBlankKeys = nonBlankStart >= prefetchOffset
      ? prefetched.slice(nonBlankStart - prefetchOffset, nonBlankStart - prefetchOffset + remaining)
      : await fetchNonBlank(nonBlankStart, remaining);

    return [...fromBlank, ...nonBlankKeys];
  }

  // NOTE: One key before the page is fetched as well, so that the number of keys without blank nodes
  // is known when the page is the one where they end.
  const prefetchOffset = Math.max(0, start - 1);
  const [prefetched, prefetchedBlank] = await Promise.all([
    fetchNonBlank(prefetchOffset, start - prefetchOffset + limit),
    fetchBlank(limit),
  ]);

  const fromNonBlank = prefetched.slice(start - prefetchOffset);
  const remaining = limit - fromNonBlank.length;
  if (remaining === 0) return fromNonBlank;

  const nonBlankCount = prefetched.length > 0 || start === 0
    ? prefetchOffset + prefetched.length
    : await fetchNonBlankCount();
  const blankStart = Math.max(0, start - nonBlankCount);
  const blankKeys = blankStart + remaining <= limit
    ? prefetchedBlank
    : await fetchBlank(blankStart + remaining);

  return [...fromNonBlank, ...blankKeys.slice(blankStart, blankStart + remaining)];

  async function fetchNonBlankCount() {
    const countVar = "__keyCount";
    const table = await runQuery(formatNonBlankKeyCountQuery({ queryToWrap, idVars, countVar }));
    return Number(table.results.bindings[0]?.[countVar]?.value ?? 0);
  }
}

export function formatPaginatedQuery({
  cellRequests,
  queryToWrap,
  idVars,
  propNameVar,
  propValVar,
}: {
  cellRequests: CellRequest[],
  queryToWrap: string,
  idVars: string[],
  propNameVar: string,
  propValVar: string,
}): string {
  const { preamble, main } = splitQueryPreamble(queryToWrap);

  const cellQueries = cellRequests.map((cellRequest) => formatCellQuery({
    baseQuery: main,
    cellRequest,
    idVars,
    propNameVar,
    propValVar,
  }));

  const finalQuery = `${preamble}
  SELECT DISTINCT ${fmtVars([...idVars, ...idVars.map(pseudoKeyVar), propNameVar, propValVar])} WHERE {
    ${cellQueries.map((it) => `{${it}}`).join(" UNION ")}
  }`;

  return finalQuery;
}
