import { z } from "zod";
import { getApiEnv } from "../../core/env";

/** This machine's names, as a URL's hostname spells them. */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

const phoneAccessSchema = z.object({
  hostname: z.string().min(1).nullable(),
  login: z.string().min(1).nullable(),
});

/** The desktop app's phone access, while it's on. */
let phoneAccess: { hostname: string; login: string } | undefined;

/**
 * Takes what the desktop app says about phone access. Only the process that
 * started this one can send it, and it can turn this on or off while chats and
 * transcriptions run, which restarting the server couldn't.
 */
export function receivePhoneAccess(message: unknown): void {
  const parsed = phoneAccessSchema.safeParse(message);
  if (!parsed.success) return;
  const { hostname, login } = parsed.data;
  phoneAccess = hostname && login ? { hostname, login } : undefined;
}

/** Answers a request, like a Hono app's own `fetch`. */
type Fetch = (request: Request, env?: object) => Response | Promise<Response>;

function isAllowedHostname(hostname: string): boolean {
  return (
    LOOPBACK_HOSTNAMES.has(hostname) ||
    getApiEnv().ALLOWED_HOSTS.includes(hostname)
  );
}

function forbidden(): Response {
  return Response.json({ message: "Forbidden" }, { status: 403 });
}

/**
 * Whether the request is the account that turned phone access on, asking under
 * the name it was turned on for. Tailscale replaces whatever login a request
 * claims with the real one, and sends none for traffic from outside the
 * tailnet. A page under any other name has no business here, the phone's own
 * localhost included, so an Origin has to be the app's.
 */
function isFromPhone(request: Request): boolean {
  if (!phoneAccess) return false;
  const { hostname, login } = phoneAccess;
  const origin = request.headers.get("origin");
  return (
    new URL(request.url).hostname === hostname &&
    request.headers.get("tailscale-user-login") === login &&
    (origin === null || origin === `https://${hostname}`)
  );
}

/**
 * The app as this machine gets it. A site can reach the API through DNS
 * rebinding: its own name, pointed at 127.0.0.1. The request still carries that
 * name as its Host, so anything not addressed to this machine is refused.
 *
 * Both this and `forPhone` wrap the app rather than being middleware in it, so
 * no path the router reads oddly gets past them.
 */
export function forThisMachine(app: { fetch: Fetch }): Fetch {
  return (request, env) =>
    isAllowedHostname(new URL(request.url).hostname)
      ? app.fetch(request, env)
      : forbidden();
}

/**
 * The app as the desktop app's phone access gets it, on a port of its own that
 * `tailscale serve` is pointed at. Which port a request came in on is what makes
 * it a phone's. Its Host can't: Tailscale passes on whatever the caller sent, so
 * someone else on the tailnet could say "localhost".
 */
export function forPhone(app: { fetch: Fetch }): Fetch {
  return (request, env) =>
    isFromPhone(request) ? app.fetch(request, env) : forbidden();
}

/**
 * Whether an Origin header is a page the app trusts: one served under an
 * allowed name. A page from this machine comes from a process here, which could
 * reach the API directly anyway, and a listed name is one the user chose; any
 * other origin is a site the browser happens to have open.
 */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const { hostname } = new URL(origin);
    return isAllowedHostname(hostname) || phoneAccess?.hostname === hostname;
  } catch {
    return false;
  }
}
