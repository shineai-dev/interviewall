/** Reports and historical comparisons store scores on the same five-point scale. */
export function score100(value: number): number {
  return Math.round(value * 20);
}
