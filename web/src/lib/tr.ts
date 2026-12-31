import type { ReactNode } from 'react';
import { L } from './i18n';

/**
 * Translate a UI label when it is plain text (shared components call this on titles, tab names, column
 * headers, field labels…). Anything that is not a string (an element, a number) passes through unchanged,
 * and text already passed through L() simply stays as it is.
 */
export function tr<T extends ReactNode>(n: T): T {
  return (typeof n === 'string' ? L(n) : n) as T;
}
