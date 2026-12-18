/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RestartGate } from '../src/ui/components/RestartGate.tsx';
import { useWorkspace } from '../src/ui/workspaceStore.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('RestartGate', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(async () => {
    useWorkspace.getState().reset();
    useWorkspace.setState({ locale: 'en' });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
  });

  it('offers saving and reloading without closing itself', async () => {
    const onSave = vi.fn(() => ({ name: 'saved.json' }));
    const onReload = vi.fn();
    await act(async () => {
      root.render(<RestartGate onSave={onSave} onReload={onReload} />);
    });
    const buttons = [...host.querySelectorAll('button')];
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Save current workspace',
      'Reload page',
    ]);
    await act(async () => buttons[0].click());
    await act(async () => buttons[1].click());
    expect(onSave).toHaveBeenCalledOnce();
    expect(onReload).toHaveBeenCalledOnce();
    expect(host.querySelector('.backend-gate')).not.toBeNull();
    expect(host.querySelector('.backend-gate__note')?.textContent).toBe(
      'Saved "saved.json". Open it after reloading.',
    );
  });

  it('keeps the gate up and names the failure when saving fails', async () => {
    const onSave = vi.fn(() => {
      throw new Error('disk full');
    });
    await act(async () => {
      root.render(<RestartGate onSave={onSave} />);
    });
    const save = host.querySelector('button');
    expect(save).not.toBeNull();
    await act(async () => save!.click());
    expect(host.querySelector('.backend-gate__note--error')?.textContent).toBe(
      'Save failed: disk full',
    );
    expect(host.querySelector('.backend-gate')).not.toBeNull();
  });
});
