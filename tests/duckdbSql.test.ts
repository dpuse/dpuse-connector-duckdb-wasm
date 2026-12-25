// ── External Dependencies & Registrations
import type { Table } from 'apache-arrow';
import { describe, expect, it } from 'vitest';

// ── DPUse Framework
import type { ArrowColumn, QueryRecordsOptions } from '@dpuse/dpuse-shared';

// ── Local Framework
import { constructArrowTable, constructCreateTableSql, constructStoreQuery } from '@/duckdbSql';
import { constructLoadingTablePath, constructTableReference, fromStoredValue, resolveBatchRecordCount, type StoredColumn } from '@/duckdbSql';

// ── Constants ────────────────────────────────────────────────────────────────────────────────────────────────────────

const STORED_COLUMNS: StoredColumn[] = [
    { dataSubtypeId: undefined, dataTypeId: 'string' },
    { dataSubtypeId: 'integer', dataTypeId: 'numeric' },
    { dataSubtypeId: undefined, dataTypeId: 'boolean' },
    { dataSubtypeId: 'date', dataTypeId: 'temporal' },
    { dataSubtypeId: undefined, dataTypeId: 'unknown' }
];

// ── Tests ────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('constructCreateTableSql', () => {
    it('creates a column of the audited type for each column, named by position', () => {
        expect(constructCreateTableSql('my "view"', STORED_COLUMNS)).toBe('CREATE TABLE "my ""view""" (c0 VARCHAR, c1 BIGINT, c2 BOOLEAN, c3 DATE, c4 VARCHAR)');
    });
});

describe('constructTableReference', () => {
    it('names a table on its own in the default database, and with its database in another', () => {
        expect(constructTableReference('sales')).toBe('"sales"');
        expect(constructTableReference('/archive/sales')).toBe('"archive"."sales"');
        expect(constructCreateTableSql('/archive/sales', STORED_COLUMNS)).toMatch(/^CREATE TABLE "archive"\."sales" /u);
    });

    it('rejects a path that names its database wrongly', () => {
        expect(() => constructTableReference('/archive.db/sales')).toThrow("Encountered invalid store path '/archive.db/sales'.");
    });
});

describe('constructLoadingTablePath', () => {
    it('builds a load beside its object, in the same database', () => {
        expect(constructLoadingTablePath('sales')).toBe('_dpuse_loading_sales');
        expect(constructLoadingTablePath('/finance/sales')).toBe('/finance/_dpuse_loading_sales');
        expect(constructLoadingTablePath('/default/sales')).toBe('_dpuse_loading_sales');
    });
});

describe('resolveBatchRecordCount', () => {
    it('commits whole row groups, as many as 20 million values allow', () => {
        expect(resolveBatchRecordCount(136)).toBe(122_880); // WDICSV's width, one row group.
        expect(resolveBatchRecordCount(10)).toBe(16 * 122_880);
        expect(resolveBatchRecordCount(0)).toBe(162 * 122_880); // Counted as one value a record.
    });

    it('commits fewer records than a row group for a table too wide for one', () => {
        expect(resolveBatchRecordCount(1000)).toBe(20_000);
    });
});

describe('constructArrowTable', () => {
    it('builds typed columns, with nulls where values are missing', () => {
        const date = new Date('2026-10-28T00:00:00Z');
        const table = constructArrowTable(
            [
                ['Ünïcode', 3, true, date, 'ignored'],
                [null, null, false, null, null],
                ['', 2n, null, date, null]
            ],
            STORED_COLUMNS
        );
        const columnValues = (columnIndex: number): unknown[] => [0, 1, 2].map((rowIndex): unknown => table.getChildAt(columnIndex)?.get(rowIndex));

        expect(table.numRows).toBe(3);
        expect(columnValues(0)).toEqual(['Ünïcode', null, '']);
        expect(columnValues(1)).toEqual([3n, null, 2n]); // Whole numbers go in as 64-bit integers.
        expect(columnValues(2)).toEqual([true, false, null]);
        expect(columnValues(3)).toEqual([date.getTime(), null, date.getTime()]);
        expect(columnValues(4)).toEqual([null, null, null]);
    });
});

describe('constructArrowTable columns', () => {
    it('builds the same table from a chunk of columns as from the same values record by record', () => {
        const date = new Date('2026-10-28T00:00:00Z');
        const records = [
            ['Ünïcode', 3, true, date, 'ignored'],
            [null, null, false, null, null],
            ['', 2n, null, date, null]
        ];
        const columns = STORED_COLUMNS.map((_, columnIndex) => records.map((record) => record[columnIndex] ?? null));

        const recordTable = constructArrowTable(records, STORED_COLUMNS);
        const columnTable = constructArrowTable({ columns, recordCount: records.length }, STORED_COLUMNS);

        expect(columnTable.numRows).toBe(3);
        expect(describeRows(columnTable)).toEqual(describeRows(recordTable));
        expect(STORED_COLUMNS.map((_, columnIndex) => columnTable.getChildAt(columnIndex)?.nullCount)).toEqual(STORED_COLUMNS.map((_, columnIndex) => recordTable.getChildAt(columnIndex)?.nullCount));
    });
});

describe('constructArrowTable packed numbers', () => {
    it('takes a packed block of decimal numbers as the column, and reads it value by value for any other column', () => {
        const decimalColumns: StoredColumn[] = [{ dataSubtypeId: 'decimal', dataTypeId: 'numeric' }];
        const numbers = [1.5, null, -2, null, 0, 1e300];
        const packedColumn = { nullCount: 2, typeId: 'packedNumbers' as const, validity: new Uint8Array([0b11_0101]), values: new Float64Array([1.5, 0, -2, 0, 0, 1e300]) };
        const recordTable = constructArrowTable(
            numbers.map((value) => [value]),
            decimalColumns
        );

        const packedTable = constructArrowTable({ columns: [packedColumn], recordCount: numbers.length }, decimalColumns);
        const textTable = constructArrowTable({ columns: [packedColumn], recordCount: numbers.length }, [{ dataSubtypeId: undefined, dataTypeId: 'string' }]);

        expect(describeRows(packedTable)).toEqual(describeRows(recordTable));
        expect(packedTable.getChildAt(0)?.nullCount).toBe(2);
        expect(numbers.map((_, rowIndex): unknown => textTable.getChildAt(0)?.get(rowIndex))).toEqual(['1.5', null, '-2', null, '0', '1e+300']);
    });
});

describe('constructArrowTable Arrow columns', () => {
    const presence = { nullCount: 1, typeId: 'arrow' as const, validity: new Uint8Array([0b101]) };

    it('takes a column the parser made as Arrow keeps it as the column, and gives the same table as its values record by record', () => {
        const storedColumns: StoredColumn[] = [
            { dataSubtypeId: undefined, dataTypeId: 'string' },
            { dataSubtypeId: undefined, dataTypeId: 'boolean' },
            { dataSubtypeId: 'decimal', dataTypeId: 'numeric' },
            { dataSubtypeId: 'bigint', dataTypeId: 'numeric' },
            { dataSubtypeId: 'date', dataTypeId: 'temporal' },
            { dataSubtypeId: 'time', dataTypeId: 'temporal' },
            { dataSubtypeId: 'dateTime', dataTypeId: 'temporal' }
        ];
        const moment = new Date('2024-03-01T12:00:00Z');
        const records = [
            ['café', true, 1.5, 7n, moment, moment, moment],
            [null, null, null, null, null, null, null],
            ['ab', false, 2, 9_007_199_254_740_993n, new Date(-1000), new Date(-1000), new Date(-1000)]
        ];
        const columns: ArrowColumn[] = [
            { ...presence, arrowTypeId: 'utf-8', data: new TextEncoder().encode('caféab'), valueOffsets: new Int32Array([0, 5, 5, 7]) },
            { ...presence, arrowTypeId: 'bool', data: new Uint8Array([0b001]) },
            { ...presence, arrowTypeId: 'float64', data: new Float64Array([1.5, 0, 2]) },
            { ...presence, arrowTypeId: 'int64', data: new BigInt64Array([7n, 0n, 9_007_199_254_740_993n]) },
            { ...presence, arrowTypeId: 'dateDay', data: new Int32Array([19_783, 0, -1]) },
            { ...presence, arrowTypeId: 'timeMillisecond', data: new Int32Array([43_200_000, 0, 86_399_000]) },
            { ...presence, arrowTypeId: 'timestampMillisecond', data: new BigInt64Array([1_709_294_400_000n, 0n, -1000n]) }
        ];

        const recordTable = constructArrowTable(records, storedColumns);
        const arrowTable = constructArrowTable({ columns, recordCount: 3 }, storedColumns);

        expect(describeRows(arrowTable)).toEqual(describeRows(recordTable));
        expect(storedColumns.map((_, columnIndex) => arrowTable.getChildAt(columnIndex)?.nullCount)).toEqual(storedColumns.map(() => 1));
        expect(storedColumns.map((_, columnIndex) => String(arrowTable.getChildAt(columnIndex)?.type))).toEqual(storedColumns.map((_, columnIndex) => String(recordTable.getChildAt(columnIndex)?.type)));
    });

    it('refuses a column in another Arrow type than its column in the table takes', () => {
        const column: ArrowColumn = { ...presence, arrowTypeId: 'float64', data: new Float64Array([1.5, 0, 2]) };

        expect(() => constructArrowTable({ columns: [column], recordCount: 3 }, [{ dataSubtypeId: 'integer', dataTypeId: 'numeric' }])).toThrow("An Arrow column of type 'float64' does not fit a column of type 'BIGINT'.");
    });
});

describe('constructArrowTable text', () => {
    it('keeps text of any length and script, with nulls between values', () => {
        const longText = 'é😀 long '.repeat(500); // Far past the room a column of text starts with.
        const texts = ['a', null, longText, '', null, 'z'];
        const table = constructArrowTable(
            texts.map((text) => [text]),
            [{ dataSubtypeId: undefined, dataTypeId: 'string' }]
        );

        expect(texts.map((_, rowIndex): unknown => table.getChildAt(0)?.get(rowIndex))).toEqual(texts);
        expect(table.getChildAt(0)?.nullCount).toBe(2);
    });
});

describe('constructStoreQuery', () => {
    it('selects every column, with bound filter values and empty values sorted last', () => {
        const storeQuery = constructStoreQuery(
            STORED_COLUMNS,
            constructQuery({
                filters: [
                    { columnIndex: 0, operatorId: 'contains', value: '50%_off' },
                    { columnIndex: 3, operatorId: 'greaterThan', value: new Date(1000) },
                    { columnIndex: 2, operatorId: 'isEmpty', value: null }
                ],
                limit: 10,
                offset: 20,
                sorts: [{ columnIndex: 1, directionId: 'descending' }]
            })
        );

        expect(storeQuery.pageSql).toBe(
            String.raw`SELECT c0, c1, c2, c3, c4 FROM "sales" WHERE c0 ILIKE ? ESCAPE '\' AND c3 > CAST(epoch_ms(CAST(? AS BIGINT)) AS DATE) AND c2 IS NULL ORDER BY 2 DESC NULLS LAST LIMIT 10 OFFSET 20`
        );
        expect(storeQuery.values).toEqual([String.raw`%50\%\_off%`, 1000]);
        expect(storeQuery.countSql).toBe(
            String.raw`SELECT count(*) FROM (SELECT c0, c1, c2, c3, c4 FROM "sales" WHERE c0 ILIKE ? ESCAPE '\' AND c3 > CAST(epoch_ms(CAST(? AS BIGINT)) AS DATE) AND c2 IS NULL)`
        );
    });

    it('groups, with aggregates after the group values', () => {
        const storeQuery = constructStoreQuery(
            STORED_COLUMNS,
            constructQuery({
                aggregates: [
                    { columnIndex: undefined, functionId: 'count' },
                    { columnIndex: 1, functionId: 'average' },
                    { columnIndex: 3, functionId: 'maximum' }
                ],
                groupColumnIndexes: [0]
            })
        );

        expect(storeQuery.pageSql).toBe('SELECT c0, count(*), avg(c1), max(c3) FROM "sales" GROUP BY c0 LIMIT 100 OFFSET 0');
        expect(storeQuery.resultColumns).toEqual([STORED_COLUMNS[0], undefined, undefined, STORED_COLUMNS[3]]);
    });

    it('refuses a column that does not exist and a count that is not whole', () => {
        expect(() => constructStoreQuery(STORED_COLUMNS, constructQuery({ groupColumnIndexes: [5] }))).toThrow('Column 5 does not exist.');
        expect(() => constructStoreQuery(STORED_COLUMNS, constructQuery({ limit: 1.5 }))).toThrow('1.5 is not a valid count.');
    });
});

describe('fromStoredValue', () => {
    it('returns dates for timestamps and numbers for counts', () => {
        expect(fromStoredValue(1000, STORED_COLUMNS[3])).toEqual(new Date(1000));
        expect(fromStoredValue(36_672_123_000n, { dataSubtypeId: 'time', dataTypeId: 'temporal' })).toEqual(new Date(36_672_123));
        expect(fromStoredValue(5n, undefined)).toBe(5);
        expect(fromStoredValue(null, STORED_COLUMNS[0])).toBeNull();
        expect(fromStoredValue(true, STORED_COLUMNS[2])).toBe(true);
    });
});

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function constructQuery(options: Partial<QueryRecordsOptions>): QueryRecordsOptions {
    return { aggregates: [], columnConfigs: [], filters: [], groupColumnIndexes: [], limit: 100, offset: 0, path: 'sales', sorts: [], ...options };
}

// Each row of an Arrow table as text, so two tables can be compared whatever types their values have.
function describeRows(table: Table): string[] {
    return Array.from(table, (row: unknown) => JSON.stringify(row, stringifyBigInt));
}

function stringifyBigInt(_key: string, value: unknown): unknown {
    return typeof value === 'bigint' ? `${String(value)}n` : value;
}
