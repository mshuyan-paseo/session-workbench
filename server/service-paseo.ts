import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

export type ServicePaseoApi = PluginHandlerContext["paseo"];

/**
 * R225 S-C1: Paseo 0.23.0+ supplies the plugin's long-lived `server.paseo` service handle before
 * `contribute(server)` runs. It is the only supported source for background work and long-lived
 * subsystem state. Never fall back to a caller-scoped RPC/hook `context.paseo`.
 */
export function requireServicePaseo(server: PluginServerContext): ServicePaseoApi {
  const paseo = (server as { paseo?: ServicePaseoApi }).paseo;
  if (!paseo) {
    throw new Error("[session-workbench] Paseo 0.23.0+ is required: server.paseo is unavailable");
  }
  return paseo;
}
