import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

export type SeekRequest = {
  seconds: number;
  /** Bumped on every request so clicking the same timestamp twice still seeks. */
  nonce: number;
  /**
   * `false` positions the playhead without starting playback. Switching between
   * a song and its accompaniment has to carry the position across without
   * silently un-pausing a video the reader had paused.
   */
  autoplay?: boolean;
};

/** What the control bar drives the embed with (play/pause). */
export type PlayerHandle = {
  play(): void;
  pause(): void;
  /** Playhead position in seconds; 0 until the API is ready. */
  getCurrentTime(): number;
  /** Whether the embed is playing right now, as the embed itself reports it. */
  isPlaying(): boolean;
};

type Props = {
  videoId: string;
  seekRequest: SeekRequest | null;
  /**
   * Playhead position in seconds, reported a few times a second while the
   * player exists. Optional: leaving it out skips polling entirely, which is
   * what the production viewer does (tab-pinyinizer-ilg.9).
   */
  onTimeUpdate?: (seconds: number) => void;
  /** Playback started or stopped, including from the embed's own controls. */
  onPlayStateChange?: (playing: boolean) => void;
};

// Only the pieces of the IFrame API surface this component touches.
type YtPlayer = {
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  loadVideoById(videoId: string, startSeconds?: number): void;
  cueVideoById(videoId: string, startSeconds?: number): void;
  playVideo(): void;
  pauseVideo(): void;
  getCurrentTime(): number;
  getPlayerState(): number;
  destroy(): void;
};

// YT.PlayerState values this component reacts to.
const STATE_ENDED = 0;
const STATE_PLAYING = 1;
const STATE_PAUSED = 2;
const STATE_CUED = 5;

// Highlighting the line under the playhead only has to keep up with the eye,
// so the poll is 4Hz against a local value rather than the API's own event
// stream (tab-pinyinizer-ilg.9).
const TIME_POLL_MS = 250;

// The IFrame API installs itself as one global and reports readiness through a
// single global callback, so every player on the page has to share one load.
let apiPromise: Promise<void> | null = null;

function loadIframeApi(): Promise<void> {
  if (apiPromise) return apiPromise;

  apiPromise = new Promise<void>(resolve => {
    const w = window as any;
    if (w.YT?.Player) {
      resolve();
      return;
    }
    const previous = w.onYouTubeIframeAPIReady;
    w.onYouTubeIframeAPIReady = () => {
      previous?.();
      resolve();
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    document.head.appendChild(script);
  });

  return apiPromise;
}

function applySeek(player: YtPlayer, request: SeekRequest): void {
  player.seekTo(request.seconds, true);
  if (request.autoplay !== false) player.playVideo();
}

/**
 * YouTube embed driven through the IFrame Player API rather than a bare
 * `<iframe src=...>`: seeking with `?start=` would reload the embed and restart
 * playback, whereas the API lets a timestamp link seek the already-playing
 * video in place (tab-pinyinizer-0by).
 *
 * `playVideo()` is only ever called from a click handler, so the browser's
 * autoplay-with-sound policy is satisfied by that user gesture.
 *
 * One player serves every video the song declares (tab-pinyinizer-eun): a
 * source switch is a `loadVideoById` on the existing player, not a remount, so
 * the embed keeps the user activation it was created with and swapping between
 * a song and its accompaniment does not flash an empty frame.
 */
const YoutubePlayer = forwardRef<PlayerHandle, Props>(function YoutubePlayer(
  { videoId, seekRequest, onTimeUpdate, onPlayStateChange },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YtPlayer | null>(null);
  const readyRef = useRef(false);
  // The video the player is currently carrying, so a position request can be
  // told apart from a source switch by comparing it with the desired one.
  const loadedRef = useRef<string | null>(null);
  // The poll interval and the API's own callbacks are installed once, so they
  // read the current props through refs instead of through the closure of the
  // render that created them.
  const onTimeUpdateRef = useRef(onTimeUpdate);
  const onPlayStateChangeRef = useRef(onPlayStateChange);
  const targetRef = useRef<{ videoId: string; seekRequest: SeekRequest | null }>({ videoId, seekRequest });
  const pollEnabled = onTimeUpdate !== undefined;

  useImperativeHandle(ref, () => ({
    play() {
      if (!readyRef.current) return;
      playerRef.current?.playVideo();
    },
    pause() {
      if (!readyRef.current) return;
      playerRef.current?.pauseVideo();
    },
    getCurrentTime() {
      const player = playerRef.current;
      if (!readyRef.current || !player) return 0;
      return player.getCurrentTime();
    },
    // Read from the player rather than from the reported state: a blocked
    // autoplay never fires an event, so a stale UI state must not be able to
    // make the play/pause button a no-op.
    isPlaying() {
      const player = playerRef.current;
      if (!readyRef.current || !player) return false;
      return player.getPlayerState() === STATE_PLAYING;
    },
  }), []);

  // Declared before the effects that consume these refs: on the commit that
  // switches source, the desired video must already be visible to `syncPlayer`.
  useEffect(() => {
    targetRef.current = { videoId, seekRequest };
    onTimeUpdateRef.current = onTimeUpdate;
    onPlayStateChangeRef.current = onPlayStateChange;
  }, [videoId, seekRequest, onTimeUpdate, onPlayStateChange]);

  /**
   * Brings the player in line with the current props: a new video id is loaded
   * (starting where the pending request says), and a request for the video
   * already loaded is just a seek.
   */
  function syncPlayer(): void {
    const player = playerRef.current;
    if (!readyRef.current || !player) return;
    const target = targetRef.current;
    if (loadedRef.current !== target.videoId) {
      loadedRef.current = target.videoId;
      const seconds = target.seekRequest?.seconds ?? 0;
      if (target.seekRequest?.autoplay === false) player.cueVideoById(target.videoId, seconds);
      else player.loadVideoById(target.videoId, seconds);
      return;
    }
    if (target.seekRequest) applySeek(player, target.seekRequest);
  }

  useEffect(() => {
    if (!pollEnabled) return;
    const id = window.setInterval(() => {
      const player = playerRef.current;
      if (!readyRef.current || !player) return;
      onTimeUpdateRef.current?.(player.getCurrentTime());
    }, TIME_POLL_MS);
    return () => window.clearInterval(id);
  }, [pollEnabled]);

  // `syncPlayer` reads the desired video and request from refs, so the props in
  // the dependency list are what decide when it has work to do.
  useEffect(() => {
    syncPlayer();
  }, [videoId, seekRequest]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    readyRef.current = false;
    loadedRef.current = null;

    // The API replaces whatever element it is handed with an <iframe>. Giving it
    // a detached child instead of the React-owned host keeps React's DOM
    // bookkeeping intact once the player is torn down.
    const mount = document.createElement('div');
    host.appendChild(mount);

    loadIframeApi().then(() => {
      if (cancelled) return;
      const w = window as any;
      // A source switch that landed while the API was still loading is honoured
      // too: the player is created for whatever the latest props ask for.
      const initialVideoId = targetRef.current.videoId;
      loadedRef.current = initialVideoId;
      playerRef.current = new w.YT.Player(mount, {
        videoId: initialVideoId,
        width: '100%',
        height: '100%',
        playerVars: {
          enablejsapi: 1,
          origin: window.location.origin,
          rel: 0,
        },
        events: {
          onReady: () => {
            if (cancelled) return;
            readyRef.current = true;
            // Seeking before the player is ready would be dropped, so a
            // timestamp clicked during load is replayed here.
            const iframe = host.querySelector('iframe');
            if (iframe) {
              iframe.setAttribute(
                'allow',
                'accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture; web-share'
              );
            }
            onPlayStateChangeRef.current?.(false);
            syncPlayer();
          },
          onStateChange: (event: { data: number }) => {
            if (cancelled) return;
            // Buffering is neither: reporting it would make the control bar's
            // icon flicker on every stall.
            if (event.data === STATE_PLAYING) onPlayStateChangeRef.current?.(true);
            else if (event.data === STATE_PAUSED || event.data === STATE_ENDED || event.data === STATE_CUED) {
              onPlayStateChangeRef.current?.(false);
            }
          },
        },
      }) as YtPlayer;
    });

    return () => {
      cancelled = true;
      readyRef.current = false;
      loadedRef.current = null;
      try {
        playerRef.current?.destroy();
      } catch {
        // The player never finished constructing, so there is nothing to tear down.
      }
      playerRef.current = null;
      mount.remove();
    };
  }, []);

  return (
    <div
      ref={hostRef}
      className="w-full aspect-video rounded overflow-hidden bg-black [&_iframe]:w-full [&_iframe]:h-full"
    />
  );
});

export default YoutubePlayer;
