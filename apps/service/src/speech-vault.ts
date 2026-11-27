import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CredentialVault } from "./providers.js";

/** For server deployments the encryption key is supplied by the host secret store. */
export class ServerSpeechVault implements CredentialVault {
  constructor(
    private readonly directory: string,
    private readonly base64Key?: string
  ) {}

  private key() {
    const key = Buffer.from(this.base64Key ?? "", "base64");
    if (key.length !== 32)
      throw new Error(
        "INTERVIEWALL_SPEECH_VAULT_KEY requires a base64-encoded 32-byte key"
      );
    return key;
  }
  private path(reference: string) {
    if (!/^speech-[0-9a-f-]{36}$/i.test(reference))
      throw new Error("Invalid credential reference");
    return join(this.directory, reference + ".aes");
  }
  async write(reference: string, secret: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), nonce);
    cipher.setAAD(Buffer.from(reference));
    const encrypted = Buffer.concat([
      cipher.update(secret, "utf8"),
      cipher.final()
    ]);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(
      this.path(reference),
      Buffer.concat([nonce, cipher.getAuthTag(), encrypted]),
      { flag: "wx", mode: 0o600 }
    );
  }
  async read(reference: string, signal?: AbortSignal) {
    let data: Buffer;
    try {
      data = await readFile(this.path(reference), { signal });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key(),
      data.subarray(0, 12)
    );
    cipher.setAAD(Buffer.from(reference));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([
      cipher.update(data.subarray(28)),
      cipher.final()
    ]).toString("utf8");
  }
  async has(reference: string) {
    try {
      return (await stat(this.path(reference))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  async delete(reference: string) {
    await rm(this.path(reference), { force: true });
  }
}
