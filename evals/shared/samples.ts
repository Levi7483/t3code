export function hasPassingMajority(result: { passed: number; samples: number }) {
  return result.passed * 2 > result.samples;
}
