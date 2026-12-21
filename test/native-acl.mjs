import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { writeShadowFile } from "../shadow.js";

assert.equal(process.platform, "win32");
const file = join(process.env.SPINE_SHADOW_DIR, "native-test.txt");
writeShadowFile(file, "ACL probe");
execFileSync("icacls.exe", [file, "/verify"], { stdio: "inherit" });
const output = execFileSync("icacls.exe", [file], { encoding: "utf8" });
assert.match(output, /\(F\)/);
assert.doesNotMatch(output, /\(I\)/);
execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
  $item = Get-Item -LiteralPath $env:ACL_PROBE -ErrorAction Stop
  $acl = Get-Acl -LiteralPath $item.FullName -ErrorAction Stop
  if ([IO.DriveInfo]::new($item.PSDrive.Root).DriveFormat -ne 'NTFS' -or
      !$acl.AreAccessRulesProtected -or $acl.Access.Count -ne 3) { exit 1 }
`], { env: { ...process.env, ACL_PROBE: file }, stdio: "inherit" });
