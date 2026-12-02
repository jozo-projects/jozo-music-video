/* eslint-disable @typescript-eslint/no-explicit-any */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { logo } from "../../assets";
import { RecordingStudio } from "../../RecordingStudio";
import { FALLBACK_VIDEO_ID } from "./constants";
import { fetchRoomNowPlaying } from "./fetchRoomNowPlaying";
import { songPlaybackKey } from "./hlsTransitionState";
import { playbackPosition } from "./playbackPosition";
import { useBackupVideo } from "./hooks/useBackupVideo";
import { useSocketConnection } from "./hooks/useSocketConnection";
import { useVideoEvents } from "./hooks/useVideoEvents";
import PauseOverlay from "./PauseOverlay";
import RoomSelectModal from "./RoomSelectModal";
import {
  BackupState,
  NowPlayingData,
  VideoState,
  VolumeToast,
  YouTubePlayerRef,
} from "./types";
import {
  ConnectionStatusIndicator,
  NetworkStatusIndicator,
  PoweredByBadge,
  VolumeToastComponent,
} from "./UIOverlays";
import WelcomeScreen from "./WelcomeScreen";
import YouTubePlayerIframe from "./YouTubePlayerIframe";
import HlsVideo from "./HlsVideo";
import { buildHlsUrl, isHlsUrl, resolveHlsUrl } from "../../utils/hls";
import { enforceFallbackQualityOnChange } from "./youtubePlaybackQuality";
import { IS_DEV, devError, devLog } from "@/utils/devLog";

interface YouTubePlayerEvent {
  data: number;
  target: {
    setPlaybackQuality: (quality: string) => void;
    playVideo: () => void;
    seekTo: (time: number, allowSeekAhead: boolean) => void;
    mute: () => void;
    setVolume: (volume: number) => void;
    getVideoData: () => { video_id: string };
    getCurrentTime: () => number;
    getDuration: () => number;
    pauseVideo?: () => void;
    unMute?: () => void;
    isMuted?: () => boolean;
    getVolume?: () => number;
    getPlayerState?: () => number;
    getAvailableQualityLevels?: () => string[];
  };
}

interface YouTubeQualityEvent {
  data: string;
  target: {
    setPlaybackQuality: (quality: string) => void;
  };
}

// Memo component con để parent re-render không kéo re-render iframe.
const MemoYouTubePlayerIframe = memo(YouTubePlayerIframe);

const VideoPlayer = ({ deviceProof }: { deviceProof?: string } = {}) => {
  const playerRef = useRef<YouTubePlayerRef>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [params] = useSearchParams();
  const roomId = params.get("roomId") || "";
  const hlsVideoId = params.get("hlsVideoId") || "";
  const [hlsStreamUrl, setHlsStreamUrl] = useState(() =>
    hlsVideoId ? buildHlsUrl(hlsVideoId) : "",
  );
  const isHlsOnlyMode = !!hlsVideoId;

  useEffect(() => {
    let cancelled = false;
    const directUrl = buildHlsUrl(hlsVideoId);
    setHlsStreamUrl(directUrl);
    if (!hlsVideoId || directUrl) return;

    void resolveHlsUrl(hlsVideoId).then((url) => {
      if (!cancelled) setHlsStreamUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [hlsVideoId]);

  const [videoState, commitVideoState] = useState<VideoState>({
    nowPlayingData: null,
    currentVideoId: "",
    isPaused: true,
    isBuffering: false,
  });
  // Socket handlers update this ref synchronously, before React can rerender.
  const playbackStateRef = useRef(videoState);
  const authorityRevisionRef = useRef(0);
  const setVideoState = useCallback(
    (update: VideoState | ((prev: VideoState) => VideoState)) => {
      const previous = playbackStateRef.current;
      const next = typeof update === "function" ? update(previous) : update;
      // Loading/readiness updates are presentation, not newer room observations.
      if ((previous.nowPlayingData || next.nowPlayingData) && (
        previous.currentVideoId !== next.currentVideoId ||
        previous.nowPlayingData !== next.nowPlayingData ||
        previous.isPaused !== next.isPaused
      )) {
        authorityRevisionRef.current += 1;
      }
      playbackStateRef.current = next;
      commitVideoState(next);
    },
    [],
  );
  const [hlsFinished, setHlsFinished] = useState(false);
  const songEndedForRef = useRef("");

  const [isChangingSong, setIsChangingSong] = useState(false);
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [volume, setVolume] = useState(100);
  const [showTitle, setShowTitle] = useState(true);
  const [volumeToast, setVolumeToast] = useState<VolumeToast>({
    show: false,
    value: 100,
  });
  const [showPoweredBy, setShowPoweredBy] = useState(true);
  const [showRoomModal, setShowRoomModal] = useState(false);
  const [reconnectCooldown, setReconnectCooldown] = useState(false);
  useEffect(() => {
    if (!reconnectCooldown) return;
    const timer = setTimeout(() => setReconnectCooldown(false), 5000);
    return () => clearTimeout(timer);
  }, [reconnectCooldown]);
  const [photoUrls, setPhotoUrls] = useState<string[]>([]);
  const [isPhotoShowing, setIsPhotoShowing] = useState(false);
  const [photoIndex, setPhotoIndex] = useState(0);

  const openRoomModal = useCallback(() => setShowRoomModal(true), []);
  const closeRoomModal = useCallback(() => setShowRoomModal(false), []);

  const handleSelectRoom = useCallback(
    (selectedRoomId: number) => {
      if (String(selectedRoomId) === roomId) {
        setShowRoomModal(false);
        return;
      }

      const next = new URLSearchParams(params);
      next.set("roomId", String(selectedRoomId));
      window.location.assign(`${window.location.pathname}?${next.toString()}`);
    },
    [params, roomId],
  );

  /** Sau GET now-playing: nếu server báo pause, chặn một lần PLAYING để pause và không emit play lên socket. */
  const hydratePauseAfterPlayRef = useRef(false);
  const hydrateSeekTimeRef = useRef(0);

  const { socket, socketStatus, isVideoOff } = useSocketConnection({
    roomId,
    deviceProof,
    onConnect: (connectedSocket) => {
      connectedSocket.emit("check_now_playing", { roomId });
    },
    onVideosOff: () => {},
    onVideosOn: () => {},
  });

  // Even a delayed clear (or same-song notification) supersedes an in-flight REST read.
  useEffect(() => {
    if (!socket) return;
    const invalidate = () => { authorityRevisionRef.current += 1; };
    const songEvents = ["current_song", "play_song", "now_playing"];
    const invalidateSong = (data: NowPlayingData | null) => {
      if (typeof data?.video_id === "string" && data.video_id) invalidate();
    };
    const invalidateStatus = (payload: { data?: NowPlayingData | null } | null) => {
      if (payload?.data === null) invalidate();
      else invalidateSong(payload?.data ?? null);
    };
    songEvents.forEach((event) => socket.on(event, invalidateSong));
    socket.on("now_playing_status", invalidateStatus);
    socket.on("now_playing_cleared", invalidate);
    return () => {
      songEvents.forEach((event) => socket.off(event, invalidateSong));
      socket.off("now_playing_status", invalidateStatus);
      socket.off("now_playing_cleared", invalidate);
    };
  }, [socket]);

  useEffect(() => {
    if (!socket) return;
    const handleStarted = (payload: { photos?: Array<{ url: string }> }) => {
      const urls = (payload.photos ?? [])
        .map((photo) => photo.url)
        .filter(Boolean);
      setPhotoUrls(urls);
      setPhotoIndex(0);
      setIsPhotoShowing(urls.length > 0);
    };
    const handleHidden = () => {
      setIsPhotoShowing(false);
      setPhotoIndex(0);
    };
    const handleDeleted = () => {
      setPhotoUrls([]);
      setIsPhotoShowing(false);
    };
    socket.on("photo_display_started", handleStarted);
    socket.on("photo_display_hidden", handleHidden);
    socket.on("photo_display_deleted", handleDeleted);
    return () => {
      socket.off("photo_display_started", handleStarted);
      socket.off("photo_display_hidden", handleHidden);
      socket.off("photo_display_deleted", handleDeleted);
    };
  }, [socket]);

  useEffect(() => {
    if (!isPhotoShowing || photoUrls.length <= 1) return;
    const timer = window.setInterval(
      () => setPhotoIndex((index) => (index + 1) % photoUrls.length),
      8000,
    );
    return () => window.clearInterval(timer);
  }, [isPhotoShowing, photoUrls.length]);

  // ID bài hát hiện tại (giữ qua những khoảng transition để không nháy UI).
  const currentVideoRef = useRef<string | null>(null);

  useEffect(() => {
    if (videoState.nowPlayingData?.video_id) {
      currentVideoRef.current = videoState.nowPlayingData.video_id;
    } else {
      currentVideoRef.current = null;
    }
  }, [videoState.nowPlayingData?.video_id]);

  // ID bài trong queue từ server (rỗng = không có bài).
  const queuedVideoId = videoState.nowPlayingData?.video_id ?? "";
  // Khi phòng rảnh, YouTube fallback chỉ phát nhạc chờ; hình là poster thành viên.
  const youtubeEmbedVideoId = queuedVideoId || FALLBACK_VIDEO_ID;
  const catalogHlsUrl = videoState.nowPlayingData?.hls_url || "";
  const activePlaybackKey = videoState.nowPlayingData
    ? songPlaybackKey(videoState.nowPlayingData)
    : "";

  const emitSongEnded = useCallback(() => {
    const song = videoState.nowPlayingData;
    const active = playbackStateRef.current.nowPlayingData;
    if (!socket || !song?.video_id || !song.playback_id || !active ||
        active.video_id !== song.video_id || active.playback_id !== song.playback_id) return;
    const videoId = song.video_id;
    const playbackKey = songPlaybackKey(song);
    if (songEndedForRef.current === playbackKey) return;
    songEndedForRef.current = playbackKey;
    socket.emit("song_ended", { roomId, videoId, playbackId: song.playback_id });
  }, [socket, videoState.nowPlayingData, roomId]);

  const handleBackupVideoEnd = useCallback(() => {
    if (!backupVideoRef.current?.ended) return;
    emitSongEnded();
    // backupVideoRef được destructure sau, nhưng forward-reference OK
    // vì callback chỉ được gọi sau khi useBackupVideo đã chạy.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emitSongEnded]);

  const handleHlsMediaEnded = useCallback(() => {
    const song = videoState.nowPlayingData;
    const active = playbackStateRef.current.nowPlayingData;
    if (song ? !active || songPlaybackKey(song) !== songPlaybackKey(active) : !!active) return;
    setHlsFinished(true);
    emitSongEnded();
  }, [emitSongEnded, videoState.nowPlayingData]);

  const {
    backupVideoRef,
    backupState,
    setBackupState,
    handleYouTubeError: fetchBackupVideo,
    handleVideoLoaded: onBackupVideoLoaded,
    handleVideoError,
  } = useBackupVideo({
    videoId: queuedVideoId,
    roomId,
    deviceProof,
    volume,
    socket,
    initialBackupUrl: catalogHlsUrl || hlsStreamUrl,
    onVideoReady: () => {
      if (isHlsOnlyMode || isHlsUrl(backupState.backupUrl)) {
        setIsChangingSong(false);
        setVideoState((prev) => ({ ...prev, isBuffering: false }));
        return;
      }

      if (playerRef.current) {
        try {
          playerRef.current.mute?.();
        } catch (e) {
          devError("Error muting YouTube player:", e);
        }
      }

      setVideoState((prev) => ({ ...prev, isPaused: false }));

      if (socket && backupVideoRef.current) {
        socket.emit("video_event", {
          roomId,
          event: "play",
          videoId: queuedVideoId,
          currentTime: backupVideoRef.current.currentTime || 0,
          seconds: backupVideoRef.current.currentTime || 0,
        });
      }
    },
    onVideoEnd: handleHlsMediaEnded,
    preserveBackupOnVideoChange: isHlsOnlyMode || Boolean(catalogHlsUrl),
  });

  useEffect(() => {
    if (!hlsVideoId) return;
    if (!hlsStreamUrl) {
      devError(
        "hlsVideoId không hợp lệ hoặc VITE_API_LOCAL_SERVER chưa cấu hình",
      );
      return;
    }
    devLog("HLS stream:", hlsStreamUrl);
    setBackupState({
      backupUrl: hlsStreamUrl,
      isLoadingBackup: false,
      backupError: false,
      backupVideoReady: false,
      youtubeError: true,
    });
  }, [hlsVideoId, hlsStreamUrl, setBackupState]);

  const activeHlsUrl = isHlsOnlyMode ? hlsStreamUrl : backupState.backupUrl;
  const isManagedHls = isHlsUrl(activeHlsUrl);
  // Initial seek belongs to the queue-entry identity, not each reconnect/render.
  const hlsStartRef = useRef({ key: "", position: 0, canonicalTime: 0 });
  if (hlsStartRef.current.key !== activePlaybackKey || (!backupState.backupVideoReady && hlsStartRef.current.canonicalTime !== (videoState.nowPlayingData?.currentTime || 0))) {
    const data = videoState.nowPlayingData;
    hlsStartRef.current = {
      key: activePlaybackKey,
      canonicalTime: data?.currentTime || 0,
      position: playbackPosition(data, !videoState.isPaused),
    };
  }

  const applyHydration = useCallback((data: NowPlayingData | null, shouldPlay: boolean) => {
    const previous = playbackStateRef.current;
    if (!data) {
      hydratePauseAfterPlayRef.current = false;
      hydrateSeekTimeRef.current = 0;
      setIsChangingSong(false);
      setVideoState({ nowPlayingData: null, currentVideoId: "", isPaused: true, isBuffering: false });
      if (!isHlsOnlyMode) setBackupState({ backupUrl: "", isLoadingBackup: false, backupError: false, backupVideoReady: false, youtubeError: false });
      return;
    }
    const sameSong = !!previous.nowPlayingData && songPlaybackKey(previous.nowPlayingData) === songPlaybackKey(data);
    const song = sameSong ? { ...previous.nowPlayingData, ...data, hls_url: data.hls_url || previous.nowPlayingData?.hls_url } : data;
    hydratePauseAfterPlayRef.current = !shouldPlay;
    hydrateSeekTimeRef.current = song.currentTime || 0;
    if (!sameSong) setIsChangingSong(true);
    setVideoState({ ...previous, nowPlayingData: song, currentVideoId: song.video_id, isPaused: !shouldPlay, isBuffering: sameSong ? previous.isBuffering : true });
    if (!isHlsOnlyMode) setBackupState((prev) => {
      const url = song.hls_url || (sameSong ? prev.backupUrl : "");
      return prev.backupUrl === url ? prev : { backupUrl: url, isLoadingBackup: false, backupError: false, backupVideoReady: false, youtubeError: !!url };
    });
    if (!sameSong && !isHlsOnlyMode && !song.hls_url) {
      playerRef.current?.loadVideoById?.({ videoId: song.video_id, startSeconds: playbackPosition(song, shouldPlay) });
    }
  }, [isHlsOnlyMode, setBackupState, setVideoState]);

  useEffect(() => {
    if (!socket) return;
    const handleStatus = (payload: { data?: NowPlayingData | null; isPlaying?: boolean } | null) => {
      if (!payload || !Object.prototype.hasOwnProperty.call(payload, "data")) return;
      if (payload.data === null) { applyHydration(null, false); return; }
      if (typeof payload.data?.video_id !== "string" || !payload.data.video_id) return;
      applyHydration(payload.data, typeof payload.isPlaying === "boolean" ? payload.isPlaying : !playbackStateRef.current.isPaused);
    };
    socket.on("now_playing_status", handleStatus);
    return () => { socket.off("now_playing_status", handleStatus); };
  }, [socket, applyHydration]);

  // Catalog HLS từ BE là nguồn phát chính; chỉ dùng local-worker resolver khi
  // backend chưa trả hls_url và YouTube cần fallback.
  useEffect(() => {
    if (isHlsOnlyMode) return;
    const catalogUrl = catalogHlsUrl;
    setBackupState((prev) => {
      if (prev.backupUrl === catalogUrl) return prev;
      return catalogUrl
        ? {
            ...prev,
            backupUrl: catalogHlsUrl,
            isLoadingBackup: false,
            backupError: false,
            backupVideoReady: false,
            youtubeError: true,
          }
        : {
            ...prev,
            backupUrl: "",
            backupVideoReady: false,
            youtubeError: false,
          };
    });
  }, [isHlsOnlyMode, setBackupState, catalogHlsUrl]);

  useEffect(() => {
    songEndedForRef.current = "";
  }, [activePlaybackKey]);

  // A new queue entry can reuse the same HLS URL; it is still a new playback.
  useEffect(() => {
    setHlsFinished(false);
  }, [activeHlsUrl, activePlaybackKey]);

  // YouTube is unmounted while HLS/progressive owns the source.
  // Resume waiting music only when its iframe is available again.
  useEffect(() => {
    const player = playerRef.current;
    if (!player?.playVideo) return;

    const idleScreen = !queuedVideoId && (!activeHlsUrl || hlsFinished);
    if (idleScreen) {
      try {
        player.unMute?.();
        player.setVolume?.(volume);
        const currentId = player.getVideoData?.()?.video_id;
        if (currentId !== FALLBACK_VIDEO_ID) {
          player.loadVideoById({
            videoId: FALLBACK_VIDEO_ID,
            startSeconds: 0,
          });
        }
        player.playVideo();
      } catch (e) {
        devError("Error starting waiting music:", e);
      }
      return;
    }

    if (activeHlsUrl) {
      try {
        player.mute?.();
        player.pauseVideo?.();
      } catch {
        // ignore
      }
    }
  }, [queuedVideoId, activeHlsUrl, hlsFinished, volume]);

  // REST is only a bootstrap fallback; any newer authoritative observation wins.
  useEffect(() => {
    if (!roomId) return;
    let cancelled = false;
    const revision = authorityRevisionRef.current;
    void fetchRoomNowPlaying(roomId, deviceProof).then((result) => {
      if (cancelled || authorityRevisionRef.current !== revision || !result?.nowPlaying?.video_id) return;
      applyHydration(result.nowPlaying, result.shouldPlay);
    });
    return () => { cancelled = true; };
  }, [roomId, deviceProof, applyHydration]);

  useVideoEvents({
    socket,
    roomId,
    videoState,
    playbackStateRef,
    setVideoState,
    setIsChangingSong,
    playerRef,
    backupVideoRef,
    backupState,
    setBackupState,
    hlsOnlyMode: isHlsOnlyMode,
  });

  const handleStateChange = useCallback(
    (event: YouTubePlayerEvent) => {
      if (!playerRef.current) return;

      const YT = (window as any).YT?.PlayerState || {
        UNSTARTED: -1,
        ENDED: 0,
        PLAYING: 1,
        PAUSED: 2,
        BUFFERING: 3,
        CUED: 5,
      };

      // HLS đang phát: không để iframe nhạc chờ phát chồng tiếng.
      const waitingScreen = !queuedVideoId && (!activeHlsUrl || hlsFinished);
      if (!waitingScreen && activeHlsUrl) {
        if (event.data === YT.PLAYING || event.data === YT.BUFFERING) {
          try {
            playerRef.current.mute?.();
            playerRef.current.pauseVideo?.();
          } catch {
            // ignore
          }
        }
        return;
      }

      switch (event.data) {
        case YT.BUFFERING:
          if (videoState.nowPlayingData && !isChangingSong) {
            setVideoState((prev) => ({ ...prev, isBuffering: true }));
          }
          break;
        case YT.PLAYING: {
          if (hydratePauseAfterPlayRef.current) {
            hydratePauseAfterPlayRef.current = false;
            const target = event.target;
            setIsChangingSong(false);
            try {
              const t = Math.max(0, hydrateSeekTimeRef.current);
              target.seekTo(t, true);
              target.unMute?.();
              target.setVolume?.(volume);
              target.pauseVideo?.();
            } catch {
              // ignore
            }
            setVideoState((prev) => ({
              ...prev,
              isBuffering: false,
              isPaused: true,
            }));
            break;
          }

          setIsChangingSong(false);
          setVideoState((prev) => ({
            ...prev,
            isBuffering: false,
            isPaused: false,
          }));

          try {
            if (playerRef.current.isMuted?.()) {
              playerRef.current.unMute?.();
              playerRef.current.setVolume?.(volume);
            }
          } catch {
            // ignore
          }

          const np = videoState.nowPlayingData;
          if (np?.video_id && socket) {
            try {
              const currentTime = playerRef.current.getCurrentTime();
              const videoId = playerRef.current.getVideoData().video_id;
              if (videoId === np.video_id) {
                socket.emit("video_event", {
                  roomId,
                  event: "play",
                  videoId,
                  currentTime,
                  seconds: currentTime,
                });
              }
            } catch {
              // ignore
            }
          }
          break;
        }
        case YT.PAUSED: {
          setVideoState((prev) => ({ ...prev, isPaused: true }));
          const np = videoState.nowPlayingData;
          if (np?.video_id && socket) {
            try {
              const t = playerRef.current.getCurrentTime();
              const vid = playerRef.current.getVideoData().video_id;
              if (vid === np.video_id) {
                socket.emit("video_event", {
                  roomId,
                  event: "pause",
                  videoId: vid,
                  currentTime: t,
                  seconds: t,
                });
              }
            } catch {
              // ignore
            }
          }
          break;
        }
        case YT.ENDED: {
          try {
            if (event.target !== playerRef.current) break;
            const vid = event.target.getVideoData().video_id;
            if (vid === FALLBACK_VIDEO_ID && !videoState.nowPlayingData) {
              playerRef.current.seekTo(0, true);
              playerRef.current.playVideo();
              break;
            }
            if (vid !== videoState.nowPlayingData?.video_id) break;
            emitSongEnded();
          } catch {
            // ignore
          }
          break;
        }
      }
    },
    [
      socket,
      roomId,
      emitSongEnded,
      volume,
      videoState.nowPlayingData,
      isChangingSong,
      activeHlsUrl,
      hlsFinished,
      queuedVideoId,
      setVideoState,
    ],
  );

  // Show/hide song title: visible 10s đầu mỗi bài mới; khi pause luôn hiện.
  useEffect(() => {
    if (
      !videoState.nowPlayingData ||
      videoState.nowPlayingData.video_id === FALLBACK_VIDEO_ID
    ) {
      return;
    }
    if (videoState.isPaused) {
      setShowTitle(true);
      return;
    }
    setShowTitle(true);
    const timer = setTimeout(() => setShowTitle(false), 10000);
    return () => clearTimeout(timer);
  }, [videoState.nowPlayingData, videoState.isPaused]);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Force hide loading indicator sau 5s (safety net duy nhất).
  useEffect(() => {
    if (!isChangingSong) return;
    const timeout = setTimeout(() => setIsChangingSong(false), 5000);
    return () => clearTimeout(timeout);
  }, [isChangingSong]);

  // Ẩn loading khi đã hết buffer và có bài hợp lệ.
  useEffect(() => {
    if (
      !videoState.isBuffering &&
      isChangingSong &&
      videoState.nowPlayingData &&
      videoState.nowPlayingData.video_id !== FALLBACK_VIDEO_ID
    ) {
      setIsChangingSong(false);
    }
  }, [videoState.isBuffering, isChangingSong, videoState.nowPlayingData]);

  useEffect(() => {
    if (!socket) return;

    const handleVolumeChange = (newVolume: number) => {
      setVolume(newVolume);
      setVolumeToast({ show: true, value: newVolume });

      if (playerRef.current?.setVolume) {
        playerRef.current.setVolume(newVolume);
      }
      if (backupVideoRef.current) {
        backupVideoRef.current.volume = newVolume / 100;
      }

      const hideToastTimeout = setTimeout(() => {
        setVolumeToast((prev) => ({ ...prev, show: false }));
      }, 2000);

      return () => clearTimeout(hideToastTimeout);
    };

    socket.on("volumeChange", handleVolumeChange);

    return () => {
      socket.off("volumeChange", handleVolumeChange);
    };
  }, [socket, backupVideoRef]);

  useEffect(() => {
    if (backupVideoRef.current) {
      backupVideoRef.current.volume = volume / 100;
    }
  }, [volume, backupVideoRef]);

  // Hiển thị "Powered by Jozo" đầu bài 6s.
  useEffect(() => {
    if (
      videoState.nowPlayingData &&
      videoState.nowPlayingData.video_id !== FALLBACK_VIDEO_ID
    ) {
      setShowPoweredBy(true);
      const hideTimer = setTimeout(() => setShowPoweredBy(false), 6000);
      return () => clearTimeout(hideTimer);
    }
    // Chủ ý chỉ phụ thuộc video_id — chỉ chạy khi đổi bài.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoState.nowPlayingData?.video_id]);

  const lastTapRef = useRef(0);
  const handleDoubleTap = useCallback(() => {
    const now = Date.now();
    if (now - lastTapRef.current < 300) {
      try {
        if (document.fullscreenElement) {
          document.exitFullscreen();
        } else if (containerRef.current) {
          containerRef.current.requestFullscreen();
        }
      } catch {
        // ignore fullscreen errors
      }
    }
    lastTapRef.current = now;
  }, []);

  // Khi player ready lần đầu: sync time với server + set volume.
  const handleYouTubePlayerReady = useCallback(
    (event: YouTubePlayerEvent) => {
      if (activeHlsUrl && queuedVideoId && !hlsFinished) {
        try {
          event.target.mute?.();
          event.target.pauseVideo?.();
        } catch {
          // ignore
        }
        return;
      }

      try {
        event.target.unMute?.();
        event.target.setVolume(volume);
      } catch {
        // ignore
      }

      const np = videoState.nowPlayingData;
      const activeSong =
        !!np && np.video_id.length > 0 && np.video_id !== FALLBACK_VIDEO_ID;

      try {
        if (np) {
          const targetTime = playbackPosition(np, !videoState.isPaused);
          event.target.seekTo(targetTime, true);
        }
        if (activeSong && videoState.isPaused) {
          event.target.pauseVideo?.();
        } else {
          event.target.playVideo();
        }
      } catch (e) {
        devError("Error playing video on ready:", e);
      }

      setIsChangingSong(false);

      if (np?.video_id) {
        socket?.emit("video_ready", {
          roomId,
          videoId: np.video_id,
        });
      }

      const nextPaused = !!(activeSong && videoState.isPaused);
      setVideoState((prev) => ({
        ...prev,
        isPaused: nextPaused,
        isBuffering: false,
      }));
    },
    [
      volume,
      socket,
      roomId,
      videoState.nowPlayingData,
      videoState.isPaused,
      activeHlsUrl,
      queuedVideoId,
      hlsFinished,
      setVideoState,
    ],
  );

  const handlePlaybackQualityChange = useCallback(
    (event: YouTubeQualityEvent) => {
      const isFallback =
        !videoState.nowPlayingData ||
        videoState.nowPlayingData.video_id === FALLBACK_VIDEO_ID ||
        videoState.currentVideoId === FALLBACK_VIDEO_ID;
      enforceFallbackQualityOnChange(isFallback, event.data, event.target);
    },
    [videoState.nowPlayingData, videoState.currentVideoId],
  );

  const triggerBackupVideo = useCallback(() => {
    if (
      backupState.youtubeError ||
      backupState.isLoadingBackup ||
      backupState.backupUrl
    ) {
      return;
    }
    if (!queuedVideoId || !roomId) return;

    setBackupState((prev: BackupState) => ({
      ...prev,
      youtubeError: true,
      isLoadingBackup: true,
    }));

    fetchBackupVideo().catch((err) => devError("Error fetching backup:", err));
  }, [
    queuedVideoId,
    roomId,
    fetchBackupVideo,
    setBackupState,
    backupState.youtubeError,
    backupState.isLoadingBackup,
    backupState.backupUrl,
  ]);

  // Check iframe stuck sau 8s — nếu player chưa start phát thì chuyển backup.
  useEffect(() => {
    if (isHlsOnlyMode) return;
    if (
      !videoState.nowPlayingData?.video_id ||
      backupState.backupUrl ||
      backupState.isLoadingBackup ||
      backupState.youtubeError
    ) {
      return;
    }

    const checkTimeout = setTimeout(() => {
      if (!playerRef.current?.getPlayerState) return;
      try {
        const state = playerRef.current.getPlayerState();
        const currentTime = playerRef.current.getCurrentTime?.() || 0;
        if (state === -1 && currentTime < 0.5) {
          triggerBackupVideo();
        }
      } catch {
        // ignore
      }
    }, 8000);

    return () => clearTimeout(checkTimeout);
  }, [
    videoState.nowPlayingData?.video_id,
    backupState.youtubeError,
    backupState.backupUrl,
    backupState.isLoadingBackup,
    triggerBackupVideo,
    isHlsOnlyMode,
  ]);

  const handleYouTubeError = useCallback(
    (event: YouTubePlayerEvent) => {
      setIsChangingSong(false);
      if (
        backupState.backupUrl ||
        backupState.isLoadingBackup ||
        backupState.youtubeError
      ) {
        return;
      }
      triggerBackupVideo();
      if (queuedVideoId) {
        socket?.emit("video_error", {
          roomId,
          videoId: queuedVideoId,
          errorCode: event.data,
          message: "YouTube error, switching to backup source",
        });
      }
    },
    [
      roomId,
      queuedVideoId,
      socket,
      triggerBackupVideo,
      backupState.backupUrl,
      backupState.isLoadingBackup,
      backupState.youtubeError,
    ],
  );

  // Khi backup video ready → tắt tiếng + pause YouTube player (giữ nguyên iframe).
  useEffect(() => {
    if (!(backupState.backupUrl && backupState.backupVideoReady)) return;
    const player = playerRef.current;
    if (!player) return;
    try {
      player.mute?.();
      player.pauseVideo?.();
    } catch {
      // ignore
    }
  }, [backupState.backupUrl, backupState.backupVideoReady]);

  // If a local HLS copy exists but cannot be played, resume the YouTube
  // primary player instead of leaving the screen black.
  useEffect(() => {
    if (
      isHlsOnlyMode ||
      !backupState.backupError ||
      backupState.backupUrl ||
      !queuedVideoId ||
      !playerRef.current
    ) {
      return;
    }

    try {
      playerRef.current.loadVideoById({
        videoId: queuedVideoId,
        startSeconds: videoState.nowPlayingData
          ? Math.max(
              0,
              videoState.nowPlayingData.currentTime +
                (Date.now() - videoState.nowPlayingData.timestamp) / 1000,
            )
          : 0,
      });
      playerRef.current.unMute?.();
      playerRef.current.setVolume?.(volume);
      playerRef.current.playVideo?.();
    } catch {
      // YouTube API may still be initializing; its normal ready callback will
      // start the video once the iframe is ready.
    }
  }, [
    backupState.backupError,
    backupState.backupUrl,
    queuedVideoId,
    volume,
    isHlsOnlyMode,
    videoState.nowPlayingData,
  ]);

  const handlePlaySong = useCallback((data: any) => {
    if (data?.video_id) {
      currentVideoRef.current = data.video_id;
    }
  }, []);

  useEffect(() => {
    if (!socket) return;
    socket.on("play_song", handlePlaySong);
    socket.on("current_song", handlePlaySong);
    return () => {
      socket.off("play_song", handlePlaySong);
      socket.off("current_song", handlePlaySong);
    };
  }, [socket, handlePlaySong]);

  // Reset trạng thái lỗi YouTube sau 30s nếu backup không load được → cho phép thử lại.
  useEffect(() => {
    if (isHlsOnlyMode) return;
    if (
      !backupState.youtubeError ||
      backupState.backupUrl ||
      backupState.isLoadingBackup
    ) {
      return;
    }
    const resetTimeout = setTimeout(() => {
      setBackupState((prev) => ({
        ...prev,
        youtubeError: false,
        backupError: false,
      }));
      if (videoState.nowPlayingData?.video_id && roomId && socket?.connected) {
        socket.emit("check_now_playing", { roomId });
      }
    }, 30000);
    return () => clearTimeout(resetTimeout);
  }, [
    backupState.youtubeError,
    backupState.backupUrl,
    backupState.isLoadingBackup,
    videoState.nowPlayingData?.video_id,
    roomId,
    socket,
    setBackupState,
    isHlsOnlyMode,
  ]);

  // Watchdog: nếu isLoadingBackup kẹt > 15s mà chưa có backupUrl → force reset
  // (phòng các case rate-limit / API hang / socket drop làm loading treo vĩnh viễn).
  useEffect(() => {
    if (!backupState.isLoadingBackup || backupState.backupUrl) return;
    const watchdog = setTimeout(() => {
      setBackupState((prev) =>
        prev.isLoadingBackup && !prev.backupUrl
          ? { ...prev, isLoadingBackup: false, youtubeError: false }
          : prev,
      );
    }, 15000);
    return () => clearTimeout(watchdog);
  }, [backupState.isLoadingBackup, backupState.backupUrl, setBackupState]);

  if (isVideoOff) {
    return <RecordingStudio />;
  }

  const isBackupActive = !!(
    backupState.backupUrl && backupState.backupVideoReady
  );
  const hasActiveSong = !!queuedVideoId;
  // HLS đã hết và server không còn bài: poster thành viên + nhạc chờ.
  const idleScreen = !hasActiveSong && (!activeHlsUrl || hlsFinished);
  const showHls = Boolean(activeHlsUrl) && !(hlsFinished && !hasActiveSong);
  const playerVideoId =
    activeHlsUrl && hasActiveSong ? FALLBACK_VIDEO_ID : youtubeEmbedVideoId;
  // Poster không được che kín iframe: Chrome chặn autoplay nếu iframe bị che hoặc opacity 0.
  // Lúc chờ, iframe nằm trên poster nhưng gần trong suốt để vẫn nghe được và vẫn thấy poster.
  const concealYoutube = backupState.youtubeError || isBackupActive;

  const initialStartSeconds = playbackPosition(videoState.nowPlayingData, !videoState.isPaused);

  // Keep non-rendered values referenced in HLS-only mode.
  if (isHlsOnlyMode) {
    void youtubeEmbedVideoId;
    void initialStartSeconds;
    void handleStateChange;
    void handleYouTubePlayerReady;
    void handlePlaybackQualityChange;
    void handleYouTubeError;
    void MemoYouTubePlayerIframe;
  }

  return (
    <div
      ref={containerRef}
      className="relative w-screen h-screen overflow-hidden bg-black"
      onClick={handleDoubleTap}
    >
      {/* CSS tối thiểu: ẩn mọi overlay của YouTube (UI, endscreen, error…).
          KHÔNG có fade-in/video-transition/backdrop-blur. */}
      <style>
        {`
          .ytp-chrome-top, .ytp-chrome-bottom, .ytp-gradient-top,
          .ytp-gradient-bottom, .ytp-pause-overlay, .ytp-share-button,
          .ytp-watch-later-button, .ytp-watermark, .ytp-youtube-button,
          .ytp-progress-bar-container, .ytp-time-display, .ytp-volume-panel,
          .ytp-menuitem, .ytp-spinner, .ytp-contextmenu, .ytp-ce-element,
          .ytp-ce-covering-overlay, .ytp-ce-element-shadow,
          .ytp-ce-covering-image, .ytp-ce-expanding-image,
          .ytp-ce-rendered-image, .ytp-endscreen-content,
          .ytp-suggested-video-overlay, .ytp-pause-overlay-container,
          .ytp-endscreen-previous, .ytp-endscreen-next, .ytp-player-content,
          .html5-endscreen, .ytp-show-tiles .ytp-videowall-still,
          .ytp-error, .ytp-error-content-wrap,
          .ytp-error-content-wrap-reason, .ytp-error-content {
            display: none !important;
            visibility: hidden !important;
            pointer-events: none !important;
          }
          .html5-video-player.ytp-error-content-visible .html5-video-container {
            display: none !important;
          }
        `}
      </style>

      {isPhotoShowing && photoUrls.length > 0 && (
        <div className="absolute inset-0 z-[40] bg-black flex items-center justify-center">
          <img
            src={photoUrls[photoIndex]}
            alt="Ảnh khách hàng"
            className="max-h-full max-w-full object-contain"
          />
        </div>
      )}

      <NetworkStatusIndicator isOnline={isOnline} />
      <ConnectionStatusIndicator
        connected={socketStatus.connected}
        connectionAttempts={socketStatus.connectionAttempts}
      />

      {!isManagedHls && (backupState.isLoadingBackup || isChangingSong) && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 z-50">
          <div className="rounded-full h-16 w-16 border-t-4 border-white mx-auto mb-4">
            <img src={logo} alt="logo" className="w-full h-full" />
          </div>
          <p className="text-white">Đang tải video...</p>
        </div>
      )}

      {showHls && (
        <div className="absolute inset-0 w-full h-full z-10 opacity-100">
          {isHlsUrl(activeHlsUrl) ? (
            <HlsVideo
              ref={backupVideoRef}
              url={activeHlsUrl}
              playbackKey={activePlaybackKey}
              desiredPlaying={isHlsOnlyMode || !videoState.isPaused}
              initialPosition={hlsStartRef.current.position}
              volume={volume}
              onLoadedData={onBackupVideoLoaded}
              onEnded={handleHlsMediaEnded}
              onError={handleVideoError}
            />
          ) : (
            <video
              ref={backupVideoRef}
              key={JSON.stringify([backupState.backupUrl, activePlaybackKey])}
              className="absolute inset-0 w-full h-full object-contain"
              autoPlay
              playsInline
              controls={false}
              disablePictureInPicture
              controlsList="nodownload noplaybackrate nofullscreen"
              onLoadedData={onBackupVideoLoaded}
              onEnded={handleBackupVideoEnd}
              onError={handleVideoError}
              preload="auto"
              muted={volume === 0}
              style={{
                objectFit: "contain",
                width: "100%",
                height: "100%",
                backgroundColor: "#000",
              }}
            >
              <source src={backupState.backupUrl} type="video/mp4" />
              <source src={backupState.backupUrl} type="video/webm" />
              <source src={backupState.backupUrl} type="video/ogg" />
            </video>
          )}
        </div>
      )}

      {!hasActiveSong && <WelcomeScreen />}

      {/* Only mount YouTube when no HLS/progressive source is selected,
          including while that source is loading or retrying. */}
      {!activeHlsUrl && !!playerVideoId && (
        <div
          className={`absolute top-0 left-0 h-full w-full ${
            idleScreen
              ? "z-[21] opacity-[0.03] pointer-events-none"
              : concealYoutube
                ? "z-[5] opacity-0 pointer-events-none"
                : "z-[5] opacity-100"
          }`}
        >
          <MemoYouTubePlayerIframe
            key={activePlaybackKey || "waiting"}
            playerRef={playerRef}
            videoId={playerVideoId}
            isFallback={idleScreen}
            startSeconds={
              playerVideoId === FALLBACK_VIDEO_ID ? 0 : initialStartSeconds
            }
            onReady={handleYouTubePlayerReady}
            onStateChange={handleStateChange}
            onError={handleYouTubeError}
            onPlaybackQualityChange={handlePlaybackQualityChange}
          />
        </div>
      )}

      {!isManagedHls && backupState.youtubeError && !backupState.backupVideoReady && (
        <div className="absolute inset-0 bg-black z-40" />
      )}

      <button
        type="button"
        onClick={openRoomModal}
        className="absolute z-30 top-[15px] right-[15px] w-[140px] h-[50px] cursor-pointer"
        aria-label="Chọn phòng Jozo"
      >
        <img src={logo} alt="logo" className="w-full h-full" />
      </button>

      {/* Pause overlay — bg đen mờ thuần, KHÔNG dùng backdrop-blur. */}
      {!isManagedHls && videoState.isPaused && hasActiveSong && videoState.nowPlayingData && (
        <>
          <div className="absolute inset-0 z-[25] bg-black/50" />
          <PauseOverlay nowPlayingData={videoState.nowPlayingData} />
        </>
      )}

      {videoState.nowPlayingData && showTitle && hasActiveSong && (
        <div className="absolute top-4 left-4 z-50 bg-black p-4 rounded-lg text-white">
          <p className="font-bold">{videoState.nowPlayingData.title}</p>
          <p className="text-sm">Jozo</p>
        </div>
      )}

      <VolumeToastComponent volumeToast={volumeToast} />

      <PoweredByBadge
        show={showPoweredBy && hasActiveSong}
        onClick={openRoomModal}
      />

      {!isManagedHls && backupState.youtubeError &&
        !backupState.backupVideoReady &&
        !backupState.isLoadingBackup &&
        backupState.backupError &&
        !IS_DEV && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black z-50">
            <div className="rounded-full h-16 w-16 border-t-4 border-white">
              <img src={logo} alt="logo" className="w-full h-full" />
            </div>
            <p className="text-white mt-5 text-center max-w-md">
              Video không khả dụng! Vui lòng thử lại sau.
            </p>
          </div>
        )}

      {!isManagedHls && backupState.youtubeError &&
        !backupState.backupVideoReady &&
        backupState.isLoadingBackup &&
        !IS_DEV && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black z-50">
            <div className="rounded-full h-16 w-16 border-t-4 border-white">
              <img src={logo} alt="logo" className="w-full h-full" />
            </div>
            <p className="text-white mt-5 text-center max-w-md">
              Đang tải video...
            </p>
          </div>
        )}

      <RoomSelectModal
        open={showRoomModal}
        currentRoomId={roomId}
        onSelect={handleSelectRoom}
        onClose={closeRoomModal}
        onReconnect={roomId && !socketStatus.connected ? () => { setReconnectCooldown(true); socket?.connect(); } : undefined}
        reconnectDisabled={!socket || reconnectCooldown}
        reconnectMessage={reconnectCooldown ? "Đang thử kết nối…" : undefined}
      />
    </div>
  );
};

export default memo(VideoPlayer);
