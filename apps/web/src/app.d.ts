declare global {
  namespace App {
    interface Locals {
      /** Raw Set-Cookie lines from the API (sign-in action), appended to the response in hooks.server.ts. */
      setCookies?: string[];
    }
  }
}
export {};
