/** @vitest-environment jsdom */
import { StrictMode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MatrixData } from '../src/core/MatrixData.ts';
import { useWorkspace } from '../src/ui/workspaceStore.ts';
import type { FunctionCardModel } from '../src/ui/types.ts';
import { FormulaCard } from '../src/ui/components/FormulaCard.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const store = () => useWorkspace.getState();
const roots: ReturnType<typeof createRoot>[] = [];
let restoreFetch: (() => void) | null = null;

function json(body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    text: async () => text,
    json: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  } as unknown as Response;
}

function frame(columns: number[][], names: string[]): ArrayBuffer {
  const rows = columns[0]?.length ?? 0;
  const cols = columns.length;
  const namesBytes = new TextEncoder().encode(JSON.stringify(names));
  const buffer = new ArrayBuffer(24 + cols * rows * 8 + namesBytes.length);
  const view = new DataView(buffer);
  view.setUint32(0, 0x44434d32, true);
  view.setUint32(4, rows, true);
  view.setUint32(8, cols, true);
  view.setUint32(12, namesBytes.length, true);
  view.setUint32(16, rows, true);
  view.setUint32(20, cols, true);
  let offset = 24;
  for (const column of columns) {
    for (let r = 0; r < rows; ++r) view.setFloat64(offset + r * 8, column[r] ?? NaN, true);
    offset += rows * 8;
  }
  new Uint8Array(buffer, offset, namesBytes.length).set(namesBytes);
  return buffer;
}

function stubBackend(conversions: unknown[] | undefined) {
  const originalFetch = globalThis.fetch;
  let nextMatrixId = 800;
  let nextNodeId = 1;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/api/matrices') && method === 'POST') {
      return json({ matrixId: nextMatrixId++, revision: 1 });
    }
    if (url.endsWith('/api/nodes') && method === 'POST') {
      const resultMatrixId = nextMatrixId++;
      return json({
        nodeId: nextNodeId++,
        resultMatrixId,
        resultMatrixIds: [resultMatrixId],
        state: 'done',
        ...(conversions !== undefined ? { unitConversions: conversions } : {}),
      });
    }
    if (url.includes('/window')) {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => frame([[2, 4]], ['Pos.1 Col1']),
        json: async () => ({}),
        text: async () => '',
      } as unknown as Response;
    }
    return json({});
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 24; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountCard() {
  const source = new MatrixData();
  source.appendColumn('Pos.1', [1, 2]);
  source.setColumnAnnotation(0, 'A');
  const sourceCard = store().addMatrixCard([{ name: 'a.csv', matrix: source }]);
  const cardId = store().addFormulaCard(sourceCard)!;
  await settle();
  const card = store().cards.find((entry) => entry.id === cardId) as FunctionCardModel;
  const result = store().matrices.get(card.displayMatrixId);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  const paint = async () => {
    const live = store().cards.find((entry) => entry.id === cardId) as FunctionCardModel;
    await act(async () => {
      root.render(
        <StrictMode>
          <FormulaCard
            card={live}
            resultMatrix={store().matrices.get(live.displayMatrixId)}
            sourceColumnNames={['A']}
            inputs={[]}
            onRenameOutputColumn={() => {}}
            onSetColumnContract={() => {}}
            onOpenChart={() => null}
            onOpenFunction={() => {}}
            active
            closeBlocked={false}
            onClose={() => {}}
            onCloseBlocked={() => {}}
            onActivate={() => {}}
          />
        </StrictMode>,
      );
    });
  };
  await paint();
  return { host, cardId: card.id, paint, hadResult: result !== undefined };
}

describe('automatic-conversion column marker', () => {
  beforeEach(() => {
    store().reset();
    store().setLocale('zh');
  });
  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => root.unmount());
    }
    document.body.replaceChildren();
    restoreFetch?.();
    restoreFetch = null;
  });

  it('is shown on the result column header and renders details in its title', async () => {
    restoreFetch = stubBackend([
      { formula: 0, pair: 0, factor: 0.01, from: 'cm', to: 'km' },
    ]);
    const mounted = await mountCard();
    expect(mounted.hadResult).toBe(true);
    const marker = mounted.host.querySelector<HTMLElement>('[data-testid="column-conversion-0"]');
    expect(marker).not.toBeNull();
    expect(marker?.textContent).toBe('换算');
    expect(marker?.getAttribute('title')).toBe('自动换算：cm → km（× 0.01）');
  });

  it('disappears when a new done result has no conversion to report', async () => {
    restoreFetch = stubBackend([
      { formula: 0, pair: 0, factor: 0.01, from: 'cm', to: 'km' },
    ]);
    const mounted = await mountCard();
    const card = store().cards.find((entry) => entry.id === mounted.cardId) as FunctionCardModel;
    expect(card.node?.nodeId).toBeTypeOf('number');
    await act(async () => {
      store().applyNodeEvent({
        seq: 1,
        nodeId: card.node!.nodeId,
        state: 'done',
      });
    });
    await settle();
    await mounted.paint();
    expect(
      mounted.host.querySelector('[data-testid="column-conversion-0"]'),
    ).toBeNull();
  });
});
