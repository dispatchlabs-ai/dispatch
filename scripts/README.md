# Reusable npm package release

This procedure prepares and publishes reusable packages. Follow
[repository guidance](../AGENTS.md) for task scope and completing needed upgrades.
Root, Eval and [Agents](../apps/agents/README.md) remain application packages excluded from npm publication.
The public library set is Runner, Remote, Postgres, Backend, Workers, Slack,
Google Chat, Teams, Messages, Email and Fleet. Web ships as an installable browser client and MCP as an optional conversation connector. Install only the
packages your application uses. Backend's central storage peers and Fleet's Slack
peer are optional; explicit subpath imports activate those integrations.

The [v0.86.0 release](https://github.com/dispatchlabs-ai/dispatch/releases/tag/v0.86.0)
provides the eleven library archives, Web client and MCP connector archives with their source manifest and SHA-256 checksums.
Packed GitHub release archives rewrite internal `@dispatch/*` dependencies to matching release archive URLs so npm can resolve transitive dependencies directly. Graph edges in the source workspace stay at the lockstep version. Install matching library archives
together; npm publication remains separate. Future breaking 0.x changes require
a new minor release.

Node 24.22.1 and the repository Nix shell are the supported preparation environment.
All packages remain lockstep at the source version until release preparation.
No registry publication is claimed by this source change. Registry ownership of
`@dispatch`, login/2FA and package-name/version availability must be checked by the
release operator; metadata does not grant access. Never republish a used version.

## Prepare and qualify

1. Follow [CONTRIBUTING](../CONTRIBUTING.md), prepare the lockstep version
   with `npm run release -- VERSION`, commit it, then check/build from a clean tree.
2. In `nix develop`, run `npm ci`, `npm run check`, measured dependency-hash builds
   and the affected release artifacts.
3. `npm run pack:packages -- --out /tmp/dispatch-packages-RELEASE` builds the public
   workspaces in dependency order, checks exact public internal dependencies and
   shipped export/type/bin files, then writes tarballs and `manifest.json` with
   source identity, SHA-256 and npm SHA-512 integrity. The directory must be new.
   Use a **clean** source for a release; `source.dirty: true` is development evidence
   only. Failures leave incomplete output for inspection, not publication.
4. Inspect the actual tar contents, notices, metadata, declarations and files for
   privacy and licensing. Compare `sha256sum *.tgz` with the manifest. Install selected
   packages together in a fresh ESM directory **outside** this checkout. For
   library-only checks, local archive paths work. For Web checks, npm tracks the
   source URL as well as package name and version. Install Web, Runner and Backend
   from their matching GitHub URLs. Supplying local archive paths for those same
   packages can make `npm ls` report invalid dependency sources even with identical
   bytes. Before publication, use an isolated npm cache containing the reviewed
   assets at their intended release URLs. After publication, repeat the URL
   install with an empty cache and verify the lockfile integrity against the
   release manifest. Web-only and MCP-only installs must resolve their transitive archives.

   ```sh
   npm init -y --init-type=module
   npm install --save-dev typescript@6.0.3 @types/node@24.19.1
   ```

   Type-build real imports with NodeNext/strict, `lib: ["ES2024", "DOM",
   "DOM.Iterable"]` and `skipLibCheck: false`. Pi Chord declarations need ES2024
   Promise types. Check the installed upstream declarations before and after
   adding the optional MCP peer (`@modelcontextprotocol/sdk` 1.32.2) as
   a consumer dev dependency. This is not a Dispatch runtime requirement. Record
   the audit both before and after installing this optional upstream peer.
   Also install Runner + Backend without central peers, and Fleet without Slack,
   in separate external directories to verify optional features stay optional.
   Resolve the documented public subpaths and use the non-mutating bin usage commands.
   Check `npm ls` and `npm audit --omit=dev`, recording unresolved advisories
   honestly. Do not patch package manifests or rely on workspace symlinks.
5. Run `node scripts/check-agents.mjs /tmp/dispatch-packages-RELEASE`. It copies the
   [agents application](../apps/agents/README.md) out of this checkout, installs it
   from the archives and runs its whole coding workflow with scripted models.
6. [Check downstream compatibility](#downstream-compatibility) on every release,
   including patches.

### Downstream compatibility

Before publication, check shared consumers that restrict supported releases or
read Dispatch storage directly. The [AWS cloud-web reader](https://github.com/dispatchlabs-ai/terraform-aws-dispatch/tree/main/modules/cloud-web)
checks exact versions at image build and startup. In a fresh external application
install the candidate Web, Runner, Postgres and Backend archives together as
described above. Set `AWS_MODULE` to the absolute path of a freshly fetched
`terraform-aws-dispatch` main checkout. From the application directory run

```sh
npm ls --depth=0 @dispatch/web @dispatch/runner @dispatch/postgres @dispatch/backend
node --input-type=module -e '(await import(process.argv[1])).checkReaderVersions()' \
  "$AWS_MODULE/modules/cloud-web/image/versions.mjs"
```

Confirm all four versions match the candidate. If rejected, review the Web
entry point and storage changes with the reader. Add support and mixed-version
coverage in the module repository, then repeat the check against its main
branch. A compatibility branch covers only consumers pinned to that revision.

Once the archives are available at their release URLs, follow the module's
[image build instructions](https://github.com/dispatchlabs-ai/terraform-aws-dispatch/tree/main/modules/cloud-web#build-an-agent-release)
with synthetic definitions. Verify startup against an isolated, read-only
PostgreSQL store. Record the module commit and results or flag the unsupported
release explicitly. Consumer pin changes and deployments belong to each application.

## Publish

The preparation command deliberately never invokes `npm publish`. After independent
review, publish from the **retained, reviewed** artifact directory (do not rebuild
different bytes):

```sh
npm whoami --registry=https://registry.npmjs.org/
# Verify org/scope authority and absent versions with npm view before proceeding.
# Dry-run each reviewed archive first, then inspect npm's package file list.
node --input-type=module -e '
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
if (manifest.source.dirty) throw new Error("Release source must be clean");
for (const pkg of manifest.packages) {
  execFileSync("npm", ["publish", pkg.tarball, "--access", "public", "--ignore-scripts", "--registry=https://registry.npmjs.org/", "--dry-run"], {stdio:"inherit"});
}
'
```

For actual publication remove **only** `"--dry-run"` from the reviewed
command, retaining manifest order. This is a manual authenticated release, not
Pi's CI provenance/OIDC flow; do not claim npm provenance without its supported
trusted environment. No GitHub Actions or persistent credential setup is added.

Before each actual publish verify the tarball integrity against the retained
manifest and that `npm view NAME@VERSION` reports an absent version, not an auth or
network error. If resuming a partial release, compare published
`npm view NAME@VERSION dist.integrity` against that manifest entry before skipping
it; a mismatch is a stop, not permission to replace bytes. Record each npm receipt.
Afterward, verify every registry `dist.integrity`, install the versioned registry
packages in another external consumer and repeat import/type checks without local
tarballs. Publish immutable source tags/assets through the release procedure.
This does not deploy or change an installed application.

## Pi reference and deliberate differences

Rechecked December 23, 2026 against released Pi 1.11.0
(`968e93846beaa5c881d32ed95dd8b7be072e323f`): Durable exports/types/files and exact
dependencies, `scripts/publish.mjs`, `scripts/check-package-install.mjs` and
release guidance. Runtime pins use that released version.
Dispatch uses a small artifact preparer and the manual npm commands above instead
of Pi's larger release framework, tests or provenance automation. Exact internal
versions, emitted types, dependency order, reviewed tarball bytes and independent
consumer installation are retained. Version preparation remains `release.ts`.
