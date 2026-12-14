/**
 * CloudCLI Plugin API type definitions.
 *
 * These types describe the API object passed to your plugin's mount() function
 * by the CloudCLI UI host. Copied from the plugin starter and brought up to
 * date with the host's PluginTabContent (src/modules/plugins).
 */

/** Current application context provided to the plugin. */
export interface PluginContext {
  /** Active UI theme. */
  theme: 'dark' | 'light';
  /**
   * Currently selected project, or null if none. `name` is the host's opaque
   * project id (not a folder name); `path` is the workspace directory.
   */
  project: { name: string; path: string } | null;
  /** Currently active session, or null if none. */
  session: { id: string; title: string } | null;
}

/** The API object received in mount(container, api). */
export interface PluginAPI {
  /** Current context snapshot (always returns the latest values). */
  readonly context: PluginContext;

  /**
   * Subscribe to context changes (theme, project, session).
   * @returns An unsubscribe function.
   */
  onContextChange(callback: (ctx: PluginContext) => void): () => void;

  /**
   * Call the plugin's backend server through the host proxy.
   * @param method  HTTP method (GET, POST, PUT, DELETE, etc.)
   * @param path    Request path on the plugin server (leading "/" is optional)
   * @param body    Optional JSON-serializable request body
   * @returns Parsed JSON response from the server
   */
  rpc(method: string, path: string, body?: unknown): Promise<unknown>;

  /**
   * Host actions newer CloudCLI builds add (absent outside a project
   * workspace and on older hosts, so feature-detect them). Archive hides a
   * project or session and keeps it restorable; delete also removes its
   * transcripts. Prism is read-only and uses none of these.
   */
  archiveProject?(projectPath: string): Promise<PluginActionResult>;
  deleteProject?(projectPath: string): Promise<PluginActionResult>;
  archiveSession?(sessionId: string): Promise<PluginActionResult>;
  deleteSession?(sessionId: string): Promise<PluginActionResult>;
}

/** Result of a host action: never a rejection, a failure carries a message. */
export type PluginActionResult = { ok: true } | { ok: false; error: string };

/** Shape a plugin entry module must satisfy. */
export interface PluginModule {
  mount(container: HTMLElement, api: PluginAPI): void | Promise<void>;
  unmount?(container: HTMLElement): void;
}
