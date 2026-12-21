import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { resetShadowAccessState, tightenShadow, writeShadowFile } from "../shadow.js";

assert.equal(process.platform, "win32");
const file = join(process.env.SPINE_SHADOW_DIR, "native-test.txt");
function checkAcl(path, inherited) {
  execFileSync("icacls.exe", [path, "/verify"], { stdio: "inherit" });
  const output = execFileSync("icacls.exe", [path], { encoding: "utf8" });
  assert.match(output, /\(F\)/);
  assert.equal(output.includes("(I)"), inherited);
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $item = Get-Item -LiteralPath $env:ACL_PROBE
    $acl = Get-Acl -LiteralPath $item.FullName
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $expected = @($user, 'S-1-5-18', 'S-1-5-32-544')
    $inherited = $env:ACL_INHERITED -eq 'true'
    if ([IO.DriveInfo]::new($item.PSDrive.Root).DriveFormat -ne 'NTFS' -or
        $acl.AreAccessRulesProtected -eq $inherited -or $rules.Count -ne 3) { exit 1 }
    foreach ($r in $rules) {
      if ($r.IsInherited -ne $inherited -or $r.AccessControlType -ne 'Allow' -or
          $r.FileSystemRights -ne 'FullControl' -or $r.IdentityReference.Value -notin $expected) { exit 1 }
      $expected = @($expected | Where-Object { $_ -ne $r.IdentityReference.Value })
    }
    if ($expected.Count -ne 0) { exit 1 }
  `], { env: { ...process.env, ACL_PROBE: path, ACL_INHERITED: String(inherited) }, stdio: "inherit" });
}
// New files inherit from a verified directory. A fresh reader protects old
// files individually before trusting them, including explicit legacy ACEs.
writeShadowFile(file, "ACL probe");
checkAcl(process.env.SPINE_SHADOW_DIR, false);
checkAcl(file, true);
resetShadowAccessState();
tightenShadow(process.env.SPINE_SHADOW_DIR, "dir");
tightenShadow(file, "file");
checkAcl(file, false);
console.log("NTFS icacls verified parent, inherited file and protected file");
