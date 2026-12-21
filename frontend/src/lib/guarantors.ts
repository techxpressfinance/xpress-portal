import type { GuarantorRef } from '../types';

/** Whether two guarantor lists name the same people in the same order. */
export function sameGuarantors(a: GuarantorRef[], b: GuarantorRef[]): boolean {
  return a.length === b.length && a.every((g, i) => g.id === b[i].id);
}
