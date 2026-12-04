import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

test('only the runtime registry and the T3 adapter can import T3 protocol code', () => {
  const src = new URL('../src/', import.meta.url);
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' });
  const violations = files.filter(file => file.endsWith('.ts') && !file.startsWith('t3/')).flatMap(file => {
    const imports = ts.preProcessFile(readFileSync(new URL(file, src), 'utf8')).importedFiles;
    return imports.flatMap(({ fileName }) => {
      const dependency = resolve('/', join(file, '..'), fileName);
      if (file === 'runtime.ts' && dependency === '/t3/index.ts') return [];
      return dependency.startsWith('/t3/') || ['/clients.ts', '/rpc.ts'].includes(dependency) ? [`${file} imports ${fileName}`] : [];
    });
  });
  assert.deepEqual(violations, []);
});
