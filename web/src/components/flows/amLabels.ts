import { L } from '../../lib/i18n';

/** A label map whose values come back in the user's language when read (status/kind labels for badges and filters). */
export function amLabels<K extends string>(map: Record<K, string>): Record<K, string> {
  return new Proxy(map, {
    get: (o, k) => (typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k) ? L((o as Record<string, string>)[k]) : Reflect.get(o, k)),
  });
}
