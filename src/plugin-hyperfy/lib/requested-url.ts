/**
 * Which URLs a scene edit may import: those its request names. The plan of an edit is written by a
 * model; whether one of its URLs stands in the requester's own message is decided here, on the text
 * alone (what the URL leads to is the network policy's to judge: lib/net-policy.ts).
 */

/** Why an import was not made: its URL does not stand in the request (EditGuard.mayImport). */
export const IMPORT_NOT_REQUESTED = 'only a URL written in the request itself can be imported';

// What a message is cut into: words, which end at white space and at any character that is not
// ASCII (Japanese text and punctuation are written right next to a URL)
const WORD = /[\x21-\x7e]+/g;
const URL_START = /(?:https?|asset):\/\//i;
// What may stand between a URL and the end of its word
const CLOSING = /^[)\]}>"'`*.,!?;:]*$/;

/**
 * Whether `text` names `url`, character by character: `url` begins at the first http://, https:// or
 * asset:// of a word, and only closing punctuation comes after it there. So part of a longer URL,
 * or a URL inside the query of another, is not named; neither is one with other letter case, another
 * encoding or a scheme the text leaves out. A URL with characters that are not ASCII is never
 * named: it has to be written percent-encoded.
 */
export function namesUrl(text: string, url: string): boolean {
  if (!url) return false;
  return (text.match(WORD) ?? []).some((word) => {
    const start = word.search(URL_START);
    return start !== -1 && word.startsWith(url, start) && CLOSING.test(word.slice(start + url.length));
  });
}
