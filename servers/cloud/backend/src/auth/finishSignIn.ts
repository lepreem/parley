import * as workos from "./workos";

/** The code was turned down: spent, expired, or another sign-in's. */
export class SignInRefused extends Error {
  constructor(options: { cause: unknown }) {
    super("The sign-in code was refused", options);
    this.name = "SignInRefused";
  }
}

/**
 * Trades a sign-in's code for its session. Throws SignInRefused when the code
 * is no good, as opposed to WorkOS failing to answer.
 */
export async function finishSignIn(code: string, codeVerifier: string) {
  try {
    return await workos.finishSignIn(code, codeVerifier);
  } catch (error) {
    throw workos.isRefusal(error) ? new SignInRefused({ cause: error }) : error;
  }
}
