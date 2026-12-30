// The part of bb's plugin API (@get-bb/plugin-sdk) this plugin uses, written out so the repository needs no copy of the
// SDK. Names and shapes follow the SDK's own declarations; bb supplies the real objects at runtime.

export interface PluginKvStorage {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface PluginLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** bb's HTTP context (Hono): the raw request is all this plugin reads. */
export interface HttpContext {
  req: { raw: Request; method: string };
}

export type HttpCaller = { kind: 'owner' } | { kind: 'machine' } | { kind: 'other' };

export interface PluginSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
}

export interface PluginSocketHandlers {
  onOpen?(socket: PluginSocket): void | Promise<void>;
  onMessage?(socket: PluginSocket, data: string | Uint8Array): void | Promise<void>;
  onClose?(socket: PluginSocket, event: { code: number; reason: string }): void | Promise<void>;
  onError?(socket: PluginSocket, error: Error): void;
}

export interface BbPluginApi {
  readonly log: PluginLogger;
  readonly storage: { kv: PluginKvStorage };
  readonly settings: {
    define(descriptors: Record<string, { type: 'string'; label: string; description?: string; experimental_schema?: unknown }>): {
      get(): Promise<Record<string, unknown>>;
      onChange(listener: () => void): void;
    };
  };
  readonly http: {
    experimental_caller(context: HttpContext): HttpCaller;
    route(method: string, path: string, handler: (context: HttpContext) => Response | Promise<Response>, options?: { auth?: 'local' | 'none' | 'token' }): void;
    experimental_websocket(path: string, handler: (context: { request: Request; url: URL; headers: Headers }) => PluginSocketHandlers, options?: { auth?: 'local' | 'none' | 'token' }): void;
  };
}
