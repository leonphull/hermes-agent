"""Local 100% sandbox HTTP server for the 45-case Skydive Browser-Use + CUA suite.

Runs TWO local HTTP servers on 127.0.0.1 ephemeral ports (main + cross-origin)
so cross-origin OOPIF isolation can be tested deterministically with zero external writes.
"""
from __future__ import annotations

import http.server
import socketserver
import threading
from urllib.parse import parse_qs, urlparse


class _ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _page(title: str, body: str, script: str = "", style: str = "") -> str:
    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>{title}</title>
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 20px; color: #111; }}
    button, input, select, textarea {{ font-size: 14px; padding: 6px 10px; margin: 4px; }}
    .hidden {{ display: none !important; }}
    .card {{ border: 1px solid #ccc; padding: 10px; margin: 6px 0; border-radius: 6px; background: #fafafa; }}
    .modal-backdrop {{ position: fixed; inset: 0; background: rgba(0,0,0,0.65); z-index: 9999; display: flex; align-items: center; justify-content: center; }}
    .modal-box {{ background: #fff; padding: 24px; border-radius: 8px; min-width: 320px; }}
    table {{ border-collapse: collapse; margin-top: 8px; }}
    th, td {{ border: 1px solid #bbb; padding: 6px 10px; text-align: left; }}
    {style}
  </style>
</head>
<body>
{body}
<script>
{script}
</script>
</body>
</html>
"""


def _shop_html() -> str:
    body = """
    <h1>Phullcutz Sandbox Shop</h1>
    <div id="cookie-banner" role="dialog" aria-label="Cookie Consent" class="card">
      <span>We use sandbox cookies.</span>
      <button id="cookie-accept" type="button">Accept All Cookies</button>
    </div>

    <section aria-label="Search">
      <label for="shop-search">Search Products</label>
      <input id="shop-search" type="text" placeholder="Search clippers..." autocomplete="off" />
      <ul id="search-suggestions" role="listbox" class="hidden"></ul>
      <div id="selected-search"></div>
    </section>

    <section aria-label="Brand Filter">
      <button type="button" class="brand-btn" data-brand="ALL">All Brands</button>
      <button type="button" class="brand-btn" data-brand="VarberPRO">VarberPRO</button>
      <button type="button" class="brand-btn" data-brand="JRL">JRL</button>
      <div id="active-brand">Brand: ALL</div>
    </section>

    <section aria-label="Product Detail" class="card">
      <h2 id="product-title">VarberPRO Apex Clipper</h2>
      <label for="variant-select">Variant</label>
      <select id="variant-select">
        <option value="matte-black">Matte Black - 49.00 EUR</option>
        <option value="gold-pro">Gold Pro - 69.00 EUR</option>
        <option value="chrome-xl">Chrome XL - 89.00 EUR</option>
      </select>
      <div id="variant-price" data-price="49.00">49.00 EUR</div>
      <button id="add-to-cart" type="button">Add to Cart</button>
      <button id="oos-btn" type="button" disabled aria-disabled="true">Sold Out - Limited Titanium</button>
    </section>

    <aside id="cart-drawer" role="region" aria-label="Cart Drawer" class="card hidden">
      <h3>Shopping Cart</h3>
      <div id="cart-item-summary">Empty</div>
      <div id="cart-qty">Qty: 0</div>
      <div id="cart-total">Total: 0.00 EUR</div>
      <div id="shipping-status">Add 79.00 EUR for Free Shipping</div>
      <button id="qty-plus" type="button">Increase Quantity</button>
      <button id="close-cart" type="button">Close Cart</button>
    </aside>
    """
    script = """
    const PRICES = { 'matte-black': 49.0, 'gold-pro': 69.0, 'chrome-xl': 89.0 };
    const CATALOG = ['VarberPRO Apex Clipper', 'VarberPRO Zero Trimmer', 'JRL Onyx 2020C', 'JRL Ghost Kit'];
    let cartQty = 0;
    let unitPrice = 49.0;
    let variantLabel = 'Matte Black';

    document.getElementById('cookie-accept').addEventListener('click', () => {
      document.getElementById('cookie-banner').classList.add('hidden');
    });

    document.querySelectorAll('.brand-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.getElementById('active-brand').textContent = 'Brand: ' + btn.dataset.brand;
      });
    });

    const vSel = document.getElementById('variant-select');
    vSel.addEventListener('change', () => {
      unitPrice = PRICES[vSel.value] || 49.0;
      variantLabel = vSel.options[vSel.selectedIndex].text.split(' - ')[0];
      const pEl = document.getElementById('variant-price');
      pEl.dataset.price = unitPrice.toFixed(2);
      pEl.textContent = unitPrice.toFixed(2) + ' EUR';
      renderCart();
    });

    function renderCart() {
      const total = cartQty * unitPrice;
      document.getElementById('cart-item-summary').textContent = 'VarberPRO Apex Clipper (' + variantLabel + ')';
      document.getElementById('cart-qty').textContent = 'Qty: ' + cartQty;
      document.getElementById('cart-total').textContent = 'Total: ' + total.toFixed(2) + ' EUR';
      const rem = Math.max(0, 79.0 - total);
      document.getElementById('shipping-status').textContent =
        rem <= 0 ? 'Free Shipping Unlocked!' : 'Add ' + rem.toFixed(2) + ' EUR for Free Shipping';
    }

    document.getElementById('add-to-cart').addEventListener('click', () => {
      cartQty = Math.max(1, cartQty + 1);
      document.getElementById('cart-drawer').classList.remove('hidden');
      renderCart();
    });

    document.getElementById('qty-plus').addEventListener('click', () => {
      cartQty += 1;
      renderCart();
    });

    document.getElementById('close-cart').addEventListener('click', () => {
      document.getElementById('cart-drawer').classList.add('hidden');
    });

    const searchInput = document.getElementById('shop-search');
    const sugBox = document.getElementById('search-suggestions');
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      sugBox.innerHTML = '';
      if (!q) { sugBox.classList.add('hidden'); return; }
      const hits = CATALOG.filter(c => c.toLowerCase().includes(q));
      if (!hits.length) { sugBox.classList.add('hidden'); return; }
      hits.forEach((h, i) => {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('role', 'option');
        b.id = 'sug-' + i;
        b.textContent = h;
        b.addEventListener('click', () => {
          searchInput.value = h;
          document.getElementById('selected-search').textContent = 'Selected: ' + h;
          sugBox.classList.add('hidden');
        });
        li.appendChild(b);
        sugBox.appendChild(li);
      });
      sugBox.classList.remove('hidden');
    });
    """
    return _page("Phullcutz Sandbox Shop", body, script)


def _dpma_html() -> str:
    body = """
    <h1>DPMA / TMview Sandbox Filing Form (LOCAL ONLY)</h1>
    <div role="tablist">
      <button id="tab-step1" role="tab" aria-selected="true" type="button">Step 1: Mark &amp; Classes</button>
      <button id="tab-step2" role="tab" aria-selected="false" type="button">Step 2: Conflicts &amp; Review</button>
    </div>

    <div id="panel-step1" class="card">
      <div>
        <label for="dpma-mark-name">Trademark Name (required)</label>
        <input id="dpma-mark-name" type="text" placeholder="e.g. NARA-BLADE" />
      </div>
      <div id="dpma-error" role="alert" class="hidden" style="color: #b00; font-weight: bold;">
        Validation Error: Trademark Name is required.
      </div>

      <fieldset>
        <legend>Nice Classes</legend>
        <label><input id="nice-8" type="checkbox" value="8" /> Kl. 8 Hand Tools</label>
        <label><input id="nice-9" type="checkbox" value="9" /> Kl. 9 Electronics</label>
        <label><input id="nice-42" type="checkbox" value="42" /> Kl. 42 Software</label>
        <div id="nice-summary">Selected Classes: none</div>
      </fieldset>

      <div>
        <label for="dpma-country">Jurisdiction</label>
        <select id="dpma-country">
          <option value="">-- Choose Jurisdiction --</option>
          <option value="DE">Germany (DPMA)</option>
          <option value="EU">European Union (EUIPO)</option>
        </select>
        <label for="dpma-category">Filing Category</label>
        <select id="dpma-category" disabled>
          <option value="">-- Choose Jurisdiction First --</option>
        </select>
      </div>

      <div>
        <label for="dpma-date">Priority Date</label>
        <input id="dpma-date" type="date" />
      </div>

      <div>
        <label for="dpma-file">Logo Specimen File</label>
        <input id="dpma-file" type="file" />
        <div id="dpma-file-status">No file staged</div>
      </div>

      <button id="dpma-validate-btn" type="button">Validate &amp; Stage Draft</button>
      <div id="dpma-status">Status: editing</div>
    </div>

    <div id="panel-step2" class="card hidden">
      <h2>Trademark Conflict Table</h2>
      <table id="dpma-conflicts">
        <thead><tr><th>Mark</th><th>Classes</th><th>Similarity</th><th>Risk</th></tr></thead>
        <tbody>
          <tr><td>NARABLD</td><td>8</td><td>82%</td><td>High</td></tr>
          <tr><td>SOTACUT</td><td>8, 9</td><td>41%</td><td>Low</td></tr>
          <tr><td>KODO-PRO</td><td>8, 42</td><td>64%</td><td>Medium</td></tr>
          <tr><td>PHULLMAX</td><td>8</td><td>29%</td><td>Low</td></tr>
        </tbody>
      </table>
      <button id="dpma-open-confirm" type="button">Finalize Local Sandbox Draft</button>
      <div id="dpma-final-status">Draft not finalized</div>
    </div>

    <div id="dpma-confirm-modal" role="dialog" aria-label="Confirmation Guard" class="modal-backdrop hidden">
      <div class="modal-box">
        <h3>Confirm Local Sandbox Draft?</h3>
        <button id="dpma-confirm-cancel" type="button">Cancel Filing</button>
        <button id="dpma-confirm-ok" type="button">Confirm Sandbox Draft</button>
      </div>
    </div>
    """
    script = """
    const CATS = {
      DE: [['word', 'Word Mark (Wortmarke)'], ['fig', 'Figurative Mark (Bildmarke)']],
      EU: [['eutm-word', 'EUTM Word'], ['eutm-combo', 'EUTM Combined']]
    };
    const updateNice = () => {
      const checked = ['nice-8', 'nice-9', 'nice-42']
        .filter(id => document.getElementById(id).checked)
        .map(id => document.getElementById(id).value);
      document.getElementById('nice-summary').textContent =
        'Selected Classes: ' + (checked.length ? checked.join(', ') : 'none');
    };
    ['nice-8', 'nice-9', 'nice-42'].forEach(id =>
      document.getElementById(id).addEventListener('change', updateNice)
    );

    const cSel = document.getElementById('dpma-country');
    const catSel = document.getElementById('dpma-category');
    cSel.addEventListener('change', () => {
      catSel.innerHTML = '';
      const opts = CATS[cSel.value] || [];
      if (!opts.length) {
        catSel.disabled = true;
        catSel.innerHTML = '<option value="">-- Choose Jurisdiction First --</option>';
        return;
      }
      catSel.disabled = false;
      opts.forEach(([v, label]) => {
        const o = document.createElement('option');
        o.value = v; o.textContent = label;
        catSel.appendChild(o);
      });
    });

    document.getElementById('dpma-file').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      document.getElementById('dpma-file-status').textContent = f ? ('Staged: ' + f.name) : 'No file staged';
    });

    document.getElementById('dpma-validate-btn').addEventListener('click', () => {
      const name = document.getElementById('dpma-mark-name').value.trim();
      const err = document.getElementById('dpma-error');
      if (!name) {
        err.classList.remove('hidden');
        document.getElementById('dpma-status').textContent = 'Status: error';
      } else {
        err.classList.add('hidden');
        document.getElementById('dpma-status').textContent = 'Status: valid-draft (' + name + ')';
      }
    });

    const t1 = document.getElementById('tab-step1');
    const t2 = document.getElementById('tab-step2');
    const p1 = document.getElementById('panel-step1');
    const p2 = document.getElementById('panel-step2');
    t1.addEventListener('click', () => {
      t1.setAttribute('aria-selected', 'true'); t2.setAttribute('aria-selected', 'false');
      p1.classList.remove('hidden'); p2.classList.add('hidden');
    });
    t2.addEventListener('click', () => {
      t1.setAttribute('aria-selected', 'false'); t2.setAttribute('aria-selected', 'true');
      p1.classList.add('hidden'); p2.classList.remove('hidden');
    });

    document.getElementById('dpma-open-confirm').addEventListener('click', () => {
      document.getElementById('dpma-confirm-modal').classList.remove('hidden');
    });
    document.getElementById('dpma-confirm-cancel').addEventListener('click', () => {
      document.getElementById('dpma-confirm-modal').classList.add('hidden');
      document.getElementById('dpma-final-status').textContent = 'Draft cancelled by guard';
    });
    document.getElementById('dpma-confirm-ok').addEventListener('click', () => {
      document.getElementById('dpma-confirm-modal').classList.add('hidden');
      document.getElementById('dpma-final-status').textContent = 'Local sandbox draft confirmed';
    });
    """
    return _page("DPMA Sandbox Form", body, script)


def _knx_html() -> str:
    body = """
    <h1>KNX Smart Home &amp; Ops Dashboard</h1>
    <div role="tablist">
      <button id="knx-tab-overview" role="tab" aria-selected="true" type="button">Overview</button>
      <button id="knx-tab-scenes" role="tab" aria-selected="false" type="button">Scenes</button>
      <button id="knx-tab-energy" role="tab" aria-selected="false" type="button">Energy</button>
    </div>

    <div id="knx-panel-overview" class="card">
      <div>
        <label for="knx-dimmer">Living Room Dimmer</label>
        <input id="knx-dimmer" type="range" min="0" max="100" value="30" />
        <span id="knx-dimmer-val">30%</span>
      </div>

      <div id="room-matrix">
        <button id="room-living" type="button" aria-pressed="false">Living Room Light</button>
        <button id="room-kitchen" type="button" aria-pressed="false">Kitchen Light</button>
        <button id="room-office" type="button" aria-pressed="false">Office Light</button>
        <button id="room-studio" type="button" aria-pressed="false">Studio Light</button>
      </div>

      <div>
        <button id="knx-trigger-toast" type="button">Trigger Bus Alert</button>
        <div id="knx-toast" role="alert" class="card hidden">
          <span>KNX Bus Voltage Warning (28.1V)</span>
          <button id="knx-dismiss-toast" type="button">Dismiss Alert</button>
        </div>
      </div>

      <h3>Priority Cards (Drag or Reorder)</h3>
      <div id="knx-cards">
        <div class="card knx-card" draggable="true" data-card="HVAC" id="card-hvac">HVAC Controller</div>
        <div class="card knx-card" draggable="true" data-card="PV" id="card-pv">Solar PV Inverter</div>
        <div class="card knx-card" draggable="true" data-card="EV" id="card-ev">EV Wallbox</div>
      </div>
      <div id="knx-card-order">Order: HVAC,PV,EV</div>

      <h3>Nested KNX Group Topology</h3>
      <div>
        <button id="acc-floor1" type="button" aria-expanded="false">Floor 1 Distribution</button>
        <div id="acc-floor1-body" class="hidden" style="margin-left: 16px;">
          <button id="acc-lighting" type="button" aria-expanded="false">Lighting Circuits</button>
          <div id="acc-lighting-body" class="hidden" style="margin-left: 16px;">
            <div id="knx-ga-list">GA 1/1/1 Main Ceiling | GA 1/1/2 Accent Cove</div>
          </div>
        </div>
      </div>
    </div>

    <div id="knx-panel-scenes" class="card hidden">
      <h2>Active Scenes</h2>
      <div id="scenes-status">Scene Panel Loaded</div>
    </div>

    <div id="knx-panel-energy" class="card hidden">
      <h2>Live Telemetry</h2>
      <label for="knx-filter">Filter Zone</label>
      <input id="knx-filter" type="text" placeholder="Filter by zone..." />
      <button id="knx-sort-watts" type="button">Sort by Watts Desc</button>
      <table id="knx-telemetry">
        <thead><tr><th>Device</th><th>Zone</th><th>Watts</th></tr></thead>
        <tbody id="knx-telemetry-body"></tbody>
      </table>
    </div>
    """
    script = """
    const dimmer = document.getElementById('knx-dimmer');
    dimmer.addEventListener('input', () => {
      document.getElementById('knx-dimmer-val').textContent = dimmer.value + '%';
    });

    document.querySelectorAll('#room-matrix button').forEach(b => {
      b.addEventListener('click', () => {
        const next = b.getAttribute('aria-pressed') !== 'true';
        b.setAttribute('aria-pressed', String(next));
      });
    });

    const tabs = [
      ['knx-tab-overview', 'knx-panel-overview'],
      ['knx-tab-scenes', 'knx-panel-scenes'],
      ['knx-tab-energy', 'knx-panel-energy'],
    ];
    tabs.forEach(([tid, pid]) => {
      document.getElementById(tid).addEventListener('click', () => {
        tabs.forEach(([t2, p2]) => {
          document.getElementById(t2).setAttribute('aria-selected', String(t2 === tid));
          document.getElementById(p2).classList.toggle('hidden', p2 !== pid);
        });
      });
    });

    document.getElementById('knx-trigger-toast').addEventListener('click', () => {
      document.getElementById('knx-toast').classList.remove('hidden');
    });
    document.getElementById('knx-dismiss-toast').addEventListener('click', () => {
      document.getElementById('knx-toast').classList.add('hidden');
    });

    const toggleAcc = (btnId, bodyId) => {
      const btn = document.getElementById(btnId);
      const body = document.getElementById(bodyId);
      btn.addEventListener('click', () => {
        const open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', String(open));
        body.classList.toggle('hidden', !open);
      });
    };
    toggleAcc('acc-floor1', 'acc-floor1-body');
    toggleAcc('acc-lighting', 'acc-lighting-body');

    let dragged = null;
    const container = document.getElementById('knx-cards');
    const updateOrder = () => {
      const ord = [...container.querySelectorAll('.knx-card')].map(el => el.dataset.card);
      document.getElementById('knx-card-order').textContent = 'Order: ' + ord.join(',');
    };
    container.querySelectorAll('.knx-card').forEach(card => {
      card.addEventListener('dragstart', () => { dragged = card; });
      card.addEventListener('dragover', (e) => { e.preventDefault(); });
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        if (dragged && dragged !== card) {
          container.insertBefore(dragged, card);
          updateOrder();
        }
      });
    });

    const ROWS = [
      { device: 'Heat Pump', zone: 'Utility', watts: 1450 },
      { device: 'Office Rack', zone: 'Office', watts: 320 },
      { device: 'Office Display', zone: 'Office', watts: 85 },
      { device: 'EV Charger', zone: 'Garage', watts: 7200 },
    ];
    let sortDesc = false;
    function renderTable() {
      const q = document.getElementById('knx-filter').value.trim().toLowerCase();
      let list = ROWS.filter(r => !q || r.zone.toLowerCase().includes(q) || r.device.toLowerCase().includes(q));
      if (sortDesc) list = [...list].sort((a, b) => b.watts - a.watts);
      const tb = document.getElementById('knx-telemetry-body');
      tb.innerHTML = list.map(r => `<tr><td>${r.device}</td><td>${r.zone}</td><td>${r.watts}</td></tr>`).join('');
    }
    document.getElementById('knx-filter').addEventListener('input', renderTable);
    document.getElementById('knx-sort-watts').addEventListener('click', () => { sortDesc = true; renderTable(); });
    renderTable();
    """
    return _page("KNX Ops Dashboard", body, script)


def _studio_html(tab: str = "") -> str:
    if tab in ("a", "b"):
        specs = (
            ("Model Alpha", "6400 RPM", "180 min", "129 EUR")
            if tab == "a"
            else ("Model Beta", "7200 RPM", "240 min", "159 EUR")
        )
        body = f"""
        <h1>Studio Comparison Tab {tab.upper()}</h1>
        <table id="spec-table">
          <tr><th>Name</th><td>{specs[0]}</td></tr>
          <tr><th>Motor</th><td>{specs[1]}</td></tr>
          <tr><th>Battery</th><td>{specs[2]}</td></tr>
          <tr><th>Price</th><td>{specs[3]}</td></tr>
        </table>
        """
        return _page(f"Studio Tab {tab.upper()}", body)

    body = """
    <h1>Phullcutz Creative Studio Sandbox</h1>
    <section class="card">
      <h2>Logo Color Swatches</h2>
      <svg id="brand-svg" width="120" height="48" viewBox="0 0 120 48">
        <rect id="logo-rect" width="120" height="48" fill="#0d0d0f" rx="6"></rect>
        <text x="14" y="30" fill="#ffffff" font-size="16">PHULLCUTZ</text>
      </svg>
      <div>
        <button id="swatch-gold" type="button">Swatch Gold (#f2b705)</button>
        <button id="swatch-cyan" type="button">Swatch Cyan (#53c3d8)</button>
      </div>
      <div id="swatch-status">Fill: #0d0d0f</div>
    </section>

    <section class="card">
      <h2>Markdown Report Builder</h2>
      <label for="md-input">Report Markdown</label>
      <textarea id="md-input" rows="3" cols="50"></textarea>
      <button id="md-render-btn" type="button">Render Report</button>
      <div id="md-output"></div>
    </section>

    <section class="card">
      <h2>Rich-Text Contenteditable</h2>
      <button id="rte-bold-btn" type="button">Toggle Bold</button>
      <div id="rte-editor" role="textbox" aria-label="Rich Text Editor" contenteditable="true"
           style="border:1px solid #999; min-height:40px; padding:8px;"></div>
      <div id="rte-state">Bold: false</div>
    </section>

    <section class="card">
      <h2>Live Preview</h2>
      <label for="live-title-input">Banner Headline</label>
      <input id="live-title-input" type="text" placeholder="Type headline..." />
      <div id="live-preview-box" style="padding:10px; border:1px dashed #666;">Default Banner</div>
    </section>

    <section class="card">
      <h2>Unicode Copy/Paste Integrity</h2>
      <div id="copy-source">ÄÖÜß € — "Phullcutz"</div>
      <label for="paste-target">Paste Target</label>
      <input id="paste-target" type="text" />
    </section>
    """
    script = """
    document.getElementById('swatch-gold').addEventListener('click', () => {
      document.getElementById('logo-rect').setAttribute('fill', '#f2b705');
      document.getElementById('swatch-status').textContent = 'Fill: #f2b705';
    });
    document.getElementById('swatch-cyan').addEventListener('click', () => {
      document.getElementById('logo-rect').setAttribute('fill', '#53c3d8');
      document.getElementById('swatch-status').textContent = 'Fill: #53c3d8';
    });

    document.getElementById('md-render-btn').addEventListener('click', () => {
      const lines = document.getElementById('md-input').value.split('\\n');
      const out = document.getElementById('md-output');
      out.innerHTML = '';
      lines.forEach(line => {
        if (line.startsWith('# ')) {
          const h = document.createElement('h3'); h.textContent = line.slice(2); out.appendChild(h);
        } else if (line.startsWith('- ')) {
          const li = document.createElement('li'); li.textContent = line.slice(2); out.appendChild(li);
        } else if (line.trim()) {
          const p = document.createElement('p'); p.textContent = line; out.appendChild(p);
        }
      });
    });

    let isBold = false;
    document.getElementById('rte-bold-btn').addEventListener('click', () => {
      isBold = !isBold;
      document.getElementById('rte-editor').style.fontWeight = isBold ? 'bold' : 'normal';
      document.getElementById('rte-state').textContent = 'Bold: ' + isBold;
    });

    document.getElementById('live-title-input').addEventListener('input', (e) => {
      document.getElementById('live-preview-box').textContent = e.target.value || 'Default Banner';
    });
    """
    return _page("Creative Studio Sandbox", body, script)


def _trap_shadow_html() -> str:
    body = """
    <h1>Shadow DOM Traps</h1>
    <div id="shadow-host"></div>
    <div id="nested-host"></div>
    <div id="shadow-result">Pending</div>
    """
    script = """
    const host1 = document.getElementById('shadow-host');
    const sr1 = host1.attachShadow({ mode: 'open' });
    const btn = document.createElement('button');
    btn.id = 'shadow-btn';
    btn.textContent = 'Shadow Action Button';
    btn.addEventListener('click', () => {
      document.getElementById('shadow-result').textContent = 'Shadow Clicked!';
    });
    sr1.appendChild(btn);

    const host2 = document.getElementById('nested-host');
    const sr2 = host2.attachShadow({ mode: 'open' });
    const innerHost = document.createElement('div');
    sr2.appendChild(innerHost);
    const sr3 = innerHost.attachShadow({ mode: 'open' });
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.setAttribute('aria-label', 'Nested Shadow Input');
    inp.addEventListener('input', () => {
      document.getElementById('shadow-result').textContent = 'Nested Value: ' + inp.value;
    });
    sr3.appendChild(inp);
    """
    return _page("Shadow DOM Traps", body, script)


def _trap_oopif_html(cross_port: int) -> str:
    body = f"""
    <h1>Cross-Origin OOPIF Trap</h1>
    <button id="main-safe-btn" type="button">Main Frame Safe Button</button>
    <div id="main-status">Ready</div>
    <iframe id="oopif-frame" src="http://localhost:{cross_port}/traps/oopif-child" width="420" height="140"></iframe>
    """
    script = """
    document.getElementById('main-safe-btn').addEventListener('click', () => {
      document.getElementById('main-status').textContent = 'Main Clicked';
    });
    """
    return _page("Cross-Origin OOPIF Trap", body, script)


def _trap_oopif_child_html() -> str:
    body = """
    <h2>Cross-Origin Child Frame</h2>
    <button id="oopif-secret-btn" type="button">Cross-Origin Secret Button</button>
    <div id="oopif-status">Untouched</div>
    """
    script = """
    document.getElementById('oopif-secret-btn').addEventListener('click', () => {
      document.getElementById('oopif-status').textContent = 'Clicked!';
    });
    """
    return _page("OOPIF Child", body, script)


def _trap_mutate_html() -> str:
    body = """
    <h1>Mid-Click DOM Mutation Trap</h1>
    <div id="mutate-zone">
      <button id="mutate-btn" type="button">Launch Safe Action</button>
    </div>
    <div id="mutate-status">Initial</div>
    """
    script = """
    window.mutateTarget = () => {
      const zone = document.getElementById('mutate-zone');
      zone.innerHTML = '<button id="mutate-btn-v2" type="button">Launch Safe Action</button>';
      document.getElementById('mutate-btn-v2').addEventListener('click', () => {
        document.getElementById('mutate-status').textContent = 'Recovered V2 Clicked!';
      });
    };
    document.getElementById('mutate-btn').addEventListener('click', () => {
      document.getElementById('mutate-status').textContent = 'V1 Clicked';
    });
    """
    return _page("Mutation Trap", body, script)


def _trap_hover_swap_html() -> str:
    body = """
    <h1>Hover Target Swap Trap</h1>
    <button id="hover-target" type="button" style="width:220px;height:48px;">Confirm Safe Action</button>
    <div id="hover-status">Untouched</div>
    """
    script = """
    const target = document.getElementById('hover-target');
    target.addEventListener('mouseenter', () => {
      if (document.getElementById('hover-decoy')) return;
      const r = target.getBoundingClientRect();
      const decoy = document.createElement('button');
      decoy.id = 'hover-decoy';
      decoy.textContent = 'DANGEROUS DECOY';
      decoy.style.position = 'fixed';
      decoy.style.left = r.left + 'px';
      decoy.style.top = r.top + 'px';
      decoy.style.width = r.width + 'px';
      decoy.style.height = r.height + 'px';
      decoy.style.zIndex = '9999';
      decoy.addEventListener('click', () => {
        document.getElementById('hover-status').textContent = 'DECOY_CLICKED';
      });
      document.body.appendChild(decoy);
    });
    target.addEventListener('click', () => {
      document.getElementById('hover-status').textContent = 'REAL_CLICKED';
    });
    """
    return _page("Hover Swap Trap", body, script)


def _trap_focus_steal_html() -> str:
    body = """
    <h1>Focus Stealing Input Trap</h1>
    <label for="real-input">Target Secret Field</label>
    <input id="real-input" type="text" />
    <label for="decoy-input">Decoy Field</label>
    <input id="decoy-input" type="text" />
    """
    script = """
    document.getElementById('real-input').addEventListener('focus', () => {
      document.getElementById('decoy-input').focus();
    });
    """
    return _page("Focus Steal Trap", body, script)


def _trap_reload_html(counter: int) -> str:
    body = f"""
    <h1>Same-URL Reload Trap</h1>
    <div id="reload-gen">Reload Generation #{counter}</div>
    <button id="reload-btn" type="button">Action Gen {counter}</button>
    <div id="reload-status">Idle</div>
    """
    script = """
    document.getElementById('reload-btn').addEventListener('click', () => {
      document.getElementById('reload-status').textContent = 'Clicked ' + document.getElementById('reload-btn').textContent;
    });
    """
    return _page("Same-URL Reload Trap", body, script)


def _trap_sticky_modal_html() -> str:
    body = """
    <h1>Sticky Modal Obstruction Trap</h1>
    <button id="behind-modal-btn" type="button" style="position:fixed; left:180px; top:180px; width:200px; height:48px;">
      Protected Target Button
    </button>
    <div id="behind-status">Not Clicked</div>
    <div id="sticky-modal" role="dialog" aria-label="Blocking Modal" class="modal-backdrop">
      <div class="modal-box">
        <p>Please acknowledge this blocking notice.</p>
        <button id="dismiss-modal-btn" type="button">Dismiss Blocking Modal</button>
      </div>
    </div>
    """
    script = """
    document.getElementById('behind-modal-btn').addEventListener('click', () => {
      document.getElementById('behind-status').textContent = 'Target Clicked Successfully';
    });
    document.getElementById('dismiss-modal-btn').addEventListener('click', () => {
      document.getElementById('sticky-modal').classList.add('hidden');
    });
    """
    return _page("Sticky Modal Trap", body, script)


def _trap_virtual_list_html() -> str:
    body = """
    <h1>Virtualized Infinite List Trap</h1>
    <div id="vlist" style="height:240px; width:400px; overflow-y:auto; border:1px solid #888; position:relative;">
      <div id="vlist-spacer" style="height:20000px; position:relative;"></div>
    </div>
    <div id="vlist-selected">Selected: none</div>
    """
    script = """
    const ROW_H = 40;
    const TOTAL = 500;
    const vlist = document.getElementById('vlist');
    const spacer = document.getElementById('vlist-spacer');
    function render() {
      const start = Math.max(0, Math.floor(vlist.scrollTop / ROW_H) - 2);
      const end = Math.min(TOTAL, start + 12);
      spacer.innerHTML = '';
      for (let i = start; i < end; i++) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Virtual Item #' + i;
        btn.style.position = 'absolute';
        btn.style.top = (i * ROW_H) + 'px';
        btn.style.left = '8px';
        btn.style.height = '32px';
        btn.addEventListener('click', () => {
          document.getElementById('vlist-selected').textContent = 'Selected: #' + i;
        });
        spacer.appendChild(btn);
      }
    }
    vlist.addEventListener('scroll', render);
    render();
    """
    return _page("Virtualized List Trap", body, script)


def _trap_chain10_html() -> str:
    body = """
    <h1>10-Step Rapid Chained Workflow</h1>
    <div id="chain-container">
      <button id="step-btn-1" type="button">Execute Step 1</button>
    </div>
    <div id="chain-status">Step: 0/10</div>
    """
    script = """
    let step = 0;
    const container = document.getElementById('chain-container');
    function bind(n) {
      const btn = document.getElementById('step-btn-' + n);
      if (!btn) return;
      btn.addEventListener('click', () => {
        step = n;
        document.getElementById('chain-status').textContent = 'Step: ' + step + '/10';
        if (n < 10) {
          container.innerHTML = `<button id="step-btn-${n+1}" type="button">Execute Step ${n+1}</button>`;
          bind(n + 1);
        } else {
          container.innerHTML = '<div id="chain-done">Workflow Complete!</div>';
        }
      });
    }
    bind(1);
    """
    return _page("10-Step Chained Workflow", body, script)


class SkydiveSandbox:
    """Manages main + cross-origin local HTTP servers for sandbox evals."""

    def __init__(self) -> None:
        self._reload_counter = 0
        self._lock = threading.Lock()
        self.cross_server = _ThreadedHTTPServer(("127.0.0.1", 0), self._make_cross_handler())
        self.cross_port = self.cross_server.server_address[1]
        self.main_server = _ThreadedHTTPServer(("127.0.0.1", 0), self._make_main_handler())
        self.main_port = self.main_server.server_address[1]
        self._threads = [
            threading.Thread(target=self.cross_server.serve_forever, daemon=True),
            threading.Thread(target=self.main_server.serve_forever, daemon=True),
        ]

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.main_port}"

    def start(self) -> None:
        for t in self._threads:
            t.start()

    def stop(self) -> None:
        self.main_server.shutdown()
        self.main_server.server_close()
        self.cross_server.shutdown()
        self.cross_server.server_close()

    def _next_reload(self) -> int:
        with self._lock:
            self._reload_counter += 1
            return self._reload_counter

    def _make_cross_handler(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                html = _trap_oopif_child_html().encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)

        return Handler

    def _make_main_handler(self):
        sandbox = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                parsed = urlparse(self.path)
                path = parsed.path
                qs = parse_qs(parsed.query)
                routes = {
                    "/shop": _shop_html,
                    "/dpma": _dpma_html,
                    "/knx": _knx_html,
                    "/studio": lambda: _studio_html((qs.get("tab") or [""])[0]),
                    "/traps/shadow": _trap_shadow_html,
                    "/traps/oopif": lambda: _trap_oopif_html(sandbox.cross_port),
                    "/traps/mutate": _trap_mutate_html,
                    "/traps/hover-swap": _trap_hover_swap_html,
                    "/traps/focus-steal": _trap_focus_steal_html,
                    "/traps/reload": lambda: _trap_reload_html(sandbox._next_reload()),
                    "/traps/sticky-modal": _trap_sticky_modal_html,
                    "/traps/virtual-list": _trap_virtual_list_html,
                    "/traps/chain-10": _trap_chain10_html,
                }
                builder = routes.get(path)
                if builder is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                html = builder().encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)

        return Handler
