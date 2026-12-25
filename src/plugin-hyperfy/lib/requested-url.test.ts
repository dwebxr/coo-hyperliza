import { describe, expect, it } from 'vitest';
import { namesUrl } from './requested-url';

const A = 'https://cdn.example/a.glb';
const B = 'https://cdn.example/b.glb';

describe('namesUrl: whether a message names a URL', () => {
  it.each([
    [`place ${A} here`, A],
    [`Import ${A}.`, A],
    [`can you import ${A}?`, A],
    [`(${A})`, A],
    [`<${A}>`, A],
    [`"${A}"`, A],
    [`\`${A}\``, A],
    [`**${A}**`, A],
    [`[chair](${A})`, A],
    [`_${A}_`, A],
    [`${A}(赤)を置いて`, A],
    [`URL:${A}`, A],
    [`${A}?v=1&sig=a%2Fb please`, `${A}?v=1&sig=a%2Fb`],
    ['asset://3f2a.glb', 'asset://3f2a.glb'],
    // Japanese text, quotes and punctuation written right next to it
    [`${A}を置いて`, A],
    [`「${A}」を置いて`, A],
    [`これ→${A}！`, A],
    [`URL：${A}`, A],
    [`${A}　${B}`, B],
    [`${A}、${B}`, B],
    [`${A}と${B}を並べて`, A],
    [`${A}と${B}を並べて`, B],
    [`${A}，${B}`, B],
    [`${A}・${B}`, B],
    ['https://cdn.example/%E7%AE%B1.glbを置いて', 'https://cdn.example/%E7%AE%B1.glb'],
  ])('named: %s', (text, url) => {
    expect(namesUrl(text, url)).toBe(true);
  });

  it.each([
    ['no URL at all', 'put a lamp here', A],
    ['an empty message', '', A],
    ['another URL', `place ${B}`, A],
    ['part of a longer path', `${A}/x.glb`, A],
    ['without its query', `${A}?v=1`, A],
    ['without its fragment', `${A}#x`, A],
    ['with a query the message does not have', A, `${A}?v=1`],
    ['the beginning of another host', 'https://cdn.example.evil.test/a.glb', 'https://cdn.example'],
    ['what stands before an @', `${A}@other.example/x.glb`, A],
    ["inside another URL's query", `https://o.example/?u=${A}`, A],
    ["inside another URL's query, whatever the case of its scheme", `HTTPS://o.example/?u=${A}`, A],
    ['a scheme the message does not write', 'cdn.example/a.glb', A],
    ['a scheme in another case', 'Https://cdn.example/a.glb', A],
    ['an asset by its name alone', 'import 3f2a.glb', 'asset://3f2a.glb'],
    ['a host that looks alike', 'https://cdn.ex\u0430mple/a.glb', A],
    ['the same address in another encoding', 'https://cdn.example/箱.glb', 'https://cdn.example/%E7%AE%B1.glb'],
    ['characters that are not ASCII', 'https://cdn.example/箱.glb', 'https://cdn.example/箱.glb'],
    ['two URLs with only a comma between them', `${A},${B}`, A],
    ['white space added to it', `place ${A} here`, ` ${A}`],
    ['nothing', A, ''],
  ])('not named: %s', (_what, text, url) => {
    expect(namesUrl(text, url)).toBe(false);
  });

  it('takes these characters alone as what may follow a URL in its word, and the URL with them as named too', () => {
    const printable = Array.from({ length: 0x7e - 0x20 }, (_, i) => String.fromCharCode(0x21 + i));
    expect(printable.filter((c) => namesUrl(`${A}${c}`, A)).sort()).toEqual([...`()[]{}<>"'\`*_.,!?;:`].sort());
    expect(printable.every((c) => namesUrl(`${A}${c}`, `${A}${c}`))).toBe(true);
    // Left out by the planner, or kept
    expect([`${A}?mode=`, `${A}?mode=*`].map((url) => namesUrl(`<${A}?mode=*>`, url))).toEqual([true, true]);
  });

  it('takes a URL to end where text that is not ASCII begins, and looks for the first scheme it knows', () => {
    expect(namesUrl(`${A}日本.glb`, A)).toBe(true);
    expect(namesUrl(`ftp://o.example/?u=${A}`, A)).toBe(true);
  });
});
