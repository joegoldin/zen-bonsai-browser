{
  description = "Zen Bonsai, an unofficial fork of Zen Browser with native tree-style tabs, built from source";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-26.05";
    # Build inputs configure is strict about, where nixos-26.05 lags: cbindgen
    # below 0.29.4, and nss below the version Firefox bundles (configure wants
    # system nss >= security/nss/lib/nss/nss.h), and — on macOS — an Apple SDK
    # below 26.5. nixpkgs bumped apple-sdk_26 to 26.5 in a81408d1
    # (2026-05-17), after the 26.05 branch-off, and never backported it, so both
    # nixos-26.05 and nixpkgs-26.05-darwin are stuck at 26.4 for the life of
    # the release.
    nixpkgs-newer.url = "github:NixOS/nixpkgs/806ae6af4159c4e7d03558ad683530510072de9a";
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-newer,
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
        "x86_64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;

      # An overlay rather than extraNativeBuildInputs entries: buildMozillaMach
      # (and mach's own configure, which the lint app also runs) reach for
      # rust-cbindgen and nss_latest themselves, so they have to be replaced at
      # the pkgs level for configure to see the newer ones.
      #
      # nss_latest is built by the *pinned* nixpkgs from the newer pin's
      # expression, like apple-sdk_26 below, not taken wholesale. It is a
      # runtime library: nixpkgs-newer's build links libsoftokn3 against that
      # pin's sqlite, which needs a newer glibc than the one Zen runs on, so the
      # softoken fails to dlopen, NSS never initialises and every https load
      # fails with "doesn't know how to communicate with the server".
      # rust-cbindgen only runs at build time, so the newer pin's is fine.
      pkgsFor =
        system:
        import nixpkgs {
          inherit system;
          overlays = [
            (final: _prev: {
              inherit (nixpkgs-newer.legacyPackages.${system}) rust-cbindgen;
              nss_latest = final.callPackage (import "${nixpkgs-newer}/pkgs/development/libraries/nss/generic.nix"
                {
                  # Firefox 161 requires 3.133; keep building against the base sqlite.
                  version = "3.133";
                  hash = "sha256-WPKNBJvMhoiMbs75qNkzhni57LBEuDamEuQ20HYh75I=";
                  filename = "latest.nix";
                  versionRegex = "NSS_(\\d+)_(\\d+)(?:_(\\d+))?_RTM";
                }
              ) { };
            })
          ];
        };
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          # `self` is the fork tree itself — the thing the build patches into the
          # Firefox source — so building this flake builds whatever commit is
          # referenced (locally: the checkout; from dotfiles: the pinned rev).
          zen-bonsai-browser-unwrapped = pkgs.callPackage ./nix/package.nix {
            zen-src-tree = self;
            # Keep this scoped to Zen: overlaying Fontconfig would rebuild
            # the GTK/Pango dependency tree. 2.17.1 crashes in FcNameUnparse
            # on valid host font data; 2.18.3 passes the same full-font probe.
            fontconfig = pkgs.callPackage "${nixpkgs-newer}/pkgs/development/libraries/fontconfig" { };
            # The 26.5 SDK macOS needs, built by the *pinned* nixpkgs rather
            # than taken from nixpkgs-newer wholesale: apple-sdk's package.nix
            # and setup-hooks/ are byte-identical between the two pins, so
            # calling the newer file (which carries the newer
            # metadata/versions.json) against our own package set yields 26.5
            # without dragging a second nixpkgs' stdenv, libiconv and
            # compiler-rt into the closure.
            #
            # Deliberately passed here rather than added to the overlay above.
            # Much of the Darwin package set depends on apple-sdk_26 even
            # though the stdenv's own default SDK is 14.4, so overlaying it
            # rebuilds ~450 packages — cups, gnutls, unbound, sphinx and the
            # rest of Firefox's Darwin buildInputs — from source with no cache
            # hits. Scoped to this derivation (nix/package.nix forwards it into
            # buildMozillaMach's `.override`), only Zen itself rebuilds, and
            # its dependencies keep their cached 26.4-built outputs. That mix
            # is fine: the SDK version governs the headers and stubs each
            # package is compiled against, not a shared ABI.
            #
            # Never forced on Linux, where buildMozillaMach only reaches for
            # the SDK inside its own `isDarwin` branch.
            apple-sdk_26 = pkgs.callPackage "${nixpkgs-newer}/pkgs/by-name/ap/apple-sdk/package.nix" {
              darwinSdkMajorVersion = "26";
            };
          };
        in
        {
          inherit zen-bonsai-browser-unwrapped;
          # The pre-rename name, kept so existing consumers keep evaluating.
          zen-browser-unwrapped = zen-bonsai-browser-unwrapped;
          default = zen-bonsai-browser-unwrapped;
        }
        // pkgs.lib.optionalAttrs (system == "x86_64-linux") {
          windows-vm = import ./nix/windows-vm.nix { inherit pkgs; };
        }
      );

      # Hydra builds the Nix package, not the portable release artifacts.
      hydraJobs.browser = self.packages.x86_64-linux.zen-bonsai-browser-unwrapped;

      formatter = forAllSystems (system: nixpkgs.legacyPackages.${system}.nixfmt-rfc-style);

      apps.x86_64-linux.windows-vm = {
        type = "app";
        program = "${self.packages.x86_64-linux.windows-vm}/bin/zen-bonsai-windows-vm";
      };

      # `npm run lint` (`cd engine && ./mach lint zen`), packaged as a garnix CI
      # action, so it runs on the self-hosted runner on every push.
      # x86_64-linux only: it's the only builder garnix actions run on here,
      # and lint has no platform-specific behaviour anyway.
      #
      # This carries the build toolchain, not just the linters, because `mach
      # lint` runs the full `configure` on a tree that has never been built —
      # which is every run, since the runner starts fresh. configure checks for
      # the compilers, llvm-objdump, nasm, cbindgen and the pkg-config
      # libraries Firefox links against, and dies on the first one it cannot
      # find. devenv.nix carries the same set for the same reason, and this
      # list mirrors it.
      apps.x86_64-linux.lint =
        let
          pkgs = pkgsFor "x86_64-linux";
          # Native libraries Zen links against, for configure's pkg-config
          # checks. jemalloc is filtered out for the same reason devenv.nix
          # filters it from LD_LIBRARY_PATH: Firefox's copy exports malloc
          # under an `_rjem_` prefix, and any dynamically linked tool that
          # picks it up ahead of glibc's own dies on the missing symbol — `uv`,
          # which mach shells out to for its virtualenvs, is the one that
          # bites.
          isJemalloc = p: pkgs.lib.hasPrefix "jemalloc" (p.pname or p.name or "");
          engineInputs = builtins.filter (p: !(isJemalloc p)) pkgs.firefox-unwrapped.buildInputs;
          # closePropagation, because .pc files chain: pango.pc requires
          # harfbuzz.pc, which belongs to a dependency Firefox itself never
          # names. A nix shell would propagate these; a bare search path has to
          # walk the closure itself.
          engineInputsClosed = pkgs.lib.closePropagation engineInputs;
          pkgConfigPath = pkgs.lib.concatStringsSep ":" [
            (pkgs.lib.makeSearchPathOutput "dev" "lib/pkgconfig" engineInputsClosed)
            (pkgs.lib.makeSearchPathOutput "dev" "share/pkgconfig" engineInputsClosed)
          ];
          # mach downloads Mozilla's prebuilt clang-format out of the
          # clang-tidy toolchain archive: a foreign, non-Nix-patched C++
          # binary, so it needs libstdc++, zlib and the libxml2 it links.
          lintLibPath = pkgs.lib.makeLibraryPath [
            pkgs.stdenv.cc.cc.lib
            pkgs.zlib
            pkgs.libxml2
          ];
        in
        {
          type = "app";
          program = "${
            pkgs.writeShellApplication {
              name = "zen-lint";
              runtimeInputs = with pkgs; [
                git
                nodejs_22
                # zstandard: mach needs it to unpack the .tar.zst toolchain
                # archives `mach lint` fetches (clang-format), and there is no
                # interactive devenv shell around to have installed it.
                (python311.withPackages (ps: [ ps.zstandard ]))
                cargo
                rustc
                pkg-config
                gnumake
                unzip
                zstd
                # mozconfig forces CC=clang/CXX=clang++ and links with lld.
                clang
                lld
                # LLVM binutils: configure refuses to proceed without
                # llvm-objdump.
                llvmPackages.llvm
                # nasm assembles the bundled media codecs; configure checks it.
                nasm
                # The overlayed 0.29.4; configure refuses anything older.
                rust-cbindgen
                # mach prefers `uv` over pip for building its virtualenvs
                # (mach/site.py: use_uv() just checks shutil.which("uv")). The
                # runner starts from a fresh, minimal environment, so it has to
                # be supplied explicitly or mach silently falls back to the
                # slower plain-pip path.
                uv
                # mozlint's ruff and ruff-format linters shell out to a bare
                # `ruff`, which mach normally supplies from the virtualenv it
                # builds out of python/sites/lint.txt. That virtualenv does not
                # get populated on a runner starting from an empty $HOME, so
                # without this both linters die on FileNotFoundError. nixpkgs
                # is a patch release behind the lint.txt pin (0.15.14 against
                # 0.15.15); check here first if lint ever disagrees between CI
                # and a devenv run.
                ruff
                cacert
              ];
              text = ''
                # TLS trust root for npm/cargo/git's HTTPS fetches. Nix doesn't
                # wire this up by default outside an interactive shell.
                export SSL_CERT_FILE="${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
                export NIX_SSL_CERT_FILE="$SSL_CERT_FILE"
                export GIT_SSL_CAINFO="$SSL_CERT_FILE"
                export NODE_EXTRA_CA_CERTS="$SSL_CERT_FILE"
                export LD_LIBRARY_PATH="''${LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}${lintLibPath}"
                # configure discovers Firefox's native dependencies through
                # pkg-config; a bare script gets none of the search-path wiring
                # a nix shell would provide, so it is spelled out.
                export PKG_CONFIG_PATH="${pkgConfigPath}"
                # mozlint's cargo-audit setup `cargo install`s its pinned
                # version (newer than nixpkgs' is not accepted) and then
                # looks the binary up on PATH, which here holds only the
                # runtime inputs, so the install would never be found.
                export PATH="$HOME/.cargo/bin:$PATH"

                # configure locates libclang only through --with-libclang-path
                # or the clang binary's own -print-search-dirs, never an
                # environment variable (build/moz.configure/bindgen.configure),
                # and nix's clang wrapper does not carry libclang. The wasm
                # sysroot is opted out of the same way nixpkgs' Firefox build
                # opts out.
                MOZCONFIG="$(mktemp)"
                export MOZCONFIG
                {
                  echo "ac_add_options --with-libclang-path=${pkgs.llvmPackages.libclang.lib}/lib"
                  echo "ac_add_options --without-wasm-sandboxed-libraries"
                } > "$MOZCONFIG"

                # `surfer download` does a `git init && git commit` in the
                # fresh engine/ checkout (see surfer's commands/init.js), which
                # fails without a configured identity.
                git config --global user.name "garnix-lint-action"
                git config --global user.email "garnix-lint-action@localhost"

                npm ci
                npm run download
                npm run import
                (cd engine && ./mach lint zen)
              '';
            }
          }/bin/zen-lint";
        };
    };
}
