/**
 * Function card — a pure view over ONE backend compute node (backend-owned compute + card schema v2).
 *
 * Three zones, as designed in the function-card review (README 函数卡 UI):
 *
 *   ┌───────────┬──────────────────────────────┐
 *   │  inputs   │  formulas (one entry each)     │
 *   │  (ports)  ├──────────────────────────────┤
 *   │           │  outputs: list + result grid │
 *   └───────────┴──────────────────────────────┘
 *
 * Why the zones are real structure, not decoration:
 *   - **inputs** is the card's dependency list. v2 keeps one explicit matrix per port, so
 *     the zone can state *which file* the card reads — the thing that used to be implicit
 *     and silently changed when a table switched files.
 *   - **formulas** is the parameter bag (`params.formulas`): editing it PATCHes one node.
 *   - **outputs** are the signature's declared K outputs; the grid shows output 0's table.
 *
 * The four-state light and every error message come from the node's authoritative status:
 * `dirty | computing | done | error` → 灰/黄/绿/红. An `upstreamError` is presented as
 * **grey/invalidated** rather than red: this card's own definition is fine, its input died.
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { useAccuracyHint } from '../useAccuracyHint.ts';
import { MatrixData } from '../../core/MatrixData.ts';
import { effectiveUnitPolicy, useTranslator, useWorkspace } from '../workspaceStore.ts';
import { useGlobalSettings } from '../useGlobalSettings.ts';
import {
  candidateByUnit,
  columnUnitResolutions,
  convertibleUnits,
  unitSignature,
} from '../../core/units.ts';
import { registerPort, unregisterPort, type AnchorSide } from '../cardMetrics.ts';
import { flushOperations, settleOperation } from '../operationSettle.ts';
import type { FunctionCardModel, NodeStatus } from '../types.ts';
import type { MessageKey } from '../i18n.ts';
import type { ChartTypeId } from '../../charts/chartTypes.ts';
import { REGRESSION_SIGNATURE } from '../migrate.ts';
import { CardShell } from './CardShell.tsx';
import { SidePanel } from './SidePanel.tsx';
import {
  ChartTypeItems,
  ContextMenu,
  ContextMenuItem,
  ContextMenuSub,
} from './ContextMenu.tsx';
import { HoverHelp, useHoverHelp } from './HoverHelp.tsx';
import { SummaryPanel } from './SummaryPanel.tsx';
import {
  ROW_HEADER_WIDTH,
  VirtualTable,
  type ColumnConversionMark,
  type ColumnUnitChip,
} from './VirtualTable.tsx';
import { hasBackendCapability } from '../workspaceStore.ts';
import { renderMathPreview } from '../mathPreview.ts';

/**
 * Readable names for the relation signature's five output columns.
 *
 * The backend sends stable slugs (`slope`, `intercept`, `r`, `r2`, `n`) because it must not
 * write user-facing prose; the card maps them to i18n here. `n` is the one that used to be
 * a bare letter with no explanation — it is the number of rows that actually took part in
 * the fit, which is what a user comparing two relations needs to know.
 */
const RELATION_STAT_KEYS: Record<string, MessageKey> = {
  slope: 'relation.stat.slope',
  intercept: 'relation.stat.intercept',
  r: 'relation.stat.r',
  r2: 'relation.stat.r2',
  n: 'relation.stat.n',
};

/**
 * Units an OUTPUT assertion may name, grouped by dimension (units L1a §2).
 *
 * `convertibleUnits()` is the registry's own scalar list, filtered exactly like the convert
 * card's target picker: a unit with no dimension (`AU`) has no other spelling to assert and
 * would only re-state the header. Non-scalar labels (°C/dB/HRC) are excluded by the registry
 * for the same reason they cannot be conversion targets. Built once — the registry is static.
 */
const OUTPUT_UNIT_GROUPS: ReadonlyArray<{ dimension: string; units: readonly string[] }> = (() => {
  const byDimension = new Map<string, string[]>();
  for (const candidate of convertibleUnits()) {
    if (candidate.dimension === null) continue;
    const list = byDimension.get(candidate.dimension) ?? [];
    if (!list.includes(candidate.unit)) list.push(candidate.unit);
    byDimension.set(candidate.dimension, list);
  }
  return [...byDimension.entries()].map(([dimension, units]) => ({ dimension, units }));
})();

/** The assertion stored on one formula entry — `''` means "assert nothing". */
function formulaUnitOf(formula: { unit?: string } | undefined): string {
  return typeof formula?.unit === 'string' ? formula.unit : '';
}

/** One resolved input port, as the left zone displays it. */
export interface ResolvedInput {
  portId: string;
  mode: 'matrix' | 'cell';
  /** Human-readable source, e.g. `b.txt` or `b.txt · column 2`. */
  label: string;
  /** The matrix this port reads (needed to re-bind a cell port). */
  matrixId?: number;
  /** Bound column for a `cell` port; `undefined` for a `matrix` port. */
  column?: number;
  /** Column labels of the bound matrix — the options a cell port can be re-bound to. */
  columns?: string[];
  rows: number;
  cols: number;
  /** True when the referenced matrix is gone (a dangling reference after a hand edit). */
  missing: boolean;
}

interface FormulaCardProps {
  card: FunctionCardModel;
  resultMatrix: MatrixData | undefined;
  /** Column labels of the (first) source matrix — used for the "available columns" hint. */
  sourceColumnNames: string[];
  inputs: ResolvedInput[];
  /** Pending offer to re-point at the data card's newly active file (v2: never automatic). */
  /** How many cards would change if the user picks "apply to all". */
  onRenameOutputColumn: (index: number, name: string) => void;
  onSetColumnContract: (columns: number | null) => void;
  /**
   * Create a chart from one output column. `null` means the type needs more trailing
   * columns than the table has — the caller surfaces that, exactly like a data card does.
   */
  onOpenChart: (columnIndex: number, type: ChartTypeId) => number | null;
  /** Feed this card's output into a NEW function card (a chain: A → B). */
  onOpenFunction: () => void;
  active: boolean;
  closeBlocked: boolean;
  onClose: () => void;
  onCloseBlocked: () => void;
  onActivate: () => void;
  /**
   * Adopt the user's output-unit pick for a column of the RESULT table (units L2a).
   *
   * The inherited unit lives on the result column, and the result grid's header chip is the
   * one place that says so. Choosing a unit right there is the same assertion the picker
   * below writes (`params.formulas[i].unit`), just anchored on the thing being labelled.
   */
  onSetResultUnit?: (columnIndex: number, unit: string) => void;
}

/** Capability-gated, memoised MathML preview; falls back to nothing (the raw expression
 *  stays visible in the editor) whenever the shape is not recognised. */
function FormulaMathPreview({ expression }: { expression: string }) {
  const html = useMemo(() => {
    const preview = renderMathPreview(expression);
    return preview.mode === 'mathml' ? preview.html ?? '' : null;
  }, [expression]);
  if (html === null) return null;
  return (
    <div
      className="formula-card__math-preview"
      aria-label="math preview"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export function FormulaCard({
  card,
  resultMatrix,
  sourceColumnNames,
  inputs,
  onRenameOutputColumn,
  onSetColumnContract,
  onOpenChart,
  onOpenFunction,
  active,
  closeBlocked,
  onClose,
  onCloseBlocked,
  onActivate,
  onSetResultUnit,
}: FormulaCardProps) {
  const { t } = useTranslator();
  const setBounds = useWorkspace((s) => s.setBounds);
  const setFunctionPanelOpen = useWorkspace((s) => s.setFunctionPanelOpen);
  /** Fold state is presentation, persisted with the card (absent = expanded). */
  const inputsOpen = card.inputsPanelOpen ?? true;
  const outputsOpen = card.outputsPanelOpen ?? true;
  const setFormula = useWorkspace((s) => s.setFormula);
  const removeFormula = useWorkspace((s) => s.removeFormula);
  // Explicit OUTPUT unit (units L1a): the user's assertion about a result column. Stored on
  // the formula entry; it never changes a number, it only labels the output downstream.
  const setFormulaUnit = useWorkspace((s) => s.setFormulaUnit);
  /**
   * The unit layers of the RESULT table (units L1a/L2a): the confirmation memory, this
   * workspace's constants, the global pre-confirmations and the derived inheritances.
   *
   * The card only needs them to say WHERE a result column's unit came from: a user assertion
   * and a unit inferred from the expression are both `recognized` downstream, and the header
   * chip is what tells the two apart.
   */
  const unitConfirmations = useWorkspace((s) => s.unitConfirmations);
  const unitConstants = useWorkspace((s) => s.unitConstants);
  const inheritedUnits = useWorkspace((s) => s.inheritedUnits);
  const globalUnitPreconfirm = useGlobalSettings().unitPreconfirm;
  // The reference dialog is store-owned: the Help menu opens the same one, and this card
  // must not need a prop relayed through CardCanvas to reach it.
  const openHelp = useWorkspace((s) => s.openHelp);
  // Re-send this card's parameters + binding to the backend. The card has no compute of its
  // own, so "recompute" is exactly one push — the same call the expression editor makes.
  const recomputeFormula = useWorkspace((s) => s.recomputeFormula);
  const backendStatus = useWorkspace((s) => s.backend);
  const loadFullResult = useWorkspace((s) => s.loadFullResult);
  // Re-bind one cell port to another column: a binding change, not a parameter change.
  const setPortColumn = useWorkspace((s) => s.setPortColumn);
  /**
   * Explanations sit behind a ~1 s rest (`HoverHelp`), never on a native `title`: the card
   * is dense, and instant browser tooltips fire on every accidental pass-over.
   *
   * One hook per *kind* of control, not per entry: every expression entry explains itself with
   * the same sentence, and hooks cannot be called inside the `draft.map`.
   */
  const nameHover = useHoverHelp(t('help.hover.name'));
  const expressionHover = useHoverHelp(t('help.hover.expr'));
  const addHover = useHoverHelp(t('help.hover.addColumn'));
  const columnsHover = useHoverHelp(t('help.columns.hint'));
  const unitHover = useHoverHelp(t('unit.outputUnitHint'));
  /** One ref per rendered expression input, so a column chip can insert at its caret. */
  const expressionRefs = useRef<Array<HTMLInputElement | null>>([]);
  /**
   * Register one rendered port as a connection endpoint.
   *
   * The layer anchors on `portId`, never on position (port-semantics-v1 §已锁定 1). The
   * cleanup keeps the registry honest when the list re-renders or the card goes away — a
   * stale rect would leave a wire pointing at nothing.
   */
  const portRef = (portId: string, side: AnchorSide) => (element: HTMLElement | null) => {
    if (!element) return undefined;
    registerPort(card.id, portId, element, side);
    return () => unregisterPort(card.id, portId);
  };
  /** Column header menu: pick a chart type for one output column. */
  const [chartMenu, setChartMenu] = useState<{ x: number; y: number; column: number } | null>(null);

  // Rounding-jitter hint for the shown output. Three seconds behind the result on purpose:
  // the card recomputes per keystroke, and one measurement per character would be work
  // spent on answers the user has already replaced.
  const formulaSignature = useMemo(
    () => JSON.stringify(card.params?.formulas ?? []),
    [card.params],
  );
  const accuracyHint = useAccuracyHint(card.node?.nodeId ?? null, formulaSignature);

  // A recompute replaces the result table under an open menu, so the stored column index
  // can end up past the last column. Closing the menu is the honest response: the column it
  // was opened for no longer exists (and reading its label would throw).
  useEffect(() => {
    if (chartMenu && chartMenu.column >= (resultMatrix?.columnCount() ?? 0)) {
      setChartMenu(null);
    }
  }, [chartMenu, resultMatrix]);

  /**
   * The editor keeps its own draft and only commits after a pause.
   *
   * Committing sends the params to the backend (PATCH one node), which recomputes
   * asynchronously — so committing on each keystroke would spam the server and re-render on
   * every character.
   */
  /**
   * The card's expressions, or `null` when the signature has no expression parameters.
   *
   * A signature's parameters are its own business: `builtin:linear-regression` declares two
   * column ports and no expressions, so this card must render its ports and its result
   * without pretending there is an editor to show.
   */
  const formulas = Array.isArray(card.params.formulas) ? card.params.formulas : null;
  const expressionShaped = formulas !== null;

  const [draft, setDraft] = useState(() =>
    (formulas ?? []).map((formula) => ({ ...formula })),
  );
  /**
   * Rename mode: the output list turns into one name input per column.
   *
   * Committing happens on blur/Enter rather than per keystroke: the FIRST commit also
   * creates the column contract, and a contract should be a deliberate act.
   */
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState<string[]>(() =>
    (formulas ?? []).map((formula) => formula.name),
  );
  useEffect(() => {
    setNameDraft((formulas ?? []).map((formula) => formula.name));
  }, [formulas]);

  const commitName = (index: number): void => {
    const next = nameDraft[index] ?? '';
    if (next === formulas?.[index]?.name) return;
    // A pending expression edit is part of "the user finished": apply it before the rename
    // rewrites the same declaration, or the two changes would race in the store.
    flushOperations();
    onRenameOutputColumn(index, next);
  };

  /**
   * Insert a `Pos.N` reference at the caret of the focused expression input.
   *
   * Why `Pos.N` and not the column's own label: a chip cannot know whether the name is
   * spellable (a `/` or a space needs `[列名]`), while the position spelling always works.
   * The chip index *is* the column order — `sourceColumnNames` is built from the matrix's
   * own column list — so `Pos.${index + 1}` is exactly that column.
   *
   * The insertion target is whichever expression input has focus. With none focused the
   * first entry is used and its whole text is REPLACED: appending at the end turned the one
   * affordance that exists to teach `Pos.N` into a red card (`时间_秒 * 2Pos.2` — "表达式
   * 结束后多出「Pos.2」"). A click on a column chip with nothing focused means "use this
   * column", not "glue this onto whatever was there".
   */
  const insertPositionRef = (reference: string): void => {
    const inputs = expressionRefs.current;
    const focused = inputs.find(
      (element) => element !== null && element === document.activeElement,
    );
    const target = focused ?? inputs.find((element) => element !== null);
    if (!target) return;
    const entryIndex = inputs.indexOf(target);
    // Read the selection BEFORE touching the draft; React replaces the input's value on
    // commit, which discards the caret position.
    const start = focused ? (target.selectionStart ?? target.value.length) : 0;
    const end = focused ? (target.selectionEnd ?? start) : target.value.length;
    setDraft((entries) =>
      entries.map((item, index) =>
        index === entryIndex
          ? {
              ...item,
              expression: item.expression.slice(0, start) + reference + item.expression.slice(end),
            }
          : item,
      ),
    );
    // Restore focus and put the caret after the inserted text once React has committed the
    // new value — a controlled input otherwise leaves the caret wherever it lands.
    const caret = start + reference.length;
    window.setTimeout(() => {
      target.focus();
      target.setSelectionRange(caret, caret);
    }, 0);
  };
  /**
   * The available-column chips, rendered as ONE block in two possible places.
   *
   * They belong INSIDE the `src` matrix port: `sourceColumnNames` describes that port's
   * matrix, so the columns read as the content of the matrix frame instead of as a sibling
   * block floating under the whole port list. A card whose ports are all `cell` (the
   * relation card) has no such frame, so there they stay below the list exactly as before.
   */
  const columnChips =
    sourceColumnNames.length > 0 ? (
      // Clickable chips rather than a truncated text line: the one thing a new user
      // needs is "the column is called Pos.3", and typing that by hand from a
      // truncated string is where the placeholder used to fail them. The list order
      // is column order, so each chip knows its own `Pos.N`.
      //
      // The chip prints the spelling it inserts (`Pos.1`) *next to* the printed
      // name, because "this column is Pos.1 and its name is 时间_秒" is the whole
      // lesson; printing only the name taught nothing, and only the first six
      // columns were reachable at all — a 10-column table left columns 7–10 with no
      // way to discover their number.
      <div className="formula-card__cols" {...columnsHover.anchorProps}>
        {sourceColumnNames.map((name, index) => {
          const pos = `Pos.${index + 1}`;
          return (
            <button
              key={`${index}:${name}`}
              type="button"
              className="formula-card__col-chip card__control"
              aria-label={t('help.chip.insert', { pos, name })}
              // Keep the caret where the user left it: without this the mousedown
              // moves focus to the chip and the expression input blurs first.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => insertPositionRef(pos)}
              disabled={!expressionShaped}
            >
              <span className="formula-card__col-chip-pos">{pos}</span>
              {/* A header-less table's annotation *is* "Pos.3"; printing it twice
                  says nothing. */}
              {name === pos ? null : (
                <span className="formula-card__col-chip-name">{name}</span>
              )}
            </button>
          );
        })}
        {columnsHover.tooltip}
      </div>
    ) : null;
  /**
   * Index of the port the chips are nested into: the FIRST `matrix` port.
   *
   * `-1` keeps the chips below the list (no matrix frame to put them in, e.g. the relation
   * card's two cell ports).
   */
  const chipHostIndex = inputs.findIndex((input) => input.mode === 'matrix');
  const identityRef = useRef({ id: card.id, count: (formulas ?? []).length });

  // Re-sync only when the card itself or the number of formulas changes; re-syncing on
  // every store update would fight the user's typing.
  useEffect(() => {
    const previous = identityRef.current;
    if (previous.id === card.id && previous.count === (formulas ?? []).length) return;
    identityRef.current = { id: card.id, count: (formulas ?? []).length };
    setDraft((formulas ?? []).map((formula) => ({ ...formula })));
  }, [card.id, formulas]);

  /**
   * Adopt the stored output units into the draft (units L1a §2).
   *
   * The draft owns the two fields the user types (`name`, `expression`) and is deliberately
   * NOT re-synced from the store, because that would fight the typing. `unit` is different:
   * it is set by a discrete picker, and the region above renders `draft`. Without this effect
   * the picker would show a stale value until some unrelated change rebuilt the draft — the
   * store already holds the answer, so the draft follows it.
   *
   * Only values that DIFFER are written, so an untouched entry keeps its object identity and
   * the commit effect below stays quiet.
   */
  useEffect(() => {
    const stored = formulas ?? [];
    setDraft((entries) => {
      let changed = false;
      const next = entries.map((entry, index) => {
        const unit = stored[index]?.unit;
        if ((entry.unit ?? '') === (unit ?? '')) return entry;
        changed = true;
        return unit === undefined ? { name: entry.name, expression: entry.expression } : { ...entry, unit };
      });
      return changed ? next : entries;
    });
  }, [formulas]);

  /**
   * Commit on the workspace-wide 200 ms settle, not on a per-card timer.
   *
   * The settle belongs to the USER OPERATION (`operationSettle.ts`): once it fires, this
   * commit's PATCH and every other pending edit leave in one wave, and the backend evaluates
   * the whole subtree immediately. The former per-card 250 ms timer made each card excuse
   * itself separately — latency the user reads as lag, and one wave per card instead of one.
   */
  useEffect(() => {
    settleOperation(`formula:${card.id}`, () => {
      draft.forEach((formula, index) => {
        const current = formulas?.[index];
        if (!current) return;
        if (current.name === formula.name && current.expression === formula.expression) {
          // The synthesiser keeps the entry's OTHER fields intact, so an unchanged name and
          // expression must not re-send the entry: that would drop `unit` (the synthesised
          // parameters carry only name + expression). The unit has its own commit path.
          return;
        }
        setFormula(card.id, index, formula.name, formula.expression);
      });
    });
  }, [draft, formulas, card.id, setFormula]);

  /**
   * The card-level error text, straight from the node's structured status.
   *
   * No local `compile()`: the backend's parse is the authority. Its error `code` maps to an
   * i18n key; an unknown code still shows something (generic sentence + raw code) rather
   * than silently swallowing the failure.
   */
  /** The tier that applies to this workspace (card > workspace > global is a later slice). */
  const unitPolicy = useWorkspace((state) => effectiveUnitPolicy(state));
  /**
   * Unit warnings of this node, presented according to the effective policy tier (units L1b
   * §B2). The backend emits them beside the numbers it just published; they are ADVICE and
   * never change a value, a state or a message.
   *
   * The three tiers are the decision's (§二), not the card's invention:
   *   - `strict` (default) — show the mismatches, attributed to the entry that produced them;
   *   - `free`            — the tier means "do not check", so nothing is shown at all: a
   *                         warning would be the very checking the user turned off;
   *   - `auto`            — the backend CONVERTED the same-dimension pairs before computing,
   *                         so the banner says 「已自动换算」 and explains that the source table
   *                         was not rewritten. A cross-dimension pair is still never converted
   *                         (the tier refuses to guess), and the entry says so.
   *
   * A card only carries warnings for pairs the tier could NOT convert: a converted pair agrees
   * in dimension, and `unitMismatch` is defined as a dimension disagreement. So under `auto`
   * every listed entry is by construction one that was left alone — the same key still renders
   * an unknown future warning code without inventing a converted one.
   */
  const unitNotice = useMemo(() => {
    const warnings = card.node?.warnings ?? [];
    if (warnings.length === 0) return null;
    if (unitPolicy === 'free') return null;
    return { policy: unitPolicy, warnings, count: warnings.length };
  }, [card.node?.warnings, unitPolicy]);

  const error = useMemo(() => {
    const status: NodeStatus | null = card.node;
    if (!status || status.state !== 'error') return null;
    const code = status.code ?? 'internalError';
    const params = normaliseErrorParams(status.params);
    const key = `formula.error.${code}` as MessageKey;
    const localised = t(key, params);
    const message = localised === key ? `${t('formula.error.unknown')} (${code})` : localised;
    return { code, message };
  }, [card.node, t]);

  /** `upstreamError` means "this card is fine, its input died" ⇒ invalidated, not red. */
  const invalidated = error?.code === 'upstreamError';
  const contract = card.params.columnContract;
  const violation = error?.code === 'columnContractViolation' ? error : null;
  const violationExpected = Number(card.node?.params?.expected ?? NaN);
  const violationActual = Number(card.node?.params?.actual ?? NaN);

  const rows = resultMatrix?.rowCount() ?? 0;
  const cols = resultMatrix?.columnCount() ?? 0;
  /**
   * The result header the menu was opened on — empty once that column is gone.
   *
   * A recompute can replace the table under an open menu, and the effect above only closes
   * the menu on the render AFTER it notices; reading `column(i).posName` unguarded threw in
   * that one frame (the column no longer exists).
   */
  const chartMenuLabel =
    chartMenu && resultMatrix && chartMenu.column < cols
      ? resultMatrix.columnLabel(chartMenu.column) || resultMatrix.column(chartMenu.column).posName
      : '';
  // ── relation enumeration: the pair IS the horizontal axis ────────────────────────────
  // The transport has no row-label channel (`Matrix` carries column annotations only), so
  // "which two columns does this number describe?" can only be answered on the column axis.
  // Every output header therefore carries the pair: `A : B · 斜率`. Bare slugs (`n`) told a
  // reader nothing, and a fixed pair left the header unable to say what it was about.
  const isRelation = card.signatureId === REGRESSION_SIGNATURE;
  const pairNames = inputs
    .filter((entry) => entry.mode === 'cell')
    .map((entry) =>
      entry.column !== undefined
        ? (entry.columns?.[entry.column] ?? `Pos.${entry.column + 1}`)
        : entry.label,
    );
  const pairLabel =
    pairNames.length >= 2 ? t('relation.pair', { x: pairNames[0], y: pairNames[1] }) : '';
  const relationStatName =
    isRelation && resultMatrix
      ? (index: number): string => {
          // The backend's annotation is the stable slug (`slope`…); a frame may prefix it
          // with `Pos.N`. Strip that before looking the readable name up.
          const raw = resultMatrix.columnLabel(index).replace(/^Pos\.\d+\s+/, '');
          const key = RELATION_STAT_KEYS[raw];
          return key ? t(key) : raw;
        }
      : undefined;
  // The pair goes on the ROW axis (there is one row for now, and it is exactly this
  // relationship), so each column header can be just the statistic it holds: five long
  // `A : B · …` headers all truncated to the same `A : B · …` and told a reader nothing.
  const relationColumnTitle =
    isRelation && pairLabel && relationStatName
      ? (index: number): string => `${pairLabel} · ${relationStatName(index)}`
      : undefined;
  const title = t('card.formula', {
    name:
      isRelation && pairLabel
        ? `${t('relation.card')} ${pairLabel}`
        : draft[0]?.name || formulas?.[0]?.name || t('card.unlabeled'),
  });
  // The card mirrors only the first screenful; the frame header carries the true height,
  // so the badge must report the stored table, not the cache.
  const totalRows = card.result?.totalRows ?? rows;
  const badge = expressionShaped
    ? `${(formulas ?? []).length} ${t('formula.columns')} · ${totalRows} ${t('formula.rows')}`
    : isRelation && pairLabel
      ? `${t('relation.card')} · ${pairLabel}`
      : `${card.signatureId.replace(/^builtin:/, '')} · ${totalRows} ${t('formula.rows')}`;
  const state: NodeStatus['state'] | 'idle' | 'stale' = invalidated
    ? 'stale'
    : (card.node?.state ?? 'idle');

  // ── result unit provenance (units L2a) ───────────────────────────────────────────────
  /**
   * Signature + resolutions of the RESULT table, derived through the ordinary chain.
   *
   * Both are needed to label a provenance: the chain says what the column's unit is, and the
   * memories say WHERE it came from — a unit sitting in `unitConfirmations[signature]` is the
   * user's assertion, a unit sitting in `inheritedUnits[signature]` is a machine inference.
   */
  const resultUnitView = useMemo(() => {
    if (!resultMatrix || resultMatrix.columnCount() === 0) return null;
    const annotations = resultMatrix.columns().map((column) => column.annotation);
    const signature = unitSignature(annotations);
    const { resolutions } = columnUnitResolutions(annotations, unitConfirmations, {
      constants: unitConstants,
      preconfirm: globalUnitPreconfirm,
      inherited: inheritedUnits,
    });
    return { signature, resolutions };
  }, [resultMatrix, unitConfirmations, unitConstants, globalUnitPreconfirm, inheritedUnits]);

  /**
   * How one result column got its unit: `asserted` (the user said so), `inherited` (the
   * expression provably preserves the source column's unit) or nothing.
   *
   * A derived unit that the user's assertion (or a constant) overrides is NOT labelled
   * 继承: the label must describe the unit on screen, not a discarded inference.
   */
  const resultUnitSource = (index: number): 'asserted' | 'inherited' | null => {
    if (!resultUnitView) return null;
    const own = unitConfirmations[resultUnitView.signature]?.[index];
    if (typeof own === 'string' && own !== '') return 'asserted';
    const derived = inheritedUnits[resultUnitView.signature]?.[index];
    if (!derived) return null;
    const resolution = resultUnitView.resolutions[index];
    return resolution?.state === 'recognized' && resolution.unit === derived ? 'inherited' : null;
  };

  /** Unit chip for a result column header; drawn only when the column resolves to a unit. */
  const resultUnitChip = (index: number): ColumnUnitChip | null => {
    const resolution = resultUnitView?.resolutions[index];
    if (!resolution || resolution.state !== 'recognized') return null;
    const source = resultUnitSource(index);
    const provenance =
      source === 'asserted'
        ? t('unit.sourceAsserted')
        : source === 'inherited'
          ? t('unit.sourceInherited')
          : undefined;
    const title =
      source === 'inherited'
        ? `${t('unit.recognized', { unit: resolution.unit })} — ${t('unit.inheritedHint')}`
        : t('unit.recognized', { unit: resolution.unit });
    return {
      label: resolution.unit,
      ambiguous: false,
      title,
      ...(provenance ? { provenance } : {}),
    };
  };

  /**
   * Source mark for a result column that used at least one automatic unit conversion.
   *
   * The node carries the report for as long as it carries the result, so every recompute
   * replaces it (a run with no conversion clears the mark) and a create/read response can
   * supply it before the browser knows the node id.
   */
  const resultConversionMark = (index: number): ColumnConversionMark | null => {
    if (!expressionShaped) return null;
    const conversions = (card.node?.unitConversions ?? []).filter(
      (conversion) => conversion.formula === index,
    );
    if (conversions.length === 0) return null;
    return {
      label: t('unit.conversion.marker'),
      title: conversions
        .map((conversion) =>
          t('unit.conversion.detail', {
            from: conversion.from,
            to: conversion.to,
            factor: String(conversion.factor),
          }),
        )
        .join('\n'),
    };
  };

  /**
   * Clicking a result header's unit chip overrides the derived unit.
   *
   * This is the same assertion as the per-entry picker (`params.formulas[i].unit`), anchored
   * where the label is: without it, a user who disagrees with an inherited unit would have no
   * way to say so without hunting for the entry. An empty answer withdraws the assertion.
   */
  const setResultUnitPick = (index: number) => {
    const own = resultUnitView ? (unitConfirmations[resultUnitView.signature]?.[index] ?? '') : '';
    const answer = window.prompt(t('unit.outputUnit'), own === 'none' ? '' : own);
    if (answer === null) return;
    const trimmed = answer.trim();
    if (trimmed !== '' && !candidateByUnit(trimmed)) return;
    onSetResultUnit?.(index, trimmed);
  };

  return (
    <CardShell
      card={card}
      variant="card--formula"
      title={title}
      badge={badge}
      active={active}
      closeBlocked={closeBlocked}
      closeLabel={t('card.close')}
      onActivate={onActivate}
      onClose={onClose}
      onCloseBlocked={onCloseBlocked}
      onBounds={(bounds) => setBounds(card.id, bounds)}
      // Three columns (inputs | expressions+result | outputs) need a floor of their own.
      minWidth={520}
      minHeight={360}
    >
      <div className="formula-card">
        <div className="formula-card__zones">
          {/* ── zone 1: inputs (the card's dependency list) ── */}
          <SidePanel
            side="left"
            open={inputsOpen}
            onToggle={(open) => setFunctionPanelOpen(card.id, 'inputs', open)}
            title={t('formula.zoneInputs')}
            panelId={`formula-inputs-${card.id}`}
            className="formula-card__inputs"
            headExtra={<span className={`node-light node-light--${state}`} aria-hidden />}
            rail={
              inputs.length === 0 ? (
                <span className="side-panel__rail-empty">—</span>
              ) : (
                inputs.map((input) => (
                  <button
                    type="button"
                    className="rail-port"
                    key={input.portId}
                    // The rail item IS the port element while folded (same id, same side).
                    ref={portRef(input.portId, 'left')}
                    title={`${input.portId} · ${input.label}`}
                    onClick={() => setFunctionPanelOpen(card.id, 'inputs', true)}
                  >
                    {input.portId}
                  </button>
                ))
              )
            }
          >
            {inputs.length === 0 ? (
              <p className="formula-card__zone-empty">{t('formula.noInput')}</p>
            ) : (
              <ul className="formula-card__port-list">
                {inputs.map((input, index) => (
                  <li
                    key={input.portId}
                    // A nested chip block makes this port the matrix frame the columns
                    // belong to (see `columnChips`).
                    className={`formula-card__port${
                      index === chipHostIndex ? ' formula-card__port--with-cols' : ''
                    }`}
                    ref={portRef(input.portId, 'left')}
                  >
                    <span className="formula-card__port-id" title={input.portId}>
                      {input.portId}
                    </span>
                    <span
                      className={`formula-card__mode formula-card__mode--${input.mode}`}
                      title={input.mode}
                    >
                      {input.mode === 'matrix' ? t('formula.modeMatrix') : t('formula.modeCell')}
                    </span>
                    {input.missing ? (
                      <span className="formula-card__port-src formula-card__port-src--missing">
                        {t('formula.inputMissing')}
                      </span>
                    ) : input.mode === 'cell' && input.columns && input.columns.length > 0 ? (
                      // A cell port names ONE column, and the user chooses which one. The pair
                      // used to be fixed at creation ("this column and the next"), which made
                      // the card rigid for every table whose interesting pair is not adjacent.
                      // The options are that matrix's columns, in column order.
                      <select
                        className="formula-card__port-column"
                        aria-label={t('relation.column')}
                        title={input.label}
                        value={input.column ?? 0}
                        onChange={(event) =>
                          setPortColumn(card.id, input.portId, Number(event.target.value))
                        }
                      >
                        {input.columns.map((name, index) => (
                          <option key={`${index}:${name}`} value={index}>
                            {name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="formula-card__port-src">{input.label}</span>
                    )}
                    {!input.missing && input.rows > 0 ? (
                      <span className="formula-card__port-shape">
                        {input.rows}×{input.cols}
                      </span>
                    ) : null}
                    {index === chipHostIndex ? columnChips : null}
                  </li>
                ))}
              </ul>
            )}
            {chipHostIndex < 0 ? columnChips : null}
          </SidePanel>

          {/* ── zone 2: expressions above, the result grid below ── */}
          <div className="formula-card__main">
            <section className="formula-card__formulas" aria-label={t('formula.zoneFormulas')}>
              <div className="formula-card__zone-title">
                <span className="formula-card__zone-name">
                  {expressionShaped
                    ? t('formula.zoneFormulas')
                    : isRelation
                      ? t('relation.zoneTitle')
                      : t('formula.zoneParams')}
                </span>
                {/* The reference lives one click away from where it is needed. There is no
                    prop for this: the dialog is store state, so CardCanvas stays unaware.
                    The wrapper form is fine here — an inline span around a button changes
                    no layout; the inputs below use the hook instead. */}
                <HoverHelp
                  text={t('help.hover.openHelp')}
                  className="formula-card__help-wrap"
                >
                  <button
                    type="button"
                    className="formula-card__help card__control"
                    aria-label={t('help.title')}
                    onClick={() => openHelp('functions')}
                  >
                    ?
                  </button>
                </HoverHelp>
              </div>
              {!expressionShaped ? (
                <div className="formula-card__signature-note">
                  {isRelation ? (
                    <>
                      {/* The zone used to say only "no expressions" and then show an empty
                          expression editor — a control that edits nothing. This card's
                          "parameters" ARE explained here instead: what it computes, what each
                          output column means, and where the inputs are changed. */}
                      <p className="formula-card__no-params">{t('relation.zoneBody')}</p>
                      <p className="formula-card__stat-note">{t('relation.statNote')}</p>
                      <p className="formula-card__stat-note formula-card__stat-note--dim">
                        {t('relation.zoneNote')}
                      </p>
                    </>
                  ) : (
                    <p className="formula-card__no-params">
                      {t('formula.noParams', {
                        signature: card.signatureId.replace(/^builtin:/, ''),
                      })}
                    </p>
                  )}
                </div>
              ) : null}
              {expressionShaped ? draft.map((formula, index) => (
                <div
                  key={index}
                  className={`formula-card__expr-entry${error ? ' formula-card__expr-entry--error' : ''}`}
                >
                  <input
                    type="text"
                    className="formula-card__name card__control"
                    value={formula.name}
                    placeholder={t('formula.namePlaceholder')}
                    aria-label={t('formula.namePlaceholder')}
                    {...nameHover.anchorProps}
                    onChange={(e) =>
                      setDraft((entries) =>
                        entries.map((entry, i) =>
                          i === index ? { ...entry, name: e.target.value } : entry,
                        ),
                      )
                    }
                  />
                  <span className="formula-card__eq">=</span>
                  <input
                    ref={(element) => {
                      expressionRefs.current[index] = element;
                    }}
                    type="text"
                    className="formula-card__expr card__control"
                    value={formula.expression}
                    placeholder={t('formula.exprPlaceholder')}
                    aria-label={t('formula.exprPlaceholder')}
                    spellCheck={false}
                    {...expressionHover.anchorProps}
                    onChange={(e) =>
                      setDraft((entries) =>
                        entries.map((entry, i) =>
                          i === index ? { ...entry, expression: e.target.value } : entry,
                        ),
                      )
                    }
                  />
                  {hasBackendCapability(backendStatus, 'advanced-math.v1') ? (
                    <FormulaMathPreview expression={formula.expression} />
                  ) : null}
                  {/* Explicit OUTPUT unit (units L1a §2). Empty = assert nothing, which is
                      what every entry did before this control existed. The choice is stored on
                      the entry (`params.formulas[i].unit`) and re-asserted into the confirmation
                      memory after every result pull, so charts/convert read it for free. */}
                  <select
                    className={`formula-card__unit card__control${
                      formulaUnitOf(formula) !== '' ? ' formula-card__unit--set' : ''
                    }`}
                    aria-label={t('unit.outputUnit')}
                    title={
                      formulaUnitOf(formula) !== ''
                        ? `${t('unit.outputUnit')}: ${formulaUnitOf(formula)}`
                        : t('unit.outputUnitHint')
                    }
                    value={formulaUnitOf(formula)}
                    {...unitHover.anchorProps}
                    onChange={(e) => {
                      // The assertion is not part of the debounced expression draft: it is a
                      // discrete choice, and sending it through the settle wave would make the
                      // chip appear a keystroke later than the click.
                      flushOperations();
                      setFormulaUnit(card.id, index, e.target.value);
                    }}
                  >
                    <option value="">{t('unit.outputUnitNone')}</option>
                    {OUTPUT_UNIT_GROUPS.map((group) => (
                      <optgroup key={group.dimension} label={group.dimension}>
                        {group.units.map((unit) => (
                          <option key={unit} value={unit}>
                            {unit}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  {draft.length > 1 ? (
                    <button
                      type="button"
                      className="formula-card__remove card__control"
                      title={t('formula.remove')}
                      aria-label={t('formula.remove')}
                      onClick={() => {
                        flushOperations();
                        removeFormula(card.id, index);
                      }}
                    >
                      ×
                    </button>
                  ) : null}
                </div>
              )) : null}
              {/* One tooltip per kind of control, rendered once: every entry shares the same
                  sentence, and a hook cannot be called inside the map above. */}
              {nameHover.tooltip}
              {expressionHover.tooltip}
              {unitHover.tooltip}
              {expressionShaped ? (
                <button
                  type="button"
                  className="formula-card__add card__control"
                  {...addHover.anchorProps}
                  onClick={() => {
                    flushOperations();
                    const name = `Col${draft.length + 1}`;
                    setDraft((entries) => [...entries, { name, expression: 'A' }]);
                    setFormula(card.id, draft.length, name, 'A');
                  }}
                >
                  + {t('formula.addColumn')}
                </button>
              ) : null}
              {addHover.tooltip}
              {error ? (
                <p className="formula-card__error" role="alert">
                  {error.message}
                </p>
              ) : null}
              {error && needsBracketHint(error.code) ? (
                // The message alone leaves the user stuck: `地面速度_μm/s` comes back as
                // 未知列名「地面速度_μm」 — a name that visibly exists in the table. The way
                // out (brackets, or the chips) belongs next to the message, not only in the
                // help dialog behind `?`.
                <p className="formula-card__error-hint">{t('formula.bracketHint')}</p>
              ) : null}
              {invalidated ? (
                <p className="formula-card__stale">{t('formula.staleUpstream')}</p>
              ) : null}
              {/* Unit advice from the backend, tier-aware (units L1b §B2). It renders below
                  the entries it is about, and every entry names its own entry when the card has
                  more than one — the `formula` index the server attaches is exactly that. */}
              {unitNotice ? (
                <div
                  className={`formula-card__unit-warn formula-card__unit-warn--${unitNotice.policy}`}
                  role="status"
                  data-unit-policy={unitNotice.policy}
                >
                  <p className="formula-card__unit-warn-title">
                    {unitNotice.policy === 'auto'
                      ? t('unit.warn.convertedTitle')
                      : t('unit.warn.title', { n: unitNotice.count })}
                  </p>
                  <ul className="formula-card__unit-warn-list">
                    {unitNotice.warnings.map((warning, index) => {
                      const key = `${warning.code}:${warning.formula ?? 'x'}:${index}`;
                      const op = warning.op;
                      const messageKey =
                        warning.code === 'unitMismatch'
                          ? unitNotice.policy === 'auto'
                            ? 'unit.warn.autoMismatch'
                            : 'unit.warn.mismatch'
                          : 'unit.warn.mismatchUnknown';
                      return (
                        <li key={key}>
                          {warning.formula !== undefined && draft.length > 1 ? (
                            <span className="formula-card__unit-warn-row">
                              {t('unit.warn.row', { n: warning.formula + 1 })}{' '}
                            </span>
                          ) : null}
                          <span className="formula-card__unit-warn-text">
                            {t(messageKey, {
                              left: warning.left,
                              right: warning.right,
                              op,
                            })}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  {unitNotice.policy === 'auto' ? (
                    <p className="formula-card__unit-warn-note">{t('unit.warn.autoNote')}</p>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* The result grid: always the middle column, under the expressions. */}
            <section className="formula-card__result" aria-label={t('formula.zoneOutputs')}>
              {resultMatrix && cols > 0 ? (
                <div className="formula-card__grid">
                  <VirtualTable
                    matrix={resultMatrix}
                    readOnly
                    rowLabel={(n) =>
                      isRelation && pairLabel ? pairLabel : t('table.rowHeader', { n })
                    }
                    rowHeaderWidth={
                      isRelation && pairLabel
                        ? Math.min(320, Math.max(ROW_HEADER_WIDTH, 32 + pairLabel.length * 8))
                        : undefined
                    }
                    columnLabel={relationStatName}
                    columnTitle={relationColumnTitle}
                    columnUnit={expressionShaped ? resultUnitChip : undefined}
                    columnConversion={expressionShaped ? resultConversionMark : undefined}
                    // A recognized chip is otherwise display-only; here it is the override.
                    onUnitChipClick={(column) => setResultUnitPick(column)}
                    onHeaderContextMenu={(event, column) => {
                      event.preventDefault();
                      // The card owns its own menu: without this the event also reaches
                      // the canvas, whose handler is a different surface's gesture.
                      event.stopPropagation();
                      setChartMenu({ x: event.clientX, y: event.clientY, column });
                    }}
                  />
                  {card.result && !card.result.complete && !card.result.truncated ? (
                    <div className="formula-card__result-more" role="status">
                      <span className="formula-card__result-count">
                        {t('formula.resultPreview', {
                          shown: card.result.shownRows,
                          total: card.result.totalRows,
                        })}
                      </span>
                      <button
                        type="button"
                        className="card__control formula-card__show-more"
                        title={t('formula.showAllTip', { total: card.result.totalRows })}
                        onClick={() => loadFullResult(card.id)}
                      >
                        {t('formula.showMore')}
                      </button>
                    </div>
                  ) : null}
                  {card.result?.truncated ? (
                    <p className="formula-card__result-truncated">
                      {t('formula.resultTruncated', { n: card.result.shownRows })}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="formula-card__empty">
                  {state === 'computing' || state === 'dirty' ? (
                    t('formula.pending')
                  ) : state === 'error' || state === 'stale' ? (
                    // The structured message already sits beside the formulas; the result
                    // area says where to look instead of repeating it.
                    t('formula.emptyError')
                  ) : card.node === null ? (
                    // No node at all: every expression is fine, the card simply has not
                    // been bound to a compute node yet. Saying "enter an expression" here
                    // was a lie that hid a binding failure behind a missing keystroke.
                    <>
                      <span>{t('formula.notBound')}</span>
                      <button
                        type="button"
                        className="card__control"
                        onClick={() => {
                          // Resend what the user sees, not the pre-edit declaration.
                          flushOperations();
                          recomputeFormula(card.id);
                        }}
                      >
                        {t('formula.recompute')}
                      </button>
                    </>
                  ) : (
                    // Computed, but the result carries no columns (e.g. the expression
                    // produced nothing usable). Not a binding problem, so no retry offer.
                    t('formula.outputEmpty')
                  )}
                </div>
              )}
            </section>


          </div>
            <SidePanel
              side="right"
              open={outputsOpen}
              onToggle={(open) => setFunctionPanelOpen(card.id, 'outputs', open)}
              title={t('formula.zoneOutputs')}
              panelId={`formula-outputs-${card.id}`}
              className="formula-card__outputs"
              headExtra={
                <span className="formula-card__zone-tools">
                  {cols > 0 ? (
                    <span className="formula-card__output-shape">
                      {t('formula.outputColumns', { n: cols, rows: totalRows })}
                    </span>
                  ) : null}
                  {expressionShaped ? (
                    <button
                      type="button"
                      className={`card__control formula-card__rename${renaming ? ' is-open' : ''}`}
                      aria-pressed={renaming}
                      onClick={() => setRenaming((open) => !open)}
                    >
                      {renaming ? t('formula.renameDone') : t('formula.rename')}
                    </button>
                  ) : null}
                </span>
              }
              rail={card.outputs.map((output, index) => (
                <button
                  type="button"
                  className="rail-port"
                  key={output.outputId}
                  // The rail item IS the output port while folded (same id, same side).
                  ref={portRef(output.outputId, 'right')}
                  title={index === 0 ? t('formula.outputName') : output.outputId}
                  onClick={() => setFunctionPanelOpen(card.id, 'outputs', true)}
                >
                  {index === 0 ? t('formula.outputName') : output.outputId}
                </button>
              ))}
            >
              {renaming ? (
                <ul className="formula-card__rename-list">
                  {(formulas ?? []).map((_formula, index) => (
                    <li key={index} className="formula-card__rename-item">
                      <span className="formula-card__rename-index">{index + 1}</span>
                      <input
                        type="text"
                        className="formula-card__rename-input card__control"
                        value={nameDraft[index] ?? ''}
                        placeholder={t('formula.renamePlaceholder', { n: index + 1 })}
                        aria-label={t('formula.renamePlaceholder', { n: index + 1 })}
                        onChange={(e) =>
                          setNameDraft((names) =>
                            names.map((name, i) => (i === index ? e.target.value : name)),
                          )
                        }
                        onBlur={() => commitName(index)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    </li>
                  ))}
                </ul>
              ) : null}
              <ul className="formula-card__output-list">
                {card.outputs.map((output, index) => (
                  <li
                    key={output.outputId}
                    className="formula-card__output-item"
                    ref={portRef(output.outputId, 'right')}
                  >
                    <span className="formula-card__output-id">
                      {index === 0 ? t('formula.outputName') : output.outputId}
                    </span>
                    <span className="formula-card__output-cols">
                      {cols > 0
                        ? t('formula.outputColumns', { n: cols, rows })
                        : t('formula.outputEmpty')}
                    </span>
                    {index === 0 && accuracyHint.kind === 'ok' ? (
                      <span className="formula-card__accuracy" aria-live="polite">
                        未检出抖动 · no jitter detected
                      </span>
                    ) : null}
                    {index === 0 && accuracyHint.kind === 'degraded' ? (
                      <span className="formula-card__accuracy is-degraded" aria-live="polite">
                        ⚠ 抖动 {accuracyHint.gap.toExponential(0)} — 约剩{' '}
                        {accuracyHint.digits.toFixed(0)} 位有效数字
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </SidePanel>
        </div>

        {/* Bottom hint bar: the column contract in words, plus the way out of a violation.
            It is always present while a contract exists, so the promise is never invisible. */}
        {(contract || violation || renaming) ? (
          <div className={`formula-card__hintbar${violation ? ' formula-card__hintbar--violation' : ''}`}>
            {violation ? (
              <>
                <span className="formula-card__hintbar-text">
                  {t('formula.contractViolation', {
                    expected: violationExpected,
                    actual: violationActual,
                  })}
                </span>
                {Number.isFinite(violationActual) ? (
                  <button
                    type="button"
                    className="card__control"
                    onClick={() => onSetColumnContract(violationActual)}
                  >
                    {t('formula.contractExtend', { n: violationActual })}
                  </button>
                ) : null}
                <button type="button" className="card__control" onClick={() => onSetColumnContract(null)}>
                  {t('formula.contractClear')}
                </button>
              </>
            ) : contract ? (
              <>
                <span className="formula-card__hintbar-text">
                  {t('formula.contractLocked', { n: contract.columns })}
                </span>
                <button type="button" className="card__control" onClick={() => onSetColumnContract(null)}>
                  {t('formula.contractClear')}
                </button>
              </>
            ) : (
              <span className="formula-card__hintbar-text">{t('formula.contractNone')}</span>
            )}
          </div>
        ) : null}

        {/* 摘要 over THIS card's result table (the backend summarises the node's result
            matrix; nothing is computed here). It sits below the contract bar because it is
            the card's last rail, and its state lives in the store, session-only. */}
        <SummaryPanel card={card} />
      </div>

      {chartMenu && resultMatrix ? (
        // Title = the result column this menu was opened on. "绘制图表" used to share this
        // line; it is now the submenu entry that carries the nine chart types.
        <ContextMenu
          x={chartMenu.x}
          y={chartMenu.y}
          title={chartMenuLabel}
          onDismiss={() => setChartMenu(null)}
        >
          <ContextMenuSub label={t('table.contextChartMenu')}>
            {/* A single trailing column cannot carry a scatter/regression/correlation: say so
                once, above the list, so the disabled items read as a rule and not as a broken
                menu. It sits in the submenu now because that is where the rule applies. */}
            {cols - chartMenu.column === 1 ? (
              <div className="context-menu__hint">{t('chart.singleColumnHint')}</div>
            ) : null}
            <ChartTypeItems
              remaining={cols - chartMenu.column}
              columnLabel={chartMenuLabel}
              onPick={(type) => {
                // The menu primitive is menu-agnostic: it reports the outcome, the card owns
                // its own lifecycle. Closing here (also when the store refuses, the toast is
                // the answer then) is what every other entry of this menu already does.
                // Building from a result column reads the declaration: settle pending edits.
                flushOperations();
                const created = onOpenChart(chartMenu.column, type);
                setChartMenu(null);
                return created;
              }}
            />
          </ContextMenuSub>
          <div className="context-menu__separator" />
          <ContextMenuItem
            onClick={() => {
              flushOperations();
              onOpenFunction();
              setChartMenu(null);
            }}
          >
            {t('menu.newFormula')}
          </ContextMenuItem>
        </ContextMenu>
      ) : null}
    </CardShell>
  );
}

/** Collapse the exact-arity phrasing and pass through the backend's structured params. */
/**
 * Errors that are usually a spelling problem rather than a wrong idea: the tokenizer stops
 * at the first reserved character, so the reported name looks truncated and "real" — and a
 * name containing a parenthesis (`温度（℃）`) is read as a function call, which surfaces as
 * `unknownFunction` naming a "function" the user never meant to call.
 */
function needsBracketHint(code: string): boolean {
  return code === 'unknownColumn' || code === 'unexpectedChar' || code === 'unknownFunction';
}

function normaliseErrorParams(params?: Record<string, unknown>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    if (typeof v === 'string' || typeof v === 'number') out[k] = v;
  }
  // `badArgCount` renders "2–2 arguments" badly; collapse an exact arity to one number.
  if (out.min !== undefined && out.max !== undefined && out.min === out.max) {
    out.expected = String(out.min);
  }
  return out;
}
