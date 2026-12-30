import { BACKDROP_ORDER } from '../backdroppolicy.js';
import { createWorldRegistry } from '../backdropcommon.js';
import { World } from './base.js';
import { OffWorld } from './off.js';
import { CloudsWorld } from './clouds.js';
import { OceanWorld } from './ocean.js';
import { BeachWorld } from './beach.js';
import { LakeWorld } from './lake.js';
import { ForestWorld } from './forest.js';
import { StarsWorld } from './stars.js';
import { DunesWorld } from './dunes.js';
import { ImpastoWorld } from './impasto.js';
import { BlackholeWorld } from './blackhole.js';
import { NebulaWorld } from './nebula.js';
import { StageWorld } from './stage.js';

// Ordered id -> WorldClass registry matching BACKDROP_ORDER.

const WORLD_MAP = {
  off: OffWorld,
  clouds: CloudsWorld,
  ocean: OceanWorld,
  beach: BeachWorld,
  lake: LakeWorld,
  forest: ForestWorld,
  stars: StarsWorld,
  dunes: DunesWorld,
  impasto: ImpastoWorld,
  blackhole: BlackholeWorld,
  nebula: NebulaWorld,
  stage: StageWorld,
};

export const WORLD_IDS = Object.freeze([...BACKDROP_ORDER]);

export const WORLDS = Object.freeze({ ...WORLD_MAP });

export const worldRegistry = createWorldRegistry(
  WORLD_IDS.map((id) => [id, WORLD_MAP[id]]),
);

/** Return the World subclass registered for `id`, throwing if unknown. */
export function worldFor(id) {
  return worldRegistry.get(id);
}

/** Instantiate a world by `id` with the given constructor options. */
export function createWorld(id, options = {}) {
  return worldRegistry.create(id, options);
}

export {
  World,
  OffWorld,
  CloudsWorld,
  OceanWorld,
  BeachWorld,
  LakeWorld,
  ForestWorld,
  StarsWorld,
  DunesWorld,
  ImpastoWorld,
  BlackholeWorld,
  NebulaWorld,
  StageWorld,
};
