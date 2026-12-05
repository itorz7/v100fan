// V100 fan controller — USB installer with a live Serial window.
// esptool-js 0.7.1 (Espressif, Apache-2.0) vendored in lib/.
// The page keeps resetting the board and retrying the sync on its own, so the user only has to
// hold BOOT whenever the yellow banner says so — no timing.
import { ESPLoader, Transport } from "./lib/esptool-js-0.7.1.mjs";

const VQ = new URLSearchParams(location.search).get("v");
const VER = VQ === "1.0.10" ? "1.0.10" : "1.0.13";  // ?v=1.0.10 = the old firmware, to compare on the real fans
const BIN = VER === "1.0.13" ? `fw/fanctl-${VER}-factory.bin` : `fw/old/fanctl-${VER}-factory.bin`;
if (VER !== "1.0.13") addEventListener("DOMContentLoaded", () => { for (const [id, t] of [["go", "เริ่มติดตั้ง v" + VER], ["ver", "v" + VER + " (เวอร์ชันเก่า)"]]) { const e = document.getElementById(id); if (e) e.textContent = t; } });
const CONNECT_LIMIT_MS = 180000;
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---------------- Serial window
const term = $("term");
let stick = true, lastNl = true;
term.addEventListener("scroll", () => { stick = term.scrollTop + term.clientHeight >= term.scrollHeight - 8; });
function put(text, cls) {
  if (!text) return;
  const s = document.createElement("span");
  s.className = cls;
  s.textContent = text;
  term.appendChild(s);
  while (term.childNodes.length > 4000) term.removeChild(term.firstChild);
  lastNl = text.endsWith("\n");
  if (stick) term.scrollTop = term.scrollHeight;
}
const tidy = (s) => s.replace(/\r\n/g, "\n").replace(/\r/g, "");
function chipText(s) { put(tidy(s), "t-chip"); }
function note(s, cls = "t-note") { put((lastNl ? "" : "\n") + s + "\n", cls); }
let onEspLine = null;
const espTerm = {
  clean() {},
  writeLine(d) { d = String(d); note(d, "t-esp"); if (onEspLine) onEspLine(d); },
  write(d) { put(tidy(String(d)), "t-esp"); },
};

// ---------------- banner + progress
function stage(kind, title, sub = "") {
  $("stage").className = "stage " + kind;
  $("stT").textContent = title;
  $("stS").innerHTML = sub;
}
function progress(pc) {
  $("pgw").hidden = pc === null;
  if (pc === null) return;
  $("pg").value = pc;
  $("pgt").textContent = pc + " %";
}

// ---------------- state
let busy = false, stopReq = false, curTransport = null, mon = null;
function setBtns() {
  const ok = "serial" in navigator;
  $("go").disabled = !ok || busy;
  $("mon").disabled = !ok || busy;
  $("mon").textContent = mon ? "ปิด Serial" : "เปิด Serial อย่างเดียว";
  $("stop").hidden = !busy;
  $("rst").disabled = !mon;
}

// ---------------- install
async function install() {
  if (busy) return;
  let port;
  try { port = await navigator.serial.requestPort(); } catch { return; }  // closed the picker
  await stopMonitor();
  busy = true; stopReq = false; setBtns(); progress(null);
  try { await flashPort(port); }
  finally { busy = false; curTransport = null; onEspLine = null; setBtns(); }
}

async function flashPort(port) {
  stage("run", "กำลังโหลดไฟล์เฟิร์มแวร์…");
  let data;
  try {
    const r = await fetch(BIN, { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    data = new Uint8Array(await r.arrayBuffer());
  } catch (e) {
    stage("bad", "โหลดไฟล์เฟิร์มแวร์ไม่ได้", "เช็คอินเทอร์เน็ตแล้วกดใหม่ · " + esc(e.message || e));
    return;
  }
  note(`ไฟล์ ${BIN} ${data.length.toLocaleString()} ไบต์`);

  // stay at 115200 for the whole job: a faster baud makes esptool-js close + reopen the port, and on
  // many boards that reopen pulses EN = an extra reset after the user has already let go of BOOT
  const baud = 115200;
  const transport = new Transport(port, false);
  curTransport = transport;
  // every reset attempt peeks at what the chip printed: show it, and use it to tell the user what to do
  let attempt = 0, quiet = 0, normal = 0, dl = 0, found = false;
  const t0 = Date.now();
  const origPeek = transport.peek.bind(transport);
  transport.peek = () => {
    const b = origPeek();
    attempt++;
    const s = Array.from(b, (c) => String.fromCharCode(c)).join("");
    if (s.trim()) chipText((lastNl ? "" : "\n") + (s.endsWith("\n") ? s : s + "\n"));
    let sub;
    if (/waiting for download|DOWNLOAD_BOOT|UART_BOOT/.test(s)) {
      dl++;
      sub = "บอร์ดเข้าโหมดลงโปรแกรมแล้ว กำลังคุยกับชิป… กด BOOT ค้างไว้อีกนิด";
    } else if (/SPI_FAST_FLASH_BOOT|boot:0x1[0-9a-f]/i.test(s)) {
      normal++;
      sub = "บอร์ดเพิ่งรีเซ็ตแล้ว<b>บูตปกติ = ยังไม่ได้กด BOOT ค้าง</b> · กดค้างไว้เลย เว็บลองใหม่เองใน 1 วินาที";
    } else {
      quiet++;  // no ROM banner after the reset = the USB chip cannot reset this board
      sub = quiet >= 3 && normal === 0
        ? "บอร์ดยังเงียบ (รีเซ็ตทางสายไม่ได้) → <b>กด BOOT ค้างไว้ แล้วกดปุ่ม EN 1 ที</b> (BOOT ยังค้างอยู่) · ยังเงียบอีก = เปลี่ยนสาย USB (สายชาร์จอย่างเดียวส่งข้อมูลไม่ได้)"
        : "ไม่ต้องจับจังหวะ — เว็บรีเซ็ตบอร์ดแล้วลองเชื่อมต่อซ้ำเองเรื่อยๆ กดค้างไว้จนป้ายเป็นสีเขียว";
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    stage("wait", "กดปุ่ม BOOT บนบอร์ดค้างไว้เลย", `${sub}<br><span class="mut">ลองครั้งที่ ${attempt} · ${secs} วินาที</span>`);
    return b;
  };
  onEspLine = (line) => {
    if (!found && /Detecting chip type/.test(line)) {
      found = true;
      stage("ok", "✓ เจอบอร์ดแล้ว — ปล่อยปุ่ม BOOT ได้", "กำลังเตรียมลงเฟิร์มแวร์ อย่าถอดสาย USB");
    }
  };
  const loader = new ESPLoader({ transport, baudrate: baud, romBaudrate: 115200, terminal: espTerm });

  stage("wait", "กดปุ่ม BOOT บนบอร์ดค้างไว้เลย", "ไม่ต้องจับจังหวะ — เว็บรีเซ็ตบอร์ดแล้วลองเชื่อมต่อซ้ำเองเรื่อยๆ กดค้างไว้จนป้ายเป็นสีเขียว");
  let round = 0, ok = false;
  while (!stopReq && Date.now() - t0 < CONNECT_LIMIT_MS) {
    round++;
    found = false;
    note(`— เชื่อมต่อรอบที่ ${round} —`);
    try {
      await loader.main("default_reset");
      ok = true;
      break;
    } catch (e) {
      const msg = String(e && e.message || e);
      try { await transport.disconnect(); } catch {}
      if (stopReq) break;
      if (/Failed to open serial port|already open|Access denied|NetworkError/i.test(msg)) {
        stage("bad", "เปิดพอร์ตไม่ได้", "มีโปรแกรมอื่นใช้พอร์ตนี้อยู่ (Arduino IDE / PlatformIO / หน้านี้อีกแท็บ) ปิดก่อนแล้วกด เริ่มติดตั้ง ใหม่ · หรือเลือกพอร์ตผิด<br><span class=\"mut\">" + esc(msg) + "</span>");
        return;
      }
      note("ยังไม่ติด: " + msg, "t-dim");
      await sleep(300);
    }
  }
  if (!ok) {
    stage(stopReq ? "idle" : "bad", stopReq ? "หยุดแล้ว" : "เชื่อมต่อบอร์ดไม่ได้ใน 3 นาที",
      stopReq ? "" : "เช็ค: สาย USB ส่งข้อมูลได้ไหม · ไดรเวอร์ CP210x/CH340 · ลองกด BOOT ค้างแล้วกด EN 1 ที · กด คัดลอก log ส่งมาได้");
    return;
  }

  stage("ok", "✓ เจอบอร์ดแล้ว — ปล่อยปุ่ม BOOT ได้", `กำลังลงเฟิร์มแวร์ v${VER} อย่าถอดสาย USB (1–2 นาที)`);
  progress(0);
  try {
    await loader.writeFlash({
      fileArray: [{ data, address: 0 }],
      flashMode: "keep", flashFreq: "keep", flashSize: "keep",
      eraseAll: false, compress: true,
      reportProgress: (_i, done, total) => progress(Math.min(100, Math.floor((done / total) * 100))),
      calculateMD5Hash: md5hex,
    });
  } catch (e) {
    const msg = String(e && e.message || e);
    try { await transport.disconnect(); } catch {}
    progress(null);
    if (stopReq) { stage("idle", "หยุดแล้ว", "กด เริ่มติดตั้ง ใหม่ได้ บอร์ดยังลงโปรแกรมใหม่ได้เสมอ"); return; }
    stage("bad", "ลงไม่สำเร็จ — กด เริ่มติดตั้ง ใหม่ได้เลย", "บอร์ดไม่เสีย (เข้าโหมดลงโปรแกรมได้เสมอ) · ซ้ำอีก = เปลี่ยนสาย/พอร์ต USB<br><span class=\"mut\">" + esc(msg) + "</span>");
    return;
  }
  progress(100);
  note(`ลงเสร็จ ตรวจ MD5 ตรงกับไฟล์`, "t-ok");
  try { await transport.disconnect(); } catch {}
  curTransport = null;
  stage("ok", `✓ ลงเฟิร์มแวร์ v${VER} เสร็จ — กำลังรีบูตบอร์ด`, "ปล่อยปุ่ม BOOT (ถ้ายังกดอยู่) · ข้อความจากบอร์ดขึ้นในช่อง Serial ด้านล่าง");
  try { await startMonitor(port, true, true); }
  catch (e) { stage("ok", `✓ ลงเฟิร์มแวร์ v${VER} เสร็จ`, "เปิด Serial ต่อไม่ได้ (" + esc(e.message || e) + ") · ถอด USB แล้วทำข้อ 5 ต่อได้เลย"); }
}

// ---------------- Serial monitor
async function startMonitor(port, reset, afterFlash) {
  await port.open({ baudRate: 115200 });
  const m = { port, on: true, reader: null, afterFlash, line: "", any: false, ver: "", ap: "", ip: "", join: "", wire: "", wireUp: [] };
  mon = m;
  setBtns();
  note("— เปิด Serial 115200 —");
  if (!afterFlash) stage("run", "เปิด Serial อยู่", "กด <b>รีเซ็ตบอร์ด</b> เพื่อดูข้อความตอนบูต (รีเซ็ตแล้วพัดลมหยุดรอคำสั่งเหมือนเปิดไฟใหม่)");
  if (reset) await resetBoard();
  monLoop(m);
  if (afterFlash) setTimeout(() => {
    if (mon === m && !m.ver) stage("wait", "ยังไม่มีข้อความจากเฟิร์มแวร์ใหม่", "ปล่อยปุ่ม BOOT แล้ว<b>กดปุ่ม EN บนบอร์ด 1 ที</b> · เฟิร์มแวร์ลงเสร็จแล้ว (MD5 ตรง) ถอด USB ไปใช้งานได้เลยก็ได้");
  }, 8000);
}
async function monLoop(m) {
  const dec = new TextDecoder();
  while (m.on && m.port.readable) {
    let r;
    try { r = m.port.readable.getReader(); } catch { break; }
    m.reader = r;
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        if (value && value.length) { const s = dec.decode(value, { stream: true }); m.any = true; chipText(s); scan(m, s); }
      }
    } catch (e) {
      if (m.on && !m.port.readable) note("Serial หลุด (ถอดสาย USB?) " + (e.message || ""), "t-bad");
    } finally {
      try { r.releaseLock(); } catch {}
      m.reader = null;
    }
  }
  if (mon === m && m.on) { mon = null; m.on = false; try { await m.port.close(); } catch {} setBtns(); }
}
async function stopMonitor() {
  const m = mon;
  if (!m) return;
  mon = null;
  m.on = false;
  try { if (m.reader) await m.reader.cancel(); } catch {}
  for (let i = 0; i < 25 && m.reader; i++) await sleep(20);
  try { await m.port.close(); } catch {}
  note("— ปิด Serial —");
  setBtns();
}
async function resetBoard() {
  const p = mon && mon.port;
  if (!p) return;
  try {
    await p.setSignals({ dataTerminalReady: false, requestToSend: true });  // EN low
    await sleep(120);
    await p.setSignals({ dataTerminalReady: false, requestToSend: false }); // EN high, IO0 high = normal boot
    note("รีเซ็ตบอร์ดแล้ว (ไม่มีข้อความขึ้น = กดปุ่ม EN บนบอร์ด 1 ที)");
  } catch (e) {
    note("รีเซ็ตทางสายไม่ได้ (" + (e.message || e) + ") — กดปุ่ม EN บนบอร์ดแทน", "t-bad");
  }
}
function scan(m, s) {
  m.line += tidy(s);
  const parts = m.line.split("\n");
  m.line = parts.pop().slice(-400);
  for (const l of parts) {
    let k, hit = false;
    if (/^rst:0x/.test(l)) Object.assign(m, { ver: "", ap: "", ip: "", join: "", wire: "", wireUp: [] });  // new boot: forget the last one
    if (/waiting for download/.test(l)) stage("wait", "บอร์ดยังอยู่โหมดลงโปรแกรม", "<b>ปล่อยปุ่ม BOOT</b> แล้วกดปุ่ม EN บนบอร์ด 1 ที");
    if ((k = /setup Wi-Fi '([^']+)' (up|FAILED)/.exec(l))) m.ap = k[2] === "up" ? k[1] : "", hit = true;
    if ((k = /joining '([^']*)'/.exec(l))) m.join = k[1], hit = true;
    if ((k = /Wi-Fi ok ip (\d+\.\d+\.\d+\.\d+)/.exec(l))) m.ip = k[1], hit = true;
    if ((k = /V100 fan controller (\S+)/.exec(l))) m.ver = k[1], hit = true;
    if ((k = /wiring G33->LV1 (ok|NOT FOUND)/.exec(l))) m.wire = k[1] === "ok" ? "ok" : "bad", hit = true;
    if ((k = /wiring pull-up on GPIO ([\d ]+)/.exec(l))) m.wireUp = k[1].trim().split(/\s+/), hit = true;
    if (/Brownout/i.test(l)) { stage("bad", "ไฟเลี้ยงบอร์ดตก (Brownout)", "ลองเสียบพอร์ต USB หลังเครื่อง หรือใช้สายสั้นลง"); continue; }
    if (/Guru Meditation|abort\(\) was called|Backtrace:/.test(l)) { stage("bad", "บอร์ดรีสตาร์ทเพราะโปรแกรมค้าง", "กด <b>คัดลอก log</b> แล้วส่งมาให้ดู"); continue; }
    if (hit && m.ver) running(m);
  }
}
function running(m) {
  const old = m.afterFlash && m.ver !== VER;
  let sub;
  if (m.ip) sub = `อยู่ใน Wi-Fi บ้านแล้ว → เปิด <a href="http://${esc(m.ip)}" target="_blank" rel="noopener">http://${esc(m.ip)}</a> หรือ <code>http://v100fan.local</code>`;
  else if (m.ap) sub = `ใช้มือถือต่อ Wi-Fi ชื่อ <b>${esc(m.ap)}</b> → เปิด <code>http://192.168.4.1</code> ตั้ง Wi-Fi บ้าน`;
  else if (m.join) sub = `กำลังต่อ Wi-Fi <b>${esc(m.join)}</b>…`;
  else sub = "บอร์ดทำงานแล้ว";
  // 1.0.9+: boot wiring check (GPIO33 → LV1 of a powered module)
  if (m.wire === "bad") {
    const where = m.wireUp.length ? ` · <b>เจอสายโมดูลที่ GPIO ${esc(m.wireUp.join(", "))}</b> → ย้ายสายไปขา 33` : "";
    stage("bad", `เฟิร์มแวร์ v${m.ver} ทำงาน แต่สายสั่งพัดลมไม่ถึงโมดูล`,
      `<b>ตรวจสาย: GPIO33 ไม่เจอ LV1 ของโมดูล</b> — ⚠️ ขา HV ของโมดูลต้องมีไฟตอนตรวจ: แบบใหม่ต่อ HV เข้า 5V ของ ESP32 (ถ้ายังต่อ HV เข้า 12V แล้ว 12V ปิดอยู่ ผลนี้เชื่อไม่ได้) → แก้แล้วกด "รีเซ็ตบอร์ด" ตรวจใหม่ · ถ้า HV มีไฟแล้วยังขึ้น: สาย GPIO33 → LV1 หลุด หรือขา LV ของโมดูลไม่ได้รับ 3V3${where}<br>${sub}`);
    return;
  }
  const chk = m.wire === "ok" ? "✓ ตรวจสาย GPIO33 → LV1 ผ่าน (สั่งหยุดแล้วพัดลมยังหมุน: เช็คสายน้ำเงิน 3 เส้น → HV1 และค่า \"สัญญาณ PWM กลับขั้ว\" ในหน้าบอร์ด ต้องเป็น ใช่)<br>" : "";
  stage(old ? "bad" : "ok", old ? `บอร์ดยังเป็น v${m.ver} (ไม่ใช่ v${VER})` : `✓ เฟิร์มแวร์ v${m.ver} ทำงานแล้ว`, chk + sub);
}

// ---------------- MD5 (esptool-js compares it with the chip's own MD5 of the flash)
function md5hex(u8) {
  const K = new Uint32Array(64), S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const n = u8.length, total = (((n + 8) >> 6) + 1) << 6;
  const b = new Uint8Array(total);
  b.set(u8);
  b[n] = 0x80;
  const dv = new DataView(b.buffer);
  dv.setUint32(total - 8, (n * 8) >>> 0, true);
  dv.setUint32(total - 4, Math.floor(n / 536870912), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let j = 0; j < 16; j++) M[j] = dv.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      const s = S[(i >> 4) * 4 + (i & 3)];
      B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  return [a0, b0, c0, d0].map((x) => [0, 8, 16, 24].map((s) => ((x >>> s) & 255).toString(16).padStart(2, "0")).join("")).join("");
}
window.__md5hex = md5hex;  // used by the self-test

// ---------------- buttons
$("go").addEventListener("click", install);
$("mon").addEventListener("click", async () => {
  if (mon) return stopMonitor().then(() => stage("idle", "ปิด Serial แล้ว", ""));
  let port;
  try { port = await navigator.serial.requestPort(); } catch { return; }
  progress(null);
  try { await startMonitor(port, false, false); }
  catch (e) { stage("bad", "เปิดพอร์ตไม่ได้", "มีโปรแกรมอื่นใช้พอร์ตนี้อยู่ ปิดก่อนแล้วลองใหม่<br><span class=\"mut\">" + esc(e.message || e) + "</span>"); }
});
$("stop").addEventListener("click", async () => {
  stopReq = true;
  stage("run", "กำลังหยุด…");
  try { if (curTransport) await curTransport.disconnect(); } catch {}
});
$("rst").addEventListener("click", resetBoard);
$("cp").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(term.textContent); $("cp").textContent = "คัดลอกแล้ว ✓"; }
  catch { const r = document.createRange(); r.selectNodeContents(term); getSelection().removeAllRanges(); getSelection().addRange(r); $("cp").textContent = "เลือกไว้แล้ว กด Ctrl+C"; }
  setTimeout(() => ($("cp").textContent = "คัดลอก log"), 2500);
});
$("clr").addEventListener("click", () => { term.textContent = ""; lastNl = true; });
if ("serial" in navigator) {
  navigator.serial.addEventListener("disconnect", (ev) => { if (mon && ev.target === mon.port) note("สาย USB ถูกถอด", "t-bad"); });
  stage("idle", "พร้อม — เสียบ USB แล้วกด เริ่มติดตั้ง", "ไม่ต้องกดปุ่มอะไรบนบอร์ดก่อน รอป้ายเหลืองบอกให้กด BOOT");
} else {
  stage("bad", "เบราว์เซอร์นี้ต่อ USB ไม่ได้", "เปิดหน้านี้ด้วย <b>Chrome หรือ Edge บนคอม</b> (มือถือ / Safari / Firefox ใช้ไม่ได้)");
}
setBtns();
