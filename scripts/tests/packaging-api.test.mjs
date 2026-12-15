// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";
import ts from "typescript";
import {
  patchAppVersion,
  patchSurferPackaging,
  patchSurferWindowsPaths,
} from "../patch-surfer-package.mjs";

const require = createRequire(import.meta.url);
const packagePath =
  require.resolve("@zen-browser/surfer/dist/commands/package.js");
const source = readFileSync(packagePath, "utf8");
const parsed = ts.createSourceFile(
  packagePath,
  source,
  ts.ScriptTarget.Latest,
  true,
);
const declaration = parsed.statements.find(
  (node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === "createMarFile",
);
assert.ok(
  declaration,
  "Surfer must expose its MAR packaging function for the contract check",
);

test("the compatibility patch is idempotent on the installed dependency", () => {
  assert.equal(patchSurferPackaging(source), source);
});

test("only the internal Surfer version is mapped, exactly once", () => {
  const build = readFileSync(
    require.resolve("@zen-browser/surfer/dist/commands/build.js"),
    "utf8",
  );
  const patch = (text) =>
    patchAppVersion(text, "'browser/config/version.txt'), ", ");");
  assert.equal(patch(build), build);
  assert.match(build, /version_display\.txt'\), version\);/);
  assert.throws(() => patch(""), /Expected one/);
  assert.throws(() => patch(build + build), /Expected one/);
});

test("an unfamiliar packaging caller fails closed", () => {
  assert.throws(
    () =>
      patchSurferPackaging(
        source.replace("make_full_update.sh", "different-update-tool.sh"),
      ),
    /Expected one Surfer full-MAR invocation/,
  );
});

test("the shim changes only the archive and application arguments", () => {
  const legacy = `// keep before\nasync function createMarFile() {
    await (0, utils_1.configDispatch)("./tools/update-packaging/make_full_update.sh", {
      args: [(0, utils_1.windowsPathToUnix)(constants_1.DIST_DIR), (0, utils_1.windowsPathToUnix)(binary),],
      env: { KEEP: true }
    });
  }\n// keep after\n`;
  const patched = patchSurferPackaging(legacy);
  assert.equal(
    patched,
    legacy
      .replace(
        "(0, utils_1.windowsPathToUnix)(constants_1.DIST_DIR)",
        "(0,utils_1.windowsPathToUnix)(marPath)",
      )
      .replace("(binary),]", "(binary), __1.config.binaryName,]"),
  );
  assert.equal(patchSurferPackaging(patched), patched);
});

for (const platform of ["linux", "win32"]) {
  test(`${platform} packaging passes the Firefox 160 archive/directory/appname contract`, async () => {
    let dispatched;
    const paths = platform === "win32" ? path.win32 : path;
    const dist =
      platform === "win32"
        ? String.raw`D:\bonsai\output with spaces`
        : path.resolve("artifacts/packaging-contract/dist");
    const objects =
      platform === "win32"
        ? String.raw`D:\bonsai\engine\objects`
        : path.resolve("artifacts/packaging-contract/objects");
    const context = vm.createContext({
      require,
      process: {
        platform,
        surferPlatform: platform,
        env: {},
        cwd: process.cwd,
      },
      node_path_1: paths,
      constants_1: { DIST_DIR: dist, OBJ_DIR: objects, ENGINE_DIR: "engine" },
      __1: { config: { binaryName: "zen" } },
      log_1: { log: { info() {}, debug() {} } },
      utils_1: {
        windowsPathToUnix: () => {
          throw new Error(
            "MAR shell paths must not use the drive-stripping native converter",
          );
        },
        configDispatch: async (script, options) => {
          dispatched = { script, options };
        },
      },
    });
    vm.runInContext(
      `${declaration.getText(parsed)}; globalThis.createMarFile = createMarFile;`,
      context,
    );
    const result = await context.createMarFile("1.25t-bonsai.1", "release", {});
    const archive = paths.join(dist, "output.mar");
    const shellPath = (value) =>
      platform === "win32"
        ? value.replace(/\\/g, "/").replace(/^D:/, "/d")
        : value;
    assert.equal(result, archive);
    assert.equal(
      dispatched.script,
      "./tools/update-packaging/make_full_update.sh",
    );
    assert.deepEqual(Array.from(dispatched.options.args), [
      shellPath(archive),
      shellPath(paths.join(objects, "dist", "zen")),
      "zen",
    ]);
    assert.equal(dispatched.options.env.MAR_CHANNEL_ID, "release");
    assert.equal(dispatched.options.env.MOZ_PRODUCT_VERSION, "1.25t-bonsai.1");
    await context.createMarFile("1.26b-bonsai.2", "release", {});
    assert.equal(
      dispatched.options.env.MOZ_PRODUCT_VERSION,
      "1.26.0b-bonsai.2",
    );
  });
}

const pathHelper = declaration.body.statements
  .flatMap((node) =>
    ts.isVariableStatement(node)
      ? Array.from(node.declarationList.declarations)
      : [],
  )
  .find((node) => node.name.getText(parsed) === "bonsaiMarPath");
assert.ok(pathHelper);
for (const signing of [false, true]) {
  test(`the real MAR path converter preserves drives (signing=${signing})`, () => {
    const context = vm.createContext({
      process: {
        platform: "win32",
        env: signing ? { SURFER_SIGNING_MODE: "1" } : {},
      },
    });
    vm.runInContext(
      `globalThis.convert = ${pathHelper.initializer.getText(parsed)}`,
      context,
    );
    assert.equal(
      context.convert(String.raw`D:\bonsai\engine\dist\zen`),
      "/d/bonsai/engine/dist/zen",
    );
    assert.equal(
      context.convert(String.raw`C:\Program Files\MozillaBuild\mar.exe`),
      "/c/Program Files/MozillaBuild/mar.exe",
    );
    assert.equal(
      context.convert("E:/output with spaces/output.mar"),
      "/e/output with spaces/output.mar",
    );
  });
}

test("Windows MAR path compatibility is idempotent and fails closed", () => {
  assert.equal(patchSurferWindowsPaths(source), source);
  assert.throws(
    () =>
      patchSurferWindowsPaths(
        source.replace("bonsaiMarPath(binary)", "unknownPath(binary)"),
      ),
    /Unrecognized Surfer MAR path calls/,
  );
});

test(
  "MozillaBuild resolves the actual source and toolchain drive paths",
  { skip: process.platform !== "win32" },
  () => {
    assert.ok(
      process.env.MOZILLABUILD,
      "Windows packaging tests require MozillaBuild",
    );
    const convert = vm.runInNewContext(
      `(${pathHelper.initializer.getText(parsed)})`,
      { process },
    );
    execFileSync(
      path.win32.join(
        process.env.MOZILLABUILD,
        "msys2",
        "usr",
        "bin",
        "bash.exe",
      ),
      [
        "-c",
        'test -d "$1" && test -d "$2"',
        "mar-path-preflight",
        convert(process.cwd()),
        convert(process.env.MOZILLABUILD),
      ],
      { stdio: "pipe" },
    );
  },
);

test("Debian packages select genuine ALSA rather than the incomplete OSS provider", () => {
  const workflow = readFileSync(
    new URL("../../.github/workflows/fork-linux-release.yml", import.meta.url),
    "utf8",
  );
  assert.ok(
    workflow.includes(
      '--depends "libasound2t64 (>= 1.0.16) | libasound2 (>= 1.0.16)"',
    ),
  );
});

for (const [platform, file, binary] of [
  [
    "Linux",
    "../../.github/workflows/fork-linux-release.yml",
    "${objects[0]}/dist/zen/zen",
  ],
  ["Windows", "../ci/windows-build.sh", "$objdir/dist/zen/zen.exe"],
]) {
  test(`${platform} validates the packaged identity and exports its metadata`, () => {
    const build = readFileSync(new URL(file, import.meta.url), "utf8");
    const packageStep = build.indexOf("npm run package");
    const identityCheck = `python3 scripts/check_build_identity.py "${binary}"`;
    assert.ok(packageStep >= 0);
    assert.ok(
      build.indexOf(identityCheck, packageStep) > packageStep,
      "Identity must be checked in the same dist/zen tree used to create the MAR, not unpacked dist/bin",
    );
    for (const ini of ["application.ini", "platform.ini"]) {
      assert.ok(
        build.includes(`cp "$objdir/dist/zen/${ini}"`),
        `The update must carry the verified package's ${ini}`,
      );
    }
  });
}

test("native Windows packaging reuses the full installer produced by Surfer", () => {
  const build = readFileSync(
    new URL("../ci/windows-build.sh", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(build, /\.\/mach build installer\b/);
  assert.match(build, /^npm run package$/m);
  assert.ok(build.includes("-name '*.installer.exe'"));
  assert.ok(build.includes("${#installers[@]} != 1"));
  assert.ok(
    build.includes(
      'cp "${installers[0]}" artifacts/windows-release/zen.windows-x86_64.installer.exe',
    ),
  );
});
