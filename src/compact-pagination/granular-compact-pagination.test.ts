import { expect, test, describe } from 'vitest'
import { Parser } from '@traqula/parser-sparql-1-1';
import { blankPatterns, formatKeyQuery, parseKeyQueryResults } from './granular-compact-pagination';
import { blankNodePseudoKey, unboundPseudoKey } from './pseudo-key';
import type { SparqlTableResult, RdfTerm } from '@/sparql_queries';

describe('formatKeyQuery', () => {
  const baseQuery = `SELECT * WHERE {
    ?item <http://example.com/name> ?name .
    OPTIONAL { ?item <http://example.com/age> ?age . }
  }`;

  test('empty idVars array', () => {
    const result = formatKeyQuery({
      queryToWrap: baseQuery,
      idVars: [],
      groupOffset: 0,
      groupLimit: 10,
    });

    expect(result).toContain('SELECT DISTINCT');
    expect(result).toContain('LIMIT 10');
    expect(result).toContain('OFFSET 0');
  });

  test('queryToWrap without ORDER BY', () => {
    const result = formatKeyQuery({
      queryToWrap: baseQuery,
      idVars: ['item', 'name'],
      groupOffset: 0,
      groupLimit: 10,
    });

    expect(result).toContain('SELECT DISTINCT ?item ?name');
    expect(result).toContain('LIMIT 10');
    // Should not have ORDER BY since original query doesn't have it
    expect(result).not.toContain('ORDER BY');
  });

  test('queryToWrap with ORDER BY', () => {
    const queryWithOrder = `SELECT * WHERE {
      ?item <http://example.com/name> ?name .
      OPTIONAL { ?item <http://example.com/age> ?age . }
    } ORDER BY ?name`;

    const result = formatKeyQuery({
      queryToWrap: queryWithOrder,
      idVars: ['item', 'name'],
      groupOffset: 5,
      groupLimit: 20,
    });

    expect(result).toContain('SELECT DISTINCT ?item ?name');
    expect(result).toContain('LIMIT 20');
    expect(result).toContain('OFFSET 5');
    // Should preserve ORDER BY from original query
    expect(result).toContain('ORDER BY');
  });

  test('formatKeyQuery maintains proper pagination', () => {
    const result = formatKeyQuery({
      queryToWrap: baseQuery,
      idVars: ['item'],
      groupOffset: 100,
      groupLimit: 50,
    });

    expect(result).toContain('LIMIT 50');
    expect(result).toContain('OFFSET 100');
  });
});

describe('parseKeyQueryResults', () => {
  const createBinding = (values: Record<string, string>): Record<string, RdfTerm> => {
    return Object.fromEntries(
      Object.entries(values).map(([key, value]) => [
        key,
        { type: 'literal' as const, value }
      ])
    );
  };

  test('idVars matches table vars exactly', () => {
    const table: SparqlTableResult = {
      head: {
        vars: ['item', 'name'],
      },
      results: {
        bindings: [
          createBinding({ item: 'item1', name: 'Alice' }),
          createBinding({ item: 'item2', name: 'Bob' }),
        ],
      },
    };

    const result = parseKeyQueryResults({
      table,
      idVars: ['item', 'name'],
    });

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      item: { type: 'literal', value: 'item1' },
      name: { type: 'literal', value: 'Alice' },
    });
    expect(result[1]).toEqual({
      item: { type: 'literal', value: 'item2' },
      name: { type: 'literal', value: 'Bob' },
    });
  });

  test('table vars are superset of idVars', () => {
    const table: SparqlTableResult = {
      head: {
        vars: ['item', 'name', 'age', 'email'],
      },
      results: {
        bindings: [
          createBinding({ item: 'item1', name: 'Alice', age: '30', email: 'alice@example.com' }),
          createBinding({ item: 'item2', name: 'Bob', age: '25', email: 'bob@example.com' }),
        ],
      },
    };

    const result = parseKeyQueryResults({
      table,
      idVars: ['item', 'name'],
    });

    expect(result).toHaveLength(2);
    // Only requested idVars should be in result
    expect(result[0]).toEqual({
      item: { type: 'literal', value: 'item1' },
      name: { type: 'literal', value: 'Alice' },
    });
    expect(result[1]).toEqual({
      item: { type: 'literal', value: 'item2' },
      name: { type: 'literal', value: 'Bob' },
    });
  });

  test('idVars contains var not in table vars throws error', () => {
    const table: SparqlTableResult = {
      head: {
        vars: ['item', 'name'],
      },
      results: {
        bindings: [
          createBinding({ item: 'item1', name: 'Alice' }),
        ],
      },
    };

    expect(() => {
      parseKeyQueryResults({
        table,
        idVars: ['item', 'name', 'nonexistent'],
      });
    }).toThrow('Results do not include all vars!');
  });

  test('handles unbound variables as unbound pseudo-keys', () => {
    const table: SparqlTableResult = {
      head: {
        vars: ['item', 'name', 'optional_field'],
      },
      results: {
        bindings: [
          {
            item: { type: 'literal', value: 'item1' },
            name: { type: 'literal', value: 'Alice' },
            // optional_field is missing (unbound)
          },
        ],
      },
    };

    const result = parseKeyQueryResults({
      table,
      idVars: ['item', 'name', 'optional_field'],
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      item: { type: 'literal', value: 'item1' },
      name: { type: 'literal', value: 'Alice' },
      optional_field: unboundPseudoKey,
    });
  });

  test('handles multiple results with different var values', () => {
    const table: SparqlTableResult = {
      head: {
        vars: ['id', 'type', 'label'],
      },
      results: {
        bindings: [
          {
            id: { type: 'uri', value: 'http://example.com/1' },
            type: { type: 'uri', value: 'http://example.com/Person' },
            label: { type: 'literal', value: 'Person One' },
          },
          {
            id: { type: 'uri', value: 'http://example.com/2' },
            type: { type: 'uri', value: 'http://example.com/Organization' },
            label: { type: 'literal', value: 'Org Two' },
          },
          {
            id: { type: 'uri', value: 'http://example.com/3' },
            type: { type: 'uri', value: 'http://example.com/Person' },
            label: { type: 'literal', value: 'Person Three' },
          },
        ],
      },
    };

    const result = parseKeyQueryResults({
      table,
      idVars: ['id', 'type', 'label'],
    });

    expect(result).toHaveLength(3);
    expect(result[0].id).toEqual({ type: 'uri', value: 'http://example.com/1' });
    expect(result[1].type).toEqual({ type: 'uri', value: 'http://example.com/Organization' });
    expect(result[2].label).toEqual({ type: 'literal', value: 'Person Three' });
  });

  test('preserves RDF term types correctly', () => {
    const table: SparqlTableResult = {
      head: {
        vars: ['uri', 'literal', 'bnode'],
      },
      results: {
        bindings: [
          {
            uri: { type: 'uri', value: 'http://example.com/resource' },
            literal: { type: 'literal', value: 'some text', 'xml:lang': 'en' },
            bnode: { type: 'bnode', value: '_:b1' },
          },
        ],
      },
    };

    const result = parseKeyQueryResults({
      table,
      idVars: ['uri', 'literal', 'bnode'],
    });

    expect(result[0].uri).toEqual({ type: 'uri', value: 'http://example.com/resource' });
    expect(result[0].literal).toEqual({ type: 'literal', value: 'some text', 'xml:lang': 'en' });
    expect(result[0].bnode).toEqual({ type: 'bnode', value: '_:b1' });
  });
});

describe('blank node pseudo-keys', () => {
  const order = (query: string) => {
    const ast = new Parser().parse(query);
    return ast.type === "query" && ast.subType === "select" ? ast.solutionModifiers.order : undefined;
  };

  test('formatKeyQuery keeps keys without blank nodes by default', () => {
    const result = formatKeyQuery({
      queryToWrap: 'SELECT * WHERE { ?a ?p ?b } ORDER BY ?a',
      idVars: ['a', 'b'],
      groupOffset: 0,
      groupLimit: 10,
    });

    expect(result).toBeValidSparqlQuery();
    expect(result).toMatch(/!\s*BOUND\(\s*\?a\s*\)\s*\|\|\s*!\s*ISBLANK\(\s*\?a\s*\)/i);
    expect(result).toMatch(/!\s*BOUND\(\s*\?b\s*\)\s*\|\|\s*!\s*ISBLANK\(\s*\?b\s*\)/i);
  });

  test('formatKeyQuery with blank vars selects and orders only the other id vars', () => {
    const result = formatKeyQuery({
      queryToWrap: 'SELECT * WHERE { ?a ?p ?b } ORDER BY ?a DESC(?b)',
      idVars: ['a', 'b'],
      blankVars: ['a'],
      groupOffset: 0,
      groupLimit: 10,
    });

    expect(result).toBeValidSparqlQuery();
    expect(result).toMatch(/SELECT DISTINCT \?b WHERE/);
    expect(result).toMatch(/FILTER \( ISBLANK\( \?a \) \)/);
    expect(result.slice(result.lastIndexOf('ORDER BY'))).toMatch(/^ORDER BY DESC \( \?b \)\s*LIMIT/);
  });

  test('formatKeyQuery with only blank vars selects one of them to tell whether the key exists', () => {
    const result = formatKeyQuery({
      queryToWrap: 'SELECT * WHERE { ?a ?p ?b } ORDER BY ?a',
      idVars: ['a', 'b'],
      blankVars: ['a', 'b'],
      groupOffset: 0,
      groupLimit: 1,
    });

    expect(result).toBeValidSparqlQuery();
    expect(result).toContain('SELECT DISTINCT ?a\n');
    expect(result).not.toContain('ORDER BY ?a\n}\nLIMIT');
  });

  test('parseKeyQueryResults makes pseudo-keys of blank vars', () => {
    const table: SparqlTableResult = {
      head: { vars: ['b'] },
      results: { bindings: [{ b: { type: 'literal', value: 'x' } }, {}] },
    };

    expect(parseKeyQueryResults({ table, idVars: ['a', 'b'], blankVars: ['a'] })).toEqual([
      { a: blankNodePseudoKey, b: { type: 'literal', value: 'x' } },
      { a: blankNodePseudoKey, b: unboundPseudoKey },
    ]);
  });

  test('blankPatterns lists every non-empty subset with blank nodes first', () => {
    expect(blankPatterns(['a', 'b'], undefined)).toEqual([['a', 'b'], ['a'], ['b']]);
    expect(blankPatterns(['a', 'b', 'c'], undefined)).toHaveLength(7);
  });

  test('blankPatterns follows the ORDER BY of id vars', () => {
    expect(blankPatterns(['a', 'b'], order('SELECT * WHERE {} ORDER BY ?b ?a'))).toEqual([['a', 'b'], ['b'], ['a']]);
    expect(blankPatterns(['a', 'b'], order('SELECT * WHERE {} ORDER BY DESC(?a) ?b'))).toEqual([['b'], ['a', 'b'], ['a']]);
  });
});
