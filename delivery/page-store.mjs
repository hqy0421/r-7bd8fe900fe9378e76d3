
import { decodeSheet, decodeSheetHeader, decodeSheetNotes, decodeSheetPixels, decodeTextSpan } from '../folio/sheet.mjs';
import { SHEET_HEADER_BYTES, fnv32, hex32 } from '../folio/format.mjs';
import { DeliveryError } from './http-reader.mjs';

const missing = Object.freeze({ state: 'cold', page: null, error: '' });
const pixelsMissing = Object.freeze({ state: 'cold', error: '' });

function mergeBytes(head, rest) {
  const merged = new Uint8Array(head.length + rest.length);
  merged.set(head, 0);
  merged.set(rest, head.length);
  return merged;
}

export class PageStore {
  constructor(volume, notify, wantsPixels = () => false) {
    this.volume = volume;
    this.notify = notify;
    this.wantsPixels = wantsPixels;
    this.states = new Map();
    this.pending = new Map();
    this.pixelStates = new Map();
    this.pendingPixels = new Map();
    this.textBytes = new Map();
    this.scope = new AbortController();
  }

  state(id) {
    return this.states.get(id) ?? missing;
  }

  pixelState(id) {
    const record = this.state(id);
    if (record.state === 'ready' && record.page?.pixels) {
      return { state: 'ready', error: '' };
    }
    return this.pixelStates.get(id) ?? pixelsMissing;
  }

  ready(id) {
    return this.state(id).page;
  }

  loaded() {
    return [...this.states.values()]
      .filter((record) => record.state === 'ready')
      .map((record) => record.page)
      .sort((first, second) => first.entry.ordinal - second.entry.ordinal);
  }

  set(id, state, page = null, error = '') {
    this.states.set(id, { state, page, error });
    this.notify();
  }

  setPixels(id, state, error = '') {
    this.pixelStates.set(id, { state, error });
    this.notify();
  }

  clear() {
    this.scope.abort();
  }

  open(entry, owner, { retry = false, textOnly = false } = {}) {
    const existing = this.state(entry.id);
    if (existing.state === 'ready') {
      if (!textOnly && !existing.page.pixels && this.wantsPixels(entry.id)) {
        void this.loadPixels(entry, owner);
      }
      return Promise.resolve(existing.page);
    }
    if (existing.state === 'error' && !retry) {
      return Promise.resolve(null);
    }
    const running = this.pending.get(entry.id);
    if (running) {
      if (!textOnly && this.wantsPixels(entry.id)) {
        return running.then((page) => (page && !page.pixels
          ? this.loadPixels(entry, owner).then(() => this.ready(entry.id))
          : page));
      }
      return running;
    }
    const read = this.readText(entry, owner, textOnly);
    this.pending.set(entry.id, read);
    return read;
  }

  async readText(entry, owner, textOnly) {
    const { signal } = this.scope;
    this.set(entry.id, 'reading');
    try {
      let page;
      if (textOnly && this.volume.readSpan) {
        if (entry.textBytes) {
          const end = entry.start + entry.textBytes - 1;
          const bytes = await this.volume.readSpan(entry, owner, entry.start, end, { signal, part: '正文' });
          page = decodeTextSpan(bytes, entry);
          this.textBytes.set(entry.id, bytes.slice());
        } else {
          const headEnd = entry.start + SHEET_HEADER_BYTES - 1;
          const head = await this.volume.readSpan(entry, owner, entry.start, headEnd, { signal, part: '页首' });
          const header = decodeSheetHeader(head, entry);
          const notesStart = headEnd + 1;
          const notesEnd = notesStart + header.notesLength - 1;
          const notesBytes = await this.volume.readSpan(entry, owner, notesStart, notesEnd, { signal, part: '正文' });
          page = decodeSheetNotes(notesBytes, entry, header);
          this.textBytes.set(entry.id, mergeBytes(head, notesBytes));
        }
      } else {
        const raw = await this.volume.read(entry, owner, { signal });
        page = decodeSheet(raw, entry);
      }
      this.set(entry.id, 'ready', page);
      if (!page.pixels && this.wantsPixels(entry.id)) {
        void this.loadPixels(entry, owner);
      }
      return page;
    } catch (error) {
      this.set(entry.id, 'error', null, error.message);
      return null;
    } finally {
      this.pending.delete(entry.id);
    }
  }

  async loadPixels(entry, owner, { retry = false } = {}) {
    const existing = this.state(entry.id);
    if (existing.state === 'ready' && existing.page.pixels) {
      return existing.page;
    }
    const running = this.pendingPixels.get(entry.id);
    if (running) {
      return running;
    }
    if (this.pixelStates.get(entry.id)?.state === 'error' && !retry) {
      return null;
    }
    const read = this.readPixels(entry, owner);
    this.pendingPixels.set(entry.id, read);
    return read;
  }

  async readPixels(entry, owner) {
    const { signal } = this.scope;
    let page = this.state(entry.id).page;
    if (!page) {
      page = await this.open(entry, owner, { textOnly: true, retry: true });
    }
    if (!page) {
      this.setPixels(entry.id, 'error', this.state(entry.id).error || '正文未交付');
      return null;
    }
    if (page.pixels) {
      this.setPixels(entry.id, 'ready');
      return page;
    }
    this.setPixels(entry.id, 'reading');
    try {
      let bytes;
      if (this.volume.readSpan) {
        const start = entry.start + page.textBytes;
        bytes = await this.volume.readSpan(entry, owner, start, entry.end, { signal, part: '图件' });
      } else {
        const raw = await this.volume.read(entry, owner, { signal });
        bytes = raw.subarray(page.textBytes);
      }
      const pixels = decodeSheetPixels(bytes, page.pixelBytes);
      const text = this.textBytes.get(entry.id);
      if (text && hex32(fnv32(mergeBytes(text, pixels))) !== entry.checksum) {
        throw new DeliveryError('交到的图件指纹不符');
      }
      const updated = { ...page, pixels };
      this.set(entry.id, 'ready', updated);
      this.setPixels(entry.id, 'ready');
      return updated;
    } catch (error) {
      this.setPixels(entry.id, 'error', error.message);
      return null;
    } finally {
      this.pendingPixels.delete(entry.id);
    }
  }
}
