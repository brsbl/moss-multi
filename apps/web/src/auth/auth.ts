// better-auth, built per request because D1 bindings are per invocation (A§7, L§4.9).
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { bearer, deviceAuthorization } from 'better-auth/plugins';
import { tanstackStartCookies } from 'better-auth/tanstack-start';
import { ensureDefaultVault } from '../api/vaults.ts';
import { createDb } from '../db/client.ts';
import { authSchema } from '../db/schema.ts';
import type { AppEnv } from '../env.ts';
import { signUpAllowed } from './allowlist.ts';
import { configProblem, configuredSocialProviders, isLoopbackUrl, minPasswordLength } from './config.ts';
import { FRAME_COOKIES } from './frame.ts';

export const CLI_CLIENT_ID = 'moss-multi-cli';

// better-auth limits only when NODE_ENV=production and counts per isolate by default, so the limits are
// explicit and stored in D1. Only the loopback test-hook stack raises them; config.ts keeps hooks off staging.
export const SIGN_IN_LIMIT = { window: 60, max: 10 };
export const SIGN_UP_LIMIT = { window: 60, max: 10 };
/** Sign-ups from one client address (an IPv6 /64 as one) per day, counted in D1 before better-auth. */
export const SIGN_UP_ADDRESS_DAILY = { window: 24 * 60 * 60, max: 30 };
/** Closed sign-up windows each sign-up deletes, at most, so pruning stays a bounded indexed delete. */
export const SIGN_UP_PRUNE_BATCH = 100;
/** Device-code requests per address (each writes a row). The CLI asks once per login and then polls the token path. */
export const DEVICE_CODE_LIMIT = { window: 60, max: 10 };
const HOOK_STACK_LIMIT = { window: 60, max: 10_000 };
/** better-auth routes that delete sessions behind the PrincipalDO's back, leaving their sockets open; turned off. */
export const SESSION_REVOKING_PATHS = ['/revoke-session', '/revoke-sessions', '/revoke-other-sessions', '/change-password'] as const;

export type AuthEnv = Pick<
  AppEnv,
  | 'DB' | 'BETTER_AUTH_SECRET' | 'BETTER_AUTH_URL' | 'MOSS_TEST_HOOKS' | 'MOSS_SIGN_UP' | 'MOSS_ALLOWED_EMAILS'
  | 'MOSS_FRAME_ANCESTORS' | 'GITHUB_CLIENT_ID' | 'GITHUB_CLIENT_SECRET' | 'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET'
>;

/** `framed`: the request's session lives in the frame's own partitioned cookie (frame.ts, framedSession). */
export function createAuth(env: AuthEnv, framed = false) {
  const problem = configProblem(env);
  if (problem) throw new Error(`refusing to build auth: ${problem}`);
  const loopback = isLoopbackUrl(env.BETTER_AUTH_URL);
  const hookStack = loopback && env.MOSS_TEST_HOOKS === '1';
  const db = createDb(env.DB);

  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    database: drizzleAdapter(db, { provider: 'sqlite', schema: authSchema }),
    session: { cookieCache: { enabled: false } },
    // Sign-out is the one way a session ends (route.ts ends its sockets first, A§7). These delete sessions without
    // ending them, and no surface calls them.
    disabledPaths: [...SESSION_REVOKING_PATHS],
    emailAndPassword: {
      enabled: true,
      minPasswordLength: minPasswordLength(env.BETTER_AUTH_URL),
      requireEmailVerification: false, // no email provider is configured (P:People)
    },
    socialProviders: configuredSocialProviders(env),
    rateLimit: {
      enabled: true,
      storage: 'database',
      customRules: {
        '/sign-in/*': hookStack ? HOOK_STACK_LIMIT : SIGN_IN_LIMIT,
        '/sign-up/*': hookStack ? HOOK_STACK_LIMIT : SIGN_UP_LIMIT,
        '/device/code': hookStack ? HOOK_STACK_LIMIT : DEVICE_CODE_LIMIT,
      },
    },
    advanced: {
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
      // Explicit, because better-auth turns both checks off when NODE_ENV=test.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      ...(framed ? FRAME_COOKIES : {}),
    },
    telemetry: { enabled: false },
    databaseHooks: {
      user: {
        create: {
          // The pilot's allowlist (T8.P1) for every path that creates a user, OAuth included; route.ts refuses
          // email sign-up with a clear message first.
          before: async (user) => (signUpAllowed(env, user.email) ? undefined : false),
          // The account already exists here; a failure is logged and healed by the next ensureDefaultVault caller.
          after: async (created) => {
            try {
              await ensureDefaultVault(db, created.id);
            } catch (error) {
              console.error('Home vault on sign-up failed', error);
            }
          },
        },
      },
    },
    plugins: [
      deviceAuthorization({
        expiresIn: '15m',
        interval: '5s',
        verificationUri: '/device',
        validateClient: (clientId) => clientId === CLI_CLIENT_ID,
      }),
      bearer(),
      tanstackStartCookies(), // must stay last
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
