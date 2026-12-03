import { beforeAll, describe, expect, test } from "vitest";
import type { QueryStore, QueryStoreProvider } from "@/test-util/QueryStore";
import { OxigraphQueryStoreProvider } from "@/test-util/OxigraphQueryStore";
import { QLeverQueryStoreProvider } from "@/test-util/QLeverQueryStore";
import { JenaQueryStoreProvider } from "@/test-util/JenaQueryStore";
import { createCellBatcher, batchByColumn } from "@/multicardinal-table/cell-batcher";
import type { KeyValue } from "@/multi-cardinal-table-util";
import { fetchKeys } from "./granular-compact-pagination";
import { blankNodePseudoKey, isBlankNodePseudoKey, unboundPseudoKey } from "./pseudo-key";
import type { CellRequest } from "./cell";

const ex = "https://example.com/";

// NOTE: Blank node pseudo-key is written as "B", unbound pseudo-key as "-" and other values by
// their value
function fmtKeyValue(value: KeyValue): string {
  if (value === null) return "null";
  if (isBlankNodePseudoKey(value)) return "B";
  if (value.type === "pseudo-key") return "-";
  return value.value.replace(ex, "");
}

const ttl = `
@prefix ex: <${ex}> .
ex:a ex:p "1" ; ex:k "x" .
ex:a2 ex:p "1b" ; ex:k _:k1 .
ex:b ex:p "2" .
_:s1 ex:p "3" ; ex:k "x" .
_:s2 ex:p "4" ; ex:k "y" .
_:s3 ex:p "5" ; ex:k _:k2 .
_:s4 ex:p "6" ; ex:k _:k3 .
_:s6 ex:p "5" ; ex:k _:k4 .
_:s5 ex:p "7" .
_:s7 ex:p "7" .
_:s8 ex:p "7" .
_:s9 ex:p "7" .
_:s10 ex:p "8" .
`;

const baseQuery = (orderBy: string) => `PREFIX ex: <${ex}>
SELECT ?s ?k ?v WHERE {
  ?s ex:p ?v .
  OPTIONAL { ?s ex:k ?k . }
} ${orderBy}`;

function testPseudoKeys({ name, provider }: { name: string, provider: QueryStoreProvider }) {
  describe(name, { timeout: 60_000 }, () => {
    let store: QueryStore;

    beforeAll(async () => {
      store = await provider.storeFromTtl({ ttl });
    }, 600_000);

    /** Runs the queries and records how many of them were running at the same time. */
    function trackedRunner() {
      const stats = { count: 0, inFlight: 0, maxInFlight: 0 };
      const runQuery = async (query: string) => {
        stats.count += 1;
        stats.inFlight += 1;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        try {
          return await store.executeQuery({ query });
        } finally {
          stats.inFlight -= 1;
        }
      };
      return { stats, runQuery };
    }

    async function fetchPage(queryToWrap: string, idVars: string[], groupOffset: number, groupLimit: number) {
      const { runQuery } = trackedRunner();
      const keys = await fetchKeys({ queryToWrap, idVars, groupOffset, groupLimit, runQuery });
      return keys.map((key) => idVars.map((it) => fmtKeyValue(key[it])).join(" "));
    }

    /** Fetches every page and checks that each one except the last is full. */
    async function fetchAllPages(queryToWrap: string, idVars: string[], pageSize: number) {
      const pages = [];
      for (let pageIndex = 0; ; pageIndex++) {
        const page = await fetchPage(queryToWrap, idVars, pageIndex * pageSize, pageSize);
        pages.push(page);
        if (page.length < pageSize) break;
      }
      pages.slice(0, -1).forEach((page) => expect(page).toHaveLength(pageSize));
      return pages.flat();
    }

    test("collapses blank node keys into one pseudo-key placed first", async () => {
      const keys = await fetchPage(baseQuery(""), ["s"], 0, 100);
      expect(keys[0]).toEqual("B");
      expect(keys.slice(1).toSorted()).toEqual(["a", "a2", "b"]);
    });

    test("places keys with blank nodes first", async () => {
      for (const pageSize of [1, 2, 3, 100]) {
        const keys = await fetchAllPages(baseQuery("ORDER BY ?s ?k"), ["s", "k"], pageSize);
        expect(keys).toEqual(["B B", "B -", "B x", "B y", "a2 B", "a x", "b -"]);
      }
    });

    test("places keys with blank nodes last when the first id var is DESC", async () => {
      for (const pageSize of [1, 2, 3, 100]) {
        const keys = await fetchAllPages(baseQuery("ORDER BY DESC(?s) DESC(?k)"), ["s", "k"], pageSize);
        expect(keys).toEqual(["b -", "a x", "a2 B", "B y", "B x", "B -", "B B"]);
      }
    });

    test("finds keys with blank nodes on a page far after the other keys", async () => {
      const keys = await fetchPage(baseQuery("ORDER BY DESC(?s) DESC(?k)"), ["s", "k"], 5, 2);
      expect(keys).toEqual(["B -", "B B"]);
    });

    test("pages keep their size and do not repeat pseudo-keys without ORDER BY", async () => {
      for (const pageSize of [1, 2, 3]) {
        const keys = await fetchAllPages(baseQuery(""), ["s", "k"], pageSize);
        expect(keys).toHaveLength(7);
        expect(new Set(keys).size).toEqual(7);
      }
    });

    test("sends the key queries of a page in parallel", async () => {
      const { stats, runQuery } = trackedRunner();
      await fetchKeys({ queryToWrap: baseQuery("ORDER BY ?s"), idVars: ["s"], groupOffset: 1, groupLimit: 2, runQuery });
      expect(stats).toEqual({ count: 2, inFlight: 0, maxInFlight: 2 });
    });

    test("cells of pseudo-keys contain the values of every blank node", async () => {
      const queryToWrap = baseQuery("");
      const batcher = createCellBatcher({
        baseQuery: queryToWrap,
        idVars: ["s", "k"],
        queryCallback: ({ query }) => store.executeQuery({ query }),
        batchingStrategy: batchByColumn,
      });
      const signal = new AbortController().signal;
      const lit = (value: string) => ({ type: "literal", value }) as const;
      const request = (s: KeyValue, k: KeyValue, limit = 10): CellRequest => ({
        column: "v",
        key: { s, k },
        limit,
      });

      const cells = await Promise.all([
        request(blankNodePseudoKey, blankNodePseudoKey),
        request(blankNodePseudoKey, lit("x")),
        request({ type: "uri", value: `${ex}a2` }, blankNodePseudoKey),
        request({ type: "uri", value: `${ex}a` }, lit("x")),
      ].map((it) => batcher.load(it, signal)));

      const values = cells.map((cell) => cell.values.map((it) => it.value).toSorted());
      // NOTE: "5" belongs to two blank nodes but is a single value of the pseudo-key cell
      expect(values).toEqual([["5", "6"], ["3"], ["1b"], ["1"]]);

      // NOTE: Loaded separately, since a batch has at most one request per cell
      const limited = await batcher.load(request(blankNodePseudoKey, blankNodePseudoKey, 1), signal);
      expect(limited.values).toHaveLength(1);
    });

    test("cells of unbound pseudo-keys contain only the values of rows where the key is unbound", async () => {
      const batcher = createCellBatcher({
        baseQuery: baseQuery(""),
        idVars: ["s", "k"],
        queryCallback: ({ query }) => store.executeQuery({ query }),
        batchingStrategy: batchByColumn,
      });
      const signal = new AbortController().signal;
      const request = (s: KeyValue, k: KeyValue): CellRequest => ({ column: "v", key: { s, k }, limit: 10 });

      const cells = await Promise.all([
        request(blankNodePseudoKey, unboundPseudoKey),
        request({ type: "uri", value: `${ex}b` }, unboundPseudoKey),
        // NOTE: ex:a has a bound key, so there is no unbound cell for it
        request({ type: "uri", value: `${ex}a` }, unboundPseudoKey),
        request(blankNodePseudoKey, blankNodePseudoKey),
      ].map((it) => batcher.load(it, signal)));

      const values = cells.map((cell) => cell.values.map((it) => it.value).toSorted());
      expect(values).toEqual([["7", "8"], ["2"], [], ["5", "6"]]);
    });

    test("every fetched key has cells with values", async () => {
      const queryToWrap = baseQuery("ORDER BY ?s ?k");
      const { runQuery } = trackedRunner();
      const keys = await fetchKeys({ queryToWrap, idVars: ["s", "k"], groupOffset: 0, groupLimit: 100, runQuery });
      expect(keys.some((key) => key.k === unboundPseudoKey)).toBe(true);
      expect(keys.every((key) => Object.values(key).every((it) => it !== null))).toBe(true);

      const batcher = createCellBatcher({
        baseQuery: queryToWrap,
        idVars: ["s", "k"],
        queryCallback: ({ query }) => store.executeQuery({ query }),
        batchingStrategy: batchByColumn,
      });
      const signal = new AbortController().signal;
      const cells = await Promise.all(keys.map((key) => batcher.load({ column: "v", key, limit: 10 }, signal)));
      cells.forEach((cell) => expect(cell.values.length).toBeGreaterThan(0));
    });

    test("cell limit of a pseudo-key counts values, not blank nodes", async () => {
      const batcher = createCellBatcher({
        baseQuery: baseQuery(""),
        idVars: ["s"],
        queryCallback: ({ query }) => store.executeQuery({ query }),
        batchingStrategy: batchByColumn,
      });
      const signal = new AbortController().signal;

      // NOTE: 10 blank nodes share 6 distinct values, so a limit of 6 fits all values but not
      // all blank nodes
      const cell = await batcher.load({ column: "v", key: { s: blankNodePseudoKey }, limit: 6 }, signal);
      expect(cell.values.map((it) => it.value).toSorted()).toEqual(["3", "4", "5", "6", "7", "8"]);
    });
  });
}

const providers: { name: string, provider: QueryStoreProvider }[] = [
  { name: "Oxigraph", provider: OxigraphQueryStoreProvider },
  { name: "QLever", provider: QLeverQueryStoreProvider },
  { name: "Jena", provider: JenaQueryStoreProvider },
];

providers.forEach(testPseudoKeys);
