import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MODEL_LIMITS, type ModelBudget, gltfCharge, gltfStorageProblem, modelBudget } from './gltf-budget';
import { MAX_EMOTE_BYTES, MAX_MODEL_BYTES } from './net-policy';

/*
 * Inputs are built in memory. `chunks` are [type, bytes] pairs; the header is written to match
 * unless a test overrides it.
 */
const JSON_TYPE = 0x4e4f534a;
const BIN_TYPE = 0x004e4942;
const pad = (bytes: Uint8Array, fill: number) => {
  const out = new Uint8Array(Math.ceil(bytes.length / 4) * 4).fill(fill);
  out.set(bytes);
  return out;
};
const jsonBytes = (json: unknown) => pad(new TextEncoder().encode(typeof json === 'string' ? json : JSON.stringify(json)), 0x20);
function glbOf(chunks: [number, Uint8Array][], { version = 2, length }: { version?: number; length?: number } = {}): Uint8Array {
  const size = 12 + chunks.reduce((sum, [, bytes]) => sum + 8 + bytes.length, 0);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, version, true);
  view.setUint32(8, length ?? size, true);
  let offset = 12;
  for (const [type, bytes] of chunks) {
    view.setUint32(offset, bytes.length, true);
    view.setUint32(offset + 4, type, true);
    out.set(bytes, offset + 8);
    offset += 8 + bytes.length;
  }
  return out;
}
const glb = (json: Record<string, unknown>, bin?: Uint8Array) => glbOf([[JSON_TYPE, jsonBytes({ asset: { version: '2.0' }, ...json })], ...(bin ? ([[BIN_TYPE, pad(bin, 0)]] as [number, Uint8Array][]) : [])]);
const small: ModelBudget = { singleBytes: 1000, totalBytes: 5000, exportBytes: 100_000 };
const accessor = (count: number, type = 'VEC3', componentType = 5126, extra: Record<string, unknown> = {}) => ({ count, type, componentType, ...extra });
const problem = (bytes: Uint8Array, budget = small) => gltfStorageProblem(bytes, budget);

describe('gltfStorageProblem: the GLB container, as the render page reads it', () => {
  it('passes JSON alone and JSON followed by BIN, and glTF JSON text', () => {
    expect(problem(glb({}))).toBeNull();
    expect(problem(glb({ buffers: [{ byteLength: 4 }] }, new Uint8Array(4)))).toBeNull();
    expect(problem(new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' } })))).toBeNull();
  });

  it('refuses a second JSON chunk, whose JSON the page would parse instead of the first', () => {
    const harmless = jsonBytes({ asset: { version: '2.0' } });
    const bomb = jsonBytes({ asset: { version: '2.0' }, accessors: [accessor(1e9)] });
    expect(problem(glbOf([[JSON_TYPE, harmless], [JSON_TYPE, bomb]]))).toBe('the GLB has a second chunk that is not BIN');
    expect(problem(glbOf([[JSON_TYPE, harmless], [BIN_TYPE, new Uint8Array(4)], [JSON_TYPE, bomb]]))).toBe('the GLB has more than a JSON and a BIN chunk');
  });

  it.each([
    ['version 1', glbOf([[JSON_TYPE, jsonBytes({ asset: {} })]], { version: 1 }), 'the GLB is version 1, not 2'],
    ['a declared length shorter than the file', glbOf([[JSON_TYPE, jsonBytes({ asset: {} })]], { length: 20 }), 'declares 20 bytes but is'],
    ['a declared length longer than the file', glbOf([[JSON_TYPE, jsonBytes({ asset: {} })]], { length: 4000 }), 'declares 4000 bytes but is'],
    ['a chunk that is not a multiple of 4 bytes', glbOf([[JSON_TYPE, new TextEncoder().encode('{"a":1}')]]), 'not a multiple of 4 bytes'],
    ['a BIN chunk first', glbOf([[BIN_TYPE, new Uint8Array(4)], [JSON_TYPE, jsonBytes({})]]), 'does not start with its JSON chunk'],
    ['an unknown second chunk', glbOf([[JSON_TYPE, jsonBytes({})], [0x12345678, new Uint8Array(4)]]), 'second chunk that is not BIN'],
    ['two BIN chunks', glbOf([[JSON_TYPE, jsonBytes({})], [BIN_TYPE, new Uint8Array(4)], [BIN_TYPE, new Uint8Array(4)]]), 'more than a JSON and a BIN chunk'],
    ['no chunk at all', glbOf([]), 'does not start with its JSON chunk'],
  ])('refuses %s', (_name, bytes, why) => {
    expect(problem(bytes)).toContain(why);
  });

  it('refuses a chunk or chunk header that runs past the end', () => {
    const whole = glbOf([[JSON_TYPE, jsonBytes({ asset: {} })]]);
    const longer = whole.slice();
    new DataView(longer.buffer).setUint32(12, 4000, true);
    expect(problem(longer)).toBe('a GLB chunk runs past the end of the file');
    const tail = new Uint8Array(whole.length + 4);
    tail.set(whole);
    new DataView(tail.buffer).setUint32(8, tail.length, true);
    expect(problem(tail)).toBe('a GLB chunk header runs past the end of the file');
    expect(problem(whole.subarray(0, 8))).toBe('the GLB is truncated');
  });

  it.each([
    ['not glTF at all', new Uint8Array([0xff, 0xfe, 0x00, 0x01]), 'not valid UTF-8'],
    ['JSON that does not parse', glbOf([[JSON_TYPE, jsonBytes('{"asset":')]]), 'does not parse'],
    ['JSON that is not an object', glbOf([[JSON_TYPE, jsonBytes('[1,2]')]]), 'not an object'],
  ])('refuses %s', (_name, bytes, why) => {
    expect(problem(bytes)).toContain(why);
  });
});

describe('gltfStorageProblem: what the page would allocate', () => {
  it('charges every buffer view in full, overlapping ones included (loadBufferView copies each)', () => {
    const bin = new Uint8Array(900);
    const views = (n: number) => Array.from({ length: n }, () => ({ buffer: 0, byteLength: 900 }));
    // BIN 900 + 4 views of 900 = 4500: under 5000; one more is over
    expect(problem(glb({ buffers: [{ byteLength: 900 }], bufferViews: views(4) }, bin))).toBeNull();
    expect(problem(glb({ buffers: [{ byteLength: 900 }], bufferViews: views(5) }, bin))).toBe('the model needs more than 5000 bytes to load');
  });

  it('refuses buffers and views that do not fit what holds them', () => {
    expect(problem(glb({ buffers: [{ byteLength: 8 }] }, new Uint8Array(4)))).toBe('buffer 0 is longer than the BIN chunk');
    expect(problem(glb({ buffers: [{ byteLength: 4 }], bufferViews: [{ buffer: 0, byteOffset: 2, byteLength: 4 }] }, new Uint8Array(4)))).toBe('buffer view 0 runs past the end of its buffer');
    expect(problem(glb({ buffers: [{ byteLength: 4 }, { byteLength: 4 }] }, new Uint8Array(4)))).toBe('buffer 1 has no data');
    expect(problem(glb({ buffers: [{ byteLength: 4 }] }))).toBe('buffer 0 has no data');
    expect(problem(glb({ buffers: [{ byteLength: 400, uri: 'data:application/octet-stream;base64,AAAA' }] }))).toBe('buffer 0 is longer than its data: URI holds');
    // A buffer outside the file cannot be loaded by the page: nothing may view it
    expect(problem(glb({ buffers: [{ byteLength: 4, uri: 'thing.bin' }], bufferViews: [{ buffer: 0, byteLength: 4 }] }))).toBe('buffer view 0 runs past the end of its buffer');
    expect(problem(glb({ bufferViews: [{ buffer: 3, byteLength: 4 }] }))).toBe('buffer view 0 names no buffer');
  });

  it('charges a data: URI buffer at each step the page decodes it in, base64 and percent-encoded alike', () => {
    const budget = { ...small, singleBytes: 10_000, totalBytes: 100_000 };
    // 2400 base64 letters hold 1800 bytes: the text and its URI-decoded copy, the decoded text, the bytes
    const base64 = `data:application/octet-stream;base64,${'A'.repeat(2400)}`;
    expect(gltfCharge(glb({ buffers: [{ byteLength: 1800, uri: base64 }] }), budget)).toMatchObject({ charge: { bytes: 2400 + 2400 + 1800 + 1800, largest: 2400 } });
    // Not base64: each %XX decodes to one character, everything else to itself
    const percent = `data:,${'a'.repeat(190)}%00%01%02%03%04%05%06%07%08%09`;
    expect(gltfCharge(glb({ buffers: [{ byteLength: 200, uri: percent }] }), budget)).toMatchObject({ charge: { bytes: 220 + 220 + 200 } });
    expect(problem(glb({ buffers: [{ byteLength: 201, uri: percent }] }), budget)).toBe('buffer 0 is longer than its data: URI holds');
    expect(problem(glb({ buffers: [{ byteLength: 4, uri: 'data:application/octet-stream;base64' }] }), budget)).toBe('a data: URI has no comma');
  });

  it('passes a model with its buffer embedded as 20 MiB of base64, as its BIN twin passes', () => {
    const bytes = 20 * 1024 * 1024;
    const json = (buffer: Record<string, unknown>) => ({ buffers: [buffer], bufferViews: [{ buffer: 0, byteLength: bytes }], accessors: [accessor(bytes / 4, 'SCALAR', 5126, { bufferView: 0 })] });
    const uri = `data:application/octet-stream;base64,${Buffer.alloc(bytes).toString('base64')}`;
    const text = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, ...json({ byteLength: bytes, uri }) }));
    const budget = modelBudget('model');
    expect(gltfStorageProblem(text, budget)).toBeNull();
    expect(gltfStorageProblem(glb(json({ byteLength: bytes }), new Uint8Array(bytes)), budget)).toBeNull();
  });

  it.each([
    // 84 × 3 × 4 = 1008
    ['one accessor over the single-allocation budget', [accessor(84)], 'accessor 0 needs 1008 bytes, more than 1000'],
    ['a matrix accessor (16 components)', [accessor(16, 'MAT4')], 'accessor 0 needs 1024 bytes'],
    ['accessors that add up', [accessor(80), accessor(80), accessor(80), accessor(80), accessor(80), accessor(80)], 'the model needs more than 5000 bytes'],
    ['a sparse part', [accessor(1, 'SCALAR', 5126, { sparse: { count: 200, indices: { bufferView: 0, componentType: 5121 }, values: { bufferView: 0 } } })], 'accessor 0 needs 1004 bytes'],
  ])('refuses %s', (_name, accessors, why) => {
    // A view large enough for the sparse indices (200 bytes) and values (800)
    expect(problem(glb({ buffers: [{ byteLength: 800 }], bufferViews: [{ buffer: 0, byteLength: 800 }], accessors }, new Uint8Array(800)))).toContain(why);
  });

  it.each([
    ['an inherited name as the type', accessor(1, 'toString'), 'no usable count, type or component type'],
    ['an inherited name as the component type', accessor(1, 'VEC3', 'constructor' as unknown as number), 'no usable count, type or component type'],
    ['an unknown type', accessor(1, 'VEC5'), 'no usable count, type'],
    ['an unknown component type', accessor(1, 'VEC3', 5130), 'component type'],
    ['a fractional count', accessor(1.5), 'no usable count'],
    ['no count', { type: 'VEC3', componentType: 5126 }, 'no usable count'],
    ['a buffer view that does not exist', accessor(1, 'VEC3', 5126, { bufferView: 7 }), 'names no buffer view'],
    ['a sparse part with an inherited index type', accessor(1, 'VEC3', 5126, { sparse: { count: 1, indices: { bufferView: 0, componentType: 'valueOf' }, values: { bufferView: 0 } } }), 'sparse part with no usable count or index type'],
  ])('refuses an accessor with %s', (_name, entry, why) => {
    expect(problem(glb({ accessors: [entry] }))).toContain(why);
  });

  it('refuses accessors that run past their buffer view, stride included, and strides the spec does not allow', () => {
    const bin = new Uint8Array(120);
    const withView = (view: Record<string, unknown>, entry: Record<string, unknown>) => glb({ buffers: [{ byteLength: 120 }], bufferViews: [{ buffer: 0, byteLength: 120, ...view }], accessors: [entry] }, bin);
    // 10 VEC3 floats fill the view exactly; interleaved at a stride of 16 they need 9 × 16 + 12
    expect(problem(withView({}, accessor(10, 'VEC3', 5126, { bufferView: 0 })))).toBeNull();
    expect(problem(withView({}, accessor(10, 'VEC3', 5126, { bufferView: 0, byteOffset: 4 })))).toBe('accessor 0 runs past the end of its buffer view');
    expect(problem(withView({ byteStride: 16 }, accessor(7, 'VEC3', 5126, { bufferView: 0 })))).toBeNull();
    expect(problem(withView({ byteStride: 16 }, accessor(8, 'VEC3', 5126, { bufferView: 0 })))).toBe('accessor 0 runs past the end of its buffer view');
    expect(problem(withView({ byteStride: 8 }, accessor(1, 'VEC3', 5126, { bufferView: 0 })))).toBe("accessor 0 has elements larger than its view's byteStride");
    for (const byteStride of [2, 6, 256, 4.5]) expect(problem(withView({ byteStride }, accessor(1, 'SCALAR', 5126, { bufferView: 0 }))), String(byteStride)).toContain('byteStride that is not a multiple of 4');
  });

  it('charges a normalised animation output once per channel that uses it', () => {
    // 50 VEC4 bytes, normalised: 800 bytes as floats, per channel
    const json = (channels: number) => ({
      nodes: [{}],
      accessors: [accessor(50, 'SCALAR'), accessor(50, 'VEC4', 5121, { normalized: true })],
      animations: [{ samplers: [{ input: 0, output: 1 }], channels: Array.from({ length: channels }, () => ({ sampler: 0, target: { node: 0, path: 'rotation' } })) }],
    });
    const base = 200 + 200;
    expect(gltfCharge(glb(json(1)), small)).toMatchObject({ charge: { bytes: base + 800 } });
    expect(gltfCharge(glb(json(5)), small)).toMatchObject({ charge: { bytes: base + 4000 } });
    expect(problem(glb(json(6)))).toBe('the model needs more than 5000 bytes to load');
  });

  it('charges morph targets twice per mesh (the exporter clones and writes them), however many nodes show the mesh', () => {
    const json = (uses: number, targets = 1) => ({
      accessors: [accessor(10), ...Array.from({ length: targets }, () => accessor(10))],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: Array.from({ length: targets }, (_, i) => ({ POSITION: i + 1 })) }] }],
      nodes: Array.from({ length: uses }, () => ({ mesh: 0 })),
      scenes: [{ nodes: Array.from({ length: uses }, (_, i) => i) }],
    });
    // accessors 120 each, the exported POSITION 120, the morph 2 × 120
    expect(gltfCharge(glb(json(1)), small)).toMatchObject({ charge: { bytes: 240 + 120 + 240 } });
    expect(gltfCharge(glb(json(40)), small)).toMatchObject({ charge: { bytes: 240 + 120 + 240, instances: 40 } });
    // 13 targets: 120 + 13 × 120 + 120 + 2 × 13 × 120 = 4920; 14 is over
    expect(problem(glb(json(1, 13)))).toBeNull();
    expect(problem(glb(json(1, 14)))).toBe('the model needs more than 5000 bytes to load');
  });

  it('refuses primitives the loader would give one geometry to (same indices, attributes and mode) that declare different morph targets', () => {
    const json = (second: Record<string, unknown>) => ({
      accessors: [accessor(1), accessor(1)],
      materials: [{}, {}],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }], material: 0 }, { attributes: { POSITION: 0 }, material: 1, ...second }] }],
    });
    expect(problem(glb(json({})))).toBe('mesh 0 primitive 1 shares its geometry with another primitive but declares other morph targets');
    expect(problem(glb(json({ targets: [{ POSITION: 1 }] })))).toBeNull();
    // Another mode is another geometry
    expect(problem(glb(json({ mode: 1 })))).toBeNull();
  });

  it('charges an embedded image once per image and sampler, from each texture that uses it', () => {
    const bin = new Uint8Array(1000);
    const json = (samplers: number) => ({
      buffers: [{ byteLength: 1000 }],
      bufferViews: [{ buffer: 0, byteLength: 1000 }],
      images: [{ bufferView: 0, mimeType: 'image/png' }],
      samplers: Array.from({ length: samplers }, () => ({})),
      textures: [...Array.from({ length: samplers }, (_, sampler) => ({ source: 0, sampler })), { source: 0, sampler: 0 }],
    });
    // BIN 1000 + view 1000 + 1000 per sampler (the second texture on sampler 0 decodes nothing new)
    expect(gltfCharge(glb(json(1), bin), small)).toMatchObject({ charge: { bytes: 3000 } });
    expect(gltfCharge(glb(json(3), bin), small)).toMatchObject({ charge: { bytes: 5000 } });
    expect(problem(glb(json(4), bin))).toBe('the model needs more than 5000 bytes to load');
  });

  it('refuses a node that is a child twice, its own child, or its own ancestor (the page would build it without end)', () => {
    expect(problem(glb({ nodes: [{ children: [1, 1] }, {}] }))).toBe('node 1 has more than one parent');
    expect(problem(glb({ nodes: [{ children: [2] }, { children: [2] }, {}] }))).toBe('node 2 has more than one parent');
    expect(problem(glb({ nodes: [{ children: [0] }] }))).toBe('node 0 has more than one parent');
    expect(problem(glb({ nodes: [{ children: [1] }, { children: [2] }, { children: [0] }] }))).toContain('is its own ancestor');
    expect(problem(glb({ nodes: [{ children: [5] }] }))).toBe('node 0 has a child that names no node');
  });

  it('charges the bone and inverse matrices of each skinned mesh, three times (bones, the export, its written copy)', () => {
    const json = (joints: number, skinned: number) => ({
      accessors: [accessor(1)],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      skins: [{ joints: Array.from({ length: joints }, (_, i) => skinned + i) }],
      nodes: [...Array.from({ length: skinned }, () => ({ mesh: 0, skin: 0 })), ...Array.from({ length: joints }, () => ({}))],
      scenes: [{ nodes: Array.from({ length: skinned }, (_, i) => i) }],
    });
    // 12 + 12 for the accessor and its export, then 3 × 64 bytes per joint per skinned mesh
    expect(gltfCharge(glb(json(10, 1)), small)).toMatchObject({ charge: { bytes: 24 + 3 * 640 } });
    expect(gltfCharge(glb(json(10, 2)), small)).toMatchObject({ charge: { bytes: 24 + 6 * 640 } });
    expect(problem(glb(json(10, 3)))).toBe('the model needs more than 5000 bytes to load');
    // One skin of 16 joints is one 1024-byte allocation: over the single ceiling of 1000
    expect(problem(glb(json(16, 1)))).toBe('skin 0 bone matrices needs 1024 bytes, more than 1000');
  });

  it('bounds the work of binding skins (joints × skinned primitives)', () => {
    const joints = 2000;
    const primitives = Math.ceil(MODEL_LIMITS.work / joints) + 1;
    const json = {
      accessors: [accessor(1)],
      meshes: [{ primitives: Array.from({ length: primitives }, () => ({ attributes: { POSITION: 0 } })) }],
      skins: [{ joints: Array.from({ length: joints }, (_, i) => i + 1) }],
      nodes: [{ mesh: 0, skin: 0 }, ...Array.from({ length: joints }, () => ({}))],
      scenes: [{ nodes: [0] }],
    };
    expect(problem(glb(json), modelBudget('model'))).toContain(`need more than ${MODEL_LIMITS.work} steps`);
    expect(problem(glb({ ...json, meshes: [{ primitives: json.meshes[0].primitives.slice(0, 10) }] }), modelBudget('model'))).toBeNull();
  });

  it.each([
    ['nodes', { nodes: Array.from({ length: MODEL_LIMITS.nodes + 1 }, () => ({})) }],
    ['accessors', { accessors: Array.from({ length: MODEL_LIMITS.accessors + 1 }, () => accessor(0)) }],
    ['animations', { animations: Array.from({ length: MODEL_LIMITS.animations + 1 }, () => ({ channels: [], samplers: [] })) }],
    ['images', { images: Array.from({ length: MODEL_LIMITS.images + 1 }, () => ({ uri: 'x.png' })) }],
    ['cameras', { cameras: Array.from({ length: MODEL_LIMITS.cameras + 1 }, () => ({ type: 'perspective', perspective: { yfov: 1, znear: 0.1 } })) }],
    ['lights', { extensions: { KHR_lights_punctual: { lights: Array.from({ length: MODEL_LIMITS.lights + 1 }, () => ({ type: 'point' })) } } }],
  ])('refuses more %s than MODEL_LIMITS allows, however small they are', (key, json) => {
    expect(problem(glb(json), modelBudget('model'))).toContain(`more than ${(MODEL_LIMITS as Record<string, number>)[key]}`);
  });

  it.each([
    ['Draco, even when only used', { extensionsUsed: ['KHR_draco_mesh_compression'] }, 'no Draco decoder'],
    ['meshopt, required', { extensionsUsed: ['EXT_meshopt_compression'], extensionsRequired: ['EXT_meshopt_compression'] }, 'no meshopt decoder'],
    ['BasisU, required', { extensionsUsed: ['KHR_texture_basisu'], extensionsRequired: ['KHR_texture_basisu'] }, 'no KTX2 decoder'],
    ['an unknown extension, required', { extensionsUsed: ['EXT_made_up'], extensionsRequired: ['EXT_made_up'] }, 'requires the extension EXT_made_up, which the render page does not know'],
    ['an inherited name, required', { extensionsRequired: ['toString'] }, 'requires the extension toString'],
    ['extensions that are not names', { extensionsRequired: [1] }, 'not a list of names'],
  ])('refuses %s', (_name, json, why) => {
    expect(problem(glb(json))).toContain(why);
  });

  it('does not refuse extensions the page handles, nor meshopt or BasisU named as used but not required', () => {
    expect(problem(glb({ extensionsUsed: ['KHR_materials_unlit', 'KHR_texture_transform', 'VRM'], extensionsRequired: ['KHR_materials_unlit', 'KHR_mesh_quantization'] }))).toBeNull();
    expect(problem(glb({ extensionsUsed: ['EXT_meshopt_compression', 'KHR_texture_basisu'] }))).toBeNull();
  });

  it.each([
    ['no asset', {}],
    ['version 1.0', { asset: { version: '1.0' } }],
    ['version 3.0', { asset: { version: '3.0' } }],
    ['a version that is not a string', { asset: { version: 2 } }],
  ])('refuses a glTF with %s (the page refuses it too, after parsing)', (_name, json) => {
    expect(problem(glbOf([[JSON_TYPE, jsonBytes(json)]]))).toBe('the glTF asset.version is not 2.x');
  });

  it('refuses JSON nested deeper than MODEL_LIMITS.jsonDepth, before parsing it, and passes the depth just under it', () => {
    const nested = (depth: number) => `{"asset":{"version":"2.0"},"extras":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}}`;
    const tooDeep = glbOf([[JSON_TYPE, jsonBytes(nested(MODEL_LIMITS.jsonDepth + 1))]]);
    const deepest = glbOf([[JSON_TYPE, jsonBytes(nested(MODEL_LIMITS.jsonDepth))]]);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(problem(tooDeep)).toBe(`the glTF JSON nests deeper than ${MODEL_LIMITS.jsonDepth}`);
      expect(parse).not.toHaveBeenCalled();
      // The same spy sees the parse of the one that passes
      expect(problem(deepest)).toBeNull();
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
    // Brackets inside strings are text
    expect(problem(glb({ extras: '['.repeat(1000) }))).toBeNull();
  });

  it('refuses JSON larger than MODEL_LIMITS.jsonBytes without its data: URIs, before parsing it', () => {
    const tooLarge = glb({ extras: 'x'.repeat(MODEL_LIMITS.jsonBytes) });
    // The same amount inside a data: URI is not counted
    const inDataUri = glb({ images: [{ uri: `data:image/png;base64,${'A'.repeat(MODEL_LIMITS.jsonBytes)}` }] });
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(problem(tooLarge)).toBe(`the glTF JSON is larger than ${MODEL_LIMITS.jsonBytes} bytes (without its data: URIs)`);
      expect(parse).not.toHaveBeenCalled();
      expect(problem(inDataUri, modelBudget('model'))).toBeNull();
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('refuses extras and unknown-extension payloads that, with the copies made of them, come to more than MODEL_LIMITS.metadataBytes', () => {
    // One mesh with 100,000 zeros of extras, shown by n nodes: copied per primitive, per instance, and by the export
    const json = (uses: number) => ({
      accessors: [accessor(1)],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }], extras: new Array(100_000).fill(0) }],
      nodes: Array.from({ length: uses }, () => ({ mesh: 0 })),
      scenes: [{ nodes: Array.from({ length: uses }, (_, i) => i) }],
    });
    const budget = modelBudget('model');
    expect(problem(glb(json(10)), budget)).toBeNull();
    expect(problem(glb(json(2000)), budget)).toContain(`come to more than ${MODEL_LIMITS.metadataBytes} bytes (mesh 0)`);
    // An unknown extension's data counts the same way
    const extension = { ...json(2000), meshes: [{ primitives: [{ attributes: { POSITION: 0 } }], extensions: { EXT_unknown: { blob: 'x'.repeat(100_000) } } }] };
    expect(problem(glb(extension), budget)).toContain('(mesh 0)');
    // ...and one the loader handles itself is not copied into userData
    expect(problem(glb({ ...extension, meshes: [{ primitives: [{ attributes: { POSITION: 0 } }], extensions: { KHR_materials_unlit: { blob: 'x'.repeat(100_000) } } }] }), budget)).toBeNull();
  });

  it('caps the mesh instances the scenes expand to, and the tracks animations generate, however small the data', () => {
    const budget = modelBudget('model');
    // One mesh of 1,000 primitives shown by 101 nodes: 101,000 instances
    const instances = (nodes: number) => ({
      accessors: [accessor(1)],
      meshes: [{ primitives: Array.from({ length: 1000 }, (_, i) => ({ attributes: { POSITION: 0 }, mode: i % 2 })) }],
      nodes: Array.from({ length: nodes }, () => ({ mesh: 0 })),
      scenes: [{ nodes: Array.from({ length: nodes }, (_, i) => i) }],
    });
    expect(problem(glb(instances(100)), budget)).toBeNull();
    expect(problem(glb(instances(101)), budget)).toBe(`the model's scenes show more than ${MODEL_LIMITS.instances} mesh instances`);
    // "weights" channels make one track per primitive under their node
    const tracks = (channels: number) => ({
      accessors: [accessor(1, 'SCALAR'), accessor(1, 'SCALAR')],
      meshes: [{ primitives: Array.from({ length: 1000 }, (_, i) => ({ attributes: { POSITION: 0 }, mode: i % 2 })) }],
      nodes: [{ mesh: 0 }],
      animations: [{ samplers: [{ input: 0, output: 1 }], channels: Array.from({ length: channels }, () => ({ sampler: 0, target: { node: 0, path: 'weights' } })) }],
    });
    expect(problem(glb(tracks(100)), budget)).toBeNull();
    expect(problem(glb(tracks(101)), budget)).toBe(`the model's animations make more than ${MODEL_LIMITS.tracks} tracks`);
  });

  it('estimates the export (written accessors, morphs and skins, and the JSON) and refuses one larger than exportBytes', () => {
    const bin = new Uint8Array(600);
    // Ten attributes over one shared view: each is written to the export on its own
    const json = (attributes: number) => ({
      buffers: [{ byteLength: 600 }],
      bufferViews: [{ buffer: 0, byteLength: 600 }],
      accessors: Array.from({ length: attributes }, () => accessor(50, 'VEC3', 5126, { bufferView: 0 })),
      meshes: [{ primitives: [{ attributes: Object.fromEntries(Array.from({ length: attributes }, (_, i) => [`_A${i}`, i])) }] }],
    });
    const budget = { singleBytes: 1000, totalBytes: 1_000_000, exportBytes: 7000 };
    // The JSON chunk's length, as the GLB header of its chunk says it (all ASCII here)
    const jsonLength = (file: Uint8Array) => new DataView(file.buffer, file.byteOffset).getUint32(12, true);
    const ten = glb(json(10), bin);
    expect(gltfCharge(ten, budget)).toMatchObject({ charge: { exportBytes: 10 * 600 + jsonLength(ten) } });
    expect(problem(ten, budget)).toBeNull();
    const twelve = glb(json(12), bin);
    expect(problem(twelve, budget)).toBe(`the model's export would be about ${12 * 600 + jsonLength(twelve)} bytes, more than 7000`);
    // A morph target (120 bytes as floats) and a skin of two joints (64 bytes each) are written too
    const rigged = glb({
      accessors: [accessor(10), accessor(10)],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }] }] }],
      skins: [{ joints: [1, 2] }],
      nodes: [{ mesh: 0, skin: 0 }, {}, {}],
      scenes: [{ nodes: [0] }],
    });
    expect(gltfCharge(rigged, budget)).toMatchObject({ charge: { exportBytes: 120 + 120 + 2 * 64 + jsonLength(rigged) } });
  });

  it.each([
    ['a camera that does not exist', { nodes: [{ camera: 0 }] }, 'node 0 names no camera'],
    ['a light that does not exist', { nodes: [{ extensions: { KHR_lights_punctual: { light: 3 } } }] }, 'node 0 names no light'],
    ['a material that does not exist', { accessors: [accessor(1)], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 2 }] }] }, 'names no material'],
    ['a sampler that does not exist', { images: [{ uri: 'x.png' }], textures: [{ source: 0, sampler: 4 }] }, 'texture 0 names no sampler'],
    ['an image that does not exist', { images: [{ uri: 'x.png' }], textures: [{ source: 3 }] }, 'texture 0 names no image'],
    ['a WebP image that does not exist', { images: [{ uri: 'x.png' }], textures: [{ source: 0, extensions: { EXT_texture_webp: { source: 1 } } }] }, 'texture 0 names no image'],
    ['a default scene that does not exist', { scene: 1, scenes: [{}] }, 'the glTF scene names no scene'],
    ['a skeleton that does not exist', { skins: [{ joints: [], skeleton: 9 }] }, 'skin 0 names no skeleton node'],
  ])('refuses %s', (_name, json, why) => {
    expect(problem(glb(json))).toContain(why);
  });

  it.each([
    ['a triangle strip', 5],
    ['a triangle fan', 6],
  ])('refuses %s (the loader converts it with arrays of its own; nothing the agent loads uses one)', (_name, mode) => {
    expect(problem(glb({ accessors: [accessor(3)], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode }] }] }))).toContain('is a triangle strip or fan');
  });

  it('refuses legacy animation.parameters and animation data in an interleaved view', () => {
    const base = { nodes: [{}], accessors: [accessor(1, 'SCALAR'), accessor(1, 'SCALAR')] };
    expect(problem(glb({ ...base, animations: [{ parameters: { a: 1 }, samplers: [{ input: 0, output: 1 }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }] }))).toBe('animation 0 uses the legacy "parameters"');
    const interleaved = glb(
      {
        nodes: [{}],
        buffers: [{ byteLength: 16 }],
        bufferViews: [{ buffer: 0, byteLength: 16, byteStride: 8 }],
        accessors: [accessor(1, 'SCALAR'), accessor(2, 'SCALAR', 5121, { bufferView: 0, normalized: true })],
        animations: [{ samplers: [{ input: 0, output: 1 }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }],
      },
      new Uint8Array(16)
    );
    expect(problem(interleaved)).toBe('animation 0 channel 0 output is in an interleaved buffer view');
  });

  it('rejects a third chunk where it starts, without reading the rest of the file', () => {
    const chunks: [number, Uint8Array][] = [[JSON_TYPE, jsonBytes({ asset: { version: '2.0' } })], [BIN_TYPE, new Uint8Array(4)], ...Array.from({ length: 1000 }, (): [number, Uint8Array] => [0x12345678, new Uint8Array(0)])];
    expect(problem(glbOf(chunks))).toBe('the GLB has more than a JSON and a BIN chunk');
    // After the third chunk, a header that runs past the end: reading on would report that instead
    const valid = glbOf([[JSON_TYPE, jsonBytes({ asset: { version: '2.0' } })], [BIN_TYPE, new Uint8Array(4)], [0x12345678, new Uint8Array(4)]]);
    const broken = new Uint8Array(valid.length + 4);
    broken.set(valid);
    new DataView(broken.buffer).setUint32(8, broken.length, true);
    expect(problem(broken)).toBe('the GLB has more than a JSON and a BIN chunk');
  });

  it('compares the morph targets of primitives that share a geometry by content, not by the order of their members', () => {
    const json = (second: unknown[]) => ({
      accessors: [accessor(1), accessor(1), accessor(1), accessor(1)],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, targets: [{ POSITION: 2, NORMAL: 3 }] }, { attributes: { NORMAL: 1, POSITION: 0 }, targets: second }] }],
    });
    expect(problem(glb(json([{ NORMAL: 3, POSITION: 2 }])))).toBeNull();
    // The order of the targets themselves does matter
    expect(problem(glb({ ...json([]), meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 2 }, { POSITION: 3 }] }, { attributes: { POSITION: 0 }, targets: [{ POSITION: 3 }, { POSITION: 2 }] }] }] }))).toContain('declares other morph targets');
  });

  it("refuses a material's texture that does not exist where glTF or an extension the page reads names one, and reads nothing else as one", () => {
    const base = { images: [{ uri: 'x.png' }], textures: [{ source: 0 }] };
    expect(problem(glb({ ...base, materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, normalTexture: { index: 0 } }] }))).toBeNull();
    expect(problem(glb({ ...base, materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 999 } } }] }))).toBe('material 0 names no texture (baseColorTexture)');
    expect(problem(glb({ ...base, materials: [{}, { extensions: { KHR_materials_clearcoat: { clearcoatTexture: { index: 2 } } } }] }))).toBe('material 1 names no texture (clearcoatTexture)');
    expect(problem(glb({ ...base, materials: [{ extensions: { VRMC_materials_mtoon: { shadeMultiplyTexture: { index: -1 } } } }] }))).toContain('names no texture');
    expect(problem(glb({ ...base, materials: [{ normalTexture: 'not an object' }] }))).toBe('material 0 names no texture (normalTexture)');
    // An application's own metadata, and extensions the page does not read, are not texture references
    expect(problem(glb({ ...base, materials: [{ extras: { previewTexture: { index: 12 } } }] }))).toBeNull();
    expect(problem(glb({ ...base, materials: [{ extensions: { EXT_someone_elses: { overlayTexture: { index: 12 } } } }] }))).toBeNull();
    expect(problem(glb({ ...base, materials: [{ pbrMetallicRoughness: { extras: { bakedTexture: { index: 12 } } } }] }))).toBeNull();
    // A texture transform sits inside a textureInfo and names no texture of its own
    expect(problem(glb({ ...base, materials: [{ emissiveTexture: { index: 0, extensions: { KHR_texture_transform: { texCoord: 1, offset: [0, 0] } } } }] }))).toBeNull();
  });

  it('refuses a sparse part that runs past the end of its buffer view', () => {
    const json = (valuesOffset: number) => ({
      buffers: [{ byteLength: 16 }],
      bufferViews: [{ buffer: 0, byteLength: 4 }, { buffer: 0, byteOffset: 4, byteLength: 12 }],
      accessors: [accessor(10, 'VEC3', 5126, { sparse: { count: 1, indices: { bufferView: 0, componentType: 5121 }, values: { bufferView: 1, byteOffset: valuesOffset } } })],
    });
    expect(problem(glb(json(0), new Uint8Array(16)))).toBeNull();
    expect(problem(glb(json(4), new Uint8Array(16)))).toBe('accessor 0 has a sparse part that runs past the end of its buffer view');
    expect(problem(glb(json(99), new Uint8Array(16)))).toBe('accessor 0 has a sparse part that runs past the end of its buffer view');
  });

  it('counts the JSON limit in UTF-8 bytes', () => {
    // Three bytes each in UTF-8, one code unit each in the text
    const japanese = 'あ'.repeat(Math.ceil(MODEL_LIMITS.jsonBytes / 3) + 10);
    expect(problem(glb({ extras: japanese }))).toBe(`the glTF JSON is larger than ${MODEL_LIMITS.jsonBytes} bytes (without its data: URIs)`);
    expect(problem(glb({ extras: 'あ'.repeat(1000) }))).toBeNull();
  });

  it('passes ordinary shapes: several root nodes, shared materials, a joint in two skins, a .gltf text file', () => {
    const shapes = {
      accessors: [accessor(3)],
      materials: [{ name: 'shared' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }, { primitives: [{ attributes: { POSITION: 0 }, indices: undefined, material: 0, mode: 1 }] }],
      skins: [{ joints: [3, 4] }, { joints: [4, 5] }],
      nodes: [{ mesh: 0, skin: 0 }, { mesh: 1, skin: 1 }, { mesh: 0 }, {}, { children: [5] }, {}],
      scenes: [{ nodes: [0, 1, 2, 3, 4] }],
      scene: 0,
    };
    expect(problem(glb(shapes))).toBeNull();
    expect(problem(new TextEncoder().encode(JSON.stringify({ asset: { version: '2.1' }, ...shapes })))).toBeNull();
  });

  it('budgets each kind relative to its download cap', () => {
    expect(modelBudget('model')).toEqual({ singleBytes: MAX_MODEL_BYTES, totalBytes: 8 * MAX_MODEL_BYTES, exportBytes: 4 * MAX_MODEL_BYTES });
    expect(modelBudget('avatar')).toEqual(modelBudget('model'));
    expect(modelBudget('emote')).toEqual({ singleBytes: MAX_EMOTE_BYTES, totalBytes: 8 * MAX_EMOTE_BYTES, exportBytes: 4 * MAX_EMOTE_BYTES });
  });
});

describe('the bundled models load under their budgets', () => {
  const root = path.join(__dirname, '../public');
  const bundled: [string, 'model' | 'avatar' | 'emote'][] = [
    ['avatars/avatar.vrm', 'avatar'],
    ['assets/base-environment.glb', 'model'],
    ...readdirSync(path.join(root, 'emotes'))
      .filter((name) => name.endsWith('.glb'))
      .map((name): [string, 'emote'] => [`emotes/${name}`, 'emote']),
  ];

  it('finds the bundled emotes next to the avatar and the base environment', () => {
    expect(bundled.filter(([, kind]) => kind === 'emote').length).toBeGreaterThan(0);
  });

  it('finds an avatar that anyone may use and pass on, as its own VRM metadata says', () => {
    const vrm = readFileSync(path.join(root, 'avatars/avatar.vrm'));
    const { meta } = JSON.parse(vrm.toString('utf8', 20, 20 + vrm.readUInt32LE(12))).extensions.VRM;
    expect(meta.allowedUserName).toBe('Everyone');
    expect(meta.title).toBe('Coo');
    expect(meta.author).toBe('制作：dWebXR Lab／3D・VRM制作：Coo');
    expect(meta.licenseName).toBe('CC_BY');
    expect(meta.violentUssageName).toBe('Disallow');
    expect(meta.sexualUssageName).toBe('Disallow');
  });

  it('finds the upper chest in the avatar, which the emotes turn', () => {
    const vrm = readFileSync(path.join(root, 'avatars/avatar.vrm'));
    const { humanoid } = JSON.parse(vrm.toString('utf8', 20, 20 + vrm.readUInt32LE(12))).extensions.VRM;
    expect(humanoid.humanBones.map(({ bone }: { bone: string }) => bone)).toContain('upperChest');
  });

  /**
   * Every point that the expression moves: its place in metres, its way in millimetres (across, up, forward or back),
   * and whether it is on the skin. The skin takes its picture straight from the front; the lids and the inside of the
   * mouth have theirs elsewhere in it.
   */
  type Vector = [number, number, number];
  const movedBy = (preset: string): { place: Vector; way: Vector; skin: boolean }[] => {
    const vrm = readFileSync(path.join(root, 'avatars/avatar.vrm'));
    const jsonLength = vrm.readUInt32LE(12);
    const { meshes, accessors, bufferViews, extensions } = JSON.parse(vrm.toString('utf8', 20, 20 + jsonLength));
    const start = (view: number, offset = 0): number => 20 + jsonLength + 8 + (bufferViews[view].byteOffset ?? 0) + offset;
    const groups: { presetName: string; binds: { mesh: number; index: number; weight: number }[] }[] =
      extensions.VRM.blendShapeMaster.blendShapeGroups;
    const [bind] = groups.find(({ presetName }) => presetName === preset)!.binds;
    const primitive = meshes[bind.mesh].primitives[0];
    const position = accessors[primitive.attributes.POSITION];
    const picture = accessors[primitive.attributes.TEXCOORD_0];
    const { count, indices, values } = accessors[primitive.targets[bind.index].POSITION].sparse;
    expect(indices.componentType).toBe(5123);
    return Array.from({ length: count }, (_, i) => {
      const point = vrm.readUInt16LE(start(indices.bufferView, indices.byteOffset) + i * 2);
      const at = start(position.bufferView, position.byteOffset) + point * 12;
      const across = vrm.readFloatLE(start(picture.bufferView, picture.byteOffset) + point * 8);
      return {
        place: [vrm.readFloatLE(at), vrm.readFloatLE(at + 4), vrm.readFloatLE(at + 8)],
        way: [0, 4, 8].map(
          (part) => vrm.readFloatLE(start(values.bufferView, values.byteOffset) + i * 12 + part) * 10 * bind.weight,
        ) as Vector,
        skin: Math.abs(across - (vrm.readFloatLE(at) + 0.1175) / 0.225) < 1e-4,
      };
    });
  };

  /** Every point drawn with this material: its place, whether it is on the skin of the face, and which bones hold it. */
  const pointsOf = (material: string): { place: Vector; faces: Vector; onSkin: boolean; held: Record<string, number> }[] => {
    const vrm = readFileSync(path.join(root, 'avatars/avatar.vrm'));
    const jsonLength = vrm.readUInt32LE(12);
    const { meshes, materials, skins, accessors, bufferViews, extensions } = JSON.parse(vrm.toString('utf8', 20, 20 + jsonLength));
    const bones = new Map<number, string>(
      extensions.VRM.humanoid.humanBones.map(({ bone, node }: { bone: string; node: number }) => [skins[0].joints.indexOf(node), bone]),
    );
    const { attributes } = (meshes as { primitives: { material: number; attributes: Record<string, number> }[] }[])
      .flatMap(({ primitives }) => primitives)
      .find((primitive) => materials[primitive.material].name === material)!;
    const start = (name: string): number => {
      const { bufferView, byteOffset = 0 } = accessors[attributes[name]];
      return 20 + jsonLength + 8 + (bufferViews[bufferView].byteOffset ?? 0) + byteOffset;
    };
    const [positions, normals, pictures, joints, weights] = ['POSITION', 'NORMAL', 'TEXCOORD_0', 'JOINTS_0', 'WEIGHTS_0'].map(start);
    expect(accessors[attributes.JOINTS_0].componentType).toBe(5123);
    return Array.from({ length: accessors[attributes.POSITION].count }, (_, i) => {
      const held: Record<string, number> = {};
      for (const slot of [0, 1, 2, 3]) {
        const weight = vrm.readFloatLE(weights + i * 16 + slot * 4);
        const bone = bones.get(vrm.readUInt16LE(joints + i * 8 + slot * 2))!;
        if (weight > 0) held[bone] = (held[bone] ?? 0) + weight;
      }
      const [place, faces] = [positions, normals].map((from) => [0, 4, 8].map((part) => vrm.readFloatLE(from + i * 12 + part)) as Vector);
      return { place, faces, held, onSkin: Math.abs(vrm.readFloatLE(pictures + i * 8) - (place[0] + 0.1175) / 0.225) < 1e-4 };
    });
  };

  /** The pairs of points that a triangle of this material joins. */
  const edgesOf = (material: string): [number, number][] => {
    const vrm = readFileSync(path.join(root, 'avatars/avatar.vrm'));
    const jsonLength = vrm.readUInt32LE(12);
    const { meshes, materials, accessors, bufferViews } = JSON.parse(vrm.toString('utf8', 20, 20 + jsonLength));
    const { indices } = (meshes as { primitives: { material: number; indices: number }[] }[])
      .flatMap(({ primitives }) => primitives)
      .find((primitive) => materials[primitive.material].name === material)!;
    const { bufferView, byteOffset = 0, componentType, count } = accessors[indices];
    expect(componentType).toBe(5123);
    const start = 20 + jsonLength + 8 + (bufferViews[bufferView].byteOffset ?? 0) + byteOffset;
    const corner = (i: number): number => vrm.readUInt16LE(start + i * 2);
    return Array.from({ length: count }, (_, i) => [corner(i), corner(i % 3 === 2 ? i - 2 : i + 1)]);
  };

  type Triangle = [Vector, Vector, Vector];

  /** The triangles of this material, with their corners at these places for its points. */
  const trianglesOf = (places: Vector[], material: string): Triangle[] => {
    const edges = edgesOf(material);
    return Array.from({ length: edges.length / 3 }, (_, i) => [0, 1, 2].map((corner) => places[edges[i * 3 + corner][0]]) as Triangle);
  };

  /** The triangles of the skin, of the eyelids and of the rest (the inside of the mouth) with these expressions at their full strength together. */
  const faceIn = (presets: string[]): { skin: Triangle[]; lids: Triangle[]; rest: Triangle[] } => {
    const vrm = readFileSync(path.join(root, 'avatars/avatar.vrm'));
    const jsonLength = vrm.readUInt32LE(12);
    const { meshes, accessors, bufferViews, extensions } = JSON.parse(vrm.toString('utf8', 20, 20 + jsonLength));
    const start = (view: number, offset = 0): number => 20 + jsonLength + 8 + (bufferViews[view].byteOffset ?? 0) + offset;
    const points = pointsOf('Muse_Face');
    const lid = new Set<number>();
    const primitive = meshes[1].primitives[0];
    for (const preset of presets) {
      const group = extensions.VRM.blendShapeMaster.blendShapeGroups.find(({ presetName }: { presetName: string }) => presetName === preset);
      for (const { mesh, index, weight } of group.binds) {
        expect(mesh).toBe(1);
        const { count, indices, values } = accessors[primitive.targets[index].POSITION].sparse;
        for (let i = 0; i < count; i++) {
          const point = vrm.readUInt16LE(start(indices.bufferView, indices.byteOffset) + i * 2);
          if (preset.startsWith('blink') && !points[point].onSkin) lid.add(point);
          points[point].place = points[point].place.map(
            (metres, axis) => metres + (vrm.readFloatLE(start(values.bufferView, values.byteOffset) + i * 12 + axis * 4) * weight) / 100,
          ) as Vector;
        }
      }
    }
    const index = accessors[primitive.indices];
    expect(index.componentType).toBe(5123);
    const skin: Triangle[] = [];
    const lids: Triangle[] = [];
    const rest: Triangle[] = [];
    for (let i = 0; i < index.count; i += 3) {
      const corners = [0, 1, 2].map((corner) => vrm.readUInt16LE(start(index.bufferView, index.byteOffset) + (i + corner) * 2));
      const triangle = corners.map((corner) => points[corner].place) as Triangle;
      if (corners.every((corner) => lid.has(corner))) lids.push(triangle);
      else if (corners.every((corner) => points[corner].onSkin)) skin.push(triangle);
      else rest.push(triangle);
    }
    return { skin, lids, rest };
  };

  /**
   * Straight from the front: how far forward (minus) a surface is at a spot, by the triangles over it that face the
   * viewer. The others are not drawn.
   */
  const front = (triangles: Triangle[], x: number, y: number): number => {
    let depth = Infinity;
    for (const [a, b, c] of triangles) {
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
      if (area >= 0) continue;
      const v = ((x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1])) / area;
      const w = ((b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1])) / area;
      if (v >= 0 && w >= 0 && v + w <= 1) depth = Math.min(depth, a[2] + v * (b[2] - a[2]) + w * (c[2] - a[2]));
    }
    return depth;
  };

  it('finds an angry face in the avatar that moves its brows, lids and mouth enough to be seen', () => {
    const moved = movedBy('angry');
    const average = (sign: number, [near, far]: number[], [low, high]: number[]): number => {
      const ups = moved
        .filter(({ place: [side, height] }) => side * sign > near && side * sign < far && height > low && height < high)
        .map(({ way: [, up] }) => up);
      expect(ups.length).toBeGreaterThan(10);
      return ups.reduce((sum, up) => sum + up, 0) / ups.length;
    };
    for (const sign of [-1, 1]) {
      expect(average(sign, [0.016, 0.028], [0.882, 0.89])).toBeLessThan(-5); // inner end of the brow
      expect(average(sign, [0.02, 0.05], [0.864, 0.872])).toBeLessThan(-1); // upper lid
      expect(average(sign, [0.02, 0.028], [0.788, 0.796])).toBeLessThan(-3); // corner of the mouth
    }
    expect(average(-1, [0.058, 0.068], [0.882, 0.892])).toBeGreaterThan(2); // outer end of the brow that no hair covers
  });

  const apart = (one: Vector[], other: Vector[]): number[] => one.flatMap((a) => other.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])));

  /**
   * The line between the closed lips, which are two edges of the skin: points in one place that this vowel takes apart,
   * with the ways that the skin and the inside of the mouth go from there.
   */
  const lipsIn = (preset: string): { place: Vector; skin: Vector[]; inside: Vector[] }[] => {
    const edges = new Map<string, { place: Vector; skin: Vector[]; inside: Vector[] }>();
    for (const { place, way, skin } of movedBy(preset)) {
      const edge = edges.get(place.join()) ?? { place, skin: [], inside: [] };
      edge[skin ? 'skin' : 'inside'].push(way);
      edges.set(place.join(), edge);
    }
    return [...edges.values()].filter(({ skin }) => Math.max(...apart(skin, skin)) > 0.01);
  };

  it('finds skin around the mouth and on the chin of the avatar that takes light from above as the cheeks do, so that no dark band lies there', () => {
    const drawn = new Set(edgesOf('Muse_Face').flat());
    const chin = pointsOf('Muse_Face').filter(
      ({ place: [side, up, ahead], onSkin }, i) => drawn.has(i) && onSkin && Math.abs(side) < 0.05 && up > 0.765 && up < 0.812 && ahead < -0.085,
    );
    expect(chin.length).toBeGreaterThan(1000);
    const downward = chin.map(({ faces: [, up] }) => -up);
    const mean = downward.reduce((sum, down) => sum + down, 0) / downward.length;
    expect(mean).toBeLessThan(0.25);
    expect(mean).toBeGreaterThan(-0.1); // nor does it look up
    expect(Math.max(...downward)).toBeLessThan(0.5);
  });

  /** How high the chin ends in the middle of the face, by the skin at rest. */
  const chinEnd = (skin: Triangle[]): number => {
    const ups = skin.flat().flatMap(([side, up, ahead]) => (Math.abs(side + 0.002) < 0.01 && ahead < -0.05 ? [up] : []));
    expect(ups.length).toBeGreaterThan(100);
    return Math.min(...ups);
  };

  it('finds a small chin in the avatar: it ends less than 35 mm below the line between the lips', () => {
    const lips = lipsIn('a').flatMap(({ place: [side, up] }) => (Math.abs(side + 0.002) < 0.003 ? [up] : []));
    expect(lips.length).toBeGreaterThan(0);
    expect((Math.min(...lips) - chinEnd(faceIn([]).skin)) * 1000).toBeLessThan(35);
  });

  it('finds a slight smile in the avatar at rest: the line between its lips rises from the middle to both ends', () => {
    const line = lipsIn('a').map(({ place }) => place);
    const [left, right] = [Math.min(...line.map(([side]) => side)), Math.max(...line.map(([side]) => side))];
    const height = (at: number): number => {
      const ups = line.filter(([side]) => Math.abs(side - at) < 0.003).map(([, up]) => up * 1000);
      expect(ups.length).toBeGreaterThan(0);
      return ups.reduce((sum, up) => sum + up, 0) / ups.length;
    };
    const middle = height((left + right) / 2);
    for (const end of [left, right]) {
      expect(height(end) - middle).toBeGreaterThan(2);
      expect(height(end) - middle).toBeLessThan(4);
    }
  });

  it.each([['a', 9], ['i', 4], ['u', 4.5], ['e', 6], ['o', 8]])('finds lips in the avatar that part for "%s", by %d mm or more', (preset, gap) => {
    const lips = lipsIn(preset);
    const gaps = lips.map(({ skin }) => Math.max(...skin.map(([, up]) => up)) - Math.min(...skin.map(([, up]) => up)));
    expect(Math.max(...gaps)).toBeGreaterThanOrEqual(gap);
    expect(gaps.filter((mm) => mm > gap / 2).length).toBeGreaterThan(10);
    // The inside of the mouth hangs on both lips, so that nothing shows between them
    for (const { skin, inside } of lips) {
      for (const lip of skin) expect(Math.min(...apart([lip], inside))).toBeLessThan(0.01);
    }
  });

  it.each(['a', 'i', 'u', 'e', 'o', 'a+angry', 'o+angry', 'a+joy'])('finds a chin in the avatar that goes along with the lower lip for %s, so that its skin does not fold', (presets) => {
    // Seen from the front: how much of the picture a triangle takes, in square millimetres; less than nothing once it is turned over
    const seen = ([a, b, c]: Triangle): number => ((c[0] - a[0]) * (b[1] - a[1]) - (b[0] - a[0]) * (c[1] - a[1])) * 5e5;
    const [still, talking] = [faceIn([]).skin, faceIn(presets.split('+')).skin];
    const end = chinEnd(still);
    const chin = still.flatMap((triangle, i) =>
      triangle.every(([side, height]) => Math.abs(side) < 0.03 && height > end + 0.00825 && height < 0.78815) && seen(triangle) > 0 ? [i] : [],
    );
    expect(chin.length).toBeGreaterThan(50);
    for (const i of chin) expect(seen(talking[i]), `mm² at ${still[i][0]}`).toBeGreaterThan(-0.05);
  });

  it.each(['a', 'o', 'a+sorrow', 'i+sorrow', 'u+sorrow', 'e+sorrow', 'o+sorrow', 'a+angry', 'o+angry', 'a+joy', 'a+fun'])('finds a mouth in the avatar whose tongue and teeth stay behind the skin around it for %s', (presets) => {
    const mouth = (triangles: Triangle[]): Triangle[] => triangles.filter((triangle) => triangle.some(([side, up]) => Math.abs(side) < 0.03 && up > 0.75 && up < 0.81));
    const face = faceIn(presets.split('+'));
    const [skin, inside] = [mouth(face.skin), mouth(face.rest)];
    let covered = 0;
    for (let side = -0.022; side <= 0.018; side += 0.002) {
      for (let up = 0.762; up <= 0.805; up += 0.0005) {
        const behind = (front(inside, side, up) - front(skin, side, up)) * 1000;
        if (!Number.isFinite(behind)) continue; // only skin here, or the open mouth
        covered++;
        expect(behind, `mm at ${side}, ${up}`).toBeGreaterThan(0.3);
      }
    }
    expect(covered).toBeGreaterThan(50);
  });

  it.each([['blink_l', -1], ['blink_r', 1]])('finds an upper lid in the avatar that comes down over the whole of that one eye for "%s"', (preset, sign) => {
    const lid = movedBy(preset).filter(({ skin }) => !skin);
    expect(lid.every(({ place: [side] }) => side * sign > 0)).toBe(true);
    expect(lid.filter(({ way: [, up] }) => up < -30).length).toBeGreaterThan(10);
  });

  it.each(['blink', 'blink_l+blink_r', 'blink+angry', 'blink+joy', 'blink+sorrow', 'blink+fun'])('finds lids in the avatar that cover both eyes when shut, with %s', (presets) => {
    const face = faceIn(presets.split('+'));
    for (const sign of [-1, 1]) {
      for (let across = 0.03; across <= 0.05; across += 0.004) {
        // The eye reaches lower in its middle than at its corners
        for (let up = across > 0.033 && across < 0.047 ? 0.842 : 0.847; up <= 0.86; up += 0.0025) {
          const ahead = (front(face.skin, sign * across, up) - front(face.lids, sign * across, up)) * 1000;
          expect(ahead, `mm at ${sign * across}, ${up}`).toBeGreaterThan(0.1);
          expect(ahead, `mm at ${sign * across}, ${up}`).toBeLessThan(6);
        }
      }
    }
  });

  it('finds hair in the avatar whose ends beside each shoulder give way to a raised arm, and that is held by the head', () => {
    const hair = pointsOf('Muse_Hair');
    for (const arm of ['leftUpperArm', 'rightUpperArm']) {
      const ends = hair.filter(({ held }) => (held[arm] ?? 0) > 0.05);
      expect(ends.filter(({ held }) => held[arm] > 0.15).length).toBeGreaterThan(1000);
      // Each arm has the hair on its own side only: the avatar looks towards minus, so its left is at minus too
      expect(ends.every(({ place: [side] }) => side * (arm === 'leftUpperArm' ? -1 : 1) > 0)).toBe(true);
    }
    for (const { held } of hair) expect((held.head ?? 0) + (held.neck ?? 0)).toBeGreaterThan(0.75);
  });

  it('finds hair in the avatar that is made of many single locks with ends of their own, and not of one shell', () => {
    const hair = pointsOf('Muse_Hair');
    // Points in the same place are one point here: the picture cuts the surface into parts that the eye does not see
    const at = hair.map(({ place }) => place.map((metres) => Math.round(metres * 1e5)).join());
    const heads = new Map(at.map((spot) => [spot, spot]));
    const headOf = (spot: string): string => {
      let head = spot;
      while (heads.get(head) !== head) head = heads.get(head)!;
      heads.set(spot, head);
      return head;
    };
    for (const [one, other] of edgesOf('Muse_Hair')) heads.set(headOf(at[one]), headOf(at[other]));
    const pieces = new Map<string, number[]>();
    hair.forEach(({ place: [, height] }, i) => {
      const heights = pieces.get(headOf(at[i])) ?? [];
      heights.push(height);
      pieces.set(headOf(at[i]), heights);
    });
    const [lowest, highest] = [Math.min, Math.max].map((most) => (heights: number[]) => heights.reduce((a, b) => most(a, b)));
    // The two ears stand higher than any lock ends
    const locks = [...pieces.values()].filter((heights) => highest(heights) - lowest(heights) > 0.08 && lowest(heights) < 0.85);
    expect(locks.length).toBeGreaterThan(30);
    const ends = locks.map(lowest).sort((a, b) => a - b);
    expect(ends[Math.floor(ends.length * 0.9)] - ends[Math.floor(ends.length * 0.1)]).toBeGreaterThan(0.01);
  });

  it('finds hair in the avatar that lies on the face: no lock ends or goes on under skin that one can see from the front', () => {
    const { skin } = faceIn([]);
    const hair = pointsOf('Muse_Hair');
    const strands = trianglesOf(hair.map(({ place }) => place), 'Muse_Hair');
    const near = hair.filter(({ place: [side, up, ahead] }) => Math.abs(side) < 0.08 && up > 0.785 && up < 0.94 && ahead < -0.07);
    expect(near.length).toBeGreaterThan(500);
    for (const { place: [side, up, ahead], held } of near) {
      const surface = front(skin, side, up);
      const under = (ahead - surface) * 1000;
      // Hair this near to the skin turns with the head as the skin does, whatever the neck and the arms do
      if (Math.abs(under) < 3) expect(held.head ?? 0, `held by the head at ${side}, ${up}`).toBeGreaterThan(0.95);
      // Deeper than that it is behind the face, and hair in front of the skin hides the spot
      if (under > 0.2 && under < 6) expect(front(strands, side, up), `${under} mm under the skin at ${side}, ${up}`).toBeLessThan(surface);
    }
  });

  /** Where the head turns, in the pose that the file holds. */
  const headJoint = (): Vector => {
    const vrm = readFileSync(path.join(root, 'avatars/avatar.vrm'));
    const { nodes, extensions } = JSON.parse(vrm.toString('utf8', 20, 20 + vrm.readUInt32LE(12))) as {
      nodes: { translation?: Vector; children?: number[] }[];
      extensions: { VRM: { humanoid: { humanBones: { bone: string; node: number }[] } } };
    };
    const place: Vector = [0, 0, 0];
    let node = extensions.VRM.humanoid.humanBones.find(({ bone }) => bone === 'head')!.node;
    while (node >= 0) {
      nodes[node].translation?.forEach((metres, axis) => (place[axis] += metres));
      node = nodes.findIndex(({ children }) => children?.includes(node));
    }
    return place;
  };

  const [cell, size] = [0.0014, 300];
  const dot = (one: Vector, other: Vector): number => one[0] * other[0] + one[1] * other[1] + one[2] * other[2];

  /**
   * The picture of her head for a viewer `turn` degrees around her (0 is her front) and `lift` degrees above her, in
   * cells of 1.4 mm: in each the material that the viewer sees (1 body, 2 hair, 3 face), or 0. A triangle shows only
   * the side it faces. Her head leans by `lean` degrees; the expressions are at their full strength together.
   */
  const seenFrom = (turn: number, lift: number, lean = 0, presets: string[] = []) => {
    const [a, e, l] = [turn, lift, lean].map((degrees) => (degrees * Math.PI) / 180);
    const viewer: Vector = [Math.sin(a) * Math.cos(e), Math.sin(e), -Math.cos(a) * Math.cos(e)];
    const right: Vector = [Math.cos(a), 0, Math.sin(a)];
    const up: Vector = [-right[2] * viewer[1], right[2] * viewer[0] - right[0] * viewer[2], right[0] * viewer[1]];
    const joint = headJoint();
    const leaning = ([x, y, z]: Vector, held = 1): Vector => {
      const [side, high] = [x - joint[0], y - joint[1]];
      const [toSide, toHigh] = [side * Math.cos(l) - high * Math.sin(l), side * Math.sin(l) + high * Math.cos(l)];
      return [x + (toSide - side) * held, y + (toHigh - high) * held, z];
    };
    const inPicture = (place: Vector): Vector => {
      const from = place.map((metres, axis) => metres - joint[axis] - (axis === 1 ? 0.1 : 0)) as Vector;
      return [dot(from, right) / cell + size / 2, dot(from, up) / cell + size / 2, dot(from, viewer)];
    };
    const shown = new Uint8Array(size * size);
    const nearest = new Float32Array(size * size).fill(-Infinity);
    ['Muse_Body', 'Muse_Hair', 'Muse_Face'].forEach((material, index) => {
      const triangles =
        material === 'Muse_Face' && presets.length > 0
          ? Object.values(faceIn(presets)).flat()
          : trianglesOf(pointsOf(material).map(({ place, held }) => leaning(place, held.head ?? 0)), material);
      for (const [p, q, r] of triangles.map((corners) => corners.map(inPicture))) {
        const area = (q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1]);
        if (area >= 0) continue;
        const range = (axis: number): [number, number] => [
          Math.max(0, Math.ceil(Math.min(p[axis], q[axis], r[axis]))),
          Math.min(size - 1, Math.floor(Math.max(p[axis], q[axis], r[axis]))),
        ];
        const [[left, last], [low, high]] = [range(0), range(1)];
        for (let y = low; y <= high; y++) {
          for (let x = left; x <= last; x++) {
            const v = ((x - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (y - p[1])) / area;
            const w = ((q[0] - p[0]) * (y - p[1]) - (x - p[0]) * (q[1] - p[1])) / area;
            const near = p[2] + (q[2] - p[2]) * v + (r[2] - p[2]) * w;
            if (v < 0 || w < 0 || v + w > 1 || near <= nearest[y * size + x]) continue;
            nearest[y * size + x] = near;
            shown[y * size + x] = index + 1;
          }
        }
      }
    });
    /** How far each cell is from this place on her head, in metres across the picture. */
    const awayFrom = (place: Vector): ((at: number) => number) => {
      const [x, y] = inPicture(leaning(place));
      return (at) => Math.hypot((at % size) - x, Math.floor(at / size) - y) * cell;
    };
    return { shown, awayFrom };
  };

  // How far her head and, between the hair, her face reach to both sides at some heights, in mm: as in the first avatar
  it.each([
    ['ears', 1.04, -139, 141, 1], ['ears', 1.02, -142, 146, 1], ['ears', 1, -142, 147, 1], ['ears', 0.98, -138, 145, 1],
    ['face', 0.92, -50, 2, 3], ['face', 0.9, -59, 16, 3], ['face', 0.88, -66, 32, 3], ['face', 0.86, -72, 45, 3],
    ['face', 0.84, -74, 57, 3], ['face', 0.82, -75, 63, 3],
  ])('finds %s in the avatar that keep the outline of the first one, %d m up', (_, height, left, right, least) => {
    const { shown } = seenFrom(0, 0);
    const joint = headJoint();
    const row = Math.round((height - joint[1] - 0.1) / cell + size / 2);
    const sides = Array.from(shown.subarray(row * size, (row + 1) * size))
      .flatMap((material, x) => (material >= least ? [(joint[0] + (x - size / 2) * cell) * 1000] : []));
    expect(Math.abs(Math.min(...sides) - left), `mm at the left, which is at ${Math.min(...sides)}`).toBeLessThan(4);
    expect(Math.abs(Math.max(...sides) - right), `mm at the right, which is at ${Math.max(...sides)}`).toBeLessThan(4);
  });

  it.each([
    [150, -15, 0], [165, -15, 0], [195, -15, 0], [210, -15, 0], [180, -15, 30], [170, -12, 30],
    [165, -15, -30], [195, -15, -30], [210, -15, -30], [188, -12, -30], [185, -12, -15], [190, 4, -30], [185, -4, -30],
    [0, 0, -30], [5, -4, -30], [10, -4, -30], [350, 0, 30], [355, -4, 30], [335, 0, 30], [330, 5, 30], [30, 0, -30], [25, 0, -30], [30, 5, -30],
  ])('finds an avatar whose head one cannot look through: from %d degrees around her and %d degrees above, with the head leaning by %d', (turn, lift, lean) => {
    const { shown, awayFrom } = seenFrom(turn, lift, lean);
    // Nothing may be empty near the middle of the head, nor anywhere else that has something all around it
    const joint = headJoint();
    const away = awayFrom([joint[0], joint[1] + 0.06, joint[2]]);
    let open = 0;
    shown.forEach((material, at) => {
      if (material === 0 && away(at) < 0.07) open++;
    });
    const beside = Array.from({ length: size }, (_, i) => [i, i * size, i * size + size - 1, (size - 1) * size + i]).flat();
    while (beside.length > 0) {
      const at = beside.pop()!;
      if (shown[at]) continue;
      shown[at] = 1;
      const x = at % size;
      if (x > 0) beside.push(at - 1);
      if (x < size - 1) beside.push(at + 1);
      if (at >= size) beside.push(at - size);
      if (at < size * (size - 1)) beside.push(at + size);
    }
    const closedIn = shown.reduce((sum, material) => sum + (material ? 0 : 1), 0);
    expect(open * (cell * 1000) ** 2, 'mm² of holes near the middle of the head').toBeLessThan(20);
    expect(closedIn * (cell * 1000) ** 2, 'mm² of holes with something all around').toBeLessThan(20);
  });

  it.each([['joy+a', 40, -30], ['joy+i', -40, -20], ['joy+e', 60, -20], ['joy+a', 72, 0], ['angry+a', 72, 5]] as [string, number, number][])(
    'finds no hair in the open mouth of the avatar: %s, from %d degrees around her and %d degrees above',
    (presets, turn, lift) => {
      const [still, open] = [seenFrom(turn, lift), seenFrom(turn, lift, 0, presets.split('+'))];
      const away = still.awayFrom([0, 0.812, -0.125]);
      let hair = 0;
      open.shown.forEach((material, at) => {
        if (material === 2 && still.shown[at] === 3 && away(at) < 0.035) hair++;
      });
      expect(hair, 'cells of hair where the closed mouth shows skin').toBe(0);
    },
  );

  it('finds no hair in the avatar that sticks out of the skin under her chin', () => {
    // Looked at from below, the lowest skin is the nearest; from there her left is on the other side
    const upright = ([side, up, ahead]: Vector): Vector => [-side, ahead, up];
    const skin = faceIn([]).skin.map((corners) => corners.map(upright) as Triangle);
    const near = trianglesOf(pointsOf('Muse_Hair').map(({ place }) => place), 'Muse_Hair').flatMap(([p, q, r]) =>
      ([[p, q], [q, r], [r, p]] as [Vector, Vector][]).map(([a, b]) => a.map((metres, axis) => (metres + b[axis]) / 2) as Vector),
    ).filter(([side, up, ahead]) => Math.abs(side) < 0.045 && up < 0.8 && ahead < -0.085);
    expect(near.length).toBeGreaterThan(100);
    for (const [side, up, ahead] of near) {
      expect(front(skin, -side, ahead), `the lowest skin at ${side}, ${ahead}, where hair is at ${up}`).toBeLessThan(up);
    }
  });

  it('finds points in the avatar that all say which way their surface looks', () => {
    for (const material of ['Muse_Body', 'Muse_Hair', 'Muse_Face']) {
      // Asked this way round, so that a normal that is not a number is found too
      expect(pointsOf(material).filter(({ faces }) => !(Math.abs(Math.hypot(...faces) - 1) <= 0.001))).toEqual([]);
    }
  });

  it('finds hair in the avatar whose hold changes little by little from point to point, so that it bends and does not fold', () => {
    const hair = pointsOf('Muse_Hair');
    for (const [one, other] of edgesOf('Muse_Hair')) {
      const [a, b] = [hair[one], hair[other]];
      const apart = Math.hypot(...a.place.map((metres, axis) => metres - b.place[axis]));
      for (const bone of ['neck', 'leftUpperArm', 'rightUpperArm']) {
        const change = Math.abs((a.held[bone] ?? 0) - (b.held[bone] ?? 0));
        if (change > 0.0005 + apart * 4.5) expect.fail(`${bone} lets go by ${change} within ${apart * 1000} mm at ${a.place}`);
      }
    }
  });

  it.each(bundled)('%s (as %s) is charged well under its limits', (file, kind) => {
    const budget = modelBudget(kind);
    const result = gltfCharge(new Uint8Array(readFileSync(path.join(root, file))), budget);
    expect(result).toHaveProperty('charge');
    if (!('charge' in result)) return;
    // The avatar holds its own pictures and 11 expressions, each charged at the size of the face mesh
    const share = kind === 'avatar' ? 5 : 10;
    expect(result.charge.bytes).toBeLessThan(budget.totalBytes / share);
    expect(result.charge.largest).toBeLessThan(budget.singleBytes / share);
    expect(result.charge.work).toBeLessThan(MODEL_LIMITS.work / 1000);
  });
});
