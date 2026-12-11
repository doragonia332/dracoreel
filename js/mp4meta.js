// Minimal MP4/MOV box parser: mvhd creation time + ©xyz GPS.
// Reads only box headers + the moov box, so multi-GB clips stay cheap.
// Returns { createdAt: ms|null, gps: {lat,lon}|null } — never throws.

async function readSlice(file, start, end) {
  return new DataView(await file.slice(start, end).arrayBuffer());
}
function boxType(view, offset) {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1),
    view.getUint8(offset + 2), view.getUint8(offset + 3));
}

/** Parse an in-memory moov box payload (also used by tests). */
export function parseMoov(view, start = 0, end = view.byteLength) {
  const out = { createdAt: null, gps: null };
  const walk = (s, e, depth) => {
    let p = s;
    while (p + 8 <= e) {
      let size = view.getUint32(p);
      const type = boxType(view, p + 4);
      let header = 8;
      if (size === 1) { size = Number(view.getBigUint64(p + 8)); header = 16; }
      else if (size === 0) size = e - p;
      if (size < header || p + size > e + 8) break;
      const body = p + header, bodyEnd = Math.min(e, p + size);
      if (type === 'mvhd' && body + 12 <= bodyEnd) {
        const version = view.getUint8(body);
        // Mac epoch (1904) seconds; v1 uses 64-bit.
        const secs = version === 1
          ? Number(view.getBigUint64(body + 4))
          : view.getUint32(body + 4);
        if (secs > 0) out.createdAt = (secs - 2082844800) * 1000;
      } else if (type === '©xyz' && body + 4 <= bodyEnd) {
        // QuickTime location: uint16 len + uint16 lang + "+lat+lon+alt/" text.
        const len = view.getUint16(body);
        let text = '';
        for (let i = 0; i < len && body + 4 + i < bodyEnd; i++)
          text += String.fromCharCode(view.getUint8(body + 4 + i));
        const m = text.match(/([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/);
        if (m) out.gps = { lat: parseFloat(m[1]), lon: parseFloat(m[2]) };
      } else if (depth < 6 && ['moov','udta','meta','trak','mdia'].includes(type)) {
        walk(body + (type === 'meta' ? 4 : 0), bodyEnd, depth + 1);
      }
      p += size;
    }
  };
  walk(start, end, 0);
  return out;
}

export async function readMp4Metadata(file) {
  try {
    let offset = 0;
    while (offset + 8 <= file.size) {
      const head = await readSlice(file, offset, Math.min(file.size, offset + 16));
      let size = head.getUint32(0);
      const type = boxType(head, 4);
      let header = 8;
      if (size === 1) { size = Number(head.getBigUint64(8)); header = 16; }
      else if (size === 0) size = file.size - offset;
      if (size < header) break;
      if (type === 'moov') {
        if (size > 64 * 1048576) return { createdAt: null, gps: null };
        const view = await readSlice(file, offset + header, offset + size);
        return parseMoov(view);
      }
      offset += size;
    }
  } catch { /* fall through */ }
  return { createdAt: null, gps: null };
}
