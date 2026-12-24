/**
 * The first two arguments of every call in `source` (JavaScript) of a function that sends a packet,
 * where one is a plain quoted name: send('x', …), sendTo(id, 'x', …), writePacket('x', …). Reads
 * text, not syntax: a name that is computed, or passed through another function, is not found.
 */
export function namesSent(source: string): Set<string> {
  const names = new Set<string>();
  for (const call of source.matchAll(/\b(?:send|sendTo|broadcast|reserve|writePacket)\(/g)) {
    const args = [''];
    let depth = 0;
    let quote = '';
    for (let i = call.index + call[0].length; i < source.length && args.length < 3; i++) {
      const char = source[i];
      if (quote) {
        if (char === '\\') args[args.length - 1] += source[i++];
        else if (char === quote) quote = '';
      } else if (/['"`]/.test(char)) quote = char;
      else if (/[([{]/.test(char)) depth++;
      else if (/[)\]}]/.test(char) && --depth < 0) break;
      else if (char === ',' && depth === 0) {
        args.push('');
        continue;
      }
      args[args.length - 1] += source[i];
    }
    for (const arg of args.slice(0, 2)) {
      const name = /^\s*(['"`])(\w+)\1\s*$/.exec(arg)?.[2];
      if (name) names.add(name);
    }
  }
  return names;
}
