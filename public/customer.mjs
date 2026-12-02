const SLOT_NAMES = Array.from({ length: 16 }, (_, i) => String(i + 1).padStart(2, "0") + ".png").concat(["main.png", "tab.png"]);
const MAX_TILE_WORK_PX = 512;
const MAX_PNG_BYTES = 1_000_000;
const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
const CHECKER_BG = "repeating-conic-gradient(#d8d8d8 0% 25%, #ffffff 0% 50%) 50% / 16px 16px";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildStoredZip(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const sum = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    localParts.push(local, data);
    centralParts.push(central);
    offset += local.length + data.length;
  }

  let centralSize = 0;
  for (const c of centralParts) centralSize += c.length;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const part of localParts) { out.set(part, pos); pos += part.length; }
  for (const part of centralParts) { out.set(part, pos); pos += part.length; }
  out.set(eocd, pos);
  return out;
}

export function validateLinePngBytes(name, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 33) return `${name}: ไฟล์ PNG ไม่สมบูรณ์`;
  if (bytes.length >= MAX_PNG_BYTES) return `${name}: ขนาดไฟล์เกิน 1 MB (${Math.round(bytes.length / 1024)} KB)`;
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) return `${name}: ไม่ใช่ไฟล์ PNG มาตรฐาน`;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (name === "main.png") {
    return width === 240 && height === 240 ? null : `${name}: ขนาดต้องเป็น 240×240 (ได้ ${width}×${height})`;
  }
  if (name === "tab.png") {
    return width === 96 && height === 74 ? null : `${name}: ขนาดต้องเป็น 96×74 (ได้ ${width}×${height})`;
  }
  if (width < 2 || height < 2 || width > 370 || height > 320 || width % 2 !== 0 || height % 2 !== 0) {
    return `${name}: ขนาดต้องเป็นเลขคู่ไม่เกิน 370×320 (ได้ ${width}×${height})`;
  }
  return null;
}

export function sampleBorderColor(rgba, width, height) {
  let rSum = 0, gSum = 0, bSum = 0, count = 0, transparentCount = 0, borderTotal = 0;
  const pts = [
    [0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1],
    [Math.floor(width / 2), 0], [Math.floor(width / 2), height - 1],
    [0, Math.floor(height / 2)], [width - 1, Math.floor(height / 2)],
  ];
  for (const [x, y] of pts) {
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    borderTotal++;
    const idx = (y * width + x) * 4;
    if (rgba[idx + 3] < 200) {
      transparentCount++;
    } else {
      rSum += rgba[idx];
      gSum += rgba[idx + 1];
      bSum += rgba[idx + 2];
      count++;
    }
  }
  if (borderTotal > 0 && transparentCount >= Math.ceil(borderTotal * 0.6)) {
    return { alreadyTransparent: true, r: 0, g: 0, b: 0 };
  }
  if (count === 0) return { alreadyTransparent: true, r: 0, g: 0, b: 0 };
  return {
    alreadyTransparent: false,
    r: Math.round(rSum / count),
    g: Math.round(gSum / count),
    b: Math.round(bSum / count),
  };
}

export function removeBorderBackground(rgba, width, height, tolerance = 28) {
  const out = new Uint8ClampedArray(rgba);
  const bg = sampleBorderColor(out, width, height);
  if (bg.alreadyTransparent) return out;

  const maxDistSq = Math.pow(Math.max(0, Math.min(100, tolerance)) * 4.42, 2);
  const featherDistSq = Math.pow(Math.max(0, Math.min(100, tolerance)) * 5.2, 2);
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0, tail = 0;

  const pushIfMatch = (idx) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    const p = idx * 4;
    if (out[p + 3] === 0) {
      queue[tail++] = idx;
      return;
    }
    const dr = out[p] - bg.r;
    const dg = out[p + 1] - bg.g;
    const db = out[p + 2] - bg.b;
    const d2 = dr * dr + dg * dg + db * db;
    if (d2 <= maxDistSq) {
      out[p + 3] = 0;
      queue[tail++] = idx;
    } else if (d2 <= featherDistSq && maxDistSq > 0) {
      const ratio = (d2 - maxDistSq) / (featherDistSq - maxDistSq);
      out[p + 3] = Math.round(out[p + 3] * Math.min(1, Math.max(0, ratio)));
    }
  };

  for (let x = 0; x < width; x++) {
    pushIfMatch(x);
    if (height > 1) pushIfMatch((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    pushIfMatch(y * width);
    if (width > 1) pushIfMatch(y * width + (width - 1));
  }

  while (head < tail) {
    const cur = queue[head++];
    const x = cur % width;
    const y = (cur - x) / width;
    if (x > 0) pushIfMatch(cur - 1);
    if (x + 1 < width) pushIfMatch(cur + 1);
    if (y > 0) pushIfMatch(cur - width);
    if (y + 1 < height) pushIfMatch(cur + width);
  }
  return out;
}

export function computeAlphaBounds(rgba, width, height, alphaThreshold = 12) {
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (rgba[rowOff + x * 4 + 3] > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function makeCanvas(width, height) {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

function canvasToPngBytes(c) {
  return new Promise((resolve, reject) => {
    c.toBlob(async (blob) => {
      if (!blob) return reject(new Error("PNG_ENCODE_FAILED"));
      resolve(new Uint8Array(await blob.arrayBuffer()));
    }, "image/png");
  });
}

async function decodeImageFile(file) {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => bitmap.close(),
    };
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  await img.decode();
  return {
    source: img,
    width: img.naturalWidth,
    height: img.naturalHeight,
    cleanup: () => URL.revokeObjectURL(url),
  };
}

function splitToRawTiles(decoded) {
  const tiles = [];
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const sx = Math.floor((col * decoded.width) / 4);
      const sy = Math.floor((row * decoded.height) / 4);
      const sw = Math.max(1, Math.floor(((col + 1) * decoded.width) / 4) - sx);
      const sh = Math.max(1, Math.floor(((row + 1) * decoded.height) / 4) - sy);
      const scale = Math.min(1, MAX_TILE_WORK_PX / Math.max(sw, sh));
      const tw = Math.max(4, Math.round(sw * scale));
      const th = Math.max(4, Math.round(sh * scale));
      const c = makeCanvas(tw, th);
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(decoded.source, sx, sy, sw, sh, 0, 0, tw, th);
      const imgData = ctx.getImageData(0, 0, tw, th);
      tiles.push({ width: tw, height: th, rawRgba: new Uint8ClampedArray(imgData.data) });
    }
  }
  return tiles;
}

function renderSlotFromTile(tile, targetW, targetH, margin, { bgEnabled, tolerance, trimEnabled }) {
  const processedRgba = bgEnabled
    ? removeBorderBackground(tile.rawRgba, tile.width, tile.height, tolerance)
    : tile.rawRgba;

  const srcCanvas = makeCanvas(tile.width, tile.height);
  const srcCtx = srcCanvas.getContext("2d");
  srcCtx.putImageData(new ImageData(new Uint8ClampedArray(processedRgba), tile.width, tile.height), 0, 0);

  const bounds = trimEnabled ? computeAlphaBounds(processedRgba, tile.width, tile.height) : null;
  const crop = bounds || { x: 0, y: 0, width: tile.width, height: tile.height };

  const dstCanvas = makeCanvas(targetW, targetH);
  const dstCtx = dstCanvas.getContext("2d");
  const availW = Math.max(2, targetW - margin * 2);
  const availH = Math.max(2, targetH - margin * 2);
  const fit = Math.min(availW / crop.width, availH / crop.height);
  const drawW = Math.max(1, crop.width * fit);
  const drawH = Math.max(1, crop.height * fit);
  const dx = (targetW - drawW) / 2;
  const dy = (targetH - drawH) / 2;
  dstCtx.imageSmoothingEnabled = true;
  dstCtx.imageSmoothingQuality = "high";
  dstCtx.drawImage(srcCanvas, crop.x, crop.y, crop.width, crop.height, dx, dy, drawW, drawH);

  srcCanvas.width = 0;
  srcCanvas.height = 0;
  return dstCanvas;
}

function initCustomerFlow() {
  const root = document.getElementById("beaver-flow");
  if (!root) return;
  const get = (name) => root.querySelector("[data-" + name + "]");
  const pick = get("file");
  const submit = get("submit");
  const confirmReview = get("confirm");
  const pack = get("pack");
  const drop = get("drop");

  pick.accept = "image/png,image/jpeg,image/webp";
  submit.textContent = "ตัดภาพและเปิดพรีวิว 18 ช่อง →";
  pack.textContent = "ตรวจสเปกและสร้าง ZIP →";

  const fileNote = root.querySelector('[data-panel="1"] .lead');
  if (fileNote) {
    fileNote.textContent = "รองรับ PNG, JPG, WebP รวมถึงภาพ 4K (ทำงานในเบราว์เซอร์ 100% ไม่อัปโหลดขึ้นเซิร์ฟเวอร์)";
  }
  const asideCap = root.querySelector('[data-panel="2"] aside .caption');
  if (asideCap) {
    asideCap.textContent = "คลิกเลือกช่อง 01–16 เพื่อตั้งเป็นรูปหลัก (main.png) หรือไอคอนแท็บ (tab.png) ได้เอง";
  }

  const state = {
    file: null,
    fileUrl: null,
    rawTiles: null,
    slots: [],
    selectedIndex: 0,
    mainIndex: 0,
    tabIndex: 0,
    bgEnabled: true,
    tolerance: 28,
    trimEnabled: true,
    history: [],
    zipUrl: null,
    busy: false,
  };

  let slotUrls = [];
  let renderTimer = null;

  function notice(el, text) {
    if (!el) return;
    el.textContent = text;
    el.hidden = !text;
  }

  function clearSlotUrls() {
    for (const url of slotUrls) URL.revokeObjectURL(url);
    slotUrls = [];
  }

  function go(step, focus) {
    for (const section of root.querySelectorAll("[data-panel]")) {
      section.hidden = Number(section.dataset.panel) !== step;
    }
    for (const item of root.querySelectorAll("[data-step]")) {
      const number = Number(item.dataset.step);
      if (number === step) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
      item.classList.toggle("done", number < step);
      item.firstElementChild.textContent = number < step ? "✓" : number;
    }
    if (focus) requestAnimationFrame(() => focus.focus());
  }

  const reviewPanel = root.querySelector('[data-panel="2"] .panel');
  const reviewBox = reviewPanel.querySelector(".review-box");
  const toolBar = document.createElement("div");
  toolBar.style.cssText = "display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:12px;margin:12px 0;border:1px solid #d4d4d8;border-radius:10px;background:#f8fafc;color:#18181b;font-size:14px;";
  toolBar.innerHTML = `
    <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
      <input type="checkbox" data-bg-toggle checked> เจาะพื้นหลังสีเดียวจากขอบ
    </label>
    <label style="display:inline-flex;align-items:center;gap:6px;">
      Tolerance: <input type="range" min="0" max="100" value="28" data-bg-tol style="width:110px;">
      <span data-bg-tol-val style="min-width:26px;font-variant-numeric:tabular-nums;">28</span>
    </label>
    <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
      <input type="checkbox" data-trim-toggle checked> Auto Trim Alpha
    </label>
    <button type="button" class="subaction" data-undo-btn disabled style="margin-left:auto;">ย้อนกลับ (Undo)</button>
  `;
  reviewPanel.insertBefore(toolBar, reviewBox);

  const bgToggle = toolBar.querySelector("[data-bg-toggle]");
  const bgTol = toolBar.querySelector("[data-bg-tol]");
  const bgTolVal = toolBar.querySelector("[data-bg-tol-val]");
  const trimToggle = toolBar.querySelector("[data-trim-toggle]");
  const undoBtn = toolBar.querySelector("[data-undo-btn]");

  const aside = root.querySelector('[data-panel="2"] aside');
  const assignBox = document.createElement("div");
  assignBox.style.cssText = "display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;";
  assignBox.innerHTML = `
    <button type="button" class="subaction" data-set-main>ตั้งเป็นรูปหลัก (main.png)</button>
    <button type="button" class="subaction" data-set-tab>ตั้งเป็นไอคอนแท็บ (tab.png)</button>
  `;
  aside.insertBefore(assignBox, asideCap);
  const setMainBtn = assignBox.querySelector("[data-set-main]");
  const setTabBtn = assignBox.querySelector("[data-set-tab]");

  get("chosen-art").style.background = CHECKER_BG;
  get("large-image").style.background = CHECKER_BG;
  get("zoom-image").style.background = CHECKER_BG;

  function snapshotConfig() {
    return {
      bgEnabled: state.bgEnabled,
      tolerance: state.tolerance,
      trimEnabled: state.trimEnabled,
      mainIndex: state.mainIndex,
      tabIndex: state.tabIndex,
    };
  }

  function pushHistory(prev) {
    state.history.push(prev);
    if (state.history.length > 25) state.history.shift();
    undoBtn.disabled = state.history.length === 0;
  }

  function syncControlsFromState() {
    bgToggle.checked = state.bgEnabled;
    bgTol.value = String(state.tolerance);
    bgTol.disabled = !state.bgEnabled;
    bgTolVal.textContent = String(state.tolerance);
    trimToggle.checked = state.trimEnabled;
    undoBtn.disabled = state.history.length === 0;
  }

  async function renderAllSlotsPreview() {
    if (!state.rawTiles) return;
    clearSlotUrls();
    const opts = {
      bgEnabled: state.bgEnabled,
      tolerance: state.tolerance,
      trimEnabled: state.trimEnabled,
    };

    const nextSlots = [];
    for (let i = 0; i < 18; i++) {
      const name = SLOT_NAMES[i];
      const srcIdx = i < 16 ? i : (i === 16 ? state.mainIndex : state.tabIndex);
      const targetW = i < 16 ? 370 : (i === 16 ? 240 : 96);
      const targetH = i < 16 ? 320 : (i === 16 ? 240 : 74);
      const margin = i < 16 ? 10 : (i === 16 ? 8 : 4);
      const canvas = renderSlotFromTile(state.rawTiles[srcIdx], targetW, targetH, margin, opts);
      const pngBytes = await canvasToPngBytes(canvas);
      canvas.width = 0;
      canvas.height = 0;
      const url = URL.createObjectURL(new Blob([pngBytes], { type: "image/png" }));
      slotUrls.push(url);
      nextSlots.push({
        name,
        width: targetW,
        height: targetH,
        bytes: pngBytes,
        url,
        sourceIndex: srcIdx,
      });
    }
    state.slots = nextSlots;

    const grid = get("grid");
    const companions = get("companions");
    grid.replaceChildren();
    companions.replaceChildren();

    const buttons = nextSlots.map((slot, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tile";
      button.setAttribute("aria-label", slot.name);
      const thumb = new Image();
      thumb.src = slot.url;
      thumb.alt = "";
      thumb.style.background = CHECKER_BG;
      const label = document.createElement("span");
      const badge = index === 16 ? ` (ช่อง ${String(state.mainIndex + 1).padStart(2, "0")})`
        : index === 17 ? ` (ช่อง ${String(state.tabIndex + 1).padStart(2, "0")})` : "";
      label.textContent = slot.name + badge;
      button.append(thumb, label);
      button.addEventListener("click", () => inspectSlot(index, true, buttons));
      (index < 16 ? grid : companions).append(button);
      return button;
    });

    inspectSlot(state.selectedIndex, false, buttons);
  }

  function inspectSlot(index, zoom, buttons) {
    state.selectedIndex = index;
    const slot = state.slots[index];
    if (!slot) return;
    const allButtons = buttons || [...get("grid").children, ...get("companions").children];
    for (let i = 0; i < allButtons.length; i++) {
      allButtons[i].setAttribute("aria-pressed", String(i === index));
    }
    const kb = (slot.bytes.length / 1024).toFixed(1);
    const dimensions = `${slot.width} × ${slot.height} px · ${kb} KB`;
    get("large-image").src = slot.url;
    get("large-image").alt = "พรีวิว " + slot.name;
    get("preview-description").textContent = index < 16
      ? "สติกเกอร์ช่อง " + slot.name.slice(0, 2)
      : index === 16 ? `รูปหลัก (ใช้ช่อง ${String(state.mainIndex + 1).padStart(2, "0")})`
      : `ไอคอนแท็บ (ใช้ช่อง ${String(state.tabIndex + 1).padStart(2, "0")})`;
    get("selected-name").textContent = slot.name;
    get("selected-size").textContent = dimensions;

    assignBox.hidden = index >= 16;
    if (index < 16) {
      setMainBtn.disabled = state.mainIndex === index;
      setTabBtn.disabled = state.tabIndex === index;
    }

    if (zoom && matchMedia("(max-width: 700px)").matches) {
      get("zoom-image").src = slot.url;
      get("zoom-image").alt = "พรีวิว " + slot.name;
      get("zoom-name").textContent = slot.name;
      get("zoom-size").textContent = dimensions;
      get("zoom").showModal();
    }
  }

  function schedulePreviewRefresh() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => { void renderAllSlotsPreview(); }, 100);
  }

  bgToggle.addEventListener("change", () => {
    pushHistory(snapshotConfig());
    state.bgEnabled = bgToggle.checked;
    syncControlsFromState();
    void renderAllSlotsPreview();
  });

  let tolBeforeDrag = state.tolerance;
  bgTol.addEventListener("pointerdown", () => { tolBeforeDrag = state.tolerance; });
  bgTol.addEventListener("input", () => {
    state.tolerance = Number(bgTol.value);
    bgTolVal.textContent = bgTol.value;
    schedulePreviewRefresh();
  });
  bgTol.addEventListener("change", () => {
    if (tolBeforeDrag !== Number(bgTol.value)) {
      pushHistory({ ...snapshotConfig(), tolerance: tolBeforeDrag });
    }
    state.tolerance = Number(bgTol.value);
    syncControlsFromState();
    schedulePreviewRefresh();
  });

  trimToggle.addEventListener("change", () => {
    pushHistory(snapshotConfig());
    state.trimEnabled = trimToggle.checked;
    syncControlsFromState();
    void renderAllSlotsPreview();
  });

  undoBtn.addEventListener("click", () => {
    if (!state.history.length) return;
    const prev = state.history.pop();
    Object.assign(state, prev);
    syncControlsFromState();
    void renderAllSlotsPreview();
  });

  setMainBtn.addEventListener("click", () => {
    if (state.selectedIndex >= 16 || state.mainIndex === state.selectedIndex) return;
    pushHistory(snapshotConfig());
    state.mainIndex = state.selectedIndex;
    syncControlsFromState();
    void renderAllSlotsPreview();
  });

  setTabBtn.addEventListener("click", () => {
    if (state.selectedIndex >= 16 || state.tabIndex === state.selectedIndex) return;
    pushHistory(snapshotConfig());
    state.tabIndex = state.selectedIndex;
    syncControlsFromState();
    void renderAllSlotsPreview();
  });

  async function choose(files) {
    if (state.busy || !files.length) return;
    if (files.length !== 1) return notice(get("error"), "เลือกไฟล์ภาพได้ครั้งละ 1 ไฟล์");
    const file = files[0];
    notice(get("error"), "");
    if (!ALLOWED_MIME.has(file.type) && !/\.(png|jpe?g|webp)$/i.test(file.name)) {
      return notice(get("error"), "กรุณาเลือกไฟล์ PNG, JPG หรือ WebP");
    }

    if (state.fileUrl) URL.revokeObjectURL(state.fileUrl);
    state.file = file;
    state.fileUrl = URL.createObjectURL(file);
    get("chosen-art").src = state.fileUrl;
    get("chosen-art").hidden = false;
    get("upload-icon").hidden = true;
    drop.classList.add("has-file");
    get("file-title").textContent = file.name;
    get("file-detail").textContent = `${(file.size / (1024 * 1024)).toFixed(2)} MB · พร้อมตัดเป็น 18 ช่องบนเบราว์เซอร์`;
    get("choose").textContent = "เปลี่ยนไฟล์ภาพ";
    get("choose").className = "subaction";
    submit.hidden = false;
    pick.value = "";
  }

  submit.addEventListener("click", async () => {
    if (state.busy || !state.file) return;
    state.busy = true;
    submit.disabled = true;
    get("choose").disabled = true;
    notice(get("error"), "");
    notice(get("progress"), "กำลังถอดรหัสภาพและตัดกริด 4×4…");

    let decoded = null;
    try {
      decoded = await decodeImageFile(state.file);
      if (decoded.width < 16 || decoded.height < 16) {
        notice(get("error"), "ภาพเล็กเกินไปสำหรับตัดกริด 4×4");
        return;
      }
      state.rawTiles = splitToRawTiles(decoded);
      decoded.cleanup();
      decoded = null;

      const sampleBg = sampleBorderColor(state.rawTiles[0].rawRgba, state.rawTiles[0].width, state.rawTiles[0].height);
      state.bgEnabled = !sampleBg.alreadyTransparent;
      state.tolerance = 28;
      state.trimEnabled = true;
      state.mainIndex = 0;
      state.tabIndex = 0;
      state.selectedIndex = 0;
      state.history = [];
      syncControlsFromState();

      await renderAllSlotsPreview();
      confirmReview.checked = false;
      pack.disabled = true;
      notice(get("pack-error"), "");
      go(2);
    } catch {
      notice(get("error"), "อ่านไฟล์ภาพไม่ได้ กรุณาลองเลือกไฟล์ PNG, JPG หรือ WebP อื่น");
    } finally {
      if (decoded) decoded.cleanup();
      state.busy = false;
      submit.disabled = false;
      get("choose").disabled = false;
      notice(get("progress"), "");
    }
  });

  function startNew() {
    state.file = null;
    state.rawTiles = null;
    state.slots = [];
    state.history = [];
    if (state.fileUrl) URL.revokeObjectURL(state.fileUrl);
    if (state.zipUrl) URL.revokeObjectURL(state.zipUrl);
    state.fileUrl = null;
    state.zipUrl = null;
    clearSlotUrls();
    get("choose").disabled = false;
    get("choose").textContent = "เลือกไฟล์ PNG";
    get("choose").className = "action";
    get("chosen-art").removeAttribute("src");
    get("chosen-art").hidden = true;
    get("upload-icon").hidden = false;
    get("file-title").textContent = "ลากไฟล์ PNG / JPG / WebP มาวางที่นี่";
    get("file-detail").textContent = "หรือเลือกไฟล์จากอุปกรณ์ (รองรับ 4K)";
    submit.hidden = true;
    drop.classList.remove("has-file");
    notice(get("error"), "");
    go(1, get("choose"));
  }

  get("choose").addEventListener("click", () => pick.click());
  pick.addEventListener("change", () => void choose(pick.files));
  drop.addEventListener("dragover", (event) => { event.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("over");
    void choose(event.dataTransfer.files);
  });
  get("back-upload").addEventListener("click", startNew);
  get("back-review").addEventListener("click", () => go(2, confirmReview));
  confirmReview.addEventListener("change", () => { pack.disabled = !confirmReview.checked; });

  pack.addEventListener("click", () => {
    if (!state.slots.length || !confirmReview.checked || state.busy) return;
    notice(get("pack-error"), "");

    if (state.slots.length !== 18) {
      return notice(get("pack-error"), "จำนวนไฟล์ไม่ครบ 18 ช่อง");
    }
    const errors = [];
    for (const slot of state.slots) {
      const err = validateLinePngBytes(slot.name, slot.bytes);
      if (err) errors.push(err);
    }
    if (errors.length) {
      return notice(get("pack-error"), errors[0]);
    }

    const zipBytes = buildStoredZip(state.slots.map((s) => ({ name: s.name, data: s.bytes })));
    if (state.zipUrl) URL.revokeObjectURL(state.zipUrl);
    state.zipUrl = URL.createObjectURL(new Blob([zipBytes], { type: "application/zip" }));
    const download = get("download");
    download.href = state.zipUrl;
    get("zip-detail").textContent = "18 ไฟล์ · " + Math.round(zipBytes.byteLength / 1024).toLocaleString("th-TH") + " KiB (สร้างในเบราว์เซอร์)";
    go(3, download);
  });
}

if (typeof document !== "undefined" && document.getElementById("beaver-flow")) {
  initCustomerFlow();
}
