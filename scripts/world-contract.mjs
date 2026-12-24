/*
 * What the agent copies from coo-world's network protocol, taken from coo-world itself.
 *
 *   node scripts/world-contract.mjs --world <checkout of coo-world>            compare with the contract file
 *   node scripts/world-contract.mjs --world <checkout of coo-world> --write    write the contract file from it
 *
 * The contract file (src/plugin-hyperfy/test-support/coo-world-contract.json) holds names, numbers
 * and the outcomes of coo-world's own functions on the inputs of world-contract-cases.ts, never its
 * source. src/plugin-hyperfy/lib/world-contract.test.ts holds the agent to it, offline. This script
 * runs the checkout's modules: give it a checkout you trust. It starts no server.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const support = path.join(root, 'src/plugin-hyperfy/test-support');
const contractFile = path.join(support, 'coo-world-contract.json');

const { values: args } = parseArgs({ options: { world: { type: 'string' }, write: { type: 'boolean', default: false } } });
if (!args.world) {
  console.error('Usage: node scripts/world-contract.mjs --world <checkout of coo-world> [--write]');
  process.exit(2);
}
const world = path.resolve(args.world);
const git = (...rest) => execFileSync('git', ['-C', world, ...rest], { encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--', 'src')) throw new Error(`${world} has changes under src: the contract is that of a commit`);

// The checkout needs no install: the one package these modules use (msgpackr) is the agent's
registerHooks({
  resolve(specifier, context, next) {
    const bare = !/^(\.|\/|[a-z]+:)/.test(specifier);
    return next(specifier, bare ? { ...context, parentURL: pathToFileURL(path.join(root, 'package.json')).href } : context);
  },
});
const load = (file) => import(pathToFileURL(path.join(world, 'src/core', file)).href);
const packets = await load('packets.js');
const inbound = await load('extras/inboundPolicy.js');
const { strictDecode } = await load('extras/strictDecode.js');
const { sanitizeBlueprintAdd } = await load('extras/blueprintPolicy.js');
const { sanitizeEntityAdd } = await load('extras/entityModifyPolicy.js');
const { isBlueprintURL } = await load('extras/assetURL.js');
const chat = await load('extras/chatPolicy.js');
const cases = await import(pathToFileURL(path.join(support, 'world-contract-cases.ts')).href);

const packetNames = [];
for (let name; (name = packets.packetNameById(packetNames.length)); ) packetNames.push(name);

/**
 * The packets some code that runs in the server names when it sends. Read from the source text, so
 * a send whose name is computed is not found, and code shared with the client counts as the server's.
 */
function serverPackets() {
  const clientOnly = /^src\/(client\/|core\/(createClientWorld|createNodeClientWorld|createViewerWorld|extras\/\w+Client|systems\/(Client|Node)\w*|entities\/Player(Local|Remote))\.?)/;
  const found = new Set();
  for (const entry of readdirSync(path.join(world, 'src'), { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (!entry.isFile() || !/\.m?js$/.test(entry.name) || /\.test\./.test(entry.name)) continue;
    if (clientOnly.test(path.relative(world, file).split(path.sep).join('/'))) continue;
    const text = readFileSync(file, 'utf8');
    for (const [, name] of text.matchAll(/\b(?:send|broadcast|writePacket|sendTo)\((?:[^'"()]*,)?\s*['"](\w+)['"]/g)) if (packetNames.includes(name)) found.add(name);
  }
  return packetNames.filter((name) => found.has(name));
}

/** The deepest list the world's scan of a client packet accepts, counted in lists below the packet's data */
function deepest() {
  for (let levels = 0, data = 0; ; levels++, data = [data]) {
    if (!strictDecode(packets.writeClientPacket('entityEvent', data), { build: false }).ok) return levels - 1;
  }
}

const outcomes = (inputs, run) => Object.fromEntries(Object.entries(inputs).map(([what, input]) => [what, cases.outcome(run(input))]));
const contract = {
  source: 'https://github.com/dwebxr/coo-world',
  commit: git('rev-parse', 'HEAD'),
  protocolVersion: packets.PROTOCOL_VERSION,
  packetNames,
  serverPackets: serverPackets(),
  inbound: {
    bytes: { ...inbound.INBOUND_BYTE_LIMITS },
    defaultBytes: inbound.INBOUND_DEFAULT_BYTE_LIMIT,
    nodes: { ...inbound.INBOUND_NODE_LIMITS },
    defaultNodes: inbound.INBOUND_DEFAULT_NODE_LIMIT,
    nestedLists: deepest(),
  },
  chat: {
    kinds: [...chat.CHAT_KINDS],
    bodyLength: chat.CHAT_BODY_MAX_LENGTH,
    idLength: chat.chatEnvelope({ id: 'x'.repeat(1000), body: 'x' }).id.length,
  },
  blueprints: outcomes(cases.BLUEPRINTS, (data) => {
    const { ok, value } = sanitizeBlueprintAdd(data);
    return ok ? value : null;
  }),
  entities: outcomes(cases.ENTITIES, (data) => sanitizeEntityAdd(data, cases.SENDER, cases.POLICY_OPTIONS)),
  references: Object.fromEntries(cases.REFERENCES.map((url) => [url, isBlueprintURL(url)])),
};

if (args.write) {
  writeFileSync(contractFile, `${JSON.stringify(contract, null, 2)}\n`);
  console.log(`Wrote the contract of coo-world ${contract.commit} to ${path.relative(root, contractFile)}`);
} else {
  const kept = JSON.parse(readFileSync(contractFile, 'utf8'));
  const differences = [];
  const short = (value) => {
    const text = JSON.stringify(value) ?? 'nothing';
    return text.length > 120 ? `${text.slice(0, 80)}… (${text.length} characters)` : text;
  };
  const compare = (at, a, b) => {
    if (isDeepStrictEqual(a, b)) return;
    const objects = [a, b].every((item) => item && typeof item === 'object' && !Array.isArray(item));
    if (Array.isArray(a) && Array.isArray(b)) {
      const [gone, added] = [a.filter((item) => !b.includes(item)), b.filter((item) => !a.includes(item))];
      return void differences.push(`${at}: ${gone.length || added.length ? `coo-world no longer has [${gone}], and has new [${added}]` : 'in another order in coo-world'}`);
    }
    if (!objects) return void differences.push(`${at}: the contract file has ${short(a)}, coo-world ${short(b)}`);
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) compare(at ? `${at}.${key}` : key, a[key], b[key]);
  };
  compare('', kept, JSON.parse(JSON.stringify(contract)));
  if (differences.length) {
    console.error(`The contract file is not that of ${world}:\n${differences.map((line) => `  ${line}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`The contract file is that of coo-world ${contract.commit}`);
}
