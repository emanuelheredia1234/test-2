/** An error that maps to an HTTP status and a machine-readable code (see ApiError in shared/api.ts). */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (message: string) => new HttpError(400, 'invalid', message);
export const unauthorized = (message = 'Not signed in') => new HttpError(401, 'unauthorized', message);
export const forbidden = (message = 'Forbidden') => new HttpError(403, 'forbidden', message);
export const notFound = (message = 'Not found') => new HttpError(404, 'not_found', message);
export const conflict = (message: string) => new HttpError(409, 'conflict', message);
export const tooMany = (message = 'Too many requests') => new HttpError(429, 'rate_limited', message);

/** Thrown by the brain when the daily model budget is used up. */
export class BudgetExceededError extends Error {
  constructor(message = 'Daily model budget reached') {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/** Thrown when no provider has a usable key for the requested role. */
export class NoProviderError extends Error {
  constructor(message = 'No AI provider is configured') {
    super(message);
    this.name = 'NoProviderError';
  }
}
