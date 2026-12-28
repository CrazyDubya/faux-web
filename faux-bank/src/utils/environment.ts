/**
 * Conveniences that would be holes in a deployed bank, such as registering an
 * agent without credentials, are on only where the environment says it is
 * development. Anything else, a missing or misspelt setting included, is closed.
 */
export function isDevelopment(env: { ENVIRONMENT?: string } | undefined): boolean {
  return env?.ENVIRONMENT === 'development';
}
