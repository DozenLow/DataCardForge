/**
 * The terminal gate shown after the backend process has been replaced.
 *
 * A new process has none of the nodes or matrices the browser is holding. Reconnecting
 * would bind every card to fresh, empty server state and silently show plausible-looking
 * "not computed" results. The only honest continuation is to save the local workspace and
 * reload the page; this component owns that choice and blocks the application behind it.
 */
import { useState } from 'react';

import { saveWorkspaceToFile } from '../saveWorkspaceFile.ts';
import { useTranslator } from '../workspaceStore.ts';

export function RestartGate({
  onSave = saveWorkspaceToFile,
  onReload,
}: {
  /** Defaults to the shared file download; injectable for tests. */
  onSave?: () => { name: string };
  onReload?: () => void;
}) {
  const { t } = useTranslator();
  const reload = onReload ?? (() => window.location.reload());
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const save = (): void => {
    try {
      const { name } = onSave();
      setNote({ ok: true, text: t('dialog.pageErrorSaved', { name }) });
    } catch (error) {
      setNote({
        ok: false,
        text: t('dialog.pageErrorSaveFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      });
    }
  };
  return (
    <div
      className="backend-gate"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="backend-gate-title"
      aria-describedby="backend-gate-body"
      data-testid="backend-gate"
    >
      <div className="backend-gate__panel">
        <h2 className="backend-gate__title" id="backend-gate-title">
          {t('backend.restarted.title')}
        </h2>
        <p className="backend-gate__body" id="backend-gate-body">
          {t('backend.restarted.body')}
        </p>
        <div className="backend-gate__actions">
          <button type="button" className="card__control" onClick={save}>
            {t('backend.restarted.save')}
          </button>
          <button
            type="button"
            className="card__control backend-gate__reload"
            onClick={reload}
          >
            {t('backend.restarted.reload')}
          </button>
        </div>
        {note ? (
          <p
            className={`backend-gate__note${note.ok ? '' : ' backend-gate__note--error'}`}
            role={note.ok ? 'status' : 'alert'}
          >
            {note.text}
          </p>
        ) : null}
      </div>
    </div>
  );
}
