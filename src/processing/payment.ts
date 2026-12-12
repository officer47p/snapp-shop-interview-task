export type PaymentOutcome = 'SUCCEEDED' | 'DECLINED' | 'TIMEOUT';

export function simulatePayment(reference: string, previousTimeouts: number): PaymentOutcome {
  const value = reference.toUpperCase();
  if (value.includes('FAIL')) return 'DECLINED';
  if (value.includes('TIMEOUT_ONCE')) return previousTimeouts === 0 ? 'TIMEOUT' : 'SUCCEEDED';
  return value.includes('TIMEOUT') ? 'TIMEOUT' : 'SUCCEEDED';
}
