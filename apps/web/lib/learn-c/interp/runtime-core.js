// 執行環境的基礎：記憶體區塊、讀寫檢查（越界、沒初始化、空指標）、字串讀寫、輸出、trace 快照。
(function (CI) {
  'use strict';
  const { RErr, Limit, T, typeName, wrapper, makeConv, overwriteLow, arrDims, NULLP, zeroOf } = CI;

  const STACK_BASE = 0x7ffee0000010, GLOBAL_BASE = 0x555555558010, STR_BASE = 0x555555556010;

  // 一個變數（或陣列、字串常數）就是一個區塊；陣列不論幾維都攤平成一排格子（row-major）
  function Block(name, ty, et, n, dims, addr) {
    this.name = name;
    this.ty = ty;          // 宣告的型態（顯示用）
    this.et = et;          // 每一格的型態
    this.esz = et.size;
    this.n = n;            // 格子數
    this.dims = dims;      // 陣列每一維的大小；一般變數是 null
    this.addr = addr;
    this.c = new Array(n);
    this.ro = false;
    this.p0 = null;        // 指向第 0 格的指標（快取）
    this.deadIn = null;    // 所屬的函式結束後，記下函式名稱（懸空指標檢查用）
    // struct（或 struct 陣列）：一個元素攤平成 L 格，每格的型態不同（lt），位址要加上欄位位移（lb）
    this.lt = et.k === 'struct' ? et.lt : null;
    this.lb = et.k === 'struct' ? et.lb : null;
    this.L = et.k === 'struct' ? et.cells : 1;
  }
  // 第 o 格的型態
  const cellTy = (b, o) => (b.lt ? b.lt[((o % b.L) + b.L) % b.L] : b.et);

  function newBlock(ctx, name, ty, dims, region) {
    const et = dims ? CI.scalarOf(ty) : ty;
    let n = 1;
    if (dims) for (const d of dims) n *= d;
    const bytes = Math.max(n * et.size, 1);
    if (et.k === 'struct') n *= et.cells;
    if (n > 50000000) throw new RErr(ctx.line, `陣列 ${name} 太大了（${n} 格），練習環境最多 5000 萬格`);
    let addr;
    if (region === 'str') { addr = ctx.strp; ctx.strp += Math.ceil(bytes / 16) * 16; }
    else if (region === 'global') { addr = ctx.gp; ctx.gp += Math.ceil(bytes / 16) * 16; }
    else { addr = ctx.sp; ctx.sp += Math.ceil(bytes / 16) * 16; }
    return new Block(name, ty, et, n, dims, addr);
  }
  const p0 = (b) => b.p0 || (b.p0 = { b, o: 0 });

  // 陣列第 o 格的寫法，例如 a[5] 或 a[1][2]
  function idxStr(b, o) {
    if (!b.dims || b.dims.length === 1) return `[${o}]`;
    const parts = [];
    let rest = o;
    for (let k = b.dims.length - 1; k > 0; k--) {
      const d = b.dims[k];
      parts.unshift(((rest % d) + d) % d);
      rest = Math.floor(rest / d);
    }
    parts.unshift(rest);
    return parts.map((x) => `[${x}]`).join('');
  }
  // 第 o 格的名字，例如 a[2]、p.name[3]、list[1].score
  function cellName(b, o) {
    if (!b.lt) return b.dims ? b.name + idxStr(b, o) : b.name;
    const L = b.L, e = Math.floor(o / L), k = o - e * L;
    return b.name + (b.dims ? idxStr(b, e) : '') + b.et.lp[k];
  }
  function zeroFill(b) {
    if (!b.lt) { b.c.fill(zeroOf(b.et)); return; }
    const z = b.et.lz, L = b.L;
    for (let o = 0; o < b.n; o++) b.c[o] = z[o % L];
  }
  function blockDesc(b) {
    if (b.ro) return '字串常數';
    return b.dims ? `陣列 ${b.name}` : `變數 ${b.name}`;
  }
  const declHint = (b) => {
    const tn = typeName(b.ty);
    return `${tn.endsWith('*') ? tn : tn + ' '}${b.name} = ${b.ty.k === 'ptr' ? 'NULL' : '0'};`;
  };

  function oob(b, o, line) {
    if (b.ro) throw new RErr(line, '讀取超過了字串常數的範圍（字串的結尾沒有 \'\\0\'？）');
    if (b.lt && !b.dims) {
      throw new RErr(line, `指標指到 struct 變數 ${b.name} 以外的地方了。真正的 C 不會幫你檢查，只會默默讀寫到別的記憶體。`);
    }
    if (b.lt) {
      const cnt = b.n / b.L;
      throw new RErr(line, `存取 \`${b.name}${idxStr(b, Math.floor(o / b.L))}\` 超出範圍，\`${b.name}\` 只有 ${cnt} 個元素（\`${b.name}[0]\` ~ \`${b.name}[${cnt - 1}]\`）。真正的 C 不會幫你檢查，只會默默讀寫到別的記憶體。`);
    }
    if (!b.dims) {
      throw new RErr(line, `指標指到變數 ${b.name} 以外的地方了：${b.name} 不是陣列，只有一格。真正的 C 不會幫你檢查，只會默默讀寫到別的記憶體。`);
    }
    const last = b.dims.length === 1 ? `[${b.n - 1}]` : b.dims.map((d) => `[${d - 1}]`).join('');
    const first = b.dims.map(() => '[0]').join('');
    const size = b.dims.length === 1 ? `只有 \`${b.name}[0]\` ~ \`${b.name}${last}\`` :
      `是 ${b.dims.join('×')} 的陣列（\`${b.name}${first}\` ~ \`${b.name}${last}\`）`;
    throw new RErr(line, `存取 \`${b.name}${idxStr(b, o)}\` 超出範圍，\`${b.name}\` ${size}。真正的 C 不會幫你檢查，只會默默讀寫到別的記憶體。`);
  }
  function uninit(b, o, line) {
    if (b.lt) {
      throw new RErr(line, `\`${cellName(b, o)}\` 還沒給值就被使用了（裡面是垃圾值）。struct 宣告之後，每個欄位都要先設定好（或在宣告時寫 = {0}）`);
    }
    if (!b.dims) {
      throw new RErr(line, `變數 \`${b.name}\` 還沒給值就被使用了（裡面是垃圾值）。記得先寫 \`${declHint(b)}\``);
    }
    throw new RErr(line, `\`${b.name}${idxStr(b, o)}\` 還沒給值就被使用了（裡面是垃圾值）。陣列宣告之後，每一格都要先設定好（或在宣告時寫 = {0}）`);
  }
  function badPtr(p, line) {
    if (p.o === 0) throw new RErr(line, '使用了空指標（NULL）：這個指標沒有指向任何變數');
    throw new RErr(line, '使用了無效的指標：它沒有指向任何變數');
  }
  // 讀寫指標指到的那一格（ety = 透過指標看到的型態）
  function dead(b, line) {
    throw new RErr(line, `這個指標指向函式 ${b.deadIn} 裡的區域變數 ${b.name}，但 ${b.deadIn} 已經執行完了，${b.name} 已經不存在（懸空指標）。` +
      '不要回傳區域變數的位址');
  }
  function rd(p, ety, line, o) {
    const b = p.b;
    if (b === null) badPtr(p, line);
    if (b.deadIn) dead(b, line);
    if (o < 0 || o >= b.n) oob(b, o, line);
    if (b.lt) return rdS(b, p.o, ety, line, o);
    const v = b.c[o];
    if (v === undefined) uninit(b, o, line);
    return b.et === ety ? v : adapt(b.et, ety, v, line);
  }
  // struct 區塊：用指標（base 是指標原本指的格子）走到第 o 格時，不能走出 base 所在的陣列欄位
  function inRun(b, base, o, line) {
    if (base === o || base < 0 || base >= b.n) return;
    const L = b.L, e = Math.floor(base / L), k = base - e * L, st = b.et;
    const s = e * L + st.rs[k], t = e * L + st.re[k];
    if (o >= s && o < t) return;
    const nm = cellName(b, s);
    if (t - s === 1) {
      throw new RErr(line, `指標指到 \`${nm}\` 以外的地方了：\`${nm}\` 不是陣列，只有一格。真正的 C 不會幫你檢查，只會默默讀寫到別的欄位。`);
    }
    const arr = nm.replace(/(\[0\])+$/, '');
    throw new RErr(line, `存取超出了陣列欄位 \`${arr}\` 的範圍（它只有 ${t - s} 格）。真正的 C 不會幫你檢查，只會默默讀寫到別的欄位。`);
  }
  function rdS(b, base, ety, line, o) {
    inRun(b, base, o, line);
    const v = b.c[o];
    if (v === undefined) uninit(b, o, line);
    const et = cellTy(b, o);
    return et === ety ? v : adapt(et, ety, v, line);
  }
  function wr(p, ety, line, o, v) {
    const b = p.b;
    if (b === null) badPtr(p, line);
    if (b.deadIn) dead(b, line);
    if (o < 0 || o >= b.n) oob(b, o, line);
    if (b.ro) throw new RErr(line, '字串常數不能修改：用 char *p = "…" 指向的字串是唯讀的；要修改請宣告成陣列 char s[] = "…"');
    if (b.lt) { inRun(b, p.o, o, line); const et = cellTy(b, o); b.c[o] = et === ety ? v : adapt(ety, et, v, line); return; }
    b.c[o] = b.et === ety ? v : adapt(ety, b.et, v, line);
  }
  // 整個 struct 的值：複製 L 格（沒給值的欄位也照樣複製，等到真的讀那個欄位才算錯）
  function chkStruct(p, L, line) {
    const b = p.b;
    if (b === null) badPtr(p, line);
    if (b.deadIn) dead(b, line);
    if (p.o < 0 || p.o + L > b.n) oob(b, p.o < 0 ? p.o : Math.max(p.o, b.n), line);
  }
  function loadStruct(p, L, line) {
    chkStruct(p, L, line);
    return p.b.c.slice(p.o, p.o + L);
  }
  function storeStruct(p, L, line, v) {
    chkStruct(p, L, line);
    const c = p.b.c;
    for (let i = 0; i < L; i++) c[p.o + i] = v[i];
  }
  // 陣列欄位（或一般陣列）從第 o 格開始，最多可以用到第幾格（不含）
  const runEnd = (b, o) => {
    if (!b.lt || o < 0 || o >= b.n) return b.n;
    const e = Math.floor(o / b.L);
    return e * b.L + b.et.re[o - e * b.L];
  };
  function adapt(from, to, v, line) {
    if (from.k === to.k && from.size === to.size) return from.k === 'int' ? makeConv(from, to)(v) : v;
    throw new RErr(line, `練習環境不支援用 ${typeName(to)} 的指標去存取 ${typeName(from)} 的資料（指標轉型後存取）`);
  }

  // ---------- 字串與函式庫用的讀寫 ----------
  const isPtrVal = (p) => p !== null && typeof p === 'object' && 'o' in p;
  function readCStr(ctx, p, line, what) {
    if (!isPtrVal(p)) throw new RErr(line, `${what} 需要字串（char 陣列或 char *）`);
    const b = p.b;
    if (b === null) throw new RErr(line, `${what} 用了${p.o === 0 ? '空指標（NULL）' : '無效的指標'}，沒有指向任何字串`);
    if (p.o >= 0 && p.o < b.n && cellTy(b, p.o).size !== 1) {
      throw new RErr(line, `${what} 需要 char 陣列，但給的是 ${typeName(cellTy(b, p.o))} 的資料`);
    }
    const end = runEnd(b, p.o);
    let s = '';
    for (let o = p.o; ; o++) {
      if (o < 0 || o >= end) {
        const where = b.lt && p.o >= 0 && p.o < b.n ? `欄位 ${cellName(b, p.o).replace(/\[\d+\]$/, '')} ` : blockDesc(b);
        throw new RErr(line, `${what}：字串沒有結尾的 '\\0'，一路讀到超出${where}的範圍了`);
      }
      const v = b.c[o];
      if (v === undefined) {
        throw new RErr(line, `${what}：讀到還沒給值的 \`${cellName(b, o)}\`。字串的結尾要有 '\\0'，是不是忘了放？`);
      }
      if (v === 0) return s;
      s += String.fromCharCode(v & 255);
    }
  }
  function needAddr(p, line, argNo, what) {
    if (!isPtrVal(p)) {
      throw new RErr(line, `${what} 的第 ${argNo} 個參數要傳位址，是不是忘了 &？（真正的電腦上通常會直接當掉）`);
    }
    if (p.b === null) throw new RErr(line, `${what} 的第 ${argNo} 個參數是${p.o === 0 ? '空指標（NULL）' : '無效的指標'}`);
    if (p.b.ro) throw new RErr(line, '字串常數不能修改');
  }
  // 把一串 byte 寫進 char 陣列（scanf %s、strcpy、fgets…）
  function storeBytes(ctx, p, pty, bytes, addNul, line, argNo, what, base) {
    needAddr(p, line, argNo, what);
    const b = p.b;
    const et = p.o >= 0 && p.o < b.n ? cellTy(b, p.o) : b.et;
    if (et.size !== 1) throw new RErr(line, `${what} 要寫進 char 陣列，但這裡是 ${typeName(et)}`);
    const need = bytes.length + (addNul ? 1 : 0), end = runEnd(b, p.o);
    if (p.o < 0 || p.o + need > end) {
      const left = Math.max(end - p.o, 0);
      const nm = b.lt && p.o >= 0 && p.o < b.n ? cellName(b, p.o).replace(/\[\d+\]$/, '') : b.dims ? b.name : `變數 ${b.name}`;
      if (what === 'scanf') {
        throw new RErr(line, `scanf 讀進來的字串有 ${bytes.length} 個字元，加上結尾的 '\\0' 要 ${need} 格，但 ${nm} 從這裡開始只剩 ${left} 格。陣列要開大一點`);
      }
      const used = base ? `（原本的內容已經用掉 ${p.o - base.o} 格）` : '';
      throw new RErr(line, `${what} 的目標陣列 ${nm} 太小：需要 ${need} 格${addNul ? '（含結尾的 \'\\0\'）' : ''}，但從這裡開始只剩 ${left} 格${used}`);
    }
    const w = wrapper(et);
    for (let i = 0; i < bytes.length; i++) b.c[p.o + i] = w(bytes.charCodeAt(i));
    if (addNul) b.c[p.o + bytes.length] = 0;
  }
  // 把一個數值寫到指標指的位置；型態不同時模擬「只覆寫前幾個 byte」的真實結果
  function storeVia(ctx, p, pty, v, vty, line, argNo) {
    needAddr(p, line, argNo, 'scanf');
    const b = p.b;
    if (p.o < 0 || p.o >= b.n) oob(b, p.o, line);
    const et = cellTy(b, p.o);
    if (et.k === 'ptr') throw new RErr(line, 'scanf 不能直接讀進指標變數');
    if (et.k === vty.k && et.size === vty.size) b.c[p.o] = et.k === 'int' ? makeConv(vty, et)(v) : v;
    else b.c[p.o] = overwriteLow(b.c[p.o], et, v, vty);
  }

  function output(ctx, s, line) {
    ctx.out += s;
    if (ctx.out.length > ctx.maxOut) {
      throw new Limit(line, `輸出超過 ${Math.round(ctx.maxOut / 1024)} KB 了，可能是迴圈一直印東西停不下來`);
    }
  }

  const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;
  function decode(s) {
    if (!decoder) return s;
    const u = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    return decoder.decode(u);
  }

  // ---------- trace：把目前的變數狀態拍成快照（只放可序列化的字串） ----------
  function charView(v) {
    const esc = { 0: '\\0', 9: '\\t', 10: '\\n', 13: '\\r', 39: "\\'", 92: '\\\\' };
    if (esc[v] !== undefined) return `'${esc[v]}'`;
    if (v >= 32 && v < 127) return `'${String.fromCharCode(v)}'`;
    return String(v);
  }
  function floatView(v, ty) {
    if (!Number.isFinite(v)) return Number.isNaN(v) ? 'nan' : v > 0 ? 'inf' : '-inf';
    if (ty.size === 4) {
      for (let p = 1; p <= 9; p++) { const s = Number(v.toPrecision(p)); if (Math.fround(s) === v) return fmtNum(s); }
    }
    return fmtNum(v);
  }
  const fmtNum = (x) => { const s = String(x); return /[.e]/.test(s) || !Number.isFinite(x) ? s : s + '.0'; };
  function ptrView(p, to) {
    if (p.b === null) return p.o === 0 ? 'NULL' : '（無效的位址）';
    const b = p.b;
    if (b.ro) return '→ 字串常數';
    if (b.lt) {
      if (p.o < 0 || p.o >= b.n) return `→ ${b.name} 以外的地方`;
      const e = Math.floor(p.o / b.L);
      if (to && to.k === 'struct' && p.o === e * b.L) return `→ ${b.name}${b.dims ? idxStr(b, e) : ''}`;
      return `→ ${cellName(b, p.o)}`;
    }
    if (b.dims) return `→ ${b.name}${idxStr(b, p.o)}`;
    return p.o === 0 ? `→ ${b.name}` : `→ ${b.name} 後面第 ${p.o} 格`;
  }
  // struct 的值（一排格子）顯示成 {x = 1, name = "Amy"}
  function fieldView(c, at, ty) {
    if (ty.k === 'struct') return structView(c, at, ty);
    if (ty.k !== 'arr') return valView(c[at], ty);
    const d = arrDims(ty), n = CI.cellsOf(ty);
    if (d.base.k === 'int' && d.base.size === 1 && d.dims.length === 1) {
      const z = c.slice(at, at + n).indexOf(0);
      if (z >= 0 && c.slice(at, at + z).every((x) => x !== undefined)) {
        return JSON.stringify(decode(c.slice(at, at + z).map((x) => String.fromCharCode(x & 255)).join('')));
      }
    }
    const step = CI.cellsOf(ty.of), parts = [];
    for (let i = 0; i < Math.min(ty.len, 8); i++) parts.push(fieldView(c, at + i * step, ty.of));
    return `{${parts.join(', ')}${ty.len > 8 ? ', …' : ''}}`;
  }
  function structView(c, at, st) {
    return `{${st.flds.map((f) => `${f.name} = ${fieldView(c, at + f.co, f.ty)}`).join(', ')}}`;
  }
  function valView(v, ty) {
    if (ty.k === 'struct') return v === undefined ? '?' : structView(v, 0, ty);
    if (v === undefined) return '?';
    if (ty.k === 'ptr') return ptrView(v, ty.to);
    if (ty.k === 'float') return floatView(v, ty);
    if (ty.isBool) return v ? 'true' : 'false';
    if (ty.k === 'int' && ty.size === 1 && ty.signed !== false) return charView(v);
    if (ty.k === 'int' && ty.size === 1) return charView(v);
    return String(v);
  }
  const hex = (a) => '0x' + a.toString(16);
  function varView(e) {
    const b = e.b;
    if (b.lt) {                   // struct：一個欄位一欄；struct 陣列每個元素一列
      const st = b.et, cnt = b.n / b.L, shown = Math.min(cnt, 32), rows = [];
      for (let i = 0; i < shown; i++) rows.push(st.flds.map((f) => fieldView(b.c, i * b.L + f.co, f.ty)));
      const ad = arrDims(b.ty);
      const out = { name: e.name, type: b.dims ? typeName(ad.base) + b.dims.map((d) => `[${d}]`).join('') : typeName(b.ty),
        cols: st.flds.map((f) => f.name), rows, addr: hex(b.addr) };
      if (b.dims) out.labels = rows.map((_, i) => idxStr(b, i));
      if (cnt > shown) out.total = cnt;
      return out;
    }
    if (!b.dims) return { name: e.name, type: typeName(b.ty), val: valView(b.c[0], b.et), addr: hex(b.addr) };
    const shown = Math.min(b.n, 64);
    const cells = [];
    for (let i = 0; i < shown; i++) cells.push(valView(b.c[i], b.et));
    const ad = arrDims(b.ty);
    const tyName = typeName(ad.base) + b.dims.map((d) => `[${d}]`).join('');
    const out = { name: e.name, type: tyName, dims: b.dims.slice(), cells, addr: hex(b.addr), esz: b.esz };
    if (b.n > shown) out.total = b.n;
    if (b.esz === 1) {
      const z = b.c.indexOf(0);
      if (z >= 0 && b.c.slice(0, z).every((x) => x !== undefined)) out.str = decode(b.c.slice(0, z).map((x) => String.fromCharCode(x & 255)).join(''));
    }
    return out;
  }
  function snapshot(ctx, line, note) {
    const frames = [];
    if (ctx.glive.length) frames.push({ name: '全域變數', vars: ctx.glive.map(varView) });
    for (const c of ctx.calls) frames.push({ name: c.name + '()', vars: c.live.map(varView) });
    if (ctx.outCacheKey !== ctx.out.length) { ctx.outCache = decode(ctx.out); ctx.outCacheKey = ctx.out.length; }
    return { line, note: note || '', frames, out: ctx.outCache };
  }
  function record(ctx, line, note) {
    if (ctx.tr.length >= ctx.maxTrace) { ctx.traceCut = true; return; }
    ctx.tr.push(snapshot(ctx, line, note));
  }

  function createCtx(opts) {
    const enc = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(opts.input || '') : [];
    let input = '';
    for (let i = 0; i < enc.length; i++) input += String.fromCharCode(enc[i]);
    return {
      steps: 0, maxSteps: opts.maxSteps || 5000000, out: '', maxOut: opts.maxOut || 1 << 20,
      input, ip: 0, depth: 0, sp: STACK_BASE, gp: GLOBAL_BASE, strp: STR_BASE, line: 0,
      trace: !!opts.trace, maxTrace: opts.maxTrace || 800, tr: [], traceCut: false, calls: [], glive: [],
      stdin: 'stdin', ret: undefined, rnd: null, outCache: '', outCacheKey: 0,
    };
  }

  Object.assign(CI, {
    Block, newBlock, p0, idxStr, cellName, cellTy, zeroFill, blockDesc, oob, uninit, badPtr, rd, wr, loadStruct, storeStruct,
    readCStr, storeBytes, storeVia, output,
    decode, record, valView, createCtx, NULLP_RT: NULLP, T_RT: T,
  });
})(globalThis.CInterpParts || (globalThis.CInterpParts = {}));
