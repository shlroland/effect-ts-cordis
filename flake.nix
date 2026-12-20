{
  description = "Dev shell for effect-ts-cordis (create-effect-t-stack)";

  inputs = {
    # 26.05 still supports Intel Mac (x86_64-darwin); nixpkgs-unstable 26.11 dropped it.
    # Switch back to nixpkgs-unstable when this machine class is gone / support ends (EOL 2026).
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";
  };

  outputs = {nixpkgs, ...}: let
    bunTool = (builtins.fromJSON (builtins.readFile ./package.json)).packageManager;
    forAllSystems = function:
      nixpkgs.lib.genAttrs nixpkgs.lib.systems.flakeExposed (
        system: function nixpkgs.legacyPackages.${system}
      );
  in {
    formatter = forAllSystems (pkgs: pkgs.alejandra);

    # Bun: default runtime / package manager for this stack.
    # Node: Active LTS (nodejs_24 as of 2026-10) for tooling that expects Node.
    # pnpm/yarn: optional when using --package-manager beyond bun.
    devShells = forAllSystems (pkgs: {
      default = pkgs.mkShell {
        packages = with pkgs; [
          mise
          nodejs_24
          pnpm
          yarn
          git
        ];

        shellHook = ''
          mise install ${bunTool} || return 1
          export PATH="$(mise where ${bunTool})/bin:$PATH"
          echo "effect-ts-cordis flake shell"
          echo "  bun:  $(bun --version 2>/dev/null || echo missing)"
          echo "  node: $(node --version 2>/dev/null || echo missing)"
          echo "  Next: bun install --frozen-lockfile && bun run check"
        '';
      };
    });
  };
}
