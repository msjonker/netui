import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// The packages ship the router scripts without comments (openwrt/
// strip-comments.sh). For the shell ones, bash prints the program it reads,
// which must be the same before and after. (ucode, also the programs in quotes
// inside them: test/plugins/strip.sh.)
const ROOT = resolve('openwrt');
const dir = mkdtempSync(join(tmpdir(), 'netui-strip-'));
afterAll(() => rmSync(dir, { recursive: true }));

const files = (d: string): string[] =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));
const all = [join(ROOT, 'files'), join(ROOT, 'agent/files')].flatMap(files).filter((f) => !f.endsWith('.json'));
const isUcode = (f: string) => readFileSync(f, 'utf8').startsWith('//');
const strip = (text: string) => {
  const f = join(dir, 'script');
  writeFileSync(f, text);
  execFileSync('sh', [join(ROOT, 'strip-comments.sh'), f]);
  return readFileSync(f, 'utf8');
};
/** The shell program as bash understands it, without ucode's comment lines in its quoted parts. */
const program = (text: string) =>
  execFileSync('bash', ['-c', 'eval "f() {\n$1\n}" && declare -f f', 'bash', text], { encoding: 'utf8', maxBuffer: 1e8 }).replace(/^[ \t]*\/\/.*\n/gm, '');

describe('packaging without comments', () => {
  it('leaves none, and takes out nothing but whole lines', () => {
    expect(all.length).toBeGreaterThan(20);
    for (const f of all) {
      const before = readFileSync(f, 'utf8').split('\n');
      const after = strip(before.join('\n')).split('\n');
      expect(after.filter((l, i) => /^\s*(\/\/|\/\*|#)/.test(l) && !(i === 0 && l.startsWith('#!'))), f).toEqual([]);
      let at = 0;
      for (const l of after) {
        at = before.indexOf(l, at) + 1;
        expect(at, `${f}: ${l}`).toBeGreaterThan(0);
      }
    }
  });

  const shell = all.filter((f) => !isUcode(f) && !f.includes('/keep.d/'));
  it.each(shell.map((f) => [f.slice(ROOT.length + 1), f]))('%s is the same program', (_, f) => {
    const text = readFileSync(f, 'utf8');
    expect(program(strip(text))).toBe(program(text));
  });

  it('would notice text that only looks like a comment', () => {
    const script = '#!/bin/sh\ncat <<EOF\n# part of the text\nEOF\n';
    expect(program(strip(script))).not.toBe(program(script));
  });

  it('keeps the mode of a file', () => {
    const f = join(ROOT, 'files/usr/sbin/netui-passwd');
    const copy = join(dir, 'mode');
    copyFileSync(f, copy);
    execFileSync('sh', [join(ROOT, 'strip-comments.sh'), copy]);
    expect(statSync(copy).mode).toBe(statSync(f).mode);
  });
});
