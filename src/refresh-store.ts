import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

// Binary v1 envelope: random 96-bit nonce, 128-bit tag, encrypted refresh token.
// The grant identity is authenticated but never written to disk.
export class RefreshStore {
  private readonly path: string;
  private readonly key: Buffer;
  private readonly context: Buffer;

  constructor(
    path: string,
    encoded: string,
    identity: string[],
    private readonly secrets: Set<string>,
  ) {
    this.path = resolve(path);
    this.key = Buffer.from(encoded, "base64");
    if (this.key.length !== 32 || this.key.toString("base64") !== encoded)
      throw Error("Expected a base64-encoded 32-byte store key");
    this.context = Buffer.from(
      JSON.stringify(["mcp-receipt/refresh/v1", ...identity]),
    );
  }

  private validateDirectory() {
    const dir = lstatSync(dirname(this.path));
    if (!dir.isDirectory() || dir.uid !== process.getuid!() || dir.mode & 0o077)
      throw Error("Unsafe refresh store directory");
    return dir;
  }

  private read(path: string): string | undefined {
    try {
      const dir = this.validateDirectory();
      let fd: number;
      try {
        fd = openSync(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      try {
        const file = fstatSync(fd);
        if (
          !file.isFile() ||
          file.uid !== dir.uid ||
          file.nlink !== 1 ||
          file.mode & 0o077 ||
          file.size <= 28 ||
          file.size > 65564
        )
          throw Error();
        const bytes = readFileSync(fd);
        const cipher = createDecipheriv(
          "aes-256-gcm",
          this.key,
          bytes.subarray(0, 12),
          { authTagLength: 16 },
        );
        cipher.setAAD(this.context);
        cipher.setAuthTag(bytes.subarray(12, 28));
        const token = Buffer.concat([
          cipher.update(bytes.subarray(28)),
          cipher.final(),
        ]).toString();
        this.secrets.add(token);
        return token;
      } finally {
        closeSync(fd);
      }
    } catch {
      throw Error(
        "Cannot open refresh store. Check permissions, key and OAuth configuration.",
      );
    }
  }

  private syncDirectory() {
    const fd = openSync(dirname(this.path), "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  // Publish a populated directory atomically. A nonempty lock cannot be
  // replaced by rename. A unique filename prevents two reclaimers from
  // accidentally unlinking a new owner's marker.
  private acquire() {
    this.validateDirectory();
    const lock = this.path + ".lock";
    const owner = process.pid + "-" + randomBytes(16).toString("hex");
    const candidate = lock + "." + owner;

    const existing = lstatSync(lock, { throwIfNoEntry: false });
    if (existing) {
      if (
        !existing.isDirectory() ||
        existing.uid !== process.getuid!() ||
        existing.mode & 0o077
      )
        throw Error("Unsafe refresh store lock");
      const entries = readdirSync(lock);
      const match =
        entries.length === 1 &&
        /^([1-9][0-9]{0,9})-[a-f0-9]{32}$/.exec(entries[0]);
      if (!match) throw Error("Unrecognized refresh store lock");
      let dead = false;
      try {
        process.kill(Number(match[1]), 0);
      } catch (error) {
        dead = (error as NodeJS.ErrnoException).code === "ESRCH";
      }
      if (!dead) throw Error("Refresh store busy");
      unlinkSync(lock + "/" + entries[0]);
      rmdirSync(lock);
    }
    mkdirSync(candidate, { mode: 0o700 });
    try {
      writeFileSync(candidate + "/" + owner, "", { flag: "wx", mode: 0o600 });
      renameSync(candidate, lock);
    } catch (error) {
      try {
        unlinkSync(candidate + "/" + owner);
      } catch {}
      rmdirSync(candidate);
      throw error;
    }
    return () => {
      // Release atomically so a crash during cleanup cannot leave an empty lock.
      renameSync(lock, candidate);
      unlinkSync(candidate + "/" + owner);
      rmdirSync(candidate);
    };
  }

  private get pending() {
    return this.path + ".pending";
  }
  private get next() {
    return this.path + ".next";
  }

  // Only authenticated, complete writes can supersede the old grant.
  // A pending token may have been consumed already, even on network failure.
  private recover(login = false) {
    if (
      !login &&
      [".cleanup", ".cleanup.next"].some((suffix) =>
        lstatSync(this.path + suffix, { throwIfNoEntry: false }),
      )
    )
      throw Error("Unfinished OAuth cleanup. Run login again.");
    const current = this.read(this.path);
    const pending = this.read(this.pending);
    const next = this.read(this.next);
    if (next !== undefined) {
      if (current !== undefined)
        throw Error("Conflicting refresh store records");
      renameSync(this.next, this.path);
      this.syncDirectory();
    }
    if (pending !== undefined) {
      if (current === undefined && next === undefined) {
        if (login) return;
        throw Error(
          "Uncertain OAuth rotation. Reauthorize using mcp-receipt login.",
        );
      }
      this.complete();
    }
    return next ?? current;
  }

  // Under the cleanup lock no wrapper may use or rotate a new grant.
  installed(refresh: string) {
    // A concurrent restart can promote .next to the active path.
    return this.read(this.next) === refresh || this.read(this.path) === refresh;
  }

  clear() {
    unlinkSync(this.path);
    this.syncDirectory();
  }

  async login(
    authorize: (
      current: string | undefined,
      commit: (refresh: string) => void,
    ) => Promise<void>,
  ) {
    const release = this.acquire();
    try {
      const current = this.recover(true);
      await authorize(current, (refresh) => {
        if (current !== undefined) this.begin();
        this.save(refresh);
        if (this.read(this.pending) !== undefined) this.complete();
      });
    } finally {
      release();
    }
  }

  load() {
    let release;
    try {
      release = this.acquire();
    } catch {
      throw Error("Refresh store locked or unsafe");
    }
    try {
      return this.recover();
    } finally {
      release();
    }
  }

  async exclusive(action: (latest: string | undefined) => Promise<void>) {
    const release = this.acquire();
    try {
      await action(this.recover());
    } finally {
      release();
    }
  }

  begin() {
    renameSync(this.path, this.pending);
    this.syncDirectory();
  }

  complete() {
    unlinkSync(this.pending);
    this.syncDirectory();
  }

  save(refresh: string) {
    if (Buffer.byteLength(refresh) > 65536)
      throw Error("Refresh token too large");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(this.context);
    const ciphertext = Buffer.concat([cipher.update(refresh), cipher.final()]);
    const fd = openSync(this.next, "wx", 0o600);
    try {
      writeFileSync(
        fd,
        Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]),
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.syncDirectory();
    renameSync(this.next, this.path);
    this.syncDirectory();
  }
}
