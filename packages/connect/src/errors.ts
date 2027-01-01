/**
 * What can go wrong, as a code from this list and a fixed sentence. A message never holds an answer of the provider, an
 * address, a token or a path, so it can be shown and logged.
 */
const TEXTS = {
  USAGE: 'The program was not started in the right way.',
  ENVIRONMENT: 'A NODE_ variable that changes how connections are made is set. Remove it and try again.',
  SIGN_IN_AGAIN: 'Google asks you to sign in again.',
  CLIENT: 'Google does not accept the client id or the client secret.',
  DENIED: 'The sign-in was cancelled, or no permission was given.',
  TIMEOUT: 'The sign-in took too long. Start it again.',
  OFFLINE: 'Google could not be reached. Check the internet connection.',
  UNAVAILABLE: 'Google has a problem at the moment. Try again later.',
  LIMIT: 'Google allows no more requests for now. Try again later.',
  REFUSED: 'Google refused the request.',
  API_OFF: 'This interface is not turned on in your Google project.',
  TOO_LARGE: 'An answer from Google was too large.',
  BAD_ANSWER: 'Google sent an answer that BackThought does not understand.',
  FILE: 'The file with the fetched data could not be written.',
  INTERNAL: 'An unexpected error stopped the program.',
} as const;

export type ConnectErrorCode = keyof typeof TEXTS;

export class ConnectError extends Error {
  readonly code: ConnectErrorCode;
  /** For `LIMIT`: how many seconds the provider asked to wait. */
  readonly retryAfter?: number;

  constructor(code: ConnectErrorCode, retryAfter?: number) {
    super(TEXTS[code]);
    this.name = 'ConnectError';
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

/** Every failure as one of ours. The text of a foreign error is dropped, because it can quote data. */
export const asConnectError = (error: unknown): ConnectError => (error instanceof ConnectError ? error : new ConnectError('INTERNAL'));
