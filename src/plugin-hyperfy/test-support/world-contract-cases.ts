import { createHash } from 'node:crypto';

/**
 * The inputs coo-world's field policies and the agent's copy of them (lib/world-add-policy.ts) are
 * compared on. scripts/world-contract.mjs runs coo-world's own functions on them and keeps the
 * outcomes in coo-world-contract.json; lib/world-contract.test.ts runs the agent's. Loaded by Node
 * directly, so: erasable types only, no imports from the source.
 */

export const SENDER = 'coo';
export const POLICY_OPTIONS = { blueprintExists: (id: string) => id === 'bp1', entityExists: (id: string) => id === 'taken' };

const nested = (levels: number): unknown => (levels === 0 ? null : { a: nested(levels - 1) });
const zeros = (count: number) => new Array(count).fill(0);

const TEXTS = ['name', 'desc', 'author', 'url'];
const URLS = ['model', 'script'];
const FLAGS = ['preload', 'public', 'locked', 'frozen', 'unique', 'scene', 'disabled'];
const FIELDS = ['id', 'version', ...TEXTS, ...URLS, ...FLAGS, 'image', 'props'];

export const BLUEPRINTS: Record<string, unknown> = Object.fromEntries(
  Object.entries<object>({
    'only an id and a version': {},
    'an id of 64 characters': { id: 'x'.repeat(64) },
    'an id of 65 characters': { id: 'x'.repeat(65) },
    'an empty id': { id: '' },
    'a number as id': { id: 1 },
    'version 1.5': { version: 1.5 },
    'version -1': { version: -1 },
    'version 2^53': { version: 2 ** 53 },
    ...Object.fromEntries(FIELDS.map((field) => [`${field} null`, { [field]: null }])),
    ...Object.fromEntries(FIELDS.map((field) => [`${field} undefined`, { [field]: undefined }])),
    ...Object.fromEntries(FLAGS.flatMap((flag) => [[`${flag} true`, { [flag]: true }], [`${flag} 1`, { [flag]: 1 }]])),
    ...Object.fromEntries(TEXTS.flatMap((field) => [[`a long ${field}`, { [field]: 'x'.repeat(9000) }], [`${field} 5`, { [field]: 5 }]])),
    ...Object.fromEntries(URLS.map((field) => [`a long ${field}`, { [field]: `https://a.test/${'x'.repeat(9000)}` }])),
    'an emoji across the end of the name': { name: `${'n'.repeat(255)}👩‍💻` },
    'a surrogate pair at the end of the name': { name: `${'n'.repeat(254)}😀` },
    'a letter with more marks than a name holds': { name: `a${'\u0301'.repeat(400)}` },
    'fields it does not know': { mystery: 1, uuid: 'x', createdAt: 'now' },
    'props as an array': { props: [1] },
    'props of every JSON type': { props: { t: 'x', n: 1.5, b: false, z: null, u: undefined, list: [1, undefined, { deep: [] }] } },
    'props 16 levels deep': { props: nested(15) },
    'props 17 levels deep': { props: nested(16) },
    'props of 8192 values and keys': { props: { list: zeros(8189) } },
    'props of 8193 values and keys': { props: { list: zeros(8190) } },
    'image and props of 8193 values and keys together': { image: { url: null }, props: { list: zeros(8187) } },
    'props with a date': { props: { at: new Date(0) } },
    'props with NaN': { props: { n: Number.NaN } },
    'props with a symbol key': { props: { [Symbol('s')]: 1 } },
    'an image as text': { image: 'asset://a.png' },
    'an image without a url': { image: { name: 'a' } },
    'an image url that is a path': { image: { url: '/x.png' } },
    'an image in the store': { image: { url: 'asset://a.png', name: 'a' } },
  }).map(([what, data]) => [what, { id: 'bp1', version: 0, ...data }])
);
BLUEPRINTS['an array'] = [{ id: 'bp1', version: 0 }];
BLUEPRINTS['no version'] = { id: 'bp1' };
BLUEPRINTS['no id'] = { version: 0 };
BLUEPRINTS['an object without a prototype'] = Object.assign(Object.create(null), { id: 'bp1', version: 0 });

export const REFERENCES: string[] = [
  'asset://abc.glb', `asset://${'a'.repeat(128)}`, `asset://${'a'.repeat(129)}`, 'asset://', 'asset://.', 'asset://..', 'asset://a/b.glb', 'asset://a.glb?x=1', 'asset://a%2e.glb', 'ASSET://a.glb',
  'https://a.test/a.glb', 'http://a.test:3000/a.glb', 'HTTPS://a.test/a.glb', 'https:/a.test', 'https://', ' https://a.test/a.glb', 'ftp://a.test/a.glb', '/assets/a.glb', 'data:,x', 'blob:x', '',
];

const APP = { id: 'app1', type: 'app', blueprint: 'bp1', position: [0, 1, 2], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], mover: null, uploader: null, pinned: false, state: {} };

export const ENTITIES: Record<string, unknown> = {
  ...Object.fromEntries(
    Object.entries<object>({
      'an app': {},
      'a player': { type: 'player' },
      'an id of 64 characters': { id: 'aZ0_-'.repeat(12) + 'abcd' },
      'an id of 65 characters': { id: 'x'.repeat(65) },
      'an id with a space': { id: 'a b' },
      'an id that is taken': { id: 'taken' },
      'an unknown blueprint': { blueprint: 'nope' },
      'a position at 1e6': { position: [1e6, -1e6, 0] },
      'a position past 1e6': { position: [1e6 + 1, 0, 0] },
      'a position of two numbers': { position: [0, 0] },
      'a position with NaN': { position: [0, Number.NaN, 0] },
      'a quaternion of length 0.91': { quaternion: [0, 0, 0, 0.91] },
      'a quaternion of length 0.89': { quaternion: [0, 0, 0, 0.89] },
      'a quaternion of length 1.09': { quaternion: [0, 1.09, 0, 0] },
      'a quaternion of length 1.11': { quaternion: [0, 1.11, 0, 0] },
      'a zero scale': { scale: [1, 0, 1] },
      'a scale a 32-bit float makes zero': { scale: [1e-50, 1, 1] },
      'a scale a 32-bit float makes infinite': { scale: [1e39, 1, 1] },
      'a negative scale': { scale: [-1, 1, 1] },
      'moved and uploaded by the sender': { mover: SENDER, uploader: SENDER },
      'moved and uploaded by another': { mover: 'other', uploader: 'other' },
      pinned: { pinned: true },
      'pinned as text': { pinned: 'yes' },
      'a field it does not know': { extra: 1 },
      'a small state': { state: { open: true, list: [1, null, 'x'] } },
      'a state of 8192 bytes': { state: { s: 'x'.repeat(8184) } },
      'a state of 8193 bytes': { state: { s: 'x'.repeat(8185) } },
      'a state of 8193 bytes in fewer characters': { state: { s: `é${'x'.repeat(8183)}` } },
      'a state of 1024 items': { state: { a: zeros(1023) } },
      'a state of 1025 items': { state: { a: zeros(1024) } },
      'a state 16 levels deep': { state: nested(16) },
      'a state 17 levels deep': { state: { a: { a: nested(15) } } },
      'a state too deep': { state: nested(18) },
      'a state as an array': { state: [1] },
      'a state with undefined': { state: { a: undefined } },
    }).map(([what, data]) => [what, { ...APP, ...data }])
  ),
  nothing: null,
};

/** An outcome as the contract file keeps it: a long value by its digest alone. */
export function outcome(value: unknown): unknown {
  const sorted = (_key: string, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item;
  const text = JSON.stringify(value, sorted);
  return text.length > 250 ? { characters: text.length, sha256: createHash('sha256').update(text).digest('hex') } : JSON.parse(text);
}
