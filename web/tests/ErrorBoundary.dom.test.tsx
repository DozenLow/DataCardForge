/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ErrorBoundary } from '../src/ui/ErrorBoundary.tsx';
import { saveWorkspaceToFile } from '../src/ui/saveWorkspaceFile.ts';
import { useWorkspace } from '../src/ui/workspaceStore.ts';

vi.mock('../src/ui/saveWorkspaceFile.ts', () => ({
  saveWorkspaceToFile: vi.fn(() => ({ name: 'saved.json', bytes: 12 })),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Boom(): never {
  throw new Error('render failure for the boundary test');
}

describe('root ErrorBoundary', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    useWorkspace.getState().reset();
    useWorkspace.setState({ locale: 'en' });
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    consoleError.mockRestore();
    document.body.replaceChildren();
    vi.clearAllMocks();
  });

  it('shows the page-level failure and keeps the save/reload choices reachable', async () => {
    expect(host.querySelector('.root-error')).not.toBeNull();
    expect(host.textContent).toContain('The page failed to render');
    const buttons = [...host.querySelectorAll('button')];
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Try to save the workspace',
      'Reload the page',
    ]);
  });

  it('best-effort saves through the store-backed file action', async () => {
    const save = host.querySelector<HTMLButtonElement>('button');
    await act(async () => save?.click());
    expect(saveWorkspaceToFile).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('Saved "saved.json"');
  });
});
