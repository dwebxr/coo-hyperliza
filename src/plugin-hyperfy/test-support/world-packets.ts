/*
 * Packets shaped like what real world servers send, for tests. coo-world: src/core/systems/ServerNetwork.js
 * (onConnection snapshot, player entity data, onChatAdded, modifyRank / settingsModified). Upstream
 * Hyperfy: the bundled engine's src/core/systems/ServerNetwork.js (roles instead of rank, no
 * hasAdminCode, chat relayed as the client sent it).
 */

export interface PlayerFixture {
  id: string;
  name: string;
  rank?: number;
  roles?: string[];
}

/** coo-world: id and userId are both the user id; rank is the stored user rank. */
export function cooWorldPlayer({ id, name, rank = 0 }: PlayerFixture) {
  return {
    id,
    type: 'player',
    position: [0, 0, 0],
    quaternion: [0, 0, 0, 1],
    owner: id,
    userId: id,
    name,
    health: 100,
    avatar: 'asset://avatar.vrm',
    sessionAvatar: null,
    rank,
    enteredAt: 1_700_000_000_000,
  };
}

/** The snapshot coo-world sends on connection; `hasAdminCode` is `!!process.env.ADMIN_CODE` there. */
export function cooWorldSnapshot({
  selfId = 'coo-agent',
  // The agent's own account: a builder, as it must be to edit the world
  selfRank = 1,
  worldRank = 0,
  hasAdminCode = true,
  players = [],
  chat = [],
  voice = 'spatial',
  livekit = null,
}: { selfId?: string; selfRank?: number; worldRank?: number; hasAdminCode?: boolean; players?: PlayerFixture[]; chat?: unknown[]; voice?: string; livekit?: unknown } = {}) {
  return {
    id: selfId,
    serverTime: 1234.5,
    assetsUrl: 'https://world.test/assets',
    apiUrl: 'https://world.test/api',
    maxUploadSize: '12',
    collections: [],
    settings: {
      desc: null,
      title: 'Test World',
      image: null,
      avatar: null,
      customAvatars: false,
      voice,
      rank: worldRank,
      playerLimit: 0,
      ao: true,
    },
    chat,
    ai: null,
    blueprints: [],
    entities: [cooWorldPlayer({ id: selfId, name: 'Coo', rank: selfRank }), ...players.map(cooWorldPlayer)],
    livekit,
    authToken: 'session-token',
    hasAdminCode,
  };
}

/** What coo-world broadcasts for a chat message: rebuilt server-side, sender and time from the socket. */
export function cooWorldChat(id: string, fromId: string, from: string, body: string, createdAt = new Date().toISOString()) {
  return { id, kind: 'player' as const, from, fromId, body, createdAt };
}

/** A tip announcement as coo-world sends it (src/server/network/tips.js): of kind 'tip'. The public one goes through its Chat.add, which leaves the empty sender out. */
export function worldNotice(id: string, body: string, createdAt = new Date().toISOString()) {
  return { id, kind: 'tip' as const, body, createdAt };
}

/** A script's line as coo-world relays it from a visitor's connection (ServerNetwork.js onAppChat): of kind 'app', no sender, `via`. */
export function appLine(id: string, body: string, createdAt = new Date().toISOString()) {
  return { id, kind: 'app' as const, app: 'Sign', from: null, fromId: null, body, via: { id: 'p1', name: 'Alice' }, createdAt };
}

/** Upstream Hyperfy: `roles`, no `rank`, no `hasAdminCode`. */
export function upstreamSnapshot({ selfId = 'coo-agent', players = [] }: { selfId?: string; players?: PlayerFixture[] } = {}) {
  const player = ({ id, name, roles = [] }: PlayerFixture) => ({
    id,
    type: 'player',
    position: [0, 0, 0],
    quaternion: [0, 0, 0, 1],
    owner: id,
    userId: id,
    name,
    health: 100,
    avatar: 'asset://avatar.vrm',
    sessionAvatar: null,
    roles,
  });
  return {
    id: selfId,
    serverTime: 1234.5,
    assetsUrl: 'https://world.test/assets',
    apiUrl: 'https://world.test/api',
    maxUploadSize: '12',
    collections: [],
    settings: { desc: null, title: 'Upstream World', image: null, model: null, avatar: null, public: true, playerLimit: 0 },
    chat: [],
    blueprints: [],
    entities: [player({ id: selfId, name: 'Coo' }), ...players.map(player)],
    livekit: null,
    authToken: 'session-token',
  };
}
