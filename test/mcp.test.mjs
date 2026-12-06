// The MCP server is bundled by `npm test` (scripts/build-mcp.mjs) to dist/mcp.mjs before the suites run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = new URL('.', import.meta.url);
const server = (await import(new URL('../dist/mcp.mjs', import.meta.url))).default;
const [tool] = server.tools;

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vestigivo-mcp-')));
  mkdirSync(join(root, 'logs'));
  copyFileSync(new URL('fixtures/visual-demo.jsonl', here), join(root, 'logs/demo.jsonl'));
  writeFileSync(join(root, 'logs/secret.jsonl'), JSON.stringify({ timestamp: '2026-11-08T12:15:00.000Z', severity: 'ERROR', service: 'auth', message: 'login failed password=hunter2-super-secret' }) + '\n');
  writeFileSync(join(root, 'notes.txt'), 'not evidence');
  return root;
}
const context = (root) => ({
  root, locale: 'en', signal: new AbortController().signal, progress: async () => {},
  resolvePath: async (relative) => {
    if (relative.startsWith('..')) { throw Object.assign(new Error('outside'), { code: 'EXT_KIT_PATH_OUTSIDE_PROJECT' }); }
    return join(root, relative);
  },
});

test('the MCP manifest declares one read-only tool and matches the bundled server', () => {
  const manifest = JSON.parse(readFileSync(new URL('../dist/mcp-tools.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.tools.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.openWorldHint]),
    [['vestigivo_analyze_evidence', true, false, false]]);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.armotusitio.mcp, { protocol: 1, command: 'node', args: ['dist/mcp.mjs', 'mcp'], tools: 'dist/mcp-tools.json' });
  assert.equal(manifest.server.version, pkg.version);
});

test('analyze_evidence correlates project logs, redacts secrets and never claims a root cause', async () => {
  const root = project();
  try {
    const result = await tool.run({ files: ['logs/demo.jsonl', 'logs/secret.jsonl'] }, context(root));
    assert.deepEqual(result.data.sources.map((source) => source.name), ['demo.jsonl', 'secret.jsonl']);
    assert.ok(result.data.correlations.some((correlation) => correlation.method === 'exact-trace-id' && correlation.records > 1));
    const ordered = result.data.timeline.map((event) => event.timestamp);
    assert.deepEqual(ordered, [...ordered].sort());
    assert.doesNotMatch(JSON.stringify(result), /hunter2-super-secret/);
    assert.match(result.summary, /not causal proof/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('analyze_evidence refuses unsupported files and paths outside the project', async () => {
  const root = project();
  try {
    await assert.rejects(tool.run({ files: ['notes.txt'] }, context(root)), { code: 'EXT_VESTIGIVO_EVIDENCE_UNSUPPORTED' });
    await assert.rejects(tool.run({ files: ['../outside.jsonl'] }, context(root)), { code: 'EXT_KIT_PATH_OUTSIDE_PROJECT' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
