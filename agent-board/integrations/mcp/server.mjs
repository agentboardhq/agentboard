import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createAgentBoardServer } from './adapter.mjs'
import { caProblem } from './ca-check.mjs'
// A CA the env file promises and the container does not hold is refused here, at start, rather than
// left for the first request to fail as "fetch failed". Node only WARNS when NODE_EXTRA_CA_CERTS cannot be
// loaded and then runs on with the default roots, so every later call fails with an error that reads like
// a wrong token or a board that is down, and nothing says the trust configuration is what broke.
//
// The case this exists for is Docker's: a --volume whose host source does not exist is created as an
// empty DIRECTORY and mounted anyway, so a mistyped AGENTBOARD_CA_FILE produces a directory sitting
// exactly where the certificate should be. The same check refuses the plugin's own fallback -- an empty
// named volume at that path -- when the env file still names a CA, which is a configuration mismatch and
// not something to run through.
//
// A file that holds a PRIVATE key is refused too, and so is one whose certificate blocks do not parse:
// what counts as valid is decided in ca-check.mjs, where it is tested. Nothing is printed from the file,
// and the path printed is the container's own.
const extraCa = process.env.NODE_EXTRA_CA_CERTS
if (extraCa) {
  const problem = caProblem(extraCa)
  if (problem) {
    process.stderr.write(`agentboard adapter: NODE_EXTRA_CA_CERTS=${extraCa} ${problem}. ` +
      'For a board with a private CA, set AGENTBOARD_CA_FILE to the absolute host path of its public root ' +
      'certificate so it is mounted there. For a board with a publicly trusted certificate, remove ' +
      'NODE_EXTRA_CA_CERTS from the env file. TLS verification is never switched off instead.\n')
    process.exit(78) // EX_CONFIG: a configuration error, not a failure worth retrying
  }
}

await createAgentBoardServer().connect(new StdioServerTransport())
