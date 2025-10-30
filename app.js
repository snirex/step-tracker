// app.js - PWA pedometer (Hebrew UI) with jQuery + IndexedDB simple wrapper

/* ========== IndexedDB simple store ========== */
const DB_NAME = 'pedometer-db';
const DB_STORE = 'measurements';
let db = null;

function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore(DB_STORE, { keyPath: 'id', autoIncrement: true });
    };
    r.onsuccess = () => { db = r.result; res(); };
    r.onerror = e => rej(e);
  });
}

function addMeasurement(record) {
  return new Promise((res, rej) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).add(record).onsuccess = () => res();
    tx.onerror = (e) => rej(e);
  });
}

function getAllMeasurements() {
  return new Promise((res, rej) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).getAll();
    req.onsuccess = () => res(req.result || []);
    req.onerror = e => rej(e);
  });
}

function clearMeasurements() {
  return new Promise((res, rej) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    const req = tx.objectStore(DB_STORE).clear();
    req.onsuccess = () => res();
    req.onerror = e => rej(e);
  });
}

/* ========== App state ========== */
let measuring = false;
let todaySteps = 0;
let stepGoal = parseInt(localStorage.stepGoal || '5000', 10);
let lastPeakTime = 0;
let stepCooldown = 350; // ms minimum between steps
let peakThreshold = 1.1; // g over baseline
let baseline = 9.81; // gravity in m/s^2 (approx) for magnitude calculation
let hourlyBuckets = new Array(24).fill(0);

/* badges */
const BADGES = [
  { id: '1000', label: '1000 צעדים', steps: 1000 },
  { id: '5000', label: '5,000 צעדים', steps: 5000 },
  { id: '10000', label: '10,000 צעדים', steps: 10000 },
  { id: '20000', label: '20,000 צעדים', steps: 20000 }
];

/* ========== UI helpers ========== */
function updateUI() {
  $('#todaySteps').text(todaySteps);
  $('#goalInput').val(stepGoal);
  renderBadges();
  scheduleGraphDraw();
  refreshHistoryTable();
}

function renderBadges() {
  const wrap = $('#badges').empty();
  BADGES.forEach(b => {
    const earned = todaySteps >= b.steps;
    const el = $('<div>').addClass('badge').toggleClass('earned', earned).text(b.label + (earned ? ' ✅' : ''));
    wrap.append(el);
  });
}

async function refreshHistoryTable() {
  const rows = await getAllMeasurements();
  const tbody = $('#historyTable tbody').empty();
  rows.sort((a,b)=>b.ts-a.ts).forEach(r=>{
    const d = new Date(r.ts);
    const tr = $('<tr>');
    tr.append($('<td>').text(d.toLocaleString()));
    tr.append($('<td>').text(r.steps));
    tbody.append(tr);
  });
}

/* ========== sensor & algorithm ========== */
let sensor = null;
let useDeviceMotion = false;

function startSensor() {
  if (measuring) return;
  measuring = true;
  $('#startBtn').prop('disabled', true);
  $('#stopBtn').prop('disabled', false);

  // Prefer Generic Sensor API (Accelerometer) if available
  if ('Accelerometer' in window) {
    try {
      sensor = new Accelerometer({ frequency: 20 });
      sensor.addEventListener('reading', () => {
        const ax = sensor.x || 0, ay = sensor.y || 0, az = sensor.z || 0;
        processAcceleration(ax, ay, az);
      });
      sensor.addEventListener('error', e => {
        console.warn('Accelerometer error', e);
        fallbackDeviceMotion();
      });
      sensor.start();
      console.log('Using Accelerometer');
      return;
    } catch (e) {
      console.warn('Accelerometer unavailable', e);
      fallbackDeviceMotion();
      return;
    }
  }

  // Fallback to DeviceMotionEvent
  if ('DeviceMotionEvent' in window) {
    // some browsers require permission
    if (typeof DeviceMotionEvent.requestPermission === 'function') {
      DeviceMotionEvent.requestPermission().then(perm => {
        if (perm === 'granted') {
          useDeviceMotion = true;
          window.addEventListener('devicemotion', deviceMotionHandler);
          console.log('Using DeviceMotion granted');
        } else {
          alert('ההרשאה לחיישן נדחתה — לא ניתן למדוד צעדים מדויקים.');
          stopSensor();
        }
      }).catch(e => {
        console.warn(e);
        alert('שגיאה בבקשת ההרשאה לחיישן.');
        stopSensor();
      });
    } else {
      useDeviceMotion = true;
      window.addEventListener('devicemotion', deviceMotionHandler);
    }
  } else {
    alert('הדפדפן אינו תומך בחיישני תנועה. נסה דפדפן עדכני (Chrome/Edge) או השתמש באפליקציה נייטיב.');
    stopSensor();
  }
}

function deviceMotionHandler(ev) {
  if (!measuring) return;
  const a = ev.accelerationIncludingGravity || ev.acceleration || {};
  processAcceleration(a.x||0,a.y||0,a.z||0);
}

function fallbackDeviceMotion() {
  if ('DeviceMotionEvent' in window) {
    useDeviceMotion = true;
    window.addEventListener('devicemotion', deviceMotionHandler);
  } else {
    alert('לא נמצא חיישן תאוצה זמין.');
    stopSensor();
  }
}

function stopSensor() {
  measuring = false;
  $('#startBtn').prop('disabled', false);
  $('#stopBtn').prop('disabled', true);
  if (sensor && typeof sensor.stop === 'function') {
    try { sensor.stop(); } catch {}
  }
  if (useDeviceMotion) window.removeEventListener('devicemotion', deviceMotionHandler);
  sensor = null;
  useDeviceMotion = false;
}

/* simple step recognition based on magnitude peaks */
function processAcceleration(x,y,z) {
  const now = Date.now();
  const mag = Math.sqrt((x*x)+(y*y)+(z*z));
  // compute g difference from gravity baseline
  const g = mag / 9.81;
  // peak detection
  if (g > peakThreshold && (now - lastPeakTime) > stepCooldown) {
    lastPeakTime = now;
    registerStep(now);
  }
}

/* register a step: update buckets, store measurement */
function registerStep(ts, manual=false, count=1) {
  todaySteps += count;
  const hour = new Date(ts).getHours();
  hourlyBuckets[hour] = (hourlyBuckets[hour] || 0) + count;
  // store as a measurement record
  addMeasurement({ ts, steps: count, manual: !!manual }).catch(console.error);
  updateUI();
  checkGoal();
}

/* ========== goals & notifications ========== */
function checkGoal() {
  if (todaySteps >= stepGoal) {
    notifyUser(`הושגה המטרה: ${stepGoal} צעדים! 👟`);
  } else {
    const remaining = stepGoal - todaySteps;
    if (remaining <= 200) {
      notifyUser(`עוד ${remaining} צעדים והגעת למטרה!`);
    }
  }
}

async function notifyUser(text) {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    new Notification('מחשב צעדים', { body: text, tag: 'pedometer-alert' });
  } else if (Notification.permission !== 'denied') {
    const perm = await Notification.requestPermission();
    if (perm === 'granted') new Notification('מחשב צעדים', { body: text });
  }
}

/* ========== graph drawing ========== */
let graphDrawTimeout = null;
function scheduleGraphDraw() {
  if (graphDrawTimeout) clearTimeout(graphDrawTimeout);
  graphDrawTimeout = setTimeout(drawGraph, 120);
}
function drawGraph() {
  const c = document.getElementById('dayGraph');
  if (!c) return;
  const ctx = c.getContext('2d');
  const w = c.width = c.clientWidth * devicePixelRatio;
  const h = c.height = 160 * devicePixelRatio;
  ctx.clearRect(0,0,w,h);
  // find max
  const max = Math.max(...hourlyBuckets, 10);
  const padding = 12 * devicePixelRatio;
  const usableW = w - padding*2;
  const barW = usableW / 24;
  // draw bars
  hourlyBuckets.forEach((v,i)=>{
    const x = padding + i*barW + 2*devicePixelRatio;
    const barH = (v / max) * (h - padding*2);
    ctx.fillStyle = '#0f172a33';
    ctx.fillRect(x, h - padding - barH, barW - 4*devicePixelRatio, barH);
    // hour label
    ctx.font = `${10*devicePixelRatio}px sans-serif`;
    ctx.fillStyle = '#0b1220';
    ctx.fillText(String(i), x, h - 2);
  });
}

/* ========== export CSV ========== */
async function exportCSV() {
  const rows = await getAllMeasurements();
  const header = ['timestamp_iso','timestamp_ms','steps','manual'];
  const lines = [header.join(',')];
  rows.forEach(r=>{
    lines.push([new Date(r.ts).toISOString(), r.ts, r.steps, r.manual?1:0].join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pedometer_${(new Date()).toISOString().slice(0,10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/* ========== helpers for daily reset ========== */
/* Reset daily counts at midnight (simple approach) */
function scheduleMidnightReset() {
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate()+1);
  const ms = tomorrow - now + 200; // safe buffer
  setTimeout(()=> {
    // push today's summary? keep for history
    // clear aggregates
    todaySteps = 0;
    hourlyBuckets = new Array(24).fill(0);
    updateUI();
    scheduleMidnightReset();
  }, ms);
}

/* ========== init & event handlers ========== */
$(async function(){
  await openDB();
  // load persisted stepGoal
  stepGoal = parseInt(localStorage.stepGoal || '5000', 10);
  // load stored measurements to build today's count
  const rows = await getAllMeasurements();
  const today = new Date();
  rows.forEach(r=>{
    const d = new Date(r.ts);
    if (d.toDateString() === today.toDateString()) {
      todaySteps += r.steps;
      hourlyBuckets[d.getHours()] = (hourlyBuckets[d.getHours()] || 0) + r.steps;
    }
  });

  updateUI();
  scheduleMidnightReset();

  // UI bindings
  $('#setGoal').on('click', ()=>{
    const v = parseInt($('#goalInput').val()||'5000',10);
    if (!isNaN(v) && v>0) {
      stepGoal = v;
      localStorage.stepGoal = v;
      updateUI();
    }
  });

  $('#startBtn').on('click', () => {
    startSensor();
    notifyUser('המדידה התחילה — שים לב שהספירה פועלת כאשר הדף פתוח.');
  });
  $('#stopBtn').on('click', () => {
    stopSensor();
    notifyUser('המדידה הופסקה.');
  });

  $('#addManual').on('click', async ()=>{
    const amount = parseInt($('#manualAmount').val()||'0',10);
    if (amount<=0) return alert('הכנס מספר צעדים חוקי.');
    registerStep(Date.now(), true, amount);
    await notifyUser(`הוספת ${amount} צעדים ידנית.`);
  });

  $('#resetBtn').on('click', async ()=>{
    if (!confirm('אתה בטוח שברצונך למחוק את כל המדידות?')) return;
    await clearMeasurements();
    todaySteps = 0;
    hourlyBuckets = new Array(24).fill(0);
    updateUI();
    notifyUser('כל המדידות נמחקו.');
  });

  $('#exportCSV').on('click', exportCSV);

  $('#darkToggle').on('click', ()=>{
    const body = $('body');
    if (body.hasClass('light')) {
      body.removeClass('light').addClass('dark');
      localStorage.theme = 'dark';
    } else {
      body.removeClass('dark').addClass('light');
      localStorage.theme = 'light';
    }
  });

  // restore theme
  if (localStorage.theme === 'dark') $('body').removeClass('light').addClass('dark');

  // request Notification permission proactively (optional)
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(()=>{});
  }

  // small animation using jQuery when steps updated
  const observer = new MutationObserver(()=> {
    $('#todaySteps').stop(true,true).animate({opacity:0.4},120).animate({opacity:1},300);
  });
  observer.observe(document.getElementById('todaySteps'), { childList:true, subtree:true });

  // draw initial graph
  drawGraph();
});
