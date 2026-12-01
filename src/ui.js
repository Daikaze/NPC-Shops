import {MODULE_ID, formatCoins, formatPriceCoins, walletCoins, priceCoinsForEntry, PRICE_DENOMINATIONS, emptyShop, hasOwnership, itemPriceCp, moneyTotal, shopData, stockCopy, SALEABLE_TYPES} from "./core.js";
import {coinEditor,readCoinEditor} from "./coin-inputs.js";
import {groupItems} from "./categories.js";
import {isNpcActor} from "./merchant-types.js";
import {captureWindowState,restoreWindowState} from "./window-state.js";
import {clampShopFrame,shopSizeLayout,resizeShopFrame,compactShopFrame} from './layout.js';
import {renderMerchantView} from "./merchant-view.js";
import {cartEntries,cartLines,adjustCart,canCheckout,buyStockLimit} from "./merchant-cart.js";
import {collectStockEdits,applyStockEdits,setBuyPrice,setUnlimitedForAll} from "./manage-stock.js";
import {initMerchantTables,tableFieldChange,tableAction} from "./merchant-tables-ui.js";
import {confirmShopDialog} from "./shop-dialog.js";
import {createNativeFrame, supportsNativeWindows} from "./native-window.js";
import {shopDragPayload,dragPayloadFromEvent,openShopItemSheet} from "./shop-item-interaction.js";

const windows = new Map();
let directoryNative = null;
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const button = (action, label, extra = "") => `<button type="button" data-action="${action}" ${extra}>${label}</button>`;
const notify = (text, error = false) => (error ? ui.notifications.error(text) : ui.notifications.info(text));
/** Match item names regardless of case; surrounding spaces in the query are ignored. */
export function matchesItemSearch(name, query) {
  const needle = String(query ?? "").trim().toLocaleLowerCase();
  return !needle || String(name ?? "").toLocaleLowerCase().includes(needle);
}
/** Clear this merchant's ledger only, leaving stock, prices and chat messages untouched. */
export async function clearMerchantHistory(actor, confirmAction = globalThis.confirm) {
  if (!globalThis.game?.user?.isGM) throw new Error('Only a GM can clear transaction history');
  if (!actor?.update || !actor?.getFlag) throw new Error('Merchant is unavailable');
  const current = shopData(actor);
  const count = current.ledger.length;
  if (!count) return {cleared: 0, cancelled: false};
  if (typeof confirmAction !== 'function') throw new Error('Confirmation dialog is unavailable');
  const approved = await confirmAction(`NPC Shops — ${actor.name}\n\nDelete ${count} transaction history entries for this shop?\n\nItems, prices, money, stock, and chat messages will not be changed.\nThis action cannot be undone.`);
  if (!approved) return {cleared: 0, cancelled: true};
  // Update just this nested field, not the entire shop object.
  await actor.update({[`flags.${MODULE_ID}.shop.ledger`]: []});
  if (shopData(actor).ledger.length) throw new Error('History was not cleared; please try again');
  return {cleared: count, cancelled: false};
}


export class ShopWindow {
  constructor(merchant, submit, info) {
    this.actorId = merchant?.actorId ?? merchant?.id;
    this.name = merchant?.name ?? "Merchant";
    this.img = merchant?.img ?? "icons/svg/mystery-man.svg";
    this.submit = submit;
    this.info = info;
    this.mode = "buy";
    this.element = null;
    this.nativeApp = null;
    this.unifiedInterface = true; // Both versions use the latest shop contents.
    this.busy = false;
    this.loading = false;
    this.buyerId = null;
    this.remoteShop = null;
    this.categoryState = new Map();
    this.windowState = new Map();
    this.renderedMode = null;
    this.localShop = null;
    this.cart = {buy:new Map(),sell:new Map()};
    this.categoryFilter = {buy:'all',sell:'all'};
    this.settingsPage = 'stock';
    this.buybackDraft = null;
    this.minimized = false;
    this.restoredFrame = null;
    this.miniFrameAnchor = null;

    initMerchantTables(this);
    this.searchQueries = {buy: "", sell: "", manage: ""};
  }
  get actor() { return game.actors.get(this.actorId); }
  get shop() { return this.gm ? (this.localShop ?? shopData(this.actor)) : (this.remoteShop ?? emptyShop()); }
  get gm() { return game.user.isGM; }
  get eligibleBuyers() {
    return game.actors.contents.filter(a => hasOwnership(a, game.user) && a.id !== this.actorId && a.system?.currency && ["character", "npc"].includes(a.type));
  }
  get giftRecipients() {return game.actors.contents.filter(a=>a.type==='character' && a.id!==this.actorId && game.users.some(u=>!u.isGM && a.testUserPermission?.(u,'OWNER')));}
  get buyer() { return this.eligibleBuyers.find(a => a.id === this.buyerId) ?? this.eligibleBuyers[0]; }
  open() {
    // V14: use Foundry's real ApplicationV2 frame, native title bar,
    // double-click minimization, resizing and window stacking.
    if (supportsNativeWindows()) {
      if (this.nativeApp) {
        this.nativeApp.bringToFront?.();
        if (this.element) this.render();
        return;
      }
      const frame = createNativeFrame({
        id: `npc-shops-merchant-${this.actorId}`,
        title: `NPC Shops · ${this.name}`,
        width: 1030, height: 740,
        onClose: () => {
          if (this.nativeApp !== frame) return;
          this.element = null;
          this.nativeApp = null;
          windows.delete(this.actorId);
        }
      });
      this.nativeApp = frame;
      void frame.render(true).then(() => {
        if (this.nativeApp !== frame) return;
        const root = frame.element?.querySelector?.(".npc-shops-window");
        if (!root) throw new Error("Native NPC Shops content was not rendered");
        this.element = root;
        this.bindEvents(root);
        this.render();
        if (!this.gm) void this.load();
      }).catch(error => {
        this.nativeApp = null;
        this.element = null;
        windows.delete(this.actorId);
        notify(`NPC Shops: ${error.message}`, true);
      });
      return;
    }
    const firstOpen = !this.element;
    if (!this.element) {
      const el = document.createElement("section");
      el.className = "npc-shops-window ns-modern-v11";
      el.setAttribute("role", "dialog");
      el.setAttribute("aria-label", "NPC Shops");
      document.body.appendChild(el);
      this.element = el;
      this.bindEvents(el);
      this.makeDraggable(el);
      this.makeResizable(el);
    }
    this.element.style.display = "flex";
    // Keep the shop within Foundry's ordinary window stack. The former 10000+
    // layer trapped every Actor and Item sheet behind the storefront.
    this.element.style.zIndex = '60';
    this.element.classList?.toggle?.('ns-is-minimized',this.minimized);
    this.render();
    if (firstOpen && this.element?.getBoundingClientRect) {
      const bounds = this.element.getBoundingClientRect();
      const vw = window.innerWidth, vh = window.innerHeight;
      this.applyShopFrame({width:bounds.width,height:bounds.height,left:(vw-bounds.width)/2,top:(vh-bounds.height)/2});
    }
    if (!this.gm) this.load();
  }
  async load() {
    if (this.gm || this.loading) return;
    this.loading = true;
    this.render();
    try {
      const result = await this.info(this.actorId);
      if (!result.ok) throw new Error(result.message ?? "Unable to open shop");
      this.remoteShop = result.shop;
      this.name = result.name ?? this.name;
      this.img = result.img ?? this.img;
    } catch (err) { notify(`NPC Shops: ${err.message}`, true); }
    finally { this.loading = false; this.render(); }
  }
  close() {
    this.cleanupResize?.();
    const native = this.nativeApp;
    this.nativeApp = null;
    if (!native) this.element?.remove();
    this.element = null;
    windows.delete(this.actorId);
    if (native) void native.close().catch(error => console.error("NPC Shops | close",error));
  }
  confirm(message,{title="Confirm action",confirmLabel="Confirm",danger=false}={}) {
    return confirmShopDialog(this.element,{title,message,confirmLabel,danger});
  }
  toggleMinimize(){
    if (!this.element) return;
    const el=this.element;
    const rect=el.getBoundingClientRect?.() ?? {
      left: Number(el.style?.left?.replace?.('px','') ?? el.offsetLeft ?? 8),
      top: Number(el.style?.top?.replace?.('px','') ?? el.offsetTop ?? 8),
      width: Number(el.style?.width?.replace?.('px','') ?? el.offsetWidth ?? 900),
      height: Number(el.style?.height?.replace?.('px','') ?? el.offsetHeight ?? 700)
    };
    if (!this.minimized) {
      // Save the full dimensions BEFORE collapsing: CSS is not a reliable
      // restoration source when other module themes force !important widths.
      this.restoredFrame={left:rect.left,top:rect.top,width:rect.width,height:rect.height};
      this.minimized=true;
      el.classList?.toggle?.('ns-is-minimized',true);
      this.render();
      this.applyCompactShopFrame(this.restoredFrame);
      this.miniFrameAnchor=el.getBoundingClientRect?.() ?? compactShopFrame(this.restoredFrame,globalThis.window?.innerWidth??1280,globalThis.window?.innerHeight??800);
    } else {
      // Moving the title bar while minimized also moves the restored sheet.
      const original=this.restoredFrame??{left:rect.left,top:rect.top,width:900,height:700};
      const dx=this.miniFrameAnchor ? rect.left-this.miniFrameAnchor.left : 0;
      const dy=this.miniFrameAnchor ? rect.top-this.miniFrameAnchor.top : 0;
      this.minimized=false;
      el.classList?.toggle?.('ns-is-minimized',false);
      this.render();
      this.applyShopFrame({...original,left:original.left+dx,top:original.top+dy});
      this.restoredFrame=null;
      this.miniFrameAnchor=null;
    }
  }
  /** Remove only sale stock, preserving merchant settings, RollTables and ledger. */
  async clearAllStock(){
    if(!this.gm || !isNpcActor(this.actor) || this.mode!=='manage' || this.settingsPage!=='stock')
      throw new Error('Only a GM can clear NPC shop stock');
    const count=this.shop.stock?.length??0;
    if(!count)return false;
    const approved=await this.confirm(
      `Remove all ${count} item types from "${this.actor.name}"?\n\nOnly the shop inventory will be cleared. The merchant, Rollable Tables, buyback percentage, and transaction history will remain. This cannot be undone.`,
      {title:'Clear All Merchant Stock',confirmLabel:'Clear All',danger:true}
    );
    if(!approved)return false;
    this.busy=true;
    try {
      await this.saveShop({...this.shop,stock:[]});
      notify(`NPC Shops: Cleared ${count} item types from ${this.actor.name}.`);
      return true;
    } finally {this.busy=false;}
  }
  refresh() { if (this.element) this.render(); }
  applyCompactShopFrame(frame) {
    if (!this.element) return;
    const next=compactShopFrame(frame,globalThis.window?.innerWidth??1280,globalThis.window?.innerHeight??800);
    if (!this.element.style) this.element.style={};
    for(const name of ['left','top','width','height']){
      if (typeof this.element.style.setProperty==='function')this.element.style.setProperty(name,`${next[name]}px`,'important');
      else this.element.style[name]=`${next[name]}px`;
    }
    this.element.style.transform='none';
  }
  applyShopFrame(frame) {
    if (!this.element) return;
    const next = clampShopFrame(frame, globalThis.window?.innerWidth??1280, globalThis.window?.innerHeight??800);
    // Explicit important inline dimensions override all historical theme rules.
    if (!this.element.style) this.element.style={};
    for(const name of ['left','top','width','height']){
      if (typeof this.element.style.setProperty==='function')this.element.style.setProperty(name,`${next[name]}px`,'important');
      else this.element.style[name]=`${next[name]}px`;
    }
    this.element.style.transform = 'none';
    const layout = shopSizeLayout(next.width);
    this.element.classList?.toggle?.('ns-shop-medium', layout === 'medium');
    this.element.classList?.toggle?.('ns-shop-compact', layout === 'compact');
  }
  /**
   * Side handles work with actual document pointer movements, rather than an
   * event listener on the shop itself: moving outside the shop doesn't cancel
   * the drag. This also avoids interference from Foundry canvas controls.
   */
  makeResizable(el) {
    let resizing=null;
    const drag = event => {
      if (!resizing || (event.pointerId !== undefined && event.pointerId !== resizing.id)) return;
      event.preventDefault();
      event.stopPropagation();
      const next=resizeShopFrame(resizing.bounds,
        event.clientX-resizing.x,event.clientY-resizing.y,resizing.edge,
        window.innerWidth,window.innerHeight);
      this.applyShopFrame(next);
    };
    const stop = event => {
      if (!resizing || (event.pointerId !== undefined && event.pointerId !== resizing.id)) return;
      document.removeEventListener('pointermove',drag,true);
      document.removeEventListener('pointerup',stop,true);
      document.removeEventListener('pointercancel',stop,true);
      resizing=null;
    };
    el.addEventListener('pointerdown', event => {
      const grip=event.target?.closest?.('[data-ns-resize]');
      if(!grip || !el.contains(grip) || event.button!==0 || this.minimized) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      resizing={
        id:event.pointerId,edge:grip.dataset.nsResize,
        x:event.clientX,y:event.clientY,bounds:el.getBoundingClientRect()
      };
      document.addEventListener('pointermove',drag,true);
      document.addEventListener('pointerup',stop,true);
      document.addEventListener('pointercancel',stop,true);
    },true);
    this.cleanupResize=()=>{if(resizing)stop({pointerId:resizing.id});};
  }
  makeDraggable(el) {
    let origin;
    el.addEventListener("pointerdown", e => {
      if (!e.target.closest?.(".ns-header,.ns-mp-top") ||
          e.target.closest?.("button,a,input,select,textarea")) return;
      origin={id:e.pointerId,x:e.clientX,y:e.clientY,left:el.offsetLeft,top:el.offsetTop,dragging:false};
      // Do not capture an ordinary click: in v11 and v14 pointer capture
      // retargeted subsequent clicks to the window, hiding the dblclick header.
    });
    el.addEventListener("pointermove", e => {
      if (!origin || (e.pointerId!==undefined && e.pointerId!==origin.id))return;
      const dx=e.clientX-origin.x,dy=e.clientY-origin.y;
      if(!origin.dragging && Math.hypot(dx,dy)<5)return;
      if(!origin.dragging){
        origin.dragging=true;
        try{el.setPointerCapture?.(origin.id);}catch(_){}
      }
      const viewport=globalThis.window;
      el.style.left=`${Math.max(0,Math.min((viewport?.innerWidth??1200)-120,origin.left+dx))}px`;
      el.style.top=`${Math.max(0,Math.min((viewport?.innerHeight??800)-80,origin.top+dy))}px`;
      el.style.transform="none";
    });
    const stop=e=>{
      if(!origin)return;
      if(origin.dragging){
        try{el.releasePointerCapture?.(origin.id);}catch(_){}
      }
      origin=null;
    };
    el.addEventListener("pointerup",stop);
    el.addEventListener("pointercancel",stop);
  }
  render() {
    if (!this.element) return;
    const shop = this.shop;
    const buyers = this.eligibleBuyers;
    if (!buyers.some(a => a.id === this.buyerId)) this.buyerId = buyers[0]?.id ?? null;
    const buyer = this.buyer;
    const actor = this.actor;
    const label = this.gm ? actor?.name ?? this.name : this.name;
    const avatar = this.gm ? actor?.img ?? this.img : this.img;
    captureWindowState(this.element, this.renderedMode, this.windowState);
    // Preserve accordion state across purchases, updates and tab changes.
    for (const section of this.element.querySelectorAll?.(".ns-category[data-category]") ?? []) {
      this.categoryState.set(`${section.dataset.view}:${section.dataset.category}`, section.open);
    }
    this.element.innerHTML = shop.enabled
      ? renderMerchantView(this,shop,buyer,label,avatar)
      : `<header class="ns-mp-top" title="Double-click to minimize or restore"><span>${esc(label)}</span><div class="ns-mp-window-actions">${button('close','×','class="ns-close" aria-label="Close"')}</div></header>
        <div class="ns-mp-hero"><img src="${esc(avatar)}" class="ns-mp-avatar" alt=""/>
          <div class="ns-mp-intro"><h2>${esc(label)}</h2><p>No merchant shop has been configured.</p></div></div>
        <div class="ns-mp-init">${this.gm && isNpcActor(actor)
          ? button('enable','Make Merchant')
          : 'Only NPC actors may be made merchants.'}</div>`;
    if (this.nativeApp) {
      this.element.querySelector?.(".ns-mp-top")?.remove();
      // Foundry v14 themes may define color directly on numeric input controls.
      // Set the final paint properties on the actual coin fields, not just
      // inherited CSS variables; this also survives rebuilding the storefront.
      for (const input of this.element.querySelectorAll('input[data-coin-field][data-coin]')) {
        input.style.setProperty("--input-text-color", "#ffffff", "important");
        input.style.setProperty("--color-text-primary", "#ffffff", "important");
        input.style.setProperty("color", "#ffffff", "important");
        input.style.setProperty("-webkit-text-fill-color", "#ffffff", "important");
        input.style.setProperty("caret-color", "#ffffff", "important");
        input.style.setProperty("background-color", "#202126", "important");
        input.style.setProperty("opacity", "1", "important");
        input.style.setProperty("font-size", "13px", "important");
        input.style.setProperty("font-weight", "700", "important");
      }
    }
    this.element.classList?.toggle?.('ns-is-minimized',this.minimized);
    // Legacy V11 uses its custom resize handles. V14 uses Foundry native resize.
    if (!this.nativeApp) this.element.insertAdjacentHTML?.('beforeend', '<div class="ns-shop-resize-edge ns-shop-resize-right" data-ns-resize="right" title="Drag left or right to resize width" aria-label="Resize shop width"></div><div class="ns-shop-resize-edge ns-shop-resize-left" data-ns-resize="left" title="Drag left or right to resize width" aria-label="Resize shop width"></div><div class="ns-shop-resize-edge ns-shop-resize-bottom" data-ns-resize="bottom" title="Drag up or down to resize height" aria-label="Resize shop height"></div><div class="ns-shop-resize-handle" data-ns-resize="bottom-right" title="Drag to resize width and height" aria-label="Resize shop"></div>');
    this.renderedMode = this.mode;
    restoreWindowState(this.element, this.renderedMode, this.windowState);
    this.applySearchFilter();
  }
  /** Search stays mounted while filtering so unsaved Manage edits and quantities are preserved. */
  renderSearchInput() {
    return `<label class="ns-search"><i class="fas fa-search" aria-hidden="true"></i><input type="search" data-field="item-search" aria-label="Search items" placeholder="Search items..." autocomplete="off" spellcheck="false" value="${esc(this.searchQueries[this.mode] ?? "")}"/></label>`;
  }
  applySearchFilter() {
    if (!this.element?.querySelectorAll) return;
    const query = String(this.searchQueries[this.mode] ?? "").trim();
    const chosen = this.mode === "manage" ? "all" : (this.categoryFilter[this.mode] ?? "all");
    const categories = this.element.querySelectorAll(".ns-items .ns-category");
    let found = false;
    for (const category of categories) {
      const allowed = !!query || chosen === "all" || category.dataset?.category === chosen;
      let visibleCount = 0;
      for (const row of category.querySelectorAll(".ns-item")) {
        const name = row.dataset?.searchName ?? row.querySelector(".ns-itemtext strong")?.textContent ?? "";
        const visible = allowed && matchesItemSearch(name,query);
        row.hidden = !visible;
        if (visible) visibleCount++;
      }
      category.hidden = !allowed || visibleCount === 0;
      if (visibleCount) found = true;
      const count = category.querySelector(".ns-category-count");
      if (count) count.textContent = visibleCount + " item" + (visibleCount === 1 ? "" : "s");
      // Closed v11 <details> categories must open when search finds an item.
      if (category.tagName === "DETAILS") {
        if (query) category.open = visibleCount > 0;
        else category.open = this.categoryState.get(category.dataset?.view + ":" + category.dataset?.category) !== false;
      }
    }
    const noResults = this.element.querySelector?.(".ns-no-results");
    if (noResults) noResults.hidden = !query || !categories.length || found;
  }
  /** Collapsible, alphabetically sorted categories. No item data is changed. */
  renderCategories(entries, itemFor, renderRow) {
    return groupItems(entries, itemFor).map(group => {
      const key = `${this.mode}:${group.id}`;
      const isOpen = this.categoryState.get(key) !== false;
      return `<details class="ns-category" data-view="${esc(this.mode)}" data-category="${esc(group.id)}" ${isOpen ? "open" : ""}>
        <summary><span class="ns-category-title"><i class="fas ${group.icon}"></i> ${esc(group.label)}</span><span class="ns-category-count">${group.entries.length} item${group.entries.length===1 ? "" : "s"}</span></summary>
        <div class="ns-category-items">${group.entries.map(renderRow).join("")}</div>
      </details>`;
    }).join("");
  }
  renderBuy(shop, buyer) {
    if (!shop.open) return '<div class="ns-empty">Shop is currently closed.</div>';
    return `<div class="ns-items">${shop.stock.length ? this.renderCategories(shop.stock, s => s.item, s => `
      <div class="ns-item" data-sku="${esc(s.id)}"><img src="${esc(s.item.img || 'icons/svg/item-bag.svg')}" alt=""/><div class="ns-itemtext"><strong>${esc(s.item.name)}</strong><small>${formatCoins(s.priceCp)} · ${s.unlimited ? '∞' : esc(s.quantity)} in stock</small></div><input type="number" class="ns-qty" min="1" max="9999" value="1" aria-label="Quantity"/>${button('buy', 'Buy', !buyer || this.busy || (!s.unlimited && s.quantity < 1) ? 'disabled' : '')}</div>
    `) : '<div class="ns-empty">No items for sale. GM: use Manage to add items.</div>'}</div>`;
  }
  renderSell(shop, buyer) {
    if (!shop.open || !shop.allowSelling) return '<div class="ns-empty">Merchant is not buying items.</div>';
    if (!buyer) return '<div class="ns-empty">Select a character you control.</div>';
    const inv = buyer.items.contents.filter(i => SALEABLE_TYPES.has(i.type) && Number(i.system?.quantity ?? 1) > 0);
    return `<div class="ns-items">${inv.length ? this.renderCategories(inv, item => item, item => `
      <div class="ns-item" data-item="${esc(item.id)}"><img src="${esc(item.img || 'icons/svg/item-bag.svg')}" alt=""/><div class="ns-itemtext"><strong>${esc(item.name)}</strong><small>${formatCoins(Math.floor(itemPriceCp(item) * shop.sellRate))} each · Owned: ${esc(item.system?.quantity ?? 1)}</small></div><input type="number" class="ns-qty" min="1" max="9999" value="1" aria-label="Quantity"/>${button('sell', 'Sell', this.busy ? 'disabled' : '')}</div>
    `) : '<div class="ns-empty">No saleable physical items.</div>'}</div>`;
  }
  renderManage(shop) {
    if (!this.gm) return '';
    const allUnlimited=shop.stock.length>0 && shop.stock.every(s=>!!s.unlimited);
    return `<div class="ns-config ns-buyback-editor">
        <div class="ns-buyback-copy"><strong>Buyback Percentage</strong><small>Percentage of base Item price paid when buying from players (0–100%).</small></div>
        <label for="ns-buyback-${esc(this.actorId)}">Rate %</label>
        <input id="ns-buyback-${esc(this.actorId)}" data-field="rate" type="number" min="0" max="100" step="1" value="${esc(this.buybackDraft ?? Math.round(shop.sellRate * 100))}"/>
        ${button('save-rate','<i class="fas fa-save"></i> Save Buyback')}
      </div>
      <div class="ns-save-all-bar">
        <span><i class="fas fa-layer-group"></i> Edit any number of items, then save them together.</span>
        <div class="ns-stock-batch-actions">
          ${button('toggle-unlimited-all',allUnlimited?'<i class="fas fa-infinity"></i> Disable Unlimited All':'<i class="fas fa-infinity"></i> Unlimited All',shop.stock.length?`class="ns-unlimited-all ${allUnlimited?'active':''}" aria-pressed="${allUnlimited}" title="Apply Unlimited to all stock items; click again to restore limited stock"`:'disabled class="ns-unlimited-all"')}
          ${button('save-all-stock','<i class="fas fa-save"></i> Save All',!shop.stock.length?'disabled class="ns-save-all"':'class="ns-save-all"')}
          ${button('clear-all-stock','<i class="fas fa-trash-alt"></i> Clear All',!shop.stock.length?'disabled class="ns-clear-all"':'class="ns-clear-all"')}
        </div>
      </div>
      <div class="ns-drop" data-drop="items">Drag & drop items here from Items, Compendiums or Actor sheets</div>
      <div class="ns-items ns-manage-categories">${this.renderCategories(shop.stock, s => s.item, s => `<div class="ns-item ns-manage-item ns-stock-row" data-sku="${esc(s.id)}">
        <button type="button" class="ns-stock-inspect" data-action="inspect-item" data-entry-id="${esc(s.id)}" title="Open ${esc(s.item.name)} Item sheet">
          <img src="${esc(s.item.img || 'icons/svg/item-bag.svg')}" alt="" draggable="false"/>
        </button>
        <div class="ns-itemtext ns-stock-detail">
          <button type="button" class="ns-stock-name" data-action="inspect-item" data-entry-id="${esc(s.id)}"><strong>${esc(s.item.name)}</strong></button>
          <div class="ns-stock-fields">
            <div class="ns-stock-price"><span class="ns-coin-editor-caption">Price</span>${coinEditor("price",priceCoinsForEntry(s))}</div>
            <label>Stock<input aria-label="${esc(s.item.name)} stock quantity" data-field="stock" type="number" min="0" step="1" value="${esc(s.quantity)}"/></label>
            <label class="ns-stock-unlimited"><input aria-label="${esc(s.item.name)} unlimited stock" type="checkbox" data-field="unlimited" ${s.unlimited ? 'checked' : ''}/> Unlimited</label>
          </div>
        </div>
        <div class="ns-stock-actions">${button('save-item','<i class="fas fa-save"></i> Save','class="ns-stock-save"')}
        ${button('remove','×','class="ns-stock-remove" aria-label="Remove item"')}</div>
      </div>`)}</div>
      <div class="ns-save-all-bar ns-save-all-bottom">
        <span>Save quantities, prices and unlimited stock for all items.</span>
        ${button('save-all-stock', '<i class="fas fa-save"></i> Save All', !shop.stock.length ? 'disabled class="ns-save-all"' : 'class="ns-save-all"')}
      </div>
      <details class="ns-ledger" data-persist="ledger"><summary>Transaction History (${shop.ledger.length})</summary><div class="ns-ledger-toolbar">${button("clear-history", "Clear History", !shop.ledger.length ? "disabled" : "")}</div>${shop.ledger.slice().reverse().map(l => `<div>${esc(l.at?.slice(0,16))}: ${esc(l.actorName)} ${esc(l.kind)} ${esc(l.quantity)} × ${esc(l.itemName)} (${l.priceCoins?formatPriceCoins(l.priceCoins):formatCoins(l.totalCp)})</div>`).join('') || 'No transactions yet'}</details>`;
  }
  bindEvents(el) {
    el.addEventListener("input", e => {
      if(e.target.matches?.('[data-field="rate"]')){
        this.buybackDraft=e.target.value;
        return;
      }
      if (!e.target.matches?.('[data-field="item-search"]')) return;
      this.searchQueries[this.mode] = e.target.value;
      this.applySearchFilter();
    });
    el.addEventListener("change", async e => {
      if (tableFieldChange(this,e)) return;
      if (e.target.matches('[data-field="buyer"]')) { this.buyerId = e.target.value; this.render(); }
    });
    // Only the Item icon/name is draggable. The entire Buy row must NEVER be
    // draggable: native browser drag otherwise steals mouse selection from the
    // GM price input, even when a bubbling dragstart handler ignores that input.
    // A shop drag emits a purchase reference, not a free Foundry Item copy.
    el.addEventListener("dragstart",e=>{
      if (e.target?.closest?.('.ns-buy-price-editor,[data-field="buy-price"]')) {
        e.preventDefault?.();
        e.stopPropagation?.();
        return;
      }
      const source=e.target?.closest?.('[data-shop-drag-source="true"]');
      const row=source?.closest?.('.ns-mp-item[data-entry-id]');
      if(this.mode!=='buy' || !row?.dataset?.entryId || !e.dataTransfer) {
        e.preventDefault?.();
        return;
      }
      const payload=shopDragPayload(this.actorId,row.dataset.entryId);
      e.dataTransfer.setData('application/x-npc-shops',payload);
      e.dataTransfer.setData('text/plain',payload);
      e.dataTransfer.effectAllowed='copy';
    });
    el.addEventListener("dragover", e => {
      if(this.mode==='buy' && e.target?.closest?.('.ns-mp-bill') &&
          (e.dataTransfer?.types?.includes?.('application/x-npc-shops') ||
           e.dataTransfer?.types?.includes?.('text/plain'))){
        e.preventDefault();e.dataTransfer.dropEffect='copy';return;
      }
      if (this.gm && e.target.closest('[data-drop="items"]')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });
    el.addEventListener("drop", async e => {
      if(this.mode==='buy'&&e.target?.closest?.('.ns-mp-bill')){
        const payload=dragPayloadFromEvent(e);
        if(!payload || payload.merchantId!==this.actorId)return;
        e.preventDefault();e.stopPropagation();
        const entry=cartEntries(this.shop,this.buyer,'buy').find(x=>x.id===payload.skuId);
        if(!entry)return;
        const cap=buyStockLimit(entry);
        adjustCart(this.cart.buy,payload.skuId,1,Math.max(0,Math.min(9999,cap)));
        this.render();
        return;
      }
      if (!this.gm || !e.target.closest('[data-drop="items"]')) return;
      e.preventDefault();
      try { await this.handleDrop(e); }
      catch (err) { notify(err.message, true); }
    });
    // Both Foundry v11 and v14 use a native-feeling double-click on the
    // draggable NPC Shops titlebar to minimize/restore the same window.
    // Delegate to the outer window so replacing innerHTML does not lose it.
    let lastTitleToggleAt=0, lastTitleToggleSource=null, lastTouchTap=null;
    const toggleFromHeader=(e,source)=>{
      if (!e.target?.closest?.(".ns-mp-top,.ns-header") ||
          e.target.closest?.("button,a,input,select,textarea")) return;
      const now=Date.now();
      // A single double-click may emit click(detail=2) AND dblclick.
      // Do not swallow a SECOND, independent double-click.
      if(source==='dblclick' && ['click','touch'].includes(lastTitleToggleSource) &&
         now-lastTitleToggleAt<350)return;
      lastTitleToggleAt=now;
      lastTitleToggleSource=source;
      e.preventDefault?.();
      e.stopPropagation?.();
      this.toggleMinimize();
    };
    // Native mouse double-click, plus click-detail fallback for v11/v14 HUDs.
    el.addEventListener("dblclick",e=>toggleFromHeader(e,'dblclick'));
    el.addEventListener("click",e=>{if(e.detail===2)toggleFromHeader(e,'click');});
    // Touchscreen double-tap is not guaranteed to generate dblclick.
    el.addEventListener("pointerup",e=>{
      if(e.pointerType!=="touch"&&e.pointerType!=="pen")return;
      if(!e.target?.closest?.(".ns-mp-top,.ns-header") ||
          e.target.closest?.("button,a,input,select,textarea")){lastTouchTap=null;return;}
      const now=Date.now();
      if(lastTouchTap && now-lastTouchTap.at<380 &&
         Math.hypot((e.clientX??0)-lastTouchTap.x,(e.clientY??0)-lastTouchTap.y)<24){
        lastTouchTap=null;
        toggleFromHeader(e,'touch');
      } else lastTouchTap={at:now,x:e.clientX??0,y:e.clientY??0};
    });
    el.addEventListener('keydown',event=>{
       if(event.key==='Enter' && event.target?.matches?.('[data-coin-field="cashbox-balance"]')){
         event.preventDefault();
         event.stopPropagation?.();
         el.querySelector?.('[data-action="save-cashbox-balance"]')?.click();
         return;
       }
      if(event.key==='Enter' && event.target?.matches?.('[data-coin-field="buy-price"]')){
        event.preventDefault();
        event.stopPropagation();
        event.target.closest('[data-entry-id]')?.querySelector('[data-action="save-buy-price"]')?.click();
      }
    });
    el.addEventListener("click", async e => {
      const target = e.target.closest("button[data-action]");
      if (!target || this.busy) return;
      const action = target.dataset.action;
      const sku = target.closest("[data-sku]")?.dataset.sku;
      const itemId = target.closest("[data-item]")?.dataset.item;
      try {
        if (action === 'close') return this.close();
         if (action === 'save-cashbox-balance') {
           if(!this.gm || this.mode!=='manage' || this.settingsPage!=='cashbox')throw new Error('GM only');
           const actor=this.actor;
           if(!actor?.system?.currency)throw new Error('Merchant wallet unavailable');
           const {parts}=readCoinEditor(el,'cashbox-balance');
           const next=walletCoins(actor.system.currency);
           for(const denomination of PRICE_DENOMINATIONS)next[denomination]=parts[denomination];
           const {setCurrency}=await import('./transactions.js');
           this.busy=true;
           try {
             await setCurrency(actor,next);
             notify('NPC Shops: Merchant coin balances updated.');
           } finally {this.busy=false;}
           return this.render();
         }
        if (action === 'save-buy-price') {
          if(!this.gm || this.mode!=='buy')throw new Error('Only the GM can change Buy prices');
          const row=target.closest('.ns-mp-item[data-entry-id]');
          if(!row)throw new Error('Buy price row is missing');
          const money=readCoinEditor(row,'buy-price',{allowLegacy:true});
          this.busy=true;
          try{
            const next=setBuyPrice(this.shop,row.dataset.entryId,money);
            await this.saveShop(next);
            notify('NPC Shops: Updated Buy price for '+(next.stock.find(entry=>entry.id===row.dataset.entryId)?.item?.name??'item')+'.');
          } finally {this.busy=false;}
          return;
        }
        if (action === 'inspect-item')return await this.inspectItem(target.dataset.entryId);
        if (action === 'inspect-buyer-item'){
          const item=this.buyer?.items?.get?.(target.dataset.entryId);
          if(!item)throw new Error('Item is not in your inventory');
          item.sheet?.render?.(true);
          return;
        }
        if (action === 'cart-give') return await this.giveCart();
        if (action === 'clear-all-stock') return await this.clearAllStock();
        if (action === 'toggle-terms-visibility') {
          if(!this.gm)throw new Error('GM only');
          return await this.saveShop({...this.shop,hideTradeTerms:this.shop.hideTradeTerms===false});
        }
        if (await tableAction(this,action,target)) return;
        if (action === 'deactivate-merchant') return await this.deactivateMerchant();
        if (action === 'filter-category') {
          this.categoryFilter[this.mode]=target.dataset.category||'all'; return this.render();
        }
        if (action === 'settings-page') {
          if(!this.gm)throw new Error('GM only');
          this.settingsPage=target.dataset.page||'stock';
          if(this.settingsPage==='tables'&&!this.tableUI.available.length){
            await tableAction(this,'find-tables',target);
            return;
          }
          return this.render();
        }
        if (['cart-add','cart-plus','cart-minus','cart-clear','cart-checkout'].includes(action)) {
          if (action==='cart-checkout')return await this.checkoutCart();
          if (action==='cart-clear'){this.cart[this.mode]?.clear();return this.render();}
          if (this.busy || !['buy','sell'].includes(this.mode))return;
          const id=target.dataset.entryId;
          const entry=cartEntries(this.shop,this.buyer,this.mode).find(x=>x.id===id);
          if(!entry)return;
          const cap=this.mode==='buy'?buyStockLimit(entry):Number(entry.system?.quantity??1);
          adjustCart(this.cart[this.mode],id,action==='cart-minus'?-1:1,Math.max(0,Math.min(9999,cap)));
          return this.render();
        }
        if (action === 'tab-cashbox') {if(!this.gm)throw new Error('GM only');this.mode='manage';this.settingsPage='cashbox';return this.render();}
        if (action.startsWith('tab-')) {this.mode = action.slice(4); return this.render();}
        if (action === 'clear-history') {
          if (!this.gm) throw new Error('GM only');
          const result = await clearMerchantHistory(this.actor,
            msg=>this.confirm(msg,{title:'Clear Transaction History',confirmLabel:'Clear History',danger:true}));
          if (result.cleared) notify(`NPC Shops: Cleared ${result.cleared} transaction(s) for ${this.actor.name}.`);
          return;
        }
        if (action === 'enable') {
          if (!this.gm || !isNpcActor(this.actor)) throw new Error('Only NPC actors can be made merchants');
          return await this.saveShop({...this.shop, enabled: true});
        }
        if (action === 'toggle-open') return await this.saveShop({...this.shop, open: !this.shop.open});
        if (action === 'toggle-sell') return await this.saveShop({...this.shop, allowSelling: !this.shop.allowSelling});
        if (action === 'toggle-unlimited-all') {
          if(!this.gm || this.mode!=='manage' || this.settingsPage!=='stock')
            throw new Error('Only the GM can change unlimited stock');
          const current=this.shop;
          if(!current.stock?.length)return;
          const enabled=!current.stock.every(entry=>!!entry.unlimited);
          // Include every row, even search-hidden rows; keep unsaved coin/stock edits.
          const rows=el.querySelectorAll('.ns-manage-item[data-sku]');
          const edits=rows.length?collectStockEdits(rows):null;
          const updated=setUnlimitedForAll(current,enabled,edits);
          this.busy=true;
          try {
            await this.saveShop(updated);
            notify(`NPC Shops: Unlimited ${enabled?'enabled':'disabled'} for all ${updated.stock.length} items.`);
          } finally {this.busy=false;}
          return;
        }
        if (action === 'save-all-stock') {
          if (!this.gm || this.mode !== 'manage' || this.settingsPage !== 'stock')
            throw new Error('Only GMs can edit merchant stock');
          const rows = el.querySelectorAll('.ns-manage-item[data-sku]');
          const edits = collectStockEdits(rows);
          if (!edits.size) throw new Error('No items to save');
          const result = applyStockEdits(this.shop, edits);
          // The stock editor also exposes buyback percentage. Save All includes
          // it, rather than leaving a nearby unsaved field behind.
          const rateField=el.querySelector('[data-field="rate"]');
          if (rateField) {
            const raw=String(rateField.value??'').trim();
            const n=Number(raw);
            if(!raw||!Number.isInteger(n)||n<0||n>100)throw new Error('Buyback must be 0–100%');
            result.shop.sellRate=n/100;
          }
          this.busy=true;
          try {
            await this.saveShop(result.shop); // exactly one persistent shop update
            this.buybackDraft=null;
            notify(`NPC Shops: Saved ${result.rows} items (${result.changed} changed).`);
          } finally {this.busy=false;}
          return;
        }
        if (action === 'save-rate') {
          if(!this.gm)throw new Error('GM only');
          const field=target.closest?.('.ns-config,.ns-mp-terms')?.querySelector?.('[data-field="rate"]') ??
            el.querySelector('[data-field="rate"]');
          const raw=String(field?.value??this.buybackDraft??'').trim();
          if(!raw)throw new Error('Buyback Percentage cannot be empty');
          const n=Number(raw);
          if (!Number.isInteger(n) || n < 0 || n > 100) throw new Error('Buyback Percentage must be 0–100');
          await this.saveShop({...this.shop, sellRate:n/100});
          this.buybackDraft=null;
          notify('NPC Shops: Buyback Percentage saved at '+n+'%.');
          this.render();
          return;
        }
        if (action === 'save-item' || action === 'remove') {
          if (!this.gm) return;
          const copy = structuredClone(this.shop);
          const entry = copy.stock.find(s => s.id === sku);
          if (!entry) return;
          if (action === 'remove') copy.stock = copy.stock.filter(s => s.id !== sku);
          else {
            const tr = target.closest('.ns-item');
            const money=readCoinEditor(tr,'price',{allowLegacy:true});
             entry.priceCp = money.totalCp;
             entry.priceDenomination = 'gp';
             entry.priceCoins = money.parts ?? priceCoinsForEntry({priceCp:money.totalCp,priceDenomination:'gp'});
            entry.quantity = Number(tr.querySelector('[data-field="stock"]').value);
            if (!Number.isSafeInteger(entry.quantity) || entry.quantity < 0 || entry.quantity > 999999) throw new Error('Invalid stock');
            entry.unlimited = tr.querySelector('[data-field="unlimited"]').checked;
          }
          return await this.saveShop(copy);
        }
        if (action === 'buy' || action === 'sell') {
          if (!this.buyer) throw new Error('Select a character first');
          const quantity = Number(target.closest('.ns-item').querySelector('.ns-qty').value);
          if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 9999) throw new Error('Invalid quantity');
          this.busy = true; target.disabled = true;
          const res = await this.submit({kind: action, merchantId: this.actorId, buyerId: this.buyer.id, skuId: sku, itemId, quantity});
          if (!res.ok) throw new Error(res.message);
          notify(res.message);
          if (!this.gm) await this.load();
        }
      } catch (err) { notify(err.message, true); }
      finally { this.busy = false; this.refresh(); }
    });
  }
  async inspectItem(skuId) {
    if(!skuId)throw new Error('Choose a merchant Item');
    const response=await this.info(this.actorId,skuId);
    if(!response?.ok)throw new Error(response?.message??'Unable to inspect Item');
    // Real Foundry Item5e document and its native item sheet, temporary only.
    return openShopItemSheet(response.item);
  }
  async giveCart() {
    if(!this.gm || this.mode!=='buy' || this.busy)throw new Error('GM only');
    const lines=cartLines(this.cart.buy,this.shop,this.buyer,'buy');
    if(!lines.length)throw new Error('Select items to give first');
    const recipients=this.giftRecipients;
    if(!recipients.length)throw new Error('No player character sheets found');
    // Choose a character, not a player account or NPC sheet.
    const choices=recipients.map(a=>({id:a.id,name:a.name}));
    const selected=await new Promise(resolve=>{
      const overlay=document.createElement('div');
      overlay.className='ns-confirm-overlay';
      overlay.innerHTML='<section class="ns-confirm-panel" role="dialog" aria-modal="true" aria-label="Give items"><h3>Give Items (GM)</h3><p>Choose a player character to receive '+lines.map(l=>esc(l.quantity+' × '+l.item.name)).join(', ')+' without paying.</p><label>Recipient <select class="ns-give-target">'+choices.map(a=>'<option value="'+esc(a.id)+'">'+esc(a.name)+'</option>').join('')+'</select></label><div class="ns-confirm-buttons"><button type="button" data-give-cancel>Cancel</button><button type="button" data-give-accept>Give Items</button></div></section>';
      let resolved=false;
      const finish=id=>{if(resolved)return;resolved=true;document.removeEventListener('keydown',onKey);overlay.remove();resolve(id);};
      const onKey=e=>{if(e.key==='Escape'){e.preventDefault();finish(null);}};
      document.addEventListener('keydown',onKey);
      overlay.addEventListener('click',e=>{if(e.target===overlay||e.target.closest('[data-give-cancel]'))finish(null);
        if(e.target.closest('[data-give-accept]'))finish(overlay.querySelector('.ns-give-target')?.value??null);});
      this.element.appendChild(overlay);
      overlay.querySelector('.ns-give-target')?.focus();
    });
    if(!selected)return;
    const recipient=recipients.find(a=>a.id===selected);
    if(!recipient || recipient.type!=='character' || !this.giftRecipients.some(a=>a.id===recipient.id))throw new Error('Invalid player character');
    const snapshot=shopData(this.actor);
    for(const line of lines){
      const stock=snapshot.stock.find(s=>s.id===line.id);
      if(!stock?.item || (!stock.unlimited && stock.quantity<line.quantity))throw new Error('Stock changed; reopen the shop');
    }
    this.busy=true;
    let created=[];
    try{
      const sources=lines.map(line=>{
        const stock=snapshot.stock.find(s=>s.id===line.id);
        return {...structuredClone(stock.item),system:{...structuredClone(stock.item.system??{}),quantity:line.quantity},_id:undefined};
      });
      for(const item of sources)delete item._id;
      created=await recipient.createEmbeddedDocuments('Item',sources);
      if(created.length!==sources.length)throw new Error('Could not deliver all items');
      const next=structuredClone(snapshot);
      for(const line of lines){
        const stock=next.stock.find(s=>s.id===line.id);
        if(!stock.unlimited)stock.quantity-=line.quantity;
      }
      next.ledger=[...(next.ledger??[]),...lines.map(line=>({
        at:new Date().toISOString(),userId:game.user.id,actorId:recipient.id,actorName:recipient.name,
        kind:'give',itemName:line.item.name,quantity:line.quantity,totalCp:0
      }))].slice(-60);
      await this.saveShop(next);
      this.cart.buy.clear();
      notify('NPC Shops: Gave '+lines.length+' item type(s) to '+recipient.name+' for free.');
    }catch(error){
      if(created.length)await recipient.deleteEmbeddedDocuments('Item',created.map(x=>x.id)).catch(console.error);
      throw error;
    }finally{this.busy=false;this.render();}
  }
  async checkoutCart() {
    if(!['buy','sell'].includes(this.mode) || !canCheckout(this.cart[this.mode],this.shop,this.buyer,this.mode))
      throw new Error('Bill cannot be completed. Check stock, opening status and character funds.');
    if(this.busy)return;
    this.busy=true;
    const mode=this.mode, buyerId=this.buyer.id;
    const lines=cartLines(this.cart[mode],this.shop,this.buyer,mode);
    try {
      for(const entry of lines) {
        const details={kind:mode,merchantId:this.actorId,buyerId,quantity:entry.quantity};
        if(mode==='buy')details.skuId=entry.id;else details.itemId=entry.id;
        const res=await this.submit(details);
        if(!res?.ok)throw new Error(res?.message||'Trade failed');
        this.cart[mode].delete(entry.id);
        notify(res.message);
      }
      if(!this.gm)await this.load();
    } finally {this.busy=false;this.render();}
  }
  async deactivateMerchant(confirmAction=message=>this.confirm(message,{
    title:'Remove Merchant',confirmLabel:'Remove Merchant',danger:true
  })) {
    if (!this.gm || !isNpcActor(this.actor))throw new Error('Only GM NPC merchants can be removed');
    if (typeof confirmAction!=='function')throw new Error('Confirmation dialog is unavailable');
    const approved=await confirmAction('NPC Shops — Remove Merchant\n\n'+this.actor.name+
      ' will no longer be a shop. The token shop icon will disappear.\n\n'+
      'Saved stock, prices, transaction history and linked RollTables will be retained if you make this NPC a merchant again. Continue?');
    if(!approved)return false;
    await this.saveShop({...this.shop,enabled:false});
    notify('NPC Shops: '+this.actor.name+' is no longer a merchant.');
    return true;
  }
  async saveShop(data) {
    if (!this.gm) throw new Error('GM only');
    const actor=this.actor;
    if (!actor) throw new Error('Could not locate world Actor for merchant');
    if (!isNpcActor(actor)) throw new Error('Only NPC actors can be managed as merchants');
    const snapshot=structuredClone(data);
    await actor.setFlag(MODULE_ID,'shop',snapshot);
    // Maintain the saved stock as an immediate local snapshot while Foundry
    // propagates Actor updates and while the Buy tab is being opened.
    this.localShop=snapshot;
    this.render();
    try {game.socket?.emit?.(`module.${MODULE_ID}`,{type:'shop-changed',merchantId:this.actorId});}
    catch(err){console.warn('NPC Shops: player refresh notification failed',err);}
  }
  async itemFromDrop(event) {
    const raw=event.dataTransfer.getData('text/plain') || event.dataTransfer.getData('application/json');
    if (!raw) throw new Error('No Foundry Item drag data');
    const data=JSON.parse(raw);
    let document=data.uuid ? await fromUuid(data.uuid) : null;
    if(!document && data.type==='Item' && data.id) document=game.items.get(data.id);
    if(!document && data.type==='Item' && data.pack && data.id) document=await game.packs.get(data.pack)?.getDocument(data.id);
    if(!document && data.type==='Item' && data.data) document=data.data;
    if (!document || !SALEABLE_TYPES.has(document.type)) throw new Error('Drag a physical Item from Items or an Item Compendium');
    if (document.documentName==='Item') return document;
    return { ...document, documentName:'Item', uuid:document.uuid??`NPCShops.Dropped.${document.name}`, toObject:()=>structuredClone(document) };
  }
  async handleDrop(event) {
    const document=await this.itemFromDrop(event);
    const next=structuredClone(this.shop);
    next.stock.push(stockCopy(document,1));
    await this.saveShop(next);
    notify(`Added ${document.name} to shop; edit stock and price in Manage.`);
  }
}

export function openShop(merchant, submit, info) {
  const actorId = merchant?.actorId ?? merchant?.id;
  if (!actorId) return notify('NPC Shops: Missing merchant Actor ID', true);
  let win = windows.get(actorId);
  if (!win) {win = new ShopWindow(merchant, submit, info); windows.set(actorId, win);}
  win.open();
  return win;
}
export function refreshWindows(actorId, reloadRemote = false) {
  windows.forEach(win => {
    if (win.actorId === actorId) {
      if(win.gm)win.localShop=null;
      if(!win.gm && reloadRemote)void win.load();
      else win.refresh();
    } else if(win.buyer?.id === actorId)win.refresh();
  });
}

/** Opened by the persistent Shop button; available even for players who cannot control NPC tokens. */
export async function showDirectory(getDirectory, openMerchant, manageSelected = null) {
  let data;
  try {
    const result = await getDirectory();
    if (!result.ok) throw new Error(result.message);
    data = result.shops;
  } catch (err) {return notify(`NPC Shops: ${err.message}`, true);}
  if (directoryNative) await directoryNative.close();
  document.getElementById('npc-shops-directory')?.remove();
  let el;
  let directoryApp = null;
  if (supportsNativeWindows()) {
    directoryApp = createNativeFrame({
      id: 'npc-shops-directory-native',
      title: 'NPC Shops · Current Scene',
      width: 470, height: 540,
      onClose: () => { if (directoryNative === directoryApp) directoryNative = null; }
    });
    directoryNative = directoryApp;
    await directoryApp.render(true);
    el = directoryApp.element.querySelector('.npc-shops-window');
  } else {
    el = document.createElement('section');
  }
  el.id = 'npc-shops-directory';
  el.className = 'npc-shops-window ns-directory'+(directoryApp?'':' ns-modern-v11');
  el.innerHTML = `<header class="ns-header"><b><i class="fas fa-store"></i> NPC Shops · Current Scene</b>${button('close-directory', '×', 'class="ns-close"')}</header><main class="ns-content">${manageSelected ? `<div class="ns-directory-manage">${button("manage-selected", '<i class="fas fa-store"></i> Create / Edit Selected Shop')}</div>` : ""}${data.length ? data.map(s => `<button class="ns-directory-item" type="button" data-id="${esc(s.actorId)}" data-name="${esc(s.name)}" data-img="${esc(s.img)}"><img src="${esc(s.img)}" alt=""/><span>${esc(s.name)}<small>${s.open ? 'Open' : 'Closed'}</small></span></button>`).join('') : '<div class="ns-empty">No available merchant NPCs on this scene. GM: select an NPC and press Alt+S to create a shop.</div>'}</main>`;
  if (!directoryApp) document.body.appendChild(el);
  const dismiss = () => directoryApp ? void directoryApp.close() : el.remove();
  if (directoryApp) el.querySelector(".ns-header")?.remove();
  el.addEventListener('click', e => {
    if (e.target.closest('[data-action="close-directory"]')) return dismiss();
    if (e.target.closest('[data-action="manage-selected"]') && manageSelected) { manageSelected(); dismiss(); return; }
    const btn = e.target.closest('button[data-id]');
    if (btn) {openMerchant({actorId:btn.dataset.id,name:btn.dataset.name,img:btn.dataset.img}); dismiss();}
  });
}
