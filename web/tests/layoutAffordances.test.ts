/**
 * Layout contracts that jsdom cannot measure.
 *
 * The audit of 2026-12-17 found several fixes whose only protection was a browser probe:
 * the summary/preview/vtable horizontal scroll viewports, the sticky summary corner, and the
 * wrapping chart toolbar that keeps Export inside the card. These read the stylesheet so a
 * well-meaning cleanup cannot silently bring back a hard cut or an unreachable button.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  return match ? match[1] : '';
}

describe('layout affordances (2026-12-17 audit)', () => {
  it('keeps the summary table in a real horizontal scroll viewport', () => {
    const wrap = rule('.summary-panel__table-wrap');
    expect(wrap).toMatch(/min-width:\s*0\s*;/);
    expect(wrap).toMatch(/max-width:\s*100%\s*;/);
    expect(wrap).toMatch(/overflow:\s*auto\s*;/);
    expect(rule('.summary-panel__table')).toMatch(/min-width:\s*100%\s*;/);
  });

  it('pins the summary corner and row labels above the scrolling headers', () => {
    const corner = rule('.summary-panel__table .summary-panel__corner');
    expect(corner).toMatch(/position:\s*sticky\s*;/);
    expect(corner).toMatch(/left:\s*0\s*;/);
    expect(corner).toMatch(/z-index:\s*3\s*;/);
    expect(rule('.summary-panel__table tbody th')).toMatch(/z-index:\s*2\s*;/);
  });

  it('gives the vtable and script previews a scroll viewport, not a clip', () => {
    expect(rule('.vtable__viewport')).toMatch(/overflow:\s*auto\s*;/);
    expect(rule('.vtable__viewport')).toMatch(/scrollbar-width:\s*thin\s*;/);
    expect(rule('.script-card__preview')).toMatch(/overflow-x:\s*auto\s*;/);
    expect(rule('.script-card__preview')).toMatch(/scrollbar-width:\s*thin\s*;/);
  });

  it('lets the chart toolbar wrap so Export stays inside a default-width card', () => {
    const toolbar = rule('.chart-card__toolbar');
    expect(toolbar).toMatch(/flex-wrap:\s*wrap\s*;/);
    expect(toolbar).toMatch(/gap:\s*2px\s+6px\s*;/);
    expect(rule('.chart-card__spacer')).toMatch(/flex:\s*1 1 0\s*;/);
    expect(rule('.chart-card__hint')).toMatch(/min-width:\s*0\s*;/);
  });
});
