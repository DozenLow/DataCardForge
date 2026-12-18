/**
 * Workspace store behaviour.
 *
 * These tests lock in the interaction rules carried over from the Qt frontend:
 *   - one matrix card holds many files, switched by index,
 *   - a chart card is created from a column and registers a dependency,
 *   - switching the active file refreshes dependent charts,
 *   - a matrix with dependents cannot be closed,
 *   - everything round-trips through the workspace snapshot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MatrixData } from '../src/core/MatrixData.ts';
import { hasBackendCapability, useWorkspace } from '../src/ui/workspaceStore.ts';
import {
  isChartCard,
  isMatrixCard,
  type ChartCardModel,
  type FunctionCardModel,
  type MatrixCardModel,
} from '../src/ui/types.ts';
import { BackendClient, decodeMatrixFrame, type PortBindingDto } from '../src/backend/client.ts';
import { REGRESSION_SIGNATURE } from '../src/ui/migrate.ts';

/**
 * Build a matrix from row-major data, mirroring how a text file is laid out.
 * Column-oriented storage is an internal detail, so tests express data as rows.
 */
function matrix(rows: number[][], annotations: string[] = []): MatrixData {
  const mat = new MatrixData();
  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  for (let c = 0; c < columnCount; ++c) {
    mat.appendColumn(`Pos.${c + 1}`, rows.map((row) => row[c] ?? NaN));
    if (annotations[c]) mat.setColumnAnnotation(c, annotations[c]);
  }
  return mat;
}

const store = () => useWorkspace.getState();

beforeEach(() => {
  store().reset();
});

describe('addMatrixCard', () => {
  it('creates one card holding all given files', () => {
    const id = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1], [2]]) },
      { name: '2.txt', matrix: matrix([[3], [4]]) },
    ]);

    const card = store().cards.find((c) => c.id === id) as MatrixCardModel;
    expect(card.kind).toBe('matrix');
    expect(card.sources.map((s) => s.name)).toEqual(['1.txt', '2.txt']);
    expect(card.activeSource).toBe(0);
    expect(card.readOnly).toBe(true);
    expect(store().selectedId).toBe(id);
  });

  it('reuses a parse when the same bytes are opened again', () => {
    const identity = { size: 1024, lastModified: 1_700_000_000_000 };
    const first = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1], [2]]), identity },
    ]);
    const second = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1], [2]]), identity },
    ]);

    const a = store().cards.find((c) => c.id === first) as MatrixCardModel;
    const b = store().cards.find((c) => c.id === second) as MatrixCardModel;
    expect(b.sources[0].matrixId).toBe(a.sources[0].matrixId);
    expect(store().matrices.size).toBe(1);
  });

  it('does NOT reuse a parse for a different file that shares the name', () => {
    // The bug this locks out: `export.csv` overwritten daily. Keying the cache on the
    // file name returned yesterday's measurements under today's label — silently stale
    // data in a scientific tool. Identity is the bytes, never the label.
    const cardA = store().addMatrixCard([
      { name: 'export.csv', matrix: matrix([[1], [2]]), identity: { size: 100, lastModified: 1 } },
    ]);
    const cardB = store().addMatrixCard([
      { name: 'export.csv', matrix: matrix([[9], [9]]), identity: { size: 250, lastModified: 2 } },
    ]);

    const a = store().cards.find((c) => c.id === cardA) as MatrixCardModel;
    const b = store().cards.find((c) => c.id === cardB) as MatrixCardModel;
    expect(b.sources[0].matrixId).not.toBe(a.sources[0].matrixId);
    expect(store().matrices.size).toBe(2);
    // Each card keeps its own values.
    expect(store().matrices.get(b.sources[0].matrixId)!.cell(0, 0)).toBe(9);
    expect(store().matrices.get(a.sources[0].matrixId)!.cell(0, 0)).toBe(1);
  });

  it('treats an entry with no identity as unshareable', () => {
    // Programmatically built tables and restored snapshots have no backing bytes, so
    // they must not be deduplicated against each other by coincidence of name.
    store().addMatrixCard([{ name: 'x.txt', matrix: matrix([[1]]) }]);
    store().addMatrixCard([{ name: 'x.txt', matrix: matrix([[2]]) }]);
    expect(store().matrices.size).toBe(2);
  });

  it('places each new card at a different offset', () => {
    const a = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1]]) }]);
    const b = store().addMatrixCard([{ name: 'b.txt', matrix: matrix([[1]]) }]);
    const cardA = store().cards.find((c) => c.id === a)!;
    const cardB = store().cards.find((c) => c.id === b)!;
    expect(cardB.x).not.toBe(cardA.x);
    expect(cardB.z).toBeGreaterThan(cardA.z);
  });
});

describe('addChartCard', () => {
  it('creates a chart from a column and registers the dependency', () => {
    const matrixId = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1, 2], [3, 4]], ['a', 'b']) },
    ]);
    const chartId = store().addChartCard(matrixId, 1)!;

    const card = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(card.kind).toBe('chart');
    expect(card.config.sources).toHaveLength(1);
    expect(card.config.sources[0].raw).toEqual([2, 4]);
    expect(card.config.sources[0].label).toBe('Pos.2 b');

    const matrixCard = store().cards.find((c) => c.id === matrixId) as MatrixCardModel;
    expect(matrixCard.sources[0].matrixId).toBe(1);
    // The dependency is registered against the matrix *card*, not the parsed matrix.
    expect(store().dependencies.getDependents(matrixId)).toEqual([chartId]);
  });

  it('refuses an out-of-range column', () => {
    const cardId = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1]]) }]);
    expect(store().addChartCard(cardId, 5)).toBeNull();
    expect(store().addChartCard(999, 0)).toBeNull();
  });

  it('registers a categorical factor source as an independent chart input', () => {
    const table = matrix([[1, 2, 0], [3, 4, 1]], ['x', 'y', 'group']);
    table.setColumnCategories(2, ['control', 'treated']);
    const matrixCardId = store().addMatrixCard([{ name: 'tidy.csv', matrix: table }]);
    const chartId = store().addChartCard(matrixCardId, 0, 'scatter')!;
    const factor = {
      matrixId: 1,
      columnIndex: 2,
      label: 'group',
      raw: [0, 1],
      categories: ['control', 'treated'],
    };
    store().setChartConfig(chartId, {
      factorSource: factor,
      factorMapping: { color: true, shape: false, facet: false, heatmapStrip: false },
    });

    const chart = store().cards.find((card) => card.id === chartId) as ChartCardModel;
    expect(chart.inputs.map((input) => input.portId)).toContain('factor');
    expect(chart.config.factorSource).toEqual(factor);
    expect(store().dependencies.getDependents(matrixCardId)).toEqual([chartId]);
  });

  it('creates, computes, and pulls a hidden chart-analysis node', async () => {
    const registrations = vi.spyOn(BackendClient.prototype, 'registerMatrix').mockResolvedValue({
      ok: true,
      matrixId: 41,
      revision: 1,
    });
    const create = vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
      ok: true,
      nodeId: 77,
      resultMatrixId: 101,
      resultMatrixIds: [101, 102],
      signatureId: 'builtin:chart-analysis',
      state: 'dirty',
    });
    const patch = vi.spyOn(BackendClient.prototype, 'patchNode').mockResolvedValue({
      ok: true,
      nodeId: 77,
      state: 'dirty',
    });
    const compute = vi.spyOn(BackendClient.prototype, 'computeNode').mockResolvedValue({
      ok: true,
      state: 'done',
      resultMatrixIds: [101, 102],
    });
    const window = vi.spyOn(BackendClient.prototype, 'window').mockImplementation(
      async (id: number) => {
        if (id === 101) {
          return {
            ok: true,
            rows: 1,
            columns: 14,
            totalRows: 1,
            totalCols: 14,
            names: [
              'Pos.1 n', 'Pos.2 dropped', 'Pos.3 parameterCount', 'Pos.4 r2',
              'Pos.5 sse', 'Pos.6 residualStandardError', 'Pos.7 slope',
              'Pos.8 intercept', 'Pos.9 a', 'Pos.10 b', 'Pos.11 c',
              'Pos.12 d', 'Pos.13 lod', 'Pos.14 loq',
            ],
            data: [
              new Float64Array([4]), new Float64Array([0]), new Float64Array([2]),
              new Float64Array([0.99]), new Float64Array([0.4]), new Float64Array([0.5]),
              new Float64Array([2]), new Float64Array([0]), new Float64Array([2]),
              new Float64Array([0]), new Float64Array([NaN]), new Float64Array([NaN]),
              new Float64Array([0.825]), new Float64Array([2.5]),
            ],
          };
        }
        return {
          ok: true,
          rows: 4,
          columns: 11,
          totalRows: 4,
          totalCols: 11,
          names: [
            'Pos.1 x', 'Pos.2 y', 'Pos.3 fitted', 'Pos.4 residual',
            'Pos.5 standardizedResidual', 'Pos.6 confidenceLower',
            'Pos.7 confidenceUpper', 'Pos.8 predictionLower',
            'Pos.9 predictionUpper', 'Pos.10 qqTheoretical', 'Pos.11 qqResidual',
          ],
          data: [
            new Float64Array([1, 2, 3, 4]),
            new Float64Array([2, 4, 6, 8]),
            new Float64Array([2, 4, 6, 8]),
            new Float64Array([0, 0, 0, 0]),
            new Float64Array([0, 0, 0, 0]),
            new Float64Array([1.8, 3.8, 5.8, 7.8]),
            new Float64Array([2.2, 4.2, 6.2, 8.2]),
            new Float64Array([1.5, 3.5, 5.5, 7.5]),
            new Float64Array([2.5, 4.5, 6.5, 8.5]),
            new Float64Array([-1, -0.3, 0.3, 1]),
            new Float64Array([-0.2, 0, 0, 0.2]),
          ],
        };
      },
    );
    try {
      const matrixId = store().addMatrixCard([
        { name: 'fit.csv', matrix: matrix([[1, 2], [2, 4], [3, 6], [4, 8]]) },
      ]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const chartId = store().addChartCard(matrixId, 0, 'scatter')!;
      store().setChartConfig(chartId, {
        analysis: {
          model: 'linear',
          throughOrigin: false,
          weighting: 'none',
          initial: null,
          lower: null,
          upper: null,
          confidence: 0.95,
          bands: 'both',
        },
      });

      await store().runChartAnalysis(chartId);
      expect(create).toHaveBeenCalledWith(
        [
          { portId: 'x', varName: 'x', mode: 'cell', sourceMatrixId: 41, columnIndex: 0 },
          { portId: 'y', varName: 'y', mode: 'cell', sourceMatrixId: 41, columnIndex: 1 },
        ],
        {
          signatureId: 'builtin:chart-analysis',
          params: {
            model: 'linear',
            throughOrigin: false,
            weighting: 'none',
            confidence: 0.95,
          },
        },
      );
      expect(compute).toHaveBeenCalledWith(77);
      expect(window).toHaveBeenCalledTimes(2);
      expect(store().chartAnalyses[chartId]).toMatchObject({
        nodeId: 77,
        state: 'done',
        resultMatrixIds: [101, 102],
      });
      expect(store().chartAnalyses[chartId].output?.summary.r2).toBe(0.99);
      expect(store().chartAnalyses[chartId].output?.residual).toEqual([0, 0, 0, 0]);

      await store().runChartAnalysis(chartId);
      expect(patch).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      registrations.mockRestore();
      create.mockRestore();
      patch.mockRestore();
      compute.mockRestore();
      window.mockRestore();
    }
  });

  it('keeps the backend\'s reason when a fit is refused instead of inventing one', async () => {
    // `POST /compute` answers 200 with `state:"error"` when the fit refuses — `ok` only says
    // the request was answered. Reading on past that point fetched two empty matrices and
    // reported "internalError outputSchema", which described the client, not the data.
    const registrations = vi.spyOn(BackendClient.prototype, 'registerMatrix').mockResolvedValue({
      ok: true,
      matrixId: 41,
      revision: 1,
    });
    const create = vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
      ok: true,
      nodeId: 77,
      resultMatrixId: 101,
      resultMatrixIds: [101, 102],
      signatureId: 'builtin:chart-analysis',
      state: 'dirty',
    });
    const compute = vi.spyOn(BackendClient.prototype, 'computeNode').mockResolvedValue({
      ok: true,
      state: 'error',
      code: 'fitFailed',
      params: { reason: 'tooFewPoints' },
      resultMatrixIds: [101, 102],
    });
    const window = vi.spyOn(BackendClient.prototype, 'window');
    try {
      const matrixId = store().addMatrixCard([
        { name: 'short.csv', matrix: matrix([[1, 2], [2, 4], [3, 9], [4, 17]]) },
      ]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const chartId = store().addChartCard(matrixId, 0, 'scatter')!;
      store().setChartConfig(chartId, {
        analysis: {
          model: '4pl',
          throughOrigin: false,
          weighting: 'none',
          initial: null,
          lower: null,
          upper: null,
          confidence: 0.95,
          bands: 'both',
        },
      });

      await store().runChartAnalysis(chartId);

      expect(store().chartAnalyses[chartId]).toMatchObject({
        state: 'error',
        code: 'fitFailed',
        params: { reason: 'tooFewPoints' },
      });
      // The honest failure must not turn into a read of results that were never produced.
      expect(window).not.toHaveBeenCalled();
      expect(store().chartAnalyses[chartId].output).toBeUndefined();
    } finally {
      registrations.mockRestore();
      create.mockRestore();
      compute.mockRestore();
      window.mockRestore();
    }
  });

  it('keeps the backend\'s reason when a filter is refused', async () => {
    const registrations = vi.spyOn(BackendClient.prototype, 'registerMatrix').mockResolvedValue({
      ok: true,
      matrixId: 51,
      revision: 1,
    });
    const create = vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
      ok: true,
      nodeId: 88,
      resultMatrixIds: [201, 202],
      signatureId: 'builtin:chart-filter',
      state: 'dirty',
    });
    const compute = vi.spyOn(BackendClient.prototype, 'computeNode').mockResolvedValue({
      ok: true,
      state: 'error',
      code: 'filterFailed',
      params: { reason: 'nonUniformX' },
      resultMatrixIds: [201, 202],
    });
    const window = vi.spyOn(BackendClient.prototype, 'window');
    try {
      const matrixId = store().addMatrixCard([
        { name: 'jitter.csv', matrix: matrix([[1, 2], [3, 4], [4, 8], [9, 16]]) },
      ]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const chartId = store().addChartCard(matrixId, 0, 'line')!;
      store().setChartConfig(chartId, {
        displayFilter: { mode: 'lowpass', cutoffHz: 1, order: 4, sampleRateHz: null, overlayRaw: true },
      });

      await store().runChartFilter(chartId);

      expect(store().chartFilters[chartId]).toMatchObject({
        state: 'error',
        code: 'filterFailed',
        params: { reason: 'nonUniformX' },
      });
      expect(window).not.toHaveBeenCalled();
    } finally {
      registrations.mockRestore();
      create.mockRestore();
      compute.mockRestore();
      window.mockRestore();
    }
  });

  it('keeps a display-filter node separate from the fit node', async () => {
    const registrations = vi.spyOn(BackendClient.prototype, 'registerMatrix').mockResolvedValue({
      ok: true,
      matrixId: 51,
      revision: 1,
    });
    const create = vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
      ok: true,
      nodeId: 88,
      resultMatrixId: 201,
      resultMatrixIds: [201, 202],
      signatureId: 'builtin:chart-filter',
      state: 'dirty',
    });
    const patch = vi.spyOn(BackendClient.prototype, 'patchNode').mockResolvedValue({
      ok: true,
      nodeId: 88,
      state: 'dirty',
    });
    vi.spyOn(BackendClient.prototype, 'computeNode').mockResolvedValue({
      ok: true,
      state: 'done',
      resultMatrixIds: [201, 202],
    });
    const deleteNode = vi.spyOn(BackendClient.prototype, 'deleteNode').mockResolvedValue({
      ok: true,
    });
    const window = vi.spyOn(BackendClient.prototype, 'window').mockImplementation(
      async (id: number) => {
        if (id === 201) {
          return {
            ok: true,
            rows: 1,
            columns: 7,
            totalRows: 1,
            totalCols: 7,
            names: [
              'Pos.1 n', 'Pos.2 dropped', 'Pos.3 sampleRateHz',
              'Pos.4 cutoffHz', 'Pos.5 order', 'Pos.6 trendSlope',
              'Pos.7 trendIntercept',
            ],
            data: [
              new Float64Array([4]), new Float64Array([0]),
              new Float64Array([10]), new Float64Array([2]),
              new Float64Array([4]), new Float64Array([NaN]),
              new Float64Array([NaN]),
            ],
          };
        }
        return {
          ok: true,
          rows: 4,
          columns: 4,
          totalRows: 4,
          totalCols: 4,
          names: ['Pos.1 x', 'Pos.2 raw', 'Pos.3 filtered', 'Pos.4 trend'],
          data: [
            new Float64Array([0.1, 0.2, 0.3, 0.4]),
            new Float64Array([1, 5, 2, 8]),
            new Float64Array([2, 3, 4, 5]),
            new Float64Array([0, 0, 0, 0]),
          ],
        };
      },
    );
    try {
      const matrixId = store().addMatrixCard([
        { name: 'signal.csv', matrix: matrix([[1], [5], [2], [8]]) },
      ]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const chartId = store().addChartCard(matrixId, 0, 'line')!;
      store().setChartConfig(chartId, {
        displayFilter: {
          mode: 'lowpass',
          cutoffHz: 2,
          order: 4,
          sampleRateHz: 10,
          overlayRaw: true,
        },
      });

      await store().runChartFilter(chartId);
      expect(registrations).toHaveBeenCalled();
      expect(create).toHaveBeenCalledWith(
        [{ portId: 'y', varName: 'y', mode: 'cell', sourceMatrixId: 51, columnIndex: 0 }],
        {
          signatureId: 'builtin:chart-filter',
          params: { mode: 'lowpass', cutoffHz: 2, order: 4, sampleRateHz: 10 },
        },
      );
      expect(store().chartFilters[chartId]).toMatchObject({
        nodeId: 88,
        state: 'done',
        resultMatrixIds: [201, 202],
      });
      expect(window).toHaveBeenCalledTimes(2);
      expect(store().chartFilters[chartId].output?.filtered).toEqual([2, 3, 4, 5]);

      store().setChartConfig(chartId, {
        displayFilter: {
          ...(store().cards.find((card) => card.id === chartId) as ChartCardModel)
            .config.displayFilter!,
          overlayRaw: false,
        },
      });
      expect(store().chartFilters[chartId].state).toBe('done');
      expect(store().chartFilters[chartId].output?.filtered).toEqual([2, 3, 4, 5]);

      store().setChartConfig(chartId, {
        xAxisSource: {
          matrixId: 1,
          columnIndex: 0,
          label: 'Pos.1',
          raw: [1, 2, 3, 4],
        },
      });
      expect(store().chartFilters[chartId].state).toBe('dirty');
      expect(store().chartFilters[chartId].output).toBeUndefined();

      await store().runChartFilter(chartId);
      expect(patch).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(store().removeCard(chartId)).toBe(true);
      expect(deleteNode).toHaveBeenCalledWith(88);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('setActiveSource refreshes dependent charts', () => {
  it('pushes the new file data into charts reading that matrix', () => {
    const cardId = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1, 2], [3, 4]]) },
      { name: '2.txt', matrix: matrix([[10, 20], [30, 40]]) },
    ]);
    const chartId = store().addChartCard(cardId, 0)!;
    const before = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(before.config.sources[0].raw).toEqual([1, 3]);

    store().setActiveSource(cardId, 1);

    const after = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(after.config.sources[0].raw).toEqual([10, 30]);
  });

  it('keeps the old data when the column no longer exists', () => {
    const cardId = store().addMatrixCard([
      { name: 'wide.txt', matrix: matrix([[1, 2, 3], [4, 5, 6]]) },
      { name: 'narrow.txt', matrix: matrix([[7], [8]]) },
    ]);
    const chartId = store().addChartCard(cardId, 2)!;

    store().setActiveSource(cardId, 1);

    const chart = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    // Column 2 is gone in the narrow file: the line keeps its previous values but
    // follows the newly active matrix so a later switch back stays consistent.
    expect(chart.config.sources[0].raw).toEqual([3, 6]);
    expect(chart.config.sources[0].matrixId).toBe(2);
    expect(chart.config.sources[0].label).toBe('Pos.3');
  });

  it('refreshes factor codes and labels with the active file', () => {
    const first = matrix([[1, 2, 0], [3, 4, 1]], ['x', 'y', 'group']);
    first.setColumnCategories(2, ['control', 'treated']);
    const second = matrix([[5, 6, 1], [7, 8, 0]], ['x', 'y', 'group']);
    second.setColumnCategories(2, ['treated', 'control']);
    const cardId = store().addMatrixCard([
      { name: 'first.csv', matrix: first },
      { name: 'second.csv', matrix: second },
    ]);
    const chartId = store().addChartCard(cardId, 0, 'scatter')!;
    store().setChartConfig(chartId, {
      factorSource: {
        matrixId: 1,
        columnIndex: 2,
        label: 'group',
        raw: [0, 1],
        categories: ['control', 'treated'],
      },
    });

    store().setActiveSource(cardId, 1);
    const chart = store().cards.find((entry) => entry.id === chartId) as ChartCardModel;

    expect(chart.config.factorSource?.matrixId).toBe(2);
    expect(chart.config.factorSource?.raw).toEqual([1, 0]);
    expect(chart.config.factorSource?.categories).toEqual(['treated', 'control']);
  });

  it('ignores an invalid or unchanged index', () => {
    const cardId = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1]]) }]);
    store().setActiveSource(cardId, 0);
    store().setActiveSource(cardId, 99);
    const card = store().cards.find((c) => c.id === cardId) as MatrixCardModel;
    expect(card.activeSource).toBe(0);
  });
});

describe('close rules', () => {
  it('allows closing a matrix card that nothing depends on', () => {
    const cardId = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1]]) }]);
    expect(store().removeCard(cardId)).toBe(true);
    expect(store().cards).toHaveLength(0);
    expect(store().matrices.size).toBe(0);
  });

  it('refuses to close a matrix that still feeds a chart, and flags the block', () => {
    const cardId = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1, 2]]) }]);
    store().addChartCard(cardId, 0);
    const nonceBefore = store().blockNonce;

    expect(store().removeCard(cardId)).toBe(false);
    expect(store().cards).toHaveLength(2);
    expect(store().blockedCardId).toBe(cardId);
    expect(store().blockNonce).toBe(nonceBefore + 1);
  });

  it('allows the close once the dependent chart is gone', () => {
    const cardId = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1, 2]]) }]);
    const chartId = store().addChartCard(cardId, 0)!;

    expect(store().removeCard(chartId)).toBe(true);
    expect(store().removeCard(cardId)).toBe(true);
    expect(store().cards).toHaveLength(0);
    // The parsed matrix is released with its last owner.
    expect(store().matrices.size).toBe(0);
  });

  it('keeps a shared matrix alive until its last owning card closes', () => {
    // Two cards over the same bytes share one parsed matrix id.
    const identity = { size: 64, lastModified: 99 };
    const entries = () => [{ name: '1.txt', matrix: matrix([[1, 2]]), identity }];
    const first = store().addMatrixCard(entries());
    const second = store().addMatrixCard(entries());
    expect(store().matrices.size).toBe(1);

    expect(store().removeCard(first)).toBe(true);
    expect(store().matrices.size).toBe(1);

    expect(store().removeCard(second)).toBe(true);
    expect(store().matrices.size).toBe(0);
  });

  it('prunes the identity cache so re-dropping the file re-parses it', () => {
    const identity = { size: 64, lastModified: 99 };
    const first = store().addMatrixCard([
      { name: 'a.txt', matrix: matrix([[1]]), identity },
    ]);
    store().removeCard(first);

    // Same bytes again must NOT alias to the freed matrix.
    const again = store().addMatrixCard([
      { name: 'a.txt', matrix: matrix([[7]]), identity },
    ]);
    const card = store().cards.find((c) => c.id === again) as MatrixCardModel;
    expect(store().matrices.get(card.sources[0].matrixId)!.cell(0, 0)).toBe(7);
  });
});

describe('blockCard', () => {
  it('bumps the nonce so repeated refusals re-trigger the blink', () => {
    const cardId = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1]]) }]);
    const before = store().blockNonce;
    store().blockCard(cardId);
    store().blockCard(cardId);
    expect(store().blockNonce).toBe(before + 2);
    expect(store().selectedId).toBe(cardId);
  });
});

describe('setBounds', () => {
  it('clamps to the minimum card size', () => {
    const id = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1]]) }]);
    store().setBounds(id, { x: 5, y: 6, width: 10, height: 10 });
    const card = store().cards.find((c) => c.id === id)!;
    expect(card.x).toBe(5);
    expect(card.width).toBeGreaterThanOrEqual(280);
    expect(card.height).toBeGreaterThanOrEqual(180);
  });

  it('ignores sub-pixel noise so drag handlers cannot loop', () => {
    const id = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1]]) }]);
    const before = store().cards.find((c) => c.id === id)!;
    store().setBounds(id, {
      x: before.x + 0.001,
      y: before.y,
      width: before.width,
      height: before.height,
    });
    const after = store().cards.find((c) => c.id === id)!;
    expect(after).toBe(before); // identical object reference => no re-render
  });
});

describe('tile and cascade', () => {
  it('lays cards out in a grid that fits the viewport', () => {
    for (let i = 0; i < 4; ++i) {
      store().addMatrixCard([{ name: `${i}.txt`, matrix: matrix([[1]]) }]);
    }
    store().tileCards(1200, 800);
    const cards = store().cards;
    expect(new Set(cards.map((c) => `${c.x}:${c.y}`)).size).toBe(4);
    for (const card of cards) {
      expect(card.x + card.width).toBeLessThanOrEqual(1200);
      expect(card.y + card.height).toBeLessThanOrEqual(800);
    }
  });

  it('cascades with a fixed offset per card', () => {
    for (let i = 0; i < 3; ++i) {
      store().addMatrixCard([{ name: `${i}.txt`, matrix: matrix([[1]]) }]);
    }
    store().cascadeCards();
    const cards = store().cards;
    expect(cards[0].x).toBe(24);
    expect(cards[1].x).toBe(52);
    expect(cards[2].z).toBe(3);
  });
});

describe('snapshot round-trip', () => {
  it('keeps a unique non-Pos position name and its annotation', () => {
    const source = new MatrixData();
    source.appendColumn('Inlet', [1, 2]);
    source.setColumnAnnotation(0, 'temp');
    store().addMatrixCard([{ name: 'custom.csv', matrix: source }]);
    const snapshot = store().toSnapshot();
    store().reset();
    store().loadSnapshot(snapshot);
    const matrixId = [...store().matrices.keys()][0];
    expect(store().matrices.get(matrixId)?.column(0).posName).toBe('Inlet');
    expect(store().matrices.get(matrixId)?.column(0).annotation).toBe('temp');
  });

  it('falls back to Pos.N when custom position names collide', () => {
    const source = new MatrixData();
    source.appendColumn('inlet', [1, 2]);
    source.appendColumn('Inlet', [3, 4]);
    source.setColumnAnnotation(1, 'second');
    store().addMatrixCard([{ name: 'dupes.csv', matrix: source }]);
    const snapshot = store().toSnapshot();
    store().reset();
    store().loadSnapshot(snapshot);
    const matrixId = [...store().matrices.keys()][0];
    const restored = store().matrices.get(matrixId)!;
    expect(restored.column(0).posName).toBe('Pos.1');
    expect(restored.column(0).annotation).toBe('inlet');
    expect(restored.column(1).posName).toBe('Pos.2');
    expect(restored.column(1).annotation).toBe('second');
  });

  it('rejects a position name that is not one identifier token, naming its location', () => {
    const source = new MatrixData();
    source.appendColumn('Inlet temp', [1, 2]);
    store().addMatrixCard([{ name: 'bad.csv', matrix: source }]);
    const snapshot = store().toSnapshot();
    store().reset();
    expect(() => store().loadSnapshot(snapshot)).toThrow(
      /matrix #\d+ "bad\.csv", column 1: position name "Inlet temp" is not a single identifier token/,
    );
  });

  it('persists categorical label dictionaries alongside numeric codes', () => {
    const source = new MatrixData();
    source.appendColumn('Pos.1', [0, 1, 0]);
    source.setColumnAnnotation(0, 'group');
    source.setColumnCategories(0, ['control', 'treated']);
    const cardId = store().addMatrixCard([{ name: 'groups.csv', matrix: source }]);

    const snapshot = store().toSnapshot();
    store().reset();
    store().loadSnapshot(snapshot);

    const restoredCard = store().cards.find((card) => card.id === cardId);
    expect(restoredCard && isMatrixCard(restoredCard)).toBe(true);
    const matrixId = isMatrixCard(restoredCard!)
      ? restoredCard.sources[0].matrixId
      : -1;
    const restored = store().matrices.get(matrixId)!;
    expect(restored.column(0).data).toEqual([0, 1, 0]);
    expect(restored.column(0).categories).toEqual(['control', 'treated']);
  });

  it('restores cards, matrices and the dependency graph', () => {
    const cardId = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1, 2], [3, 4]], ['a', 'b']) },
    ]);
    store().addChartCard(cardId, 0);
    store().setSmoothing(2, { mode: 'median', window: 5, alpha: 0.4, degree: 3 });

    const snapshot = store().toSnapshot();
    store().reset();
    expect(store().cards).toHaveLength(0);

    store().loadSnapshot(snapshot);

    expect(store().cards).toHaveLength(2);
    expect(store().matrices.size).toBe(1);

    const restoredMatrix = store().matrices.get(1)!;
    expect(restoredMatrix.cell(1, 1)).toBe(4);
    expect(restoredMatrix.column(1).annotation).toBe('b');

    const chart = store().cards.find((c) => isChartCard(c)) as ChartCardModel;
    expect(chart.config.sources[0].raw).toEqual([1, 3]);
    expect(chart.smoothing.mode).toBe('median');
    expect(chart.smoothing.window).toBe(5);

    // The dependency graph is rebuilt from the restored lines.
    const matrixCard = store().cards.find((c) => isMatrixCard(c)) as MatrixCardModel;
    expect(store().dependencies.getDependents(matrixCard.id)).toEqual([chart.id]);
  });

  it('serialises cleanly to JSON', () => {
    store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1.5, 2.5]]) }]);
    const text = JSON.stringify(store().toSnapshot());
    expect(text).not.toContain('Infinity');
    expect(JSON.parse(text).version).toBe(2);
  });

  it('round-trips the column dock state and the chart→matrix edge', () => {
    const matrixCardId = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1, 2, 3], [4, 5, 6]]) },
    ]);
    const chartId = store().addChartCard(matrixCardId, 0)!;
    const matrixId = (store().cards.find((c) => c.id === matrixCardId) as MatrixCardModel).sources[0].matrixId;
    store().addChartSource(chartId, matrixId, 1); // second column of the same owner
    store().setChartColumnPanel(chartId, true);

    const snapshot = store().toSnapshot();
    store().reset();
    expect(store().cards).toHaveLength(0);

    store().loadSnapshot(snapshot);

    const chart = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(chart.columnPanelOpen).toBe(true);
    expect(chart.config.sources).toHaveLength(2);
    // The card-level edge is rebuilt from the restored sources.
    expect(store().dependencies.getDependents(matrixCardId)).toEqual([chartId]);
    expect(store().dependencies.edgeCount()).toBe(1);

    // A snapshot written before the dock existed (no columnPanelOpen field) still loads,
    // with the flag normalised to false.
    const stripped = store().toSnapshot();
    for (const card of stripped.cards) {
      if (isChartCard(card)) delete (card as ChartCardModel).columnPanelOpen;
    }
    store().reset();
    store().loadSnapshot(stripped);
    expect((store().cards.find((c) => c.id === chartId) as ChartCardModel).columnPanelOpen).toBe(false);
    expect(store().dependencies.getDependents(matrixCardId)).toEqual([chartId]);
  });
});

// ── card-level connection lines: the store owns the chart→matrix-card edges ──
describe('addChartSource', () => {
  it('attaches a column and registers the chart→matrix-card edge', () => {
    const matrixCardId = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1, 2, 3], [4, 5, 6]]) },
    ]);
    const chartId = store().addChartCard(matrixCardId, 0)!;
    const matrixId = (store().cards.find((c) => c.id === matrixCardId) as MatrixCardModel).sources[0].matrixId;

    store().addChartSource(chartId, matrixId, 2);

    const chart = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(chart.config.sources).toHaveLength(2);
    expect(chart.config.sources[1].raw).toEqual([3, 6]);
    // One card-level edge: the owning matrix card is the dependents' target.
    expect(store().dependencies.hasDependents(matrixCardId)).toBe(true);
    expect(store().dependencies.getDependents(matrixCardId)).toEqual([chartId]);
    expect(store().dependencies.edgeCount()).toBe(1);
  });

  it('adds no duplicate source and no duplicate edge for the same column', () => {
    const matrixCardId = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1, 2, 3], [4, 5, 6]]) },
    ]);
    const chartId = store().addChartCard(matrixCardId, 0)!;
    const matrixId = (store().cards.find((c) => c.id === matrixCardId) as MatrixCardModel).sources[0].matrixId;

    store().addChartSource(chartId, matrixId, 1);
    store().addChartSource(chartId, matrixId, 1); // attaching twice is a no-op

    const chart = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(chart.config.sources).toHaveLength(2);
    expect(store().dependencies.edgeCount()).toBe(1);
    expect(store().dependencies.getDependents(matrixCardId)).toEqual([chartId]);
  });

  it('refuses a source whose matrix is unknown, adding neither source nor edge', () => {
    const matrixCardId = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1, 2]]) },
    ]);
    const chartId = store().addChartCard(matrixCardId, 0)!;

    store().addChartSource(chartId, 999999, 0);

    const chart = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(chart.config.sources).toHaveLength(1);
    expect(store().dependencies.edgeCount()).toBe(1); // only the addChartCard edge
    expect(store().dependencies.getDependents(matrixCardId)).toEqual([chartId]);
  });
});

describe('removeChartSource', () => {
  it("drops the edge when the owner's last attached source is removed", () => {
    const ownerA = store().addMatrixCard([
      { name: 'a.txt', matrix: matrix([[1, 2]]) },
    ]);
    const ownerB = store().addMatrixCard([
      { name: 'b.txt', matrix: matrix([[7]]) },
    ]);
    const chartId = store().addChartCard(ownerA, 0)!;
    const matrixA = (store().cards.find((c) => c.id === ownerA) as MatrixCardModel).sources[0].matrixId;
    const matrixB = (store().cards.find((c) => c.id === ownerB) as MatrixCardModel).sources[0].matrixId;
    // A second source from another owner keeps the chart above its one-column floor,
    // so removing the last A source is allowed.
    store().addChartSource(chartId, matrixB, 0);

    expect(store().dependencies.getDependents(ownerA)).toEqual([chartId]);
    expect(store().dependencies.hasDependents(ownerB)).toBe(true);

    store().removeChartSource(chartId, matrixA, 0);

    const chart = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(chart.config.sources.map((s) => s.matrixId)).toEqual([matrixB]);
    expect(chart.config.xAxisSource).toBeNull();
    expect(store().dependencies.hasDependents(ownerA)).toBe(false);
    expect(store().dependencies.getDependents(ownerB)).toEqual([chartId]);
    expect(store().dependencies.edgeCount()).toBe(1);
  });

  it('keeps the edge while a source or the X axis still reads the owner, drops it otherwise', () => {
    const ownerA = store().addMatrixCard([
      { name: 'a.txt', matrix: matrix([[1, 2, 3], [4, 5, 6]]) },
    ]);
    const ownerB = store().addMatrixCard([
      { name: 'b.txt', matrix: matrix([[7]]) },
    ]);
    const chartId = store().addChartCard(ownerA, 0)!;
    const matrixA = (store().cards.find((c) => c.id === ownerA) as MatrixCardModel).sources[0].matrixId;
    const matrixB = (store().cards.find((c) => c.id === ownerB) as MatrixCardModel).sources[0].matrixId;
    store().addChartSource(chartId, matrixA, 1); // two sources of the same matrix
    store().addChartSource(chartId, matrixB, 0); // keeps the floor satisfied after the last A removal
    const columnA1 = store().matrices.get(matrixA)!.column(1);
    store().setChartConfig(chartId, {
      xAxisSource: {
        matrixId: matrixA,
        columnIndex: 1,
        label: columnA1.posName,
        raw: columnA1.data.slice(),
      },
    });

    // Remove the first source: the second one still reads the owner → edge stays.
    store().removeChartSource(chartId, matrixA, 0);
    expect(store().dependencies.hasDependents(ownerA)).toBe(true);

    // Remove the second source: the X axis pointed at it and is invalidated with it, so
    // nothing of the owner's matrices is left → edge gone.
    store().removeChartSource(chartId, matrixA, 1);
    const chart = store().cards.find((c) => c.id === chartId) as ChartCardModel;
    expect(chart.config.sources.map((s) => s.matrixId)).toEqual([matrixB]);
    expect(chart.config.xAxisSource).toBeNull();
    expect(store().dependencies.hasDependents(ownerA)).toBe(false);
    expect(store().dependencies.edgeCount()).toBe(1); // only the B edge remains
  });
});

describe('setChartColumnPanel', () => {
  it('defaults to false on creation and flips on the matching chart card only', () => {
    const matrixCardId = store().addMatrixCard([
      { name: '1.txt', matrix: matrix([[1, 2]]) },
    ]);
    const chartId = store().addChartCard(matrixCardId, 0)!;
    expect((store().cards.find((c) => c.id === chartId) as ChartCardModel).columnPanelOpen).toBe(false);

    store().setChartColumnPanel(chartId, true);
    expect((store().cards.find((c) => c.id === chartId) as ChartCardModel).columnPanelOpen).toBe(true);

    store().setChartColumnPanel(chartId, false);
    expect((store().cards.find((c) => c.id === chartId) as ChartCardModel).columnPanelOpen).toBe(false);

    // A matrix card never gains a dock state, and an unknown id is a no-op.
    store().setChartColumnPanel(matrixCardId, true);
    store().setChartColumnPanel(999, true);
    expect(store().cards).toHaveLength(2);
    expect((store().cards.find((c) => c.id === matrixCardId) as MatrixCardModel).kind).toBe('matrix');
  });
});

describe('map card keep-alive', () => {
  it('keeps read-only matrices as the single source of truth', () => {
    const cardId = store().addMatrixCard([{ name: '1.txt', matrix: matrix([[1, 2]]) }]);
    const card = store().cards.find((c) => c.id === cardId) as MatrixCardModel;
    expect(isMatrixCard(card)).toBe(true);
    const matrixId = card.sources[0].matrixId;
    expect(store().matrices.get(matrixId)!.cell(0, 1)).toBe(2);
  });
});

describe('compute-backend sync', () => {
  interface Call {
    url: string;
    method: string;
    body?: string;
  }

  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  async function withStubbedFetch(
    reply: (call: Call) => { status?: number; body: unknown },
    run: (calls: Call[]) => Promise<void>,
  ): Promise<void> {
    const calls: Call[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      };
      calls.push(call);
      const r = reply(call);
      const text = JSON.stringify(r.body);
      const status = r.status ?? 200;
      return {
        ok: status < 400,
        status,
        text: async () => text,
        json: async () => r.body,
        arrayBuffer: async () => new TextEncoder().encode(text).buffer,
      } as unknown as Response;
    }) as typeof fetch;
    try {
      await run(calls);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  it('patches the server-side matrix when a cell is edited', async () => {
    await withStubbedFetch(
      (call) =>
        call.method === 'POST'
          ? { body: { matrixId: 7, revision: 1 } }
          : { body: { matrixId: 7, revision: 2 } },
      async (calls) => {
        const cardId = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1], [2]]) }]);
        await tick(); // registration is fire-and-forget
        store().editCell(cardId, 1, 0, 42);
        await tick();
        const patch = calls.find((c) => c.method === 'PATCH');
        expect(patch?.url).toBe('/api/matrices/7');
        expect(JSON.parse(patch!.body!)).toEqual({ cells: [{ row: 1, col: 0, value: 42 }] });
      },
    );
  });

  it('deletes the server-side matrix when the card closes', async () => {
    await withStubbedFetch(
      () => ({ body: { matrixId: 9, revision: 1 } }),
      async (calls) => {
        const cardId = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1]]) }]);
        await tick();
        expect(store().removeCard(cardId)).toBe(true);
        await tick();
        expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/matrices/9')).toBe(true);
      },
    );
  });

  it('keeps no server ids across a reset', async () => {
    let nextServerId = 11;
    await withStubbedFetch(
      () => ({ body: { matrixId: nextServerId++, revision: 1 } }),
      async (calls) => {
        store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1]]) }]);
        await tick();
        store().reset();
        const cardId = store().addMatrixCard([{ name: 'b.txt', matrix: matrix([[5]]) }]);
        await tick();
        store().editCell(cardId, 0, 0, 6);
        await tick();
        // The new matrix gets its own server id (12); the stale mapping (11) is gone.
        expect(calls.some((c) => c.method === 'PATCH' && c.url === '/api/matrices/11')).toBe(false);
        expect(calls.some((c) => c.method === 'PATCH' && c.url === '/api/matrices/12')).toBe(true);
      },
    );
  });
});

// ── Stage 3: formula cards are computed by the backend, not the browser ─────────
// ── shared backend stub (module scope: several suites drive the same fake) ──
interface Call {
  url: string;
  method: string;
  body?: string;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
/** Let queued promise continuations settle — one macrotask flushes the whole chain. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Encode a DCM1 frame exactly as the C++ server does (see decodeMatrixFrame). */
/**
 * DCM2 frame, exactly what the backend sends: window shape + the stored matrix' shape.
 * `totalRows` defaults to the window height, i.e. "this window is the whole table".
 */
function encodeFrame(columns: number[][], names: string[], totalRows?: number): ArrayBuffer {
  const rows = columns.reduce((max, c) => Math.max(max, c.length), 0);
  const cols = columns.length;
  const total = totalRows ?? rows;
  const namesJson = JSON.stringify(names);
  const namesBytes = new TextEncoder().encode(namesJson);
  const buffer = new ArrayBuffer(24 + cols * rows * 8 + namesBytes.length);
  const view = new DataView(buffer);
  view.setUint32(0, 0x44434d32, true); // DCM2
  view.setUint32(4, rows, true);
  view.setUint32(8, cols, true);
  view.setUint32(12, namesBytes.length, true);
  view.setUint32(16, total, true);
  view.setUint32(20, cols, true);
  let offset = 24;
  for (const col of columns) {
    for (let r = 0; r < rows; ++r) {
      view.setFloat64(offset + r * 8, col[r] ?? NaN, true);
    }
    offset += rows * 8;
  }
  new Uint8Array(buffer, offset, namesBytes.length).set(namesBytes);
  return buffer;
}

function stubBackend(opts: {
  nodeResult?: number[][];
  nodeNames?: string[];
  /** Serve this many rows through real start/count paging (exercises the window loop). */
  resultRows?: number;
  createState?: 'done' | 'dirty' | 'error';
  error?: { code: string; params?: Record<string, unknown> };
  /** Make the result-window request fail with this structured code. */
  windowError?: string;
  failAll?: boolean;
  /** Process identity advertised by /hello; absent keeps the old, undetectable behavior. */
  bootId?: string;
  /** Override the advertised capabilities (to test version negotiation). */
  capabilities?: string[];
  /** Delay the matrix upload so a card can be created while registration is in flight. */
  matrixDelayMs?: number;
  /** Delay node creation so a downstream card can be built while the upstream is pushing. */
  nodeDelayMs?: number;
}) {
  const calls: Call[] = [];
  let nextNodeId = 1;
  let nextMatrixId = 100;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, body });
    if (opts.failAll) {
      return { ok: false, status: 503, text: async () => '', json: async () => ({}) } as unknown as Response;
    }
    if (url.includes('/events')) {
      return json([]);
    }
    if (url.endsWith('/signatures')) {
      return json({
        signatures: [
          {
            id: 'builtin:expression-columns',
            version: 1,
            displayName: 'expression columns',
            inputs: [{ portId: 'src', displayName: 'source table', required: true }],
            outputs: [{ outputId: 'result' }],
          },
        ],
      });
    }
    if (url.endsWith('/hello')) {
      return json({
        protocol: 1,
        build: 'test',
        ...(opts.bootId !== undefined ? { bootId: opts.bootId } : {}),
        capabilities: opts.capabilities ?? ['expr.v1', 'matrix.v1', 'signature.v1', 'card.v2'],
        limits: { maxWindowRows: 5000 },
      });
    }
    if (url.endsWith('/matrices') && method === 'POST') {
      if (opts.matrixDelayMs) await new Promise((resolve) => setTimeout(resolve, opts.matrixDelayMs));
      return json({ matrixId: nextMatrixId++, revision: 1 });
    }
    if (url.endsWith('/nodes') && method === 'POST') {
      if (opts.nodeDelayMs) await new Promise((resolve) => setTimeout(resolve, opts.nodeDelayMs));
      const nodeId = nextNodeId++;
      const resultMatrixId = nextMatrixId++;
      if (opts.createState === 'error') {
        return err(opts.error?.code ?? 'unexpectedToken', opts.error?.params ?? {});
      }
      return json({
        nodeId,
        resultMatrixId,
        resultMatrixIds: [resultMatrixId],
        signatureId: 'builtin:expression-columns',
        state: opts.createState ?? 'done',
      });
    }
    if (/\/nodes\/\d+$/.test(url) && method === 'PATCH') {
      const id = Number(url.split('/').pop());
      // The real server's PATCH answers with nodeId + state only (http_server.cpp:652-654):
      // no output ids, because a patch cannot change the signature's K. Keeping the stub
      // honest is what makes the "empty list must not overwrite outputs" guard testable.
      return json({ nodeId: id, state: opts.createState ?? 'done' });
    }
    if (/\/nodes\/\d+$/.test(url) && method === 'DELETE') {
      return json({ deleted: Number(url.split('/').pop()) });
    }
    if (url.includes('/window')) {
      if (opts.windowError) return err(opts.windowError, {});
      if (opts.resultRows !== undefined) {
        const query = new URL(url, 'http://x').searchParams;
        const start = Number(query.get('start') ?? 0);
        const count = Number(query.get('count') ?? 500);
        const end = Math.min(opts.resultRows, start + count);
        const column = Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => encodeFrame([column], ['Pos.1 big'], opts.resultRows),
          json: async () => ({}),
          text: async () => '',
        } as unknown as Response;
      }
      const bytes = encodeFrame(opts.nodeResult ?? [[2, 4]], opts.nodeNames ?? ['Pos.1']);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => bytes,
        json: async () => ({}),
        text: async () => '',
      } as unknown as Response;
    }
    return json({});
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = originalFetch) };
}

function json(body: unknown): Response {
  const text = JSON.stringify(body);
  return { ok: true, status: 200, text: async () => text, json: async () => body } as unknown as Response;
}
function err(code: string, params: Record<string, unknown>): Response {
  const text = JSON.stringify({ code, params });
  return { ok: false, status: 400, text: async () => text, json: async () => ({ code, params }) } as unknown as Response;
}

/** Load a source table and wait for its fire-and-forget backend registration. */
async function loadSource(rows: number[][], annotations: string[]) {
  const cardId = store().addMatrixCard([{ name: 's.txt', matrix: matrix(rows, annotations) }]);
  await tick();
  return cardId;
}

describe('formula-card compute authority (stage 3)', () => {
  it('registers ONE signature node binding the whole table', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4, 6]] });
    try {
      const srcId = await loadSource([[1], [2], [3]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(creates).toHaveLength(1);
      const payload = JSON.parse(creates[0].body!);
      // v2: one signature-driven node, one whole-table binding under port `src`.
      expect(payload.signatureId).toBe('builtin:expression-columns');
      expect(payload.formula).toBeUndefined();
      expect(payload.inputs).toEqual([
        { portId: 'src', varName: 'src', mode: 'matrix', sourceMatrixId: 100 },
      ]);
      expect(payload.params.formulas).toEqual([{ name: 'A × 2', expression: 'A * 2' }]);
      const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(card.node?.nodeId).toBe(1);
      expect(card.node?.state).toBe('done');
      // K is fixed by the signature: one declared output carrying the server matrix.
      expect(card.outputs).toHaveLength(1);
      expect(card.outputs[0].resultMatrixId).toBe(101);
    } finally {
      stub.restore();
    }
  });

  it('generates a default expression the engine can actually read', async () => {
    // An annotated column whose name contains `/` cannot be written bare (`/` is
    // division): the default formula used to be the prettiest spelling and therefore an
    // immediate error on exactly the files this workbench is for.
    const stub = stubBackend({ nodeResult: [[2, 4, 6]] });
    try {
      const srcId = await loadSource([[10], [20], [30]], ['地面速度_μm/s']);
      store().addFormulaCard(srcId);
      await flush();
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(JSON.parse(creates[0].body!).params.formulas).toEqual([
        { name: '地面速度_μm/s × 2', expression: 'Pos.1 * 2' },
      ]);
    } finally {
      stub.restore();
    }
  });

  it('falls back to Pos.N for an annotation that starts with a digit', async () => {
    // The lexer opens a number literal at a leading digit, so `2号测点 * 2` is not a column
    // reference at all — the default must not demonstrate that failure.
    const stub = stubBackend({ nodeResult: [[2, 4, 6]] });
    try {
      const srcId = await loadSource([[10], [20], [30]], ['2号测点']);
      store().addFormulaCard(srcId);
      await flush();
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(JSON.parse(creates[0].body!).params.formulas).toEqual([
        { name: '2号测点 × 2', expression: 'Pos.1 * 2' },
      ]);
    } finally {
      stub.restore();
    }
  });

  it('pulls the done result through the window endpoint into the display cache', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4, 6]], nodeNames: ['Pos.1 doubled'] });
    try {
      const srcId = await loadSource([[1], [2], [3]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      const resultMatrix = store().matrices.get(card.displayMatrixId)!;
      expect(Array.from(resultMatrix.column(0).data)).toEqual([2, 4, 6]);
      // The expression name rides on the annotation, so a wide table is self-describing.
      expect(resultMatrix.column(0).annotation).toBe('doubled');
      // It really hit the documented window route, not a local evaluation.
      expect(stub.calls.some((c) => c.url.includes('/window'))).toBe(true);
    } finally {
      stub.restore();
    }
  });

  it('splits a non-Pos result label at the first space', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4, 6]], nodeNames: ['Inlet temp'] });
    try {
      const srcId = await loadSource([[1], [2], [3]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      const resultMatrix = store().matrices.get(card.displayMatrixId)!;
      expect(resultMatrix.column(0).posName).toBe('Inlet');
      expect(resultMatrix.column(0).annotation).toBe('temp');
    } finally {
      stub.restore();
    }
  });

  it('shows a generic error when the UI sends a malformed result query', async () => {
    const stub = stubBackend({ windowError: 'invalidQuery' });
    const before = store().locale;
    try {
      store().setLocale('en');
      const srcId = await loadSource([[1], [2], [3]], ['A']);
      store().addFormulaCard(srcId);
      await flush();
      expect(store().toast?.kind).toBe('error');
      expect(store().toast?.message).toContain('An unexpected error occurred');
    } finally {
      store().setLocale(before);
      stub.restore();
    }
  });

  it('patches the SAME node (params) when a formula is edited', async () => {
    const stub = stubBackend({ nodeResult: [[3, 6, 9]] });
    try {
      const srcId = await loadSource([[1], [2], [3]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      stub.calls.length = 0;
      store().setFormula(fId, 0, 'Triple', 'A * 3');
      await flush();
      const patches = stub.calls.filter((c) => /\/nodes\/\d+$/.test(c.url) && c.method === 'PATCH');
      // One edit ⇒ one PATCH (v1 needed one node per column, each re-evaluating the input).
      expect(patches).toHaveLength(1);
      const payload = JSON.parse(patches[0].body!);
      expect(payload.params.formulas).toEqual([{ name: 'Triple', expression: 'A * 3' }]);
      expect(payload.formula).toBeUndefined();
      expect(payload.inputs).toHaveLength(1);
    } finally {
      stub.restore();
    }
  });

  it('adding a second column still uses the one node (no node is created or deleted)', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      stub.calls.length = 0;
      store().setFormula(fId, 1, 'B2', 'A * 2');
      await flush();
      const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(card.params.formulas).toHaveLength(2);
      expect(card.node?.nodeId).toBe(1);
      expect(stub.calls.some((c) => c.method === 'POST' && c.url.endsWith('/nodes'))).toBe(false);
      expect(stub.calls.some((c) => c.method === 'DELETE')).toBe(false);
      // Removing one column also keeps the node.
      stub.calls.length = 0;
      store().removeFormula(fId, 1);
      await flush();
      expect(stub.calls.some((c) => c.method === 'DELETE')).toBe(false);
      const after = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(after.node?.nodeId).toBe(1);
    } finally {
      stub.restore();
    }
  });

  it('deletes the node when the card closes', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const nodeId = (store().cards.find((c) => c.id === fId) as FunctionCardModel).node!.nodeId;
      stub.calls.length = 0;
      expect(store().removeCard(fId)).toBe(true);
      await flush();
      expect(stub.calls.some((c) => c.method === 'DELETE' && c.url === `/api/nodes/${nodeId}`)).toBe(true);
    } finally {
      stub.restore();
    }
  });

  it('surfaces a structured backend error as an i18n-renderable code on the node', async () => {
    const stub = stubBackend({ createState: 'error', error: { code: 'unknownColumn', params: { position: 0 } } });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(card.node?.state).toBe('error');
      expect(card.node?.code).toBe('unknownColumn');
      // The key the UI will render resolves to real copy, never a silent blank.
      const msg = (await import('../src/ui/i18n.ts')).translatorFor('en')(
        `formula.error.${card.node!.code}` as never,
        card.node!.params as never,
      );
      expect(msg).toContain('Unknown column');
    } finally {
      stub.restore();
    }
  });

  it('does NOT compute locally or register a node when the backend is unreachable', async () => {
    const stub = stubBackend({ failAll: true });
    try {
      const srcId = await loadSource([[1], [2], [3]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      // No node was ever created (the source matrix could not be registered either).
      expect(card.node).toBeNull();
      // And crucially: the display cache stayed EMPTY — no fabricated [2,4,6].
      const resultMatrix = store().matrices.get(card.displayMatrixId)!;
      expect(resultMatrix.rowCount()).toBe(0);
      // Offline is VISIBLE via the banner contract (backend state flips offline on failure).
      expect(store().backend.state).toBe('offline');
    } finally {
      stub.restore();
    }
  });

  it('applyNodeEvent surfaces an error event as a structured code on the node', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const nid = (store().cards.find((c) => c.id === fId) as FunctionCardModel).node!.nodeId;
      // A `done`→`error` transition arrives through the stream with code + params.
      store().applyNodeEvent({ seq: 500, nodeId: nid, state: 'error', code: 'unknownColumn', params: { position: 3 } });
      const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(card.node?.state).toBe('error');
      expect(card.node?.code).toBe('unknownColumn');
      expect(card.node?.params).toEqual({ position: 3 });
    } finally {
      stub.restore();
    }
  });

  it('an unknown error code still renders a visible fallback + raw code (never silent)', async () => {
    const { translatorFor } = await import('../src/ui/i18n.ts');
    const t = translatorFor('en');
    // Mirrors FormulaCard's rendering rule for a code with no i18n key.
    const code = 'someBrandNewCode';
    const localised = t(`formula.error.${code}` as never);
    const shown = localised === `formula.error.${code}` ? `${t('formula.error.unknown')} (${code})` : localised;
    expect(shown).toContain('could not be computed');
    expect(shown).toContain(code);
  });

  it('applyNodeEvent updates the light and pulls results on done', async () => {
    const stub = stubBackend({ nodeResult: [[7, 8]] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const before = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      const nid = before.node!.nodeId;
      store().applyNodeEvent({ seq: 999, nodeId: nid, state: 'computing' });
      expect((store().cards.find((c) => c.id === fId) as FunctionCardModel).node?.state).toBe('computing');
      store().applyNodeEvent({ seq: 1000, nodeId: nid, state: 'done', matrixId: before.outputs[0].resultMatrixId });
      await flush();
      const after = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(after.node?.state).toBe('done');
      expect(Array.from(store().matrices.get(after.displayMatrixId)!.column(0).data)).toEqual([7, 8]);
    } finally {
      stub.restore();
    }
  });

  it('binds the explicit matrix the card was created with, not the table active file', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]] });
    try {
      const srcId = store().addMatrixCard([
        { name: 'a.txt', matrix: matrix([[1], [2]], ['A']) },
        { name: 'b.txt', matrix: matrix([[10], [20]], ['A']) },
      ]);
      await flush();
      const card = store().cards.find((c) => c.id === srcId) as MatrixCardModel;
      const secondMatrixId = card.sources[1].matrixId;
      const fId = store().addFormulaCard(srcId, secondMatrixId)!;
      await flush();
      const created = JSON.parse(
        stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST')[0].body!,
      );
      // The binding points at the SECOND file's server id (100 is the first, 101 the second).
      expect(created.inputs[0].sourceMatrixId).toBe(101);
      const fn = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(fn.inputs).toEqual([
        { portId: 'src', target: { type: 'matrix', cardId: srcId, matrixId: secondMatrixId } },
      ]);
    } finally {
      stub.restore();
    }
  });

  it('switching the source file does NOT re-point the function card (v2 behaviour)', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const fn = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      const frozenMatrixId = fn.inputs[0].target.type === 'matrix' ? fn.inputs[0].target.matrixId : -1;
      stub.calls.length = 0;
      // An explicit re-point is the only way to change the input…
      store().setActiveSource(srcId, 0);
      await flush();
      expect(stub.calls.some((c) => /\/nodes\/\d+$/.test(c.url) && c.method === 'PATCH')).toBe(false);
      const after = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(after.inputs[0].target).toMatchObject({ matrixId: frozenMatrixId });
      // …and the dependency edge is still there (close protection must keep working).
      expect(store().dependencies.getDependents(srcId)).toContain(fId);
    } finally {
      stub.restore();
    }
  });

  it('re-registers restored function cards once (node ids do not survive a restart)', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const snapshot = store().toSnapshot();
      expect(snapshot.version).toBe(2);
      stub.calls.length = 0;
      store().reset();
      store().loadSnapshot(snapshot);
      await flush();
      // Restored card has no node until it is registered again…
      const restored = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(restored.outputs[0].resultMatrixId).toBeGreaterThan(0);
      // …and the restore registered it exactly once.
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(creates).toHaveLength(1);
      const payload = JSON.parse(creates[0].body!);
      expect(payload.signatureId).toBe('builtin:expression-columns');
      expect(payload.params.formulas).toHaveLength(1);
    } finally {
      stub.restore();
    }
  });

  it('decodeMatrixFrame round-trips the encoder used here', () => {
    const frame = decodeMatrixFrame(encodeFrame([[1, 2], [3, 4]], ['Pos.1 x', 'Pos.2']));
    expect(frame.ok).toBe(true);
    expect(frame.rows).toBe(2);
    expect(frame.columns).toBe(2);
    expect(Array.from(frame.data![0])).toEqual([1, 2]);
    expect(Array.from(frame.data![1])).toEqual([3, 4]);
    expect(frame.names).toEqual(['Pos.1 x', 'Pos.2']);
  });

  describe('result paging', () => {
    it('shows a preview first and assembles the rest only when asked', async () => {
      const stub = stubBackend({ resultRows: 12_000 });
      try {
        const srcId = await loadSource([[1], [2]], ['A']);
        const fId = store().addFormulaCard(srcId)!;
        await flush();
        await flush();
        const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
        // Default: the first screenful, never the whole table. The frame's shape header is
        // what tells the card the table is 12 000 rows tall.
        const preview = store().matrices.get(card.displayMatrixId)!;
        expect(preview.rowCount()).toBe(100);
        expect(card.result).toEqual({ totalRows: 12_000, shownRows: 100, complete: false, truncated: false });
        expect(stub.calls.filter((c) => c.url.includes('/window')).length).toBe(1);

        // "Show more" pulls the rest: 5000 + 5000 + 2000 windows, in order, up to the end.
        store().loadFullResult(fId);
        await flush();
        await flush();
        const full = store().matrices.get(card.displayMatrixId)!;
        expect(full.rowCount()).toBe(12_000);
        expect(full.cell(0, 0)).toBe(0);
        expect(full.cell(11_999, 0)).toBe(11_999);
        expect(stub.calls.filter((c) => c.url.includes('/window')).length).toBe(4);
        const done = store().cards.find((c) => c.id === fId) as FunctionCardModel;
        expect(done.result?.complete).toBe(true);

        // A later `done` keeps the user's choice (whole table), it does not collapse to 100.
        store().applyNodeEvent({
          seq: 9000,
          nodeId: done.node!.nodeId,
          state: 'done',
        });
        await flush();
        await flush();
        expect(store().matrices.get(done.displayMatrixId)!.rowCount()).toBe(12_000);
      } finally {
        stub.restore();
      }
    });
  });

  // ── switching a file follows its readers (2026-11-17; supersedes the offer flow) ──
  describe('file switching follows readers', () => {
    /** Two files in one data card: identical headers, and a third file with different ones. */
    function setup() {
      const srcId = store().addMatrixCard([
        { name: 'a.txt', matrix: matrix([[1, 2], [3, 4]], ['A', 'B']) },
        { name: 'b.txt', matrix: matrix([[5, 6], [7, 8]], ['A', 'B']) },
        { name: 'c.txt', matrix: matrix([[9], [10]], ['Z']) },
      ]);
      const card = store().cards.find((c) => c.id === srcId) as MatrixCardModel;
      return { srcId, matrices: card.sources.map((source) => source.matrixId) };
    }

    it('re-points every function card that reads the table, without a confirmation', async () => {
      const { srcId, matrices } = setup();
      const a = store().addFormulaCard(srcId, matrices[0])!;
      const b = store().addFormulaCard(srcId, matrices[0])!;
      store().setActiveSource(srcId, 1);
      await flush();
      for (const id of [a, b]) {
        const fn = store().cards.find((c) => c.id === id) as FunctionCardModel;
        expect(fn.inputs[0].target).toMatchObject({ matrixId: matrices[1] });
      }
      // The dependency edge is unchanged (same data card), so close protection still holds.
      expect(store().dependencies.getDependents(srcId)).toContain(a);
    });

    it('switches back with the table, and a column change is left to the contract/error', async () => {
      const { srcId, matrices } = setup();
      const id = store().addFormulaCard(srcId, matrices[0])!;
      store().setActiveSource(srcId, 2);
      await flush();
      const fn = store().cards.find((c) => c.id === id) as FunctionCardModel;
      expect(fn.inputs[0].target).toMatchObject({ matrixId: matrices[2] });

      store().setActiveSource(srcId, 0);
      await flush();
      const back = store().cards.find((c) => c.id === id) as FunctionCardModel;
      expect(back.inputs[0].target).toMatchObject({ matrixId: matrices[0] });
    });
  });

  // ── output column rename + the column-count contract ───────────────────────────
  describe('column rename contract', () => {
    async function card() {
      const srcId = store().addMatrixCard([{ name: 's.txt', matrix: matrix([[1], [2]], ['A']) }]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const id = store().addFormulaCard(srcId)!;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      return store().cards.find((c) => c.id === id) as FunctionCardModel;
    }

    it('creates the contract on the first rename (naming promises the width)', async () => {
      const before = await card();
      expect(before.params.columnContract).toBeUndefined();
      store().renameOutputColumn(before.id, 0, 'temperature');
      const after = store().cards.find((c) => c.id === before.id) as FunctionCardModel;
      expect(after.params.formulas![0].name).toBe('temperature');
      expect(after.params.columnContract).toEqual({ outputId: 'result', columns: 1 });
    });

    it('extends the contract explicitly (the way out of a self-edit violation)', async () => {
      const c = await card();
      store().renameOutputColumn(c.id, 0, 'a');
      store().setFormula(c.id, 1, 'b', 'A * 2');
      expect(
        (store().cards.find((e) => e.id === c.id) as FunctionCardModel).params.columnContract,
      ).toEqual({ outputId: 'result', columns: 1 });
      store().setColumnContract(c.id, 2);
      expect(
        (store().cards.find((e) => e.id === c.id) as FunctionCardModel).params.columnContract,
      ).toEqual({ outputId: 'result', columns: 2 });
    });

    it('clears the contract, so the width is free again', async () => {
      const c = await card();
      store().renameOutputColumn(c.id, 0, 'a');
      store().setColumnContract(c.id, null);
      expect(
        (store().cards.find((e) => e.id === c.id) as FunctionCardModel).params.columnContract,
      ).toBeUndefined();
    });

    it('survives a snapshot round-trip (a contract the user cannot see is useless)', async () => {
      const c = await card();
      store().renameOutputColumn(c.id, 0, 'kept');
      store().setColumnContract(c.id, 1);
      const snapshot = store().toSnapshot();
      store().reset();
      store().loadSnapshot(snapshot);
      const restored = store().cards.find((e) => e.id === c.id) as FunctionCardModel;
      expect(restored.params.columnContract).toEqual({ outputId: 'result', columns: 1 });
      expect(restored.params.formulas![0].name).toBe('kept');
    });
  });
});

// ── version negotiation (capabilities, not just protocol number) ────────────────
describe('backend capability gate', () => {
  it('refuses a backend that cannot evaluate signatures', async () => {
    const stub = stubBackend({ capabilities: ['expr.v1', 'matrix.v1'] });
    try {
      await store().connectBackend();
      // Additive fields on the wire are not enough: an old backend would ignore
      // `signatureId` and evaluate an empty formula, producing a node that looks alive.
      expect(store().backend.state).toBe('mismatch');
      expect(store().backend.error).toContain('signature.v1');
    } finally {
      store().stopBackendEventLoop();
      stub.restore();
    }
  });

  it('gates advanced-math visibility to an advertised capability', async () => {
    expect(hasBackendCapability({ state: 'offline', capabilities: ['advanced-math.v1'] }, 'advanced-math.v1')).toBe(false);
    expect(hasBackendCapability({ state: 'online', capabilities: [] }, 'advanced-math.v1')).toBe(false);
    expect(hasBackendCapability({ state: 'online', capabilities: ['advanced-math.v1'] }, 'advanced-math.v1')).toBe(true);

    const stub = stubBackend({ capabilities: ['expr.v1', 'matrix.v1', 'signature.v1', 'card.v2', 'advanced-math.v1'] });
    try {
      await store().connectBackend();
      expect(store().backend.capabilities).toContain('advanced-math.v1');
      expect(hasBackendCapability(store().backend, 'advanced-math.v1')).toBe(true);
    } finally {
      store().stopBackendEventLoop();
      stub.restore();
    }
  });

  it('accepts a v2 backend and records its advertised signatures', async () => {
    const stub = stubBackend({});
    try {
      await store().connectBackend();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(store().backend.state).toBe('online');
      expect(store().signatures.map((s) => s.id)).toEqual(['builtin:expression-columns']);
      expect(store().signatures[0].inputs[0].portId).toBe('src');
    } finally {
      // connectBackend arms the long-poll; a test must not leave it running.
      store().stopBackendEventLoop();
      stub.restore();
    }
  });

  it('does not stop when the same backend process answers again', async () => {
    const stub = stubBackend({ bootId: 'boot-same' });
    try {
      await store().connectBackend();
      expect(store().backend.state).toBe('online');
      await store().connectBackend();
      expect(store().backend.state).toBe('online');
    } finally {
      store().stopBackendEventLoop();
      stub.restore();
      store().reset();
      useWorkspace.setState({ backend: { state: 'unknown' } });
    }
  });

  it('stops on a new backend boot id instead of silently rebinding the workspace', async () => {
    const first = stubBackend({ bootId: 'boot-one' });
    await store().connectBackend();
    expect(store().backend.state).toBe('online');
    first.restore();
    const second = stubBackend({ bootId: 'boot-two' });
    try {
      await store().connectBackend();
      expect(store().backend.state).toBe('restarted');
      // The terminal state must not be undone by a later manual/via-banner handshake.
      await store().connectBackend();
      expect(store().backend.state).toBe('restarted');
    } finally {
      store().stopBackendEventLoop();
      second.restore();
      store().reset();
      useWorkspace.setState({ backend: { state: 'unknown' } });
    }
  });

  it('polls the boot id and stops the page when the process changed', async () => {
    const first = stubBackend({ bootId: 'boot-poll-one' });
    await store().connectBackend();
    expect(store().backend.state).toBe('online');
    first.restore();
    const second = stubBackend({ bootId: 'boot-poll-two' });
    try {
      await store().pollBackendSession();
      expect(store().backend.state).toBe('restarted');
    } finally {
      store().stopBackendEventLoop();
      second.restore();
      store().reset();
      useWorkspace.setState({ backend: { state: 'unknown' } });
    }
  });

  it('does not bind to a process from a poll before the first handshake', async () => {
    store().reset();
    useWorkspace.setState({ backend: { state: 'unknown' } });
    const first = stubBackend({ bootId: 'boot-poll-before-connect' });
    await store().pollBackendSession();
    first.restore();
    const second = stubBackend({ bootId: 'boot-real-session' });
    try {
      expect(store().backend.state).toBe('unknown');
      await store().connectBackend();
      expect(store().backend.state).toBe('online');
    } finally {
      store().stopBackendEventLoop();
      second.restore();
      store().reset();
      useWorkspace.setState({ backend: { state: 'unknown' } });
    }
  });

  it('does not record a boot id from a handshake it cannot use', async () => {
    store().reset();
    useWorkspace.setState({ backend: { state: 'unknown' } });
    const refused = stubBackend({
      bootId: 'boot-refused',
      capabilities: ['expr.v1', 'matrix.v1'],
    });
    await store().connectBackend();
    refused.restore();
    const accepted = stubBackend({ bootId: 'boot-accepted' });
    try {
      expect(store().backend.state).toBe('mismatch');
      await store().connectBackend();
      expect(store().backend.state).toBe('online');
    } finally {
      store().stopBackendEventLoop();
      accepted.restore();
      store().reset();
      useWorkspace.setState({ backend: { state: 'unknown' } });
    }
  });
});

// ── the output side: a function card's result is chartable ──────────────────────
describe('charts from a function card', () => {
  it('creates a chart whose source is the function card output table', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4], [11, 22]], nodeNames: ['Pos.1 double', 'Pos.2 sum'] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const fn = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      const chartId = store().addChartCard(fId, 0)!;
      expect(chartId).not.toBeNull();
      const chart = store().cards.find((c) => c.id === chartId) as ChartCardModel;
      // The chart reads the function card's output cache, not a data table.
      expect(chart.config.sources[0].matrixId).toBe(fn.displayMatrixId);
      expect(chart.config.sources[0].label).toContain('double');
      // …and the edge is the function card → chart, which is what close protection reads.
      expect(store().dependencies.getDependents(fId)).toContain(chartId);
      expect(chart.inputs[0].target).toMatchObject({
        type: 'cell',
        cardId: fId,
        matrixId: fn.displayMatrixId,
      });
    } finally {
      stub.restore();
    }
  });

  it('refuses to close a function card that still feeds a chart', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeNames: ['Pos.1 double'] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const chartId = store().addChartCard(fId, 0)!;
      expect(store().removeCard(fId)).toBe(false);
      expect(store().blockedCardId).toBe(fId);
      // Closing the chart first releases it (the normal close-protection flow).
      expect(store().removeCard(chartId)).toBe(true);
      expect(store().removeCard(fId)).toBe(true);
    } finally {
      stub.restore();
    }
  });

  it('pushes fresh numbers into a chart when the function card recomputes', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeNames: ['Pos.1 double'] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      store().addChartCard(fId, 0)!;
      // The next pull returns different numbers (the expression changed upstream).
      const stub2 = stubBackend({ nodeResult: [[10, 20]], nodeNames: ['Pos.1 double'] });
      try {
        store().applyNodeEvent({
          seq: 5000,
          nodeId: (store().cards.find((c) => c.id === fId) as FunctionCardModel).node!.nodeId,
          state: 'done',
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      } finally {
        stub2.restore();
      }
      const chart = store().cards.find((c) => isChartCard(c)) as ChartCardModel;
      expect(chart.config.sources[0].raw).toEqual([10, 20]);
    } finally {
      stub.restore();
    }
  });
});

// ── chaining: a function card's output feeds another function card ──────────────
describe('function card chains', () => {
  it('binds the downstream card to the upstream output matrix (server id, not the local cache)', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeNames: ['Pos.1 double'] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const a = store().addFormulaCard(srcId)!;
      await flush();
      const upstream = store().cards.find((c) => c.id === a) as FunctionCardModel;
      const upstreamResultId = upstream.outputs[0].resultMatrixId;
      expect(upstreamResultId).toBeGreaterThan(0);

      const b = store().addFormulaCard(a)!;
      await flush();
      expect(b).not.toBeNull();
      const downstream = store().cards.find((c) => c.id === b) as FunctionCardModel;
      expect(downstream.inputs).toEqual([
        {
          portId: 'src',
          target: { type: 'matrix', cardId: a, matrixId: upstream.displayMatrixId },
        },
      ]);
      // The display cache is local, so the node must be bound to the server-side RESULT
      // matrix. Binding the local id is exactly the bug that left every chained card idle:
      // the payload was never sent, and the old assertions below still passed without it.
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(creates).toHaveLength(2);
      const payload = JSON.parse(creates[1].body!);
      expect(payload.inputs).toEqual([
        { portId: 'src', varName: 'src', mode: 'matrix', sourceMatrixId: upstreamResultId },
      ]);
      expect(downstream.node?.nodeId).toBeGreaterThan(0);
      // The graph is A → B, so close protection keeps A alive while B reads it.
      expect(store().dependencies.getDependents(a)).toContain(b);
      expect(store().removeCard(a)).toBe(false);
    } finally {
      stub.restore();
    }
  });

  it('binds a downstream card created while the upstream node is still being created', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeNames: ['Pos.1 double'], nodeDelayMs: 5 });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const a = store().addFormulaCard(srcId)!;
      // The upstream push is still in flight, so it has no result matrix id yet.
      const b = store().addFormulaCard(a)!;
      await flush();
      expect((store().cards.find((c) => c.id === b) as FunctionCardModel).node).toBeNull();

      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      await flush();
      const downstream = store().cards.find((c) => c.id === b) as FunctionCardModel;
      const upstream = store().cards.find((c) => c.id === a) as FunctionCardModel;
      expect(downstream.node?.nodeId).toBeGreaterThan(0);
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(creates).toHaveLength(2);
      const payload = JSON.parse(creates[1].body!);
      expect(payload.inputs[0].sourceMatrixId).toBe(upstream.outputs[0].resultMatrixId);
    } finally {
      stub.restore();
    }
  });

  it('retries a card whose source matrix was still uploading (no permanent idle card)', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], matrixDelayMs: 15 });
    try {
      const srcId = store().addMatrixCard([{ name: 's.txt', matrix: matrix([[1], [2]], ['A']) }]);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      // Nothing authoritative to bind to yet, so no node may be created.
      expect(stub.calls.some((c) => c.url.endsWith('/nodes') && c.method === 'POST')).toBe(false);

      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      await flush();
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(creates).toHaveLength(1);
      expect((store().cards.find((c) => c.id === fId) as FunctionCardModel).node?.nodeId).toBeGreaterThan(0);
    } finally {
      stub.restore();
    }
  });

  it('creates exactly one node when an edit lands while the create is in flight', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeDelayMs: 10 });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      store().setFormula(fId, 0, 'Pos.1 x3', 'Pos.1 * 3');
      store().setFormula(fId, 0, 'Pos.1 x4', 'Pos.1 * 4');
      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      await flush();
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(creates).toHaveLength(1);
      // Coalescing must not lose the edit: the retry PATCHes the LAST expression.
      const patches = stub.calls.filter((c) => /\/nodes\/\d+$/.test(c.url) && c.method === 'PATCH');
      expect(patches.length).toBeGreaterThan(0);
      const sent = JSON.parse(patches[patches.length - 1].body!);
      expect(sent.params.formulas[0].expression).toBe('Pos.1 * 4');
    } finally {
      stub.restore();
    }
  });

  it('re-binds a restored chain to the upstream result matrix', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const a = store().addFormulaCard(srcId)!;
      await flush();
      store().addFormulaCard(a)!;
      await flush();
      const snapshot = store().toSnapshot();
      stub.calls.length = 0;
      store().reset();
      store().loadSnapshot(snapshot);
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      await flush();
      const creates = stub.calls.filter((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(creates).toHaveLength(2);
      const upstream = store().cards.find((c) => c.id === a) as FunctionCardModel;
      const bound = creates.some((call) => {
        const body = JSON.parse(call.body!);
        return body.inputs?.[0]?.sourceMatrixId === upstream.outputs[0].resultMatrixId;
      });
      expect(bound).toBe(true);
    } finally {
      stub.restore();
    }
  });

  it('releases a node created for a card that was closed while the create was in flight', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeDelayMs: 10 });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      // Close before the create response lands: removeCard cannot release a node it does
      // not know about yet, so the push has to clean up after itself.
      expect(store().removeCard(fId)).toBe(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      const deletes = stub.calls.filter((c) => /\/nodes\/\d+$/.test(c.url) && c.method === 'DELETE');
      expect(deletes).toHaveLength(1);
      expect(store().cards.some((c) => c.id === fId)).toBe(false);
    } finally {
      stub.restore();
    }
  });

  it('does not bind a node from the previous workspace to a card that reused its id', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeDelayMs: 10 });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const staleId = store().addFormulaCard(srcId)!;
      // Replace the workspace while the first push is still in flight. Ids restart at 1,
      // so the next formula card inherits the id the stale push was started for.
      store().reset();
      const src2 = await loadSource([[3], [4]], ['A']);
      const freshId = store().addFormulaCard(src2)!;
      expect(freshId).toBe(staleId);

      await new Promise<void>((resolve) => setTimeout(resolve, 80));
      // The stale node is released instead of being bound to the new card…
      const deletes = stub.calls.filter((c) => /\/nodes\/\d+$/.test(c.url) && c.method === 'DELETE');
      expect(deletes).toHaveLength(1);
      // …and the new card owns a node of its own.
      const fresh = store().cards.find((c) => c.id === freshId) as FunctionCardModel;
      expect(fresh.node?.nodeId).toBeGreaterThan(0);
    } finally {
      stub.restore();
    }
  });

  it('lets a chart and another function card share the same output (fan-out)', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeNames: ['Pos.1 double'] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const a = store().addFormulaCard(srcId)!;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const b = store().addFormulaCard(a)!;
      const chartId = store().addChartCard(a, 0)!;
      // Two edges out of A, both naming the same output matrix.
      expect(store().dependencies.getDependents(a).sort()).toEqual([b, chartId].sort());
      // Closing A is blocked by either of them; closing both releases it.
      expect(store().removeCard(a)).toBe(false);
      expect(store().removeCard(b)).toBe(true);
      expect(store().removeCard(chartId)).toBe(true);
      expect(store().removeCard(a)).toBe(true);
    } finally {
      stub.restore();
    }
  });
});

// ── restore hygiene (an adversarial review found this one) ──────────────────────
describe('restore does not leak derived matrices', () => {
  it('uploads B and binds its formula to B when A and B reuse local IDs', async () => {
    const stub = stubBackend({});
    const upload = vi.spyOn(BackendClient.prototype, 'registerMatrix');
    try {
      const srcId = await loadSource([[11]], ['A']);
      const formulaId = store().addFormulaCard(srcId)!;
      await flush();
      const snapshot = store().toSnapshot();
      const localId = (store().cards[0] as MatrixCardModel).sources[0].matrixId;
      const oldServer = store().backendMatrixId(localId);
      expect(oldServer).not.toBeNull();
      snapshot.matrices.find((entry) => entry.id === localId)!.columns[0].data = [99];
      upload.mockClear();
      stub.calls.length = 0;
      store().loadSnapshot(snapshot);
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      expect(upload.mock.calls[0]?.[1][0].data).toEqual([99]);
      await vi.waitFor(() => {
        expect(store().backendMatrixId(localId)).not.toBeNull();
        expect(store().backendMatrixId(localId)).not.toBe(oldServer);
        const create = stub.calls.find((c) => c.url.endsWith('/nodes') && c.method === 'POST');
        expect(create).toBeDefined();
        expect(JSON.parse(create!.body!).inputs[0].sourceMatrixId).toBe(store().backendMatrixId(localId));
        expect((store().cards.find((c) => c.id === formulaId) as FunctionCardModel).node).not.toBeNull();
      });
    } finally {
      upload.mockRestore();
      stub.restore();
    }
  });

  it('does not continue the superseded restore or untrack its replacement upload', async () => {
    const stub = stubBackend({});
    const pending: Array<(id: number) => void> = [];
    const upload = vi.spyOn(BackendClient.prototype, 'registerMatrix').mockImplementation(
      () => new Promise((resolve) => pending.push((matrixId) => resolve({ ok: true, matrixId, revision: 1 }))),
    );
    try {
      store().addMatrixCard([{ name: 'first.txt', matrix: matrix([[11]]) },
        { name: 'second.txt', matrix: matrix([[12]]) }]);
      const a = store().toSnapshot();
      store().reset();
      const b = structuredClone(a);
      b.matrices[0].columns[0].data = [21];
      b.matrices[1].columns[0].data = [22];
      upload.mockClear();
      const [old1, old2] = pending.splice(0);
      old1(90);
      old2(91);
      await flush();
      store().loadSnapshot(a);
      store().loadSnapshot(b);
      expect(upload.mock.calls.map(([, cols]) => cols[0].data)).toEqual([[11], [21]]);
      pending[0](101);
      await flush();
      expect(stub.calls.some((c) => c.url.endsWith('/matrices/101') && c.method === 'DELETE')).toBe(true);
      await store().connectBackend();
      expect(upload).toHaveBeenCalledTimes(2);
      pending[1](102);
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
      expect(upload.mock.calls[2][1][0].data).toEqual([22]);
      pending[2](103);
      await vi.waitFor(() => expect(store().backendMatrixId(b.matrices[1].id)).toBe(103));
      expect(store().backendMatrixId(b.matrices[0].id)).toBe(102);
    } finally {
      store().reset();
      upload.mockRestore();
      stub.restore();
    }
  });

  it('rejects a malformed restore without invalidating the current in-flight upload', async () => {
    const stub = stubBackend({ matrixDelayMs: 40 });
    try {
      const id = store().addMatrixCard([{ name: 'live.txt', matrix: matrix([[11]]) }]);
      const before = store();
      const localId = (before.cards[0] as MatrixCardModel).sources[0].matrixId;
      const invalid = before.toSnapshot();
      Reflect.deleteProperty(invalid.cards[0], 'inputs');
      expect(() => before.loadSnapshot(invalid)).toThrow();
      expect(store()).toBe(before);
      expect(store().selectedId).toBe(id);
      await vi.waitFor(() => expect(store().backendMatrixId(localId)).toBe(100));
    } finally {
      await flush();
      stub.restore();
    }
  });
  it('registers the source table on restore, not the function card display cache', async () => {
    const stub = stubBackend({ nodeResult: [[2, 4]], nodeNames: ['Pos.1 double'] });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const snapshot = store().toSnapshot();
      // The snapshot carries two matrices: the source file and the result cache.
      expect(snapshot.matrices).toHaveLength(2);

      stub.calls.length = 0;
      store().reset();
      store().loadSnapshot(snapshot);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      const matrixPosts = stub.calls.filter(
        (c) => c.url.endsWith('/matrices') && c.method === 'POST',
      );
      // Only the source is a real input; the display cache is a derived view and must NOT
      // be re-registered (that would leak one duplicate table per restore).
      expect(matrixPosts).toHaveLength(1);
      const restored = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(restored.displayMatrixId).toBeGreaterThan(0);
    } finally {
      stub.restore();
    }
  });
});

// ── the second signature: a relation-enumeration card (two cell ports, no expressions) ──
describe('relation-enumeration card', () => {
  it('binds two consecutive columns as cell ports and sends them as such', async () => {
    const stub = stubBackend({ nodeResult: [[2, 0, 1, 1, 4]], nodeNames: ['Pos.1 slope', 'Pos.2 intercept', 'Pos.3 r', 'Pos.4 r2', 'Pos.5 n'] });
    try {
      const srcId = await loadSource([[1, 2], [2, 4], [3, 6], [4, 8]], ['X', 'Y']);
      const id = store().addRelationEnumCard(srcId, 0)!;
      expect(id).not.toBeNull();
      const card = store().cards.find((c) => c.id === id) as FunctionCardModel;
      expect(card.signatureId).toBe(REGRESSION_SIGNATURE);
      // Two declared ports, one column each — not one port with the whole table.
      expect(card.inputs.map((input) => input.portId)).toEqual(['x', 'y']);
      expect(card.inputs.map((input) => input.target.type)).toEqual(['cell', 'cell']);
      expect(card.outputs).toEqual([{ outputId: 'fit', resultMatrixId: -1 }]);
      // The signature carries no expressions: an empty formula list would be a lie.
      expect(card.params.formulas).toBeUndefined();

      const binding = stub.calls.find((c) => c.url.endsWith('/nodes') && c.method === 'POST');
      expect(binding).toBeDefined();
      const payload = JSON.parse(binding!.body ?? '{}') as {
        signatureId: string;
        inputs: Array<{ portId: string; mode: string; columnIndex?: number }>;
      };
      expect(payload.signatureId).toBe(REGRESSION_SIGNATURE);
      expect(payload.inputs).toEqual([
        expect.objectContaining({ portId: 'x', mode: 'cell', columnIndex: 0 }),
        expect.objectContaining({ portId: 'y', mode: 'cell', columnIndex: 1 }),
      ]);
      // The edge exists, so the table cannot be closed under it.
      expect(store().dependencies.getDependents(srcId)).toContain(id);
    } finally {
      stub.restore();
    }
  });

  it('refuses when there is no second column to pair with', async () => {
    const stub = stubBackend({});
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      expect(store().addRelationEnumCard(srcId, 0)).toBeNull();
    } finally {
      stub.restore();
    }
  });

  it('re-binds a cell port to another column (a binding, not a parameter)', async () => {
    const stub = stubBackend({});
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    try {
      const srcId = await loadSource(
        [[1, 2, 3], [2, 4, 6], [3, 6, 9]],
        ['X', 'Y', 'Z'],
      );
      const id = store().addRelationEnumCard(srcId, 0)!;
      await tick();
      store().setPortColumn(id, 'x', 2);
      await tick();

      const card = store().cards.find((c) => c.id === id) as FunctionCardModel;
      const x = card.inputs.find((input) => input.portId === 'x')!;
      expect(x.target.type === 'cell' ? x.target.column : -1).toBe(2);
      // Params stay empty: which column feeds a port is data flow, not a setting.
      expect(card.params.formulas).toBeUndefined();

      // Out-of-range columns and unknown ports are no-ops, never a silent rebind to 0.
      store().setPortColumn(id, 'x', 99);
      store().setPortColumn(id, 'nope', 1);
      const after = store().cards.find((c) => c.id === id) as FunctionCardModel;
      const stillX = after.inputs.find((input) => input.portId === 'x')!;
      expect(stillX.target.type === 'cell' ? stillX.target.column : -1).toBe(2);

      const patch = stub.calls.find((call) => call.method === 'PATCH');
      expect(patch).toBeDefined();
      const body = JSON.parse(patch!.body ?? '{}') as {
        inputs: Array<{ portId: string; mode: string; columnIndex?: number }>;
      };
      // One PATCH carries the new binding; the node itself is not recreated.
      expect(body.inputs.find((input) => input.portId === 'x')).toEqual(
        expect.objectContaining({ mode: 'cell', columnIndex: 2 }),
      );
    } finally {
      stub.restore();
    }
  });
});

/**
 * "换文件" — the operation a data card never had.
 *
 * A saved workspace is only reusable as a template if its tables can be given a new day's
 * data while the cards, the wiring and the formulas stay put. These tests lock the rules:
 * the card is untouched, charts follow (they are views), function cards' frozen inputs
 * follow the corresponding *slot* (data change, not a view change), the replaced matrix is
 * released only when nothing reads it, and a shared parse is never written through.
 */
describe('replaceCardSources — a data card can change its file', () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  interface Registration {
    name: string;
    matrixId: number;
  }

  /** Observe the transport instead of talking to a server. */
  function stubBackend() {
    let nextServerMatrix = 500;
    const registrations: Registration[] = [];
    const patches: Array<{
      nodeId: number;
      inputs?: PortBindingDto[];
    }> = [];
    const deletedMatrices: number[] = [];
    const spies = [
      vi.spyOn(BackendClient.prototype, 'registerMatrix').mockImplementation(async (name) => {
        const matrixId = nextServerMatrix++;
        registrations.push({ name, matrixId });
        return { ok: true, matrixId, revision: 1 };
      }),
      vi.spyOn(BackendClient.prototype, 'createNode').mockImplementation(async () => ({
        ok: true,
        nodeId: 900,
        state: 'dirty',
        resultMatrixId: nextServerMatrix++,
      })),
      vi.spyOn(BackendClient.prototype, 'patchNode').mockImplementation(async (nodeId, patch) => {
        patches.push({ nodeId, inputs: patch.inputs });
        return { ok: true, nodeId, state: 'dirty' };
      }),
      vi.spyOn(BackendClient.prototype, 'deleteMatrix').mockImplementation(async (matrixId) => {
        deletedMatrices.push(matrixId);
        return { ok: true };
      }),
    ];
    return {
      registrations,
      patches,
      deletedMatrices,
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  }

  let backend: ReturnType<typeof stubBackend> | null = null;
  beforeEach(() => {
    backend = stubBackend();
  });
  afterEach(() => {
    backend?.restore();
    backend = null;
  });

  const matrixCard = (cardId: number) =>
    store().cards.find((card) => card.id === cardId) as MatrixCardModel;

  it('swaps the file and leaves the card itself untouched', async () => {
    const cardId = store().addMatrixCard([{ name: 'day1.txt', matrix: matrix([[1], [2]]) }]);
    await tick();
    const before = matrixCard(cardId);

    expect(
      store().replaceCardSources(cardId, [
        { name: 'day2.txt', matrix: matrix([[9], [8]]) },
      ]),
    ).toBe(true);

    const after = matrixCard(cardId);
    expect(after.sources.map((source) => source.name)).toEqual(['day2.txt']);
    expect(after.activeSource).toBe(0);
    // Identity, geometry and the (empty) edge list do not move.
    expect([after.x, after.y, after.width, after.height, after.z]).toEqual([
      before.x,
      before.y,
      before.width,
      before.height,
      before.z,
    ]);
    expect(after.inputs).toEqual([]);
    expect(store().matrices.get(after.sources[0].matrixId)!.cell(0, 0)).toBe(9);
  });

  it('re-points a dependent chart at the new file', async () => {
    const cardId = store().addMatrixCard([
      { name: 'a.txt', matrix: matrix([[1, 2], [3, 4]], ['A', 'B']) },
    ]);
    const chartId = store().addChartCard(cardId, 0)!;
    await tick();
    const chartBefore = store().cards.find((card) => card.id === chartId) as ChartCardModel;
    expect(chartBefore.config.sources[0].raw).toEqual([1, 3]);

    store().replaceCardSources(cardId, [
      { name: 'b.txt', matrix: matrix([[7, 8], [9, 10]], ['A', 'B']) },
    ]);

    const chart = store().cards.find((card) => card.id === chartId) as ChartCardModel;
    const newMatrixId = matrixCard(cardId).sources[0].matrixId;
    expect(chart.config.sources[0].matrixId).toBe(newMatrixId);
    expect(chart.config.sources[0].raw).toEqual([7, 9]);
    // The authoritative edge is re-derived from the config, never left stale.
    expect(chart.inputs[0].target.matrixId).toBe(newMatrixId);
  });

  it('re-points a function card’s frozen input and recomputes it (no offer, no click)', async () => {
    const cardId = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1], [2]], ['A']) }]);
    await tick();
    const formulaId = store().addFormulaCard(cardId)!;
    await tick();
    const fnBefore = store().cards.find((card) => card.id === formulaId) as FunctionCardModel;
    expect(fnBefore.node?.nodeId).toBe(900);

    store().replaceCardSources(cardId, [{ name: 'b.txt', matrix: matrix([[5], [6]], ['A']) }]);
    await tick();
    await tick();

    const fn = store().cards.find((card) => card.id === formulaId) as FunctionCardModel;
    const newMatrixId = matrixCard(cardId).sources[0].matrixId;
    // The input follows the same slot, and the graph edge still names the same data card.
    expect(fn.inputs[0].target).toMatchObject({ cardId, matrixId: newMatrixId });
    // One PATCH, bound to the *server* id of the new content.
    const patch = backend!.patches.at(-1);
    const serverId = backend!.registrations.find((entry) => entry.name === 'b.txt')!.matrixId;
    expect(patch?.nodeId).toBe(900);
    expect(patch?.inputs?.[0]).toMatchObject({ portId: 'src', sourceMatrixId: serverId });
  });

  it('replaces one slot of a multi-file card and keeps the other files', async () => {
    const cardId = store().addMatrixCard([
      { name: 'a.txt', matrix: matrix([[1]]) },
      { name: 'b.txt', matrix: matrix([[2]]) },
    ]);
    const keepId = matrixCard(cardId).sources[0].matrixId;
    store().setActiveSource(cardId, 1);

    expect(
      store().replaceCardSources(cardId, [{ name: 'x.txt', matrix: matrix([[5]]) }], 1),
    ).toBe(true);

    const after = matrixCard(cardId);
    expect(after.sources.map((source) => source.name)).toEqual(['a.txt', 'x.txt']);
    expect(after.activeSource).toBe(1);
    expect(after.sources[0].matrixId).toBe(keepId);
    expect(store().matrices.has(keepId)).toBe(true);

    // The control only ever replaces the file the card is showing.
    expect(
      store().replaceCardSources(cardId, [{ name: 'y.txt', matrix: matrix([[9]]) }], 0),
    ).toBe(false);
    expect(matrixCard(cardId).sources[0].name).toBe('a.txt');
  });

  it('releases a replaced matrix only when nothing reads it', async () => {
    const cardId = store().addMatrixCard([
      { name: 'a.txt', matrix: matrix([[1]]) },
      { name: 'b.txt', matrix: matrix([[2]]) },
    ]);
    const oldIds = matrixCard(cardId).sources.map((source) => source.matrixId);

    store().replaceCardSources(cardId, [
      { name: 'c.txt', matrix: matrix([[7]]) },
      { name: 'd.txt', matrix: matrix([[8]]) },
    ]);

    // Nothing depends on this card, so both old parses are gone (and so are their
    // identity-cache keys — a stale key would hand the next open the wrong bytes).
    for (const oldId of oldIds) {
      expect(store().matrices.has(oldId)).toBe(false);
      expect([...store().matrixIdByIdentity.values()]).not.toContain(oldId);
    }
    expect(store().matrices.size).toBe(2);
  });

  it('re-picking the same bytes is a no-op (same parse, new label)', async () => {
    const identity = { size: 1024, lastModified: 1_700_000_000_000 };
    const cardId = store().addMatrixCard([
      { name: 'a.txt', matrix: matrix([[1]]), identity },
    ]);
    const matrixId = matrixCard(cardId).sources[0].matrixId;

    expect(
      store().replaceCardSources(cardId, [
        { name: 'a-again.txt', matrix: matrix([[1]]), identity },
      ]),
    ).toBe(true);

    const after = matrixCard(cardId);
    expect(after.sources[0].name).toBe('a-again.txt');
    expect(after.sources[0].matrixId).toBe(matrixId);
    expect(store().matrices.size).toBe(1);
  });

  it('never writes through a shared parse: the other card keeps its numbers', async () => {
    // Two cards opened from the same bytes share one matrix (an intentional parse cache).
    // Replacing one of them must copy-on-write, never mutate the shared matrix.
    const identity = { size: 4242, lastModified: 77 };
    const first = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1]]), identity }]);
    const second = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1]]), identity }]);
    const sharedId = matrixCard(first).sources[0].matrixId;
    expect(matrixCard(second).sources[0].matrixId).toBe(sharedId);

    store().replaceCardSources(first, [{ name: 'a2.txt', matrix: matrix([[9]]) }]);

    const replaced = matrixCard(first).sources[0].matrixId;
    expect(replaced).not.toBe(sharedId);
    expect(matrixCard(second).sources[0].matrixId).toBe(sharedId);
    expect(store().matrices.get(sharedId)!.cell(0, 0)).toBe(1);
    expect(store().matrices.get(replaced)!.cell(0, 0)).toBe(9);
  });

  it('round-trips through the snapshot', async () => {
    const cardId = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1]]) }]);
    store().replaceCardSources(cardId, [{ name: 'b.txt', matrix: matrix([[9]]) }]);
    const snapshot = store().toSnapshot();

    store().reset();
    store().loadSnapshot(snapshot);

    const restored = matrixCard(cardId);
    expect(restored.sources.map((source) => source.name)).toEqual(['b.txt']);
    expect(store().matrices.get(restored.sources[0].matrixId)!.cell(0, 0)).toBe(9);
  });

  it('refuses a card that is not a data card', () => {
    const cardId = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1, 2]]) }]);
    const chartId = store().addChartCard(cardId, 0)!;
    expect(
      store().replaceCardSources(chartId, [{ name: 'b.txt', matrix: matrix([[1]]) }]),
    ).toBe(false);
  });
});

describe('closeAllCards releases the compute graph', () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it('deletes the nodes before the uploaded tables', async () => {
    // The backend cannot see a card disappear; if "close all" only cleared the browser, a
    // reopened workspace inherited nodes that still read the old matrices — and those
    // leaked readers refuse the DELETE a file replacement needs.
    const calls: string[] = [];
    const spies = [
      vi.spyOn(BackendClient.prototype, 'registerMatrix').mockResolvedValue({
        ok: true,
        matrixId: 700,
        revision: 1,
      }),
      vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
        ok: true,
        nodeId: 900,
        state: 'dirty',
        resultMatrixId: 901,
      }),
      vi.spyOn(BackendClient.prototype, 'deleteNode').mockImplementation(async (nodeId) => {
        calls.push(`node:${nodeId}`);
        return { ok: true };
      }),
      vi.spyOn(BackendClient.prototype, 'deleteMatrix').mockImplementation(async (matrixId) => {
        calls.push(`matrix:${matrixId}`);
        return { ok: true };
      }),
    ];
    try {
      const cardId = store().addMatrixCard([{ name: 'a.txt', matrix: matrix([[1]]) }]);
      await tick();
      store().addFormulaCard(cardId);
      await tick();
      store().closeAllCards();
      await tick();
      await tick();
      await tick();
      expect(calls).toEqual(['node:900', 'matrix:700']);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

// ── in-flight regressions: stale summary error, dropped "show all", double clean-run pull ──
describe('in-flight regressions: summary currency, explicit full load, single clean-run pull', () => {
  /** Spy-level backend: uploads and node teardown answer at once; each race gates its own call. */
  function stubClient() {
    let nextServerMatrix = 600;
    const spies = [
      vi.spyOn(BackendClient.prototype, 'registerMatrix').mockImplementation(async () => ({
        ok: true,
        matrixId: nextServerMatrix++,
        revision: 1,
      })),
      vi.spyOn(BackendClient.prototype, 'deleteNode').mockResolvedValue({ ok: true }),
    ];
    return {
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  }

  type ComputeAnswer = Awaited<ReturnType<BackendClient['computeNode']>>;

  /**
   * Start a summary compute, switch the card's active file while the compute is on the
   * wire, then land the given failure. Returns the panel entry the failure left behind.
   */
  async function summaryFailureAfterFileSwitch(answer: ComputeAnswer) {
    const backend = stubClient();
    const createSpy = vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
      ok: true,
      nodeId: 700,
      state: 'dirty',
    });
    let settleCompute!: (answer: ComputeAnswer) => void;
    const computeGate = new Promise<ComputeAnswer>((resolve) => {
      settleCompute = resolve;
    });
    const computeSpy = vi
      .spyOn(BackendClient.prototype, 'computeNode')
      .mockImplementation(() => computeGate);
    try {
      const cardId = store().addMatrixCard([
        { name: 'a.txt', matrix: matrix([[1], [2]]) },
        { name: 'b.txt', matrix: matrix([[3], [4]]) },
      ]);
      await tick();
      store().computeSummary(cardId);
      await flush();
      expect(store().summaries[cardId]?.status).toBe('computing');
      // The user switches the file mid-compute: the panel's node is released, it goes idle.
      store().setActiveSource(cardId, 1);
      expect(store().summaries[cardId]?.status).toBe('idle');
      settleCompute(answer);
      await flush();
      return store().summaries[cardId];
    } finally {
      computeSpy.mockRestore();
      createSpy.mockRestore();
      backend.restore();
    }
  }

  it('computeSummary: a transport failure after the source switched paints no error on the new source', async () => {
    const entry = await summaryFailureAfterFileSwitch({ ok: false, code: 'internalError' });
    expect(entry?.status).toBe('idle');
    expect(entry?.code).toBeUndefined();
    expect(entry?.result ?? null).toBeNull();
  });

  it('computeSummary: a node error after the source switched paints no error on the new source', async () => {
    const entry = await summaryFailureAfterFileSwitch({
      ok: true,
      state: 'error',
      code: 'runtimeError',
    });
    expect(entry?.status).toBe('idle');
    expect(entry?.code).toBeUndefined();
    expect(entry?.result ?? null).toBeNull();
  });

  it.each([true, false])('ignores an old summary window after reset (ok=%s)', async (ok) => {
    const backend = stubClient();
    const createSpy = vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
      ok: true, nodeId: 710, state: 'dirty',
    });
    const computeSpy = vi.spyOn(BackendClient.prototype, 'computeNode').mockResolvedValue({
      ok: true, state: 'done', resultMatrixIds: [910],
    });
    const getSpy = vi.spyOn(BackendClient.prototype, 'getNode').mockResolvedValue({
      nodeId: 710, state: 'done', params: {}, resultMatrixId: 910,
    });
    type WindowAnswer = Awaited<ReturnType<BackendClient['window']>>;
    let settle!: (answer: WindowAnswer) => void;
    const pending = new Promise<WindowAnswer>((resolve) => { settle = resolve; });
    const windowSpy = vi.spyOn(BackendClient.prototype, 'window').mockReturnValue(pending);
    try {
      const addTable = (value: number) => store().addMatrixCard([
        { name: 'table.txt', matrix: matrix([[value]]) },
      ]);
      const oldId = addTable(11);
      await tick();
      store().computeSummary(oldId);
      await vi.waitFor(() => expect(windowSpy).toHaveBeenCalledWith(910, 0, expect.any(Number)));

      store().reset();
      const newId = addTable(99);
      expect(newId).toBe(oldId);
      store().setSummaryOpen(newId, true);
      expect(store().summaries[newId]?.status).toBe('idle');
      settle(ok ? {
        ok: true, rows: 1, columns: 1, data: [Float64Array.of(11)], names: ['old'],
        totalRows: 1, totalCols: 1,
      } : { ok: false, code: 'internalError' });
      await flush();

      expect(store().summaries[newId]).toMatchObject({ status: 'idle', result: null });
      expect(store().summaries[newId]?.code).toBeUndefined();
    } finally {
      settle({ ok: false, code: 'internalError' });
      await flush();
      for (const spy of [createSpy, computeSpy, getSpy, windowSpy]) spy.mockRestore();
      backend.restore();
    }
  });

  it('computeSummary: clamps malformed frame rows to the selected stat labels', async () => {
    const backend = stubClient();
    const createSpy = vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
      ok: true,
      nodeId: 710,
      state: 'done',
      resultMatrixId: 910,
      resultMatrixIds: [910],
    });
    const computeSpy = vi.spyOn(BackendClient.prototype, 'computeNode').mockResolvedValue({
      ok: true,
      state: 'done',
      resultMatrixIds: [910],
    });
    const getSpy = vi.spyOn(BackendClient.prototype, 'getNode').mockResolvedValue({
      nodeId: 710,
      state: 'done',
      params: {},
      resultMatrixId: 910,
    });
    const windowSpy = vi.spyOn(BackendClient.prototype, 'window').mockResolvedValue({
      ok: true,
      rows: 12,
      columns: 1,
      data: [Float64Array.from({ length: 12 }, (_, row) => row)],
      names: ['Pos.1 A'],
      totalRows: 12,
      totalCols: 1,
    });
    try {
      const cardId = store().addMatrixCard([
        { name: 'a.txt', matrix: matrix([[1], [2], [3]]) },
      ]);
      await tick();
      store().setSummaryOpen(cardId, true);
      // Leave just `n` selected, but make the stale frame claim all catalogue rows.
      for (const stat of [...store().summaries[cardId].stats].filter((stat) => stat !== 'n')) {
        store().toggleSummaryStat(cardId, stat);
      }
      store().computeSummary(cardId);
      await flush();
      await flush();

      const result = store().summaries[cardId]?.result;
      expect(result?.stats).toEqual(['n']);
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows[0]).toEqual([0]);
    } finally {
      windowSpy.mockRestore();
      getSpy.mockRestore();
      computeSpy.mockRestore();
      createSpy.mockRestore();
      backend.restore();
    }
  });

  it('loadFullResult: an explicit full load during an in-flight preview still caches every row', async () => {
    const backend = stubClient();
    const createSpy = vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
      ok: true,
      nodeId: 800,
      state: 'done',
      resultMatrixId: 900,
      resultMatrixIds: [900],
    });
    const totalRows = 12_000;
    let releasePreview!: () => void;
    const previewGate = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    let previewHeld = false;
    const windowSpy = vi
      .spyOn(BackendClient.prototype, 'window')
      .mockImplementation(async (_matrixId, start, count) => {
        // Hold only the preview read (the first screenful); full-load paging runs free.
        if (count === 100 && !previewHeld) {
          previewHeld = true;
          await previewGate;
        }
        const end = Math.min(totalRows, start + count);
        const rows = Math.max(0, end - start);
        return {
          ok: true,
          rows,
          columns: 1,
          data: [Float64Array.from({ length: rows }, (_, i) => start + i)],
          names: ['Pos.1 big'],
          totalRows,
          totalCols: 1,
        };
      });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const fId = store().addFormulaCard(srcId)!;
      await flush();
      const card = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      // The preview is still on the wire: nothing has landed in the cache yet.
      expect(store().matrices.get(card.displayMatrixId)!.rowCount()).toBe(0);

      // "Show all" mid-preview — twice: identical explicit requests coalesce, and neither
      // may be dropped onto the preview's first screenful.
      store().loadFullResult(fId);
      store().loadFullResult(fId);
      await flush();
      releasePreview();
      await flush();
      await flush();

      const full = store().matrices.get(card.displayMatrixId)!;
      expect(full.rowCount()).toBe(totalRows);
      expect(full.cell(totalRows - 1, 0)).toBe(totalRows - 1);
      const done = store().cards.find((c) => c.id === fId) as FunctionCardModel;
      expect(done.result?.complete).toBe(true);
      // One preview window + one full pass (5000 + 5000 + 2000): no dropped request, no duplicate.
      expect(windowSpy.mock.calls.length).toBe(4);
    } finally {
      windowSpy.mockRestore();
      createSpy.mockRestore();
      backend.restore();
    }
  });

  it('runScriptCard: a clean run fetches the result exactly once and refreshes dependents once', async () => {
    const backend = stubClient();
    const spies: Array<{ mockRestore: () => void }> = [
      vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
        ok: true,
        nodeId: 850,
        state: 'dirty',
        resultMatrixId: 950,
        resultMatrixIds: [950],
      }),
      vi.spyOn(BackendClient.prototype, 'patchNode').mockResolvedValue({
        ok: true,
        nodeId: 850,
        state: 'dirty',
      }),
      vi.spyOn(BackendClient.prototype, 'computeNode').mockResolvedValue({
        ok: true,
        state: 'done',
        resultMatrixIds: [950],
      }),
    ];
    const windowSpy = vi
      .spyOn(BackendClient.prototype, 'window')
      .mockImplementation(async (_matrixId, start, count) => {
        const end = Math.min(2, start + count);
        const rows = Math.max(0, end - start);
        return {
          ok: true,
          rows,
          columns: 1,
          data: [Float64Array.from({ length: rows }, (_, i) => (start + i + 1) * 10)],
          names: ['Pos.1'],
          totalRows: 2,
          totalCols: 1,
        };
      });
    try {
      const srcId = await loadSource([[1], [2]], ['A']);
      const scriptId = store().addScriptCard([srcId])!;
      await flush(); // creation push: the node is born dirty, nothing is pulled yet
      const refreshSpy = vi.spyOn(store(), 'refreshDependentsOf');
      spies.push(refreshSpy);

      store().runScriptCard(scriptId);
      await flush();
      await flush();

      expect(store().scriptRuns[scriptId]?.status).toBe('done');
      // The fetch path: display-cache reads ask for more than the 5-row panel preview.
      const resultFetches = windowSpy.mock.calls.filter(([id, , count]) => id === 950 && count > 5);
      expect(resultFetches.length).toBe(1);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      const card = store().cards.find((c) => c.id === scriptId) as FunctionCardModel;
      // The autoRun arming must survive the single-pull fix.
      expect(card.autoRun).toBe(true);
      expect(card.result?.complete).toBe(true);
      const cached = store().matrices.get(card.displayMatrixId)!;
      expect(cached.rowCount()).toBe(2);
      expect(cached.cell(0, 0)).toBe(10);
      expect(cached.cell(1, 0)).toBe(20);
    } finally {
      for (const spy of spies) spy.mockRestore();
      windowSpy.mockRestore();
      backend.restore();
    }
  });
});

describe('summary excludes categorical columns', () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  function stubBackend() {
    return [
      vi.spyOn(BackendClient.prototype, 'registerMatrix').mockResolvedValue({
        ok: true,
        matrixId: 600,
        revision: 1,
      }),
      vi.spyOn(BackendClient.prototype, 'createNode').mockResolvedValue({
        ok: true,
        nodeId: 700,
        state: 'dirty',
      }),
      vi.spyOn(BackendClient.prototype, 'computeNode').mockResolvedValue({
        ok: true,
        state: 'done',
        resultMatrixIds: [910],
      }),
      vi.spyOn(BackendClient.prototype, 'getNode').mockResolvedValue({
        nodeId: 700,
        state: 'done',
        params: {},
        resultMatrixId: 910,
      }),
      vi.spyOn(BackendClient.prototype, 'window').mockResolvedValue({
        ok: true,
        rows: 1,
        columns: 1,
        data: [Float64Array.of(3)],
        names: ['Value'],
        totalRows: 1,
        totalCols: 1,
      }),
    ];
  }

  it('sends only the numeric columns to the summary node', async () => {
    const spies = stubBackend();
    try {
      const mixed = matrix([[1, 0], [2, 1], [3, 0]], ['Value', 'Result']);
      mixed.setColumnCategories(1, ['OK', 'NG']);
      const cardId = store().addMatrixCard([{ name: 'categories.csv', matrix: mixed }]);
      await tick();
      store().setSummaryOpen(cardId, true);
      store().computeSummary(cardId);
      await flush();
      await flush();

      // Result categories are codes 0/1; the backend cannot know they are labels, so the
      // node must be told which columns are measurements — never "every column".
      const create = spies[1].mock.calls.at(-1) as unknown as [
        unknown,
        { signatureId: string; params: Record<string, unknown> },
      ];
      expect(create[1].signatureId).toBe('builtin:summary');
      expect(create[1].params.columns).toEqual(['Value']);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('reuses the numeric selection when the statistic filter is patched', async () => {
    const spies = stubBackend();
    try {
      const mixed = matrix([[1, 0], [2, 1]], ['Value', 'Result']);
      mixed.setColumnCategories(1, ['OK', 'NG']);
      const cardId = store().addMatrixCard([{ name: 'categories.csv', matrix: mixed }]);
      await tick();
      store().setSummaryOpen(cardId, true);
      store().computeSummary(cardId);
      await flush();
      await flush();
      const patchSpy = vi.spyOn(BackendClient.prototype, 'patchNode').mockResolvedValue({
        ok: true,
        nodeId: 700,
        state: 'dirty',
      });
      try {
        store().toggleSummaryStat(cardId, 'mean');
        await flush();
        const patch = patchSpy.mock.calls.at(-1) as unknown as [
          number,
          { params: Record<string, unknown> },
        ];
        expect(patch[1].params.columns).toEqual(['Value']);
      } finally {
        patchSpy.mockRestore();
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('lets the user exclude a numeric-coded identifier from the columns', async () => {
    const spies = stubBackend();
    try {
      // Batch is a numeric code, not a measurement; metadata cannot tell it apart from a
      // real numeric column, so the panel's column filter is the explicit way to drop it.
      const mixed = matrix([[101, 1.5], [102, 2.5], [103, 3.5]], ['Batch', 'Value']);
      const cardId = store().addMatrixCard([{ name: 'codes.csv', matrix: mixed }]);
      await tick();
      store().setSummaryOpen(cardId, true);
      store().computeSummary(cardId);
      await flush();
      await flush();
      const create = spies[1].mock.calls.at(-1) as unknown as [
        unknown,
        { params: Record<string, unknown> },
      ];
      expect(create[1].params.columns).toEqual(['Batch', 'Value']);

      const patchSpy = vi.spyOn(BackendClient.prototype, 'patchNode').mockResolvedValue({
        ok: true,
        nodeId: 700,
        state: 'dirty',
      });
      try {
        store().toggleSummaryColumn(cardId, 'Batch');
        await flush();
        const patch = patchSpy.mock.calls.at(-1) as unknown as [
          number,
          { params: Record<string, unknown> },
        ];
        expect(patch[1].params.columns).toEqual(['Value']);
        expect(store().summaries[cardId]).toMatchObject({
          columns: ['Value'],
          status: 'dirty',
          result: null,
        });
        // The last column cannot be unchecked: that would be badSignatureParams on the wire.
        store().toggleSummaryColumn(cardId, 'Value');
        expect(store().summaries[cardId].columns).toEqual(['Value']);
      } finally {
        patchSpy.mockRestore();
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('addresses duplicate or case-colliding annotations by posName', async () => {
    const spies = stubBackend();
    try {
      // Backend matching is case-insensitive and by annotation first; both "Batch" and
      // "batch" would otherwise select both columns. Colliding keys switch to the posName,
      // which the backend tries first, so each checkbox names exactly one column.
      const mixed = matrix([[101, 201, 1.5], [102, 202, 2.5]], ['Batch', 'batch', 'Value']);
      const cardId = store().addMatrixCard([{ name: 'collide.csv', matrix: mixed }]);
      await tick();
      store().setSummaryOpen(cardId, true);
      store().computeSummary(cardId);
      await flush();
      await flush();
      const create = spies[1].mock.calls.at(-1) as unknown as [
        unknown,
        { params: Record<string, unknown> },
      ];
      expect(create[1].params.columns).toEqual(['Pos.1', 'Pos.2', 'Value']);

      const patchSpy = vi.spyOn(BackendClient.prototype, 'patchNode').mockResolvedValue({
        ok: true,
        nodeId: 700,
        state: 'dirty',
      });
      try {
        store().toggleSummaryColumn(cardId, 'Pos.1');
        await flush();
        const patch = patchSpy.mock.calls.at(-1) as unknown as [
          number,
          { params: Record<string, unknown> },
        ];
        expect(patch[1].params.columns).toEqual(['Pos.2', 'Value']);
      } finally {
        patchSpy.mockRestore();
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('reports no numeric columns instead of asking the backend to summarise codes', async () => {
    const spies = stubBackend();
    try {
      const mixed = matrix([[0], [1]], ['Result']);
      mixed.setColumnCategories(0, ['OK', 'NG']);
      const cardId = store().addMatrixCard([{ name: 'categories-only.csv', matrix: mixed }]);
      await tick();
      store().setSummaryOpen(cardId, true);
      store().computeSummary(cardId);
      await flush();
      await flush();

      expect(spies[1]).not.toHaveBeenCalled(); // no summary node for a table of labels
      expect(store().summaries[cardId]).toMatchObject({
        status: 'error',
        code: 'noNumericColumns',
        result: null,
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('relation enumeration card default size (C3)', () => {
  it('is born roomy enough for the three-column layout', () => {
    const srcId = store().addMatrixCard([
      { name: 'xy.csv', matrix: matrix([[1, 2], [2, 4], [3, 5]], ['x', 'y']) },
    ]);
    const relationId = store().addRelationEnumCard(srcId, 0)!;
    const card = store().cards.find((entry) => entry.id === relationId)!;
    // The old 480px width left ~150px for the result grid between the 168px inputs and the
    // 184px outputs panel, cutting the five-column statistics table.
    expect(card.width).toBeGreaterThanOrEqual(720);
  });
});
