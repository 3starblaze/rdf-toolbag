import {
    type RdfTerm,
} from "@/sparql_queries";

/**
 * Key value that stands for every blank node of a key variable. Blank nodes are not distinguished
 * from each other, so all rows whose key is some blank node are grouped under this one key.
 */
export interface BlankNodePseudoKey {
    type: "pseudo-key",
    kind: "bnode",
}

// NOTE: Unbound pseudo-keys will be added here
export type PseudoKey = BlankNodePseudoKey;

export type KeyValue = RdfTerm | PseudoKey | null;

// NOTE: This closely resembles official sparql json for familiarity
export interface MulticardinalTableData {
    /**
     * Column names that are marked as id.
     */
    idCols: string[],
    /**
     * Remaining column names.
     */
    restCols: string[],
    rows: {
        /**
         * Id column values.
         *
         * If the value is null, it's unbound. A pseudo-key stands for a group of values, see
         * `PseudoKey`.
         */
        idValues: { [name: string]: KeyValue },
        /**
         * Remaining column values.
         */
        restValues: { [name: string]: RdfTerm[] },
    }[],
}
