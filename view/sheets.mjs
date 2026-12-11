
import { stateLabels } from '../bench/measure.mjs';
import { button, element } from './dom.mjs';
import { drawMap } from './draw.mjs';

function stationNode(station) {
  return element('li', {}, [
    element('strong', { text: station.name }),
    element('div', { text: station.depth.toFixed(2) + ' m' }),
    element('div', { text: station.note }),
  ]);
}

function sheetBody(page) {
  return element('div', { className: 'sheet-details' }, [
    element('p', { text: page.notes.summary, dataset: { paragraph: 0 } }),
    ...page.notes.paragraphs.map((text, index) => element('p', {
      text,
      dataset: { paragraph: index + 1 },
    })),
    element('div', { className: 'sheet-figure-slot' }),
    element('p', { text: page.notes.waterLevel }),
    element('ul', { className: 'station-list' }, page.notes.stations.map(stationNode)),
  ]);
}

function buildFigure(page) {
  const canvas = element('canvas', {
    role: 'img',
    'aria-label': page.entry.title + ' 测绘栅格',
  });
  drawMap(canvas, page);
  return element('figure', {}, [
    canvas,
    element('figcaption', {
      text: '测绘栅格 ' + page.width + ' × ' + page.height + ' · 标称比例 ' + page.notes.scale,
    }),
  ]);
}

function createSheet(entry) {
  const actions = element('div', { className: 'sheet-actions' });
  const heading = element('div', {}, [
    element('h3', { text: entry.label + ' · ' + entry.title }),
    element('p', { text: '卷内第 ' + entry.ordinal + ' 张 · ' + entry.sector, className: 'small' }),
  ]);
  const body = element('div');
  const root = element('article', {
    className: 'sheet',
    dataset: { sheet: entry.id, ordinal: entry.ordinal },
  }, [element('header', {}, [heading, actions]), body]);
  return {
    entry, root, actions, body, state: undefined, page: null, error: '',
    textBuilt: false, figureShown: false, figureKey: '', actionsKey: '',
  };
}

function actionsFor(slot, record, opened, pixels) {
  const actions = [button('复制定位', 'link', slot.entry.id)];
  if (!record.page) {
    if (record.state === 'error') actions.push(button('重读该页', 'retry', slot.entry.id));
    return actions;
  }
  actions.push(button('正文交接', 'notes', slot.entry.id));
  if (record.page.pixels && opened) {
    actions.push(button('下载图件', 'image', slot.entry.id));
  } else {
    const label = record.page.pixels
      ? '显示图件'
      : pixels.state === 'error' ? '重取图件' : '加载图件';
    actions.push(button(label, 'picture', slot.entry.id));
  }
  return actions;
}

function showStatus(slot, record) {
  const reason = record.error ? ' · ' + record.error : '';
  slot.body.replaceChildren(element('p', {
    className: 'sheet-status',
    text: stateLabels[record.state] + reason,
  }));
  slot.textBuilt = false;
  slot.figureShown = false;
  slot.figureKey = '';
}

function buildText(slot, page) {
  slot.body.replaceChildren(sheetBody(page));
  slot.textBuilt = true;
  slot.figureShown = false;
  slot.figureKey = '';
}

function showFigure(slot, page, pixels, opened) {
  const figureSlot = slot.body.querySelector('.sheet-figure-slot');
  if (!figureSlot) return;
  figureSlot.dataset.opened = opened ? 'yes' : 'no';
  if (!opened) {
    if (slot.figureShown) {
      figureSlot.replaceChildren();
      slot.figureShown = false;
    }
    slot.figureKey = 'hidden';
    return;
  }

  if (page.pixels) {
    if (slot.figureShown) return;
    figureSlot.replaceChildren(buildFigure(page));
    slot.figureShown = true;
    slot.figureKey = 'shown';
    return;
  }

  const key = pixels.state + ':' + pixels.error;
  if (slot.figureKey === key) return;
  slot.figureKey = key;
  slot.figureShown = false;
  if (pixels.state === 'reading') {
    figureSlot.replaceChildren(element('p', { className: 'sheet-status', text: '正在取图…' }));
  } else if (pixels.state === 'error') {
    figureSlot.replaceChildren(element('p', {
      className: 'sheet-status',
      text: '图件未交付 · ' + pixels.error,
    }));
  } else {
    figureSlot.replaceChildren();
  }
}

function showSheet(slot, record, mode, pixels, opened) {
  slot.root.dataset.mode = mode;
  slot.root.dataset.state = record.state;
  const changed = slot.state !== record.state || slot.page !== record.page || slot.error !== record.error;
  slot.state = record.state;
  slot.page = record.page;
  slot.error = record.error;

  if (!record.page) {
    if (changed) showStatus(slot, record);
  } else {
    if (!slot.textBuilt) buildText(slot, record.page);
    showFigure(slot, record.page, pixels, opened);
  }

  let actionKey;
  if (!record.page) {
    actionKey = 'status:' + record.state;
  } else if (opened) {
    actionKey = 'shown:' + Boolean(record.page.pixels);
  } else {
    actionKey = 'hidden:' + Boolean(record.page.pixels) + ':' + pixels.state;
  }
  if (slot.actionsKey !== actionKey) {
    slot.actionsKey = actionKey;
    slot.actions.replaceChildren(...actionsFor(slot, record, opened, pixels));
  }
}

export class SheetsPane {
  constructor(root) {
    this.root = root;
    this.slots = new Map();
    this.session = null;
    this.windowKey = 0;
  }

  sync(desk) {
    if (!desk.window) return;
    const entries = desk.window.entries();
    if (this.session !== desk.store || this.windowKey !== desk.lifecycle) {
      const prior = this.session === desk.store ? this.slots : new Map();
      this.session = desk.store;
      this.windowKey = desk.lifecycle;
      this.slots = new Map(entries.map((entry) => [entry.id, prior.get(entry.id) ?? createSheet(entry)]));
      this.root.replaceChildren(...[...this.slots.values()].map((slot) => slot.root));
      this.root.scrollTop = 0;
    }
    const mode = desk.window.mode;
    for (const entry of entries) {
      const slot = this.slots.get(entry.id);
      const opened = mode === 'map' || desk.imageOpened(entry.id);
      showSheet(slot, desk.store.state(entry.id), mode, desk.store.pixelState(entry.id), opened);
    }
  }

  // Keeps the reader's view of one sheet fixed while its figure is filled in.
  anchor(id) {
    const slot = this.slots.get(id);
    if (!slot) return null;
    const viewport = this.root.getBoundingClientRect();
    return slot.root.getBoundingClientRect().top - viewport.top;
  }

  hold(id, top) {
    if (top === null) return;
    const slot = this.slots.get(id);
    if (!slot?.root.isConnected) return;
    const viewport = this.root.getBoundingClientRect();
    const current = slot.root.getBoundingClientRect().top - viewport.top;
    if (Math.abs(current - top) > 0.5) this.root.scrollTop += current - top;
  }

  canvas(id) {
    return this.slots.get(id)?.root.querySelector('canvas');
  }
}
