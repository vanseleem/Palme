var PROVIDER_ID = "imdbsu";
var PROVIDER_NAME = "imdb.su";
var EMBED_BASE = "https://embed.su"; // imdb.su redirects to this backend
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
var TMDB_API_KEY = "83d364331c40bfbe29858aeed82f45cc";
var FETCH_TIMEOUT_MS = 12000;

function log(m) { console.log("[" + PROVIDER_NAME + "] " + m); }

// ---------------------------------------------------------------- http helpers
function withTimeout(promise, ms, label) {
  if (typeof setTimeout !== "function") return promise;
  return new Promise(function(resolve, reject) {
    var done = false;
    var t = setTimeout(function() {
      if (!done) { done = true; reject(new Error((label || "request") + " timeout")); }
    }, ms);
    promise.then(function(v) {
      if (!done) { done = true; clearTimeout(t); resolve(v); }
    }, function(e) {
      if (!done) { done = true; clearTimeout(t); reject(e); }
    });
  });
}

function fetchText(url, headers, timeoutMs) {
  return withTimeout(
    fetch(url, { method: "GET", headers: headers || {}, redirect: "follow" }).then(function(r) {
      if (!r.ok) throw new Error("HTTP " + r.status + " for " + url.split("?")[0]);
      return r.text();
    }),
    timeoutMs || FETCH_TIMEOUT_MS,
    url.split("?")[0]
  );
}

function fetchJson(url, headers, timeoutMs) {
  return fetchText(url, headers, timeoutMs).then(function(t) {
    try { return JSON.parse(t); } catch (e) { throw new Error("invalid JSON from " + url.split("?")[0]); }
  });
}

// ---------------------------------------------------------------- TMDB metadata (for display title)
function fetchTmdbTitle(tmdbId, type, season, episode) {
  var url = "https://api.themoviedb.org/3/" + type + "/" + encodeURIComponent(tmdbId) +
    "?api_key=" + TMDB_API_KEY + "&language=en";
  return fetchJson(url, { "Accept": "application/json" }).then(function(data) {
    var title = type === "movie" ? (data.title || data.original_title) : (data.name || data.original_name);
    var year = type === "movie" ? (data.release_date || "") : (data.first_air_date || "");
    if (!title) title = "TMDB " + tmdbId;
    if (type === "movie") {
      return title + (year ? " (" + year.slice(0, 4) + ")" : "");
    }
    var p2 = function(n) { return n < 10 ? "0" + n : String(n); };
    return title + " S" + p2(season) + "E" + p2(episode);
  }).catch(function() {
    // Non-critical: fall back to a generic title if TMDB fails
    return type === "movie" ? ("TMDB " + tmdbId) : ("TMDB " + tmdbId + " S" + season + "E" + episode);
  });
}

// ---------------------------------------------------------------- embed.su extraction (from vidsrc-bypass)
// Decrypts the server hash from window.vConfig on the embed page.
function decodeServerHash(encryptedHash) {
  // Step 1: base64-decode the outer hash
  var first = atob(encryptedHash);
  // Step 2: split by '.', reverse each segment, then reverse the whole string
  var parts = first.split(".").map(function(s) { return s.split("").reverse().join(""); });
  var combined = parts.join("").split("").reverse().join("");
  // Step 3: base64-decode again → JSON array of servers
  var servers = JSON.parse(atob(combined));
  return servers.map(function(s) { return { name: s.name, hash: s.hash }; });
}

// Fetches the embed page, extracts vConfig, and returns the first server hash.
function getEmbedSuHash(tmdbId, type, season, episode) {
  var embedUrl;
  if (type === "tv") {
    embedUrl = EMBED_BASE + "/embed/tv/" + tmdbId + "/" + season + "/" + episode;
  } else {
    embedUrl = EMBED_BASE + "/embed/movie/" + tmdbId;
  }
  log("Embed page: " + embedUrl);

  return fetchText(embedUrl, { "User-Agent": UA }).then(function(html) {
    // Extract window.vConfig = JSON.parse(atob(`...`))
    var match = html.match(/window\.vConfig\s*=\s*JSON\.parse\(atob\(`(.+?)`\)\)/);
    if (!match || !match[1]) {
      throw new Error("vConfig not found — embed page structure may have changed.");
    }

    var decodedConfig = JSON.parse(atob(match[1]));
    if (!decodedConfig.hash) {
      throw new Error("No server hash inside vConfig.");
    }

    var servers = decodeServerHash(decodedConfig.hash);
    if (!servers.length) {
      throw new Error("No servers returned after hash decryption.");
    }

    log("Servers found: " + servers.map(function(s) { return s.name; }).join(", "));
    return servers[0].hash; // Use the first available server
  });
}

// Calls embed.su's /api/e/{hash} endpoint to get the final stream source.
function getEmbedSuStream(hash) {
  var apiUrl = EMBED_BASE + "/api/e/" + encodeURIComponent(hash);
  log("Stream API: " + apiUrl);

  return fetchJson(apiUrl, { "User-Agent": UA }).then(function(data) {
    if (!data || !data.source) {
      throw new Error("Stream API returned no source.");
    }

    return {
      url: data.source,
      format: data.format || "hls",
      subtitles: (data.subtitles || []).map(function(s) {
        return {
          url: s.file,
          language: String(s.label || "und").toLowerCase().slice(0, 2),
          name: s.label || "Subtitle"
        };
      })
    };
  });
}

// ---------------------------------------------------------------- stream builder
function buildStream(streamData, displayTitle) {
  var kind = "hls";
  var f = String(streamData.format || "").toLowerCase();
  if (f.indexOf("mp4") !== -1) kind = "mp4";
  else if (f.indexOf("dash") !== -1 || f.indexOf("mpd") !== -1) kind = "dash";

  var headers = {
    "User-Agent": UA,
    "Referer": EMBED_BASE + "/",
    "Origin": EMBED_BASE
  };

  return {
    name: PROVIDER_NAME + " Auto",
    title: displayTitle + " • Auto",
    url: streamData.url,
    quality: "Auto",
    size: "Unknown",
    type: kind,
    headers: headers,
    provider: PROVIDER_ID,
    subtitles: streamData.subtitles || []
  };
}

// ---------------------------------------------------------------- core
function getStreamsFor(tmdbId, type, season, episode) {
  return fetchTmdbTitle(tmdbId, type, season, episode).then(function(displayTitle) {
    log('Title: "' + displayTitle + '"');

    return getEmbedSuHash(tmdbId, type, season, episode).then(function(hash) {
      return getEmbedSuStream(hash).then(function(streamData) {
        var streams = [buildStream(streamData, displayTitle)];
        log("Returned " + streams.length + " stream(s)");
        return streams;
      });
    });
  });
}

// ---------------------------------------------------------------- entry point
function getStreams(tmdbId, mediaType, seasonNum, episodeNum) {
  var type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  var season = parseInt(seasonNum, 10) || 1;
  var episode = parseInt(episodeNum, 10) || 1;
  log("getStreams: " + tmdbId + " " + type + " S" + season + "E" + episode);

  return getStreamsFor(tmdbId, type, season, episode).catch(function(err) {
    log("Error: " + (err && err.message));
    return [];
  });
}

// ---------------------------------------------------------------- export (Nuvio-compatible)
module.exports = { getStreams: getStreams };
