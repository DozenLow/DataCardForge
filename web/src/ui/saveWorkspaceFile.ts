/**
 * One implementation for "save the workspace as a file", shared by the menu and the
 * last-resort error page. Keeping it out of the App component lets a crashed render tree
 * still offer the same download (the store lives outside React).
 */
import { downloadText, serializeWorkspace } from './fileActions.ts';
import { isScriptCard } from './types.ts';
import { hashWorkspaceBytes } from './workspaceTrust.ts';
import { useWorkspace } from './workspaceStore.ts';

export function saveWorkspaceToFile(): { name: string; bytes: number } {
  const state = useWorkspace.getState();
  const snapshot = state.toSnapshot();
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const name = `datacardforge-${stamp}.json`;
  const text = serializeWorkspace(snapshot);
  const bytes = downloadText(name, text, 'application/json');
  // The saved file is the user's own work, so reopening it needs no new trust prompt. The
  // hash describes the exact bytes that just went to disk.
  const scriptIds = snapshot.cards.filter((card) => isScriptCard(card)).map((card) => card.id);
  if (scriptIds.length > 0) {
    void hashWorkspaceBytes(new TextEncoder().encode(text).buffer).then((hash) =>
      state.recordSavedWorkspace(hash, scriptIds),
    );
  }
  return { name, bytes };
}
