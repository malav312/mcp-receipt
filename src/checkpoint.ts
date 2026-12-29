import { randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Receipt } from "./receipt.js";

// Claim a new path exclusively, then replace only files we published.
export class AtomicFile {
  private readonly path: string;
  private readonly directory: string;
  private inode?: bigint;

  constructor(path: string) {
    this.path = resolve(path);
    this.directory = dirname(this.path);
  }

  private checkOwner() {
    const current = lstatSync(this.path, { bigint: true });
    if (!current.isFile() || current.ino !== this.inode || current.nlink !== 1n)
      throw Error("Output changed");
  }

  remove() {
    if (this.inode === undefined) return;
    const dir = openSync(this.directory, "r");
    try {
      this.checkOwner();
      unlinkSync(this.path);
      this.inode = undefined;
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }

  publish(data: string | Buffer) {
    const temp = join(this.directory, ".mcp-receipt-" + randomUUID() + ".tmp");
    const dir = openSync(this.directory, "r");
    let staged = false;
    try {
      const fd = openSync(temp, "wx", 0o600);
      staged = true;
      let inode: bigint;
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
        inode = fstatSync(fd, { bigint: true }).ino;
      } finally {
        closeSync(fd);
      }
      if (this.inode === undefined) {
        linkSync(temp, this.path);
        unlinkSync(temp);
      } else {
        this.checkOwner();
        renameSync(temp, this.path);
      }
      staged = false;
      this.inode = inode;
      fsyncSync(dir);
    } finally {
      closeSync(dir);
      if (staged) unlinkSync(temp);
    }
  }
}

export class ReceiptFile {
  private readonly file: AtomicFile;
  constructor(path: string) {
    this.file = new AtomicFile(path);
  }
  publish(receipt: Receipt) {
    this.file.publish(JSON.stringify(receipt, null, 2) + "\n");
  }
}
