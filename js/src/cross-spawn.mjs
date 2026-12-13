import { spawn as nativeSpawn, spawnSync } from 'cross-spawn';

// Keep the callable compatibility API without modifying the upstream export.
function spawn(command, args, options) {
  return nativeSpawn(command, args, options);
}

spawn.spawn = spawn;
spawn.sync = spawnSync;
spawn.spawnSync = spawnSync;

export default spawn;
export { spawn, spawnSync, spawnSync as sync };
