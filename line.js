/* ===== LINEスタンプモード（旧 gazou-resize-tool を移植） =====
   画像変換側と名前がぶつからないよう、全体を関数の中に閉じ込めている。
   背景透過は remove.bg（2026年12月にAPI終了）の代わりに、画像変換側の
   loadBgLib / hasTransparency / applyMask（@imgly/background-removal、端末内処理）を使う。 */
(function(){
const SIZES = {
  main:  { w:240, h:240, label:'main',  pad:0 },
  stamp: { w:370, h:320, label:'stamp', pad:10 },
  tab:   { w:96,  h:74,  label:'tab',   pad:0 },
};
// 背景透過に渡す画像の長辺上限。出力は最大370pxなので、これで十分きれいに切り抜ける
const BG_MAX_DIM = 1200;
const bgModelSelect = document.getElementById('lsBgModel');
try{
  const saved = localStorage.getItem('lineStampBgModel');
  if(saved && bgModelSelect.querySelector(`option[value="${saved}"]`)) bgModelSelect.value = saved;
}catch(e){}
bgModelSelect.addEventListener('change', ()=>{
  try{ localStorage.setItem('lineStampBgModel', bgModelSelect.value); }catch(e){}
});
const bgCleanCheck = document.getElementById('lsBgClean');
try{ if(localStorage.getItem('lineStampBgClean') === '0') bgCleanCheck.checked = false; }catch(e){}
bgCleanCheck.addEventListener('change', ()=>{
  try{ localStorage.setItem('lineStampBgClean', bgCleanCheck.checked ? '1' : '0'); }catch(e){}
});

// ZIP作成(JSZip)・1MB以下への減色(UPNG+pako)の部品は、書き出すときに初めて読み込む
const scriptCache = {};
function loadScript(src){
  if(!scriptCache[src]){
    scriptCache[src] = new Promise((resolve, reject)=>{
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = ()=>{ delete scriptCache[src]; reject(new Error('部品の読み込みに失敗しました')); };
      document.head.appendChild(s);
    });
  }
  return scriptCache[src];
}
async function loadExportLibs(){
  await loadScript('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js');
  await loadScript('https://cdnjs.cloudflare.com/ajax/libs/pako/2.1.0/pako.min.js');
  await loadScript('https://cdnjs.cloudflare.com/ajax/libs/upng-js/2.1.0/UPNG.js');
}

let files = []; // {id, file, url}

const dropEl = document.getElementById('drop');
const fileInput = document.getElementById('lsFileInput');
const thumbsEl = document.getElementById('thumbs');
const runBtn = document.getElementById('lsRunBtn');
const statusEl = document.getElementById('status');
const thumbsBar = document.getElementById('thumbsBar');
const thumbsCount = document.getElementById('thumbsCount');
const clearAllBtn = document.getElementById('clearAllBtn');
const selAllBtn = document.getElementById('selAllBtn');
const selNoneBtn = document.getElementById('selNoneBtn');

// ── アップロード画像の永続化（IndexedDB） ──
// 追加した画像（元データ＋文字設定）をこのブラウザに保存し、再訪時に復元する。
// 画像は端末外には出ない（背景透過もこの端末の中で行う）。
const IDB_NAME = 'gazou-resize-tool';
const IDB_STORE = 'uploads';
let idbPromise = null;

function openIdb(){
  if(idbPromise) return idbPromise;
  idbPromise = new Promise((resolve, reject)=>{
    let req;
    try{ req = indexedDB.open(IDB_NAME, 1); }
    catch(e){ reject(e); return; }
    req.onupgradeneeded = ()=>{
      if(!req.result.objectStoreNames.contains(IDB_STORE)){
        req.result.createObjectStore(IDB_STORE, { keyPath:'id' });
      }
    };
    req.onsuccess = ()=> resolve(req.result);
    req.onerror = ()=> reject(req.error);
  }).catch(err=>{ console.warn('IndexedDB利用不可:', err); return null; });
  return idbPromise;
}

function idbTx(mode, fn){
  return openIdb().then(db=>{
    if(!db) return null;
    return new Promise((resolve, reject)=>{
      const tx = db.transaction(IDB_STORE, mode);
      const store = tx.objectStore(IDB_STORE);
      let out;
      Promise.resolve(fn(store)).then(v=>{ out = v; });
      tx.oncomplete = ()=> resolve(out);
      tx.onerror = ()=> reject(tx.error);
      tx.onabort = ()=> reject(tx.error);
    }).catch(err=>{ console.warn('IndexedDB操作失敗:', err); return null; });
  });
}

// files[] の1要素を保存用レコードに変換
const DEFAULT_EDIT_CFG = { zoomPct:100, offsetXPct:0, offsetYPct:0, padColor:'transparent', bgRemoval:true };
// style が null のときは「いつもの」（丸ゴシック極太＋自動の縁取り）。スタイルを選ぶと、フォント・塗り・縁・影・光彩をここに持つ
const DEFAULT_TEXT_CFG = { enabled:false, text:'', xPct:50, yPct:85, fontPct:12, color:'#2E3A46', outline:true, bgStyle:'outline', tailDir:'down', stretchPct:100, style:null };

function toRecord(f){
  return { id:f.id, name:f.file.name, blob:f.blob, textCfg:f.textCfg, editCfg:f.editCfg, addedAt:f.addedAt || Date.now() };
}
function persistFile(f){ return idbTx('readwrite', store=> store.put(toRecord(f))); }
function unpersistFile(id){ return idbTx('readwrite', store=> store.delete(id)); }
function unpersistAll(){ return idbTx('readwrite', store=> store.clear()); }

function restoreFiles(){
  return idbTx('readonly', store=> new Promise(res=>{
    const r = store.getAll();
    r.onsuccess = ()=> res(r.result || []);
    r.onerror = ()=> res([]);
  })).then(records=>{
    if(!records || !records.length) return;
    records.sort((a,b)=> (a.addedAt||0) - (b.addedAt||0));
    records.forEach(rec=>{
      if(files.some(f=>f.id===rec.id)) return;
      const url = URL.createObjectURL(rec.blob);
      files.push({
        id: rec.id,
        file: { name: rec.name },
        blob: rec.blob,
        url,
        addedAt: rec.addedAt,
        textCfg: Object.assign({}, DEFAULT_TEXT_CFG, rec.textCfg || {}),
        editCfg: Object.assign({}, DEFAULT_EDIT_CFG, rec.editCfg || {}),
        selected: true,
        bgRemovedUrl: null,
      });
    });
    renderThumbs();
    updateRunBtn();
  });
}

// ストレージ退避を受けにくくする（対応ブラウザのみ・任意）
if(navigator.storage && navigator.storage.persist){
  navigator.storage.persist().catch(()=>{});
}

dropEl.addEventListener('click', ()=> fileInput.click());
fileInput.addEventListener('change', e=>{
  handleFiles(e.target.files);
  fileInput.value = ''; // 同じファイルを続けて選び直せるように
});

// ドラッグ＆ドロップは画像変換側のページ全体の受け口が受け取り、このモードのときは handleFiles に回してくる

function fileKey(f){ return `${f.name}__${f.size}__${f.lastModified||0}`; }

function isHeic(f){ return /heic|heif/i.test(f.type) || /\.(heic|heif)$/i.test(f.name); }

// HEIC（iPhoneの写真）はブラウザで表示できないことが多いので、取り込むときにPNGにしておく
async function toUsableImage(f){
  if(!isHeic(f)) return f;
  if(typeof heic2any === 'undefined') throw new Error('HEICの読み込み部品がありません');
  const out = await heic2any({ blob: f, toType: 'image/png' });
  const blob = Array.isArray(out) ? out[0] : out;
  return new File([blob], f.name.replace(/\.(heic|heif)$/i, '') + '.png', { type:'image/png', lastModified: f.lastModified });
}

let intake = Promise.resolve();
function handleFiles(list){
  const arr = Array.from(list);
  intake = intake.then(()=> addFiles(arr)).catch(()=>{});
  return intake;
}

async function addFiles(list){
  const existing = new Set(files.map(f=> f.blob ? fileKey(f.blob) : ''));
  let added = 0, skippedDup = 0, skippedType = 0, failed = 0;
  if(list.some(isHeic)){ statusEl.className = 'status'; statusEl.textContent = 'HEICを読み込んでいます…'; }
  for(const orig of list){
    if(!(orig.type || '').startsWith('image/') && !isHeic(orig)){ skippedType++; continue; }
    let f;
    try{ f = await toUsableImage(orig); }catch(e){ failed++; continue; }
    if(existing.has(fileKey(f))){ skippedDup++; continue; }
    existing.add(fileKey(f));
    const id = Date.now()+'-'+Math.random().toString(36).slice(2,7);
    const url = URL.createObjectURL(f);
    const entry = {
      id, file:f, blob:f, url, addedAt:Date.now(),
      textCfg: Object.assign({}, DEFAULT_TEXT_CFG),
      editCfg: Object.assign({}, DEFAULT_EDIT_CFG),
      selected: true,
      bgRemovedUrl: null,
    };
    files.push(entry);
    persistFile(entry);
    added++;
  }
  renderThumbs();
  updateRunBtn();

  if(added || skippedDup || skippedType || failed){
    const parts = [];
    if(added) parts.push(`${added}枚追加しました`);
    if(failed) parts.push(`${failed}枚は読み込めませんでした`);
    if(skippedDup) parts.push(`${skippedDup}枚は追加済みのためスキップ`);
    if(skippedType) parts.push(`${skippedType}件は画像でないためスキップ`);
    statusEl.className = 'status' + (added ? ' ok' : '');
    statusEl.textContent = parts.join(' / ');
  }
}

function removeFile(id){
  const f = files.find(x=>x.id===id);
  if(f && f.url) URL.revokeObjectURL(f.url);
  files = files.filter(f=>f.id!==id);
  unpersistFile(id);
  renderThumbs();
  updateRunBtn();
}

function clearAllFiles(){
  files.forEach(f=>{ if(f.url) URL.revokeObjectURL(f.url); });
  files = [];
  unpersistAll();
  renderThumbs();
  updateRunBtn();
}

function renderThumbs(){
  thumbsEl.innerHTML = '';
  if(thumbsBar){
    thumbsBar.style.display = files.length ? 'flex' : 'none';
    if(thumbsCount) thumbsCount.textContent = files.length ? `${files.length}枚を保存中` : '';
  }
  files.forEach(f=>{
    const div = document.createElement('div');
    div.className = 'thumb';
    const hasText = f.textCfg.enabled && f.textCfg.text.trim();
    const isSelected = f.selected !== false;
    const hasBgDone = !!f.bgRemovedUrl;
    div.innerHTML = `<img src="${f.url}">`
      + `<input type="checkbox" class="sel" ${isSelected?'checked':''} title="書き出し対象">`
      + `<button class="rm">✕</button>`
      + `<button class="txt${hasText?' on':''}">Aa</button>`
      + (hasBgDone ? `<div class="badge">透過済</div>` : '')
      + (isLineUsed(f) ? `<div class="badge used" title="前にLINEスタンプの書き出しに使った画像">LINE使用済</div>` : '')
      + `<div class="name">${f.file.name}</div>`;
    div.querySelector('.rm').onclick = e=>{ e.stopPropagation(); removeFile(f.id); };
    div.querySelector('.txt').onclick = e=>{ e.stopPropagation(); openTextEditor(f.id); };
    div.querySelector('.sel').addEventListener('change', e=>{
      f.selected = e.target.checked;
      updateRunBtn();
    });
    div.querySelector('.sel').addEventListener('click', e=> e.stopPropagation());
    // 書き出し選択チェックボックス以外（サムネイル画像・名前など）をタップしたら編集画面を開く
    div.addEventListener('click', ()=> openTextEditor(f.id));
    thumbsEl.appendChild(div);
  });
}

document.querySelectorAll('#lineApp .opts .opt').forEach(opt=>{
  const cb = opt.querySelector('input');
  cb.addEventListener('change', ()=>{
    opt.classList.toggle('active', cb.checked);
    updateRunBtn();
  });
  // 「文字」チェックはサイズ選択チェックとは独立して切り替えられるようにする
  const textCb = opt.querySelector('.text-include');
  if(textCb){
    textCb.addEventListener('click', e=> e.stopPropagation());
    textCb.addEventListener('change', e=> e.stopPropagation());
  }
});

function selectedSizes(){
  return Array.from(document.querySelectorAll('#lineApp .opts .opt')).filter(o=>o.querySelector('input').checked).map(o=>o.dataset.key);
}

// そのサイズ（stamp/main/tab）に文字を含めるかどうか
function textIncludedForKey(key){
  const opt = document.querySelector(`#lineApp .opts .opt[data-key="${key}"]`);
  const cb = opt && opt.querySelector('.text-include');
  return cb ? cb.checked : true;
}

// ── 任意サイズ ──
let customSizes = []; // {id, label, w, h, marginPct, includeText}
const customListEl = document.getElementById('customList');
const customLabel = document.getElementById('customLabel');
const customW = document.getElementById('customW');
const customH = document.getElementById('customH');
const customAddBtn = document.getElementById('customAddBtn');
const customIncludeText = document.getElementById('customIncludeText');
const customMargin = document.getElementById('customMargin');
const customMarginVal = document.getElementById('customMarginVal');

customMargin.addEventListener('input', ()=>{
  const v = +customMargin.value;
  customMarginVal.textContent = v===0 ? '0%（縮小なし）' : `${v}%`;
});

function renderCustomList(){
  customListEl.innerHTML = '';
  customSizes.forEach(c=>{
    const div = document.createElement('div');
    div.className = 'custom-item';
    const marginNote = c.marginPct ? `　余白${c.marginPct}%` : '';
    div.innerHTML = `<span><b>${c.label}</b>　${c.w}×${c.h}px${marginNote}</span>`
      + `<label class="check-inline"><input type="checkbox" class="custom-text-include" ${c.includeText?'checked':''}> 文字</label>`
      + `<button class="rm">✕ 削除</button>`;
    div.querySelector('.custom-text-include').addEventListener('change', e=>{
      c.includeText = e.target.checked;
    });
    div.querySelector('.rm').onclick = ()=>{
      customSizes = customSizes.filter(x=>x.id!==c.id);
      renderCustomList();
      updateRunBtn();
    };
    customListEl.appendChild(div);
  });
}

customAddBtn.addEventListener('click', ()=>{
  const w = parseInt(customW.value, 10);
  const h = parseInt(customH.value, 10);
  if(!w || !h || w<1 || h<1){
    statusEl.className = 'status err';
    statusEl.textContent = '幅と高さを正しく入力してください';
    return;
  }
  const label = (customLabel.value.trim() || 'custom').replace(/[^\w\-ぁ-んァ-ヶ一-龠ー]/g, '');
  const marginPct = +customMargin.value;
  const includeText = customIncludeText.checked;
  customSizes.push({ id: Date.now()+'-'+Math.random().toString(36).slice(2,5), label, w, h, marginPct, includeText });
  customLabel.value = ''; customW.value=''; customH.value=''; customIncludeText.checked = false;
  statusEl.className = 'status'; statusEl.textContent = '';
  renderCustomList();
  updateRunBtn();
});

function selectedFiles(){
  return files.filter(f=> f.selected !== false);
}

function updateRunBtn(){
  const sizes = selectedSizes();
  const totalSizeCount = sizes.length + customSizes.length;
  const selFiles = selectedFiles();
  if(files.length === 0){
    runBtn.disabled = true; runBtn.textContent = '画像を追加してください';
  } else if(selFiles.length === 0){
    runBtn.disabled = true; runBtn.textContent = 'チェックのついた画像がありません';
  } else if(totalSizeCount === 0){
    runBtn.disabled = true; runBtn.textContent = 'サイズを1つ以上選んでください';
  } else {
    runBtn.disabled = false;
    runBtn.textContent = `${selFiles.length}枚 × ${totalSizeCount}サイズ を書き出す`;
  }
}

if(selAllBtn) selAllBtn.addEventListener('click', ()=>{
  files.forEach(f=> f.selected = true);
  renderThumbs(); updateRunBtn();
});
if(selNoneBtn) selNoneBtn.addEventListener('click', ()=>{
  files.forEach(f=> f.selected = false);
  renderThumbs(); updateRunBtn();
});
function loadImage(url){
  return new Promise((res, rej)=>{
    const img = new Image();
    img.onload = ()=> res(img);
    img.onerror = rej;
    img.src = url;
  });
}

// 背景透過：画像変換側の部品（@imgly/background-removal）を使い、この端末の中で切り抜く。
// もともと透明な画像（透過済みPNGなど）はAIに通さずそのまま使う。
async function removeBackground(img, onProgress){
  const say = t=>{ if(onProgress) onProgress(t); };
  const scale = Math.min(1, BG_MAX_DIM / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
  c.height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
  const cx = c.getContext('2d');
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(img, 0, 0, c.width, c.height);

  let result;
  if(window.hasTransparency(c)){
    // もともと透明な画像はAIに通さない。仕上げがオンなら残りかすだけ消す
    result = bgCleanCheck.checked ? window.cleanCanvasAlpha(c) : c;
  }else{
    say('背景切り抜きの準備をしています…');
    let lib;
    try{ lib = await window.loadBgLib(); }
    catch(e){ throw new Error('背景切り抜きの準備に失敗しました。通信状況を確認して、もう一度お試しください。'); }
    const input = await window.canvasToBlob(c, 'image/png');
    const aiBlob = await lib.removeBackground(input, {
      model: bgModelSelect.value,
      output: { format:'image/png' },
      progress: (key, current, total)=>{
        if(/^fetch/.test(key) && total) say(`AIのデータを読み込んでいます（初回のみ）… ${Math.round(current/total*100)}%`);
        else say('背景を消しています…');
      },
    });
    const maskUrl = URL.createObjectURL(aiBlob);
    let maskImg;
    try{ maskImg = await loadImage(maskUrl); } finally { URL.revokeObjectURL(maskUrl); }
    // AIの透明度を元の画像に掛け合わせる（色は元の画像のまま）
    result = window.applyMask(c, maskImg, bgCleanCheck.checked);
  }
  const blob = await window.canvasToBlob(result, 'image/png');
  return loadImage(URL.createObjectURL(blob));
}

// ファイルごとの背景透過結果をキャッシュする（同じ画像で何度もAIを動かさないため）
async function getBgRemovedImage(f, img, onProgress){
  if(f.bgRemovedUrl){
    return loadImage(f.bgRemovedUrl);
  }
  const outImg = await removeBackground(img, onProgress);
  f.bgRemovedUrl = outImg.src;
  return outImg;
}

// アスペクト比を保って収める（トリミングしない・余白を追加）。余白色は transparent か white。zoomPctで拡大表示（はみ出た分は自動トリミング）
function renderToCanvas(img, targetW, targetH, innerPad, padColor, zoomPct, offsetXPct, offsetYPct){
  const canvas = document.createElement('canvas');
  canvas.width = targetW; canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0,0,targetW,targetH);
  if(padColor === 'white'){
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0,0,targetW,targetH);
  }

  const boxW = targetW - innerPad*2;
  const boxH = targetH - innerPad*2;

  const zoom = (zoomPct || 100) / 100;
  const scale = Math.min(boxW/img.width, boxH/img.height) * zoom;
  const drawW = img.width*scale;
  const drawH = img.height*scale;
  // 横位置・縦位置：-100〜100(%)を、キャンバス幅/高さの半分を最大移動量としてずらす
  const shiftX = ((offsetXPct||0)/100) * (targetW/2);
  const shiftY = ((offsetYPct||0)/100) * (targetH/2);
  const dx = (targetW - drawW)/2 + shiftX;
  const dy = (targetH - drawH)/2 + shiftY;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0,0,targetW,targetH);
  ctx.clip();
  ctx.drawImage(img, dx, dy, drawW, drawH);
  ctx.restore();
  return canvas;
}

// 任意サイズ用：余白なしで枠いっぱいに埋める（中央基準ではみ出た部分を自動トリミング）
function renderToCanvasCover(img, targetW, targetH, marginPct, padColor){
  const canvas = document.createElement('canvas');
  canvas.width = targetW; canvas.height = targetH;
  const ctx = canvas.getContext('2d');

  if(padColor === 'white'){
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0,0,targetW,targetH);
  }

  const shrink = 1 - Math.min(30, Math.max(0, marginPct||0))/100;
  const scale = Math.max(targetW/img.width, targetH/img.height) * shrink;
  const drawW = img.width*scale;
  const drawH = img.height*scale;
  const dx = (targetW - drawW)/2;
  const dy = (targetH - drawH)/2;

  ctx.drawImage(img, dx, dy, drawW, drawH);
  return canvas;
}

// ── 文字追加エディタ ──
const teOverlay = document.getElementById('teOverlay');
const teBox = teOverlay.querySelector('.te-box');
const tePreviewContainer = document.getElementById('tePreviewContainer');
const tePreviewImg = document.getElementById('tePreviewImg');
const teTextLabel = document.getElementById('teTextLabel');
const teTextInput = document.getElementById('teTextInput');
const teFontSize = document.getElementById('teFontSize');
const teColor = document.getElementById('teColor');
const teOutline = document.getElementById('teOutline');
const teStyleToggle = document.getElementById('teStyleToggle');
const teTailRow = document.getElementById('teTailRow');
const teTailToggle = document.getElementById('teTailToggle');
const teStretch = document.getElementById('teStretch');
const teColorRow = document.getElementById('teColorRow');
const teColorReset = document.getElementById('teColorReset');
const TE_DEFAULT_COLOR = '#2E3A46';
let teBgStyle = 'outline';
let teTailDir = 'down';
let teCurrentFileId = null;
let teDragging = false;

const teZoom = document.getElementById('teZoom');
const teZoomVal = document.getElementById('teZoomVal');
const tePosX = document.getElementById('tePosX');
const tePosXVal = document.getElementById('tePosXVal');
const tePosY = document.getElementById('tePosY');
const tePosYVal = document.getElementById('tePosYVal');

function formatPosLabel(v, negLabel, posLabel){
  if(v === 0) return '中央';
  return v < 0 ? `${negLabel} ${Math.abs(v)}%` : `${posLabel} ${v}%`;
}
const tePadToggle = document.getElementById('tePadToggle');
const teBgToggle = document.getElementById('teBgToggle');
const teBgPreviewBtn = document.getElementById('teBgPreviewBtn');
const teBackdropToggle = document.getElementById('teBackdropToggle');
const tePreviewLabel = document.getElementById('tePreviewLabel');
const teOverflowWarning = document.getElementById('teOverflowWarning');
const teDownloadBtn = document.getElementById('teDownloadBtn');
const teCopyBtn = document.getElementById('teCopyBtn');
const teTextCanvas = document.getElementById('teTextCanvas');
const teStyleStrip = document.getElementById('teStyleStrip');
const teFont = document.getElementById('teFont');
const teStrokeColor = document.getElementById('teStrokeColor');
const teStrokeW = document.getElementById('teStrokeW');
const teApplyAll = document.getElementById('teApplyAll');
let teStyle = null; // 編集中の文字スタイル（null は「いつもの」）
let tePadColor = 'transparent';

// 編集画面プレビュー枠に使うサイズ（優先順位：スタンプ＞メイン＞トークタブ＞先頭の任意サイズ）
function getPreviewTargetSize(){
  const sizes = selectedSizes();
  if(sizes.includes('stamp')) return SIZES.stamp;
  if(sizes.includes('main')) return SIZES.main;
  if(sizes.includes('tab')) return SIZES.tab;
  if(customSizes.length) return { w:customSizes[0].w, h:customSizes[0].h, label:customSizes[0].label, pad:0 };
  return SIZES.stamp;
}

// 現在プレビューしているサイズが「文字」チェックを含めるかどうか（getPreviewTargetSizeと同じ優先順位）
function getPreviewIncludesText(){
  const sizes = selectedSizes();
  if(sizes.includes('stamp')) return textIncludedForKey('stamp');
  if(sizes.includes('main')) return textIncludedForKey('main');
  if(sizes.includes('tab')) return textIncludedForKey('tab');
  if(customSizes.length) return !!customSizes[0].includeText;
  return textIncludedForKey('stamp');
}

function applyPreviewFrame(){
  const s = getPreviewTargetSize();
  // CSSのaspect-ratio+max-heightの組み合わせだけに任せると、実際の書き出し比率とズレることがあるため、
  // 幅と高さを自分で計算して確実に同じ比率にする
  const parentW = tePreviewContainer.parentElement.clientWidth || 384;
  const maxH = Math.min(300, window.innerHeight * 0.38);
  let boxW = parentW, boxH = boxW * (s.h / s.w);
  if(boxH > maxH){ boxH = maxH; boxW = boxH * (s.w / s.h); }
  tePreviewContainer.style.width = boxW + 'px';
  tePreviewContainer.style.height = boxH + 'px';
  const includesText = getPreviewIncludesText();
  if(tePreviewLabel){
    tePreviewLabel.textContent = includesText
      ? `プレビュー：${s.label}（${s.w}×${s.h}px）`
      : `プレビュー：${s.label}（${s.w}×${s.h}px）※このサイズは文字なしで書き出されます`;
  }
  teTextLabel.style.display = includesText ? '' : 'none';
  updateTeTailPosition();
  if(!includesText) document.getElementById('teTail').style.display = 'none';
  const zoomPct = +teZoom.value || 100;
  const posXPct = +tePosX.value || 0;
  const posYPct = +tePosY.value || 0;
  tePreviewImg.style.transform = `translate(${posXPct*0.5}%, ${posYPct*0.5}%) scale(${zoomPct/100})`;
  tePreviewImg.style.transformOrigin = 'center center';
  tePreviewContainer.style.background = (tePadColor === 'white') ? '#FFFFFF'
    : 'repeating-conic-gradient(#EEE 0% 25%, #FAFAFA 0% 50%) 50% / 16px 16px';
  // トーク画面の背景色を選んでいる場合はそちらを優先
  const activeBackdrop = teBackdropToggle.querySelector('button.active');
  const backdrop = activeBackdrop ? activeBackdrop.dataset.backdrop : 'checker';
  tePreviewContainer.classList.toggle('backdrop-light', backdrop==='light');
  tePreviewContainer.classList.toggle('backdrop-dark', backdrop==='dark');
  if(backdrop === 'checker'){
    tePreviewContainer.style.background = (tePadColor === 'white') ? '#FFFFFF'
      : 'repeating-conic-gradient(#EEE 0% 25%, #FAFAFA 0% 50%) 50% / 16px 16px';
  }else{
    tePreviewContainer.style.background = '';
  }
}

teZoom.addEventListener('input', ()=>{
  const v = +teZoom.value;
  teZoomVal.textContent = v===100 ? '100%（そのまま・切れる心配なし）' : `${v}%（少し拡大・端が切れる場合があります）`;
  applyPreviewFrame();
});

tePosX.addEventListener('input', ()=>{
  tePosXVal.textContent = formatPosLabel(+tePosX.value, '左へ', '右へ');
  applyPreviewFrame();
});

tePosY.addEventListener('input', ()=>{
  tePosYVal.textContent = formatPosLabel(+tePosY.value, '上へ', '下へ');
  applyPreviewFrame();
});

tePadToggle.querySelectorAll('button').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    tePadColor = btn.dataset.pad;
    tePadToggle.querySelectorAll('button').forEach(b=> b.classList.toggle('active', b===btn));
    applyPreviewFrame();
  });
});

teBackdropToggle.querySelectorAll('button').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    teBackdropToggle.querySelectorAll('button').forEach(b=> b.classList.toggle('active', b===btn));
    applyPreviewFrame();
  });
});

teBgToggle.addEventListener('change', ()=>{
  if(teBgToggle.checked){
    teBgPreviewBtn.style.display = '';
  }
  // 透過済みの結果があれば、スイッチに合わせてプレビューも切り替える
  const f = files.find(x=>x.id===teCurrentFileId);
  if(f) tePreviewImg.src = (teBgToggle.checked && f.bgRemovedUrl) ? f.bgRemovedUrl : f.url;
});

teBgPreviewBtn.addEventListener('click', async ()=>{
  const f = files.find(x=>x.id===teCurrentFileId);
  if(!f) return;
  teBgPreviewBtn.disabled = true;
  teBgPreviewBtn.textContent = '処理中…';
  try{
    const img = await loadImage(f.url);
    const outImg = await getBgRemovedImage(f, img, t=>{ teBgPreviewBtn.textContent = t; });
    if(teCurrentFileId === f.id) tePreviewImg.src = outImg.src;
    teBgToggle.checked = true;
    teBgPreviewBtn.textContent = '背景透過を確認しました✓';
    teBgPreviewBtn.classList.add('done');
    persistFile(f);
  }catch(e){
    teBgPreviewBtn.textContent = '失敗しました（もう一度お試しください）';
    console.warn(e);
  }
  teBgPreviewBtn.disabled = false;
});

teStyleToggle.querySelectorAll('button').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    teBgStyle = btn.dataset.style;
    teStyleToggle.querySelectorAll('button').forEach(b=> b.classList.toggle('active', b===btn));
    document.getElementById('teOutlineRow').style.display = (teBgStyle==='bubble') ? 'none' : '';
    teTailRow.style.display = (teBgStyle==='bubble') ? '' : 'none';
    updateTeLabelStyle();
  });
});

teTailToggle.querySelectorAll('button').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    teTailDir = btn.dataset.tail;
    teTailToggle.querySelectorAll('button').forEach(b=> b.classList.toggle('active', b===btn));
    updateTeLabelStyle();
  });
});

function outlineColorFor(hex){
  const c = hex.replace('#','');
  const r = parseInt(c.substr(0,2),16), g = parseInt(c.substr(2,2),16), b = parseInt(c.substr(4,2),16);
  const luminance = (0.299*r + 0.587*g + 0.114*b) / 255;
  return luminance > 0.6 ? '#000000' : '#FFFFFF';
}

const lsMeasureCtx = document.createElement('canvas').getContext('2d');

// 透明な「つかみ」の大きさ・位置を合わせ、文字そのものはキャンバスに描く（書き出しと同じ処理）
function updateTeLabelStyle(){
  const cfg = collectTextCfgFromUI();
  const shown = cfg.text || '文字';
  teTextLabel.textContent = shown;
  // プレビュー枠の高さを基準にpxで指定する（書き出し時の (fontPct/100)*画像高さ と同じ考え方）
  const baseH = tePreviewContainer.clientHeight || tePreviewContainer.getBoundingClientRect().height || 320;
  const fontPx = (cfg.fontPct / 100) * baseH;
  const { family, weight } = lsFontOf(cfg);
  teTextLabel.style.fontSize = fontPx + 'px';
  teTextLabel.style.fontFamily = `"${family}", sans-serif`;
  teTextLabel.style.fontWeight = String(weight);
  teTextLabel.style.transform = `translate(-50%,-50%) scaleX(${cfg.stretchPct/100})`;
  teTextLabel.classList.toggle('bubble', teBgStyle === 'bubble');
  const pad = lsTextPad(cfg, fontPx);
  teTextLabel.style.padding = (teBgStyle === 'bubble') ? '' : `${Math.round(pad + 2)}px ${Math.round(pad + 4)}px`;
  refreshSwatchActive();
  refreshStripActive();
  updateTeTailPosition();

  // 文字が枠の横幅からはみ出していないかチェック（書き出し後に気づくのを防ぐ）
  if(teOverflowWarning){
    const isVisible = teTextLabel.style.display !== 'none' && teTextInput.value.trim();
    const containerW = tePreviewContainer.clientWidth || 0;
    lsMeasureCtx.font = lsFontStr(cfg, fontPx);
    const textW = lsMeasureCtx.measureText(shown).width * (cfg.stretchPct / 100);
    const totalW = textW + (teBgStyle === 'bubble' ? fontPx * 0.8 : pad * 2);
    teOverflowWarning.style.display = (isVisible && totalW > containerW * 0.98) ? '' : 'none';
  }
}

function drawPreviewText(){
  const W = tePreviewContainer.clientWidth, H = tePreviewContainer.clientHeight;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const pw = Math.max(1, Math.round(W * dpr)), ph = Math.max(1, Math.round(H * dpr));
  if(teTextCanvas.width !== pw || teTextCanvas.height !== ph){ teTextCanvas.width = pw; teTextCanvas.height = ph; }
  const ctx = teTextCanvas.getContext('2d');
  ctx.clearRect(0, 0, pw, ph);
  if(teOverlay.style.display === 'none' || !getPreviewIncludesText()) return;
  const cfg = collectTextCfgFromUI();
  const empty = !cfg.text.trim();
  if(empty) cfg.text = '文字';
  ctx.save();
  if(empty) ctx.globalAlpha = 0.45;
  drawTextOnCanvas(ctx, pw, ph, cfg);
  ctx.restore();
}

// 吹き出しのしっぽもキャンバス側で描くので、HTMLのしっぽは使わない
function updateTeTailPosition(){
  const tail = document.getElementById('teTail');
  if(tail) tail.style.display = 'none';
  drawPreviewText();
}

function openTextEditor(fileId){
  const f = files.find(x=>x.id===fileId);
  if(!f) return;
  teCurrentFileId = fileId;
  tePreviewImg.style.transform = 'none';
  tePreviewImg.src = (f.editCfg.bgRemoval && f.bgRemovedUrl) ? f.bgRemovedUrl : f.url;

  // 見た目の調整（ズーム・余白色・背景透過）を読み込む
  teZoom.value = f.editCfg.zoomPct || 100;
  teZoomVal.textContent = (+teZoom.value===100) ? '100%（そのまま・切れる心配なし）' : `${teZoom.value}%（少し拡大・端が切れる場合があります）`;
  tePosX.value = f.editCfg.offsetXPct || 0;
  tePosXVal.textContent = formatPosLabel(+tePosX.value, '左へ', '右へ');
  tePosY.value = f.editCfg.offsetYPct || 0;
  tePosYVal.textContent = formatPosLabel(+tePosY.value, '上へ', '下へ');
  tePadColor = f.editCfg.padColor || 'transparent';
  tePadToggle.querySelectorAll('button').forEach(b=> b.classList.toggle('active', b.dataset.pad===tePadColor));
  teBgToggle.checked = !!f.editCfg.bgRemoval;
  teBgPreviewBtn.disabled = false;
  teBgPreviewBtn.classList.toggle('done', !!f.bgRemovedUrl);
  teBgPreviewBtn.textContent = f.bgRemovedUrl ? '背景透過を確認しました✓' : '背景透過して確認';
  teBackdropToggle.querySelectorAll('button').forEach(b=> b.classList.toggle('active', b.dataset.backdrop==='checker'));

  teTextInput.value = f.textCfg.text || '';
  teFontSize.value = f.textCfg.fontPct || 12;
  teColor.value = f.textCfg.color || TE_DEFAULT_COLOR;
  teOutline.checked = f.textCfg.outline !== false;
  teStyle = f.textCfg.style ? lsClone(f.textCfg.style) : null;
  syncFineUI();
  teStretch.value = f.textCfg.stretchPct || 100;
  teBgStyle = f.textCfg.bgStyle || 'outline';
  teTailDir = f.textCfg.tailDir || 'down';
  teStyleToggle.querySelectorAll('button').forEach(b=> b.classList.toggle('active', b.dataset.style===teBgStyle));
  teTailToggle.querySelectorAll('button').forEach(b=> b.classList.toggle('active', b.dataset.tail===teTailDir));
  document.getElementById('teOutlineRow').style.display = (teBgStyle==='bubble') ? 'none' : '';
  teTailRow.style.display = (teBgStyle==='bubble') ? '' : 'none';
  teTextLabel.style.left = (f.textCfg.xPct||50) + '%';
  teTextLabel.style.top = (f.textCfg.yPct||85) + '%';
  // 先に表示してからスタイル計算（枠の高さが確定してからフォントサイズを求める）
  teOverlay.style.display = 'flex';
  teBox.scrollTop = 0;
  applyPreviewFrame();
  updateTeLabelStyle();
  drawStripSamples();
  preloadStripFonts();
  ensureTextFont({ style: teStyle }, teTextInput.value).then(()=>{ if(teCurrentFileId === fileId) updateTeLabelStyle(); });
}

[teTextInput, teFontSize, teColor, teOutline, teStretch].forEach(el=>{
  el.addEventListener('input', updateTeLabelStyle);
});

// プリセット色スウォッチ / デフォルトに戻すボタン
function refreshSwatchActive(){
  const cur = (teColor.value || '').toLowerCase();
  let matched = false;
  teColorRow.querySelectorAll('.te-swatch[data-color]').forEach(sw=>{
    const on = sw.dataset.color.toLowerCase() === cur;
    if(on) matched = true;
    sw.classList.toggle('active', on);
  });
  // プリセット以外の色なら「＋（自由に選ぶ）」を選択中表示にし、その色を映す
  const custom = teColorRow.querySelector('.te-swatch-custom');
  if(custom){
    custom.classList.toggle('active', !matched);
    custom.style.background = matched ? '#fff' : teColor.value;
  }
}
function setTeColor(hex){
  teColor.value = hex;
  if(teStyle) teStyle.fill = { type:'solid', color: hex, color2: teStyle.fill.color2 };
  updateTeLabelStyle();
}
teColorRow.querySelectorAll('.te-swatch[data-color]').forEach(sw=>{
  sw.addEventListener('click', ()=> setTeColor(sw.dataset.color));
});
teColorReset.addEventListener('click', ()=> setTeColor(TE_DEFAULT_COLOR));

/* ===== 文字スタイル（文字入れ工房 moji-ire から移植） ===== */
const LS_FONTS = [
  { f:'M PLUS Rounded 1c', g:'丸ゴシック', w:[400,500,700,800,900] },
  { f:'Zen Maru Gothic',   g:'丸ゴシック', w:[400,500,700,900] },
  { f:'Kiwi Maru',         g:'丸ゴシック', w:[400,500] },
  { f:'M PLUS 1p',         g:'ゴシック',   w:[400,500,700,800,900] },
  { f:'Dela Gothic One',   g:'ゴシック',   w:[400] },
  { f:'Mochiy Pop One',    g:'ポップ',     w:[400] },
  { f:'RocknRoll One',     g:'ポップ',     w:[400] },
  { f:'Reggae One',        g:'ポップ',     w:[400] },
  { f:'Potta One',         g:'ポップ',     w:[400] },
  { f:'Hachi Maru Pop',    g:'手書き',     w:[400] },
  { f:'Yusei Magic',       g:'手書き',     w:[400] },
  { f:'Klee One',          g:'手書き',     w:[400,600] },
  { f:'Yomogi',            g:'手書き',     w:[400] },
  { f:'Yuji Syuku',        g:'筆文字',     w:[400] },
];
const LS_FONT_BY_NAME = Object.fromEntries(LS_FONTS.map(f=> [f.f, f]));
const lsClone = o => JSON.parse(JSON.stringify(o));
function lsMerge(base, over){
  Object.keys(over || {}).forEach(k=>{
    const v = over[k];
    if(v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') lsMerge(base[k], v);
    else base[k] = v;
  });
  return base;
}
const LS_BASE_STYLE = {
  font:'M PLUS Rounded 1c', weight:800,
  fill:{ type:'solid', color:'#2E3A46', color2:'#FFFFFF' },
  stroke1:{ on:false, color:'#FFFFFF', width:0.11 },   // 幅は文字サイズに対する割合
  stroke2:{ on:false, color:'#000000', width:0.05 },   // 外側のもう1本の縁
  shadow:{ on:false, color:'#000000', opacity:0.35, blur:0.08, x:0, y:0.03 },
  glow:{ on:false, color:'#FFFFFF', size:0.3, strength:2 },
};
const lsStyle = over => lsMerge(lsClone(LS_BASE_STYLE), over);
const LS_PRESETS = [
  { name:'いつもの', style:null },
  { name:'白フチ 丸ゴ', style: lsStyle({ font:'M PLUS Rounded 1c', weight:900, fill:{ color:'#2E3A46' }, stroke1:{ on:true, color:'#FFFFFF', width:0.13 }, shadow:{ on:true, opacity:0.25, blur:0.06, y:0.02 } }) },
  { name:'LINEグリーン', style: lsStyle({ font:'RocknRoll One', weight:400, fill:{ color:'#06C755' }, stroke1:{ on:true, color:'#FFFFFF', width:0.14 }, stroke2:{ on:true, color:'#0A5C2F', width:0.04 } }) },
  { name:'ポップ ピンク', style: lsStyle({ font:'Mochiy Pop One', weight:400, fill:{ color:'#FF4F9A' }, stroke1:{ on:true, color:'#FFFFFF', width:0.14 }, stroke2:{ on:true, color:'#C2185B', width:0.04 } }) },
  { name:'ピンクグラデ', style: lsStyle({ font:'Mochiy Pop One', weight:400, fill:{ type:'gradient', color:'#FFB3D9', color2:'#FF3D8B' }, stroke1:{ on:true, color:'#FFFFFF', width:0.14 }, stroke2:{ on:true, color:'#C2185B', width:0.05 } }) },
  { name:'水色グラデ', style: lsStyle({ font:'Zen Maru Gothic', weight:900, fill:{ type:'gradient', color:'#BFEFFF', color2:'#2F8FE0' }, stroke1:{ on:true, color:'#FFFFFF', width:0.14 }, stroke2:{ on:true, color:'#1D5FA8', width:0.04 } }) },
  { name:'バラエティ', style: lsStyle({ font:'M PLUS 1p', weight:900, fill:{ color:'#FFFFFF' }, stroke1:{ on:true, color:'#E60033', width:0.10 }, stroke2:{ on:true, color:'#FFFFFF', width:0.08 }, shadow:{ on:true, opacity:0.35, blur:0.08, x:0.02, y:0.03 } }) },
  { name:'赤×白×黒', style: lsStyle({ font:'Dela Gothic One', weight:400, fill:{ color:'#E60033' }, stroke1:{ on:true, color:'#FFFFFF', width:0.12 }, stroke2:{ on:true, color:'#111111', width:0.06 } }) },
  { name:'黒×黄縁', style: lsStyle({ font:'Dela Gothic One', weight:400, fill:{ color:'#111111' }, stroke1:{ on:true, color:'#FFE100', width:0.14 }, stroke2:{ on:true, color:'#111111', width:0.05 } }) },
  { name:'金グラデ', style: lsStyle({ font:'M PLUS 1p', weight:900, fill:{ type:'gradient', color:'#FFF6CF', color2:'#B8862B' }, stroke1:{ on:true, color:'#3B2600', width:0.06 }, stroke2:{ on:true, color:'#FFFFFF', width:0.07 } }) },
  { name:'ネオン 水色', style: lsStyle({ font:'Zen Maru Gothic', weight:700, fill:{ color:'#EAFFFF' }, stroke1:{ on:true, color:'#00A8D6', width:0.05 }, glow:{ on:true, color:'#00D5FF', size:0.4, strength:3 } }) },
  { name:'手書き 白縁', style: lsStyle({ font:'Yusei Magic', weight:400, fill:{ color:'#333333' }, stroke1:{ on:true, color:'#FFFFFF', width:0.14 } }) },
  { name:'手書き まる', style: lsStyle({ font:'Hachi Maru Pop', weight:400, fill:{ color:'#E8572A' }, stroke1:{ on:true, color:'#FFFFFF', width:0.15 } }) },
  { name:'筆文字', style: lsStyle({ font:'Yuji Syuku', weight:400, fill:{ color:'#111111' }, stroke1:{ on:true, color:'#FFFFFF', width:0.12 } }) },
];

// フォントは使うときに読み込む（日本語フォントは文字の範囲ごとに分かれていて、必要な分だけ届く）
const lsFontCss = {};
function lsLoadFontCss(family){
  if(family === 'M PLUS Rounded 1c') return Promise.resolve(); // ページで読み込み済み
  if(!lsFontCss[family]){
    const ft = LS_FONT_BY_NAME[family];
    lsFontCss[family] = new Promise(res=>{
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = `https://fonts.googleapis.com/css2?family=${family.replace(/ /g,'+')}:wght@${(ft ? ft.w : [400]).join(';')}&display=swap`;
      link.onload = ()=> res(); link.onerror = ()=> res();
      setTimeout(res, 8000);
      document.head.appendChild(link);
    });
  }
  return lsFontCss[family];
}
function lsFontOf(cfg){
  const st = cfg && cfg.style;
  return st ? { family: st.font, weight: st.weight } : { family:'M PLUS Rounded 1c', weight:800 };
}
async function ensureTextFont(cfg, text){
  const { family, weight } = lsFontOf(cfg);
  try{
    await lsLoadFontCss(family);
    await Promise.race([
      document.fonts.load(`${weight} 40px "${family}"`, text || 'あ'),
      new Promise(r=> setTimeout(r, 8000)),
    ]);
  }catch(e){}
}
function lsHexA(hex, a){
  const c = (hex || '#000000').replace('#','');
  return `rgba(${parseInt(c.substr(0,2),16)},${parseInt(c.substr(2,2),16)},${parseInt(c.substr(4,2),16)},${a})`;
}
function lsFontStr(cfg, px){
  const { family, weight } = lsFontOf(cfg);
  return `${weight} ${px}px "${family}", sans-serif`;
}
// 原点を文字の中心にした状態で呼ぶ。縁→外側の縁→影・光彩→塗りの順は文字入れ工房と同じ
function drawStyledText(ctx, text, S, st){
  ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.miterLimit = 2;
  const s1 = st.stroke1.on ? st.stroke1.width * S : 0;
  const s2 = st.stroke2.on ? st.stroke2.width * S : 0;
  let fill = st.fill.color;
  if(st.fill.type === 'gradient'){
    const g = ctx.createLinearGradient(0, -S*0.5, 0, S*0.5);
    g.addColorStop(0, st.fill.color); g.addColorStop(1, st.fill.color2);
    fill = g;
  }
  const outer = ()=>{
    if(s1 + s2 > 0){ ctx.lineWidth = 2*(s1+s2); ctx.strokeStyle = s2 ? st.stroke2.color : st.stroke1.color; ctx.strokeText(text, 0, 0); }
    else { ctx.fillStyle = fill; ctx.fillText(text, 0, 0); }
  };
  if(st.glow.on && st.glow.size > 0){
    ctx.save();
    ctx.shadowColor = st.glow.color; ctx.shadowBlur = st.glow.size * S; ctx.shadowOffsetX = 0; ctx.shadowOffsetY = 0;
    for(let i=0; i<(st.glow.strength || 1); i++) outer();
    ctx.restore();
  }
  if(st.shadow.on){
    ctx.save();
    ctx.shadowColor = lsHexA(st.shadow.color, st.shadow.opacity);
    ctx.shadowBlur = st.shadow.blur * S;
    ctx.shadowOffsetX = st.shadow.x * S; ctx.shadowOffsetY = st.shadow.y * S;
    outer();
    ctx.restore();
  }
  if(s2 > 0){ ctx.lineWidth = 2*(s1+s2); ctx.strokeStyle = st.stroke2.color; ctx.strokeText(text, 0, 0); }
  if(s1 > 0){ ctx.lineWidth = 2*s1; ctx.strokeStyle = st.stroke1.color; ctx.strokeText(text, 0, 0); }
  ctx.fillStyle = fill;
  ctx.fillText(text, 0, 0);
}
// 縁取りなどで文字の外側に広がる幅（はみ出し判定・つかみの大きさに使う）
function lsTextPad(cfg, S){
  const st = cfg.style;
  if(!st) return (cfg.bgStyle !== 'bubble' && cfg.outline) ? Math.max(3, S*0.22)/2 : 0;
  return (st.stroke1.on ? st.stroke1.width*S : 0) + (st.stroke2.on ? st.stroke2.width*S : 0);
}



/* ===== スタイル見本・細かく調整・全部に適用 ===== */
const TE_SAMPLE_FALLBACK = 'スタンプ';
// 「いつもの」を細かく調整し始めたら、同じ見た目のスタイルに置き換えてから変える
function ensureTeStyle(){
  if(!teStyle){
    teStyle = lsStyle({ font:'M PLUS Rounded 1c', weight:800, fill:{ color: teColor.value },
      stroke1:{ on: teOutline.checked, color: outlineColorFor(teColor.value), width:0.11 } });
  }
  return teStyle;
}
function heaviestWeight(family){
  const ft = LS_FONT_BY_NAME[family];
  return ft ? Math.max(...ft.w) : 400;
}
teFont.innerHTML = LS_FONTS.map(ft=> `<option value="${ft.f}">${ft.g}｜${ft.f}</option>`).join('');
function syncFineUI(){
  const st = teStyle;
  teFont.value = st ? st.font : 'M PLUS Rounded 1c';
  if(st){
    teColor.value = st.fill.color;
    teOutline.checked = !!(st.stroke1.on || st.stroke2.on);
    teStrokeColor.value = st.stroke1.color;
    teStrokeW.value = Math.round(st.stroke1.width * 100);
  }else{
    teStrokeColor.value = outlineColorFor(teColor.value);
    teStrokeW.value = 11;
  }
}
teFont.addEventListener('change', ()=>{
  const st = ensureTeStyle();
  st.font = teFont.value;
  st.weight = heaviestWeight(teFont.value);
  updateTeLabelStyle();
  ensureTextFont({ style: st }, teTextInput.value).then(updateTeLabelStyle);
});
teColor.addEventListener('input', ()=>{
  if(teStyle) teStyle.fill = { type:'solid', color: teColor.value, color2: teStyle.fill.color2 };
  updateTeLabelStyle();
});
teOutline.addEventListener('change', ()=>{
  if(teStyle){
    teStyle.stroke1.on = teOutline.checked;
    if(!teOutline.checked) teStyle.stroke2.on = false;
  }
  updateTeLabelStyle();
});
teStrokeColor.addEventListener('input', ()=>{
  const st = ensureTeStyle();
  st.stroke1.on = true; st.stroke1.color = teStrokeColor.value;
  teOutline.checked = true;
  updateTeLabelStyle();
});
teStrokeW.addEventListener('input', ()=>{
  const st = ensureTeStyle();
  st.stroke1.on = true; st.stroke1.width = (+teStrokeW.value) / 100;
  teOutline.checked = true;
  updateTeLabelStyle();
});

// 見本の帯：入力中の文字を、それぞれのスタイルで描いて並べる
const LS_LEGACY_SAMPLE = lsStyle({ font:'M PLUS Rounded 1c', weight:800, fill:{ color:TE_DEFAULT_COLOR }, stroke1:{ on:true, color:'#FFFFFF', width:0.11 } });
LS_PRESETS.forEach((p, i)=>{
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.dataset.idx = i;
  btn.title = p.name;
  btn.innerHTML = `<canvas></canvas><span>${p.name}</span>`;
  btn.addEventListener('click', ()=> applyPreset(i));
  teStyleStrip.appendChild(btn);
});
function drawStripSamples(){
  const text = Array.from((teTextInput.value || '').trim() || TE_SAMPLE_FALLBACK).slice(0, 6).join('');
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  teStyleStrip.querySelectorAll('button').forEach(btn=>{
    const p = LS_PRESETS[+btn.dataset.idx];
    const st = p.style || LS_LEGACY_SAMPLE;
    const c = btn.querySelector('canvas');
    const W = Math.round(84 * dpr), H = Math.round(46 * dpr);
    if(c.width !== W || c.height !== H){ c.width = W; c.height = H; }
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    let S = H * 0.5;
    ctx.font = `${st.weight} ${S}px "${st.font}", sans-serif`;
    const pad = (st.stroke1.on ? st.stroke1.width : 0) + (st.stroke2.on ? st.stroke2.width : 0);
    const w = ctx.measureText(text).width + 2 * pad * S;
    if(w > W * 0.88) S *= (W * 0.88) / w;
    ctx.font = `${st.weight} ${S}px "${st.font}", sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.save(); ctx.translate(W/2, H/2);
    drawStyledText(ctx, text, S, st);
    ctx.restore();
  });
}
function refreshStripActive(){
  const cur = teStyle ? JSON.stringify(teStyle) : null;
  teStyleStrip.querySelectorAll('button').forEach(btn=>{
    const p = LS_PRESETS[+btn.dataset.idx];
    btn.classList.toggle('active', p.style ? JSON.stringify(p.style) === cur : cur === null);
  });
}
let stripFontsRequested = false;
function preloadStripFonts(){
  if(stripFontsRequested) return;
  stripFontsRequested = true;
  LS_PRESETS.filter(p=> p.style).forEach(p=> lsLoadFontCss(p.style.font));
}
function applyPreset(i){
  const p = LS_PRESETS[i];
  if(p.style){
    teStyle = lsClone(p.style);
  }else{
    teStyle = null;
    teColor.value = TE_DEFAULT_COLOR;
    teOutline.checked = true;
  }
  syncFineUI();
  updateTeLabelStyle();
  ensureTextFont({ style: teStyle }, teTextInput.value).then(updateTeLabelStyle);
}
let stripTimer = null;
teTextInput.addEventListener('input', ()=>{
  clearTimeout(stripTimer);
  stripTimer = setTimeout(()=>{
    drawStripSamples();
    ensureTextFont({ style: teStyle }, teTextInput.value).then(updateTeLabelStyle);
  }, 150);
});
// フォントが届いたら見本とプレビューを描き直す
if(document.fonts && document.fonts.addEventListener){
  document.fonts.addEventListener('loadingdone', ()=>{
    if(teOverlay.style.display === 'none') return;
    drawStripSamples();
    updateTeLabelStyle();
  });
}

// 今の文字スタイル（フォント・色・縁取り・大きさ・横幅・吹き出し）を、ほかの画像にもそろえる。文字の内容と位置はそのまま
teApplyAll.addEventListener('click', ()=>{
  const others = files.filter(x=> x.id !== teCurrentFileId);
  if(!others.length){
    teApplyAll.textContent = 'ほかに画像がありません';
    setTimeout(()=>{ teApplyAll.textContent = 'この文字スタイルを全部の画像に使う'; }, 1800);
    return;
  }
  if(!confirm(`今の文字スタイル（フォント・色・縁取り・大きさ・横幅・吹き出し）を、ほかの${others.length}枚にも使います。\n文字の内容と位置はそのままです。よろしいですか？`)) return;
  const cur = collectTextCfgFromUI();
  const look = { fontPct:cur.fontPct, color:cur.color, outline:cur.outline, style:cur.style, bgStyle:cur.bgStyle, tailDir:cur.tailDir, stretchPct:cur.stretchPct };
  others.forEach(x=>{
    x.textCfg = Object.assign({}, DEFAULT_TEXT_CFG, x.textCfg, lsClone(look));
    persistFile(x);
  });
  teApplyAll.textContent = `✓ ほかの${others.length}枚にも使いました`;
  setTimeout(()=>{ teApplyAll.textContent = 'この文字スタイルを全部の画像に使う'; }, 2200);
});


function teClamp(v){ return Math.max(2, Math.min(98, v)); }

teTextLabel.addEventListener('pointerdown', e=>{
  teDragging = true;
  teTextLabel.setPointerCapture(e.pointerId);
});
teTextLabel.addEventListener('pointermove', e=>{
  if(!teDragging) return;
  const rect = tePreviewContainer.getBoundingClientRect();
  const xPct = teClamp(((e.clientX - rect.left) / rect.width) * 100);
  const yPct = teClamp(((e.clientY - rect.top) / rect.height) * 100);
  teTextLabel.style.left = xPct + '%';
  teTextLabel.style.top = yPct + '%';
  updateTeTailPosition(); // キャンバスの文字も一緒に動かす
});
teTextLabel.addEventListener('pointerup', ()=>{ teDragging = false; });

document.getElementById('teCancelBtn').addEventListener('click', ()=>{
  teOverlay.style.display = 'none';
  teCurrentFileId = null;
});

document.getElementById('teRemoveBtn').addEventListener('click', ()=>{
  const f = files.find(x=>x.id===teCurrentFileId);
  if(f){ f.textCfg.enabled = false; f.textCfg.text = ''; persistFile(f); }
  teOverlay.style.display = 'none';
  teCurrentFileId = null;
  renderThumbs();
});

function collectTextCfgFromUI(){
  const xPct = parseFloat(teTextLabel.style.left) || 50;
  const yPct = parseFloat(teTextLabel.style.top) || 85;
  return {
    enabled: !!teTextInput.value.trim(),
    text: teTextInput.value,
    xPct, yPct,
    fontPct: +teFontSize.value,
    color: teStyle ? teStyle.fill.color : teColor.value,
    outline: teOutline.checked,
    style: teStyle ? lsClone(teStyle) : null,
    bgStyle: teBgStyle,
    tailDir: teTailDir,
    stretchPct: +teStretch.value,
  };
}
function collectEditCfgFromUI(){
  return {
    zoomPct: +teZoom.value || 100,
    offsetXPct: +tePosX.value || 0,
    offsetYPct: +tePosY.value || 0,
    padColor: tePadColor,
    bgRemoval: teBgToggle.checked,
  };
}

function saveAndCloseEditor(){
  const f = files.find(x=>x.id===teCurrentFileId);
  if(f){
    f.textCfg = collectTextCfgFromUI();
    f.editCfg = collectEditCfgFromUI();
    persistFile(f);
  }
  teOverlay.style.display = 'none';
  teCurrentFileId = null;
  renderThumbs();
}

document.getElementById('teSaveBtn').addEventListener('click', saveAndCloseEditor);

// 編集画面の外側（背景の暗い部分）をタップしたら、自動保存してツール画面に戻る
teOverlay.addEventListener('click', e=>{
  if(e.target === teOverlay){
    saveAndCloseEditor();
  }
});

// 編集画面の内容（ズーム・余白・背景透過・文字）を今選択中の出力サイズで最終レンダリングする
async function renderFinalCanvasForCurrentFile(onProgress){
  const f = files.find(x=>x.id===teCurrentFileId);
  if(!f) return null;
  const editCfg = collectEditCfgFromUI();
  const textCfg = collectTextCfgFromUI();

  let img = await loadImage(f.url);
  if(editCfg.bgRemoval){
    img = await getBgRemovedImage(f, img, onProgress);
  }
  if(textCfg.enabled) await ensureTextFont(textCfg, textCfg.text);
  // 1MB以下への減色に使う部品（読み込めなくても、そのままのPNGで保存はできる）
  try{ await loadExportLibs(); }catch(e){}

  const target = getPreviewTargetSize();
  const stdKey = Object.keys(SIZES).find(k=> SIZES[k].w===target.w && SIZES[k].h===target.h && SIZES[k].label===target.label);
  let canvas, includeText;
  if(stdKey){
    canvas = renderToCanvas(img, target.w, target.h, SIZES[stdKey].pad, editCfg.padColor, editCfg.zoomPct, editCfg.offsetXPct, editCfg.offsetYPct);
    includeText = textIncludedForKey(stdKey);
  }else{
    const custom = customSizes.find(c=> c.w===target.w && c.h===target.h && c.label===target.label) || customSizes[0];
    const marginPct = custom ? custom.marginPct : 0;
    canvas = renderToCanvasCover(img, target.w, target.h, marginPct, editCfg.padColor);
    includeText = custom ? !!custom.includeText : false;
  }
  // 文字は「書き出しサイズに収めた後」のキャンバスに描く（編集画面のプレビューと同じ位置になるように）
  if(includeText && textCfg.enabled && textCfg.text.trim()){
    drawTextOnCanvas(canvas.getContext('2d'), canvas.width, canvas.height, textCfg);
  }
  return { canvas, target, fileBase: baseName(f.file.name) };
}

teDownloadBtn.addEventListener('click', async ()=>{
  if(!teCurrentFileId) return;
  const prevText = teDownloadBtn.textContent;
  teDownloadBtn.disabled = true;
  teDownloadBtn.textContent = '処理中…';
  try{
    const result = await renderFinalCanvasForCurrentFile(t=>{ teDownloadBtn.textContent = t; });
    if(result){
      const f = files.find(x=>x.id===teCurrentFileId);
      if(f){
        f.textCfg = collectTextCfgFromUI();
        f.editCfg = collectEditCfgFromUI();
        persistFile(f);
      }
      const blob = await canvasToBlobUnder1MB(result.canvas);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${result.fileBase}_${result.target.label}_${result.target.w}x${result.target.h}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(()=> URL.revokeObjectURL(url), 3000);
      renderThumbs();
    }
  }catch(e){
    alert('保存に失敗しました：' + e.message);
  }
  teDownloadBtn.disabled = false;
  teDownloadBtn.textContent = prevText;
});

teCopyBtn.addEventListener('click', async ()=>{
  if(!teCurrentFileId) return;
  const prevText = teCopyBtn.textContent;
  teCopyBtn.disabled = true;
  teCopyBtn.textContent = '処理中…';
  try{
    const result = await renderFinalCanvasForCurrentFile(t=>{ teCopyBtn.textContent = t; });
    if(result){
      const f = files.find(x=>x.id===teCurrentFileId);
      if(f){
        f.textCfg = collectTextCfgFromUI();
        f.editCfg = collectEditCfgFromUI();
        persistFile(f);
      }
      const blob = await canvasToBlobUnder1MB(result.canvas);
      if(navigator.clipboard && window.ClipboardItem){
        await navigator.clipboard.write([new ClipboardItem({'image/png': blob})]);
        teCopyBtn.textContent = 'コピーしました✓';
        setTimeout(()=>{ teCopyBtn.textContent = prevText; }, 1500);
        renderThumbs();
      }else{
        alert('このブラウザではコピー機能に対応していません');
        teCopyBtn.textContent = prevText;
      }
    }
  }catch(e){
    alert('コピーに失敗しました：' + e.message);
    teCopyBtn.textContent = prevText;
  }
  teCopyBtn.disabled = false;
});

// 元画像(ネイティブ解像度)に文字を描き込んだ新しいImageを返す
function roundRectPath(ctx, x, y, w, h, r){
  ctx.beginPath();
  ctx.moveTo(x+r, y);
  ctx.arcTo(x+w, y, x+w, y+h, r);
  ctx.arcTo(x+w, y+h, x, y+h, r);
  ctx.arcTo(x, y+h, x, y, r);
  ctx.arcTo(x, y, x+w, y, r);
  ctx.closePath();
}

function drawBubbleTail(ctx, x, y, boxLeft, boxTop, boxW, boxH, dir, size){
  const boxRight = boxLeft + boxW, boxBottom = boxTop + boxH;
  ctx.beginPath();
  if(dir === 'down'){
    ctx.moveTo(x - size, boxBottom - 1);
    ctx.lineTo(x + size, boxBottom - 1);
    ctx.lineTo(x, boxBottom - 1 + size);
  }else if(dir === 'up'){
    ctx.moveTo(x - size, boxTop + 1);
    ctx.lineTo(x + size, boxTop + 1);
    ctx.lineTo(x, boxTop + 1 - size);
  }else if(dir === 'left'){
    ctx.moveTo(boxLeft + 1, y - size);
    ctx.lineTo(boxLeft + 1, y + size);
    ctx.lineTo(boxLeft + 1 - size, y);
  }else if(dir === 'right'){
    ctx.moveTo(boxRight - 1, y - size);
    ctx.lineTo(boxRight - 1, y + size);
    ctx.lineTo(boxRight - 1 + size, y);
  }
  ctx.closePath();
  ctx.fill();
}

// 文字は「最終的な出力サイズのキャンバス」に直接描く。
// （ズーム・トリミングされる前の元画像に描いてしまうと、編集画面のプレビューでの位置とズレる）

function drawTextOnCanvas(ctx, canvasW, canvasH, cfg){
  const fontSize = Math.round((cfg.fontPct/100) * canvasH);
  const stretch = (cfg.stretchPct || 100) / 100;
  ctx.font = lsFontStr(cfg, fontSize);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const x = (cfg.xPct/100) * canvasW;
  const y = (cfg.yPct/100) * canvasH;
  const textW = ctx.measureText(cfg.text).width;
  const stretchedW = textW * stretch;

  if(cfg.bgStyle === 'bubble'){
    const padX = fontSize*0.4, padY = fontSize*0.2;
    const boxW = stretchedW + padX*2;
    const boxH = fontSize + padY*2;
    const boxLeft = x - boxW/2, boxTop = y - boxH/2;
    const tailSize = boxH * 0.35;

    if(cfg.tailDir && cfg.tailDir !== 'none'){
      ctx.fillStyle = '#FFFFFF';
      drawBubbleTail(ctx, x, y, boxLeft, boxTop, boxW, boxH, cfg.tailDir, tailSize);
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.shadowColor = 'rgba(0,0,0,0.18)';
    ctx.shadowBlur = fontSize*0.15;
    roundRectPath(ctx, boxLeft, boxTop, boxW, boxH, boxH/2);
    ctx.fill();
    ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0;
  }

  ctx.save();
  ctx.translate(x, y);
  ctx.scale(stretch, 1);
  if(cfg.style){
    drawStyledText(ctx, cfg.text, fontSize, cfg.style);
    ctx.restore();
    return;
  }
  if(cfg.bgStyle !== 'bubble' && cfg.outline){
    // 縮小表示でも潰れないよう、やや太めのフチ（フォントサイズの約22%）
    ctx.lineWidth = Math.max(3, fontSize*0.22) / stretch;
    ctx.strokeStyle = outlineColorFor(cfg.color);
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;
    ctx.strokeText(cfg.text, 0, 0);
  }
  ctx.fillStyle = cfg.color;
  ctx.fillText(cfg.text, 0, 0);
  ctx.restore();
}


function canvasToBlob(canvas){
  return new Promise(res=> canvas.toBlob(res, 'image/png'));
}

// LINEの1MB上限を超える場合、UPNG.jsで段階的に色数を減らして再エンコードする
const LINE_MAX_BYTES = 1000000;
async function canvasToBlobUnder1MB(canvas){
  let blob = await canvasToBlob(canvas);
  if(!blob) return blob;
  if(blob.size <= LINE_MAX_BYTES) return blob;
  if(typeof UPNG === 'undefined'){ return blob; } // ライブラリが無ければそのまま返す

  const ctx = canvas.getContext('2d');
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const steps = [256, 192, 128, 96, 64, 48, 32, 16];
  for(const numColors of steps){
    try{
      const pngArrBuf = UPNG.encode([imgData.data.buffer], canvas.width, canvas.height, numColors);
      const quantBlob = new Blob([pngArrBuf], { type:'image/png' });
      if(quantBlob.size <= LINE_MAX_BYTES){
        return quantBlob;
      }
      blob = quantBlob; // 一番小さくできたものを最終手段として保持
    }catch(e){
      console.warn('UPNG quantize failed at', numColors, e);
    }
  }
  return blob;
}

function baseName(filename){
  return filename.replace(/\.[^.]+$/, '');
}
// 「元の名前_透過_20261221」から「_透過_日付」を外して、LINE用のファイル名を短くする
function stampBase(filename){
  return baseName(filename).replace(/_透過(_\d{8})?(_\d+)?$/, '') || baseName(filename);
}

// ===== LINEスタンプに使ったかどうかの記録 =====
// このブラウザに「名前＋大きさ」で覚えておき、サムネイルに「LINE使用済」と出す
const LINE_USED_KEY = 'lineUsedFiles';
function usedKey(f){ return `${f.file.name}__${(f.blob || f.file).size || 0}`; }
function loadLineUsed(){
  try { return new Set(JSON.parse(localStorage.getItem(LINE_USED_KEY) || '[]')); } catch(e){ return new Set(); }
}
function isLineUsed(f){ return loadLineUsed().has(usedKey(f)); }
function recordLineUsed(list){
  const set = loadLineUsed();
  list.forEach(f=> set.add(usedKey(f)));
  try { localStorage.setItem(LINE_USED_KEY, JSON.stringify(Array.from(set).slice(-3000))); } catch(e){}
}
// 保存先の「背景を消す」に同じ名前・同じ大きさのファイルがあれば、「背景を消す/LINE使用済み」へ移す
async function moveUsedFiles(picked, list){
  let bgDir;
  try { bgDir = await window.SaveDest.open(picked, '背景を消す'); } catch(e){ return 0; }
  let usedDir = null, moved = 0;
  for(const f of list){
    const name = f.file.name;
    let fh;
    try { fh = await bgDir.getFileHandle(name); } catch(e){ continue; }
    try{
      const cur = await fh.getFile();
      if(cur.size !== (f.blob || f.file).size) continue; // 名前が同じでも中身が違う画像は動かさない
      if(!usedDir) usedDir = await bgDir.getDirectoryHandle('LINE使用済み', { create:true });
      const dest = await window.SaveDest.freeName(usedDir, name);
      let done = false;
      if(typeof fh.move === 'function'){
        try { await fh.move(usedDir, dest); done = true; } catch(e){}
      }
      if(!done){
        await window.SaveDest.write(usedDir, dest, cur);
        await bgDir.removeEntry(name);
      }
      moved++;
    }catch(e){ /* 動かせなかった画像はそのままにする */ }
  }
  return moved;
}

runBtn.addEventListener('click', async ()=>{
  const sizes = selectedSizes();
  const totalSizeCount = sizes.length + customSizes.length;
  const targetFiles = selectedFiles();
  if(targetFiles.length===0 || totalSizeCount===0) return;

  // PCのChrome・Edge：保存先フォルダの許可は、ボタンを押した直後にもらう（処理の後だと許可を求められないため）
  runBtn.disabled = true;
  let picked = null;
  if(window.SaveDest && window.SaveDest.has()){
    try { picked = await window.SaveDest.get(); }
    catch(e){ picked = null; } // 選ぶのをやめたときは、いつものダウンロードにする
  }
  const date = window.SaveDest ? window.SaveDest.dateStamp() : '';
  const sfx = date ? `_${date}` : '';

  try{ await loadExportLibs(); }catch(e){}
  if(!picked && typeof JSZip === 'undefined'){
    statusEl.className = 'status err';
    statusEl.textContent = 'エラー：ZIP作成用の部品を読み込めませんでした。通信状況を確認して、もう一度お試しください。';
    runBtn.disabled = false;
    return;
  }

  statusEl.className = 'status';
  statusEl.textContent = '処理中…';

  const outputs = []; // {name, blob}
  let failed = 0;
  const total = targetFiles.length * totalSizeCount;

  try{
    for(const f of targetFiles){
      const editCfg = Object.assign({}, DEFAULT_EDIT_CFG, f.editCfg || {});
      let img;
      try{ img = await loadImage(f.url); }
      catch(e){ failed += totalSizeCount; continue; }

      if(editCfg.bgRemoval){
        statusEl.textContent = `背景透過中… (${f.file.name})`;
        try{
          img = await getBgRemovedImage(f, img, t=>{ statusEl.textContent = `${t} (${f.file.name})`; });
        }catch(e){
          statusEl.className = 'status err';
          statusEl.textContent = `${f.file.name}：${e.message}`;
          failed += totalSizeCount;
          continue;
        }
      }

      const hasText = f.textCfg && f.textCfg.enabled && f.textCfg.text.trim();
      if(hasText) await ensureTextFont(f.textCfg, f.textCfg.text);
      if(hasText) statusEl.textContent = `文字を描画中… (${f.file.name})`;

      const base = stampBase(f.file.name);

      // 文字は「書き出しサイズに収めた後」のキャンバスに描く（編集画面のプレビューと同じ位置になるように）
      // サイズごとに「文字」チェックがOFFなら、そのサイズだけ文字なしで書き出す
      for(const key of sizes){
        const s = SIZES[key];
        const canvas = renderToCanvas(img, s.w, s.h, s.pad, editCfg.padColor, editCfg.zoomPct, editCfg.offsetXPct, editCfg.offsetYPct);
        if(hasText && textIncludedForKey(key)) drawTextOnCanvas(canvas.getContext('2d'), canvas.width, canvas.height, f.textCfg);
        const blob = await canvasToBlobUnder1MB(canvas);
        if(!blob){ failed++; continue; }
        const outName = `${base}_${s.label}_${s.w}x${s.h}${sfx}.png`;
        outputs.push({ name: outName, blob, src: f });
        statusEl.className = 'status';
        statusEl.textContent = `書き出し中… (${outputs.length}/${total})`;
      }

      for(const c of customSizes){
        const canvas = renderToCanvasCover(img, c.w, c.h, c.marginPct, editCfg.padColor);
        if(hasText && c.includeText) drawTextOnCanvas(canvas.getContext('2d'), canvas.width, canvas.height, f.textCfg);
        const blob = await canvasToBlob(canvas);
        if(!blob){ failed++; continue; }
        const outName = `${base}_${c.label}_${c.w}x${c.h}${sfx}.png`;
        outputs.push({ name: outName, blob, src: f });
        statusEl.className = 'status';
        statusEl.textContent = `書き出し中… (${outputs.length}/${total})`;
      }
    }

    if(outputs.length === 0){
      statusEl.className = 'status err';
      statusEl.textContent = failed > 0 ? statusEl.textContent : 'エラー：1枚も変換できませんでした。';
      runBtn.disabled = false;
      return;
    }

    if(picked){
      // 保存先の「透過/LINEスタンプ」へ直接書き込み、使った透過画像は「背景を消す/LINE使用済み」へ移す
      let lineDir;
      try { lineDir = await window.SaveDest.open(picked, 'LINEスタンプ'); }
      catch(e){
        await window.SaveDest.forget();
        throw new Error('保存先のフォルダが見つかりませんでした。もう一度書き出して、保存先を選び直してください');
      }
      for(let i = 0; i < outputs.length; i++){
        statusEl.textContent = `保存しています… (${i + 1}/${outputs.length})`;
        await window.SaveDest.write(lineDir, outputs[i].name, outputs[i].blob);
      }
      const used = targetFiles.filter(f=> outputs.some(o=> o.src === f));
      const moved = await moveUsedFiles(picked, used);
      recordLineUsed(used);
      renderThumbs();
      const root = window.SaveDest.label(picked);
      statusEl.className = 'status ok';
      statusEl.textContent = (failed > 0 ? `完了（${outputs.length}枚成功 / ${failed}枚失敗）。` : `完了！ `)
        + `「${root}/LINEスタンプ」に${outputs.length}枚保存しました。`
        + (moved ? `使った透過画像${moved}枚は「${root}/背景を消す/LINE使用済み」へ移しました。` : '');
    }else if(outputs.length === 1){
      // 1枚だけの場合はZIPにせず、PNG単体でダウンロード
      const { name, blob } = outputs[0];
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(()=> URL.revokeObjectURL(url), 3000);

      statusEl.className = 'status ok';
      statusEl.textContent = failed > 0
        ? `完了（1枚成功 / ${failed}枚失敗）`
        : `完了！ ${name} をダウンロードしました（${(blob.size/1024).toFixed(0)}KB）`;
    }else{
      const zip = new JSZip();
      outputs.forEach(o => zip.file(o.name, o.blob));
      const content = await zip.generateAsync({type:'blob'});
      if(!content || content.size === 0){
        statusEl.className = 'status err';
        statusEl.textContent = 'エラー：ZIPの生成に失敗しました（サイズ0）。';
        runBtn.disabled = false;
        return;
      }

      const url = URL.createObjectURL(content);
      const a = document.createElement('a');
      a.href = url;
      a.download = `LINEスタンプ${sfx}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(()=> URL.revokeObjectURL(url), 3000);

      statusEl.className = 'status ok';
      statusEl.textContent = failed > 0
        ? `完了（${outputs.length}枚成功 / ${failed}枚失敗）`
        : `完了！ ${total}枚をZIPでダウンロードしました（${(content.size/1024).toFixed(0)}KB）`;
    }
    if(!picked){
      recordLineUsed(targetFiles.filter(f=> outputs.some(o=> o.src === f)));
      renderThumbs();
    }
  }catch(err){
    statusEl.className = 'status err';
    statusEl.textContent = 'エラーが発生しました：' + err.message;
  }
  runBtn.disabled = false;
});

if(clearAllBtn){
  clearAllBtn.addEventListener('click', ()=>{
    if(files.length && confirm('アップロードした画像をすべて消します。よろしいですか？')){
      clearAllFiles();
    }
  });
}

updateRunBtn();
restoreFiles();
// ===== 貼り付けで取り込む（Ctrl+V／ボタン）=====
function lineTabVisible(){
  const app = document.getElementById('lineApp');
  return app && !app.hidden;
}
document.addEventListener('paste', e=>{
  if(!lineTabVisible()) return;
  const t = e.target;
  if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return; // 文字の入力欄への貼り付けは邪魔しない
  const imgs = Array.from((e.clipboardData && e.clipboardData.files) || []).filter(f=> (f.type || '').startsWith('image/'));
  if(!imgs.length) return;
  e.preventDefault();
  handleFiles(imgs.map((f, i)=> new File([f], f.name && f.name !== 'image.png' ? f.name : `貼り付け_${Date.now()}_${i+1}.png`, { type:f.type, lastModified: Date.now() })));
});
document.getElementById('lsPasteBtn').addEventListener('click', async ()=>{
  if(!navigator.clipboard || !navigator.clipboard.read){
    statusEl.className = 'status err';
    statusEl.textContent = 'このブラウザはボタンからの貼り付けに対応していません。Ctrl+V（スマホは長押し→ペースト）をお使いください';
    return;
  }
  try{
    const items = await navigator.clipboard.read();
    const out = [];
    for(const item of items){
      const type = item.types.find(t=> t.startsWith('image/'));
      if(!type) continue;
      const blob = await item.getType(type);
      out.push(new File([blob], `貼り付け_${Date.now()}_${out.length+1}.${type.split('/')[1] || 'png'}`, { type, lastModified: Date.now() }));
    }
    if(!out.length){
      statusEl.className = 'status err';
      statusEl.textContent = 'コピーされた画像が見つかりませんでした。画像をコピーしてからもう一度押してください';
      return;
    }
    handleFiles(out);
  }catch(e){
    statusEl.className = 'status err';
    statusEl.textContent = '貼り付けできませんでした（ブラウザの許可が必要な場合があります）';
  }
});

window.LineStamp = { handleFiles: handleFiles };

// .../#line で開いたときは、最初からLINEスタンプタブを表示する
if(location.hash === '#line' && typeof window.switchMode === 'function') window.switchMode('line');
})();
