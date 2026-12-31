// A small DOM for tests of pages built from HTML strings: it parses innerHTML, answers simple selectors (tag, class,
// id, attribute, :not(:disabled), :checked, descendants, lists), lets events bubble and keeps track of the focus.
const VOID = new Set(["input", "img", "br"]);
const entities = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#039;": "'" };
const decode = (text) => text.replace(/&(?:amp|lt|gt|quot|#0?39);/g, (found) => entities[found]);
const camel = (name) => name.replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase());

function matchesSimple(element, selector) {
  const parts = selector.match(/:not\([^)]*\)|:checked|:disabled|\[[^\]]*\]|[.#]?[\w-]+/g) || [];
  return parts.every((part) => {
    if (part.startsWith(":not(")) return !matchesSimple(element, part.slice(5, -1));
    if (part === ":checked") return element.checked;
    if (part === ":disabled") return element.disabled;
    if (part[0] === ".") return element.className.split(/\s+/).includes(part.slice(1));
    if (part[0] === "#") return element.id === part.slice(1);
    if (part[0] === "[") {
      const [, name, value] = /^\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/.exec(part);
      return value === undefined ? element.hasAttribute(name) : element.getAttribute(name) === value;
    }
    return element.tag === part;
  });
}

function matches(element, selector) {
  return selector.split(",").some((one) => {
    const steps = one.trim().split(/\s+/);
    if (!matchesSimple(element, steps.pop())) return false;
    let above = element.parent;
    while (steps.length && above) {
      if (matchesSimple(above, steps.at(-1))) steps.pop();
      above = above.parent;
    }
    return !steps.length;
  });
}

/** What is taken off the page has no focus any more. */
function dropLostFocus() {
  if (document.activeElement?.isConnected === false) document.activeElement = document.body;
}

export class MiniElement {
  constructor(tag = "div", root = null) {
    Object.assign(this, { tag, root, parent: null, children: [], attributes: {}, listeners: {}, className: "", id: "", checked: false, disabled: false, hidden: false, open: false });
    this.dataset = new Proxy({}, { deleteProperty: (data, key) => { delete data[key]; delete this.attributes[`data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`]; return true; }, set: (data, key, value) => { data[key] = String(value); this.attributes[`data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`] = String(value); return true; } });
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
    if (name === "class") this.className = value;
    else if (name === "id") this.id = value;
    else if (name === "value") this.given = value;
    else if (["checked", "disabled", "hidden", "selected"].includes(name)) this[name] = true;
    else if (name.startsWith("data-")) this.dataset[camel(name.slice(5))] = value;
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  hasAttribute(name) { return name in this.attributes; }
  get isConnected() { let top = this; while (top.parent) top = top.parent; return top.isBody === true; }
  get value() {
    if (this.tag === "select" && this.given === undefined) return (this.querySelectorAll("option").find((option) => option.selected) || this.querySelector("option"))?.value ?? "";
    return this.given ?? "";
  }
  set value(value) { this.given = String(value); }
  get textContent() { return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join(""); }
  set textContent(text) { this.detachAll(); this.children = text ? [String(text)] : []; }
  /** The text as it reads on screen, without the layout of the source. */
  get text() { return this.children.map((child) => (typeof child === "string" ? child : ` ${child.hidden ? "" : child.text} `)).join("").replace(/\s+/g, " ").trim(); }
  get innerHTML() { return this.source || ""; }
  set innerHTML(html) { this.detachAll(); this.source = html; this.children = []; this.append(html); }
  set outerHTML(html) {
    const siblings = this.parent.children;
    const holder = new MiniElement();
    holder.append(html);
    for (const child of holder.children) if (typeof child !== "string") child.parent = this.parent;
    siblings.splice(siblings.indexOf(this), 1, ...holder.children);
    this.parent = null;
    dropLostFocus();
  }
  get disabled() { return this.off === true; }
  /** As in Chrome, a disabled element loses the focus with the next frame, not at once. */
  set disabled(value) {
    this.off = Boolean(value);
    if (value) setImmediate(() => { if (this.off && document.activeElement === this) document.activeElement = document.body; });
  }
  detachAll() { for (const child of this.children) if (typeof child !== "string") child.parent = null; dropLostFocus(); }
  append(html, atStart = false) {
    const stack = [{ element: this, children: [] }];
    for (const [token, close, tag, attributes] of String(html).matchAll(/<!--[\s\S]*?-->|<(\/?)([a-z][\w-]*)((?:"[^"]*"|[^>"])*)>|[^<]+/gi)) {
      if (token.startsWith("<!--")) continue;
      const top = stack.at(-1);
      if (!tag) { top.children.push(decode(token)); continue; }
      if (close) { if (stack.length > 1) { const done = stack.pop(); done.element.children = done.children; } continue; }
      const element = new MiniElement(tag.toLowerCase());
      for (const [, name, value = ""] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) element.setAttribute(name, decode(value));
      element.parent = top.element;
      top.children.push(element);
      if (!VOID.has(element.tag)) stack.push({ element, children: [] });
    }
    const made = stack[0].children;
    this.children = atStart ? [...made, ...this.children] : [...this.children, ...made];
  }
  insertAdjacentHTML(place, html) { this.append(html, place === "afterbegin"); }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; dropLostFocus(); }
  querySelectorAll(selector) { return this.children.flatMap((child) => (typeof child === "string" ? [] : [...(matches(child, selector) ? [child] : []), ...child.querySelectorAll(selector)])); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  matches(selector) { return matches(this, selector); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const toggle = (name, on = !names().includes(name)) => { this.className = [...names().filter((one) => one !== name), ...(on ? [name] : [])].join(" "); return on; };
    return { contains: (name) => names().includes(name), add: (name) => { toggle(name, true); }, remove: (name) => { toggle(name, false); }, toggle };
  }
  removeAttribute(name) { delete this.attributes[name]; }
  get tagName() { return this.tag.toUpperCase(); }
  /** What a template holds, as its own element. */
  get content() { return { firstElementChild: this.children.find((child) => typeof child !== "string") || null }; }
  replaceWith(other) {
    const siblings = this.parent.children;
    other.parent = this.parent;
    siblings.splice(siblings.indexOf(this), 1, other);
    this.parent = null;
    dropLostFocus();
  }
  closest(selector) { let element = this; while (element && !matches(element, selector)) element = element.parent; return element; }
  contains(other) { let element = other; while (element && element !== this) element = element.parent; return Boolean(element); }
  addEventListener(name, listener) { const all = (this.listeners[name] ||= []); if (!all.includes(listener)) all.push(listener); }
  /** Fires an event here and on everything above. Resolves when what the listeners started is done. */
  fire(type, extra = {}) {
    let going = true;
    const event = { type, target: this, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; }, stopPropagation() { going = false; }, ...extra };
    const started = [];
    for (let element = this; element && going; element = element.parent) for (const listener of element.listeners[type] || []) started.push(listener(event));
    return Promise.all(started);
  }
  click() { return this.disabled ? Promise.resolve() : this.fire("click"); }
  focus() { if (this.isConnected && !this.disabled) document.activeElement = this; }
}

/** Puts a page with a body in place of the stub from domStubs.js. */
export function installMiniDom() {
  const body = new MiniElement("body");
  body.isBody = true;
  const listeners = new Map();
  Object.assign(document, {
    body,
    activeElement: body,
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => body.querySelector(`#${id}`),
    querySelector: (selector) => body.querySelector(selector),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    removeEventListener(name, listener) { listeners.set(name, (listeners.get(name) || []).filter((one) => one !== listener)); },
    dispatchEvent(event) { for (const listener of listeners.get(event.type) || []) listener(event); return true; },
  });
  return { body, listenerCount: (name) => (listeners.get(name) || []).length };
}
