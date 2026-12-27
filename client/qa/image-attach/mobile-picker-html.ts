import {
  QA_IMAGE_ACCEPT,
  QA_IMAGE_MAX_COUNT,
  QA_IMAGE_MAX_JSON_BYTES,
  QA_IMAGE_MAX_SOURCE_FILE_BYTES,
  QA_IMAGE_MIME_TYPES,
} from "../../../shared/qa-images.ts";

/**
 * R185 手机端 HtmlFrame 内文档（fragment）。
 *
 * Paseo 的 HtmlFrame 会自动前置 doctype、CSP、viewport 与 bootstrap；本函数只返回
 * <style> + <label><svg/input type=file multiple></label> + <script> 片段，不引用任何外部资源。
 * 脚本只用内联 JS、blob:/data: 图片解码，不写日志、不持久化、不把原文带出帧外。
 * v0.8.12：生成的 24x24 细线图标落在 40x40 label/input 热区内，底板与前景只用调用方传入的宿主主题令牌
 * （Plan A：surface0 同底色 + foregroundMuted/foreground，不再使用 accent 深色块）。
 */

export const QA_IMAGE_MOBILE_MAX_EDGE = 1600;
export const QA_IMAGE_MOBILE_MIN_EDGE = 320;
export const QA_IMAGE_MOBILE_JPEG_QUALITIES = [0.86, 0.78, 0.68, 0.58, 0.48, 0.4] as const;
/** 与宿主 MAX_SOURCE_PIXELS 对齐：超过 50MP 的源图不送入 canvas，避免 WebView 内存峰值。 */
export const QA_IMAGE_MOBILE_MAX_SOURCE_PIXELS = 50_000_000;

export interface QaImagePickerColors {
  /** 40x40 图标底板，来自宿主 theme.colors.surface0（与输入框同底色；JPEG 透明底铺色也用 surface0）。 */
  readonly background: string;
  /** 24x24 线条图标，来自宿主 theme.colors.foregroundMuted（已选图时可切 foreground）。 */
  readonly foreground: string;
  /** JPEG 重编码时透明像素的铺底色，来自宿主 theme.colors.surface0。 */
  readonly matte: string;
}

export interface QaImagePickerHtmlOptions {
  readonly token: string;
  readonly colors: QaImagePickerColors;
  readonly maxJsonBytes?: number;
  readonly maxSourceBytes?: number;
  readonly maxCount?: number;
  readonly maxEdge?: number;
  readonly minEdge?: number;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{1,128}$/;
// 宿主主题可能是 #hex、rgb()/rgba()、hsl()；只放行 CSS 颜色字符，禁止 ; { } < > 引号等注入字符。
const CSS_COLOR_RE = /^[#a-zA-Z0-9(),.%\s/-]{1,96}$/;

function assertColor(value: string, label: string): string {
  if (typeof value !== "string" || !CSS_COLOR_RE.test(value)) {
    throw new Error(`invalid qa image picker color: ${label}`);
  }
  return value.trim();
}

const PICKER_SCRIPT = String.raw`(function () {
  "use strict";
  var CONFIG = __QA_IMAGE_CONFIG__;
  var input = document.getElementById("qa-file");
  var label = document.getElementById("qa-pick");
  if (!input || !label) return;

  var MIMES = CONFIG.mimeTypes;
  var MAX_JSON = CONFIG.maxJsonBytes;
  var MAX_SOURCE = CONFIG.maxSourceBytes;
  var MAX_COUNT = CONFIG.maxCount;
  var MAX_EDGE = CONFIG.maxEdge;
  var MIN_EDGE = CONFIG.minEdge;
  var MAX_PIXELS = CONFIG.maxSourcePixels;
  var QUALITIES = CONFIG.jpegQualities;
  var TOKEN = CONFIG.token;
  var MATTE = CONFIG.matte;
  var busy = false;

  function utf8Length(text) {
    var bytes = 0;
    for (var index = 0; index < text.length; index += 1) {
      var code = text.charCodeAt(index);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; index += 1; }
      else bytes += 3;
    }
    return bytes;
  }

  function post(message) {
    var text;
    try { text = JSON.stringify(message); } catch (e) { return false; }
    if (utf8Length(text) > MAX_JSON) return false;
    try {
      window.parent.postMessage(message, "*");
      return true;
    } catch (e) {
      try {
        if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
          window.ReactNativeWebView.postMessage(text);
          return true;
        }
      } catch (e2) {}
      return false;
    }
  }

  function sendStart(total) {
    return post({ v: 1, token: TOKEN, type: "start", total: total });
  }

  function sendCancel() {
    return post({ v: 1, token: TOKEN, type: "cancel" });
  }

  function sendError(code) {
    return post({ v: 1, token: TOKEN, type: "error", code: code });
  }

  function imageEnvelope(name, mimeType, data) {
    return {
      v: 1, token: TOKEN, type: "image", name: name,
      mimeType: mimeType, data: data
    };
  }

  function envelopeBytes(name, mimeType, data) {
    return utf8Length(JSON.stringify(imageEnvelope(name, mimeType, data)));
  }

  function sendImage(name, mimeType, data) {
    if (envelopeBytes(name, mimeType, data) > MAX_JSON) return false;
    return post(imageEnvelope(name, mimeType, data));
  }

  function normalizeMime(raw) {
    if (typeof raw !== "string") return null;
    var value = raw.split(";")[0].replace(/^\s+|\s+$/g, "").toLowerCase();
    if (value === "image/jpg") value = "image/jpeg";
    for (var i = 0; i < MIMES.length; i += 1) {
      if (MIMES[i] === value) return value;
    }
    return null;
  }

  function mimeFromName(raw) {
    var lower = String(raw || "").toLowerCase();
    var dot = lower.lastIndexOf(".");
    if (dot < 0 || dot === lower.length - 1) return null;
    var ext = lower.slice(dot + 1);
    if (ext === "png") return "image/png";
    if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
    if (ext === "webp") return "image/webp";
    if (ext === "gif") return "image/gif";
    return null;
  }

  function friendlyName(raw) {
    var text = String(raw == null ? "" : raw);
    var parts = text.split(/[\\/]/);
    var name = "";
    for (var i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i].replace(/^\s+|\s+$/g, "").length > 0) { name = parts[i]; break; }
    }
    name = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\s+|\s+$/g, "");
    if (name.length === 0 || name === "." || name === "..") return "图片";
    var chars = Array.from(name);
    if (chars.length > 80) name = chars.slice(0, 80).join("");
    return name.length > 0 ? name : "图片";
  }

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url;
      try { url = URL.createObjectURL(file); } catch (e) { reject(e); return; }
      var img = new Image();
      var done = false;
      function finish(ok) {
        if (done) return;
        done = true;
        try { URL.revokeObjectURL(url); } catch (e) {}
        if (ok) resolve(img); else reject(new Error("decode"));
      }
      img.onload = function () {
        var width = img.naturalWidth || img.width || 0;
        var height = img.naturalHeight || img.height || 0;
        finish(width > 0 && height > 0);
      };
      img.onerror = function () { finish(false); };
      try { img.src = url; } catch (e) { finish(false); }
    });
  }

  function decodeDataUrl(dataUrl) {
    if (typeof dataUrl !== "string" || dataUrl.slice(0, 5) !== "data:") return null;
    var marker = ";base64,";
    var at = dataUrl.indexOf(marker);
    if (at < 5) return null;
    var mime = dataUrl.slice(5, at).toLowerCase();
    if (mime === "image/jpg") mime = "image/jpeg";
    var allowed = false;
    for (var i = 0; i < MIMES.length; i += 1) {
      if (MIMES[i] === mime) { allowed = true; break; }
    }
    if (!allowed) return null;
    var data = dataUrl.slice(at + marker.length);
    if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
    return { mimeType: mime, data: data };
  }

  function drawAndEncode(img, maxEdge, mime, quality, flatten) {
    var sw = img.naturalWidth || img.width || 0;
    var sh = img.naturalHeight || img.height || 0;
    if (!(sw > 0 && sh > 0)) return null;
    var scale = Math.min(1, maxEdge / Math.max(sw, sh));
    var w = Math.max(1, Math.round(sw * scale));
    var h = Math.max(1, Math.round(sh * scale));
    var canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    var ctx = null;
    try { ctx = canvas.getContext("2d"); } catch (e) { ctx = null; }
    if (!ctx) return null;
    if (flatten) {
      ctx.fillStyle = MATTE;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
    try { ctx.drawImage(img, 0, 0, w, h); } catch (e) { return null; }
    var url;
    try {
      url = mime === "image/png" ? canvas.toDataURL("image/png") : canvas.toDataURL(mime, quality);
    } catch (e) {
      return null;
    }
    return decodeDataUrl(url);
  }

  async function compress(file, name, declaredMime) {
    var img;
    try { img = await loadImage(file); } catch (e) { return { ok: false, code: "decode_failed" }; }
    var sw = img.naturalWidth || img.width || 0;
    var sh = img.naturalHeight || img.height || 0;
    if (!(sw > 0 && sh > 0)) return { ok: false, code: "decode_failed" };
    if (sw * sh > MAX_PIXELS) return { ok: false, code: "too_large" };

    // PNG 先保留透明通道尝试无损输出；超过 2.5 MiB 预算再走 JPEG 限边/降质迭代。
    if (declaredMime === "image/png") {
      var png = drawAndEncode(img, MAX_EDGE, "image/png", undefined, false);
      if (png && png.mimeType === "image/png" && envelopeBytes(name, png.mimeType, png.data) <= MAX_JSON) {
        return { ok: true, mimeType: png.mimeType, data: png.data };
      }
    }

    var edge = MAX_EDGE;
    for (var step = 0; step < 16; step += 1) {
      for (var qi = 0; qi < QUALITIES.length; qi += 1) {
        var jpg = drawAndEncode(img, edge, "image/jpeg", QUALITIES[qi], true);
        if (jpg && (jpg.mimeType === "image/jpeg" || jpg.mimeType === "image/png")
          && envelopeBytes(name, jpg.mimeType, jpg.data) <= MAX_JSON) {
          return { ok: true, mimeType: jpg.mimeType, data: jpg.data };
        }
      }
      if (edge <= MIN_EDGE) break;
      var next = Math.floor(edge * 0.75);
      if (next < MIN_EDGE) next = MIN_EDGE;
      if (next === edge) break;
      edge = next;
    }
    return { ok: false, code: "too_large" };
  }

  async function runFiles(files) {
    busy = true;
    input.disabled = true;
    label.setAttribute("data-busy", "1");
    try {
      var total = files.length;
      sendStart(total);
      var limit = Math.min(total, MAX_COUNT);
      for (var index = 0; index < limit; index += 1) {
        var file = files[index];
        if (!file) continue;
        if (typeof file.size === "number" && file.size > MAX_SOURCE) { sendError("too_large"); continue; }
        var declared = normalizeMime(file.type) || mimeFromName(file.name);
        if (!declared) { sendError("unsupported"); continue; }
        var name = friendlyName(file.name);
        var result;
        try {
          result = await compress(file, name, declared);
        } catch (e) {
          result = { ok: false, code: "decode_failed" };
        }
        if (!result || !result.ok) {
          sendError(result && result.code ? result.code : "decode_failed");
          continue;
        }
        if (!sendImage(name, result.mimeType, result.data)) sendError("too_large");
      }
      if (total > MAX_COUNT) sendError("max_count");
    } finally {
      busy = false;
      input.disabled = false;
      label.removeAttribute("data-busy");
    }
  }

  input.addEventListener("change", function () {
    if (busy) return;
    var files = [];
    if (input.files) {
      for (var i = 0; i < input.files.length; i += 1) files.push(input.files[i]);
    }
    // 允许再次选择同名文件；快照后的 File 对象保持有效。
    input.value = "";
    if (files.length === 0) { sendCancel(); return; }
    runFiles(files).catch(function () { sendError("read_failed"); });
  });

  // Chromium/Android 的 input[type=file] 在用户取消时会派发 cancel；旧 WebView/iOS 可能不派发。
  input.addEventListener("cancel", function () {
    if (busy) return;
    sendCancel();
  });
})();`;

export function buildQaImagePickerHtml(options: QaImagePickerHtmlOptions): string {
  if (typeof options?.token !== "string" || !TOKEN_RE.test(options.token)) {
    throw new Error("invalid qa image picker token");
  }
  const background = assertColor(options.colors?.background, "background");
  const foreground = assertColor(options.colors?.foreground, "foreground");
  const matte = assertColor(options.colors?.matte, "matte");
  const maxEdge = options.maxEdge ?? QA_IMAGE_MOBILE_MAX_EDGE;
  const minEdge = options.minEdge ?? QA_IMAGE_MOBILE_MIN_EDGE;
  const config = {
    token: options.token,
    mimeTypes: [...QA_IMAGE_MIME_TYPES],
    maxJsonBytes: options.maxJsonBytes ?? QA_IMAGE_MAX_JSON_BYTES,
    maxSourceBytes: options.maxSourceBytes ?? QA_IMAGE_MAX_SOURCE_FILE_BYTES,
    maxCount: options.maxCount ?? QA_IMAGE_MAX_COUNT,
    maxEdge,
    minEdge,
    maxSourcePixels: QA_IMAGE_MOBILE_MAX_SOURCE_PIXELS,
    jpegQualities: [...QA_IMAGE_MOBILE_JPEG_QUALITIES],
    matte,
  };
  const script = PICKER_SCRIPT.replace("__QA_IMAGE_CONFIG__", JSON.stringify(config));
  const css = [
    "html,body{margin:0;padding:0;background:transparent;overflow:hidden}",
    "*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}",
    `.qa-pick{position:relative;display:flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:10px;background:${background};color:${foreground};cursor:pointer;user-select:none;-webkit-user-select:none;touch-action:manipulation;overflow:hidden}`,
    ".qa-pick svg{width:24px;height:24px;display:block;pointer-events:none}",
    ".qa-file{position:absolute;left:0;top:0;width:100%;height:100%;margin:0;padding:0;opacity:0;cursor:pointer;font-size:0}",
    '.qa-pick[data-busy="1"]{opacity:.6}',
  ].join("");
  const icon = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 34 34" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">',
    '<rect x="3" y="8" width="25" height="21" rx="5"/>',
    '<circle cx="10.5" cy="15.5" r="2"/>',
    '<path d="M5 25l6.5-6.5 4.5 4.5 3.5-3.5L26 26"/>',
    '<path d="M27 3v7M23.5 6.5h7"/>',
    "</svg>",
  ].join("");
  return [
    `<style>${css}</style>`,
    `<label class="qa-pick" id="qa-pick" for="qa-file" aria-label="添加图片" data-testid="qa-image-pick-label">`,
    icon,
    `<input class="qa-file" id="qa-file" data-testid="qa-image-file-input" type="file" accept="${QA_IMAGE_ACCEPT}" multiple aria-label="添加图片">`,
    "</label>",
    `<script>${script}</script>`,
  ].join("");
}
