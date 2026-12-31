// A Durable Object's call in workerd serializes every argument and answer, and refuses what it cannot clone: an object
// with no prototype, a class instance, a symbol. The Node harness hands the object itself to the route, so without this
// a value only production refuses passes every test. Each stub getServerByName gives a route goes through overTheCall.

/** Passed as themselves: workerd streams or rebuilds them, and functions become stubs. */
const PASSED: (abstract new (...args: never[]) => unknown)[] = [Request, Response, Headers, ReadableStream, WritableStream, Blob];
/** Cloned as structured clone does. */
const CLONED: (abstract new (...args: never[]) => unknown)[] = [Date, RegExp, Error, ArrayBuffer, DataView];

function refuse(value: object, where: string): never {
  const proto = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null;
  const type = proto === null ? 'Object' : (proto.constructor?.name ?? 'Object');
  throw new DOMException('Could not serialize object of type "' + type + '" (' + where + '). This type does not support serialization.', 'DataCloneError');
}

/** value as the other side of the call gets it, or the DataCloneError workerd throws. */
export function crossing(value: unknown, where: string, seen = new Map<object, unknown>()): unknown {
  if (typeof value === 'symbol') throw new DOMException('Could not serialize a symbol (' + where + ').', 'DataCloneError');
  if (typeof value === 'function' || value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (PASSED.some((type) => value instanceof type)) return value;
  if (ArrayBuffer.isView(value) || CLONED.some((type) => value instanceof type)) return structuredClone(value);
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of value) out.set(crossing(k, where, seen), crossing(v, where, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const v of value) out.add(crossing(v, where, seen));
    return out;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const v of value) out.push(crossing(v, where, seen));
    return out;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) refuse(value, where);
  // Own keys as data properties, so a key such as __proto__ stays a key on the other side, as workerd keeps it.
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    Object.defineProperty(out, key, { value: crossing((value as Record<string, unknown>)[key], where, seen), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** stub, with each method called as across a Durable Object's call: its arguments and its answer are serialized. */
export function overTheCall<T extends object>(stub: T): T {
  return new Proxy(stub, {
    get(target, key) {
      const member = Reflect.get(target, key, target) as unknown;
      if (typeof member !== 'function' || typeof key === 'symbol') return member;
      const name = String(key);
      return async (...args: unknown[]) => {
        const sent = args.map((arg, i) => crossing(arg, 'argument ' + String(i + 1) + ' of ' + name));
        return crossing(await (member as (...a: unknown[]) => unknown).apply(target, sent), 'answer of ' + name);
      };
    },
  });
}
