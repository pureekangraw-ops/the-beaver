const root = document.getElementById("beaver-flow");
const get = name => root.querySelector("[data-" + name + "]");
const state = { file: null, fileUrl: null, attempt: null, sha: null, token: null, widget: null, job: null, zipUrl: null };
const pick = get("file");
const submit = get("submit");
const confirmReview = get("confirm");
const pack = get("pack");
const drop = get("drop");
const reviewKey = "beaver-customer-review-v1";
const maxPng = 15 * 1024 * 1024;
const slotNames = Array.from({ length: 16 }, (_, i) => String(i + 1).padStart(2, "0") + ".png").concat(["main.png", "tab.png"]);
const failureText = {
  CHECK_REQUIRED: "การตรวจเบราว์เซอร์หมดอายุ กรุณาลองส่งอีกครั้ง",
  GUEST_LIMIT: "ถึงขีดจำกัดการรับงานชั่วคราว กรุณาลองใหม่ภายหลัง",
  SESSION_EXPIRED: "การส่งไฟล์ครั้งนี้หมดเวลา กรุณาเลือกไฟล์อีกครั้ง",
  PNG_REQUIRED: "กรุณาเลือกไฟล์ PNG ที่เปิดได้",
  INVALID_PNG_SIGNATURE: "ไฟล์นี้เปิดเป็น PNG ไม่ได้",
  INVALID_PNG_DECODE: "ไฟล์ PNG เสียหรืออ่านไม่ได้ กรุณาเลือกไฟล์ใหม่",
  FILE_SIZE_OUT_OF_RANGE: "ไฟล์เกินขนาดที่รองรับ กรุณาใช้ PNG ไม่เกิน 15 MiB",
  PNG_DIMENSIONS_OUT_OF_RANGE: "กรุณาใช้ภาพอย่างน้อย 4 × 4 และไม่เกิน 8 ล้านพิกเซล",
  SHA256_MISMATCH: "ข้อมูลไฟล์ที่ได้รับไม่ตรงกัน กรุณาลองส่งไฟล์เดิมอีกครั้ง",
  UPLOAD_RETRY_SAME_FILE: "ยังยืนยันผลการส่งไม่ได้ กรุณาลองส่งไฟล์เดิมอีกครั้ง",
  FACTORY_REGISTRATION_PENDING: "รับไฟล์แล้ว แต่ยังเตรียมพรีวิวไม่เสร็จ กรุณากดส่งไฟล์เดิมอีกครั้งเพื่อเช็กสถานะ",
  SESSION_IN_PROGRESS: "กำลังเตรียมพรีวิว กรุณาลองอีกครั้งในอีกสักครู่",
};
let scriptReady;
let checkPending = false;
let canResume = false;
let busy = false;
let slotUrls = [];

function notice(el, text) {
  el.textContent = text;
  el.hidden = !text;
}

function go(step, focus) {
  for (const section of root.querySelectorAll("[data-panel]")) section.hidden = Number(section.dataset.panel) !== step;
  for (const item of root.querySelectorAll("[data-step]")) {
    const number = Number(item.dataset.step);
    if (number === step) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
    item.classList.toggle("done", number < step);
    item.firstElementChild.textContent = number < step ? "✓" : number;
  }
  if (focus) requestAnimationFrame(() => focus.focus());
}

function validJob(job) {
  return /^ord_[a-f0-9]{24}$/.test(job?.order_id ?? "") && /^ups_[a-f0-9]{32}$/.test(job?.session_id ?? "");
}

function headersFor(job, extra = {}) {
  return { ...extra, "X-Beaver-Session-Id": job.session_id };
}

function clearImages() {
  for (const url of slotUrls) URL.revokeObjectURL(url);
  slotUrls = [];
}

function readyTurnstile() {
  if (!scriptReady) {
    scriptReady = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=beaverGuestTurnstileLoaded";
      script.async = true;
      const fail = () => {
        clearTimeout(timeout);
        delete window.beaverGuestTurnstileLoaded;
        script.remove();
        reject(Error("CHECK_UNAVAILABLE"));
      };
      const timeout = setTimeout(fail, 15000);
      window.beaverGuestTurnstileLoaded = () => {
        if (typeof window.turnstile?.render !== "function") return fail();
        clearTimeout(timeout);
        delete window.beaverGuestTurnstileLoaded;
        resolve();
      };
      script.onerror = fail;
      document.head.append(script);
    }).catch(error => { scriptReady = undefined; throw error; });
  }
  return scriptReady;
}

async function startCheck() {
  if (checkPending) return;
  checkPending = true;
  state.token = null;
  try {
    await readyTurnstile();
    if (state.widget !== null) window.turnstile.reset(state.widget);
    else {
      state.widget = window.turnstile.render(get("challenge"), {
        sitekey: root.dataset.sitekey,
        action: "beaver-guest-upload",
        appearance: "interaction-only",
        callback(token) { checkPending = false; state.token = token; notice(get("progress"), ""); },
        "expired-callback"() { checkPending = false; state.token = null; },
        "error-callback"() {
          checkPending = false;
          state.token = null;
          notice(get("progress"), "ตรวจสอบเบราว์เซอร์ไม่สำเร็จ กดส่ง PNG เพื่อลองอีกครั้ง");
        },
      });
    }
  } catch {
    checkPending = false;
    notice(get("progress"), "โหลดตัวตรวจสอบเบราว์เซอร์ไม่ได้ กดส่ง PNG เพื่อลองอีกครั้ง");
  }
}

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

async function choose(files) {
  if (busy || state.job || !files.length) return;
  if (files.length !== 1) return notice(get("error"), "เลือก PNG ได้ครั้งละ 1 ไฟล์");
  const png = files[0];
  notice(get("error"), "");
  if (png.size > maxPng) return notice(get("error"), failureText.FILE_SIZE_OUT_OF_RANGE);
  busy = true;
  try {
    const header = new Uint8Array(await png.slice(0, 24).arrayBuffer());
    const magic = [137, 80, 78, 71, 13, 10, 26, 10];
    if (header.length < 24 || !magic.every((byte, index) => byte === header[index])) {
      notice(get("error"), failureText.PNG_REQUIRED);
      return;
    }
    if (state.fileUrl) URL.revokeObjectURL(state.fileUrl);
    state.file = png;
    state.fileUrl = URL.createObjectURL(png);
    state.attempt = hex(crypto.getRandomValues(new Uint8Array(32)));
    state.sha = null;
    canResume = false;
    get("chosen-art").src = state.fileUrl;
    get("chosen-art").hidden = false;
    get("upload-icon").hidden = true;
    drop.classList.add("has-file");
    get("file-title").textContent = png.name;
    get("file-detail").textContent = "พร้อมสร้างใบงานและส่งภาพ";
    get("choose").textContent = "เปลี่ยนไฟล์ PNG";
    get("choose").className = "subaction";
    submit.hidden = false;
    if (!state.token) void startCheck();
  } catch {
    notice(get("error"), failureText.PNG_REQUIRED);
  } finally {
    busy = false;
    pick.value = "";
  }
}

async function toReview(job) {
  const base = "/api/orders/" + encodeURIComponent(job.order_id);
  const requestHeaders = headersFor(job);
  const response = await fetch(base, { headers: requestHeaders, cache: "no-store" });
  const data = await response.json();
  const slots = data?.order?.slots;
  if (!response.ok || !Array.isArray(slots) || slots.length !== 18 ||
      slots.some((slot, i) => slot.filename !== slotNames[i] || !slot.has_art ||
        !/^(stickers-(0[1-9]|1[0-6])|main|tab)$/.test(slot.slot_id))) throw Error("PREVIEW");

  clearImages();
  const tiles = await Promise.all(slots.map(async slot => {
    const result = await fetch(base + "/slots/" + slot.slot_id + "/image", { headers: requestHeaders, cache: "no-store" });
    if (!result.ok) throw Error("PREVIEW");
    const url = URL.createObjectURL(await result.blob());
    slotUrls.push(url);
    return { ...slot, url };
  }));
  const grid = get("grid");
  const companions = get("companions");
  grid.replaceChildren();
  companions.replaceChildren();
  const buttons = tiles.map((slot, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tile";
    button.setAttribute("aria-label", slot.filename);
    const thumb = new Image();
    thumb.src = slot.url;
    thumb.alt = "";
    const label = document.createElement("span");
    label.textContent = slot.filename;
    button.append(thumb, label);
    (index < 16 ? grid : companions).append(button);
    return button;
  });
  function inspect(index, zoom) {
    const slot = tiles[index];
    const dimensions = slot.width + " × " + slot.height + " พิกเซล";
    for (let i = 0; i < buttons.length; i++) buttons[i].setAttribute("aria-pressed", String(i === index));
    get("large-image").src = slot.url;
    get("large-image").alt = "พรีวิว " + slot.filename;
    get("preview-description").textContent = index < 16 ? "สติกเกอร์ช่อง " + slot.filename.slice(0, 2) : index === 16 ? "รูปหลัก" : "ไอคอนแท็บ";
    get("selected-name").textContent = slot.filename;
    get("selected-size").textContent = dimensions;
    if (zoom && matchMedia("(max-width: 700px)").matches) {
      get("zoom-image").src = slot.url;
      get("zoom-image").alt = "พรีวิว " + slot.filename;
      get("zoom-name").textContent = slot.filename;
      get("zoom-size").textContent = dimensions;
      get("zoom").showModal();
    }
  }
  buttons.forEach((button, i) => button.addEventListener("click", () => inspect(i, true)));
  state.job = job;
  try { sessionStorage.setItem(reviewKey, JSON.stringify(job)); } catch {}
  confirmReview.checked = false;
  pack.disabled = true;
  notice(get("pack-error"), "");
  inspect(0, false);
  go(2, buttons[0]);
}

async function send() {
  if (busy || !state.file && !state.job) return;
  if (!state.job && !state.token && !canResume) {
    notice(get("progress"), "กำลังตรวจสอบเบราว์เซอร์ เมื่อเสร็จแล้วกดส่ง PNG อีกครั้ง");
    if (!checkPending) void startCheck();
    return;
  }
  busy = true;
  submit.disabled = true;
  get("choose").disabled = true;
  notice(get("error"), "");
  let reply;
  try {
    if (state.job) {
      notice(get("progress"), "กำลังโหลดพรีวิว 18 ช่อง…");
      await toReview(state.job);
      return;
    }
    notice(get("progress"), "กำลังส่ง PNG และเตรียมพรีวิว…");
    state.sha ??= hex(new Uint8Array(await crypto.subtle.digest("SHA-256", await state.file.arrayBuffer())));
    canResume = true;
    const response = await fetch("/api/customer/upload", {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        "X-Beaver-Attempt": state.attempt,
        "X-Beaver-Sha256": state.sha,
        "X-Beaver-Challenge": state.token ?? "",
      },
      body: state.file,
    });
    state.token = null;
    reply = await response.json();
    if (!response.ok || !reply.ok || reply.status !== "REGISTERED" || !validJob(reply)) {
      if (reply.error === "SESSION_EXPIRED" || reply.error === "INVALID_PNG_DECODE") state.sha = null;
      notice(get("error"), failureText[reply.error] ?? "ยังเปิดพรีวิวไม่ได้ กรุณาลองส่งไฟล์เดิมอีกครั้ง");
      if (reply.error === "CHECK_REQUIRED") {
        canResume = false;
        void startCheck();
      }
      return;
    }
    state.job = { order_id: reply.order_id, session_id: reply.session_id };
    try { sessionStorage.setItem(reviewKey, JSON.stringify(state.job)); } catch {}
    await toReview(state.job);
  } catch {
    notice(get("error"), state.job ? "รับ PNG แล้ว แต่โหลดพรีวิวยังไม่สำเร็จ กดส่งอีกครั้งเพื่อเปิดใบงานเดิม" : failureText.UPLOAD_RETRY_SAME_FILE);
  } finally {
    busy = false;
    get("choose").disabled = Boolean(state.job);
    if (state.job) submit.textContent = "เปิดพรีวิวใบงานเดิม";
    submit.disabled = false;
    notice(get("progress"), "");
  }
}

function startNew() {
  state.job = null;
  state.file = null;
  state.attempt = null;
  state.sha = null;
  state.token = null;
  canResume = false;
  checkPending = false;
  if (state.widget !== null) {
    window.turnstile.remove(state.widget);
    state.widget = null;
  }
  if (state.fileUrl) URL.revokeObjectURL(state.fileUrl);
  if (state.zipUrl) URL.revokeObjectURL(state.zipUrl);
  clearImages();
  try { sessionStorage.removeItem(reviewKey); } catch {}
  get("choose").disabled = false;
  get("choose").textContent = "เลือกไฟล์ PNG";
  get("choose").className = "action";
  get("chosen-art").removeAttribute("src");
  get("chosen-art").hidden = true;
  get("upload-icon").hidden = false;
  get("file-title").textContent = "ลากไฟล์ PNG มาวางที่นี่";
  get("file-detail").textContent = "หรือเลือกไฟล์จากอุปกรณ์";
  submit.textContent = "สร้างใบงานและส่ง PNG →";
  submit.hidden = true;
  drop.classList.remove("has-file");
  notice(get("error"), "");
  go(1, get("choose"));
}

get("choose").addEventListener("click", () => pick.click());
pick.addEventListener("change", () => void choose(pick.files));
drop.addEventListener("dragover", event => { event.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", event => {
  event.preventDefault();
  drop.classList.remove("over");
  void choose(event.dataTransfer.files);
});
submit.addEventListener("click", () => void send());
get("back-upload").addEventListener("click", startNew);
get("back-review").addEventListener("click", () => go(2, confirmReview));
confirmReview.addEventListener("change", () => { pack.disabled = !confirmReview.checked; });
pack.addEventListener("click", async () => {
  if (!state.job || !confirmReview.checked || busy) return;
  busy = true;
  pack.disabled = true;
  confirmReview.disabled = true;
  get("back-upload").disabled = true;
  pack.textContent = "กำลังเตรียม ZIP…";
  notice(get("pack-error"), "");
  try {
    const base = "/api/orders/" + encodeURIComponent(state.job.order_id);
    const requestHeaders = headersFor(state.job, { "Content-Type": "application/json" });
    const reviewed = await fetch(base + "/review", { method: "POST", headers: requestHeaders, body: JSON.stringify({ reviewed: true }) });
    if (!reviewed.ok) throw Error("REVIEW_FAILED");
    const result = await fetch(base + "/pack", { method: "POST", headers: requestHeaders, body: "{}" });
    if (!result.ok || !result.headers.get("Content-Type")?.includes("application/zip")) throw Error("PACK_FAILED");
    const zip = await result.blob();
    if (state.zipUrl) URL.revokeObjectURL(state.zipUrl);
    state.zipUrl = URL.createObjectURL(zip);
    const download = get("download");
    download.href = state.zipUrl;
    get("zip-detail").textContent = "18 ไฟล์ · " + Math.round(zip.size / 1024).toLocaleString("th-TH") + " KiB";
    go(3, download);
  } catch {
    notice(get("pack-error"), "เตรียม ZIP ไม่สำเร็จ กรุณากดลองอีกครั้ง");
  } finally {
    busy = false;
    confirmReview.disabled = false;
    get("back-upload").disabled = false;
    pack.disabled = !confirmReview.checked;
    pack.textContent = "ยืนยันและเตรียม ZIP →";
  }
});

try {
  const previous = JSON.parse(sessionStorage.getItem(reviewKey));
  if (validJob(previous)) void toReview(previous).catch(() => {
    notice(get("error"), "เปิดพรีวิวเดิมไม่ได้ กรุณาเริ่มใบงานใหม่");
  });
} catch {}
