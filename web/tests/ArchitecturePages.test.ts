// Architecture pages plugin: the generated diagram set is git-ignored, so the feature
// must be cleanly absent on a fresh clone (CI, Pages) — no hub with dead links — and
// fully served where the set exists. Both scenarios are registered here per decision
// 2026-12-12-architecture-pages-local-only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { architecturePages } from '../vite.config.ts';

let root: string;
let pagesDir: string;
let hub: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'dcf-arch-'));
  pagesDir = path.join(root, 'pages');
  hub = path.join(root, 'hub.html');
  mkdirSync(pagesDir);
  writeFileSync(path.join(pagesDir, 'a.html'), '<html>a</html>');
  writeFileSync(path.join(pagesDir, 'b.html'), '<html>b</html>');
  writeFileSync(hub, '<html>hub</html>');
  writeFileSync(path.join(root, 'secret.txt'), 'secret');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type Plugin = ReturnType<typeof architecturePages>;

function resolved(plugin: Plugin, outDir = 'dist'): Plugin {
  // Minimal ResolvedConfig stand-in: the hook only reads root, build.outDir and logger.
  (plugin.configResolved as any)({ root, build: { outDir }, logger: { info() {} } });
  return plugin;
}

function middlewareOf(plugin: Plugin) {
  let handler: any;
  (plugin.configureServer as any)({ middlewares: { use(fn: any) { handler = fn; } } });
  return handler as (req: { url: string }, res: any, next: () => void) => void;
}

function invoke(
  handler: (req: { url: string }, res: any, next: () => void) => void,
  url: string,
): Promise<{ status?: number; body?: string; next?: boolean; type?: string }> {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      type: undefined as string | undefined,
      setHeader(_k: string, v: string) {
        this.type = v;
      },
      end(body?: string | Buffer) {
        resolve({ status: this.statusCode, body: body == null ? undefined : body.toString(), type: this.type });
      },
    };
    handler({ url }, res, () => resolve({ next: true }));
  });
}

describe('architecturePages build output', () => {
  it('copies the pages and the hub when the generated set exists', () => {
    const plugin = resolved(architecturePages({ pagesDir, hub }));
    (plugin.closeBundle as any)();
    const dest = path.join(root, 'dist', 'architecture');
    expect(readFileSync(path.join(dest, 'a.html'), 'utf8')).toBe('<html>a</html>');
    expect(readFileSync(path.join(dest, 'b.html'), 'utf8')).toBe('<html>b</html>');
    expect(readFileSync(path.join(dest, 'index.html'), 'utf8')).toBe('<html>hub</html>');
    expect(readFileSync(path.join(dest, 'architecture.html'), 'utf8')).toBe('<html>hub</html>');
  });

  it('emits nothing when the generated set is absent (fresh clone / CI / Pages)', () => {
    const plugin = resolved(architecturePages({ pagesDir: path.join(root, 'missing'), hub }));
    (plugin.closeBundle as any)();
    expect(existsSync(path.join(root, 'dist', 'architecture'))).toBe(false);
  });
});

describe('architecturePages dev middleware', () => {
  it('serves the hub at /architecture/ and /architecture', async () => {
    const handler = middlewareOf(architecturePages({ pagesDir, hub }));
    for (const url of ['/architecture/', '/architecture']) {
      const res = await invoke(handler, url);
      expect(res.status).toBe(200);
      expect(res.body).toBe('<html>hub</html>');
      expect(res.type).toContain('text/html');
    }
  });

  it('serves sibling pages by relative name', async () => {
    const handler = middlewareOf(architecturePages({ pagesDir, hub }));
    const res = await invoke(handler, '/architecture/a.html');
    expect(res.status).toBe(200);
    expect(res.body).toBe('<html>a</html>');
  });

  it('refuses traversal outside the pages directory', async () => {
    const handler = middlewareOf(architecturePages({ pagesDir, hub }));
    const res = await invoke(handler, '/architecture/../secret.txt');
    expect(res.status).toBe(404);
    expect(res.body ?? '').not.toContain('secret');
  });

  it('refuses a sibling whose name shares the pages directory prefix', async () => {
    const sibling = path.join(root, 'pages-evil');
    mkdirSync(sibling);
    writeFileSync(path.join(sibling, 'leak.html'), '<html>leak</html>');
    const handler = middlewareOf(architecturePages({ pagesDir, hub }));
    const res = await invoke(handler, '/architecture/../pages-evil/leak.html');
    expect(res.status).toBe(404);
    expect(res.body ?? '').not.toContain('leak');
  });

  it('answers 404 (never the SPA shell) when the generated set is absent', async () => {
    const handler = middlewareOf(architecturePages({ pagesDir: path.join(root, 'missing'), hub }));
    const res = await invoke(handler, '/architecture/');
    expect(res.status).toBe(404);
    expect(res.next).toBeUndefined();
  });

  it('passes non-architecture URLs through', async () => {
    const handler = middlewareOf(architecturePages({ pagesDir, hub }));
    const res = await invoke(handler, '/api/hello');
    expect(res.next).toBe(true);
  });
});
