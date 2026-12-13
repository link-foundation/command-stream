import { spawn as nativeSpawn, spawnSync } from 'node:child_process';
declare const spawn: typeof nativeSpawn & {
  spawn: typeof spawn;
  sync: typeof spawnSync;
  spawnSync: typeof spawnSync;
};
export = spawn;
