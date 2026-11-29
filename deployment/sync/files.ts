import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync, constants, fstatSync, fsyncSync, openSync, readSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";

export class SyncError extends Error {}

// The sync image runs on Linux. Use the same advisory directory lock as the
// Python implementation, including when old and new sync images run together.
const libc = dlopen("libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});

export class Directory {
  readonly fd: number;
  readonly path: string;

  constructor(path: string) {
    this.fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    // All subsequent file operations stay relative to this directory even if
    // another process renames it or replaces the original path with a symlink.
    this.path = `/proc/self/fd/${this.fd}`;
  }

  close() { closeSync(this.fd); }

  lock() {
    if (libc.symbols.flock(this.fd, 2 | 4) !== 0) {
      throw new SyncError("Could not acquire the destination lock. Close other sync writers and retry.");
    }
  }

  entry(name: string) {
    if (!name || name === "." || name === ".." || /[/\\\0]/u.test(name)) {
      throw new SyncError("Invalid filename in the mounted directory.");
    }
    return this.path + "/" + name;
  }

  read(name: string, limit: number): Buffer | null {
    let fd: number;
    try {
      fd = openSync(this.entry(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > limit) {
        throw new SyncError("Expected a bounded regular file with one link.");
      }
      const data = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < data.length) {
        const n = readSync(fd, data, offset, data.length - offset, null);
        if (n === 0) break;
        offset += n;
      }
      if (offset !== data.length || readSync(fd, Buffer.alloc(1), 0, 1, null)) {
        throw new SyncError("File changed while reading. Close the client and retry.");
      }
      return data;
    } finally {
      closeSync(fd);
    }
  }
}

export interface Change { name: string; before: Buffer | null; after: Buffer; limit: number }

function equal(a: Buffer | null, b: Buffer | null) {
  return a === b || (a !== null && b !== null && a.equals(b));
}

export function publish(dir: Directory, changes: Change[], verify?: () => void) {
  const temporary = new Set<string>();
  const published: Change[] = [];
  function stage(data: Buffer) {
    const file = dir.entry(`.opencodex-sync-${randomUUID()}.tmp`);
    const fd = openSync(file, "wx", 0o600);
    temporary.add(file);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return file;
  }
  function check() {
    verify?.();
    for (const change of changes) {
      const expected = published.includes(change) ? change.after : change.before;
      if (!equal(dir.read(change.name, change.limit), expected)) {
        throw new SyncError("Destination changed during sync. Close the client and retry.");
      }
    }
  }
  try {
    const staged = changes.map(change => {
      if (change.after.length > change.limit) throw new SyncError("Merged file exceeds the sync size limit.");
      const backupName = `.opencodex-sync-${change.name}.bak`;
      dir.read(backupName, change.limit);
      return { change, candidate: stage(change.after), backupName,
        backup: change.before === null ? null : stage(change.before) };
    });
    for (const { backup, backupName } of staged) {
      check();
      if (backup !== null) renameSync(backup, dir.entry(backupName));
    }
    for (const { change, candidate } of staged) {
      check();
      renameSync(candidate, dir.entry(change.name));
      published.push(change);
    }
    check();
  } catch (error) {
    // Undo our writes only while their content still matches. This operates
    // through the pinned directory even after the library has been moved.
    for (const change of published.reverse()) {
      if (!equal(dir.read(change.name, change.limit), change.after)) continue;
      if (change.before === null) unlinkSync(dir.entry(change.name));
      else renameSync(stage(change.before), dir.entry(change.name));
    }
    throw error;
  } finally {
    for (const file of temporary) {
      try { unlinkSync(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
}
