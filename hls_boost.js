/*
 * HLS Boost — плагин для Lampa (desktop / web / Tizen / webOS / Android TV)
 *
 * Что делает для HLS (когда видео играет через программный плеер hls.js):
 *  1. Убирает 10-секундный обрыв загрузки сегментов видео. В Lampa таймаут для плейлиста
 *     по ошибке ставится на ВСЕ запросы, из-за этого медленный сегмент обрывается ->
 *     "fragLoadError" -> качается заново -> видео встаёт.
 *  2. Увеличивает буфер вперёд (по умолчанию 90с на ПК, 60с на ТВ; было 30с).
 *  3. Больше повторов при сетевых сбоях сегментов.
 *  4. Автовосстановление после фатальных ошибок сети/декодера вместо "шума" на экране.
 *  5. Прячет с экрана нефатальные ошибки (fragLoadError fatal [false] и т.п.) — они всё равно в журнале.
 *
 * Что делает для прямых видео (mp4/mkv по http/https без hls.js):
 *  6. Перехватывает сетевые ошибки <video> до обработчика Lampa и перезапускает загрузку
 *     на том же элементе с той же секунды с сохранением дорожек, субтитров и паузы.
 *  7. Сторож зависаний: если загрузка стоит без роста позиции и буфера дольше N секунд,
 *     перезапускает поток с текущей секунды (с лимитом попыток и отдачей ошибки Lampa после лимита).
 *
 * Журнал: Меню -> Консоль -> вкладка "HLS".
 * Настройки: Настройки -> HLS Boost.
 * Код в ES5, чтобы работал на старых телевизорах.
 */
(function () {
  'use strict';

  if (window.__hls_boost_loaded) return;
  window.__hls_boost_loaded = true;

  var VERSION = '1.1.0';

  // ---------------------------------------------------------------- настройки
  function storageField(name, def) {
    try {
      var v = window.Lampa && Lampa.Storage ? Lampa.Storage.field(name) : undefined;
      if (v === undefined || v === null || v === '') return def;
      return v;
    } catch (e) {
      return def;
    }
  }
  function isOn(name) {
    var v = storageField(name, true);
    return !(v === false || v === 'false');
  }
  function isTv() {
    try {
      var p = Lampa.Platform;
      return p.is('tizen') || p.is('webos') || p.is('orsay') || p.is('android') || p.is('netcast');
    } catch (e) {
      return false;
    }
  }
  function bufferSeconds() {
    var def = isTv() ? 60 : 90;
    var v = parseInt(storageField('hls_boost_buffer', 'auto'), 10);
    return v > 0 ? v : def;
  }
  function nativeStallSeconds() {
    var raw = storageField('hls_boost_native_stall', 'auto');
    if (raw === 'off' || raw === 'false' || raw === false || raw === 0 || raw === '0') return 0;
    var def = isTv() ? 20 : 15;
    var v = parseInt(raw, 10);
    return v >= 10 ? v : def;
  }

  // ---------------------------------------------------------------- журнал
  function log(msg) {
    if (!isOn('hls_boost_log')) return;
    try {
      console.log('HLS', msg);
    } catch (e) {}
  }
  function shortUrl(url) {
    try {
      var a = document.createElement('a');
      a.href = url;
      var path = a.pathname.length > 50 ? '...' + a.pathname.slice(-50) : a.pathname;
      return a.host + path;
    } catch (e) {
      return String(url).slice(0, 80);
    }
  }
  function bufferAhead(video) {
    try {
      var t = video.currentTime, b = video.buffered;
      for (var i = 0; i < b.length; i++) {
        if (t >= b.start(i) - 0.2 && t <= b.end(i)) return +(b.end(i) - t).toFixed(1);
      }
    } catch (e) {}
    return 0;
  }
  function mbit(bps) {
    return bps ? +(bps / 1000000).toFixed(2) : 0;
  }
  function isPlaylist(url) {
    return /\.m3u8?(\?|#|$)/i.test(String(url || ''));
  }

  // ---------------------------------------------------------------- конфиг hls.js
  function boostConfig(config) {
    var c = {};
    var k;
    if (config) for (k in config) if (Object.prototype.hasOwnProperty.call(config, k)) c[k] = config[k];
    if (!isOn('hls_boost_enabled')) return c;

    // 1. таймаут только для плейлистов, сегменты не обрываем
    var origSetup = c.xhrSetup;
    c.xhrSetup = function (xhr, url) {
      var r;
      if (origSetup) r = origSetup.call(this, xhr, url);
      if (!isPlaylist(url)) {
        try {
          xhr.timeout = 0;
        } catch (e) {}
        xhr.ontimeout = null;
      }
      return r;
    };

    // 2. буфер
    var buf = bufferSeconds();
    c.maxBufferLength = buf;
    c.maxMaxBufferLength = buf;
    c.maxBufferSize = Math.round(buf * 1.6 * 1000 * 1000); // ~12.8 Мбит/с на секунду буфера
    c.backBufferLength = isTv() ? 20 : 30; // просмотренное держим недолго, освобождаем память
    c.startFragPrefetch = true;

    // 3. повторы загрузки сегментов
    c.fragLoadPolicy = {
      "default": {
        maxTimeToFirstByteMs: 15000,
        maxLoadTimeMs: 120000,
        timeoutRetry: { maxNumRetry: 6, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 8, retryDelayMs: 1000, maxRetryDelayMs: 8000 }
      }
    };
    return c;
  }

  // ---------------------------------------------------------------- экземпляр
  function setupInstance(Orig, hls) {
    var E = Orig.Events;
    var ET = Orig.ErrorTypes || {};
    var recover_log = [];

    // 4. автовосстановление (наш обработчик регистрируется раньше, чем обработчик Lampa)
    hls.on(E.ERROR, function (event, d) {
      if (!d || !d.fatal || !isOn('hls_boost_enabled') || !isOn('hls_boost_recover')) return;
      if (!hls.media) return; // парсер манифеста, не плеер
      if (!hls.levels || !hls.levels.length) return; // манифест не загрузился — пусть Lampa переключит на резерв

      var now = Date.now();
      recover_log = recover_log.filter(function (r) {
        return now - r.t < 120000;
      });
      var same = recover_log.filter(function (r) {
        return r.type === d.type;
      }).length;

      if (d.type === ET.NETWORK_ERROR && same < 6) {
        recover_log.push({ t: now, type: d.type });
        d.fatal = false;
        d.boost_recovered = true;
        var delay = 1000 * (same + 1);
        log('RECOVER network #' + (same + 1) + ' (' + d.details + '), restart loading in ' + delay + 'ms');
        setTimeout(function () {
          try {
            if (hls.media) hls.startLoad();
          } catch (e) {}
        }, delay);
      } else if (d.type === ET.MEDIA_ERROR && same < 3) {
        recover_log.push({ t: now, type: d.type });
        d.fatal = false;
        d.boost_recovered = true;
        var media = hls.media;
        var pos = media.currentTime;
        var was_playing = !media.paused;
        log('RECOVER media #' + (same + 1) + ' (' + d.details + ') at t=' + pos.toFixed(1));
        try {
          if (same === 1 && hls.swapAudioCodec) hls.swapAudioCodec();
          hls.recoverMediaError();
        } catch (e) {}
        // после пересоздания MediaSource видео стоит на паузе и может сбросить позицию — возвращаем
        var restore = function () {
          hls.off(E.FRAG_BUFFERED, restore);
          try {
            if (Math.abs(media.currentTime - pos) > 1) media.currentTime = pos;
            if (was_playing && media.paused) {
              var p = media.play();
              if (p && p.catch) p.catch(function () {});
            }
          } catch (e) {}
        };
        (hls.__boost_on || hls.on).call(hls, E.FRAG_BUFFERED, restore);
      } else {
        log('RECOVER gave up: ' + d.type + '/' + d.details + ' (attempts in 2 min: ' + same + ')');
      }
    });

    // 5. прячем нефатальные ошибки от обработчика Lampa (иначе текст висит на экране)
    var origOn = hls.on;
    hls.__boost_on = origOn; // для собственных обработчиков плагина (их не фильтруем)
    hls.on = function (ev, fn, ctx) {
      if (ev === E.ERROR && typeof fn === 'function') {
        var wrapped = function (event, d) {
          if (d && !d.fatal && hls.media && isOn('hls_boost_enabled') && isOn('hls_boost_hide')) return;
          return fn.apply(this, arguments);
        };
        return origOn.call(this, ev, wrapped, ctx);
      }
      return origOn.apply(this, arguments);
    };

    // 6. журнал — начинаем, когда плеер привязан к видео
    var origAttach = hls.attachMedia;
    hls.attachMedia = function (media) {
      var r = origAttach.apply(this, arguments);
      if (hls.__boost_diag) return r; // повторная привязка после recoverMediaError — журнал уже идёт
      hls.__boost_diag = true;
      try {
        diagnostics(Orig, hls, media);
      } catch (e) {
        log('diag error ' + e.message);
      }
      return r;
    };
  }

  function diagnostics(Orig, hls, video) {
    var E = Orig.Events;
    var on = function (ev, fn) {
      (hls.__boost_on || hls.on).call(hls, ev, fn);
    };
    var started = Date.now();
    var stalls = 0, frag_errors = 0, stall_start = 0;
    var last_frag = null;

    var levelInfo = function (idx) {
      var l = hls.levels && hls.levels[idx];
      return l ? l.width + 'x' + l.height + '@' + mbit(l.bitrate) + 'Mb' : String(idx);
    };
    var state = function () {
      return 'buf=' + bufferAhead(video) + 's t=' + (video.currentTime || 0).toFixed(1) +
        ' bwEst=' + mbit(hls.bandwidthEstimate) + 'Mb lvl=' + levelInfo(hls.currentLevel);
    };

    log('==== START hls.js ' + Orig.version + ', plugin ' + VERSION + ', enabled=' + isOn('hls_boost_enabled') +
      ', maxBuffer=' + hls.config.maxBufferLength + 's backBuffer=' + hls.config.backBufferLength + 's ====');

    on(E.MANIFEST_PARSED, function (e, d) {
      log('MANIFEST ' + shortUrl(hls.url) + ' levels=' + d.levels.length + ' [' + d.levels.map(function (l, i) {
        return i + ':' + l.width + 'x' + l.height + '@' + mbit(l.bitrate) + 'Mb';
      }).join(', ') + ']');
    });
    on(E.FRAG_LOADING, function (e, d) {
      last_frag = d.frag;
    });
    on(E.FRAG_LOADED, function (e, d) {
      var f = d.frag, st = f.stats;
      if (!st || !st.loading) return;
      var ttfb = Math.round(st.loading.first - st.loading.start);
      var total = Math.round(st.loading.end - st.loading.start);
      var speed = total > 0 ? st.loaded * 8 / total / 1000 : 0;
      var dur = f.duration || 0;
      var ratio = dur ? total / 1000 / dur : 0;
      var flag = ratio > 1 ? ' !!SLOW' : ratio > 0.7 ? ' !slowish' : '';
      log('FRAG sn=' + f.sn + ' ' + (st.loaded / 1048576).toFixed(2) + 'MB dur=' + dur.toFixed(1) + 's ttfb=' + ttfb +
        'ms load=' + total + 'ms speed=' + speed.toFixed(2) + 'Mb ratio=' + ratio.toFixed(2) +
        (st.retry ? ' retry=' + st.retry : '') + flag + ' | ' + state());
    });
    on(E.ERROR, function (e, d) {
      if (d.details && d.details.indexOf('frag') === 0) frag_errors++;
      var p = ['ERROR ' + d.type + '/' + d.details + ' fatal=' + (d.boost_recovered ? 'true (recovering)' : d.fatal)];
      if (d.reason) p.push('reason=' + d.reason);
      if (d.error && d.error.message) p.push('msg=' + d.error.message);
      if (d.response) p.push('http=' + d.response.code);
      var f = d.frag || last_frag;
      if (f) {
        p.push('frag sn=' + f.sn);
        var st = d.stats || f.stats;
        if (st && st.loading) {
          p.push('loaded=' + (st.loaded / 1048576).toFixed(2) + 'MB elapsed=' +
            Math.round((st.loading.end || performance.now()) - st.loading.start) + 'ms retry=' + (st.retry || 0));
        }
      }
      p.push(state());
      log(p.join(' | '));
    });

    var onWaiting = function () {
      stall_start = Date.now();
      stalls++;
      log('STALL #' + stalls + ' ' + state() + (last_frag ? ' loadingFrag sn=' + last_frag.sn : ''));
    };
    var onPlaying = function () {
      if (stall_start) {
        log('RESUMED after ' + (Date.now() - stall_start) + 'ms | ' + state());
        stall_start = 0;
      }
    };
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);

    var timer = setInterval(function () {
      try {
        var q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
        if (q && q.totalVideoFrames) {
          log('QUALITY dropped=' + q.droppedVideoFrames + '/' + q.totalVideoFrames + ' | ' + state());
        }
      } catch (e) {}
    }, 30000);

    on(E.DESTROYING, function () {
      clearInterval(timer);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('playing', onPlaying);
      log('==== STOP after ' + Math.round((Date.now() - started) / 1000) + 's, stalls=' + stalls + ', fragErrors=' + frag_errors + ' ====');
    });
  }

  // ---------------------------------------------------------------- подмена window.Hls
  function wrap(Orig) {
    if (!Orig || Orig.__hls_boost) return Orig;

    var Boost = function (config) {
      var inst = new Orig(boostConfig(config));
      try {
        setupInstance(Orig, inst);
      } catch (e) {
        try {
          console.log('HLS', 'setup error ' + e.message);
        } catch (er) {}
      }
      return inst;
    };

    try {
      Object.setPrototypeOf(Boost, Orig);
    } catch (e) {}
    var skip = ['prototype', 'length', 'name', 'arguments', 'caller'];
    Object.getOwnPropertyNames(Orig).forEach(function (key) {
      if (skip.indexOf(key) >= 0) return;
      try {
        Object.defineProperty(Boost, key, Object.getOwnPropertyDescriptor(Orig, key));
      } catch (e) {}
    });
    Boost.prototype = Orig.prototype;
    Boost.__hls_boost = true;
    Boost.__original = Orig;
    return Boost;
  }

  function hookHls() {
    var current = window.Hls;
    if (current) {
      window.Hls = wrap(current);
      return;
    }
    // hls.js ещё не загружен — перехватываем момент, когда библиотека сама себя запишет в window.Hls
    var stored;
    try {
      Object.defineProperty(window, 'Hls', {
        configurable: true,
        enumerable: true,
        get: function () {
          return stored;
        },
        set: function (v) {
          stored = wrap(v);
        }
      });
    } catch (e) {
      // запасной вариант — проверяем периодически
      var tries = 0;
      var t = setInterval(function () {
        tries++;
        if (window.Hls && !window.Hls.__hls_boost) {
          window.Hls = wrap(window.Hls);
          clearInterval(t);
        } else if (tries > 120) clearInterval(t);
      }, 500);
    }
  }

  hookHls();

  // ---------------------------------------------------------------- автовосстановление прямых видео (mp4/mkv)
  var NATIVE_MAX_ATTEMPTS = 5;
  var NATIVE_WINDOW_MS = 120000;
  var NATIVE_DELAYS = [1000, 2000, 4000, 8000, 15000];
  var NATIVE_GUARD_MS = 20000;
  var nativeState = null;
  var destroyHooked = false;

  function isNativeEnabled() {
    return isOn('hls_boost_enabled') && isOn('hls_boost_native');
  }
  function getPlayerVideo() {
    try {
      return window.Lampa && Lampa.PlayerVideo && typeof Lampa.PlayerVideo.video === 'function'
        ? Lampa.PlayerVideo.video()
        : null;
    } catch (e) {
      return null;
    }
  }
  function isInDom(el) {
    if (!el) return false;
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    try {
      return Boolean(document.documentElement && document.documentElement.contains(el));
    } catch (e) {
      return true;
    }
  }
  function toPlayUrl(url) {
    var u = String(url || '');
    try {
      if (window.Lampa && Lampa.Torserver && typeof Lampa.Torserver.toPlayUrl === 'function') {
        u = Lampa.Torserver.toPlayUrl(u);
      }
    } catch (e) {}
    return u.replace(/([?&])preload(?=&|#|$)/, '$1play');
  }
  function normalizeSrc(url) {
    return toPlayUrl(url).replace(/#.*$/, '');
  }
  function isDirectVideo(el) {
    if (!el || el.tagName !== 'VIDEO' || el.destroy) return false;
    if (el !== getPlayerVideo()) return false;
    var attr = el.getAttribute('src');
    if (!attr) return false;
    var src = el.src || attr;
    if (!/^https?:\/\//i.test(src)) return false;
    if (src.indexOf('/gst/') !== -1) return false;
    return true;
  }
  function bufferedEndNear(video, t) {
    try {
      var b = video.buffered;
      var best = 0;
      for (var i = 0; i < b.length; i++) {
        var s = b.start(i);
        var e = b.end(i);
        if (e >= t - 0.5 && s <= t + 2.0 && e > best) best = e;
      }
      return best;
    } catch (err) {
      return 0;
    }
  }
  function clearRecoveryTimers(st) {
    if (!st) return;
    if (st.retryTimer) {
      clearTimeout(st.retryTimer);
      st.retryTimer = null;
    }
    if (st.guardTimer) {
      clearTimeout(st.guardTimer);
      st.guardTimer = null;
    }
  }
  function stopStallWatch(st) {
    if (!st) return;
    if (st.stallTimer) {
      clearInterval(st.stallTimer);
      st.stallTimer = null;
    }
    st.stallSince = 0;
  }
  function resetNativeState() {
    if (nativeState) {
      clearRecoveryTimers(nativeState);
      stopStallWatch(nativeState);
    }
    nativeState = null;
  }
  function ensureDestroyHook() {
    if (destroyHooked) return;
    try {
      if (window.Lampa && Lampa.PlayerVideo && Lampa.PlayerVideo.listener &&
          typeof Lampa.PlayerVideo.listener.follow === 'function') {
        destroyHooked = true;
        Lampa.PlayerVideo.listener.follow('destroy', function () {
          resetNativeState();
        });
      }
    } catch (e) {}
  }
  function getNativeState(video) {
    ensureDestroyHook();
    var rawSrc = video.src || video.getAttribute('src') || '';
    var norm = normalizeSrc(rawSrc);
    if (!nativeState || nativeState.video !== video || (norm && nativeState.normSrc && nativeState.normSrc !== norm)) {
      resetNativeState();
      nativeState = {
        video: video,
        baseSrc: rawSrc,
        normSrc: norm,
        started: false,
        hadFiniteDuration: false,
        lastTime: 0,
        userPaused: false,
        gaveUp: false,
        recovering: false,
        reloadingNow: false,
        recoverStartedAt: 0,
        seekIssued: false,
        seekDone: false,
        reloadLoadedData: false,
        swallowLoadedData: false,
        isLive: false,
        targetPos: 0,
        actualDest: 0,
        wantPlay: true,
        hadAudioTracks: false,
        allAudioDisabled: false,
        savedAudioIdx: -1,
        savedTextTracks: [],
        savedRate: 1,
        attempts: [],
        retryTimer: null,
        guardTimer: null,
        stallTimer: null,
        stallSince: 0,
        stallLastTime: 0,
        stallLastBufEnd: 0
      };
    }
    return nativeState;
  }
  function translateLampa(key, fallback) {
    try {
      if (window.Lampa && Lampa.Lang && typeof Lampa.Lang.translate === 'function') {
        var t = Lampa.Lang.translate(key);
        if (t && t !== key) return t;
      }
    } catch (e) {}
    return fallback;
  }
  function formatLampaError(mediaError, fallbackMsg) {
    if (mediaError && typeof mediaError.code !== 'undefined') {
      var msg = String(mediaError.message || '').toUpperCase();
      if (mediaError.code === 3) return translateLampa('player_error_one', 'Ошибка декодирования');
      if (mediaError.code === 4) return translateLampa('player_error_two', 'Формат не поддерживается или источник недоступен');
      return 'code [' + mediaError.code + '] details [' + msg + ']';
    }
    return fallbackMsg || 'code [2] details [NETWORK STALL TIMEOUT]';
  }
  function snapshotPlaybackState(video, st) {
    var dur = video.duration;
    if (dur > 0 && isFinite(dur)) st.hadFiniteDuration = true;
    st.isLive = !st.hadFiniteDuration;
    var pos = video.currentTime > 0 ? video.currentTime : (st.lastTime || 0);
    st.targetPos = st.isLive ? 0 : pos;
    st.wantPlay = !st.userPaused;
    st.savedRate = video.playbackRate || 1;

    st.hadAudioTracks = false;
    st.allAudioDisabled = false;
    st.savedAudioIdx = -1;
    try {
      if (video.audioTracks && video.audioTracks.length) {
        st.hadAudioTracks = true;
        for (var i = 0; i < video.audioTracks.length; i++) {
          if (video.audioTracks[i].enabled || video.audioTracks[i].selected) {
            st.savedAudioIdx = i;
            break;
          }
        }
        if (st.savedAudioIdx === -1) st.allAudioDisabled = true;
      }
    } catch (e) {}

    st.savedTextTracks = [];
    try {
      if (video.textTracks && video.textTracks.length) {
        for (var j = 0; j < video.textTracks.length; j++) {
          st.savedTextTracks.push({
            mode: video.textTracks[j].mode,
            selected: Boolean(video.textTracks[j].selected)
          });
        }
      }
    } catch (e) {}
  }
  function restoreTracksAndRate(video, st) {
    try {
      if (st.savedRate && st.savedRate !== 1 && video.playbackRate !== st.savedRate) {
        video.playbackRate = st.savedRate;
      }
    } catch (e) {}

    try {
      if (st.hadAudioTracks && video.audioTracks && video.audioTracks.length) {
        var idx = st.savedAudioIdx;
        if (st.allAudioDisabled) {
          for (var k = 0; k < video.audioTracks.length; k++) {
            video.audioTracks[k].enabled = false;
            video.audioTracks[k].selected = false;
          }
        } else if (idx >= 0 && idx < video.audioTracks.length) {
          for (var i = 0; i < video.audioTracks.length; i++) {
            var on = i === idx;
            video.audioTracks[i].enabled = on;
            video.audioTracks[i].selected = on;
          }
        }
      }
    } catch (e) {}

    try {
      if (st.savedTextTracks.length && video.textTracks && video.textTracks.length) {
        var count = Math.min(st.savedTextTracks.length, video.textTracks.length);
        for (var j = 0; j < count; j++) {
          video.textTracks[j].mode = st.savedTextTracks[j].mode;
          video.textTracks[j].selected = st.savedTextTracks[j].selected;
        }
      }
    } catch (e) {}
  }
  function refreshLampaTrackLists(video) {
    try {
      if (!window.Lampa || !Lampa.PlayerVideo || !Lampa.PlayerVideo.listener) return;
      if (video.audioTracks && video.audioTracks.length) {
        var tr = [];
        for (var i = 0; i < video.audioTracks.length; i++) {
          video.audioTracks[i].selected = Boolean(video.audioTracks[i].enabled);
          tr.push(video.audioTracks[i]);
        }
        Lampa.PlayerVideo.listener.send('tracks', { tracks: tr });
      }
      if (!video.customSubs && video.textTracks && video.textTracks.length) {
        var sb = [];
        for (var j = 0; j < video.textTracks.length; j++) {
          video.textTracks[j].selected = video.textTracks[j].mode === 'showing';
          sb.push(video.textTracks[j]);
        }
        Lampa.PlayerVideo.listener.send('subs', { subs: sb });
      }
    } catch (e) {}
  }
  function giveUpNative(video, st, reason, mediaError) {
    var count = st.attempts.length;
    var errText = formatLampaError(mediaError, 'code [2] details [' + String(reason || 'RECOVERY FAILED').toUpperCase() + ']');
    clearRecoveryTimers(st);
    stopStallWatch(st);
    st.recovering = false;
    st.seekIssued = false;
    st.seekDone = false;
    st.reloadLoadedData = false;
    st.gaveUp = true;
    log('NATIVE GAVE UP after ' + count + ' attempts: ' + errText);
    try {
      if (window.Lampa && Lampa.PlayerVideo && Lampa.PlayerVideo.listener) {
        Lampa.PlayerVideo.listener.send('error', { error: errText, fatal: true });
      }
    } catch (e) {}
    if (!mediaError && video === getPlayerVideo()) {
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch (e) {}
    }
  }
  function triggerNativeRecovery(video, st, reason, mediaError) {
    if (st.gaveUp) return;
    var now = Date.now();
    var recent = [];
    for (var i = 0; i < st.attempts.length; i++) {
      if (now - st.attempts[i] < NATIVE_WINDOW_MS) recent.push(st.attempts[i]);
    }
    st.attempts = recent;

    if (st.attempts.length >= NATIVE_MAX_ATTEMPTS) {
      giveUpNative(video, st, reason, mediaError);
      return;
    }

    if (!st.recovering) {
      snapshotPlaybackState(video, st);
      st.recovering = true;
      st.recoverStartedAt = now;
    }

    clearRecoveryTimers(st);
    stopStallWatch(st);
    st.seekIssued = false;
    st.seekDone = false;
    st.reloadLoadedData = false;

    st.attempts.push(now);
    var attemptNum = st.attempts.length;
    var delay = NATIVE_DELAYS[attemptNum - 1] || 15000;

    if (reason === 'error') {
      var code = mediaError ? mediaError.code : 0;
      var msg = mediaError && mediaError.message ? ' (' + mediaError.message + ')' : '';
      log('NATIVE ERROR code=' + code + msg + ' t=' + st.targetPos.toFixed(1) +
        ' attempt=' + attemptNum + '/' + NATIVE_MAX_ATTEMPTS + ' retryIn=' + delay + 'ms');
    } else if (reason === 'timeout') {
      log('NATIVE ERROR timeout waiting for reload t=' + st.targetPos.toFixed(1) +
        ' attempt=' + attemptNum + '/' + NATIVE_MAX_ATTEMPTS + ' retryIn=' + delay + 'ms');
    }

    st.retryTimer = setTimeout(function () {
      st.retryTimer = null;
      if (!st.recovering || st !== nativeState || video !== getPlayerVideo() || !isInDom(video) || !isNativeEnabled()) {
        resetNativeState();
        return;
      }
      var reloadUrl = toPlayUrl(st.baseSrc);
      st.baseSrc = reloadUrl;
      st.normSrc = normalizeSrc(reloadUrl);
      st.seekIssued = false;
      st.seekDone = false;
      st.reloadLoadedData = false;
      st.swallowLoadedData = true;

      log('NATIVE RELOAD at t=' + st.targetPos.toFixed(1) + ' attempt=' + attemptNum + '/' +
        NATIVE_MAX_ATTEMPTS + ' url=' + shortUrl(reloadUrl));

      st.guardTimer = setTimeout(function () {
        st.guardTimer = null;
        if (!st.recovering || st !== nativeState || video !== getPlayerVideo() || !isInDom(video)) {
          resetNativeState();
          return;
        }
        triggerNativeRecovery(video, st, 'timeout', null);
      }, NATIVE_GUARD_MS);

      st.reloadingNow = true;
      try {
        video.src = reloadUrl;
        video.load();
      } catch (err) {
        st.reloadingNow = false;
        triggerNativeRecovery(video, st, 'timeout', null);
        return;
      }
      st.reloadingNow = false;
    }, delay);
  }
  function completeNativeRecovery(video, st) {
    if (!st.recovering) return;
    clearRecoveryTimers(st);
    stopStallWatch(st);
    restoreTracksAndRate(video, st);
    refreshLampaTrackLists(video);

    var elapsed = Date.now() - (st.recoverStartedAt || Date.now());
    var wantPlay = st.wantPlay;
    st.recovering = false;
    st.seekIssued = false;
    st.seekDone = false;
    st.reloadLoadedData = false;
    if (video.currentTime > 0) st.lastTime = video.currentTime;

    log('NATIVE RESUMED after ' + elapsed + 'ms at t=' + (video.currentTime || 0).toFixed(1) +
      (wantPlay ? '' : ' (paused)'));

    if (wantPlay) {
      try {
        var p = video.play();
        if (p && typeof p.then === 'function' && p['catch']) {
          p['catch'](function () {});
        }
      } catch (e) {}
    }
  }
  function startStallWatch(video, st, resetClock) {
    if (!isNativeEnabled() || !st.started || st.recovering || st.gaveUp) return;
    var limitSec = nativeStallSeconds();
    if (limitSec <= 0) return;
    if (st.userPaused || (video.paused && !video.seeking) || video.ended) return;

    var now = Date.now();
    var cur = video.currentTime || 0;
    var buf = bufferedEndNear(video, cur);
    if (!st.stallTimer || resetClock) {
      st.stallSince = now;
      st.stallLastTime = cur;
      st.stallLastBufEnd = buf;
    }
    if (st.stallTimer) return;

    st.stallTimer = setInterval(function () {
      if (st !== nativeState || !isDirectVideo(video) || !isInDom(video) || !isNativeEnabled() || st.recovering || st.gaveUp) {
        stopStallWatch(st);
        return;
      }
      var maxSec = nativeStallSeconds();
      if (maxSec <= 0 || st.userPaused || (video.paused && !video.seeking) || video.ended) {
        stopStallWatch(st);
        return;
      }
      var tNow = Date.now();
      var cTime = video.currentTime || 0;
      var bEnd = bufferedEndNear(video, cTime);

      if (Math.abs(cTime - st.stallLastTime) > 0.05 || bEnd > st.stallLastBufEnd + 0.05) {
        st.stallLastTime = cTime;
        st.stallLastBufEnd = bEnd;
        st.stallSince = tNow;
        return;
      }

      var waitedSec = (tNow - st.stallSince) / 1000;
      if (waitedSec >= maxSec) {
        stopStallWatch(st);
        log('NATIVE STALL ' + Math.round(waitedSec) + 's at t=' + cTime.toFixed(1) + ' buf=' + bufferAhead(video) + 's');
        triggerNativeRecovery(video, st, 'stall', null);
      }
    }, 1000);
  }
  function onNativeCapture(e) {
    var el = e && e.target;
    if (!el || el.tagName !== 'VIDEO') return;

    var playerVideo = getPlayerVideo();
    if (!playerVideo || el !== playerVideo) return;

    var type = e.type;

    // Если плеер уничтожается (Lampa убрала атрибут src) — сбрасываем состояние и не мешаем
    if (!el.getAttribute('src')) {
      if (nativeState && nativeState.video === el && !nativeState.reloadingNow) {
        resetNativeState();
      }
      return;
    }

    if (!isDirectVideo(el)) return;
    var st = getNativeState(el);
    if (st.gaveUp) return;

    // Режим активного восстановления: глушим события от Lampa и ведём перезагрузку сами
    if (st.recovering) {
      if (type === 'error') {
        var rErr = el.error;
        var rMsg = String((rErr && rErr.message) || '').toUpperCase();
        if (rMsg.indexOf('EMPTY SRC') !== -1) return;
        e.stopImmediatePropagation();
        if (st.retryTimer) return; // уже ждём отложенную попытку
        clearRecoveryTimers(st);
        if (rErr && rErr.code === 3) {
          giveUpNative(el, st, 'error', rErr);
        } else {
          triggerNativeRecovery(el, st, 'error', rErr);
        }
        return;
      }

      if (type === 'loadedmetadata') {
        e.stopImmediatePropagation();
        restoreTracksAndRate(el, st);
        var live = !(el.duration > 0 && isFinite(el.duration));
        st.seekIssued = true;
        if (!live && st.targetPos > 0) {
          var maxPos = el.duration > 1 ? Math.max(0, el.duration - 0.5) : el.duration;
          st.actualDest = Math.min(st.targetPos, maxPos);
          st.seekDone = false;
          try {
            el.currentTime = st.actualDest;
          } catch (err) {}
        } else {
          st.actualDest = 0;
          st.seekDone = true;
        }
        if (st.seekDone && st.reloadLoadedData) completeNativeRecovery(el, st);
        return;
      }

      if (type === 'loadeddata') {
        e.stopImmediatePropagation();
        st.swallowLoadedData = false;
        st.reloadLoadedData = true;
        if (st.seekIssued && !el.seeking && (st.actualDest <= 0 || Math.abs(el.currentTime - st.actualDest) <= 1.5)) {
          st.seekDone = true;
        }
        if (st.seekDone && st.reloadLoadedData) completeNativeRecovery(el, st);
        return;
      }

      if (type === 'seeked') {
        e.stopImmediatePropagation();
        if (st.seekIssued && (st.actualDest <= 0 || Math.abs(el.currentTime - st.actualDest) < 10 || el.currentTime > 0)) {
          st.seekDone = true;
          if (st.reloadLoadedData || el.readyState >= 2) {
            st.reloadLoadedData = true;
            completeNativeRecovery(el, st);
          }
        }
        return;
      }

      if (type === 'canplay') {
        e.stopImmediatePropagation();
        if (st.seekIssued && !el.seeking && (st.actualDest <= 0 || Math.abs(el.currentTime - st.actualDest) <= 1.5)) {
          st.seekDone = true;
          if (st.reloadLoadedData) completeNativeRecovery(el, st);
        }
        return;
      }

      if (type === 'waiting') {
        if (!st.wantPlay) e.stopImmediatePropagation();
        return;
      }

      if (type === 'progress') {
        return;
      }

      // loadstart, emptied, abort, durationchange, timeupdate, ended, pause, play, seeking, stalled
      e.stopImmediatePropagation();
      return;
    }

    // Обычное воспроизведение (не в режиме восстановления)
    if (type === 'loadeddata' && st.swallowLoadedData) {
      st.swallowLoadedData = false;
      e.stopImmediatePropagation();
      return;
    }
    if (!isNativeEnabled()) return;

    if (type === 'loadeddata') {
      if (!st.started) {
        st.started = true;
        if (el.duration > 0 && isFinite(el.duration)) st.hadFiniteDuration = true;
        log('NATIVE START ' + shortUrl(st.baseSrc) + ' dur=' + (isFinite(el.duration) ? Math.round(el.duration) + 's' : 'live'));
      }
      return;
    }

    if (type === 'play' || type === 'playing') {
      st.userPaused = false;
      if (el.currentTime > 0) {
        st.started = true;
        st.lastTime = el.currentTime;
      }
      if (type === 'playing') stopStallWatch(st);
      return;
    }

    if (type === 'pause') {
      if (!el.error && !el.ended) {
        st.userPaused = true;
        stopStallWatch(st);
      }
      return;
    }

    if (type === 'timeupdate') {
      if (el.duration > 0 && isFinite(el.duration)) st.hadFiniteDuration = true;
      if (el.currentTime > 0) {
        st.started = true;
        st.lastTime = el.currentTime;
      }
      return;
    }

    if (type === 'seeking') {
      if (st.started) {
        st.lastTime = el.currentTime || 0;
        startStallWatch(el, st, true);
      }
      return;
    }

    if (type === 'waiting' || type === 'stalled') {
      if (st.started) startStallWatch(el, st, false);
      return;
    }

    if (type === 'ended') {
      stopStallWatch(st);
      return;
    }

    if (type === 'error') {
      var err = el.error;
      if (!err || typeof err.code === 'undefined') return;
      var msg = String(err.message || '').toUpperCase();
      if (msg.indexOf('EMPTY SRC') !== -1) return;

      // Ошибки на самом старте (видео ещё не играло) не перехватываем — отдаём Lampa / резерву / mulabar
      var alreadyPlayed = st.started || el.currentTime > 0;
      if (!alreadyPlayed) return;

      // MEDIA_ERR_NETWORK (2) и MEDIA_ERR_SRC_NOT_SUPPORTED (4, если поток уже играл) восстанавливаем
      if (err.code === 2 || err.code === 4) {
        e.stopImmediatePropagation();
        triggerNativeRecovery(el, st, 'error', err);
      }
    }
  }

  function hookNativeVideo() {
    if (!document || !document.addEventListener) return;
    var events = [
      'loadstart', 'emptied', 'abort', 'durationchange', 'loadedmetadata',
      'loadeddata', 'canplay', 'playing', 'play', 'pause', 'waiting',
      'stalled', 'seeking', 'seeked', 'timeupdate', 'progress', 'ended', 'error'
    ];
    for (var i = 0; i < events.length; i++) {
      document.addEventListener(events[i], onNativeCapture, true);
    }
  }

  hookNativeVideo();

  // ---------------------------------------------------------------- меню настроек
  function addSettings() {
    if (!window.Lampa || !Lampa.SettingsApi) return;
    Lampa.SettingsApi.addComponent({
      component: 'hls_boost',
      name: 'HLS Boost',
      icon: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>'
    });
    Lampa.SettingsApi.addParam({
      component: 'hls_boost',
      param: { name: 'hls_boost_enabled', type: 'trigger', "default": true },
      field: { name: 'Включить улучшения', description: 'Без обрыва сегментов, больший буфер и повторы. Работает для метода HLS «Программный».' }
    });
    Lampa.SettingsApi.addParam({
      component: 'hls_boost',
      param: {
        name: 'hls_boost_buffer',
        type: 'select',
        values: { auto: 'Авто (ПК 90с, ТВ 60с)', 30: '30 секунд', 60: '60 секунд', 90: '90 секунд', 120: '2 минуты', 180: '3 минуты' },
        "default": 'auto'
      },
      field: { name: 'Буфер вперёд', description: 'Сколько видео загружать заранее. На ТВ много не ставьте — мало памяти.' }
    });
    Lampa.SettingsApi.addParam({
      component: 'hls_boost',
      param: { name: 'hls_boost_recover', type: 'trigger', "default": true },
      field: { name: 'Автовосстановление', description: 'При обрыве сети или ошибке декодера перезапускать загрузку, а не останавливать видео.' }
    });
    Lampa.SettingsApi.addParam({
      component: 'hls_boost',
      param: { name: 'hls_boost_hide', type: 'trigger', "default": true },
      field: { name: 'Скрывать нефатальные ошибки', description: 'Не показывать на экране «fragLoadError fatal [false]» и подобное.' }
    });
    Lampa.SettingsApi.addParam({
      component: 'hls_boost',
      param: { name: 'hls_boost_native', type: 'trigger', "default": true },
      field: { name: 'Восстановление прямых видео (mp4/mkv)', description: 'При обрыве сети перезапускать прямое видео с той же секунды без «шума» и сброса дорожек.' }
    });
    Lampa.SettingsApi.addParam({
      component: 'hls_boost',
      param: {
        name: 'hls_boost_native_stall',
        type: 'select',
        values: { auto: 'Авто (ПК 15с, ТВ 20с)', 10: '10 секунд', 15: '15 секунд', 20: '20 секунд', 30: '30 секунд', off: 'Выкл.' },
        "default": 'auto'
      },
      field: { name: 'Перезапуск при зависании через', description: 'Если прямое видео крутит загрузку без прогресса позиции и буфера дольше этого времени.' }
    });
    Lampa.SettingsApi.addParam({
      component: 'hls_boost',
      param: { name: 'hls_boost_log', type: 'trigger', "default": true },
      field: { name: 'Журнал', description: 'Писать скорость сегментов, остановки и восстановление в Меню → Консоль → HLS.' }
    });
  }

  var settingsAdded = false;
  function tryAddSettings() {
    if (settingsAdded || !window.Lampa || !Lampa.SettingsApi) return;
    settingsAdded = true;
    addSettings();
  }

  try {
    tryAddSettings();
    if (!settingsAdded && window.Lampa && Lampa.Listener && typeof Lampa.Listener.follow === 'function') {
      Lampa.Listener.follow('app', function (e) {
        if (e && e.type === 'ready') {
          try {
            tryAddSettings();
          } catch (err) {}
        }
      });
    }
  } catch (e) {
    try {
      console.log('HLS', 'settings error ' + e.message);
    } catch (er) {}
  }

  try {
    console.log('HLS', 'HLS Boost ' + VERSION + ' loaded, hls.js ' + (window.Hls ? 'hooked' : 'waiting') +
      ', tv=' + isTv() + ', buffer=' + bufferSeconds() + 's, native=' + isOn('hls_boost_native') +
      ', nativeStall=' + nativeStallSeconds() + 's');
  } catch (e) {}
})();