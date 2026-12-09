import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const web = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');

describe('operator dashboard files', () => {
  it('no inline script or style and no external resources (the page policy depends on it)', () => {
    const html = web('index.html');
    expect(html).not.toMatch(/<script(?![^>]*src=)/);
    expect(html).not.toMatch(/style\s*=/);
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).toMatch(/<script src="\/app\.js"><\/script>/);
  });
  it('never writes server data as HTML (XSS safety): no innerHTML or insertAdjacentHTML', () => {
    const js = web('app.js');
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write|eval\(/);
  });
  it('contains no token or secret-looking value', () => {
    for (const f of ['index.html', 'app.js', 'style.css']) {
      expect(web(f)).not.toMatch(/sir_\d+\.[A-Za-z0-9_-]{20,}/);
    }
  });
});
