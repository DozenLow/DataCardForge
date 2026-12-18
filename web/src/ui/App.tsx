/**
 * Application root.
 *
 * Owns the cross-cutting concerns that do not belong in a card: the menu actions,
 * file ingestion (picker + drag & drop), CSV export, workspace persistence, and the
 * status line. Card geometry and dependencies live in the workspace store.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { canvasSize, invalidateLayout } from './cardMetrics.ts';
import { formatBytes, translatorFor } from './i18n.ts';
import {
  downloadText,
  matrixToCsv,
  parseFiles,
  pickFiles,
  readWorkspace,
} from './fileActions.ts';
import { exportLiveChart } from '../charts/export.ts';
import { isChartCard, isMatrixCard, isScriptCard, type MatrixSource } from './types.ts';
import { armAlertAudio } from './alerts.ts';
import { saveWorkspaceToFile } from './saveWorkspaceFile.ts';
import { useWorkspace } from './workspaceStore.ts';
import { CardCanvas } from './components/CardCanvas.tsx';
import { EditingMenuHost } from './components/EditingMenu.tsx';
import { HelpDialog } from './components/HelpDialog.tsx';
import { MenuBar } from './components/MenuBar.tsx';
import { StatusBar } from './components/StatusBar.tsx';
import { BlockingGate } from './components/BlockingGate.tsx';
import { RestartGate } from './components/RestartGate.tsx';
import { TrustPanel } from './components/TrustPanel.tsx';
import { WorkspaceEnvBanner } from './components/WorkspaceEnvBanner.tsx';

const WORKSPACE_ACCEPT = '.json,application/json';
const BACKEND_SESSION_POLL_MS = 5_000;


export default function App() {
  const cards = useWorkspace((s) => s.cards);
  const matrices = useWorkspace((s) => s.matrices);
  const locale = useWorkspace((s) => s.locale);
  const addMatrixCard = useWorkspace((s) => s.addMatrixCard);
  const showToast = useWorkspace((s) => s.showToast);
  const tileCards = useWorkspace((s) => s.tileCards);
  const cascadeCards = useWorkspace((s) => s.cascadeCards);
  const resetView = useWorkspace((s) => s.resetView);
  const closeAllCards = useWorkspace((s) => s.closeAllCards);
  const loadSnapshot = useWorkspace((s) => s.loadSnapshot);
  const connectBackend = useWorkspace((s) => s.connectBackend);
  const pollBackendSession = useWorkspace((s) => s.pollBackendSession);
  const startBackendEventLoop = useWorkspace((s) => s.startBackendEventLoop);
  const stopBackendEventLoop = useWorkspace((s) => s.stopBackendEventLoop);
  const backendStatus = useWorkspace((s) => s.backend);

  // Cached per locale, so `t` is referentially stable and the callbacks below do not
  // change identity on every render.
  const t = translatorFor(locale);

  const [status, setStatus] = useState(() => t('status.ready'));
  const shellRef = useRef<HTMLDivElement | null>(null);

  // Keep the status line in the active language until a new message replaces it.
  useEffect(() => {
    setStatus(t('status.ready'));
    document.title = t('app.title');
  }, [locale]); // eslint-disable-line react-hooks/exhaustive-deps

  // The alert sound needs an audio context created under a user gesture; arm it once.
  useEffect(() => armAlertAudio(), []);

  // The first card needs real canvas dimensions, which are only known after mount.
  useEffect(() => {
    const measure = () => {
      const node = shellRef.current;
      if (node) invalidateLayout();
    };
    const observer = new ResizeObserver(measure);
    if (shellRef.current) observer.observe(shellRef.current);
    return () => observer.disconnect();
  }, []);

  // Backend handshake on load. Offline is a VISIBLE banner with a retry —
  // docs/decisions/2026-10-17-backend-owns-compute.md contract 1 ("绝不空白").
  useEffect(() => {
    void connectBackend();
  }, [connectBackend]);

  // A process replacement is not a connection blip. The handshake is cheap enough to ask
  // every few seconds; the store turns a changed boot id into the terminal gate.
  useEffect(() => {
    const timer = window.setInterval(() => {
      void pollBackendSession();
    }, BACKEND_SESSION_POLL_MS);
    return () => window.clearInterval(timer);
  }, [pollBackendSession]);

  // The event stream is how results reach the browser (nothing computes locally). Arm it for
  // the life of the app; `connectBackend` re-arms it after a reconnect, and unmount tears it
  // down so a hot reload cannot leave two long-polls running against one backend.
  useEffect(() => {
    startBackendEventLoop();
    return () => stopBackendEventLoop();
  }, [startBackendEventLoop, stopBackendEventLoop]);

  // React boundaries do not catch async work or event handlers. Those still deserve a
  // visible, generic failure notice instead of a silent console line.
  useEffect(() => {
    const report = (error: unknown) => {
      console.error(error);
      showToast('error', t('dialog.unexpectedError'));
    };
    const onError = (event: ErrorEvent) => report(event.error ?? event.message);
    const onRejection = (event: PromiseRejectionEvent) => report(event.reason);
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, [showToast, t]);

  /** Parse dropped / picked files and open them as one multi-file matrix card. */
  const ingestFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const { loaded, failures } = await parseFiles(files);

      for (const failure of failures) {
        showToast('error', t('dialog.loadFailedBody', { name: failure.name, error: failure.error }));
      }

      if (loaded.length === 0) return;
      const blankRows = loaded.reduce(
        (total, entry) =>
          total +
          entry.matrix
            .importNotices()
            .filter((notice) => notice.kind === 'blankRows')
            .reduce((sum, notice) => sum + notice.count, 0),
        0,
      );
      const blankNote = blankRows > 0 ? ` — ${t('status.blankRowsKept', { count: blankRows })}` : '';

      addMatrixCard(loaded);

      if (loaded.length === 1) {
        const only = loaded[0];
        setStatus(
          t('status.loaded', {
            name: only.name,
            rows: only.matrix.rowCount(),
            cols: only.matrix.columnCount(),
          }) + blankNote,
        );
      } else {
        setStatus(t('status.loadedMany', { count: loaded.length }) + blankNote);
      }
      if (blankRows > 0 && failures.length === 0) {
        showToast('info', t('status.blankRowsKept', { count: blankRows }));
      }
      invalidateLayout();
    },
    [addMatrixCard, showToast, t],
  );

  const onNewTable = useCallback(async () => {
    const files = await pickFiles(true);
    await ingestFiles(files);
  }, [ingestFiles]);

  /**
   * Replace the data of an existing card — the operation a data card never had.
   *
   * A drop on the card replaces the file set. The「替换文件…」control supplies the
   * original slot so its asynchronous picker and parse cannot retarget the replacement.
   *
   * Any parse failure aborts the whole replacement: applying half a new file set while
   * the rest of the card keeps its old numbers would leave the user unable to tell which
   * data is on screen (and there is no undo).
   */
  const replaceCardFiles = useCallback(
    async (cardId: number, files: File[], slot?: { index: number; source: MatrixSource }) => {
      if (files.length === 0 || (slot && files.length !== 1)) return;
      const { loaded, failures } = await parseFiles(files);
      for (const failure of failures) {
        showToast('error', t('dialog.loadFailedBody', { name: failure.name, error: failure.error }));
      }
      if (failures.length > 0 || loaded.length === 0) return;

      const state = useWorkspace.getState();
      const card = state.cards.find((entry) => entry.id === cardId);
      if (!card || !isMatrixCard(card)) return;
      // The store only replaces the shown slot. If the user moved away or the original
      // source was replaced while we waited, leave both the old and new slots untouched.
      if (slot && (card.activeSource !== slot.index || card.sources[slot.index] !== slot.source)) return;

      const replaced = state.replaceCardSources(cardId, loaded, slot?.index);
      if (!replaced) return;
      const blankRows = loaded.reduce(
        (total, entry) =>
          total +
          entry.matrix
            .importNotices()
            .filter((notice) => notice.kind === 'blankRows')
            .reduce((sum, notice) => sum + notice.count, 0),
        0,
      );
      const blankNote = blankRows > 0 ? ` — ${t('status.blankRowsKept', { count: blankRows })}` : '';

      if (loaded.length === 1) {
        const only = loaded[0];
        setStatus(
          t('status.fileReplaced', {
            name: only.name,
            rows: only.matrix.rowCount(),
            cols: only.matrix.columnCount(),
          }) + blankNote,
        );
      } else {
        setStatus(t('status.fileReplacedMany', { count: loaded.length }) + blankNote);
      }
      if (blankRows > 0) showToast('info', t('status.blankRowsKept', { count: blankRows }));
    },
    [showToast, t],
  );

  /** Files dropped on a data card replace that card's data (dropping on canvas still
   * creates a card — see `ingestFiles`). */
  const onFilesDroppedOnCard = useCallback(
    (cardId: number, files: File[]) => void replaceCardFiles(cardId, files),
    [replaceCardFiles],
  );

  /** The card's replace control: pick one file and swap the file the card is showing. */
  const onPickReplaceFile = useCallback(
    (cardId: number) => {
      const card = useWorkspace.getState().cards.find((entry) => entry.id === cardId);
      if (!card || !isMatrixCard(card)) return;
      const index = card.activeSource;
      const source = card.sources[index];
      if (!source) return;
      void (async () => {
        const files = await pickFiles(false);
        await replaceCardFiles(cardId, files, { index, source });
      })();
    },
    [replaceCardFiles],
  );

  const onSaveWorkspace = useCallback(() => {
    try {
      const { name, bytes } = saveWorkspaceToFile();
      setStatus(t('status.exported', { name, size: formatBytes(bytes) }));
    } catch (error) {
      showToast('error', t('status.saveFailed', {
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [showToast, t]);

  const onOpenWorkspace = useCallback(async () => {
    const files = await pickFiles(false, WORKSPACE_ACCEPT);
    if (files.length === 0) return;
    try {
      const { snapshot, hash } = await readWorkspace(files[0]);
      loadSnapshot(snapshot);
      // Trust is asked AFTER the restore: the record is keyed by the file's bytes, and the
      // script cards that need confirming are the ones the restore just created.
      const scriptIds = snapshot.cards
        .filter((card) => isScriptCard(card))
        .map((card) => card.id);
      useWorkspace.getState().beginWorkspaceTrust(hash, scriptIds);
      setStatus(t('status.workspace', {
        name: files[0].name,
        cards: snapshot.cards.length,
        matrices: snapshot.matrices.length,
      }));
      invalidateLayout();
    } catch (error) {
      showToast('error', t('dialog.openWorkspaceFailedDetail', {
        error: error instanceof Error ? error.message : String(error),
      }));
      void error;
    }
  }, [loadSnapshot, showToast, t]);

  /** Export the currently displayed matrix of the selected (or first) matrix card. */
  const onExportCsv = useCallback(() => {
    const state = useWorkspace.getState();
    const selected = state.cards.find((c) => c.id === state.selectedId);
    const card =
      selected && isMatrixCard(selected) ? selected : state.cards.find(isMatrixCard);
    if (!card || !isMatrixCard(card)) return;

    const source = card.sources[card.activeSource];
    const matrix = source ? state.matrices.get(source.matrixId) : undefined;
    if (!source || !matrix) return;

    const base = source.name.replace(/\.[^.]+$/, '');
    const bytes = downloadText(`${base}.csv`, matrixToCsv(matrix), 'text/csv;charset=utf-8');
    setStatus(t('status.exported', { name: `${base}.csv`, size: formatBytes(bytes) }));
  }, [t]);

  /** Export every chart card as an SVG file. */
  const onExportAllCharts = useCallback(async () => {
    const state = useWorkspace.getState();
    const chartCards = state.cards.filter(isChartCard);
    if (chartCards.length === 0) return;

    // We need the DOM containers to extract SVG. Query them by card id.
    let exported = 0;
    for (const card of chartCards) {
      const container = document.querySelector(
        `.card--chart[data-card-id="${card.id}"] .chart-card__plot`,
      ) as HTMLElement | null;
      if (!container) continue;
      try {
        const label = card.config.sources[0]?.label ?? `chart-${card.id}`;
        const safeName = `datacardforge-${card.config.type}-${label}`.replace(
          /[^\w.-]+/g, '_',
        );
        await exportLiveChart(container, 'svg', {
          name: safeName,
          pixelRatio: 2,
          background: '#ffffff',
        });
        exported++;
      } catch {
        // Skip cards that fail to export; continue with the rest.
      }
    }

    if (exported > 0) {
      const failed = chartCards.length - exported;
      showToast(
        failed > 0 ? 'error' : 'info',
        failed > 0
          ? t('status.exportPartial', { done: exported, failed })
          : t('status.exportedBatch', { n: exported }),
      );
    }
  }, [showToast, t]);

  /**
   * Tile / cascade need the live canvas size, not the window size, and must re-measure
   * connection anchors once the DOM has applied the new geometry.
   */
  const canvasBounds = () => {
    // The card plane, not the app shell: the shell includes the menu bar and the status
    // bar, so measuring it made tiled cards taller than the canvas they live in.
    const size = canvasSize();
    if (size.width > 0 && size.height > 0) return size;
    const rect = shellRef.current?.getBoundingClientRect();
    return { width: rect?.width ?? window.innerWidth, height: rect?.height ?? window.innerHeight };
  };

  const afterBulkLayoutChange = () => {
    requestAnimationFrame(() => invalidateLayout());
  };

  const onTile = useCallback(() => {
    const { width, height } = canvasBounds();
    tileCards(width, height);
    afterBulkLayoutChange();
  }, [tileCards]);

  const onCascade = useCallback(() => {
    cascadeCards();
    afterBulkLayoutChange();
  }, [cascadeCards]);

  const onResetView = useCallback(() => {
    resetView();
    afterBulkLayoutChange();
  }, [resetView]);

  const onCloseAll = useCallback(() => {
    closeAllCards();
    setStatus(t('status.ready'));
  }, [closeAllCards, t]);

  const onCanvasContextMenu = useCallback(
    (event: React.MouseEvent) => {
      // Only the bare canvas offers the gesture; cards handle their own menus.
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      void onNewTable();
    },
    [onNewTable],
  );

  const exportable = cards.some(isMatrixCard) && matrices.size > 0;
  const hasCharts = cards.some(isChartCard);
  const backendRestarted = backendStatus.state === 'restarted';

  return (
    <>
    <div className="app" ref={shellRef} inert={backendRestarted}>
      <MenuBar
        onNewTable={() => void onNewTable()}
        onOpenWorkspace={() => void onOpenWorkspace()}
        onSaveWorkspace={onSaveWorkspace}
        onExportCsv={onExportCsv}
        onExportAllCharts={() => void onExportAllCharts()}
        canExport={exportable}
        hasCharts={hasCharts}
        onTile={onTile}
        onCascade={onCascade}
        onResetView={onResetView}
        onCloseAll={onCloseAll}
      />
      {backendStatus.state !== 'online' &&
      backendStatus.state !== 'unknown' &&
      backendStatus.state !== 'restarted' ? (
        <div className="backend-banner" role="alert">
          <span>
            {backendStatus.state === 'mismatch'
              ? t('backend.mismatch', { detail: backendStatus.error ?? '' })
              : t('backend.offline')}
          </span>
          <button type="button" className="card__control" onClick={() => void connectBackend()}>
            {t('backend.retry')}
          </button>
        </div>
      ) : null}
      {/* The workspace's own notices (environment stamp mismatch, "N scripts, none run")
          sit beside the backend banner: same surface, same place, both read-only. */}
      <WorkspaceEnvBanner />
      <TrustPanel />
      <BlockingGate />
      <CardCanvas
        onNewTable={() => void onNewTable()}
        onFilesDropped={(files: File[]) => void ingestFiles(files)}
        onFilesDroppedOnCard={onFilesDroppedOnCard}
        onPickReplaceFile={onPickReplaceFile}
        onContextMenu={onCanvasContextMenu}
      />
      <StatusBar message={status} cardCount={cards.length} />
      {/* The help modal is mounted once, here: both the Help menu and the formula card's
          "?" reach it through the store. It renders through a portal, so this position in
          the tree has no layout meaning. */}
      <HelpDialog />
      {/* Right-click inside a text field: the native menu is cancelled application-wide (G1)
          and this host answers the request with the self-rendered editing menu (G2). Mounted
          once, here, for the same reason as the help modal: it is a portal, so its position in
          the tree has no layout meaning. The locale is passed in rather than subscribed to,
          because `App` already holds it. */}
      <EditingMenuHost locale={locale} />
    </div>
    {backendRestarted ? (
      <RestartGate
        onReload={() => window.location.reload()}
      />
    ) : null}
    </>
  );
}
