{ lib, buildNpmPackage, nodejs_24, makeWrapper, lsof }:
buildNpmPackage {
  pname = "dispatch-web";
  version = (builtins.fromJSON (builtins.readFile ../package.json)).version;
  nodejs = nodejs_24;
  nativeBuildInputs = [ makeWrapper ];
  src = lib.fileset.toSource {
    root = ../../..;
    fileset = lib.fileset.unions [
      ../../postgres/NOTICE ../../backend/AGENT-CHAT-LICENSE
      ../../../LICENSE ../../../package.json ../../../package-lock.json ../../../scripts ../../../skills
      ../../runner/AGENT-CHAT-LICENSE
      ../../runner/package.json ../../runner/tsconfig.json ../../runner/bin ../../runner/src ../../runner/native ../../runner/prompts
      ../../runner/nix/environments ../../runner/nix/runtime.nix
      ../../remote/package.json ../../remote/tsconfig.json ../../remote/src
      ../../postgres/package.json ../../postgres/tsconfig.json ../../postgres/src
      ../../backend/package.json ../../backend/tsconfig.json ../../backend/src
      ../../workers/package.json ../../workers/tsconfig.json ../../workers/src
      ../../slack/package.json ../../slack/tsconfig.json ../../slack/src
      ../../google-chat/package.json ../../google-chat/tsconfig.json ../../google-chat/src
      ../../teams/package.json ../../teams/tsconfig.json ../../teams/src
      ../../imsg/package.json ../../imsg/tsconfig.json ../../imsg/src
      ../../email/package.json ../../email/tsconfig.json ../../email/src
      ../../mcp/package.json ../../mcp/tsconfig.json ../../mcp/src
      ../../fleet/package.json ../../fleet/tsconfig.json ../../fleet/src
      ../../fleet/scripts
      ../../ci/package.json ../../ci/tsconfig.json ../../ci/src
      ../../workflow/package.json ../../workflow/tsconfig.json ../../workflow/src ../../workflow/scripts ../../workflow/workflows
      ../../eval
      ../../../apps/agents
      ../package.json ../tsconfig.json ../tsconfig.server.json ../vite.config.ts
      ../index.html ../src ../server ../preview.js ../openapi.yaml ../licenses ../LICENSE ../THIRD_PARTY.md
    ];
  };
  npmDepsHash = "sha256-es/4czPzRAEHe+xipkfKPw+KGnQCUrv0z8/5zApRLkw=";
  # The agents application starts Dispatch by its command name, as other applications do.
  preBuild = "patchShebangs packages/runner/bin";
  npmBuildScript = "build";
  doCheck = true;
  checkPhase = "npm run typecheck --workspaces --ignore-scripts";
  installPhase = ''
    runHook preInstall
    npm prune --omit=dev --ignore-scripts
    app="$out/lib/dispatch-web"
    mkdir -p "$app/packages" "$out/bin" "$out/share/dispatch-web"
    cp package.json LICENSE "$app/"
    cp -R node_modules "$app/"
    rm "$app/node_modules/@dispatch/eval" # installed by the agent release builder, not served by Web
    rm -r "$app/node_modules/@dispatch/"{agents,roles} # the agents application runs from a checkout
    for package in ci workflow runner remote postgres backend workers slack google-chat teams imsg email mcp fleet web; do
      mkdir -p "$app/packages/$package"
      cp packages/$package/package.json "$app/packages/$package/"
      cp -R packages/$package/dist "$app/packages/$package/"
      if test -d packages/$package/node_modules; then cp -R packages/$package/node_modules "$app/packages/$package/"; fi
    done
    cp -R packages/runner/{bin,native,prompts} "$app/packages/runner/"
    cp -R packages/runner/nix "$app/packages/runner/"
    cp -R packages/workflow/workflows "$app/packages/workflow/"
    cp packages/runner/AGENT-CHAT-LICENSE "$app/packages/runner/"
    cp packages/web/openapi.yaml packages/web/preview.js "$app/packages/web/"
    cp -R packages/web/licenses "$app/packages/web/"
    cp packages/web/LICENSE packages/web/THIRD_PARTY.md "$app/packages/web/"
    cp packages/web/THIRD_PARTY.md "$out/share/dispatch-web/THIRD_PARTY.md"
    cp LICENSE "$out/share/dispatch-web/LICENSE"
    cp packages/postgres/NOTICE "$out/share/dispatch-web/postgres-storage-NOTICE"
    cp packages/backend/AGENT-CHAT-LICENSE "$out/share/dispatch-web/AGENT-CHAT-LICENSE"
    cp -R packages/web/licenses "$out/share/dispatch-web/licenses"
    ln -s "$app/packages/web/dist/web" "$out/share/dispatch-web/client"
    makeWrapper ${nodejs_24}/bin/node "$out/bin/dispatch-web" --add-flags "$app/packages/web/dist/server/server/main.js" \
      --prefix PATH : ${lib.makeBinPath [ lsof ]}
    makeWrapper ${nodejs_24}/bin/node "$out/bin/dispatch-worker" --add-flags "$app/packages/workers/dist/main.js"
    makeWrapper ${nodejs_24}/bin/node "$out/bin/dispatch-mcp" --add-flags "$app/packages/mcp/dist/cli.js"
    makeWrapper ${nodejs_24}/bin/node "$out/bin/dispatch-bootstrap" --add-flags "$app/packages/web/dist/server/server/bootstrap.js"
    runHook postInstall
  '';
}
