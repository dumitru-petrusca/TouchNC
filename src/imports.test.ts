import fs from 'fs';
import path from 'path';

// Guards the module structure: no circular imports between the app's modules (cycles make the
// evaluation order depend on which module happens to be imported first), and modules that must not
// do work when imported. Type-only imports (`import type`) are erased by the compiler, so they
// don't count.

const SRC = __dirname;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      return sourceFiles(p);
    }
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Relative-path value imports (and re-exports) of a file, resolved to .ts files. */
function imports(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8');
  const deps: string[] = [];
  for (const m of src.matchAll(/^\s*(?:import|export)\s+(?!type\s)[^;]*?from\s+['"](\.[^'"]+)['"]/gms)) {
    const target = path.resolve(path.dirname(file), m[1]);
    for (const candidate of [target + '.ts', path.join(target, 'index.ts')]) {
      if (fs.existsSync(candidate)) {
        deps.push(candidate);
        break;
      }
    }
  }
  return deps;
}

/** Strongly connected components with more than one module (Tarjan's algorithm). */
function cycles(graph: Map<string, string[]>): string[][] {
  let index = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const result: string[][] = [];

  const visit = (v: string) => {
    indices.set(v, index);
    lowLinks.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        visit(w);
        lowLinks.set(v, Math.min(lowLinks.get(v)!, lowLinks.get(w)!));
      } else if (onStack.has(w)) {
        lowLinks.set(v, Math.min(lowLinks.get(v)!, indices.get(w)!));
      }
    }
    if (lowLinks.get(v) == indices.get(v)) {
      const component: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
      } while (w != v);
      if (component.length > 1) {
        result.push(component);
      }
    }
  };
  for (const v of graph.keys()) {
    if (!indices.has(v)) {
      visit(v);
    }
  }
  return result;
}

const graph = new Map(sourceFiles(SRC).map(f => [f, imports(f)]));
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/');

test('the import graph is read', () => {
  // sanity check of the parser: main.ts imports the socket, which must not import main.ts back
  const main = path.join(SRC, 'main.ts');
  expect(graph.get(main)!.map(rel)).toContain('http/socket.ts');
  expect(graph.get(path.join(SRC, 'http/socket.ts'))!.map(rel)).not.toContain('main.ts');
});

test('there are no circular imports', () => {
  expect(cycles(graph).map(c => c.map(rel).sort())).toEqual([]);
});

test('ui.ts and preferences.ts stay free of the imports that made cycles', () => {
  expect(graph.get(path.join(SRC, 'ui/ui.ts'))!.map(rel)).not.toContain('config/preferences.ts');
  expect(graph.get(path.join(SRC, 'config/preferences.ts'))!.map(rel)).not.toContain('machine/jogPanel.ts');
});

test('package-lock.json only resolves packages from registry.npmjs.org (no internal proxy URLs)', () => {
  const lock = JSON.parse(fs.readFileSync(path.resolve(SRC, '../package-lock.json'), 'utf8')) as {
    packages?: Record<string, { resolved?: string }>;
  };
  const bad = Object.entries(lock.packages ?? {})
    .filter(([, meta]) => meta.resolved && !meta.resolved.startsWith('https://registry.npmjs.org/'))
    .map(([name, meta]) => `${name}: ${meta.resolved}`);
  expect(bad).toEqual([]);
});
