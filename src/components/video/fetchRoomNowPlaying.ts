import axios from "axios";
import { NowPlayingData } from "./types";
import { devError, devLog } from "@/utils/devLog";
import { trustedHeaders } from "./deviceApproval";

export interface RoomNowPlayingResult {
  nowPlaying: NowPlayingData;
  shouldPlay: boolean;
}

function unwrapPayload(data: unknown): Record<string, unknown> | null {
  if (data == null || typeof data !== "object") return null;
  const root = data as Record<string, unknown>;

  const inner =
    root.result && typeof root.result === "object"
      ? (root.result as Record<string, unknown>)
      : root.data && typeof root.data === "object"
        ? (root.data as Record<string, unknown>)
        : root;

  return inner;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "";
}

function parseShouldPlay(obj: Record<string, unknown>): boolean {
  const raw =
    obj.status ??
    obj.playbackStatus ??
    obj.playback_state ??
    obj.state ??
    obj.isPlaying ??
    obj.is_playing;

  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw === 1;
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (["play", "playing", "true", "1", "on"].includes(s)) return true;
    if (
      ["pause", "paused", "false", "0", "off", "stopped", "stop"].includes(s)
    ) {
      return false;
    }
  }
  return true;
}

function toNowPlaying(obj: Record<string, unknown>): NowPlayingData | null {
  const video_id = pickString(obj, [
    "video_id",
    "videoId",
    "youtube_id",
    "youtubeId",
  ]);
  if (!video_id) return null;

  const title = pickString(obj, ["title", "name"]);
  const thumbnail = pickString(obj, ["thumbnail", "thumb_url", "thumbnailUrl"]);
  const author = pickString(obj, ["author", "artist", "channelTitle"]);

  const duration = Number(obj.duration ?? obj.length ?? 0) || 0;
  const currentTime =
    Number(obj.currentTime ?? obj.current_time ?? obj.seconds ?? 0) || 0;
  const timestamp = Number(obj.timestamp ?? obj.ts) || Date.now();
  const hls_url = pickString(obj, ["hls_url", "hlsUrl"]);
  const media_id = pickString(obj, ["media_id", "mediaId"]);
  const media_status = pickString(obj, ["media_status", "mediaStatus"]);
  const playback_id = pickString(obj, ["playback_id"]);

  return {
    video_id,
    title,
    thumbnail,
    author,
    duration,
    currentTime,
    timestamp,
    position_timestamp: Number.isFinite(obj.position_timestamp) ? Number(obj.position_timestamp) : Date.now(),
    ...(playback_id ? { playback_id } : {}),
    ...(hls_url ? { hls_url } : {}),
    ...(media_id ? { media_id } : {}),
    ...(media_status ? { media_status } : {}),
  };
}

/**
 * GET /room-music/:roomId/now-playing — trạng thái bài hiện tại khi vào phòng.
 * Trả về null nếu không có bài hoặc lỗi mạng (không xóa state hiện có).
 */
export async function fetchRoomNowPlaying(
  roomId: string, deviceProof?: string
): Promise<RoomNowPlayingResult | null> {
  const baseUrl =
    import.meta.env.VITE_API_BASE_URL ||
    (deviceProof ? window.location.origin : import.meta.env.DEV ? "http://localhost:4000" : "");
  if (!baseUrl || !roomId) {
    devError("Cannot fetch now-playing: missing API base URL or roomId", {
      hasBaseUrl: !!baseUrl,
      roomId,
    });
    return null;
  }

  const base = String(baseUrl).replace(/\/$/, "");
  const url = `${base}/room-music/${encodeURIComponent(roomId)}/now-playing`;
  devLog("GET now-playing:", url);

  try {
    const headers = deviceProof ? trustedHeaders(url, deviceProof, import.meta.env.VITE_API_BASE_URL) : {};
    if (deviceProof && !headers["X-Jozo-Device-Proof"]) throw new Error("Untrusted API URL");
    const response = deviceProof ? await (async () => {
      const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
      return { status: res.status, data: res.ok && res.status !== 204 ? await res.json() : null };
    })() : await axios.get<unknown>(url, {
      timeout: 15000,
      validateStatus: (s) => s < 500,
    });
    devLog("GET now-playing response:", response.status);

    if (response.status === 404 || response.status === 204) return null;
    if (response.status >= 400) return null;

    const obj = unwrapPayload(response.data);
    if (!obj) return null;

    const nowPlaying = toNowPlaying(obj);
    if (!nowPlaying) return null;

    const shouldPlay = parseShouldPlay(obj);

    return { nowPlaying, shouldPlay };
  } catch (error) {
    devError("GET now-playing failed", deviceProof ? "request error" : error);
    return null;
  }
}
