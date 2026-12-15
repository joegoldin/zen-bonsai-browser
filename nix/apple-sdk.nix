{
  apple-sdk_27,
  callPackage,
  lib,
  path,
  substitute,
}:
# Firefox 162 requires macOS SDK 27.2. Drop the fallback once 26.11 ships it.
if lib.versionAtLeast apple-sdk_27.version "27.2" then
  apple-sdk_27
else
  let
    sdk = path + "/pkgs/by-name/ap/apple-sdk";
    fetchSDK = callPackage (sdk + "/common/fetch-sdk.nix") { };
    version = "27.3";
  in
  apple-sdk_27.overrideAttrs (old: {
    inherit version;
    src = fetchSDK {
      inherit version;
      urls = [
        "https://swcdn.apple.com/content/downloads/08/36/142-28105-A_F0FG4R1Z8A/izhlhjech0hbdntjjczgxtbxekul3hbw4l/CLTools_macOSNMOS_SDK.pkg"
      ];
      hash = "sha256-QR/tpY4+ARpC+v3IA5UTrZlUIb3hI6yLjwTNSm18S5A=";
    };
    # nixpkgs embeds the metadata version before overrideAttrs runs.
    installPhase = lib.replaceStrings [ old.version ] [ version ] old.installPhase;
    postInstall = old.postInstall + ''
      substituteInPlace "$platformPath/Info.plist" --replace-fail '<string>${old.version}</string>' '<string>${version}</string>'
    '';
    setupHooks = [
      (sdk + "/setup-hooks/role.bash")
      (substitute {
        src = sdk + "/setup-hooks/sdk-hook.sh";
        substitutions = [
          "--subst-var-by"
          "sdkVersion"
          (lib.escapeShellArgs (lib.splitVersion version))
        ];
      })
    ];
  })
