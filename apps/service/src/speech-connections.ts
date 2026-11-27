import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { LocalDatabase } from "./db.js";
import type { CredentialVault } from "./providers.js";
import {
  CloudSpeechError,
  synthesizeCloud,
  transcribeCloud
} from "./cloud-speech.js";

type Category = "asr" | "tts";
type Kind = "tencent" | "groq" | "google" | "edge";
interface Row {
  id: string;
  category: Category;
  kind: Kind;
  name: string;
  enabled: number;
  voice: string;
  secret_ref: string | null;
  source_id: string | null;
}
type Input = Record<string, unknown>;
type Secrets = Record<string, string>;
const credentialFields: Record<Kind, string[]> = {
  edge: [],
  google: ["apiKey"],
  groq: ["apiKey"],
  tencent: ["appId", "secretId", "secretKey"]
};
export class SpeechError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}
function categoryOf(input: unknown): Category {
  if (input !== "asr" && input !== "tts")
    throw new SpeechError("请选择转写或朗读。");
  return input;
}
function clean(value: unknown, limit: number) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > limit
  ) {
    throw new SpeechError("字段为空或超过长度限制。");
  }
  return value.trim();
}

export class SpeechConnections {
  private readonly shutdown = new AbortController();

  close() {
    this.shutdown.abort();
  }
  constructor(
    private readonly db: LocalDatabase,
    private readonly vault: CredentialVault,
    private readonly adapters = {
      transcribe: transcribeCloud,
      synthesize: synthesizeCloud
    }
  ) {}

  private rows(category: Category): Row[] {
    return this.db.connection
      .prepare(
        "SELECT * FROM speech_connections WHERE category=? ORDER BY position,id"
      )
      .all(category) as unknown as Row[];
  }
  private row(id: unknown): Row {
    const found = this.db.connection
      .prepare("SELECT * FROM speech_connections WHERE id=?")
      .get(clean(id, 128));
    if (!found) throw new SpeechError("语音连接不存在。", 404);
    return found as unknown as Row;
  }
  private fallback(category: Category) {
    return (
      this.db.connection
        .prepare("SELECT fallback FROM speech_policy WHERE category=?")
        .get(category)?.fallback === 1
    );
  }
  settings() {
    const group = (category: Category) => ({
      fallback: this.fallback(category),
      connections: this.rows(category).map((r) => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        enabled: Boolean(r.enabled),
        voice: r.voice,
        hasCredentials: Boolean(r.secret_ref || r.source_id),
        credentialSourceId: r.source_id ?? undefined
      }))
    });
    return { asr: group("asr"), tts: group("tts") };
  }

  async save(input: Input) {
    const category = categoryOf(input.category);
    const allowed =
      category === "asr" ? ["google", "groq", "tencent"] : ["edge", "google"];
    if (
      !allowed.includes(String(input.kind)) ||
      typeof input.enabled !== "boolean"
    )
      throw new SpeechError("无效的语音连接。");
    const kind = input.kind as Kind;
    const enabled = Number(input.enabled);
    const name = clean(input.name, 100);
    const voice = input.voice ? clean(input.voice, 100) : "";
    const existing = input.id ? this.row(input.id) : undefined;
    if (existing && (existing.kind !== kind || existing.category !== category))
      throw new SpeechError("连接类型已变更，请新建连接。");
    const id = existing?.id ?? randomUUID();
    const secrets = input.credentials;
    const source = input.credentialSourceId || null;
    if (source && (category !== "tts" || kind !== "google"))
      throw new SpeechError("仅 Google 朗读支持复用转写凭据。");
    const sourceId = source ? this.row(source).id : null;
    const fields = credentialFields[kind];
    let newReference: string | null = null;
    if (secrets && typeof secrets === "object" && Object.keys(secrets).length) {
      if (sourceId || !fields.length)
        throw new SpeechError("该连接无需单独填写凭据。");
      const verified = Object.fromEntries(
        fields.map((f) => [f, clean((secrets as Input)[f], 8192)])
      );
      newReference = "speech-" + randomUUID();
      await this.vault.write(newReference, JSON.stringify(verified));
    }
    let replaced: string | null = null;
    try {
      this.db.transaction((conn) => {
        const current = existing ? this.row(id) : undefined;
        const reference = sourceId
          ? null
          : (newReference ?? current?.secret_ref ?? null);
        if (sourceId) {
          const provider = this.row(sourceId);
          if (
            provider.category !== "asr" ||
            provider.kind !== "google" ||
            !provider.secret_ref
          )
            throw new SpeechError("请选择已配置密钥的 Google 转写连接。");
        }
        if (fields.length && !reference && !sourceId)
          throw new SpeechError("请填写服务凭据。");
        if (current) {
          conn
            .prepare(
              "UPDATE speech_connections SET name=?,enabled=?,voice=?,source_id=?,secret_ref=? WHERE id=?"
            )
            .run(name, enabled, voice, sourceId, reference, id);
          if (reference !== current.secret_ref) replaced = current.secret_ref;
        } else {
          conn
            .prepare(
              `INSERT INTO speech_connections(id,category,kind,name,enabled,voice,secret_ref,source_id,position)
              SELECT ?,?,?,?,?,?,?,?,COALESCE(MAX(position),-1)+1 FROM speech_connections WHERE category=?`
            )
            .run(
              id,
              category,
              kind,
              name,
              enabled,
              voice,
              reference,
              sourceId,
              category
            );
        }
      });
    } catch (error) {
      if (newReference) await this.vault.delete(newReference);
      throw error;
    }
    if (replaced) await this.vault.delete(replaced);
    return this.settings();
  }
  async remove(id: string) {
    const row = this.row(id);
    if (
      this.db.connection
        .prepare("SELECT id FROM speech_connections WHERE source_id=?")
        .get(id)
    ) {
      throw new SpeechError("有朗读连接在复用此密钥，请先更改该连接。", 409);
    }
    this.db.connection
      .prepare("DELETE FROM speech_connections WHERE id=?")
      .run(id);
    if (row.secret_ref) await this.vault.delete(row.secret_ref);
    return this.settings();
  }
  order(input: Input) {
    const category = categoryOf(input.category);
    const ids = input.ids;
    if (!Array.isArray(ids) || typeof input.fallback !== "boolean")
      throw new SpeechError("排序参数无效。");
    const fallback = Number(input.fallback);
    this.db.transaction((conn) => {
      const known = new Set(this.rows(category).map((row) => row.id));
      if (known.size !== ids.length || !ids.every((id) => known.delete(id)))
        throw new SpeechError("连接列表已变化，请刷新。", 409);
      const update = conn.prepare(
        "UPDATE speech_connections SET position=? WHERE id=?"
      );
      ids.forEach((id, i) => update.run(i, id));
      conn
        .prepare("UPDATE speech_policy SET fallback=? WHERE category=?")
        .run(fallback, category);
    });
    return this.settings();
  }

  hasCloudAsr() {
    return this.rows("asr").some((r) => r.enabled);
  }

  private async secrets(row: Row, signal: AbortSignal): Promise<Secrets> {
    if (row.kind === "edge") return {};
    const reference = row.source_id
      ? this.row(row.source_id).secret_ref
      : row.secret_ref;
    const value = reference && (await this.vault.read(reference, signal));
    if (!value) throw new SpeechError("凭据不可用。");
    return JSON.parse(value);
  }
  private async dispatch<T>(
    category: Category,
    callerSignal: AbortSignal,
    run: (row: Row, secrets: Secrets, signal: AbortSignal) => Promise<T>,
    testRow?: Row
  ) {
    const signal = AbortSignal.any([callerSignal, this.shutdown.signal]);
    signal.throwIfAborted();
    const enabled = this.rows(category).filter((row) => row.enabled);
    const rows = testRow
      ? [testRow]
      : this.fallback(category)
        ? enabled
        : enabled.slice(0, 1);
    if (!rows.length) throw new SpeechError("请先启用语音连接。", 409);
    const failures: string[] = [];
    for (const row of rows) {
      signal.throwIfAborted();
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
      try {
        const secrets = await this.secrets(row, attempt);
        const value = await run(row, secrets, attempt);
        attempt.throwIfAborted();
        return { value, provider: row.name };
      } catch (error) {
        signal.throwIfAborted();
        const detail = attempt.aborted
          ? "请求超时"
          : error instanceof CloudSpeechError || error instanceof SpeechError
            ? error.message
            : "请求失败";
        failures.push(row.name + "：" + detail);
        if (error instanceof CloudSpeechError && error.terminal) break;
      }
    }
    throw new SpeechError(failures.join("；"), 502);
  }

  transcribe(audio: Buffer, mime: string, signal: AbortSignal, testRow?: Row) {
    return this.dispatch(
      "asr",
      signal,
      async (row, keys, s) => {
        if (row.kind === "edge") throw new SpeechError("无效的转写服务。");
        const value = await this.adapters.transcribe(
          row.kind,
          keys,
          audio,
          mime,
          s
        );
        if (!value.trim())
          throw new CloudSpeechError("录音中未识别出语音。", true);
        return value;
      },
      testRow
    );
  }
  synthesize(text: unknown, signal: AbortSignal, testRow?: Row) {
    const question = clean(text, 8000);
    return this.dispatch(
      "tts",
      signal,
      (row, keys, s) => {
        if (row.kind !== "edge" && row.kind !== "google")
          throw new SpeechError("无效的朗读服务。");
        return this.adapters.synthesize(row.kind, keys, question, row.voice, s);
      },
      testRow
    );
  }
  async test(id: unknown, signal: AbortSignal) {
    const row = this.row(id);
    if (row.category === "tts")
      return (
        await this.synthesize("你好，请先简单介绍一下自己。", signal, row)
      ).value;
    const sample = await readFile(
      resolve("apps/service/assets/speech-check.wav")
    );
    await this.transcribe(sample, "audio/wav", signal, row);
    return { ok: true };
  }
}
