/** Explain a failed `rc machines connect` on the other computer. */
export function connectFailure(name: string, output: string): string {
  if (/unrecognized subcommand/i.test(output))
    return `RustCode on ${name} is too old to connect back. Update it there, then try again.`;
  if (/(?:rc: (?:command )?not found|command not found: rc|(?:term )?'rc' is not recognized)/i.test(output))
    return `${name} could not find rc in its noninteractive PATH. Update RustCode there, or add rc's directory to the server's PATH and restart the server.`;
  if (/operating system credential store|keychain|secret service/i.test(output))
    return `${name} could not open its credential store. Unlock it, or set RUSTCODE_MACHINE_TOKEN_STORE=file in the server's environment and restart the server to use owner-only token storage.`;
  if (/could not reach/i.test(output))
    return `${name} could not connect back. Check the network and that this computer's RustCode port is reachable.`;
  if (/pairing refused/i.test(output)) return `${name} could not connect back (pairing refused).`;
  return `${name} could not connect back to this computer. Try again under Machine settings › Access.`;
}
