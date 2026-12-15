import os from "node:os";
import path from "node:path";

const DEFAULT_PLUGIN_ID = "ego-mobile";

/** Resolve the plugin's persistent data directory across POSIX and Windows hosts. */
export function resolvePluginDataDir(
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = os.homedir(),
): string {
  const explicitDataDir = environment.PASEO_PLUGIN_DATA_DIR?.trim();
  if (explicitDataDir) {
    return explicitDataDir;
  }
  const paseoHome = environment.PASEO_HOME?.trim() || path.join(homeDirectory, ".paseo");
  const pluginId = environment.PASEO_PLUGIN_ID?.trim() || DEFAULT_PLUGIN_ID;
  return path.join(paseoHome, "plugin-data", pluginId);
}
