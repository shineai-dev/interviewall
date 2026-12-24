export const MAX_SPEECH_AUDIO_BYTES = 25 * 1024 * 1024;

const ALLOWED_AUDIO_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp3"
]);

export type SpeechAudioValidation =
  | { ok: true; mime: string }
  | { ok: false; status: number; code: string; message: string };

function invalid(status: number, code: string, message: string): SpeechAudioValidation {
  return { ok: false, status, code, message };
}

function isWav(bytes: Buffer): boolean {
  if (
    bytes.length < 44 ||
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return false;
  }
  let offset = 12;
  let hasFormat = false;
  let hasAudioData = false;
  while (offset + 8 <= bytes.length) {
    const chunkId = bytes.toString("ascii", offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > bytes.length) {
      return false;
    }
    if (chunkId === "fmt " && chunkSize >= 16) {
      hasFormat = true;
    } else if (chunkId === "data" && chunkSize > 0) {
      hasAudioData = true;
    }
    offset = dataEnd + (chunkSize % 2);
  }
  return hasFormat && hasAudioData;
}

function isWebm(bytes: Buffer): boolean {
  return (
    bytes.length >= 32 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3 &&
    bytes.indexOf("webm", 4, "ascii") >= 0 &&
    (bytes.indexOf("A_OPUS", 0, "ascii") >= 0 ||
      bytes.indexOf("A_VORBIS", 0, "ascii") >= 0)
  );
}

function isOgg(bytes: Buffer): boolean {
  if (bytes.length < 28 || bytes.toString("ascii", 0, 4) !== "OggS") {
    return false;
  }
  const segmentCount = bytes[26]!;
  const segmentTableEnd = 27 + segmentCount;
  if (segmentTableEnd > bytes.length) {
    return false;
  }
  let payloadBytes = 0;
  for (let index = 0; index < segmentCount; index += 1) {
    payloadBytes += bytes[27 + index]!;
  }
  if (payloadBytes === 0 || segmentTableEnd + payloadBytes > bytes.length) {
    return false;
  }
  const packet = bytes.subarray(segmentTableEnd).toString("latin1");
  return packet.includes("OpusHead") || packet.includes("\u0001vorbis");
}

function isMp4(bytes: Buffer): boolean {
  if (bytes.length < 12) {
    return false;
  }
  const boxSize = bytes.readUInt32BE(0);
  return (
    boxSize >= 12 &&
    boxSize <= bytes.length &&
    bytes.toString("ascii", 4, 8) === "ftyp"
  );
}

function isMp3(bytes: Buffer): boolean {
  return (
    (bytes.length >= 3 && bytes.toString("ascii", 0, 3) === "ID3") ||
    (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  );
}

function matchesFormat(bytes: Buffer, mime: string): boolean {
  if (mime === "audio/wav" || mime === "audio/x-wav") {
    return isWav(bytes);
  }
  if (mime === "audio/webm") {
    return isWebm(bytes);
  }
  if (mime === "audio/ogg") {
    return isOgg(bytes);
  }
  if (mime === "audio/mp4") {
    return isMp4(bytes);
  }
  return mime === "audio/mpeg" || mime === "audio/mp3"
    ? isMp3(bytes)
    : false;
}

export function validateSpeechAudio(
  audio: Uint8Array,
  rawContentType: string | undefined
): SpeechAudioValidation {
  const mime = (rawContentType ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
  if (!ALLOWED_AUDIO_TYPES.has(mime)) {
    return invalid(
      415,
      "VOICE_FORMAT_UNSUPPORTED",
      "不支持的录音格式，请重新录制。"
    );
  }
  if (audio.byteLength === 0) {
    return invalid(413, "INVALID_VOICE_INPUT", "录音内容为空，请重新录制。");
  }
  if (audio.byteLength > MAX_SPEECH_AUDIO_BYTES) {
    return invalid(
      413,
      "INVALID_VOICE_INPUT",
      "录音文件超过 25 MB，请缩短后重试。"
    );
  }
  const bytes = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
  if (!matchesFormat(bytes, mime)) {
    return invalid(
      415,
      "VOICE_FORMAT_UNSUPPORTED",
      "录音内容与声明的格式不匹配，请重新录制。"
    );
  }
  return { ok: true, mime };
}
