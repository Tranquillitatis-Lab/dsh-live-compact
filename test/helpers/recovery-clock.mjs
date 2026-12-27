import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import { rawName } from "../../raw.js";

// Parallel tests can create siblings in tmpdir. Control only that directory’s
// clock; never replace identities, links, the Shadow root or its children.
export function recoveryClock(t, root, id, changes = 0) {
  const shared = fs.statSync(dirname(root), { bigint: true });
  const { openSync, statSync, lstatSync } = fs;
  const watch = { opens: 0, changes };
  const clock = original => (path, options) => {
    const entry = original(path, options);
    if (entry?.dev === shared.dev && entry.ino === shared.ino)
      entry.ctimeNs = shared.ctimeNs + BigInt(Math.min(watch.opens, watch.changes));
    return entry;
  };
  const stat = t.mock.method(fs, "statSync", clock(statSync));
  const lstat = t.mock.method(fs, "lstatSync", clock(lstatSync));
  const open = t.mock.method(fs, "openSync", (path, ...args) => {
    if (String(path).endsWith(rawName(id))) watch.opens++;
    return openSync(path, ...args);
  });
  syncBuiltinESMExports();
  watch.restore = () => {
    open.mock.restore();
    stat.mock.restore();
    lstat.mock.restore();
    syncBuiltinESMExports();
  };
  return watch;
}
