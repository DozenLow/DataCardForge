/**
 * Last-resort boundary for a render tree that failed outside every card's own guard.
 *
 * The workspace store lives outside React, so the fallback can still try to save the
 * in-memory cards. It cannot restore the broken tree; reloading the page is the only way
 * back, and the saved file is what makes that reload non-destructive.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

import { translatorFor } from './i18n.ts';
import { saveWorkspaceToFile } from './saveWorkspaceFile.ts';
import { useWorkspace } from './workspaceStore.ts';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  note: string;
  noteIsError: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, note: '', noteIsError: false };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep the stack available in the console; the fallback only states what happened and
    // offers the two safe actions.
    console.error('DataCardForge render failure', error, info.componentStack);
  }

  private save = (): void => {
    const { t } = this.translator();
    try {
      const { name } = saveWorkspaceToFile();
      this.setState({ note: t('dialog.pageErrorSaved', { name }), noteIsError: false });
    } catch (error) {
      this.setState({
        note: t('dialog.pageErrorSaveFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
        noteIsError: true,
      });
    }
  };

  private translator() {
    const t = translatorFor(useWorkspace.getState().locale);
    return { t };
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    const { t } = this.translator();
    return (
      <div className="root-error" role="alertdialog" aria-modal="true" aria-labelledby="root-error-title">
        <div className="root-error__panel">
          <h1 className="root-error__title" id="root-error-title">
            {t('dialog.pageErrorTitle')}
          </h1>
          <p className="root-error__body">{t('dialog.pageErrorBody')}</p>
          <div className="root-error__actions">
            <button type="button" className="card__control" onClick={this.save}>
              {t('dialog.pageErrorSave')}
            </button>
            <button
              type="button"
              className="card__control"
              onClick={() => window.location.reload()}
            >
              {t('dialog.pageErrorReload')}
            </button>
          </div>
          {this.state.note ? (
            <p
              className={`root-error__note${this.state.noteIsError ? ' root-error__note--error' : ''}`}
              role="status"
            >
              {this.state.note}
            </p>
          ) : null}
        </div>
      </div>
    );
  }
}
