// The demo couple (see demo.ts) is recognised by its email domain. Kept in a
// file of its own so advent.ts and email code can ask without importing the
// seeding code.
export const DEMO_EMAIL_DOMAIN = "demo.together.invalid";

export function isDemoUser(user: { email?: string | null } | null | undefined): boolean {
  return !!user?.email?.endsWith(`@${DEMO_EMAIL_DOMAIN}`);
}
