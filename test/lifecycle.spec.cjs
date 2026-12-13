// Lifecycle regression tests for patch 8 (5.0.1+rased.2), written for upstream PR #337 after the
// maintainer's review of #336 on 2026-12-12. See RASED_PATCHES.md.
const { test, expect } = require('playwright/test');

const MEHR_1404 = [2025, 9, 4];

// Records every addEventListener/removeEventListener pair so tests can count the listeners
// that are still attached to a given target. Installed before Bootstrap and the picker load.
function instrument() {
  const reg = new WeakMap();
  const cap = o => typeof o === 'boolean' ? o : !!(o && o.capture);
  const add = EventTarget.prototype.addEventListener;
  const rem = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, l, o) {
    if (l && !(o && o.once)) {
      let a = reg.get(this);
      if (!a) reg.set(this, a = []);
      const c = cap(o);
      if (!a.some(x => x.type === type && x.l === l && x.c === c)) a.push({ type, l, c });
    }
    return add.call(this, type, l, o);
  };
  EventTarget.prototype.removeEventListener = function (type, l, o) {
    const a = reg.get(this);
    if (a) {
      const c = cap(o);
      const i = a.findIndex(x => x.type === type && x.l === l && x.c === c);
      if (i >= 0) a.splice(i, 1);
    }
    return rem.call(this, type, l, o);
  };
  window.listeners = (t, type) => (reg.get(t) || []).filter(x => !type || x.type === type).length;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(instrument);
  await page.goto('/test/harness.html');
  await page.waitForFunction(() => window.mds && window.T && window.bootstrap);
  // Listeners Bootstrap's data API keeps on document/html; a closed picker must leave exactly these.
  await page.evaluate(() => {
    window.baseline = { doc: listeners(document, 'click'), html: listeners(document.documentElement, 'click') };
    window.globalClickListeners = () => ({ doc: listeners(document, 'click'), html: listeners(document.documentElement, 'click') });
  });
});

const errors = page => page.evaluate(() => window.pageErrors);

async function makeReady(page, id, options = {}) {
  await page.evaluate(({ id, options, show }) => {
    T.make(id, Object.assign({ selectedDateToShow: new Date(...show) }, options));
  }, { id, options, show: MEHR_1404 });
  await page.waitForFunction(id => T.instance(id) && T.instance(id).getBsPopoverInstance(), id);
}

async function openAndWait(page, id) {
  await page.evaluate(id => { T.log[id] = []; }, id);
  await page.click(`#${id}`);
  await page.waitForFunction(id => (T.log[id] || []).includes('shown'), id);
}

// Resolves after the next two animation frames: lets queued microtasks and Bootstrap's
// zero-duration callbacks run without depending on a fixed timeout.
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

const TIME = { enableTimePicker: true, dateFormat: 'yyyy-MM-dd HH:mm', textFormat: 'yyyy/MM/dd HH:mm' };

test.describe('Issue 1: popover listener cleanup', () => {
  test('time mask, day hover and keydown listeners are removed although aria-describedby is already gone', async ({ page }) => {
    await makeReady(page, 'a', TIME);
    await openAndWait(page, 'a');
    const attached = await page.evaluate(() => {
      const tip = T.tip('a');
      window.oldTip = tip;
      window.oldTime = tip.querySelector('[data-mds-dtp-time]');
      window.oldDays = [...tip.querySelectorAll('[data-day]')];
      return {
        time: listeners(oldTime, 'keydown'), timeBlur: listeners(oldTime, 'blur'),
        days: oldDays.every(d => listeners(d, 'mouseenter') === 1), tip: listeners(oldTip, 'keydown'),
        clicks: globalClickListeners(),
      };
    });
    expect(attached).toEqual({ time: 1, timeBlur: 1, days: true, tip: 1, clicks: await page.evaluate(() => ({ doc: baseline.doc + 1, html: baseline.html + 1 })) });
    const atHidden = await page.evaluate(() => new Promise(resolve => {
      const el = document.getElementById('a');
      el.addEventListener('hidden.bs.popover', () => resolve({ describedBy: el.hasAttribute('aria-describedby') }), { once: true });
      T.instance('a').hide();
    }));
    // The premise of the maintainer's report: Bootstrap 5.3 removes the attribute before 'hidden'.
    expect(atHidden.describedBy).toBe(false);
    const after = await page.evaluate(() => ({
      time: listeners(oldTime, 'keydown') + listeners(oldTime, 'blur') + listeners(oldTime, 'input') + listeners(oldTime, 'focus'),
      days: oldDays.reduce((n, d) => n + listeners(d, 'mouseenter'), 0),
      tip: listeners(oldTip, 'keydown'),
      clicks: globalClickListeners(),
      maskStillFiltersKeys: (() => { const e = new KeyboardEvent('keydown', { key: 'x', cancelable: true }); oldTime.dispatchEvent(e); return e.defaultPrevented; })(),
    }));
    expect(after).toEqual({ time: 0, days: 0, tip: 0, clicks: await page.evaluate(() => baseline), maskStillFiltersKeys: false });
    expect(await errors(page)).toEqual([]);
  });

  test('repeated openings of several pickers never duplicate or leak listeners', async ({ page }) => {
    await makeReady(page, 'a', TIME);
    await page.evaluate(() => { document.getElementById('root').insertAdjacentHTML('beforeend', '<div style="height:460px"></div>'); });
    await makeReady(page, 'b', TIME);
    for (let i = 0; i < 4; i++) {
      for (const id of ['a', 'b']) {
        await openAndWait(page, id);
        const now = await page.evaluate(id => {
          const tip = T.tip(id);
          return {
            time: listeners(tip.querySelector('[data-mds-dtp-time]'), 'keydown'),
            days: [...tip.querySelectorAll('[data-day]')].every(d => listeners(d, 'mouseenter') === 1),
            tip: listeners(tip, 'keydown'),
          };
        }, id);
        expect(now).toEqual({ time: 1, days: true, tip: 1 });
        if (i % 2) {
          // Choosing a day refreshes the popover content; the next opening shows a new tip.
          await page.evaluate(id => T.tip(id).querySelector('td[data-day][data-number="14040712"]').click(), id);
        } else {
          await page.evaluate(id => T.instance(id).hide(), id);
        }
        await page.waitForFunction(id => T.log[id].includes('hidden'), id);
      }
    }
    await frames(page);
    expect(await page.evaluate(() => globalClickListeners())).toEqual(await page.evaluate(() => baseline));
    expect(await errors(page)).toEqual([]);
  });

  test('switching a picker from modal mode to popover mode removes the old modal and its listeners', async ({ page }) => {
    await page.evaluate(show => { T.make('m', { modalMode: true, selectedDateToShow: new Date(...show) }); }, MEHR_1404);
    await page.waitForFunction(() => T.instance('m') && T.instance('m').getBsModalInstance());
    await page.evaluate(() => T.instance('m').updateOptions({ modalMode: false }));
    await page.waitForFunction(() => T.instance('m').getBsPopoverInstance());
    await expect(page.locator('.mds-bs-persian-datetime-picker-modal')).toHaveCount(0);
    await openAndWait(page, 'm');
    await expect(page.locator('.mds-bs-persian-datetime-picker-popover.show')).toHaveCount(1);
    expect(await errors(page)).toEqual([]);
  });
});

test.describe('Issue 2: hide requested during a cancelled show', () => {
  async function cancelNextShowAfterHide(page, id) {
    await page.evaluate(id => {
      const el = document.getElementById(id);
      const p = T.instance(id);
      el.addEventListener('show.bs.popover', e => { p.hide(); e.preventDefault(); }, { once: true });
      p.show();
    }, id);
    await frames(page);
  }

  test('the picker returns to a clean state and the next opening stays open', async ({ page }) => {
    await makeReady(page, 'a');
    await cancelNextShowAfterHide(page, 'a');
    expect(await page.evaluate(() => { const p = T.instance('a'); return { phase: p.phase, hidePending: p.hidePending, events: T.log.a.filter(e => !e.startsWith('change:')) }; }))
      .toEqual({ phase: 'hidden', hidePending: false, events: ['show'] });
    expect(await page.evaluate(() => document.querySelectorAll('.mds-bs-persian-datetime-picker-popover').length)).toBe(0);
    await openAndWait(page, 'a');
    // A stale pending hide would run right after 'shown'; wait past a full hide transition.
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => T.log.a.filter(e => !e.startsWith('change:')))).toEqual(['show', 'shown']);
    await expect(page.locator('.mds-bs-persian-datetime-picker-popover.show')).toHaveCount(1);
    expect(await errors(page)).toEqual([]);
  });

  test('repeated cancelled and successful openings', async ({ page }) => {
    await makeReady(page, 'a');
    for (let i = 0; i < 3; i++) {
      await cancelNextShowAfterHide(page, 'a');
      await cancelNextShowAfterHide(page, 'a');
      await openAndWait(page, 'a');
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => T.log.a.filter(e => !e.startsWith('change:')))).toEqual(['show', 'shown']);
      await page.evaluate(() => { T.log.a = []; T.instance('a').hide(); });
      await page.waitForFunction(() => T.log.a.includes('hidden'));
    }
    await frames(page);
    expect(await page.evaluate(() => globalClickListeners())).toEqual(await page.evaluate(() => baseline));
    expect(await errors(page)).toEqual([]);
  });

  test('a show requested during a cancelled hide does not reopen the picker after a later close', async ({ page }) => {
    await makeReady(page, 'a');
    await openAndWait(page, 'a');
    await page.evaluate(() => {
      const el = document.getElementById('a');
      el.addEventListener('hide.bs.popover', e => { T.instance('a').show(); e.preventDefault(); }, { once: true });
      T.instance('a').hide();
    });
    await frames(page);
    await expect(page.locator('.mds-bs-persian-datetime-picker-popover.show')).toHaveCount(1);
    // Closed by Bootstrap itself (as when its parent modal closes), not through the picker's hide().
    await page.evaluate(() => { T.log.a = []; T.instance('a').getBsPopoverInstance().hide(); });
    await page.waitForFunction(() => T.log.a.includes('hidden'));
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => T.log.a.filter(e => !e.startsWith('change:')))).toEqual(['hide', 'hidden']);
    expect(await errors(page)).toEqual([]);
  });

  test('disposing inside a cancelled show completes the disposal', async ({ page }) => {
    await makeReady(page, 'a');
    await page.evaluate(() => {
      const el = document.getElementById('a');
      const p = T.instance('a');
      window.disposedPicker = p;
      el.addEventListener('show.bs.popover', e => { p.dispose(); e.preventDefault(); }, { once: true });
      p.show();
    });
    await frames(page);
    expect(await page.evaluate(() => ({
      bs: bootstrap.Popover.getInstance(document.getElementById('a')),
      clicks: globalClickListeners(),
      field: listeners(document.getElementById('a'), 'click'),
    }))).toEqual({ bs: null, clicks: await page.evaluate(() => baseline), field: 0 });
    expect(await errors(page)).toEqual([]);
  });

  test('show() on a field that is not in the page does not block later openings', async ({ page }) => {
    await makeReady(page, 'a');
    await page.evaluate(() => {
      const wrap = document.getElementById('a').closest('.mb-3');
      window.parking = document.createElement('div');
      parking.appendChild(wrap);
      T.instance('a') || null;
      mds.MdsPersianDateTimePicker.getInstance(wrap.querySelector('#a')).show();
    });
    await frames(page);
    await page.evaluate(() => document.getElementById('root').appendChild(parking.firstChild));
    await openAndWait(page, 'a');
    await expect(page.locator('.mds-bs-persian-datetime-picker-popover.show')).toHaveCount(1);
    expect(await errors(page)).toEqual([]);
  });
});

test.describe('Reopening right after closing (patch 9)', () => {
  // The content refresh that follows 'hidden' runs 100 ms later. Bootstrap's setContent() on an open
  // popover shows it again, and that show's completion closes it, so a calendar reopened within that
  // window used to close itself.
  for (const gap of [0, 50]) {
    test(`a calendar reopened ${gap} ms after choosing a day stays open and shows the new day`, async ({ page }) => {
      await makeReady(page, 'a');
      await openAndWait(page, 'a');
      await page.evaluate(gap => new Promise(resolve => {
        document.getElementById('a').addEventListener('hidden.bs.popover', () => setTimeout(() => {
          T.log.a = [];
          T.instance('a').show();
          resolve();
        }, gap), { once: true });
        T.tip('a').querySelector('td[data-day][data-number="14040710"]').click();
      }), gap);
      await page.waitForFunction(() => T.log.a.includes('shown'));
      // Past the refresh and a full hide transition.
      await page.waitForTimeout(500);
      expect(await page.evaluate(() => T.log.a.filter(e => !e.startsWith('change:')))).toEqual(['show', 'shown']);
      await expect(page.locator('.mds-bs-persian-datetime-picker-popover.show')).toHaveCount(1);
      expect(await page.evaluate(() => !!T.tip('a').querySelector('td[data-number="14040710"][data-mds-dtp-selected-day]'))).toBe(true);
      // The refreshed calendar still works: choosing another day writes it and closes the calendar.
      await page.evaluate(() => T.tip('a').querySelector('td[data-day][data-number="14040712"]').click());
      await page.waitForFunction(() => document.getElementById('a_value').value === '2025-10-04');
      await page.waitForFunction(() => T.log.a.includes('hidden'));
      expect(await errors(page)).toEqual([]);
    });
  }
});

test.describe('Issue 3: disposing a modal-mode picker', () => {
  async function modalReady(page, id, options = {}) {
    await page.evaluate(({ id, options, show }) => {
      T.make(id, Object.assign({ modalMode: true, selectedDateToShow: new Date(...show) }, options));
    }, { id, options, show: MEHR_1404 });
    await page.waitForFunction(id => T.instance(id) && T.instance(id).getBsModalInstance(), id);
    await page.evaluate(id => {
      const m = document.querySelector(`.modal[data-mds-dtp-guid="${T.instance(id).guid}"]`);
      window.modalLog = window.modalLog || {};
      modalLog[id] = [];
      for (const n of ['show', 'shown', 'hide', 'hidden']) m.addEventListener(`${n}.bs.modal`, () => modalLog[id].push(n));
    }, id);
  }
  const showModal = (page, id) => page.evaluate(id => {
    const m = document.querySelector(`.modal[data-mds-dtp-guid="${T.instance(id).guid}"]`);
    const shown = T.once(m, 'shown.bs.modal');
    T.instance(id).show();
    return shown;
  }, id);
  const pageState = page => page.evaluate(() => ({
    pickerModals: document.querySelectorAll('.mds-bs-persian-datetime-picker-modal').length,
    modalOpen: document.body.classList.contains('modal-open'),
    backdrops: document.querySelectorAll('.modal-backdrop').length,
    bodyStyle: document.body.getAttribute('style') || '',
    clicks: globalClickListeners(),
    focusConnected: document.activeElement == null || document.activeElement.isConnected,
  }));
  const clean = page => page.evaluate(() => ({
    pickerModals: 0, modalOpen: false, backdrops: 0, bodyStyle: '', clicks: baseline, focusConnected: true,
  }));
  const settled = page => page.waitForFunction(() => !document.querySelector('.mds-bs-persian-datetime-picker-modal') && !document.querySelector('.modal-backdrop') && !document.body.classList.contains('modal-open'), null, { timeout: 5000 }).catch(() => null);

  test('before it is opened', async ({ page }) => {
    await modalReady(page, 'm');
    await page.evaluate(() => T.instance('m').dispose());
    await settled(page);
    expect(await pageState(page)).toEqual(await clean(page));
  });

  test('while it is opening', async ({ page }) => {
    await modalReady(page, 'm');
    await page.evaluate(() => { const p = T.instance('m'); p.show(); p.dispose(); });
    await settled(page);
    expect(await pageState(page)).toEqual(await clean(page));
    expect(await errors(page)).toEqual([]);
  });

  test('after it has fully opened', async ({ page, isMobile }) => {
    await modalReady(page, 'm', TIME);
    await showModal(page, 'm');
    expect(await page.evaluate(() => document.body.classList.contains('modal-open'))).toBe(true);
    await page.evaluate(() => T.instance('m').dispose());
    await settled(page);
    expect(await pageState(page)).toEqual(await clean(page));
    expect(await page.evaluate(() => modalLog.m)).toEqual(['show', 'shown', 'hide', 'hidden']);
    // The page scrolls again.
    await page.evaluate(() => document.getElementById('root').insertAdjacentHTML('beforeend', '<div style="height:3000px"></div>'));
    expect(await page.evaluate(() => [getComputedStyle(document.body).overflow, getComputedStyle(document.documentElement).overflow].includes('hidden'))).toBe(false);
    // Playwright has no mouse wheel in mobile emulation; scroll programmatically there.
    if (isMobile) await page.evaluate(() => window.scrollBy(0, 400));
    else await page.mouse.wheel(0, 400);
    await page.waitForFunction(() => window.scrollY > 0);
    expect(await errors(page)).toEqual([]);
  });

  test('while it is closing', async ({ page }) => {
    await modalReady(page, 'm');
    await showModal(page, 'm');
    await page.evaluate(() => { const p = T.instance('m'); p.hide(); p.dispose(); });
    await settled(page);
    expect(await pageState(page)).toEqual(await clean(page));
    expect(await errors(page)).toEqual([]);
  });

  test('after it has closed', async ({ page }) => {
    await modalReady(page, 'm');
    await showModal(page, 'm');
    await page.evaluate(() => { const m = document.querySelector('.mds-bs-persian-datetime-picker-modal'); const h = T.once(m, 'hidden.bs.modal'); T.instance('m').hide(); return h; });
    await page.evaluate(() => T.instance('m').dispose());
    expect(await pageState(page)).toEqual(await clean(page));
  });

  test('several times in a row while open', async ({ page }) => {
    await modalReady(page, 'm');
    await showModal(page, 'm');
    await page.evaluate(() => { const p = T.instance('m'); p.dispose(); p.dispose(); p.dispose(); });
    await settled(page);
    await page.evaluate(() => window.disposed = true);
    expect(await pageState(page)).toEqual(await clean(page));
    expect(await page.evaluate(() => modalLog.m.filter(e => e === 'hide').length)).toBe(1);
    expect(await errors(page)).toEqual([]);
  });

  test('immediately before re-initialising a picker on the same element', async ({ page }) => {
    await modalReady(page, 'm');
    await showModal(page, 'm');
    const oldGuid = await page.evaluate(() => T.instance('m').guid);
    await page.evaluate(show => { T.make('m', { modalMode: true, selectedDateToShow: new Date(...show) }); }, MEHR_1404);
    await page.waitForFunction(old => T.instance('m') && T.instance('m').guid !== old && T.instance('m').getBsModalInstance(), oldGuid);
    await settled(page).catch(() => null);
    await page.waitForFunction(old => !document.querySelector(`.modal[data-mds-dtp-guid="${old}"]`), oldGuid);
    expect(await page.evaluate(() => document.querySelectorAll('.mds-bs-persian-datetime-picker-modal').length)).toBe(1);
    expect(await page.evaluate(() => document.body.classList.contains('modal-open'))).toBe(false);
    await modalReady(page, 'm').catch(() => null);
    await page.evaluate(() => {
      const m = document.querySelector('.mds-bs-persian-datetime-picker-modal');
      const shown = T.once(m, 'shown.bs.modal');
      T.instance('m').show();
      return shown;
    });
    await page.evaluate(() => document.querySelector('.mds-bs-persian-datetime-picker-modal.show td[data-day][data-number="14040710"]').click());
    await page.waitForFunction(() => document.getElementById('m_value').value === '2025-10-02');
    await page.evaluate(() => { const m = document.querySelector('.mds-bs-persian-datetime-picker-modal'); const h = T.once(m, 'hidden.bs.modal'); T.instance('m').hide(); return h; });
    expect(await page.evaluate(() => T.log.m.filter(e => e.startsWith('change:') && e !== 'change:'))).toEqual(['change:2025-10-02']);
    await page.evaluate(() => T.instance('m').dispose());
    expect(await pageState(page)).toEqual(await clean(page));
    expect(await errors(page)).toEqual([]);
  });

  test('a cancelled hide keeps the modal open until it is closed, then disposal completes', async ({ page }) => {
    await modalReady(page, 'm');
    await showModal(page, 'm');
    await page.evaluate(() => {
      const m = document.querySelector('.mds-bs-persian-datetime-picker-modal');
      window.blockHide = true;
      m.addEventListener('hide.bs.modal', e => { if (blockHide) e.preventDefault(); });
      window.pm = T.instance('m');
      pm.dispose();
    });
    await page.waitForTimeout(500);
    const meanwhile = await page.evaluate(() => ({
      open: document.querySelector('.mds-bs-persian-datetime-picker-modal').classList.contains('show'),
      registered: T.instance('m'),
      hides: modalLog.m.filter(e => e === 'hide').length,
    }));
    expect(meanwhile).toEqual({ open: true, registered: null, hides: 1 });
    await page.evaluate(() => { blockHide = false; pm.hide(); });
    await settled(page);
    expect(await pageState(page)).toEqual(await clean(page));
    expect(await errors(page)).toEqual([]);
  });

  test('leaves a page modal that is open untouched', async ({ page }) => {
    await page.evaluate(() => {
      const m = T.modal('dlg');
      const shown = T.once(m, 'shown.bs.modal');
      bootstrap.Modal.getOrCreateInstance(m).show();
      return shown;
    });
    await modalReady(page, 'm');
    await page.evaluate(() => T.instance('m').dispose());
    await frames(page);
    expect(await page.evaluate(() => ({
      dlg: document.getElementById('dlg').classList.contains('show'),
      modalOpen: document.body.classList.contains('modal-open'),
      backdrops: document.querySelectorAll('.modal-backdrop').length,
    }))).toEqual({ dlg: true, modalOpen: true, backdrops: 1 });
  });
});

test.describe('Re-initialisation and disposal during popover transitions', () => {
  test('re-initialising while the popover is opening leaves one working picker', async ({ page }) => {
    await makeReady(page, 'a');
    await page.evaluate(show => { document.getElementById('a').click(); T.make('a', { selectedDateToShow: new Date(...show) }); }, MEHR_1404);
    await page.waitForTimeout(500);
    await page.waitForFunction(() => T.instance('a') && T.instance('a').getBsPopoverInstance());
    await expect(page.locator('.mds-bs-persian-datetime-picker-popover')).toHaveCount(0);
    await openAndWait(page, 'a');
    await page.evaluate(() => T.tip('a').querySelector('td[data-day][data-number="14040710"]').click());
    await page.waitForFunction(() => T.log.a.includes('hidden'));
    await frames(page);
    expect(await page.evaluate(() => T.log.a.filter(e => e.startsWith('change:') && e !== 'change:'))).toEqual(['change:2025-10-02']);
    expect(await page.evaluate(() => globalClickListeners())).toEqual(await page.evaluate(() => baseline));
    expect(await errors(page)).toEqual([]);
  });

  test('dispose() and a new picker on the same field while the popover is opening', async ({ page }) => {
    await makeReady(page, 'a');
    await page.evaluate(show => {
      document.getElementById('a').click();
      T.instance('a').dispose();
      T.make('a', { selectedDateToShow: new Date(...show) });
    }, MEHR_1404);
    await page.waitForFunction(() => T.instance('a') && T.instance('a').getBsPopoverInstance());
    await page.waitForTimeout(300);
    await expect(page.locator('.mds-bs-persian-datetime-picker-popover')).toHaveCount(0);
    expect(await page.evaluate(() => T.instance('a').phase)).toBe('hidden');
    await openAndWait(page, 'a');
    await page.waitForTimeout(300);
    await expect(page.locator('.mds-bs-persian-datetime-picker-popover.show')).toHaveCount(1);
    expect(await errors(page)).toEqual([]);
  });

  test('reopening right after a close and disposing when shown does not run a stale Bootstrap callback', async ({ page }) => {
    // The content refresh scheduled at 'hidden' used to call setContent() while the reopened popover
    // was still fading in: Bootstrap restarts show() and its first completion runs later on the
    // disposed instance (TypeError in _isWithActiveTrigger).
    await makeReady(page, 'a');
    await openAndWait(page, 'a');
    await page.evaluate(() => {
      const el = document.getElementById('a');
      const p = T.instance('a');
      el.addEventListener('hidden.bs.popover', () => {
        p.show();
        el.addEventListener('shown.bs.popover', () => p.dispose(), { once: true });
      }, { once: true });
      p.hide();
    });
    await page.waitForTimeout(1000);
    expect(await errors(page)).toEqual([]);
    await expect(page.locator('.mds-bs-persian-datetime-picker-popover')).toHaveCount(0);
  });

  for (const when of ['opening', 'open', 'closing']) {
    test(`dispose while ${when} removes every picker listener`, async ({ page }) => {
      await makeReady(page, 'a', TIME);
      if (when !== 'opening') await openAndWait(page, 'a');
      await page.evaluate(when => {
        const p = T.instance('a');
        if (when === 'opening') p.show();
        if (when === 'closing') p.hide();
        p.dispose();
      }, when);
      await page.waitForTimeout(500);
      expect(await page.evaluate(() => ({
        popovers: document.querySelectorAll('.mds-bs-persian-datetime-picker-popover').length,
        clicks: globalClickListeners(),
        fieldClick: listeners(document.getElementById('a'), 'click'),
        fieldKeydown: listeners(document.getElementById('a'), 'keydown'),
        attr: document.getElementById('a').hasAttribute('data-mds-dtp-guid'),
      }))).toEqual({ popovers: 0, clicks: await page.evaluate(() => baseline), fieldClick: 0, fieldKeydown: 0, attr: false });
      expect(await errors(page)).toEqual([]);
    });
  }
});

test.describe('Adversarial sequences', () => {
  const seeds = process.env.ADV_SEEDS ? (([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i))(process.env.ADV_SEEDS.split('-').map(Number)) : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  for (const seed of seeds) {
    test(`random show/hide/dispose/update sequence #${seed}`, async ({ page }) => {
      await makeReady(page, 'a', TIME);
      await page.evaluate(() => { document.getElementById('root').insertAdjacentHTML('beforeend', '<div style="height:460px"></div>'); });
      await makeReady(page, 'b');
      await page.evaluate(async ({ seed, show }) => {
        let s = seed * 9301 + 49297;
        const rnd = n => { s = (s * 9301 + 49297) % 233280; return Math.floor(s / 233280 * n); };
        const ops = [
          p => p.show(), p => p.hide(), p => p.toggle(),
          p => p.setDate(new Date(2025, 9, 1 + rnd(28))), p => p.setDatePersian(1404, 7, 1 + rnd(30)),
          p => p.clearDate(), p => p.updateOptions({ placement: ['bottom', 'top'][rnd(2)] }),
          (p, id) => { p.dispose(); T.make(id, { selectedDateToShow: new Date(...show) }); },
          // The cancelling listener lives only for this call: Bootstrap dispatches show/hide synchronously.
          (p, id) => { const el = document.getElementById(id); const c = e => e.preventDefault(); el.addEventListener('show.bs.popover', c); p.show(); el.removeEventListener('show.bs.popover', c); },
          (p, id) => { const el = document.getElementById(id); const c = e => e.preventDefault(); el.addEventListener('hide.bs.popover', c); p.hide(); el.removeEventListener('hide.bs.popover', c); },
          p => { const tip = T.tip(p === T.instance('a') ? 'a' : 'b'); const d = tip && tip.querySelector('td[data-day]:not([disabled])'); if (d) d.click(); },
        ];
        for (let i = 0; i < 40; i++) {
          const id = rnd(2) ? 'a' : 'b';
          const p = T.instance(id);
          if (p) ops[rnd(ops.length)](p, id);
          await new Promise(r => setTimeout(r, rnd(4) * 60));
        }
      }, { seed, show: MEHR_1404 });
      // Let every pending rebuild and transition settle.
      await page.waitForTimeout(1200);
      for (const id of ['a', 'b']) {
        await page.evaluate(id => T.instance(id).hide(), id);
        await page.waitForTimeout(500);
      }
      expect(await page.evaluate(() => globalClickListeners())).toEqual(await page.evaluate(() => baseline));
      for (const id of ['a', 'b']) {
        await openAndWait(page, id);
        await page.waitForTimeout(400);
        await expect(page.locator('.mds-bs-persian-datetime-picker-popover.show')).toHaveCount(1);
        await page.evaluate(id => T.instance(id).hide(), id);
        await page.waitForFunction(id => T.log[id].includes('hidden'), id);
      }
      expect(await page.evaluate(() => document.querySelectorAll('.mds-bs-persian-datetime-picker-popover').length)).toBe(0);
      expect(await errors(page)).toEqual([]);
    });
  }
});

test.describe('Adversarial modal sequences', () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    test(`random modal show/hide/dispose/update sequence #${seed}`, async ({ page }) => {
      const show = MEHR_1404;
      await page.evaluate(show => T.make('m', { modalMode: true, selectedDateToShow: new Date(...show) }), show);
      await page.waitForFunction(() => T.instance('m') && T.instance('m').getBsModalInstance());
      await page.evaluate(async ({ seed, show }) => {
        let s = seed * 7919 + 104729;
        const rnd = n => { s = (s * 9301 + 49297) % 233280; return Math.floor(s / 233280 * n); };
        const ops = [
          p => p.show(), p => p.hide(), p => p.setDate(new Date(2025, 9, 1 + rnd(28))), p => p.clearDate(),
          p => p.updateOptions({ rangeSelector: false }),
          () => { T.instance('m').dispose(); T.make('m', { modalMode: true, selectedDateToShow: new Date(...show) }); },
          p => { const m = document.querySelector(`.modal[data-mds-dtp-guid="${p.guid}"]`); if (!m) return; const c = e => e.preventDefault(); m.addEventListener('hide.bs.modal', c); p.hide(); m.removeEventListener('hide.bs.modal', c); },
          p => { const d = document.querySelector(`.modal.show[data-mds-dtp-guid="${p.guid}"] td[data-day]:not([disabled])`); if (d) d.click(); },
        ];
        for (let i = 0; i < 30; i++) {
          const p = T.instance('m');
          if (p) ops[rnd(ops.length)](p);
          await new Promise(r => setTimeout(r, rnd(5) * 80));
        }
      }, { seed, show });
      await page.waitForTimeout(1500);
      await page.evaluate(() => T.instance('m').hide());
      await page.waitForTimeout(800);
      await page.waitForFunction(() => T.instance('m') && T.instance('m').getBsModalInstance());
      expect(await page.evaluate(() => ({
        modals: document.querySelectorAll('.mds-bs-persian-datetime-picker-modal').length,
        modalOpen: document.body.classList.contains('modal-open'),
        backdrops: document.querySelectorAll('.modal-backdrop').length,
        bodyStyle: document.body.getAttribute('style') || '',
      }))).toEqual({ modals: 1, modalOpen: false, backdrops: 0, bodyStyle: '' });
      await page.evaluate(() => { const p = T.instance('m'); const m = document.querySelector(`.modal[data-mds-dtp-guid="${p.guid}"]`); const s = T.once(m, 'shown.bs.modal'); p.show(); return s; });
      await page.evaluate(() => T.instance('m').dispose());
      await page.waitForFunction(() => !document.querySelector('.mds-bs-persian-datetime-picker-modal') && !document.querySelector('.modal-backdrop') && !document.body.classList.contains('modal-open'));
      expect(await page.evaluate(() => ({ style: document.body.getAttribute('style') || '', clicks: globalClickListeners() }))).toEqual({ style: '', clicks: await page.evaluate(() => baseline) });
      expect(await errors(page)).toEqual([]);
    });
  }
});

test.describe('Other modes guard', () => {
  test('Gregorian picker writes the chosen day', async ({ page }) => {
    await makeReady(page, 'g', { isGregorian: true, persianNumber: false });
    await openAndWait(page, 'g');
    await page.evaluate(() => T.tip('g').querySelector('td[data-day][data-number="20251015"]').click());
    await page.waitForFunction(() => document.getElementById('g_value').value === '2025-10-15');
    expect(await errors(page)).toEqual([]);
  });

  test('range selection closes after the second day with both ends', async ({ page }) => {
    await makeReady(page, 'r', { rangeSelector: true });
    await openAndWait(page, 'r');
    await page.evaluate(() => T.tip('r').querySelector('td[data-day][data-number="14040705"]').click());
    await page.evaluate(() => T.tip('r').querySelector('td[data-day][data-number="14040709"]').click());
    await page.waitForFunction(() => T.log.r.includes('hidden'));
    const range = await page.evaluate(() => T.instance('r').getSelectedDateRange().map(d => d.toISOString().slice(0, 10)));
    expect(range.length).toBe(2);
    expect(await errors(page)).toEqual([]);
  });

  test('a linked standalone time picker follows the date picker time and back', async ({ page }) => {
    await page.evaluate(() => {
      document.getElementById('root').insertAdjacentHTML('beforeend', '<input id="tp" class="form-control">');
    });
    await makeReady(page, 'a', Object.assign({ groupId: 'g1', showTimePickerInPopover: false }, TIME));
    await page.evaluate(() => { window.tpChanges = []; window.tp = new mds.MdsPersianTimePicker(document.getElementById('tp'), { groupId: 'g1', onChange: v => tpChanges.push(v) }); });
    await page.click('#tp');
    // The mask selects the box on a 0ms timer after focus (upstream behaviour); typing earlier is overwritten.
    await page.waitForTimeout(50);
    await page.keyboard.type('0745');
    await openAndWait(page, 'a');
    await page.evaluate(() => T.tip('a').querySelector('td[data-day][data-number="14040710"]').click());
    await page.waitForFunction(() => document.getElementById('a_value').value !== '');
    expect(await page.inputValue('#a_value')).toBe('2025-10-02 07:45');
    // Upstream reports the value on the 4th digit and again on blur; both builds do this (not in scope).
    expect(await page.evaluate(() => [...new Set(tpChanges)])).toEqual([745]);
    expect(await errors(page)).toEqual([]);
  });

  test('inline picker keeps its time mask after another popover picker closes', async ({ page }) => {
    await page.evaluate(show => {
      document.getElementById('root').insertAdjacentHTML('beforeend', '<div id="inline"></div>');
      new mds.MdsPersianDateTimePicker(document.getElementById('inline'), { inLine: true, enableTimePicker: true, selectedDateToShow: new Date(...show) });
    }, MEHR_1404);
    await page.waitForFunction(() => { const t = document.querySelector('#inline [data-mds-dtp-time]'); return t && listeners(t, 'keydown') === 1; });
    await makeReady(page, 'a', TIME);
    await openAndWait(page, 'a');
    await page.evaluate(() => T.instance('a').hide());
    await page.waitForFunction(() => T.log.a.includes('hidden'));
    expect(await page.evaluate(() => listeners(document.querySelector('#inline [data-mds-dtp-time]'), 'keydown'))).toBe(1);
  });
});

test.describe('Follow-ups', () => {
  test('a standalone time picker reports each new value once', async ({ page }) => {
    await page.evaluate(() => {
      document.getElementById('root').insertAdjacentHTML('beforeend', '<input id="tp" class="form-control"><input id="other" class="form-control">');
      window.tpChanges = [];
      new mds.MdsPersianTimePicker(document.getElementById('tp'), { onChange: v => tpChanges.push(v) });
    });
    const type = async text => {
      await page.click('#tp');
      await page.waitForTimeout(50); // the mask selects the box on a 0ms timer after focus
      await page.keyboard.type(text);
      await page.click('#other');
    };
    await type('0745');
    expect(await page.evaluate(() => tpChanges)).toEqual([745]);
    await type('0745');
    expect(await page.evaluate(() => tpChanges)).toEqual([745]);
    await type('1230');
    await page.click('#tp');
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await page.click('#other');
    expect(await page.evaluate(() => tpChanges)).toEqual([745, 1230, null]);
  });

  test('change is dispatched only when the target value changes', async ({ page }) => {
    await page.evaluate(show => {
      T.make('a', { selectedDate: new Date(2025, 9, 6), selectedDateToShow: new Date(...show) });
    }, MEHR_1404);
    await page.waitForFunction(() => T.instance('a').getBsPopoverInstance());
    await page.waitForFunction(() => document.getElementById('a_value').value === '2025-10-06');
    const changes = () => page.evaluate(() => (T.log.a || []).filter(e => e.startsWith('change:')));
    expect(await changes()).toEqual(['change:2025-10-06']);
    // A rebuild with the same date and an explicit refresh do not report a change.
    await page.evaluate(() => { T.instance('a').updateOptions({ placement: 'top' }); T.instance('a').updateSelectedDateText(); });
    await page.waitForTimeout(300);
    expect(await changes()).toEqual(['change:2025-10-06']);
    await page.evaluate(() => T.instance('a').setDate(new Date(2025, 9, 6)));
    await page.waitForTimeout(300);
    expect(await changes()).toEqual(['change:2025-10-06']);
    await page.evaluate(() => T.instance('a').setDate(new Date(2025, 9, 8)));
    await page.waitForFunction(() => document.getElementById('a_value').value === '2025-10-08');
    await page.waitForTimeout(300);
    expect(await changes()).toEqual(['change:2025-10-06', 'change:2025-10-08']);
    // The text box gets its own single change event too.
    expect(await page.evaluate(() => document.getElementById('a').value)).not.toBe('');
  });

  test('disposing an open popover removes aria-describedby from the field', async ({ page }) => {
    await makeReady(page, 'a');
    await openAndWait(page, 'a');
    expect(await page.evaluate(() => document.getElementById('a').hasAttribute('aria-describedby'))).toBe(true);
    await page.evaluate(() => T.instance('a').dispose());
    expect(await page.evaluate(() => document.getElementById('a').hasAttribute('aria-describedby'))).toBe(false);
    expect(await errors(page)).toEqual([]);
  });

  test('toggle() opens and closes a modal-mode picker', async ({ page }) => {
    await page.evaluate(show => T.make('m', { modalMode: true, selectedDateToShow: new Date(...show) }), MEHR_1404);
    await page.waitForFunction(() => T.instance('m') && T.instance('m').getBsModalInstance());
    await page.evaluate(() => { const m = document.querySelector('.mds-bs-persian-datetime-picker-modal'); const s = T.once(m, 'shown.bs.modal'); T.instance('m').toggle(); return s; });
    await page.evaluate(() => { const m = document.querySelector('.mds-bs-persian-datetime-picker-modal'); const h = T.once(m, 'hidden.bs.modal'); T.instance('m').toggle(); return h; });
    expect(await page.evaluate(() => document.body.classList.contains('modal-open'))).toBe(false);
    expect(await errors(page)).toEqual([]);
  });
});
