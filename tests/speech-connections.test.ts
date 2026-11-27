import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { MemoryCredentialVault } from "../apps/service/src/providers.js";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerSpeechVault } from "../apps/service/src/speech-vault.js";
import { SpeechConnections } from "../apps/service/src/speech-connections.js";
import { CloudSpeechError } from "../apps/service/src/cloud-speech.js";
import { migrateDatabase } from "../apps/service/src/schema.js";
import { runInTransaction } from "../apps/service/src/db.js";

test("cloud speech persists independent order, hides keys and respects explicit fallback", async () => {
  const connection = new DatabaseSync(":memory:");
  migrateDatabase(connection, 1);
  const db = {
    connection,
    close: () => connection.close(),
    transaction: <T>(op: Parameters<typeof runInTransaction<T>>[1]) =>
      runInTransaction(connection, op)
  };
  const vault = new MemoryCredentialVault();
  const transcribe = vi
    .fn()
    .mockRejectedValueOnce(new Error("private upstream message"))
    .mockRejectedValueOnce(new Error("again"))
    .mockResolvedValue("测试");
  const service = new SpeechConnections(db, vault, {
    transcribe,
    synthesize: vi.fn()
  });
  const first = await service.save({
    category: "asr",
    kind: "google",
    name: "我的 Google",
    enabled: true,
    credentials: { apiKey: "test-secret" }
  });
  const google = first.asr.connections[0]!.id;
  const state = await service.save({
    category: "asr",
    kind: "groq",
    name: "备用",
    enabled: true,
    credentials: { apiKey: "sample" }
  });
  expect(JSON.stringify(state)).not.toContain("test-secret");
  const ids = state.asr.connections.map((item) => item.id);
  const signal = new AbortController().signal;
  await expect(
    service.transcribe(Buffer.from("test"), "audio/wav", signal)
  ).rejects.toThrow("我的 Google");
  expect(transcribe).toHaveBeenCalledTimes(1);
  service.order({ category: "asr", ids, fallback: true });
  expect(
    await service.transcribe(Buffer.from("test"), "audio/wav", signal)
  ).toEqual({ value: "测试", provider: "备用" });
  expect(transcribe).toHaveBeenCalledTimes(3);
  transcribe.mockRejectedValueOnce(new CloudSpeechError("录音中没有语音。", true));
  await expect(service.transcribe(Buffer.from("silence"), "audio/wav", signal)).rejects.toThrow("没有语音");
  expect(transcribe).toHaveBeenCalledTimes(4);
  const cancelled = new AbortController();
  transcribe.mockImplementationOnce(() => {
    cancelled.abort();
    throw new Error("cancelled");
  });
  await expect(service.transcribe(Buffer.from("test"), "audio/wav", cancelled.signal)).rejects.toThrow();
  expect(transcribe).toHaveBeenCalledTimes(5);
  const withReference = await service.save({
    category: "tts",
    kind: "google",
    name: "朗读",
    enabled: true,
    credentialSourceId: google
  });
  expect(withReference.tts.connections.at(-1)?.hasCredentials).toBe(true);
  await expect(service.remove(google)).rejects.toThrow();
  expect(new SpeechConnections(db, vault).settings()).toEqual(withReference);
  expect(() =>
    service.order({ category: "asr", ids: [google, google], fallback: false })
  ).toThrow();
  db.close();
});

test("server credential survives restart and detects a wrong host key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "interviewall-speech-vault-"));
  const reference = "speech-" + randomUUID();
  const key = randomBytes(32).toString("base64");
  try {
    const vault = new ServerSpeechVault(directory, key);
    await vault.write(reference, "synthetic-test-key");
    expect(
      (await readFile(join(directory, reference + ".aes"))).includes(
        "synthetic-test-key"
      )
    ).toBe(false);
    expect(await new ServerSpeechVault(directory, key).read(reference)).toBe(
      "synthetic-test-key"
    );
    await expect(
      new ServerSpeechVault(directory, randomBytes(32).toString("base64")).read(
        reference
      )
    ).rejects.toThrow();
    await vault.delete(reference);
    expect(await vault.read(reference)).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
