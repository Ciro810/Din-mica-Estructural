// Interpretación de los códigos de formato de TEXT y MTEXT.

const CP1252: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89,
  0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f
};
let utf8: TextDecoder | null = null;

/**
 * Repara texto UTF-8 que llegó interpretado como Windows-1252 ("Ã˜12" → "Ø12"),
 * algo habitual al leer DXF modernos. Si la cadena no es UTF-8 válido se deja igual.
 */
export function repairUtf8(s: string): string {
  if (!s) return s;
  let high = false;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x80) {
      high = true;
      break;
    }
  }
  if (!high) return s;
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x100) bytes[i] = c;
    else {
      const b = CP1252[c];
      if (b === undefined) return s;
      bytes[i] = b;
    }
  }
  try {
    utf8 = utf8 || new TextDecoder('utf-8', { fatal: true });
    return utf8.decode(bytes);
  } catch {
    return s;
  }
}

/** Sustituye los códigos %% de AutoCAD (%%c, %%d, %%p, %%nnn…) y los escapes \U+XXXX. */
export function decodeTextCodes(s: string): string {
  if (!s) return '';
  s = repairUtf8(s);
  if (s.indexOf('%%') >= 0) {
    s = s.replace(/%%(\d{3}|[a-zA-Z%])/g, (_m, code: string) => {
      if (code.length === 3) return String.fromCharCode(parseInt(code, 10));
      switch (code.toLowerCase()) {
        case 'c': return 'Ø';
        case 'd': return '°';
        case 'p': return '±';
        case '%': return '%';
        default: return ''; // %%u %%o %%k: subrayado/sobrerrayado/tachado
      }
    });
  }
  if (s.indexOf('\\U+') >= 0 || s.indexOf('\\u+') >= 0) {
    s = s.replace(/\\[Uu]\+([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return s;
}

export interface MTextLine {
  text: string;
  /** Factor de altura respecto a la base del MTEXT; negativo = altura absoluta (-hf). */
  hf: number;
  /** Color verdadero explícito (0xRRGGBB) o null. */
  color: number | null;
  /** Índice ACI explícito o null. */
  aci: number | null;
  bold: boolean;
  italic: boolean;
  /** Factor de anchura inline (\W). */
  wf: number;
  /** Alineación de párrafo: 0 por defecto, 1 izq, 2 centro, 3 der. */
  align: number;
}

interface State {
  hf: number;
  color: number | null;
  aci: number | null;
  bold: boolean;
  italic: boolean;
  wf: number;
}

/** Convierte el contenido de un MTEXT en párrafos de texto plano con su estilo dominante. */
export function parseMText(raw: string): MTextLine[] {
  const lines: MTextLine[] = [];
  let st: State = { hf: 1, color: null, aci: null, bold: false, italic: false, wf: 1 };
  const stack: State[] = [];
  let align = 0;
  let cur = '';
  let lineStyle: State | null = null;

  const put = (t: string) => {
    if (!t) return;
    if (lineStyle === null && t.trim() !== '') lineStyle = { ...st };
    cur += t;
  };
  const flush = () => {
    const s = lineStyle || st;
    lines.push({ text: decodeTextCodes(cur), hf: s.hf, color: s.color, aci: s.aci, bold: s.bold, italic: s.italic, wf: s.wf, align });
    cur = '';
    lineStyle = null;
  };
  /** Lee el argumento hasta ';' y devuelve [argumento, nuevoÍndice]. */
  const arg = (i: number): [string, number] => {
    let j = i;
    let a = '';
    while (j < raw.length && raw[j] !== ';') {
      if (raw[j] === '\\' && j + 1 < raw.length) {
        a += raw[j + 1];
        j += 2;
      } else a += raw[j++];
    }
    return [a, j + 1];
  };

  const n = raw.length;
  let i = 0;
  while (i < n) {
    const ch = raw[i];
    if (ch === '\\') {
      const c = raw[i + 1];
      if (c === undefined) break;
      i += 2;
      switch (c) {
        case 'P':
        case 'N':
          flush();
          break;
        case 'X':
          break;
        case '~':
          put(' ');
          break;
        case '\\':
        case '{':
        case '}':
          put(c);
          break;
        case 'L': case 'l': case 'O': case 'o': case 'K': case 'k':
          break;
        case 'U':
        case 'u':
          if (raw[i] === '+') {
            const hex = raw.substr(i + 1, 4);
            const cp = parseInt(hex, 16);
            if (!isNaN(cp)) put(String.fromCharCode(cp));
            i += 5;
          } else put(c);
          break;
        case 'M':
          if (raw[i] === '+') {
            put('?');
            i += 6;
          } else put(c);
          break;
        case 'f':
        case 'F': {
          const [a, j] = arg(i);
          i = j;
          const parts = a.split('|');
          let bold = false, italic = false;
          for (let k = 1; k < parts.length; k++) {
            if (parts[k] === 'b1') bold = true;
            else if (parts[k] === 'i1') italic = true;
          }
          st = { ...st, bold, italic };
          break;
        }
        case 'H': {
          const [a, j] = arg(i);
          i = j;
          const v = parseFloat(a);
          if (isFinite(v) && v > 0) {
            // "\H0.7x;" es relativo a la altura vigente; "\H2.5;" es absoluto (se resuelve fuera con hf<0)
            if (/x\s*$/i.test(a)) st = { ...st, hf: st.hf * v };
            else st = { ...st, hf: -v };
          }
          break;
        }
        case 'C': {
          const [a, j] = arg(i);
          i = j;
          const v = parseInt(a, 10);
          if (isFinite(v)) st = { ...st, aci: v, color: null };
          break;
        }
        case 'c': {
          const [a, j] = arg(i);
          i = j;
          const v = parseInt(a, 10);
          if (isFinite(v)) {
            // El valor viene en orden BGR
            const r = v & 0xff, g = (v >> 8) & 0xff, b = (v >> 16) & 0xff;
            st = { ...st, color: (r << 16) | (g << 8) | b, aci: null };
          }
          break;
        }
        case 'W': {
          const [a, j] = arg(i);
          i = j;
          const v = parseFloat(a);
          if (isFinite(v) && v > 0) st = { ...st, wf: /x\s*$/i.test(a) ? st.wf * v : v };
          break;
        }
        case 'T': case 'Q': case 'A': {
          const [, j] = arg(i);
          i = j;
          break;
        }
        case 'p': {
          const [a, j] = arg(i);
          i = j;
          if (/qc/.test(a)) align = 2;
          else if (/qr/.test(a)) align = 3;
          else if (/q[ljd]/.test(a)) align = 1;
          else if (/\*/.test(a) || a === 'x') align = 0;
          break;
        }
        case 'S': {
          const [a, j] = arg(i);
          i = j;
          put(a.replace(/\^\s?/g, '/').replace(/#/g, '/'));
          break;
        }
        default:
          put(c);
      }
    } else if (ch === '{') {
      stack.push(st);
      i++;
    } else if (ch === '}') {
      st = stack.pop() || st;
      i++;
    } else if (ch === '^' && i + 1 < n) {
      const c = raw[i + 1];
      if (c === 'I') put('    ');
      else if (c === 'J') flush();
      else if (c === 'M') { /* retorno de carro */ }
      else if (c === ' ') put('^');
      else {
        put('^');
        i--; // deja el carácter siguiente para la próxima vuelta
      }
      i += 2;
    } else if (ch === '\n') {
      flush();
      i++;
    } else if (ch === '\r') {
      i++;
    } else {
      // Tramo de texto literal
      let j = i + 1;
      while (j < n) {
        const d = raw.charCodeAt(j);
        if (d === 92 || d === 123 || d === 125 || d === 94 || d === 10 || d === 13) break;
        j++;
      }
      put(raw.substring(i, j));
      i = j;
    }
  }
  flush();
  return lines;
}

/** Texto plano de un MTEXT (para búsquedas o respaldos). */
export function mtextPlain(raw: string): string {
  return parseMText(raw).map((l) => l.text).join('\n');
}
