/**
 * Thrown when a stored win vector cannot be turned into a usable probability
 * distribution on read (e.g. it sums to zero, contains a negative/NaN weight,
 * or is otherwise structurally broken). This is a DATA error, not a transient
 * one: retrying the same job will fail identically, so the worker classifies it
 * as non-retryable and records the reason on the level rather than silently
 * degrading the score (see the no-silent-failures principle).
 */
export class InvalidDistributionError extends Error {
  constructor(
    /** `${gameId}:${featureMode}:${gambleLevel}` of the offending vector. */
    public readonly distKey: string,
    /** Human-readable reason the vector is unusable. */
    public readonly reason: string,
  ) {
    super(`Invalid distribution ${distKey}: ${reason}`);
    this.name = 'InvalidDistributionError';
    // Restore prototype chain for `instanceof` after transpilation to ES5/ES6.
    Object.setPrototypeOf(this, InvalidDistributionError.prototype);
  }
}
