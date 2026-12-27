import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Writes a file atomically: a temporary file next to it, then a rename.
 * The temporary name is random and created with O_CREAT|O_EXCL ("wx"), so a file or symlink
 * planted under that name (e.g. by a container that mounts the stack folder) is never
 * followed or overwritten. The rename replaces `file` itself, never what a link points to.
 */
export function writeFileAtomic(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * True when `p`, with all symlinks followed, stays inside `dir`. A path that does not exist yet
 * is judged by its nearest existing parent, a dangling link by where it points.
 * Use it before reading or writing a path that a container could have replaced with a link.
 */
export function staysInside(dir, p, depth = 0) {
  const realDir = fs.realpathSync(dir);
  const inside = (real) => real === realDir || real.startsWith(realDir + path.sep);
  let st = null;
  try {
    st = fs.lstatSync(p);
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
  }
  if (st?.isSymbolicLink()) {
    if (depth > 20) return false; // a loop of links
    return staysInside(dir, path.resolve(path.dirname(p), fs.readlinkSync(p)), depth + 1);
  }
  if (st) return inside(fs.realpathSync(p));
  const parent = path.dirname(p);
  if (parent === p) return false;
  return staysInside(dir, parent, depth);
}
